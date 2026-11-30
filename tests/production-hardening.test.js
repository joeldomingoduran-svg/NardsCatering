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
