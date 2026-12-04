const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

function makeRes() {
  return {
    statusCode: 200,
    payload: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.payload = b; return this; }
  };
}

function loadBookingsController({ queryFn, connQueryFn } = {}) {
  const mod = { exports: {} };
  const queries = [];
  const defaultQuery = async (sql, params = []) => {
    queries.push({ sql, params });
    return [[]];
  };
  const pool = {
    query: queryFn || defaultQuery,
    getConnection: async () => ({
      query: connQueryFn || queryFn || defaultQuery,
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release: () => {}
    })
  };
  vm.runInNewContext(read('Backend/Controller/bookingsController.js'), {
    module: mod,
    exports: mod.exports,
    process: { env: {} },
    Date,
    Intl,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    JSON,
    console,
    require(name) {
      if (name === '../Model/db') return pool;
      if (name === '../Model/audit') return { writeAudit: async () => {} };
      if (name === '../Model/validators') {
        return {
          isRealName: () => true,
          isValidEmail: () => true,
          isWithinBusinessHours: () => true,
          parseBusinessTime: (v) => String(v || '').slice(0, 5),
          isElevenDigitPhone: () => true
        };
      }
      if (name === '../Model/notifications') return { notify: async () => {} };
      if (name === '../Model/address') {
        return {
          validatePhilippineAddress: () => ({ valid: true }),
          calculateTransportFeeFromAddress: () => ({ distanceKm: 5, transportFee: 500 }),
          resolveAddressWithMaps: async () => ({ distanceKm: 5, transportFee: 500 })
        };
      }
      if (name === '../Model/mailer') return { sendBookingFollowUpEmail: async () => {} };
      if (name === './settingsController') return { readBookingAdvisory: async () => ({ active: false }) };
      if (name === 'stripe') return () => ({});
      throw new Error(`Unexpected dependency ${name}`);
    }
  });
  return { ctrl: mod.exports, queries };
}

test('booking routes enforce requireCustomer on payment/request and requireInternalUser on internal feeds', () => {
  const routes = [];
  const fakeRouter = {
    get: (p, ...mw) => routes.push({ method: 'GET', path: p, mw }),
    post: (p, ...mw) => routes.push({ method: 'POST', path: p, mw }),
    put: (p, ...mw) => routes.push({ method: 'PUT', path: p, mw }),
    patch: (p, ...mw) => routes.push({ method: 'PATCH', path: p, mw }),
    delete: (p, ...mw) => routes.push({ method: 'DELETE', path: p, mw })
  };
  const requireInternalUser = () => {};
  const requireAnyUser = () => {};
  const requireCustomer = () => {};
  const uploadReceipt = () => {};
  const permMw = () => {};

  vm.runInNewContext(read('Backend/Routes/bookings.js'), {
    module: { exports: {} },
    exports: {},
    require(name) {
      if (name === 'express') return { Router: () => fakeRouter };
      if (name === '../Controller/bookingsController') {
        return new Proxy({}, { get: () => () => {} });
      }
      if (name === '../Middleware/authMiddleware') return { requireInternalUser, requireAnyUser, requireCustomer };
      if (name === '../Middleware/upload') return { receipt: () => uploadReceipt };
      if (name === '../Model/permissions') return { requirePermission: () => permMw };
      throw new Error(`Unexpected dep ${name}`);
    }
  });

  const findRoute = (method, p) => routes.find((r) => r.method === method && r.path === p);
  assert.equal(findRoute('GET', '/today').mw[0], requireInternalUser);
  assert.equal(findRoute('GET', '/upcoming').mw[0], requireInternalUser);
  assert.equal(findRoute('GET', '/summary').mw[0], requireInternalUser);
  assert.equal(findRoute('POST', '/:id/payment').mw[0], requireCustomer);
  assert.equal(findRoute('POST', '/:id/payment').mw[1], uploadReceipt);
  assert.equal(findRoute('POST', '/:id/request').mw[0], requireCustomer);
  assert.equal(findRoute('GET', '/:id/payments').mw[0], requireAnyUser);
  assert.equal(findRoute('POST', '/:id/payments').mw[0], requireInternalUser);
  assert.equal(findRoute('PATCH', '/:id/payments/:paymentId').mw[0], requireInternalUser);

  const custHtml = read('Customer/index.html');
  assert.match(custHtml, /\/payment'[\s\S]{0,180}Authorization:\s*'Bearer '\s*\+\s*token/);
  assert.match(custHtml, /\/request'[\s\S]{0,220}Authorization:\s*'Bearer '\s*\+\s*token/);
});

test('submitPaymentProof and requestChange enforce JWT customer ownership even if body email is spoofed', async () => {
  const { ctrl } = loadBookingsController({
    queryFn: async (sql) => {
      if (/SELECT \* FROM Bookings WHERE id = \?/i.test(sql)) {
        return [[{ id: 42, email: 'owner@example.com', status: 'pending', clientName: 'Owner', package: 'Package A', paymentOption: 'down', amountDue: 3000 }]];
      }
      return [{ affectedRows: 1 }];
    }
  });

  const resPay = makeRes();
  await ctrl.submitPaymentProof({
    params: { id: 42 },
    user: { role: 'customer', username: 'attacker@example.com' },
    body: { email: 'owner@example.com', gcashRef: '1234567890' },
    file: { url: '/uploads/r.png' }
  }, resPay);
  assert.equal(resPay.statusCode, 403);

  const resReq = makeRes();
  await ctrl.requestChange({
    params: { id: 42 },
    user: { role: 'customer', username: 'attacker@example.com' },
    body: { email: 'owner@example.com', type: 'cancel', reason: 'Please cancel my reservation due to an emergency' }
  }, resReq);
  assert.equal(resReq.statusCode, 403);
});

test('booking_payments ledger prevents duplicate gcashRef and tracks down payment, balance, and damage fees accurately', async () => {
  const ledger = [
    { id: 1, booking_id: 7, amount: 3000, method: 'gcash', payment_kind: 'down_payment', reference_no: 'REF999888777', status: 'verified' }
  ];
  const bookingRow = {
    id: 7,
    clientName: 'Ana Reyes',
    email: 'ana@example.com',
    package: 'Package A',
    guests: 50,
    additional_guests: 0,
    additional_cost: 0,
    transport_fee: 500,
    damage_fee_amount: 1000,
    damage_fee_paid: 0,
    paymentOption: 'down',
    amountDue: 3000,
    gcashRef: 'REF999888777',
    paymentStatus: 'unpaid',
    status: 'confirmed'
  };

  const { ctrl } = loadBookingsController({
    queryFn: async (sql, params = []) => {
      if (/FROM booking_payments/i.test(sql) && /LOWER\(TRIM\(reference_no\)\)/i.test(sql)) {
        const ref = String(params[0] || '').trim().toLowerCase();
        const excl = params[1] != null ? Number(params[1]) : null;
        const hit = ledger.find((p) => String(p.reference_no || '').toLowerCase() === ref && p.status !== 'rejected' && (excl === null || p.booking_id !== excl));
        return [hit ? [{ booking_id: hit.booking_id }] : []];
      }
      if (/FROM Bookings/i.test(sql) && /LOWER\(TRIM\(gcashRef\)\)/i.test(sql)) {
        return [[]];
      }
      if (/INSERT INTO booking_payments/i.test(sql)) {
        const entry = {
          id: ledger.length + 1,
          booking_id: params[0],
          amount: params[1],
          method: params[2],
          payment_kind: params[3],
          reference_no: params[4],
          receipt_url: params[5],
          status: params[6],
          notes: params[7]
        };
        ledger.push(entry);
        return [{ insertId: entry.id }];
      }
      if (/SELECT \* FROM booking_payments WHERE booking_id = \?/i.test(sql)) {
        return [ledger.filter((p) => p.booking_id === Number(params[0]))];
      }
      if (/SELECT \* FROM booking_payments WHERE id = \? AND booking_id = \?/i.test(sql)) {
        const row = ledger.find((p) => p.id === Number(params[0]) && p.booking_id === Number(params[1]));
        return [row ? [row] : []];
      }
      if (/UPDATE booking_payments SET status = \?/i.test(sql)) {
        const row = ledger.find((p) => p.id === Number(params[2]));
        if (row) row.status = params[0];
        return [{ affectedRows: 1 }];
      }
      if (/SELECT \* FROM Bookings WHERE id = \?/i.test(sql)) {
        if (Number(params[0]) === 99) {
          return [[{ id: 99, email: 'other@example.com', status: 'pending', clientName: 'Other Client', package: 'Package A' }]];
        }
        return [[bookingRow]];
      }
      if (/FROM Packages WHERE name = \?/i.test(sql)) {
        return [[{ name: 'Package A', price: 15000, max_guests: 50, min_guests: 30 }]];
      }
      if (/UPDATE Bookings/i.test(sql)) {
        if (/damage_fee_paid = 1/i.test(sql)) bookingRow.damage_fee_paid = 1;
        if (/paymentStatus = 'paid'/i.test(sql)) bookingRow.paymentStatus = 'paid';
        return [{ affectedRows: 1 }];
      }
      return [[]];
    }
  });

  // Duplicate reference number check across bookings
  const resDupProof = makeRes();
  await ctrl.submitPaymentProof({
    params: { id: 99 },
    user: { role: 'customer', username: 'other@example.com' },
    body: { email: 'other@example.com', gcashRef: 'REF999888777' },
    file: { url: '/uploads/x.png' }
  }, resDupProof);
  assert.equal(resDupProof.statusCode, 409);

  const resDupAdd = makeRes();
  await ctrl.addBookingPayment({
    params: { id: 7 },
    user: { username: 'Admin', role: 'admin' },
    body: { amount: 12500, method: 'gcash', paymentKind: 'balance', referenceNo: 'ref999888777' }
  }, resDupAdd);
  assert.equal(resDupAdd.statusCode, 409);

  // Valid balance payment (total contract = 15000 pkg + 500 transport + 1000 damage = 16500; down 3000 verified; +12500 balance = 15500 paid, 1000 damage remaining)
  const resBal = makeRes();
  await ctrl.addBookingPayment({
    params: { id: 7 },
    user: { username: 'Admin', role: 'admin' },
    body: { amount: 12500, method: 'cash', paymentKind: 'balance' }
  }, resBal);
  assert.equal(resBal.statusCode, 201);
  assert.equal(resBal.payload.totalPaid, 15500);
  assert.equal(resBal.payload.remainingBalance, 1000);

  // Damage fee payment settles remaining balance to 0 and marks paymentStatus paid
  const resDmg = makeRes();
  await ctrl.addBookingPayment({
    params: { id: 7 },
    user: { username: 'Admin', role: 'admin' },
    body: { amount: 1000, method: 'gcash', paymentKind: 'damage_fee', referenceNo: 'DMG11223344' }
  }, resDmg);
  assert.equal(resDmg.statusCode, 201);
  assert.equal(resDmg.payload.totalPaid, 16500);
  assert.equal(resDmg.payload.remainingBalance, 0);
  assert.equal(bookingRow.damage_fee_paid, 1);
  assert.equal(bookingRow.paymentStatus, 'paid');
});

test('sales-analytics calculates real Cash Collected and Balance Due from payment ledger', () => {
  const domMap = new Map();
  const makeEl = (id) => {
    const el = { id, value: '2026', textContent: '', innerHTML: '', style: {}, children: [], querySelector() { return this._sub || null; }, appendChild(c) { this._sub = c; } };
    domMap.set(id, el);
    return el;
  };
  ['sales-period', 'sales-year', 'sales-week', 'sales-range', 'sales-total', 'sales-money-out', 'sales-profit', 'sales-bookings', 'sales-avg', 'sales-best-label', 'sales-best', 'sales-title-rev', 'sales-title-count', 'sales-month-chart', 'sales-count-chart', 'sales-money-in-sources', 'sales-money-out-sources', 'sales-expenses-tbody', 'sales-by-status'].forEach(makeEl);
  domMap.get('sales-total').parentElement = makeEl('sales-total-parent');
  domMap.get('sales-period').value = 'monthly';

  const ctx = {
    document: {
      getElementById: (id) => domMap.get(id) || makeEl(id),
      createElement: () => makeEl('dyn')
    },
    window: {},
    fmtMoney: (n) => '₱' + Number(n || 0).toLocaleString('en-PH'),
    auditEscape: (s) => String(s ?? ''),
    data: {
      bookings: [
        {
          id: 'DB-1',
          date: '2026-12-10',
          status: 'Completed',
          amount: 15000,
          dp: 3000,
          damageFee: 1000,
          damageFeePaid: false,
          paid: false,
          payments: [{ id: 1, amount: 3000, status: 'verified', payment_kind: 'down_payment' }]
        },
        {
          id: 'DB-2',
          date: '2026-12-11',
          status: 'Confirmed',
          amount: 20000,
          dp: 4000,
          paid: true,
          payments: [{ id: 2, amount: 4000, status: 'verified', payment_kind: 'down_payment' }]
        }
      ],
      inventory: []
    },
    fetch: undefined,
    Intl,
    Math,
    Date,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    JSON
  };
  vm.runInNewContext(read('Admin/sales-analytics.js'), ctx);
  ctx.renderSalesAnalytics();

  const subText = domMap.get('sales-total-parent')._sub.textContent;
  // Verified Cash Collected = 3000 + 4000 = 7,000; Balance Due = (15000+1000-3000) + (20000-4000) = 13000 + 16000 = 29,000
  assert.match(subText, /Cash Collected:.*7,000/);
  assert.match(subText, /Balance Due:.*29,000/);
  const sourcesHtml = domMap.get('sales-money-in-sources').innerHTML;
  assert.match(sourcesHtml, /Cash Collected.*7,000/);
  assert.match(sourcesHtml, /Balance Due.*29,000/);
});

test('DishIngredients accepts positive decimal quantities and scales deductions by guest pax on confirmation', async () => {
  // 1. Test dishesController decimal acceptance
  let insertedQty = null;
  const dishConn = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async query(sql, params = []) {
      if (/SELECT id, name FROM Dishes/i.test(sql)) return [[{ id: 3, name: 'Garlic Butter Shrimp' }]];
      if (/SELECT id FROM Inventory/i.test(sql)) return [[{ id: 11 }]];
      if (/INSERT INTO DishIngredients/i.test(sql)) { insertedQty = params[2]; return [{ affectedRows: 1 }]; }
      return [{ affectedRows: 0 }];
    }
  };
  const dishMod = { exports: {} };
  vm.runInNewContext(read('Backend/Controller/dishesController.js'), {
    module: dishMod,
    exports: dishMod.exports,
    Number,
    String,
    Array,
    Map,
    Set,
    Math,
    JSON,
    require(name) {
      if (name === '../Model/db') return { getConnection: async () => dishConn, query: dishConn.query };
      if (name === '../Model/notifications') return { notify: async () => {} };
      if (name === '../Model/stockMovements') return { createApprovalRequest: async () => 1 };
      throw new Error(`Unexpected dep ${name}`);
    }
  });
  const resDish = makeRes();
  await dishMod.exports.replaceDishIngredients({
    params: { id: 3 },
    user: { role: 'admin', username: 'Admin' },
    body: { ingredients: [{ inventory_id: 11, qty_required: 1.5 }] }
  }, resDish);
  assert.equal(resDish.statusCode, 200);
  assert.equal(insertedQty, 1.5);

  // 2. Test bookingsController scales 1.5 kg per 50-pax package up to 3 kg for a 100-guest booking
  let updatedStock = 10;
  const { ctrl } = loadBookingsController({
    queryFn: async (sql, params = []) => {
      if (/SELECT id, package, status, eventDate/i.test(sql)) {
        return [[{ id: 25, package: 'Silver 50', status: 'pending', eventDate: '2030-09-15', eventTime: '10:00:00', guests: 100, selected_menus: null }]];
      }
      if (/SELECT COUNT\(\*\) AS cnt/i.test(sql)) return [[{ cnt: 1 }]]; // Same-day double booking (#2) accepted!
      if (/SELECT id FROM Bookings WHERE DATE/i.test(sql)) return [[]];
      if (/FROM booking_deployed_assets/i.test(sql)) return [[]];
      if (/SELECT id FROM Packages/i.test(sql)) return [[{ id: 8 }]];
      if (/SELECT max_guests, min_guests FROM Packages/i.test(sql)) return [[{ max_guests: 50, min_guests: 30 }]];
      if (/FROM \(SELECT DISTINCT dish_id FROM PackageDishes/i.test(sql)) {
        return [[{ inventory_id: 11, name: 'Shrimp', current_stock: updatedStock, required_qty: 1.5 }]];
      }
      if (/UPDATE Inventory SET quantity = \?/i.test(sql)) { updatedStock = params[0]; return [{ affectedRows: 1 }]; }
      if (/^\s*SELECT/i.test(sql)) return [[]];
      return [{ affectedRows: 1 }];
    }
  });
  const resConfirm = makeRes();
  await ctrl.updateBookingStatus({
    params: { id: 25 },
    user: { role: 'manager', username: 'Manager' },
    body: { status: 'confirmed' }
  }, resConfirm);
  assert.equal(resConfirm.statusCode, 200);
  // 1.5 * (100 / 50) = 3 deducted from 10 -> 7
  assert.equal(updatedStock, 7);
});

test('employee schedule conflict check blocks overlapping crew on same day while allowing double-booked dates with different crew or >=4h gap', async () => {
  const assignments = [{ employee_id: 101, booking_id: 1 }];
  const bookingsMap = new Map([
    [1, { id: 1, clientName: 'Client One', eventType: 'Wedding', eventDate: '2030-10-20', eventTime: '09:00:00', status: 'confirmed' }],
    [2, { id: 2, clientName: 'Client Two', eventType: 'Birthday', eventDate: '2030-10-20', eventTime: '10:30:00', status: 'pending' }],
    [3, { id: 3, clientName: 'Client Three', eventType: 'Dinner', eventDate: '2030-10-20', eventTime: '14:00:00', status: 'pending' }]
  ]);
  const empNames = { 101: { name: 'Chef Juan', job_role: 'Head Chef' }, 102: { name: 'Chef Maria', job_role: 'Sous Chef' } };

  const empMod = { exports: {} };
  vm.runInNewContext(read('Backend/Controller/employeesController.js'), {
    module: empMod,
    exports: empMod.exports,
    Number,
    String,
    Array,
    Set,
    Math,
    Date,
    Object,
    require(name) {
      if (name === '../Model/validators') return { isRealName: () => true };
      if (name === '../Model/db') {
        return {
          async query(sql, params = []) {
            if (/SELECT id, clientName, eventType, eventDate, eventTime, status FROM Bookings/i.test(sql)) {
              const b = bookingsMap.get(Number(params[0]));
              return [b ? [b] : []];
            }
            if (/FROM booking_employee_assignments a/i.test(sql) && /DATE\(b\.eventDate\)/i.test(sql)) {
              const targetId = Number(params[0]);
              const targetDate = String(params[1]).slice(0, 10);
              const filterIds = params.slice(2).map(Number);
              const out = [];
              for (const a of assignments) {
                const b = bookingsMap.get(a.booking_id);
                if (!b || b.id === targetId || b.eventDate !== targetDate) continue;
                if (filterIds.length && !filterIds.includes(a.employee_id)) continue;
                out.push({
                  employee_id: a.employee_id,
                  name: empNames[a.employee_id]?.name || 'Crew',
                  job_role: empNames[a.employee_id]?.job_role || 'Crew',
                  conflicting_booking_id: b.id,
                  clientName: b.clientName,
                  eventType: b.eventType,
                  eventDate: b.eventDate,
                  eventTime: b.eventTime,
                  status: b.status
                });
              }
              return [out];
            }
            if (/DELETE FROM booking_employee_assignments/i.test(sql)) {
              for (let i = assignments.length - 1; i >= 0; i--) {
                if (assignments[i].booking_id === Number(params[0])) assignments.splice(i, 1);
              }
              return [{ affectedRows: 1 }];
            }
            if (/INSERT INTO booking_employee_assignments/i.test(sql)) {
              assignments.push({ booking_id: Number(params[0]), employee_id: Number(params[1]) });
              return [{ affectedRows: 1 }];
            }
            return [[]];
          }
        };
      }
      throw new Error(`Unexpected dep ${name}`);
    }
  });

  // Same employee on overlapping 09:00 & 10:30 same day -> 409 Conflict
  const resOverlap = makeRes();
  await empMod.exports.setTeam({ params: { id: 2 }, user: { role: 'manager' }, body: { employeeIds: [101] } }, resOverlap);
  assert.equal(resOverlap.statusCode, 409);
  assert.match(resOverlap.payload.error, /Chef Juan/);

  // Double-booked same day with DIFFERENT employee (102) at 10:30 -> Allowed (200)!
  const resDiffCrew = makeRes();
  await empMod.exports.setTeam({ params: { id: 2 }, user: { role: 'manager' }, body: { employeeIds: [102] } }, resDiffCrew);
  assert.equal(resDiffCrew.statusCode, 200);

  // Same employee (101) at 14:00 (5 hours after 09:00) -> Allowed (200)!
  const resAfternoon = makeRes();
  await empMod.exports.setTeam({ params: { id: 3 }, user: { role: 'manager' }, body: { employeeIds: [101] } }, resAfternoon);
  assert.equal(resAfternoon.statusCode, 200);
});

test('FEFO inventory batch tracking preserves earlier expiry dates and consumes oldest expiring lots first', async () => {
  const batches = [
    { id: 1, inventory_id: 10, batch_code: 'LOT-10-INIT', qty_initial: 5, qty_remaining: 5, unit_cost: 180, expiry_date: '2026-12-05', supplier: 'Market A', received_at: '2026-12-01' }
  ];
  const invRow = { id: 10, name: 'Chicken Breast', category: 'Meat', unit: 'kg', quantity: 5, threshold: 5, good_level: 20, is_perishable: 1, expiry_date: '2026-12-05', cost_per_unit: 180, supplier: 'Market A' };

  const batchDb = {
    async query(sql, params = []) {
      if (/SELECT COUNT\(\*\) AS cnt FROM inventory_batches/i.test(sql)) {
        const cnt = batches.filter((b) => b.inventory_id === Number(params[0]) && Number(b.qty_remaining) > 0).length;
        return [[{ cnt }]];
      }
      if (/INSERT INTO inventory_batches/i.test(sql)) {
        const nextId = batches.length + 1;
        batches.push({
          id: nextId,
          inventory_id: Number(params[0]),
          batch_code: params[1],
          qty_initial: Number(params[2]),
          qty_remaining: Number(params[3]),
          unit_cost: Number(params[4]),
          expiry_date: params[5],
          supplier: params[6],
          notes: params[7],
          received_at: '2026-12-01'
        });
        return [{ insertId: nextId }];
      }
      if (/SELECT MIN\(expiry_date\) AS next_expiry[\s\S]*FROM inventory_batches/i.test(sql)) {
        const active = batches.filter((b) => b.inventory_id === Number(params[0]) && Number(b.qty_remaining) > 0 && b.expiry_date).sort((a, b) => a.expiry_date.localeCompare(b.expiry_date));
        return [[{ next_expiry: active.length ? active[0].expiry_date : null }]];
      }
      if (/UPDATE Inventory SET expiry_date = \? WHERE id = \?/i.test(sql)) {
        invRow.expiry_date = params[0];
        return [{ affectedRows: 1 }];
      }
      if (/SELECT id, batch_code, qty_remaining, expiry_date\s+FROM inventory_batches/i.test(sql)) {
        const list = batches
          .filter((b) => b.inventory_id === Number(params[0]) && Number(b.qty_remaining) > 0)
          .sort((a, b) => (a.expiry_date || '9999-99-99').localeCompare(b.expiry_date || '9999-99-99') || a.id - b.id);
        return [list];
      }
      if (/UPDATE inventory_batches SET qty_remaining = \? WHERE id = \?/i.test(sql)) {
        const hit = batches.find((b) => b.id === Number(params[1]));
        if (hit) hit.qty_remaining = Number(params[0]);
        return [{ affectedRows: 1 }];
      }
      return [[]];
    }
  };

  const batchMod = { exports: {} };
  vm.runInNewContext(read('Backend/Model/inventoryBatches.js'), {
    module: batchMod,
    exports: batchMod.exports,
    Date, Math, Number, String, Array, Object, Map,
    require: () => { throw new Error('no deps expected'); }
  });

  // Add newer lot expiring Dec 15: Inventory.expiry_date MUST remain Dec 5!
  await batchMod.exports.addBatchLot(batchDb, { inventoryId: 10, qty: 20, unitCost: 190, expiryDate: '2026-12-15', supplier: 'Supplier B' });
  assert.equal(batches.length, 2);
  assert.equal(invRow.expiry_date, '2026-12-05');

  // Consume 8 kg FEFO -> takes all 5 kg from Dec 5 lot first, then 3 kg from Dec 15 lot, and advances Inventory.expiry_date to Dec 15!
  const consumed = await batchMod.exports.consumeBatchesFEFO(batchDb, { inventoryId: 10, qty: 8 });
  assert.equal(consumed.length, 2);
  assert.equal(consumed[0].expiryDate, '2026-12-05');
  assert.equal(consumed[0].qtyTaken, 5);
  assert.equal(consumed[1].expiryDate, '2026-12-15');
  assert.equal(consumed[1].qtyTaken, 3);
  assert.equal(batches[0].qty_remaining, 0);
  assert.equal(batches[1].qty_remaining, 17);
  assert.equal(invRow.expiry_date, '2026-12-15');
});

test('crew daily_rate, attendance, and payroll payouts update assignments and Money Out idempotently', async () => {
  const assignment = { booking_id: 12, employee_id: 5, attendance_status: 'assigned', payout_amount: 600, payout_status: 'unpaid', paid_at: null, expense_id: null, employee_name: 'Chef Juan', job_role: 'Head Chef', daily_rate: 600, clientName: 'Garcia Wedding', eventType: 'Wedding', eventDate: '2030-11-10' };
  const expenses = [];
  const empMod = { exports: {} };
  vm.runInNewContext(read('Backend/Controller/employeesController.js'), {
    module: empMod,
    exports: empMod.exports,
    Number, String, Array, Set, Map, Math, Date, Object,
    require(name) {
      if (name === '../Model/validators') return { isRealName: () => true, isValidHumanText: () => true };
      if (name === '../Model/db') {
        return {
          async query(sql, params = []) {
            if (/FROM booking_employee_assignments a[\s\S]*WHERE a\.booking_id = \? AND a\.employee_id = \?/i.test(sql)) {
              return [[assignment]];
            }
            if (/SELECT id FROM catering_expenses WHERE reference_key = \?/i.test(sql)) {
              const hit = expenses.find((e) => e.reference_key === params[0]);
              return [hit ? [hit] : []];
            }
            if (/INSERT INTO catering_expenses/i.test(sql)) {
              const id = expenses.length + 1;
              expenses.push({ id, category: 'Crew Payroll & Labor', description: params[0], amount: params[1], expense_date: params[2], booking_id: params[3], source_id: params[4], reference_key: params[5], status: 'active' });
              return [{ insertId: id }];
            }
            if (/UPDATE catering_expenses SET status = 'cancelled'/i.test(sql)) {
              const hit = expenses.find((e) => e.reference_key === params[0]);
              if (hit) hit.status = 'cancelled';
              return [{ affectedRows: 1 }];
            }
            if (/UPDATE booking_employee_assignments/i.test(sql)) {
              assignment.attendance_status = params[0];
              assignment.payout_amount = params[1];
              assignment.payout_status = params[2];
              assignment.paid_at = params[3];
              assignment.expense_id = params[4];
              return [{ affectedRows: 1 }];
            }
            return [[]];
          }
        };
      }
      throw new Error(`Unexpected dep ${name}`);
    }
  });

  // Mark Present + Paid -> creates Crew Payroll & Labor expense in Money Out
  const rPaid = makeRes();
  await empMod.exports.updateAssignmentPayroll({ params: { id: 12, employeeId: 5 }, user: { role: 'admin', username: 'Admin' }, body: { attendanceStatus: 'present', payoutStatus: 'paid' } }, rPaid);
  assert.equal(rPaid.statusCode, 200);
  assert.equal(rPaid.payload.payout_amount, 600);
  assert.equal(rPaid.payload.payout_status, 'paid');
  assert.equal(expenses.length, 1);
  assert.equal(expenses[0].status, 'active');

  // Mark Absent -> zeros payout, resets unpaid, and cancels the Money Out payroll expense
  const rAbs = makeRes();
  await empMod.exports.updateAssignmentPayroll({ params: { id: 12, employeeId: 5 }, user: { role: 'admin', username: 'Admin' }, body: { attendanceStatus: 'absent' } }, rAbs);
  assert.equal(rAbs.statusCode, 200);
  assert.equal(rAbs.payload.payout_amount, 0);
  assert.equal(rAbs.payload.payout_status, 'unpaid');
  assert.equal(expenses[0].status, 'cancelled');
});

test('getBookingPrintDocs returns itemized Contract/Invoice for customer and scaled Kitchen Pull-List with FEFO lots for staff', async () => {
  const { ctrl } = loadBookingsController({
    queryFn: async (sql, params = []) => {
      if (/SELECT \* FROM Bookings WHERE id = \? LIMIT 1/i.test(sql)) {
        return [[{
          id: 55,
          clientName: 'Carla Cruz',
          email: 'carla@example.com',
          phone: '09171234567',
          address: 'Cainta, Rizal',
          eventType: 'Wedding',
          package: 'Gold 50',
          eventDate: '2030-12-20',
          eventTime: '11:00:00',
          guests: 100,
          additional_guests: 0,
          additional_cost: 0,
          transport_fee: 500,
          distance_km: 10,
          damage_fee_amount: 0,
          paymentOption: 'down',
          amountDue: 4100,
          status: 'confirmed',
          termsVersion: '2026-10-15'
        }]];
      }
      if (/SELECT \* FROM Packages WHERE name = \?/i.test(sql)) {
        return [[{ id: 3, name: 'Gold 50', price: 20000, max_guests: 50, min_guests: 30 }]];
      }
      if (/FROM booking_payments WHERE booking_id = \?/i.test(sql)) {
        return [[{ id: 1, booking_id: 55, amount: 4100, method: 'gcash', payment_kind: 'down_payment', reference_no: 'GC12345678', status: 'verified' }]];
      }
      if (/FROM PackageDishes pd/i.test(sql)) {
        return [[{ dish_id: 9, dish_name: 'Beef Caldereta', dish_category: 'Main Course', inventory_id: 21, qty_required: 2.5, ingredient_name: 'Beef Chuck', unit: 'kg', current_stock: 10 }]];
      }
      if (/FROM booking_employee_assignments a/i.test(sql)) {
        return [[{ id: 1, name: 'Chef Juan', job_role: 'Head Chef', attendance_status: 'assigned' }]];
      }
      return [[]];
    }
  });

  // Customer receives Contract/Invoice breakdown without internal pullList
  const custRes = makeRes();
  await ctrl.getBookingPrintDocs({ params: { id: 55 }, user: { role: 'customer', username: 'carla@example.com' } }, custRes);
  assert.equal(custRes.statusCode, 200);
  assert.equal(custRes.payload.contractNumber, 'NC-2030-0055');
  assert.equal(custRes.payload.pricing.totalPaid, 4100);
  assert.equal(custRes.payload.pullList, undefined);

  // Manager receives scaled Kitchen Pull-List (2.5 kg * (100/50 = 2x) = 5 kg Beef Chuck)
  const mgrRes = makeRes();
  await ctrl.getBookingPrintDocs({ params: { id: 55 }, user: { role: 'manager', username: 'Manager' } }, mgrRes);
  assert.equal(mgrRes.statusCode, 200);
  assert.equal(mgrRes.payload.pullList.paxScale, 2);
  assert.equal(mgrRes.payload.pullList.aggregatedIngredients[0].scaledQty, 5);
  assert.equal(mgrRes.payload.pullList.aggregatedIngredients[0].pullQty, 5);
  assert.equal(mgrRes.payload.pullList.crew[0].name, 'Chef Juan');
});

test('Admin bookings renders View, Accept, and Cancel actions; expired inventory losses compute accurately; 10kg dish pricing & no min-pax', () => {
  const adminHtml = read('Admin/Admin.html');
  assert.match(adminHtml, /showConfirmation\(data\.bookings\[\$\{realIdx\}\]\)/);
  assert.match(adminHtml, /adminHandleBookingDecision\('\$\{auditEscape\(b\.id\)\}', 'confirmed'\)/);
  assert.match(adminHtml, /adminHandleBookingDecision\('\$\{auditEscape\(b\.id\)\}', 'cancelled'\)/);
  assert.match(adminHtml, /Cancel Booking/);
  assert.doesNotMatch(adminHtml, /id="mn-min"/);
  assert.doesNotMatch(adminHtml, /50 pax/);
  assert.match(adminHtml, /Price per 10 kg/);

  const dbCode = read('Backend/Model/db.js');
  assert.match(dbCode, /'Pork Hamonado': 3000/);
  assert.match(dbCode, /nardsDishPrices10Kg_2026_12_v1/);

  // Test computeExpiredInventoryLosses + clickable FEFO badge in operations-extras.js
  const opsCode = read('Admin/operations-extras.js');
  assert.match(opsCode, /onclick="window\.openInventoryBatchesModal\(/);
  const ctx = {
    window: {},
    document: { getElementById: () => null, querySelector: () => null, createElement: () => ({ style: {}, className: '', addEventListener() {} }), body: { appendChild() {} } },
    sessionStorage: { getItem: () => null },
    Date, Math, Number, String, Array, Object, Set, Map, JSON
  };
  vm.runInNewContext(opsCode, ctx);
  const losses = ctx.window.computeExpiredInventoryLosses([
    {
      name: 'Chicken Breast',
      unit: 'kg',
      isPerishable: true,
      stock: 25,
      costPerUnit: 200,
      batches: [
        { batch_code: 'LOT-OLD', qty_remaining: 5, unit_cost: 180, expiry_date: '2020-01-01' },
        { batch_code: 'LOT-NEW', qty_remaining: 20, unit_cost: 210, expiry_date: '2099-12-31' },
        { batch_code: 'LOT-EMPTY', qty_remaining: 0, unit_cost: 180, expiry_date: '2020-01-01' }
      ]
    },
    {
      name: 'Fresh Milk',
      unit: 'L',
      isPerishable: true,
      stock: 3,
      costPerUnit: 95,
      expiryDate: '2020-05-01',
      batches: []
    }
  ]);
  assert.equal(losses.expiredItemCount, 2);
  assert.equal(losses.totalExpiredUnits, 8);
  // 5 * 180 (900) + 3 * 95 (285) = 1185
  assert.equal(losses.totalLossAmount, 1185);
});

test('Manager confirmation unlocks Admin Accept/Decline and Admin decision is visible on Manager', async () => {
  const state = {
    status: 'pending',
    manager_confirmed: 0,
    manager_confirmed_by: null,
    admin_decision: 'pending',
    admin_decision_by: null,
    stock: 20
  };
  const { ctrl } = loadBookingsController({
    queryFn: async (sql, params = []) => {
      if (/SELECT id, package, status, eventDate/i.test(sql)) {
        return [[{
          id: 88,
          package: 'Silver 50',
          status: state.status,
          eventDate: '2030-11-12',
          eventTime: '10:00:00',
          guests: 50,
          selected_menus: null,
          manager_confirmed: state.manager_confirmed,
          manager_confirmed_by: state.manager_confirmed_by,
          admin_decision: state.admin_decision,
          admin_decision_by: state.admin_decision_by
        }]];
      }
      if (/SELECT COUNT\(\*\) AS cnt/i.test(sql)) return [[{ cnt: 0 }]];
      if (/SELECT id FROM Bookings WHERE DATE/i.test(sql)) return [[]];
      if (/FROM booking_deployed_assets/i.test(sql)) return [[]];
      if (/SELECT id FROM Packages/i.test(sql)) return [[{ id: 9 }]];
      if (/SELECT max_guests, min_guests FROM Packages/i.test(sql)) return [[{ max_guests: 50, min_guests: 0 }]];
      if (/FROM \(SELECT DISTINCT dish_id FROM PackageDishes/i.test(sql)) {
        return [[{ inventory_id: 15, name: 'Pork Belly', current_stock: state.stock, required_qty: 5 }]];
      }
      if (/UPDATE Inventory SET quantity = \?/i.test(sql)) {
        state.stock = params[0];
        return [{ affectedRows: 1 }];
      }
      if (/UPDATE Bookings SET status = \?, cancellationReason = NULL, manager_confirmed = 1, manager_confirmed_by = \?/i.test(sql)) {
        state.status = params[0];
        state.manager_confirmed = 1;
        state.manager_confirmed_by = params[1];
        state.admin_decision = 'pending';
        state.admin_decision_by = null;
        return [{ affectedRows: 1 }];
      }
      if (/UPDATE Bookings SET status = \?, cancellationReason = NULL, manager_confirmed = 1, admin_decision = 'accepted'/i.test(sql)) {
        state.status = params[0];
        state.admin_decision = 'accepted';
        state.admin_decision_by = params[1];
        return [{ affectedRows: 1 }];
      }
      if (/UPDATE Bookings SET status = \?, cancellationReason = \?, admin_decision = 'declined'/i.test(sql)) {
        state.status = params[0];
        state.admin_decision = 'declined';
        state.admin_decision_by = params[2];
        return [{ affectedRows: 1 }];
      }
      if (/^\s*SELECT/i.test(sql)) return [[]];
      return [{ affectedRows: 1 }];
    }
  });

  // 1. Admin CAN confirm a Pending booking directly with NO additional approval required
  const directAdminRes = makeRes();
  await ctrl.updateBookingStatus({
    params: { id: 88 },
    user: { role: 'admin', username: 'admin_boss' },
    body: { status: 'confirmed', adminDecision: 'accepted' }
  }, directAdminRes);
  assert.equal(directAdminRes.statusCode, 200);
  assert.equal(directAdminRes.payload.inventoryDeducted, true);
  assert.equal(directAdminRes.payload.managerConfirmed, true);
  assert.equal(directAdminRes.payload.adminDecision, 'accepted');
  assert.equal(directAdminRes.payload.adminDecisionBy, 'admin_boss');
  assert.equal(state.stock, 15);

  // Reset to pending for Manager-first -> Admin Approval test
  state.status = 'pending';
  state.manager_confirmed = 0;
  state.manager_confirmed_by = null;
  state.admin_decision = 'pending';
  state.admin_decision_by = null;
  state.stock = 20;

  // 2. Manager confirms booking -> stock deducted, managerConfirmed=true, adminDecision='pending' (needs Admin approval)
  const mgrRes = makeRes();
  await ctrl.updateBookingStatus({
    params: { id: 88 },
    user: { role: 'manager', username: 'mgr_ana' },
    body: { status: 'confirmed' }
  }, mgrRes);
  assert.equal(mgrRes.statusCode, 200);
  assert.equal(mgrRes.payload.inventoryDeducted, true);
  assert.equal(mgrRes.payload.managerConfirmed, true);
  assert.equal(mgrRes.payload.adminDecision, 'pending');
  assert.equal(state.stock, 15);

  // 3. Admin accepts Manager-confirmed booking -> stock NOT double-deducted, adminDecision='accepted'
  const admAcceptRes = makeRes();
  await ctrl.updateBookingStatus({
    params: { id: 88 },
    user: { role: 'admin', username: 'admin_boss' },
    body: { status: 'confirmed', adminDecision: 'accepted' }
  }, admAcceptRes);
  assert.equal(admAcceptRes.statusCode, 200);
  assert.equal(admAcceptRes.payload.inventoryDeducted, false);
  assert.equal(admAcceptRes.payload.adminDecision, 'accepted');
  assert.equal(admAcceptRes.payload.adminDecisionBy, 'admin_boss');
  assert.equal(state.stock, 15);

  // 4. Reset to Manager-confirmed pending Admin review and test Admin Decline restores stock
  state.status = 'confirmed';
  state.manager_confirmed = 1;
  state.admin_decision = 'pending';
  state.admin_decision_by = null;
  const admDeclineRes = makeRes();
  await ctrl.updateBookingStatus({
    params: { id: 88 },
    user: { role: 'admin', username: 'admin_boss' },
    body: { status: 'cancelled', adminDecision: 'declined', cancellationReason: 'Double check date unavailable' }
  }, admDeclineRes);
  assert.equal(admDeclineRes.statusCode, 200);
  assert.equal(admDeclineRes.payload.stockRestored, true);
  assert.equal(admDeclineRes.payload.adminDecision, 'declined');
  assert.equal(state.stock, 20);

  // 5. Verify Admin shows Accept/Decline on Pending OR Manager-confirmed; Manager shows Admin approval status
  const adminHtml = read('Admin/Admin.html');
  assert.match(adminHtml, /b\.status === 'Pending' \|\| \(b\.managerConfirmed && b\.status === 'Confirmed'/);
  assert.match(adminHtml, /Pending — Admin Can Confirm Directly/);
  assert.match(adminHtml, /Admin: Accepted/);

  const managerHtml = read('Manager/Manager.html');
  assert.match(managerHtml, /Admin: Accepted/);
  assert.match(managerHtml, /Awaiting Admin/);
  assert.match(managerHtml, /Admin: Declined/);
  assert.match(managerHtml, /Accepted by Admin/);
});

test('Sales Monitoring renders Money Losses; Perishable/Expiry is plain text; Completed bookings sync to Client Records', () => {
  // 1. Inventory Perishable / Expiry uses plain text (no clickable badge), keeping FEFO Lots button clickable
  const opsCode = read('Admin/operations-extras.js');
  assert.doesNotMatch(opsCode, /const expPill\s*=/);
  assert.match(opsCode, /const expText\s*=\s*'<span style="color:'/);
  assert.match(opsCode, /onclick="window\.openInventoryBatchesModal\(/);

  // 2. Sales Monitoring displays Money Losses (expired inventory + disposed movements + unpaid damage)
  const domMap = new Map();
  const makeEl = (id) => {
    const el = {
      id, value: '', textContent: '', innerHTML: '', style: {}, className: '',
      _children: [], parentElement: null,
      appendChild(c) { this._children.push(c); if (c.id === 'sales-damage-sub') this._sub = c; },
      querySelector(sel) { return sel === '#sales-damage-sub' ? this._sub || null : null; },
      querySelectorAll() { return []; }
    };
    domMap.set(id, el);
    return el;
  };
  ['sales-period', 'sales-year', 'sales-week', 'sales-range', 'sales-total', 'sales-money-out',
   'sales-money-losses', 'sales-money-losses-sub', 'sales-money-losses-badge', 'sales-net-after-losses',
   'sales-profit', 'sales-bookings', 'sales-avg', 'sales-best-label', 'sales-best', 'sales-title-rev',
   'sales-title-count', 'sales-month-chart', 'sales-count-chart', 'sales-money-in-sources',
   'sales-money-out-sources', 'sales-money-losses-sources', 'sales-money-losses-tbody',
   'sales-expenses-tbody', 'sales-by-status', 'sales-by-type'].forEach(makeEl);
  domMap.get('sales-period').value = 'monthly';
  domMap.get('sales-year').value = '2026';

  const sCtx = {
    document: { getElementById: (id) => domMap.get(id) || makeEl(id), createElement: () => makeEl('dyn') },
    window: {
      _salesExpensesCache: [],
      _salesMovementsCache: [
        { id: 91, item_type: 'ingredient', item_id: 2, item_name: 'Shrimp', change_qty: -3, reason: 'Expired FEFO lot disposed', created_at: '2026-06-10' }
      ],
      computeExpiredInventoryLosses: () => ({
        totalLossAmount: 900,
        totalExpiredUnits: 5,
        expiredItemCount: 1,
        details: [{ name: 'Chicken Breast', unit: 'kg', expiredQty: 5, lossAmount: 900, expiryDate: '2026-06-01' }]
      })
    },
    data: {
      bookings: [
        { id: 'DB-10', status: 'Completed', date: '2026-06-15', client: 'Elena Cruz', amount: 20000, transportFee: 500, addCost: 0, addGuests: 0, damageFee: 400, damageFeePaid: false }
      ],
      inventory: [
        { id: 2, name: 'Shrimp', costPerUnit: 300, unit: 'kg', stock: 10 }
      ]
    },
    fmtMoney: (n) => '₱' + Number(n || 0).toLocaleString('en-PH'),
    auditEscape: (s) => String(s || ''),
    API: 'http://localhost',
    openModal() {}, closeModal() {}, notify() {},
    Date, Math, Number, String, Array, Object, Set, Map, JSON
  };
  sCtx.window.document = sCtx.document;
  sCtx.globalThis = sCtx;
  vm.runInNewContext(read('Admin/sales-analytics.js'), sCtx);
  sCtx.renderSalesAnalytics();

  // Expired inventory (900) + disposed Shrimp (3 * 300 = 900) + unpaid damage (400) = 2,200
  assert.equal(domMap.get('sales-money-losses').textContent, '₱2,200');
  assert.match(domMap.get('sales-money-losses-tbody').innerHTML, /Expired Perishable Stock/);
  assert.match(domMap.get('sales-money-losses-tbody').innerHTML, /Disposed \/ Spoiled Stock/);
  assert.match(domMap.get('sales-money-losses-tbody').innerHTML, /Unpaid Damage Losses/);
  assert.match(domMap.get('sales-net-after-losses').textContent, /17,800/);

  // 3. Completed bookings automatically sync into Client Records in Admin, Manager, and Staff
  for (const portal of ['Admin/Admin.html', 'Manager/Manager.html', 'Staff/Staff.html']) {
    const html = read(portal);
    const fnStart = html.indexOf('function syncCompletedBookingsToClients()');
    assert.ok(fnStart >= 0, `${portal} must define syncCompletedBookingsToClients`);
    const fnEnd = html.indexOf('function renderClients()', fnStart);
    const fnCode = html.slice(fnStart, fnEnd);
    const cCtx = {
      data: {
        clients: [],
        bookings: [
          { id: 'DB-77', client: 'Marco Reyes', email: 'marco@example.com', phone: '09171234567', venue: 'Manila Hotel', status: 'Completed', archived: false },
          { id: 'DB-78', client: 'Pending Only', email: 'pending@example.com', phone: '09170000000', venue: 'QC', status: 'Pending', archived: false }
        ]
      },
      uid: (p) => `${p}-1`,
      String, Array, Boolean
    };
    vm.runInNewContext(fnCode, cCtx);
    const changed = cCtx.syncCompletedBookingsToClients();
    assert.equal(changed, true);
    assert.equal(cCtx.data.clients.length, 1);
    assert.equal(cCtx.data.clients[0].name, 'Marco Reyes');
    assert.equal(cCtx.data.clients[0].email, 'marco@example.com');
  }
});

test('150 max pax & 3-digit input cap enforced across Customer form, internal booking forms, and bookingsController', async () => {
  const custHtml = read('Customer/index.html');
  assert.match(custHtml, /id="event-pax"[^>]*max="150"[^>]*maxlength="3"/);
  assert.match(custHtml, /id="additional-guests"[^>]*max="150"[^>]*maxlength="3"/);

  // Run Customer sanitizePaxInput in VM to verify 10000000000000 -> 100 (3 digits) and 999 -> 150 cap
  const sanStart = custHtml.indexOf('const MAX_CATERING_PAX = 150;');
  const sanEnd = custHtml.indexOf('function checkEventPaxField()', sanStart);
  assert.ok(sanStart >= 0 && sanEnd > sanStart);
  const sanCtx = { Number, String, Math, parseInt, isFinite: Number.isFinite };
  vm.runInNewContext(custHtml.slice(sanStart, sanEnd), sanCtx);
  const inp1 = { value: '10000000000000' };
  sanCtx.sanitizePaxInput(inp1, 150);
  assert.equal(inp1.value, '100');
  const inp2 = { value: '999' };
  sanCtx.sanitizePaxInput(inp2, 150);
  assert.equal(inp2.value, '150');
  const inp3 = { value: '120' };
  sanCtx.sanitizePaxInput(inp3, 100);
  assert.equal(inp3.value, '100');

  // Verify internal forms & booking-form.js enforce max 150
  assert.match(read('Admin/Admin.html'), /id="bk-pax"[^>]*max="150"[^>]*maxlength="3"/);
  assert.match(read('Admin/Admin.html'), /id="bk-addguests"[^>]*max="150"[^>]*maxlength="3"/);
  assert.match(read('Manager/Manager.html'), /id="bk-pax"[^>]*max="150"[^>]*maxlength="3"/);
  assert.match(read('Manager/Manager.html'), /id="bk-addguests"[^>]*max="150"[^>]*maxlength="3"/);
  assert.match(read('Staff/Staff.html'), /id="bk-guests"[^>]*max="150"[^>]*maxlength="3"/);
  assert.match(read('Admin/booking-form.js'), /var MAX_CATERING_PAX = 150;/);

  // Verify backend createBooking rejects >150 customPax, additionalGuests, or combined package + additionalGuests
  const { ctrl } = loadBookingsController({
    queryFn: async (sql) => {
      if (/FROM Packages/i.test(sql)) {
        return [[{ id: 1, name: 'Package 100', price: 35000, max_guests: 100, min_guests: 0, main_course_limit: 0, dessert_limit: 0 }]];
      }
      if (/SELECT COUNT\(\*\) AS cnt/i.test(sql)) return [[{ cnt: 0 }]];
      if (/SELECT id FROM Bookings/i.test(sql)) return [[]];
      if (/^\s*SELECT/i.test(sql)) return [[]];
      return [{ insertId: 101, affectedRows: 1 }];
    }
  });

  const makeReq = (body, multipart = false) => ({
    body,
    is: (t) => multipart && t === 'multipart/form-data',
    internalBooking: !multipart,
    user: { role: multipart ? 'customer' : 'manager', username: 'test@example.com' }
  });

  const rCustomOver = makeRes();
  await ctrl.createBooking(makeReq({
    clientName: 'Juan Dela Cruz', address: 'Brgy. San Juan, Cainta, Rizal',
    eventType: 'Wedding', package: 'Package 100', eventDate: '2030-12-20',
    eventTime: '10:00', phone: '09171234567', customPax: '151', guests: '151', paymentOption: 'down', termsAccepted: 'true'
  }, true), rCustomOver);
  assert.equal(rCustomOver.statusCode, 400);
  assert.match(rCustomOver.payload.error, /150/);

  const rAddOver = makeRes();
  await ctrl.createBooking(makeReq({
    clientName: 'Juan Dela Cruz', address: 'Brgy. San Juan, Cainta, Rizal',
    eventType: 'Wedding', package: 'Package 100', eventDate: '2030-12-20',
    eventTime: '10:00', phone: '09171234567', additionalGuests: '10000000000000', guests: '100', paymentOption: 'down', termsAccepted: 'true'
  }, true), rAddOver);
  assert.equal(rAddOver.statusCode, 400);
  assert.match(rAddOver.payload.error, /150/);

  const rCombinedOver = makeRes();
  await ctrl.createBooking(makeReq({
    clientName: 'Juan Dela Cruz', address: 'Brgy. San Juan, Cainta, Rizal',
    eventType: 'Wedding', package: 'Package 100', eventDate: '2030-12-20',
    eventTime: '10:00', phone: '09171234567', additionalGuests: '60', guests: '100', paymentOption: 'down', termsAccepted: 'true'
  }, true), rCombinedOver);
  assert.equal(rCombinedOver.statusCode, 400);
  assert.match(rCombinedOver.payload.error, /150/);
});
