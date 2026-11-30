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

function createFakeDateClass(isoNow) {
  const fixedMs = new globalThis.Date(isoNow).getTime();
  return class FakeDate extends globalThis.Date {
    constructor(...args) {
      if (args.length === 0) super(fixedMs);
      else super(...args);
    }
    static now() { return fixedMs; }
  };
}

function loadBookingsController({ isoNow = '2026-11-30T04:00:00.000Z', queryFn, connQueryFn } = {}) {
  const mod = { exports: {} };
  const FakeDate = createFakeDateClass(isoNow);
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
    Date: FakeDate,
    Intl,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    JSON,
    RegExp,
    Error,
    console,
    require(name) {
      if (name === '../Model/db') return pool;
      if (name === '../Model/audit') return { writeAudit: async () => {} };
      if (name === '../Model/validators') return require(path.join(root, 'Backend/Model/validators.js'));
      if (name === '../Model/notifications') return { notify: async () => {} };
      if (name === '../Model/address') return require(path.join(root, 'Backend/Model/address.js'));
      if (name === '../Model/stockMovements') return { logStockMovement: async () => {} };
      if (name === 'stripe') return () => ({});
      throw new Error(`Unexpected dependency ${name}`);
    }
  });
  return { ctrl: mod.exports, queries };
}

test('3-day booking rule enforces today + 3 days (Nov 30 -> Dec 3) in bookingsController', async () => {
  const queryFn = async (sql) => {
    if (/FROM\s+MenuPackages/i.test(sql)) {
      return [[{ id: 1, name: 'Package A', price: 25000, max_guests: 50, main_course_limit: 0, dessert_limit: 0 }]];
    }
    if (/SELECT COUNT\(\*\)\s+AS n/i.test(sql)) return [[{ n: '0' }]];
    if (/FROM\s+Bookings\s+WHERE/i.test(sql)) return [[]];
    if (/INSERT INTO Bookings/i.test(sql)) return [{ insertId: 42 }];
    return [[]];
  };
  const { ctrl } = loadBookingsController({ isoNow: '2026-11-30T04:00:00.000Z', queryFn });

  const tooSoonRes = makeRes();
  await ctrl.createBooking({
    user: null,
    is: () => false,
    body: {
      clientName: 'Juan Dela Cruz',
      email: 'juan@gmail.com',
      phone: '09171234567',
      address: '12 Rizal St, Brgy. San Juan, Cainta, Rizal',
      eventType: 'Birthday',
      package: 'Package A',
      eventDate: '2026-12-02',
      eventTime: '10:00',
      guests: 50
    }
  }, tooSoonRes);
  assert.equal(tooSoonRes.statusCode, 400);
  assert.match(tooSoonRes.payload.error, /at least 3 days/i);

  const invalidCalendarRes = makeRes();
  await ctrl.createBooking({
    user: null,
    is: () => false,
    body: {
      clientName: 'Juan Dela Cruz',
      email: 'juan@gmail.com',
      phone: '09171234567',
      address: '12 Rizal St, Brgy. San Juan, Cainta, Rizal',
      eventType: 'Birthday',
      package: 'Package A',
      eventDate: '2026-11-31',
      eventTime: '10:00',
      guests: 50
    }
  }, invalidCalendarRes);
  assert.equal(invalidCalendarRes.statusCode, 400);

  const okRes = makeRes();
  await ctrl.createBooking({
    user: null,
    is: () => false,
    body: {
      clientName: 'Juan Dela Cruz',
      email: 'juan@gmail.com',
      phone: '09171234567',
      address: '12 Rizal St, Brgy. San Juan, Cainta, Rizal',
      eventType: 'Birthday',
      package: 'Package A',
      eventDate: '2026-12-03',
      eventTime: '10:00',
      guests: 50
    }
  }, okRes);
  assert.equal(okRes.statusCode, 201);
  assert.equal(okRes.payload.bookingId, 42);
});

test('3-day notice and business hours also apply to reschedule requests', async () => {
  const bookingRow = {
    id: 9,
    clientName: 'Juan Dela Cruz',
    email: 'juan@gmail.com',
    status: 'confirmed',
    eventDate: '2026-12-10',
    eventTime: '10:00'
  };
  const { ctrl } = loadBookingsController({
    isoNow: '2026-11-30T04:00:00.000Z',
    queryFn: async (sql) => {
      if (/SELECT \* FROM Bookings WHERE id = \?/i.test(sql)) return [[bookingRow]];
      if (/UPDATE Bookings SET/i.test(sql)) return [{ affectedRows: 1 }];
      return [[]];
    }
  });

  const soonRes = makeRes();
  await ctrl.requestChange({
    params: { id: 9 },
    body: {
      email: 'juan@gmail.com',
      type: 'reschedule',
      reason: 'Need to move the celebration due to travel.',
      newDate: '2026-12-02',
      newTime: '10:00'
    }
  }, soonRes);
  assert.equal(soonRes.statusCode, 400);
  assert.match(soonRes.payload.error, /at least 3 days/i);

  const lateHourRes = makeRes();
  await ctrl.requestChange({
    params: { id: 9 },
    body: {
      email: 'juan@gmail.com',
      type: 'reschedule',
      reason: 'Need to move the celebration due to travel.',
      newDate: '2026-12-03',
      newTime: '21:00'
    }
  }, lateHourRes);
  assert.equal(lateHourRes.statusCode, 400);
  assert.match(lateHourRes.payload.error, /8:00 AM to 6:00 PM/i);

  const okRes = makeRes();
  await ctrl.requestChange({
    params: { id: 9 },
    body: {
      email: 'juan@gmail.com',
      type: 'reschedule',
      reason: 'Need to move the celebration due to travel.',
      newDate: '2026-12-03',
      newTime: '14:00'
    }
  }, okRes);
  assert.equal(okRes.statusCode, 200);
});

test('Customer index and Admin booking-form enforce today + 3 days (Nov 30 -> Dec 3)', () => {
  const FakeDate = createFakeDateClass('2026-11-30T04:00:00.000Z');
  const custHtml = read('Customer/index.html');
  assert.ok(custHtml.includes('id="distance-msg"'), 'Missing #distance-msg element');
  assert.ok(custHtml.includes("fetch('/bookings/calendar')"), 'Calendar should use public /bookings/calendar');
  assert.ok(custHtml.includes("Authorization: 'Bearer ' + token"), 'Customer bookings fetch must send Bearer token');
  assert.ok(!custHtml.includes('image/webp'), 'Customer receipt accept should match backend JPEG/PNG upload filter');

  const startFn = custHtml.indexOf('function custManilaDateStr');
  const endFn = custHtml.indexOf('function custCalStatusKey', startFn);
  assert.notEqual(startFn, -1);
  assert.notEqual(endFn, -1);
  const custCtx = { Date: FakeDate, Intl };
  vm.runInNewContext(custHtml.slice(startFn, endFn), custCtx);
  assert.equal(custCtx.custCalTodayStr(), '2026-11-30');
  assert.equal(custCtx.minBookingStr(), '2026-12-03');

  const bookingFormJs = read('Admin/booking-form.js');
  const formCtx = {
    window: {},
    document: { getElementById: () => null, querySelectorAll: () => [], addEventListener: () => {} },
    Date: FakeDate,
    Intl,
    console
  };
  vm.runInNewContext(bookingFormJs, formCtx);
  assert.match(bookingFormJs, /bookings require at least 3 days advance notice/i);
  assert.match(bookingFormJs, /manilaDateStr\(3\)/);
});

test('chatController uses 3-day rule, validates calendar dates, and treats COUNT "0" as available', async () => {
  const FakeDate = createFakeDateClass('2026-11-30T04:00:00.000Z');
  const mod = { exports: {} };
  vm.runInNewContext(read('Backend/Controller/chatController.js'), {
    module: mod,
    exports: mod.exports,
    process: { env: {} },
    Date: FakeDate,
    Intl,
    Math,
    Number,
    String,
    Object,
    Array,
    RegExp,
    console,
    require(name) {
      if (name === '../Model/db') {
        return {
          query: async (sql) => {
            if (/SELECT COUNT\(\*\)\s+AS n/i.test(sql)) return [[{ n: '0' }]];
            if (/FROM\s+(?:Menu)?Packages/i.test(sql)) return [[{ id: 1, name: 'Package A', price: 25000, max_guests: 50, main_course_limit: 4, dessert_limit: 2 }]];
            return [[]];
          }
        };
      }
      if (name === '../Model/address') return require(path.join(root, 'Backend/Model/address.js'));
      throw new Error(`Unexpected dependency ${name}`);
    }
  });

  const soonRes = makeRes();
  await mod.exports.chat({ body: { message: 'Book Package A on December 2' } }, soonRes);
  assert.match(soonRes.payload.reply, /at least 3 days advance notice/i);

  const fakeDateRes = makeRes();
  await mod.exports.chat({ body: { message: 'Is 2026-02-30 available?' } }, fakeDateRes);
  assert.doesNotMatch(fakeDateRes.payload.reply, /fully booked/i);

  const availRes = makeRes();
  await mod.exports.chat({ body: { message: 'Book Package A on 2026-12-03' } }, availRes);
  assert.match(availRes.payload.reply, /is open/i);

  const pkgRes = makeRes();
  await mod.exports.chat({ body: { message: 'Package A price' } }, pkgRes);
  assert.match(pkgRes.payload.reply, /50 pax/);
});

test('confirming booking with pre-staged deployed assets does not double deduct CateringAssets', async () => {
  const assetDeductions = [];
  const connQuery = async (sql, params = []) => {
    if (/FROM\s+Bookings\s+WHERE\s+id\s*=\s*\?/i.test(sql)) {
      return [[{
        id: 55, status: 'pending', package: 'Package A', guests: 50, eventDate: '2026-12-10',
        eventTime: '10:00', selected_menus: '[]', email: 'client@gmail.com', clientName: 'Maria Santos'
      }]];
    }
    if (/FROM\s+booking_deployed_assets/i.test(sql)) {
      return [[{ asset_id: 1, asset_name: 'Monoblock Chairs', unit: 'pcs', qty_deployed: 20 }]];
    }
    if (/FROM\s+(?:Menu)?Packages/i.test(sql)) return [[{ id: 1, name: 'Package A', max_guests: 50 }]];
    if (/FROM\s+PackageDishes/i.test(sql)) return [[]];
    if (/FROM\s+PackageAssets/i.test(sql)) return [[{ asset_id: 1, name: 'Monoblock Chairs', qty_required: 50, current_stock: 100 }]];
    if (/SELECT\s+id,\s*name,\s*unit,\s*quantity\s+FROM\s+CateringAssets/i.test(sql)) {
      return [[{ id: 1, name: 'Monoblock Chairs', unit: 'pcs', quantity: 100 }]];
    }
    if (/UPDATE\s+CateringAssets\s+SET\s+quantity\s*=/i.test(sql)) {
      assetDeductions.push({ sql, params });
      return [{ affectedRows: 1 }];
    }
    if (/SELECT COUNT\(\*\)\s+AS cnt/i.test(sql)) return [[{ cnt: '0' }]];
    if (/SELECT id FROM Bookings WHERE/i.test(sql)) return [[]];
    return [{ affectedRows: 1 }];
  };
  const { ctrl } = loadBookingsController({ queryFn: connQuery, connQueryFn: connQuery });
  const res = makeRes();
  await ctrl.updateBookingStatus({
    user: { id: 2, role: 'manager', username: 'mgr' },
    params: { id: 55 },
    body: { status: 'confirmed' }
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(assetDeductions.length, 1, 'CateringAssets should only be deducted once when deployed assets exist');
  assert.equal(assetDeductions[0].params[0], 80); // 100 - 20 = 80
});

test('completing booking calculates damage fee from CateringAssets retail_price even if payload omits unitPrice', async () => {
  const updateCalls = [];
  const connQuery = async (sql, params = []) => {
    if (/FROM\s+Bookings\s+WHERE\s+id\s*=\s*\?/i.test(sql)) {
      return [[{
        id: 71, status: 'confirmed', package: 'Package A', guests: 50, eventDate: '2026-12-10',
        eventTime: '10:00', email: 'client@gmail.com', clientName: 'Maria Santos'
      }]];
    }
    if (/FROM\s+booking_deployed_assets\s+bda/i.test(sql)) {
      return [[{
        asset_id: 3, name: 'Monoblock Chairs', current_stock: 50,
        damaged_qty: 0, retail_price: 250, required_qty: 50, from_deployed: 1
      }]];
    }
    if (/UPDATE\s+Bookings\s+SET/i.test(sql)) {
      updateCalls.push(params);
      return [{ affectedRows: 1 }];
    }
    return [{ affectedRows: 1 }];
  };
  const { ctrl } = loadBookingsController({ queryFn: connQuery, connQueryFn: connQuery });
  const res = makeRes();
  await ctrl.updateBookingStatus({
    user: { id: 2, role: 'manager', username: 'mgr' },
    params: { id: 71 },
    body: {
      status: 'completed',
      damagedAssets: [{ asset_id: 3, damaged_qty: 4 }]
    }
  }, res);
  assert.equal(res.statusCode, 200);
  const feeUpdate = updateCalls.find((p) => p.includes(1000));
  assert.ok(feeUpdate, 'Expected auto-calculated damage fee of 4 * 250 = 1000 in booking update');
});

test('requireInternalUser rejects customer tokens while requireAnyUser permits them', async () => {
  process.env.AUTH_TOKEN_SECRET = process.env.AUTH_TOKEN_SECRET || 'test-secret';
  const authMod = require(path.join(root, 'Backend/Middleware/authMiddleware.js'));
  const customerToken = authMod.createAuthToken({ id: 10, role: 'customer', username: 'a@gmail.com', name: 'Customer A' });
  let nextCalled = false;
  const custReq = { headers: { authorization: 'Bearer ' + customerToken } };
  const custRes = makeRes();
  authMod.requireInternalUser(custReq, custRes, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(custRes.statusCode, 401);

  nextCalled = false;
  authMod.requireAnyUser({ headers: { authorization: 'Bearer ' + customerToken } }, makeRes(), () => { nextCalled = true; });
  assert.equal(nextCalled, true);
});

test('packagesController marks packages unavailable when all main dishes have insufficient ingredients', async () => {
  const mod = { exports: {} };
  vm.runInNewContext(read('Backend/Controller/packagesController.js'), {
    module: mod,
    exports: mod.exports,
    Number,
    String,
    Math,
    Array,
    Object,
    console,
    require(name) {
      if (name === '../Model/db') {
        return {
          query: async (sql) => {
            if (/FROM Packages ORDER BY/i.test(sql)) return [[{ id: 1, name: 'Package A', main_course_limit: 4, dessert_limit: 0 }]];
            if (/FROM Dishes/i.test(sql)) return [[{ id: 10, category: 'Beef' }, { id: 11, category: 'Pork' }]];
            return [[]];
          }
        };
      }
      if (name === '../Model/notifications') return { notify: async () => {} };
      if (name === '../Model/stockMovements') return { createApprovalRequest: async () => 1 };
      if (name === './dishesController') {
        return {
          buildDishAvailabilityMap: async () => new Map([
            [10, [{ name: 'Broccoli' }]],
            [11, [{ name: 'Pork' }]]
          ])
        };
      }
      throw new Error(`Unexpected dependency ${name}`);
    }
  });
  const res = makeRes();
  await mod.exports.getAllPackages({}, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload[0].is_available, false);
  assert.ok(res.payload[0].unavailable_items.length > 0);
});

test('address validator accepts valid NCR / BGC address and does not flag acronyms as gibberish', () => {
  const { validatePhilippineAddress } = require(path.join(root, 'Backend/Model/address.js'));
  const res = validatePhilippineAddress('10 High St., BGC, Taguig, NCR');
  assert.equal(res.valid, true);
});

test('name-validator rejects placeholder words and Admin cannot delete via removeDashBooking', () => {
  const validatorCtx = { window: {} };
  vm.runInNewContext(read('Customer/name-validator.js'), validatorCtx);
  assert.equal(validatorCtx.window.isRealName('None Unknown'), false);
  assert.equal(validatorCtx.window.isRealName('Juan Dela Cruz'), true);

  const adminHtml = read('Admin/Admin.html');
  assert.doesNotMatch(adminHtml, /async function removeDashBooking[\s\S]{0,400}method:\s*'DELETE'/);
});

test('sales-analytics includes ingredient stock restocks in Money Out', () => {
  const salesJs = read('Admin/sales-analytics.js');
  assert.match(salesJs, /itemType !== 'inventory' && itemType !== 'ingredient'/);
});
