const { Pool, types } = require('pg');
const { hashPassword } = require('./passwordUtils');

// Preserve PostgreSQL DATE (OID 1082) as 'YYYY-MM-DD' instead of shifting timezones in JS Date serialization.
if (types && typeof types.setTypeParser === 'function') {
  types.setTypeParser(1082, (val) => val);
}

const rawUrl = process.env.DATABASE_URL;
// Serverless instances are short-lived, so use Supabase's transaction pooler (6543) instead of session mode (5432).
const connectionString = rawUrl && process.env.VERCEL && /pooler\.supabase\.com:5432\//.test(rawUrl)
  ? rawUrl.replace('pooler.supabase.com:5432/', 'pooler.supabase.com:6543/')
  : rawUrl;
const missingUrlError = 'DATABASE_URL is not set. Add the Supabase Session pooler connection string to the environment variables.';

const pool = new Pool({
  connectionString,
  ssl: connectionString && !/localhost|127\.0\.0\.1/.test(connectionString) ? { rejectUnauthorized: false } : undefined,
  max: process.env.VERCEL ? 3 : 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 15_000,
  statement_timeout: 20_000,
  keepAlive: true
});
// A dropped idle connection must not crash the function.
pool.on('error', (error) => console.error('Idle database client error:', error.message));
const queryPool = pool.query.bind(pool);

const quotedIdentifiers = [
  'StaffUsers', 'LoginHistory', 'Bookings', 'CateringAssets', 'PackageAssets',
  'PackageDishes', 'PackageFreebies', 'DishIngredients', 'AuditLog', 'Settings',
  'Clients', 'Inventory', 'Menu', 'Packages', 'Dishes', 'clientName',
  'eventType', 'eventDate', 'cancellationReason', 'stripePaymentIntentId', 'paymentStatus',
  'downPaymentAmount', 'termsAcceptedAt', 'termsVersion', 'settingKey',
  'settingValue', 'profileImage', 'createdAt', 'userId', 'entityId',
  'isVerified', 'otpHash', 'otpExpires', 'otpAttempts', 'otpSentAt',
  'resetHash', 'resetExpires', 'resetAttempts', 'otpSendCount',
  'otpWindowStart', 'resetSendCount', 'resetWindowStart', 'requestType',
  'requestReason', 'requestNewDate', 'requestAt', 'requestHandled',
  'requestNewTime', 'requestDecision', 'requestResponse', 'paymentOption',
  'amountDue', 'gcashRef', 'paymentProof', 'paymentDeadline', 'eventTime',
  'paymentSecondsLeft', 'secondsLeft'
];
const safeIdentifierPattern = new RegExp(`"[^"]*"|\\b(${quotedIdentifiers.join('|')})\\b`, 'g');

function prepareQuery(text) {
  let sql = text.replace(safeIdentifierPattern, (match, id) => (id ? `"${id}"` : match));
  sql = sql
    .replace(/TIMESTAMPDIFF\s*\(\s*SECOND\s*,\s*NOW\(\)\s*,\s*("?[\w.]+"?)\s*\)/gi,
      'EXTRACT(EPOCH FROM ($1 - NOW()))::integer')
    .replace(/TIMESTAMPDIFF\s*\(\s*SECOND\s*,\s*("?[\w.]+"?)\s*,\s*NOW\(\)\s*\)/gi,
      'EXTRACT(EPOCH FROM (NOW() - $1))::integer')
    .replace(/DATE_ADD\s*\(\s*NOW\(\)\s*,\s*INTERVAL\s+(\d+)\s+HOUR\s*\)/gi,
      "NOW() + INTERVAL '$1 hours'")
    .replace(/\bSIGNED\b/gi, 'BIGINT');

  let index = 0;
  sql = sql.replace(/\?/g, () => `$${++index}`);

  const insert = /^\s*INSERT\s+INTO\s+("(?:[^"]|"")*"|[\w]+)/i.exec(sql);
  if (insert && !/\bRETURNING\b/i.test(sql)) {
    const table = insert[1].replaceAll('"', '');
    if (table !== 'Settings') sql = `${sql.trimEnd()} RETURNING id`;
  }

  if (/^\s*INSERT\s+INTO/i.test(sql) && !/\bON\s+CONFLICT\b/i.test(sql)) {
    sql = sql.replace(
      /ON\s+DUPLICATE\s+KEY\s+UPDATE\s+"?settingValue"?\s*=\s*VALUES\s*\(\s*"?settingValue"?\s*\)/i,
      'ON CONFLICT ("settingKey") DO UPDATE SET "settingValue" = EXCLUDED."settingValue"'
    );
  }

  return sql;
}

async function execute(client, text, values = []) {
  if (!connectionString) throw new Error(missingUrlError);
  const sql = prepareQuery(text);
  let result;
  try {
    result = await client.query(sql, values);
  } catch (error) {
    if (error.code === '23505') error.code = 'ER_DUP_ENTRY';
    throw error;
  }
  if (/^\s*(SELECT|WITH)\b/i.test(sql)) return [result.rows];

  const header = { affectedRows: result.rowCount };
  if (/^\s*INSERT\b/i.test(sql) && result.rows[0]) {
    header.insertId = result.rows[0].id;
  }
  return [header];
}

pool.query = (text, values) => execute({ query: queryPool }, text, values);
pool.getConnection = async () => {
  if (!connectionString) throw new Error(missingUrlError);
  const client = await pool.connect();
  return {
    query: (text, values) => execute(client, text, values),
    beginTransaction: () => client.query('BEGIN'),
    commit: () => client.query('COMMIT'),
    rollback: () => client.query('ROLLBACK'),
    release: () => client.release()
  };
};

let connectionCheck;
async function verifyConnection() {
  if (!connectionCheck) {
    connectionCheck = pool.query('SELECT 1').catch((error) => {
      connectionCheck = null;
      throw error;
    });
  }
  await connectionCheck;
}

// Tables and columns added after the first release. Each step is skipped when it already exists, to avoid table locks.
async function columnExists(table, column) {
  const [rows] = await pool.query(
    'SELECT 1 FROM information_schema.columns WHERE table_schema = \'public\' AND LOWER(table_name) = LOWER(?) AND LOWER(column_name) = LOWER(?) LIMIT 1',
    [table, column]
  );
  return rows.length > 0;
}

async function ensureExtraSchema() {
  if (!(await columnExists('Packages', 'max_guests'))) {
    await pool.query('ALTER TABLE Packages ADD COLUMN IF NOT EXISTS max_guests integer NOT NULL DEFAULT 0');
  }
  if (!(await columnExists('Packages', 'main_course_limit'))) {
    await pool.query('ALTER TABLE Packages ADD COLUMN IF NOT EXISTS main_course_limit integer NOT NULL DEFAULT 0');
  }
  if (!(await columnExists('Packages', 'dessert_limit'))) {
    await pool.query('ALTER TABLE Packages ADD COLUMN IF NOT EXISTS dessert_limit integer NOT NULL DEFAULT 0');
  }
  if (!(await columnExists('Dishes', 'price'))) {
    await pool.query('ALTER TABLE Dishes ADD COLUMN IF NOT EXISTS price numeric(10, 2) NOT NULL DEFAULT 2000');
  }
  if (!(await columnExists('Bookings', 'refund_receipt'))) {
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS refund_receipt varchar(255)');
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS selected_menus text');
  }
  if (!(await columnExists('Bookings', 'additional_request'))) {
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS additional_request varchar(500)');
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS additional_cost numeric(10, 2) NOT NULL DEFAULT 0');
  }
  if (!(await columnExists('Bookings', 'expense_amount'))) {
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS expense_amount numeric(10, 2) NOT NULL DEFAULT 0');
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS liquidation_notes varchar(500)');
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS liquidation_updated_at timestamp');
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS liquidation_updated_by varchar(80)');
  }
  if (!(await columnExists('Bookings', 'booking_otp'))) {
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS booking_otp varchar(12)');
  }
  if (!(await columnExists('Bookings', 'additional_guests'))) {
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS additional_guests integer NOT NULL DEFAULT 0');
  }
  if (!(await columnExists('Bookings', 'damage_fee_amount'))) {
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS damage_fee_amount numeric(10, 2) NOT NULL DEFAULT 0');
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS damage_fee_paid smallint NOT NULL DEFAULT 0');
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS damage_conflict_notes varchar(500)');
  }
  if (!(await columnExists('Bookings', 'transport_fee'))) {
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS distance_km numeric(8, 2) NOT NULL DEFAULT 0');
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS transport_fee numeric(10, 2) NOT NULL DEFAULT 500');
  }
  if (!(await columnExists('Bookings', 'manager_confirmed'))) {
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS manager_confirmed smallint NOT NULL DEFAULT 0');
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS manager_confirmed_by varchar(80)');
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS manager_confirmed_at timestamp');
    await pool.query("ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS admin_decision varchar(20) NOT NULL DEFAULT 'pending'");
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS admin_decision_by varchar(80)');
    await pool.query('ALTER TABLE Bookings ADD COLUMN IF NOT EXISTS admin_decision_at timestamp');
    await pool.query("UPDATE Bookings SET manager_confirmed = 1, admin_decision = 'accepted' WHERE status IN ('confirmed', 'completed') AND COALESCE(manager_confirmed, 0) = 0");
  }
  try {
    const [svCols] = await pool.query(
      "SELECT data_type FROM information_schema.columns WHERE table_schema = 'public' AND LOWER(table_name) = 'settings' AND LOWER(column_name) = 'settingvalue' LIMIT 1"
    );
    if (svCols.length && svCols[0].data_type && svCols[0].data_type.toLowerCase() !== 'text') {
      await pool.query('ALTER TABLE "Settings" ALTER COLUMN "settingValue" TYPE text');
    }
  } catch (err) {}
  if (!(await columnExists('StaffUsers', 'job_role'))) {
    await pool.query('ALTER TABLE StaffUsers ADD COLUMN IF NOT EXISTS job_role varchar(60)');
  }
  if (!(await columnExists('Inventory', 'is_perishable'))) {
    await pool.query("ALTER TABLE Inventory ADD COLUMN IF NOT EXISTS category varchar(80) NOT NULL DEFAULT 'Other'");
    await pool.query("ALTER TABLE Inventory ADD COLUMN IF NOT EXISTS unit varchar(40) NOT NULL DEFAULT 'pcs'");
    await pool.query('ALTER TABLE Inventory ADD COLUMN IF NOT EXISTS good_level integer NOT NULL DEFAULT 0');
    await pool.query('ALTER TABLE Inventory ADD COLUMN IF NOT EXISTS is_perishable smallint NOT NULL DEFAULT 0');
    await pool.query('ALTER TABLE Inventory ADD COLUMN IF NOT EXISTS expiry_date date');
    await pool.query('ALTER TABLE Inventory ADD COLUMN IF NOT EXISTS cost_per_unit numeric(10, 2) NOT NULL DEFAULT 0');
    await pool.query('ALTER TABLE Inventory ADD COLUMN IF NOT EXISTS supplier varchar(120)');
    await pool.query('ALTER TABLE Inventory ADD COLUMN IF NOT EXISTS updated_at timestamp NOT NULL DEFAULT NOW()');
  }
  if (!(await columnExists('CateringAssets', 'damaged_qty'))) {
    await pool.query('ALTER TABLE CateringAssets ADD COLUMN IF NOT EXISTS damaged_qty integer NOT NULL DEFAULT 0');
    await pool.query('ALTER TABLE CateringAssets ADD COLUMN IF NOT EXISTS damage_notes varchar(300)');
  }
  if (!(await columnExists('CateringAssets', 'retail_price'))) {
    await pool.query('ALTER TABLE CateringAssets ADD COLUMN IF NOT EXISTS retail_price numeric(10, 2) NOT NULL DEFAULT 0');
  }
  if (!(await columnExists('CateringAssets', 'cost_per_unit'))) {
    await pool.query('ALTER TABLE CateringAssets ADD COLUMN IF NOT EXISTS cost_per_unit numeric(10, 2) NOT NULL DEFAULT 0');
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS inventory_approval_requests (
    id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    action_type varchar(40) NOT NULL,
    target_type varchar(20) NOT NULL,
    target_id integer,
    item_name varchar(120) NOT NULL,
    payload text NOT NULL,
    summary varchar(300) NOT NULL,
    requested_by varchar(80) NOT NULL,
    requested_role varchar(30) NOT NULL,
    status varchar(20) NOT NULL DEFAULT 'pending',
    reviewed_by varchar(80),
    review_notes varchar(300),
    reviewed_at timestamp,
    created_at timestamp NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS inventory_movements (
    id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    item_type varchar(20) NOT NULL,
    item_id integer NOT NULL,
    item_name varchar(120) NOT NULL,
    change_qty integer NOT NULL,
    previous_qty integer NOT NULL,
    new_qty integer NOT NULL,
    reason varchar(200) NOT NULL,
    reference_booking_id integer,
    actor varchar(80),
    created_at timestamp NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS role_permissions (
    role varchar(20) NOT NULL, permission varchar(60) NOT NULL, allowed smallint NOT NULL DEFAULT 0,
    PRIMARY KEY (role, permission))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS dropdown_options (
    id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, category varchar(40) NOT NULL, label varchar(120) NOT NULL,
    sort_order integer NOT NULL DEFAULT 0, is_active smallint NOT NULL DEFAULT 1, UNIQUE (category, label))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS notifications (
    id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, type varchar(30) NOT NULL, title varchar(120) NOT NULL,
    message varchar(400), target_roles varchar(60) NOT NULL DEFAULT 'admin,manager,staff', link_view varchar(30),
    created_at timestamp NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS notification_state (
    user_id integer PRIMARY KEY, last_read_id integer NOT NULL DEFAULT 0)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS employees (
    id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    name varchar(120) NOT NULL, age integer NOT NULL, address varchar(255) NOT NULL,
    job_role varchar(60) NOT NULL, is_active smallint NOT NULL DEFAULT 1,
    created_at timestamp NOT NULL DEFAULT NOW(), updated_at timestamp NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS booking_employee_assignments (
    booking_id integer NOT NULL, employee_id integer NOT NULL,
    PRIMARY KEY (booking_id, employee_id),
    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS booking_deployed_assets (
    id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    booking_id integer NOT NULL,
    asset_id integer NOT NULL,
    asset_name varchar(120) NOT NULL,
    unit varchar(40) NOT NULL DEFAULT 'pcs',
    qty_deployed integer NOT NULL DEFAULT 0,
    qty_returned integer NOT NULL DEFAULT 0,
    qty_damaged integer NOT NULL DEFAULT 0,
    created_at timestamp NOT NULL DEFAULT NOW(),
    updated_at timestamp NOT NULL DEFAULT NOW(),
    UNIQUE (booking_id, asset_id))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS catering_expenses (
    id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    category varchar(60) NOT NULL,
    description varchar(300) NOT NULL,
    amount numeric(10, 2) NOT NULL DEFAULT 0,
    expense_date date NOT NULL DEFAULT CURRENT_DATE,
    booking_id integer,
    created_by varchar(80),
    created_at timestamp NOT NULL DEFAULT NOW())`);
  if (!(await columnExists('catering_expenses', 'reference_key'))) {
    await pool.query("ALTER TABLE catering_expenses ADD COLUMN IF NOT EXISTS source_type varchar(30) NOT NULL DEFAULT 'manual'");
    await pool.query('ALTER TABLE catering_expenses ADD COLUMN IF NOT EXISTS source_id integer');
    await pool.query('ALTER TABLE catering_expenses ADD COLUMN IF NOT EXISTS reference_key varchar(100)');
    await pool.query('ALTER TABLE catering_expenses ADD COLUMN IF NOT EXISTS item_type varchar(30)');
    await pool.query('ALTER TABLE catering_expenses ADD COLUMN IF NOT EXISTS item_id integer');
    await pool.query('ALTER TABLE catering_expenses ADD COLUMN IF NOT EXISTS item_name varchar(150)');
    await pool.query('ALTER TABLE catering_expenses ADD COLUMN IF NOT EXISTS quantity numeric(10, 2)');
    await pool.query('ALTER TABLE catering_expenses ADD COLUMN IF NOT EXISTS unit_cost numeric(10, 2)');
    await pool.query('ALTER TABLE catering_expenses ADD COLUMN IF NOT EXISTS unit varchar(40)');
    await pool.query('ALTER TABLE catering_expenses ADD COLUMN IF NOT EXISTS supplier varchar(120)');
    await pool.query("ALTER TABLE catering_expenses ADD COLUMN IF NOT EXISTS status varchar(20) NOT NULL DEFAULT 'active'");
    await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_catering_expenses_ref_key ON catering_expenses (reference_key) WHERE reference_key IS NOT NULL');
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS booking_payments (
    id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    booking_id integer NOT NULL,
    amount numeric(10, 2) NOT NULL DEFAULT 0,
    method varchar(30) NOT NULL DEFAULT 'gcash',
    payment_kind varchar(30) NOT NULL DEFAULT 'payment',
    reference_no varchar(80),
    receipt_url varchar(255),
    status varchar(20) NOT NULL DEFAULT 'pending_review',
    notes varchar(300),
    paid_at timestamp NOT NULL DEFAULT NOW(),
    verified_by varchar(80),
    verified_at timestamp,
    created_by varchar(80),
    created_at timestamp NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_booking_payments_ref_active
    ON booking_payments (LOWER(TRIM(reference_no)))
    WHERE reference_no IS NOT NULL AND TRIM(reference_no) <> '' AND status <> 'rejected'`);
  const [dishQtyCol] = await pool.query(
    `SELECT data_type FROM information_schema.columns
     WHERE table_schema = 'public' AND LOWER(table_name) = 'dishingredients' AND LOWER(column_name) = 'qty_required'
     LIMIT 1`
  );
  if (dishQtyCol.length && String(dishQtyCol[0].data_type || '').toLowerCase() !== 'numeric') {
    await pool.query('ALTER TABLE "DishIngredients" ALTER COLUMN "qty_required" TYPE numeric(10, 3) USING qty_required::numeric');
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS inventory_batches (
    id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    inventory_id integer NOT NULL,
    batch_code varchar(60),
    qty_initial numeric(10, 3) NOT NULL DEFAULT 0,
    qty_remaining numeric(10, 3) NOT NULL DEFAULT 0,
    unit_cost numeric(10, 2) NOT NULL DEFAULT 0,
    expiry_date date,
    supplier varchar(120),
    received_at timestamp NOT NULL DEFAULT NOW(),
    notes varchar(255))`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_inventory_batches_fefo
    ON inventory_batches (inventory_id, expiry_date ASC NULLS LAST, received_at ASC, id ASC)`);
  if (!(await columnExists('employees', 'daily_rate'))) {
    await pool.query('ALTER TABLE employees ADD COLUMN IF NOT EXISTS daily_rate numeric(10, 2) NOT NULL DEFAULT 0');
  }
  if (!(await columnExists('booking_employee_assignments', 'attendance_status'))) {
    await pool.query("ALTER TABLE booking_employee_assignments ADD COLUMN IF NOT EXISTS attendance_status varchar(20) NOT NULL DEFAULT 'assigned'");
    await pool.query('ALTER TABLE booking_employee_assignments ADD COLUMN IF NOT EXISTS payout_amount numeric(10, 2) NOT NULL DEFAULT 0');
    await pool.query("ALTER TABLE booking_employee_assignments ADD COLUMN IF NOT EXISTS payout_status varchar(20) NOT NULL DEFAULT 'unpaid'");
    await pool.query('ALTER TABLE booking_employee_assignments ADD COLUMN IF NOT EXISTS paid_at timestamp');
    await pool.query('ALTER TABLE booking_employee_assignments ADD COLUMN IF NOT EXISTS expense_id integer');
  }
  await pool.query('ALTER TABLE StaffUsers ALTER COLUMN role TYPE varchar(20) USING role::text');
  await pool.query(`CREATE TABLE IF NOT EXISTS role_definitions (
    role varchar(20) PRIMARY KEY, display_name varchar(60) NOT NULL, description varchar(255),
    is_active smallint NOT NULL DEFAULT 1, is_system smallint NOT NULL DEFAULT 0,
    created_at timestamp NOT NULL DEFAULT NOW(), updated_at timestamp NOT NULL DEFAULT NOW())`);
  await pool.query(`INSERT INTO role_definitions (role, display_name, description, is_system)
    VALUES ('admin', 'Administrator', 'Full access to every system module.', 1),
           ('manager', 'Manager', 'Manages bookings, operations, reports and staff workflows.', 1),
           ('staff', 'Staff', 'Manages day-to-day bookings and customer requests.', 1)
    ON CONFLICT (role) DO NOTHING RETURNING role`);
  await require('./permissions').seedPermissions();
  await require('../Controller/dropdownsController').seedDropdowns();
  await seedNardsMenuCatalog();
  await seedNardsMenuInventory();
  await seedNardsDishPricesAndPax();
  await seedNardsDessertsAndPackageRules();
  await seedAssetRetailPrices();
}

async function seedNardsMenuCatalog() {
  if (typeof pool.connect !== 'function') return;
  const SEED_KEY = 'nardsMenuCatalog_2026_11_v1';
  const [done] = await pool.query('SELECT settingKey FROM Settings WHERE settingKey = ? LIMIT 1', [SEED_KEY]);
  if (done.length) return;

  const DISHES = [
    ['Chicken', 'Cordon Blue'],
    ['Chicken', 'Chicken Fillet'],
    ['Chicken', 'Chicken Caldereta'],
    ['Chicken', 'Chicken Teriyaki'],
    ['Chicken', 'Chicken Pastel'],
    ['Chicken', 'Chicken Buffalo'],
    ['Chicken', 'Chicken Hamonado'],
    ['Chicken', 'Chicken Pininyahan'],
    ['Veggies', 'Chopsuey'],
    ['Veggies', 'Mix Veg'],
    ['Veggies', 'Lumpia Sariwa'],
    ['Veggies', 'Lumpiang Hubad (Sariwa)'],
    ['Veggies', 'Laing Special'],
    ['Veggies', 'Mix Veg with Butter'],
    ['Pork', 'Pork Menudo'],
    ['Pork', 'Pork Caldereta'],
    ['Pork', 'Pork Teriyaki'],
    ['Pork', 'Pork Mechado'],
    ['Pork', 'Pork w/ Mushroom'],
    ['Pork', 'Pork w/ Broccoli'],
    ['Pork', 'Pork Hamonado'],
    ['Pork', 'Pork w/ Oyster Sauce w/ Pugo'],
    ['Pork', 'Spare Ribs w/ BBQ Sauce'],
    ['Pork', 'Pork BBQ'],
    ['Seafoods', 'Fish Fillet w/ Sweet & Sour Sauce'],
    ['Seafoods', 'Pinaputok na Tilapia'],
    ['Seafoods', 'Fish Fillet'],
    ['Seafoods', 'Mix Seafoods w/ Butter'],
    ['Dessert', 'Buko Pandan'],
    ['Dessert', 'Mango Tapioca'],
    ['Dessert', 'Coffee Jelly'],
    ['Dessert', 'Fruit Salad'],
    ['Dessert', 'Graham']
  ];

  const PACKAGES = [
    { name: 'Package A', price: 25000, pax: 50, limit: 3, dessertLimit: 2, popular: 0, freebies: ['Nard\'s Design & Setup', '3 Main Courses + 2 Desserts', 'Extra Dish Option available'] },
    { name: 'Package B', price: 35000, pax: 75, limit: 5, dessertLimit: 3, popular: 0, freebies: ['Nard\'s Design & Setup', '5 Main Courses + 3 Desserts', 'Extra Dish Option available'] },
    { name: 'Package C', price: 48000, pax: 100, limit: 8, dessertLimit: 4, popular: 1, freebies: ['Nard\'s Design & Setup', '8 Main Courses + 4 Desserts', 'Extra Dish Option available'] },
    { name: 'Package D', price: 75000, pax: 125, limit: 12, dessertLimit: 0, popular: 0, freebies: ['Nard\'s Complete Full Design & Setup', '12 Main Courses Included', 'All 5 Desserts Included'] }
  ];

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('DELETE FROM PackageDishes');
    await conn.query('DELETE FROM PackageAssets');
    await conn.query('DELETE FROM PackageFreebies');
    await conn.query('DELETE FROM Packages');
    await conn.query('DELETE FROM Dishes');

    const insertedDishes = [];
    for (const [category, name] of DISHES) {
      const [res] = await conn.query(
        'INSERT INTO Dishes (name, category, is_archived) VALUES (?, ?, 0)',
        [name, category]
      );
      insertedDishes.push({ id: res.insertId, category, name });
    }
    const dessertDishes = insertedDishes.filter((d) => d.category === 'Dessert');

    for (const pkg of PACKAGES) {
      const [pRes] = await conn.query(
        'INSERT INTO Packages (name, price, min_guests, max_guests, main_course_limit, dessert_limit, is_archived, is_popular) VALUES (?, ?, 0, ?, ?, ?, 0, ?)',
        [pkg.name, pkg.price, pkg.pax, pkg.limit, pkg.dessertLimit || 0, pkg.popular]
      );
      const pkgId = pRes.insertId;
      for (const f of pkg.freebies) {
        await conn.query('INSERT INTO PackageFreebies (package_id, name) VALUES (?, ?)', [pkgId, f]);
      }
      // Link package desserts cleanly; customers pick exact courses in the booking form.
      for (const d of dessertDishes) {
        await conn.query('INSERT INTO PackageDishes (package_id, dish_id) VALUES (?, ?)', [pkgId, d.id]);
      }
    }
    await conn.query("INSERT INTO Settings (settingKey, settingValue) VALUES (?, 'done')", [SEED_KEY]);
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    console.error('seedNardsMenuCatalog error:', err.message);
  } finally {
    conn.release();
  }
}

async function seedNardsMenuInventory() {
  if (typeof pool.connect !== 'function') return;
  const SEED_KEY = 'nardsMenuInventory_2026_11_v1';
  const [done] = await pool.query('SELECT settingKey FROM Settings WHERE settingKey = ? LIMIT 1', [SEED_KEY]);
  if (done.length) return;

  const INVENTORY_ITEMS = [
    // Meat & Poultry (perishables)
    { name: 'Chicken Breast Fillet', category: 'Meat & Poultry', unit: 'kg', quantity: 80, threshold: 15, good_level: 45, is_perishable: 1, expiry_date: '2026-12-12', cost_per_unit: 240, supplier: 'Bounty Fresh' },
    { name: 'Pork Kasim', category: 'Meat & Poultry', unit: 'kg', quantity: 120, threshold: 20, good_level: 60, is_perishable: 1, expiry_date: '2026-12-08', cost_per_unit: 340, supplier: 'Monterey Meatshop' },
    { name: 'Pork Belly (Liempo)', category: 'Meat & Poultry', unit: 'kg', quantity: 85, threshold: 15, good_level: 50, is_perishable: 1, expiry_date: '2026-12-09', cost_per_unit: 370, supplier: 'Monterey Meatshop' },
    { name: 'Pork Spare Ribs', category: 'Meat & Poultry', unit: 'kg', quantity: 75, threshold: 15, good_level: 45, is_perishable: 1, expiry_date: '2026-12-10', cost_per_unit: 360, supplier: 'Monterey Meatshop' },
    { name: 'Ham Slices', category: 'Meat & Poultry', unit: 'kg', quantity: 40, threshold: 8, good_level: 25, is_perishable: 1, expiry_date: '2026-12-18', cost_per_unit: 320, supplier: 'Purefoods' },
    { name: 'Quail Eggs (Pugo)', category: 'Meat & Poultry', unit: 'pcs', quantity: 300, threshold: 60, good_level: 180, is_perishable: 1, expiry_date: '2026-12-05', cost_per_unit: 4, supplier: 'Balintawak Market' },
    // Seafood (perishables)
    { name: 'Cream Dory Fish Fillet', category: 'Seafood', unit: 'kg', quantity: 70, threshold: 15, good_level: 45, is_perishable: 1, expiry_date: '2026-12-11', cost_per_unit: 230, supplier: 'Navotas Fish Port' },
    { name: 'Whole Tilapia', category: 'Seafood', unit: 'kg', quantity: 65, threshold: 12, good_level: 40, is_perishable: 1, expiry_date: '2026-12-04', cost_per_unit: 155, supplier: 'Rizal Fresh Market' },
    { name: 'Mixed Seafood (Shrimp & Squid)', category: 'Seafood', unit: 'kg', quantity: 55, threshold: 12, good_level: 35, is_perishable: 1, expiry_date: '2026-12-07', cost_per_unit: 420, supplier: 'Navotas Fish Port' },
    // Vegetables (perishables + pantry)
    { name: 'Fresh Broccoli', category: 'Vegetables', unit: 'kg', quantity: 45, threshold: 10, good_level: 30, is_perishable: 1, expiry_date: '2026-12-06', cost_per_unit: 190, supplier: 'Baguio Veggies' },
    { name: 'Carrots', category: 'Vegetables', unit: 'kg', quantity: 55, threshold: 12, good_level: 35, is_perishable: 1, expiry_date: '2026-12-12', cost_per_unit: 95, supplier: 'Baguio Veggies' },
    { name: 'Onion', category: 'Vegetables', unit: 'kg', quantity: 60, threshold: 12, good_level: 35, is_perishable: 0, expiry_date: null, cost_per_unit: 120, supplier: 'Balintawak Market' },
    { name: 'Garlic', category: 'Vegetables', unit: 'kg', quantity: 45, threshold: 10, good_level: 28, is_perishable: 0, expiry_date: null, cost_per_unit: 140, supplier: 'Balintawak Market' },
    { name: 'Cabbage & Baguio Beans', category: 'Vegetables', unit: 'kg', quantity: 50, threshold: 10, good_level: 30, is_perishable: 1, expiry_date: '2026-12-06', cost_per_unit: 115, supplier: 'Baguio Veggies' },
    { name: 'Mixed Vegetables (Corn, Peas, Carrots)', category: 'Vegetables', unit: 'kg', quantity: 60, threshold: 12, good_level: 36, is_perishable: 1, expiry_date: '2027-01-10', cost_per_unit: 140, supplier: 'Highland Harvest' },
    { name: 'Ripe Mango Cubes', category: 'Vegetables', unit: 'kg', quantity: 45, threshold: 10, good_level: 28, is_perishable: 1, expiry_date: '2026-12-07', cost_per_unit: 195, supplier: 'Guimaras Mango Supply' },
    { name: 'Dried Taro Leaves (Gabi)', category: 'Vegetables', unit: 'kg', quantity: 35, threshold: 8, good_level: 20, is_perishable: 0, expiry_date: null, cost_per_unit: 180, supplier: 'Bicol Express Supply' },
    { name: 'Button Mushrooms', category: 'Vegetables', unit: 'cans', quantity: 45, threshold: 10, good_level: 30, is_perishable: 0, expiry_date: null, cost_per_unit: 65, supplier: 'Jolly Pantry' },
    // Dairy & Dessert Perishables + Pantry
    { name: 'Shredded Young Coconut (Buko)', category: 'Dairy', unit: 'kg', quantity: 45, threshold: 10, good_level: 28, is_perishable: 1, expiry_date: '2026-12-05', cost_per_unit: 145, supplier: 'Laguna Buko Fresh' },
    { name: 'Cheddar Cheese', category: 'Dairy', unit: 'boxes', quantity: 35, threshold: 8, good_level: 25, is_perishable: 1, expiry_date: '2027-01-15', cost_per_unit: 185, supplier: 'Magnolia Dairy' },
    { name: 'All-Purpose Cream', category: 'Dairy', unit: 'boxes', quantity: 50, threshold: 12, good_level: 35, is_perishable: 1, expiry_date: '2027-01-20', cost_per_unit: 68, supplier: 'Nestle Cream' },
    { name: 'Salted Butter', category: 'Dairy', unit: 'boxes', quantity: 40, threshold: 8, good_level: 24, is_perishable: 1, expiry_date: '2027-01-25', cost_per_unit: 125, supplier: 'Anchor Dairy' },
    { name: 'Coconut Milk (Gata)', category: 'Dairy', unit: 'cans', quantity: 55, threshold: 12, good_level: 35, is_perishable: 0, expiry_date: null, cost_per_unit: 58, supplier: 'Coco Mama' },
    { name: 'Sweetened Condensed Milk', category: 'Dairy', unit: 'cans', quantity: 80, threshold: 16, good_level: 48, is_perishable: 0, expiry_date: null, cost_per_unit: 62, supplier: 'Alaska Milk' },
    // Spices, Condiments, Grains & Dessert Mixes
    { name: 'Breadcrumbs', category: 'Grains & Rice', unit: 'kg', quantity: 30, threshold: 8, good_level: 20, is_perishable: 0, expiry_date: null, cost_per_unit: 110, supplier: 'Golden Fiesta' },
    { name: 'Pineapple Chunks', category: 'Other', unit: 'cans', quantity: 48, threshold: 12, good_level: 36, is_perishable: 0, expiry_date: null, cost_per_unit: 95, supplier: 'Del Monte' },
    { name: 'Tomato Sauce', category: 'Spices & Condiments', unit: 'cans', quantity: 60, threshold: 15, good_level: 40, is_perishable: 0, expiry_date: null, cost_per_unit: 48, supplier: 'Del Monte' },
    { name: 'Oyster Sauce', category: 'Spices & Condiments', unit: 'L', quantity: 25, threshold: 5, good_level: 15, is_perishable: 0, expiry_date: null, cost_per_unit: 165, supplier: 'Mama Sita' },
    { name: 'Soy Sauce', category: 'Spices & Condiments', unit: 'L', quantity: 40, threshold: 8, good_level: 24, is_perishable: 0, expiry_date: null, cost_per_unit: 72, supplier: 'Datu Puti' },
    { name: 'BBQ Marinade Sauce', category: 'Spices & Condiments', unit: 'L', quantity: 30, threshold: 6, good_level: 18, is_perishable: 0, expiry_date: null, cost_per_unit: 145, supplier: 'Mama Sita' },
    { name: 'Pandan Gulaman & Sago Pearls', category: 'Other', unit: 'boxes', quantity: 40, threshold: 10, good_level: 25, is_perishable: 0, expiry_date: null, cost_per_unit: 95, supplier: 'Mr. Hat Gulaman' },
    { name: 'Instant Black Coffee & Jelly Mix', category: 'Beverages', unit: 'boxes', quantity: 36, threshold: 8, good_level: 24, is_perishable: 0, expiry_date: null, cost_per_unit: 120, supplier: 'Nescafe' }
  ];

  // Partial menu-to-ingredient links covering representative dishes from every category.
  const DISH_INGREDIENTS = {
    'Cordon Blue': [['Chicken Breast Fillet', 4], ['Ham Slices', 3], ['Cheddar Cheese', 3], ['Breadcrumbs', 2]],
    'Chicken Caldereta': [['Chicken Breast Fillet', 4], ['Tomato Sauce', 3], ['Carrots', 4], ['Onion', 4]],
    'Chicken Teriyaki': [['Chicken Breast Fillet', 4], ['Soy Sauce', 2], ['Garlic', 4]],
    'Chicken Pastel': [['Chicken Breast Fillet', 4], ['All-Purpose Cream', 3], ['Button Mushrooms', 3]],
    'Chicken Pininyahan': [['Chicken Breast Fillet', 4], ['Pineapple Chunks', 4], ['All-Purpose Cream', 3]],
    'Chopsuey': [['Cabbage & Baguio Beans', 4], ['Fresh Broccoli', 3], ['Carrots', 4]],
    'Lumpia Sariwa': [['Cabbage & Baguio Beans', 3], ['Garlic', 3]],
    'Laing Special': [['Dried Taro Leaves (Gabi)', 3], ['Coconut Milk (Gata)', 4]],
    'Mix Veg with Butter': [['Mixed Vegetables (Corn, Peas, Carrots)', 4], ['Salted Butter', 3]],
    'Pork Menudo': [['Pork Kasim', 5], ['Tomato Sauce', 3], ['Carrots', 4]],
    'Pork w/ Mushroom': [['Pork Kasim', 5], ['Button Mushrooms', 3], ['Oyster Sauce', 2]],
    'Pork w/ Broccoli': [['Pork Kasim', 5], ['Fresh Broccoli', 4], ['Oyster Sauce', 2]],
    'Pork Hamonado': [['Pork Belly (Liempo)', 5], ['Pineapple Chunks', 4], ['Soy Sauce', 2]],
    'Pork w/ Oyster Sauce w/ Pugo': [['Pork Kasim', 5], ['Oyster Sauce', 2], ['Quail Eggs (Pugo)', 30]],
    'Spare Ribs w/ BBQ Sauce': [['Pork Spare Ribs', 6], ['BBQ Marinade Sauce', 2]],
    'Pork BBQ': [['Pork Belly (Liempo)', 5], ['BBQ Marinade Sauce', 2], ['Soy Sauce', 2]],
    'Fish Fillet w/ Sweet & Sour Sauce': [['Cream Dory Fish Fillet', 5], ['Pineapple Chunks', 2], ['Tomato Sauce', 2]],
    'Pinaputok na Tilapia': [['Whole Tilapia', 6], ['Onion', 4], ['Garlic', 3]],
    'Mix Seafoods w/ Butter': [['Mixed Seafood (Shrimp & Squid)', 5], ['Salted Butter', 3], ['Garlic', 3]],
    'Buko Pandan': [['Shredded Young Coconut (Buko)', 4], ['Pandan Gulaman & Sago Pearls', 3], ['Sweetened Condensed Milk', 4], ['All-Purpose Cream', 4]],
    'Mango Tapioca': [['Ripe Mango Cubes', 4], ['Sweetened Condensed Milk', 4], ['All-Purpose Cream', 4]],
    'Coffee Jelly': [['Instant Black Coffee & Jelly Mix', 3], ['Sweetened Condensed Milk', 4], ['All-Purpose Cream', 4]]
  };

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [invRows] = await conn.query('SELECT id, name, quantity, COALESCE(is_archived, 0) AS is_archived FROM Inventory');
    const invByKey = new Map();
    for (const r of invRows) {
      invByKey.set(String(r.name || '').trim().toLowerCase(), r);
    }

    for (const item of INVENTORY_ITEMS) {
      const key = item.name.trim().toLowerCase();
      if (invByKey.has(key)) continue;
      const [res] = await conn.query(
        `INSERT INTO Inventory (name, category, quantity, unit, threshold, good_level, is_perishable, expiry_date, cost_per_unit, supplier, is_archived, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NOW())`,
        [item.name, item.category, item.quantity, item.unit, item.threshold, item.good_level, item.is_perishable, item.expiry_date, item.cost_per_unit, item.supplier]
      );
      invByKey.set(key, { id: res.insertId, name: item.name, quantity: item.quantity, is_archived: 0 });
      await conn.query(
        `INSERT INTO inventory_movements (item_type, item_id, item_name, change_qty, previous_qty, new_qty, reason, actor)
         VALUES ('ingredient', ?, ?, ?, 0, ?, 'Initial menu inventory stock seeded', 'system')`,
        [res.insertId, item.name, item.quantity, item.quantity]
      );
    }

    const [dishes] = await conn.query('SELECT id, name FROM Dishes WHERE COALESCE(is_archived, 0) = 0');
    const dishIdByName = new Map(dishes.map((d) => [String(d.name || '').trim().toLowerCase(), d.id]));
    const [existingLinks] = await conn.query('SELECT DISTINCT dish_id FROM DishIngredients');
    const linkedDishIds = new Set(existingLinks.map((r) => Number(r.dish_id)));

    for (const [dishName, reqs] of Object.entries(DISH_INGREDIENTS)) {
      const dishId = dishIdByName.get(dishName.trim().toLowerCase());
      if (!dishId || linkedDishIds.has(Number(dishId))) continue;
      for (const [ingName, qtyReq] of reqs) {
        const inv = invByKey.get(ingName.trim().toLowerCase());
        if (!inv || Number(inv.is_archived) === 1) continue;
        await conn.query(
          'INSERT INTO DishIngredients (dish_id, inventory_id, qty_required) VALUES (?, ?, ?)',
          [dishId, inv.id, qtyReq]
        );
      }
    }

    await conn.query("INSERT INTO Settings (settingKey, settingValue) VALUES (?, 'done') ON CONFLICT (settingKey) DO UPDATE SET settingValue = 'done'", [SEED_KEY]);
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    console.error('seedNardsMenuInventory error:', err.message);
  } finally {
    conn.release();
  }
}

async function seedNardsDishPricesAndPax() {
  if (typeof pool.connect !== 'function') return;
  const SEED_KEY = 'nardsDishPricesAndPax_2026_11_v1';
  const [done] = await pool.query('SELECT settingKey FROM Settings WHERE settingKey = ? LIMIT 1', [SEED_KEY]);
  if (!done.length) {
    // 10 kg batch prices per dish (researched PH 2026 wet market + catering tray rates).
    const DISH_PRICES_10_KG = {
      'Cordon Blue': 3200,
      'Chicken Fillet': 2600,
      'Chicken Caldereta': 2800,
      'Chicken Teriyaki': 2800,
      'Chicken Pastel': 2900,
      'Chicken Buffalo': 2800,
      'Chicken Hamonado': 2800,
      'Chicken Pininyahan': 2800,
      'Chopsuey': 2000,
      'Mix Veg': 1800,
      'Lumpia Sariwa': 2200,
      'Lumpiang Hubad (Sariwa)': 2000,
      'Laing Special': 2200,
      'Mix Veg with Butter': 2000,
      'Pork Menudo': 3000,
      'Pork Caldereta': 3100,
      'Pork Teriyaki': 3000,
      'Pork Mechado': 3100,
      'Pork w/ Mushroom': 3000,
      'Pork w/ Broccoli': 3000,
      'Pork Hamonado': 3000,
      'Pork w/ Oyster Sauce w/ Pugo': 3200,
      'Spare Ribs w/ BBQ Sauce': 3400,
      'Pork BBQ': 2900,
      'Fish Fillet w/ Sweet & Sour Sauce': 2800,
      'Pinaputok na Tilapia': 2600,
      'Fish Fillet': 2600,
      'Mix Seafoods w/ Butter': 3800,
      'Buko Pandan': 1800,
      'Mango Tapioca': 2000,
      'Coffee Jelly': 1700,
      'Fruit Salad': 2200,
      'Graham': 2000
    };

    const PACKAGE_PAX = {
      'Package A': 50,
      'Package B': 75,
      'Package C': 100,
      'Package D': 125
    };

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      for (const [pkgName, pax] of Object.entries(PACKAGE_PAX)) {
        await conn.query(
          'UPDATE Packages SET max_guests = ? WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))',
          [pax, pkgName]
        );
      }
      const [dishRows] = await conn.query('SELECT id, name FROM Dishes');
      for (const d of dishRows) {
        const price = DISH_PRICES_10_KG[String(d.name || '').trim()];
        if (price != null) {
          await conn.query('UPDATE Dishes SET price = ? WHERE id = ?', [price, d.id]);
        }
      }
      await conn.query(
        "INSERT INTO Settings (settingKey, settingValue) VALUES (?, 'done') ON CONFLICT (settingKey) DO UPDATE SET settingValue = 'done'",
        [SEED_KEY]
      );
      await conn.commit();
    } catch (err) {
      await conn.rollback();
    } finally {
      conn.release();
    }
  }

  // Upgrade existing live databases from 50-pax dish pricing to 10 kg per dish pricing once.
  const TEN_KG_KEY = 'nardsDishPrices10Kg_2026_12_v1';
  const [tenKgDone] = await pool.query('SELECT settingKey FROM Settings WHERE settingKey = ? LIMIT 1', [TEN_KG_KEY]);
  if (tenKgDone.length) return;

  const DISH_PRICES_10_KG_MIG = {
    'Cordon Blue': 3200,
    'Chicken Fillet': 2600,
    'Chicken Caldereta': 2800,
    'Chicken Teriyaki': 2800,
    'Chicken Pastel': 2900,
    'Chicken Buffalo': 2800,
    'Chicken Hamonado': 2800,
    'Chicken Pininyahan': 2800,
    'Chopsuey': 2000,
    'Mix Veg': 1800,
    'Lumpia Sariwa': 2200,
    'Lumpiang Hubad (Sariwa)': 2000,
    'Laing Special': 2200,
    'Mix Veg with Butter': 2000,
    'Pork Menudo': 3000,
    'Pork Caldereta': 3100,
    'Pork Teriyaki': 3000,
    'Pork Mechado': 3100,
    'Pork w/ Mushroom': 3000,
    'Pork w/ Broccoli': 3000,
    'Pork Hamonado': 3000,
    'Pork w/ Oyster Sauce w/ Pugo': 3200,
    'Spare Ribs w/ BBQ Sauce': 3400,
    'Pork BBQ': 2900,
    'Fish Fillet w/ Sweet & Sour Sauce': 2800,
    'Pinaputok na Tilapia': 2600,
    'Fish Fillet': 2600,
    'Mix Seafoods w/ Butter': 3800,
    'Buko Pandan': 1800,
    'Mango Tapioca': 2000,
    'Coffee Jelly': 1700,
    'Fruit Salad': 2200,
    'Graham': 2000
  };
  const conn10 = await pool.getConnection();
  try {
    await conn10.beginTransaction();
    const [dishRows10] = await conn10.query('SELECT id, name FROM Dishes');
    for (const d of dishRows10) {
      const price = DISH_PRICES_10_KG_MIG[String(d.name || '').trim()];
      if (price != null) {
        await conn10.query('UPDATE Dishes SET price = ? WHERE id = ?', [price, d.id]);
      }
    }
    await conn10.query(
      "INSERT INTO Settings (settingKey, settingValue) VALUES (?, 'done') ON CONFLICT (settingKey) DO UPDATE SET settingValue = 'done'",
      [TEN_KG_KEY]
    );
    await conn10.commit();
  } catch (err) {
    await conn10.rollback();
    console.error('seedNardsDishPricesAndPax error:', err.message);
  } finally {
    conn10.release();
  }
}

async function seedNardsDessertsAndPackageRules() {
  if (typeof pool.connect !== 'function') return;
  const SEED_KEY = 'nardsDessertsAndPackageRules_2026_11_v1';
  const [done] = await pool.query('SELECT settingKey FROM Settings WHERE settingKey = ? LIMIT 1', [SEED_KEY]);
  if (done.length) return;

  const NEW_DESSERTS = [
    { name: 'Fruit Salad', category: 'Dessert', price: 2200 },
    { name: 'Graham', category: 'Dessert', price: 2000 }
  ];

  const PKG_RULES = [
    { name: 'Package A', mainLimit: 3, dessertLimit: 2, freebies: ['Nard\'s Design & Setup', '3 Main Courses + 2 Desserts', 'Extra Dish Option available'] },
    { name: 'Package B', mainLimit: 5, dessertLimit: 3, freebies: ['Nard\'s Design & Setup', '5 Main Courses + 3 Desserts', 'Extra Dish Option available'] },
    { name: 'Package C', mainLimit: 8, dessertLimit: 4, freebies: ['Nard\'s Design & Setup', '8 Main Courses + 4 Desserts', 'Extra Dish Option available'] },
    { name: 'Package D', mainLimit: 12, dessertLimit: 0, freebies: ['Nard\'s Complete Full Design & Setup', '12 Main Courses Included', 'All 5 Desserts Included'] }
  ];

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (const item of NEW_DESSERTS) {
      const [exists] = await conn.query('SELECT id FROM Dishes WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1', [item.name]);
      if (!exists.length) {
        await conn.query('INSERT INTO Dishes (name, category, price, is_archived) VALUES (?, ?, ?, 0)', [item.name, item.category, item.price]);
      } else {
        await conn.query('UPDATE Dishes SET category = ?, price = ?, is_archived = 0 WHERE id = ?', [item.category, item.price, exists[0].id]);
      }
    }

    for (const rule of PKG_RULES) {
      const [pRows] = await conn.query('SELECT id FROM Packages WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1', [rule.name]);
      if (!pRows.length) continue;
      const pkgId = pRows[0].id;
      await conn.query('UPDATE Packages SET main_course_limit = ?, dessert_limit = ? WHERE id = ?', [rule.mainLimit, rule.dessertLimit, pkgId]);
      await conn.query('DELETE FROM PackageFreebies WHERE package_id = ?', [pkgId]);
      for (const f of rule.freebies) {
        await conn.query('INSERT INTO PackageFreebies (package_id, name) VALUES (?, ?)', [pkgId, f]);
      }
    }

    await conn.query(
      "INSERT INTO Settings (settingKey, settingValue) VALUES (?, 'done') ON CONFLICT (settingKey) DO UPDATE SET settingValue = 'done'",
      [SEED_KEY]
    );
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    console.error('seedNardsDessertsAndPackageRules error:', err.message);
  } finally {
    conn.release();
  }
}

function estimateAssetRetailPrice(name = '') {
  const n = String(name || '').toLowerCase();
  if (/tiffany|chiavari|ghost chair/.test(n)) return 1500;
  if (/chair cover|seat cover/.test(n)) return 120;
  if (/chair|monobloc|stool/.test(n)) return 350;
  if (/round table/.test(n)) return 2500;
  if (/cocktail table/.test(n)) return 1800;
  if (/long table|rect.*table|banquet|buffet table|table\b/.test(n)) return 2200;
  if (/skirting/.test(n)) return 800;
  if (/table\s*cloth|tablecloth|linen|napkin|runner/.test(n)) return 450;
  if (/chafing|warmer|burner/.test(n)) return 2800;
  if (/tent|canopy|pavilion/.test(n)) return 8500;
  if (/sound|speaker|mic/.test(n)) return 6500;
  if (/cooler|dispenser|fountain/.test(n)) return 1800;
  if (/plate|platter|bowl/.test(n)) return 150;
  if (/glass|goblet|cup|mug/.test(n)) return 90;
  if (/spoon|fork|knife|cutlery|utensil|tong/.test(n)) return 50;
  if (/pitcher|tray|carafe/.test(n)) return 250;
  if (/flower|centerpiece|vase|backdrop|arch/.test(n)) return 1200;
  return 500;
}

async function seedAssetRetailPrices() {
  if (typeof pool.connect !== 'function') return;
  const SEED_KEY = 'nardsAssetRetailPrices_2026_11_v1';
  const [done] = await pool.query('SELECT settingKey FROM Settings WHERE settingKey = ? LIMIT 1', [SEED_KEY]);
  if (done.length) return;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [assets] = await conn.query('SELECT id, name, COALESCE(retail_price, 0) AS retail_price FROM CateringAssets');
    for (const a of assets) {
      if (Number(a.retail_price) <= 0) {
        const price = estimateAssetRetailPrice(a.name);
        await conn.query('UPDATE CateringAssets SET retail_price = ? WHERE id = ?', [price, a.id]);
      }
    }
    await conn.query(
      "INSERT INTO Settings (settingKey, settingValue) VALUES (?, 'done') ON CONFLICT (settingKey) DO UPDATE SET settingValue = 'done'",
      [SEED_KEY]
    );
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    console.error('seedAssetRetailPrices error:', err.message);
  } finally {
    conn.release();
  }
}

async function ensureAdminAccount() {
  await verifyConnection();
  // Avoid ALTER TABLE (takes a heavy lock) unless the column is actually missing.
  const [cols] = await pool.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND LOWER(table_name) = 'staffusers' AND LOWER(column_name) = 'profileimage' LIMIT 1"
  );
  if (!cols.length) {
    await pool.query('ALTER TABLE StaffUsers ADD COLUMN IF NOT EXISTS profileImage varchar(255)');
  }
  await ensureExtraSchema();
  const [rows] = await pool.query('SELECT id FROM StaffUsers WHERE username = ? LIMIT 1', ['Admin']);
  if (!rows.length) {
    const password = process.env.ADMIN_INITIAL_PASSWORD;
    if (!password || password.length < 10 || !/[A-Z]/.test(password) || !/[a-z]/.test(password) ||
        !/[0-9]/.test(password) || !/[^A-Za-z0-9]/.test(password)) {
      console.warn('Administrator bootstrap skipped: set ADMIN_INITIAL_PASSWORD to a password with at least 10 characters, uppercase, lowercase, a number, and a special character.');
      return;
    }
    const hashedPassword = await hashPassword(password);
    await pool.query(
      "INSERT INTO StaffUsers (name, username, password, role, is_active) VALUES (?, ?, ?, 'admin', 1)",
      ['System Administrator', 'Admin', hashedPassword]
    );
    console.log('Created default administrator account.');
  }
}

pool.ensureOtpPaymentSchema = verifyConnection;
pool.ensureAuditSchema = verifyConnection;
pool.ensureClientTableSchema = verifyConnection;
pool.ensureStaffUsersTableSchema = ensureAdminAccount;
pool.ensureLoginHistoryTableSchema = verifyConnection;
pool.ensureInventoryTableSchema = verifyConnection;
pool.ensureAssetsTableSchema = verifyConnection;
pool.ensureOperationsArchiveSchema = verifyConnection;

module.exports = pool;
