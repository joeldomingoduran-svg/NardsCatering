const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const portals = ['Admin/Admin.html', 'Manager/Manager.html', 'Staff/Staff.html'];
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

function extract(source, signature) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, signature);
  const end = source.indexOf('\n}', start);
  assert.notEqual(end, -1, signature);
  return source.slice(start, end + 2);
}

for (const portal of portals) {
  test(`${portal}: package modal opens with the guest limit field`, async () => {
    const html = read(portal);
    const elements = {};
    for (const id of ['mn-modal-title', 'mn-name', 'mn-price', 'mn-min', 'mn-max', 'mn-assets-container', 'mn-dishes-container', 'mn-freebies-container']) {
      assert.ok(html.includes(`id="${id}"`), `Missing ${id}`);
      elements[id] = { value: '', innerHTML: '', textContent: '' };
    }
    let opened = '';
    let message = '';
    const context = {
      API: '', assetsList: [], dishesList: [],
      document: { getElementById: (id) => elements[id] },
      fetch: async () => ({ ok: true, json: async () => [] }),
      updateAssetEmptyMsg() {}, updateDishEmptyMsg() {}, updateFreebieEmptyMsg() {},
      openModal(id) { opened = id; }, notify(text) { message = text; }, editPackageId: null
    };
    vm.runInNewContext(extract(html, 'async function openMenuModal(packageId)'), context);
    await context.openMenuModal();
    assert.equal(opened, 'menu-modal');
    opened = '';
    context.fetch = async () => ({ ok: false });
    await context.openMenuModal(1);
    assert.equal(opened, '');
    assert.match(message, /Could not load/);
  });

  test(`${portal}: package save includes the selected guest limit`, async () => {
    const html = read(portal);
    const values = { 'mn-name': 'Gold', 'mn-price': '1000', 'mn-min': '25', 'mn-max': '100' };
    let request;
    let closed = false;
    const context = {
      API: '', packagesList: [], editPackageId: null,
      document: { getElementById: (id) => ({ value: values[id] }), querySelectorAll: () => [] },
      fetch: async (url, options) => { request = { url, body: JSON.parse(options.body) }; return { ok: true }; },
      closeModal() { closed = true; }, renderMenuCards() {}, notify() {}
    };
    vm.runInNewContext(extract(html, 'async function saveMenu()'), context);
    await context.saveMenu();
    assert.equal(request.url, '/packages');
    assert.equal(request.body.min_guests, 25);
    assert.equal(request.body.max_guests, 100);
    assert.equal(closed, true);
  });

  test(`${portal}: sync replaces stale customer details with server values`, async () => {
    const html = read(portal);
    const row = {
      id: 8, clientName: 'Updated Client', phone: '09123456789', email: 'test@example.invalid',
      eventType: 'Wedding', eventDate: '2030-01-02', eventTime: '10:30:00',
      guests: 65, package: 'Gold', address: 'Updated venue', status: 'pending',
      notes: 'Updated notes', additional_request: 'Extra table', additional_cost: '100',
      paymentProof: 'receipt.png', paymentStatus: 'unpaid'
    };
    const existing = { id: 'DB-8', client: 'Old', guests: 1, date: '2029-01-01', venue: 'Old venue' };
    let saves = 0;
    const context = {
      API: '', packagesList: [{ name: 'Gold', price: 1000 }],
      data: { bookings: [existing], deletedBookingIds: [] },
      fetch: async () => ({ ok: true, json: async () => [row] }),
      saveData() { saves++; }
    };
    vm.runInNewContext(extract(html, 'function paymentFieldsFromRow(row)') + '\n' + extract(html, 'async function syncFromAPI()'), context);
    await context.syncFromAPI();
    assert.equal(existing.client, row.clientName);
    assert.equal(existing.phone, row.phone);
    assert.equal(existing.email, row.email);
    assert.equal(existing.event, row.eventType);
    assert.equal(existing.date, row.eventDate);
    assert.equal(existing.time, '10:30');
    assert.equal(existing.guests, 65);
    assert.equal(existing.venue, row.address);
    assert.equal(existing.package, row.package);
    assert.equal(existing.notes, row.notes);
    assert.equal(existing.addReq, row.additional_request);
    assert.equal(existing.addCost, 100);
    assert.equal(existing.paid, false);
    assert.equal(saves, 1);
    let warning = '';
    context.console = { error() {} };
    context.notify = (message) => { warning = message; };
    context.fetch = async () => ({ ok: false });
    await context.syncFromAPI();
    assert.match(warning, /refresh bookings.*out of date/i);
  });
}

function bookingForm(fetch, saveBooking) {
  const window = { saveBooking };
  const document = { getElementById: () => null, querySelectorAll: () => [] };
  vm.runInNewContext(read('Admin/booking-form.js'), { window, document, fetch, console, Date, Promise });
  return window;
}

test('shared booking create sends customer details and server failures are not saved locally', async () => {
  let submitted;
  const form = bookingForm(async (url, options) => {
    submitted = { url, body: JSON.parse(options.body) };
    return { ok: true, json: async () => ({ bookingId: 42 }) };
  });
  const booking = { client: 'Test Client', venue: 'Test venue', event: 'Wedding', package: 'Gold', date: '2030-01-02', time: '10:30', phone: '09123456789', email: 'test@example.invalid', guests: 65, notes: 'Notes', addReq: 'Extra table', addCost: 100 };
  assert.equal(await form.createSharedBooking(booking), 'DB-42');
  assert.equal(submitted.url, '/bookings/internal');
  assert.equal(submitted.body.eventTime, '10:30');
  assert.equal(submitted.body.email, booking.email);
  assert.equal(submitted.body.additionalRequest, booking.addReq);
  assert.equal(submitted.body.additionalCost, 100);
  const failing = bookingForm(async () => ({ ok: false, json: async () => ({ error: 'Denied' }) }));
  await assert.rejects(failing.createSharedBooking(booking), /Denied/);
  const unavailable = bookingForm(async () => { throw new Error('Offline'); });
  await assert.rejects(unavailable.createSharedBooking(booking), /Refresh the list before trying again/);
});

test('database bookings sort newest first regardless of local creation timestamps', () => {
  const form = bookingForm(async () => {});
  const rows = [{ id: 'DB-2', createdAt: Date.now() }, { id: 'DB-10' }, { id: 'DB-4' }];
  rows.sort(form.compareBookingNewest);
  assert.deepEqual(rows.map((row) => row.id), ['DB-10', 'DB-4', 'DB-2']);
});

test('booking save prevents duplicate submissions while a request is pending', async () => {
  let release;
  let calls = 0;
  const pending = new Promise((resolve) => { release = resolve; });
  const form = bookingForm(async () => {}, () => { calls++; return pending; });
  const first = form.saveBooking();
  form.saveBooking();
  await Promise.resolve();
  assert.equal(calls, 1);
  release();
  await first;
  await form.saveBooking();
  assert.equal(calls, 2);
});

for (const portal of portals) {
  test(`${portal}: team booking is saved to the shared server, not just local storage`, async () => {
    const html = read(portal);
    const values = {
      'bk-client': 'Test Client', 'bk-phone': '09123456789', 'bk-email': 'test@example.invalid',
      'bk-event': 'Wedding', 'bk-date': '2030-01-02', 'bk-time': '10:30', 'bk-guests': '65',
      'bk-package': 'Gold', 'bk-venue': 'Test venue', 'bk-amount': '1100', 'bk-dp': '220',
      'bk-addreq': 'Extra table', 'bk-addcost': '100', 'bk-status': 'Pending', 'bk-notes': 'Notes'
    };
    const data = { bookings: [], clients: [] };
    let submitted;
    const context = {
      window: { isRealName: () => true, createSharedBooking: async (booking) => { submitted = { ...booking }; return 'DB-42'; } },
      document: { getElementById: (id) => ({ value: values[id], classList: { contains: () => false } }) },
      data, editIdx: { booking: -1 }, uid: () => 'LOCAL',
      saveData() {}, closeModal() {}, renderBookings() {}, renderCalendar() {}, notify() {},
      syncInventoryFromAPI: async () => {}, setTimeout() {}
    };
    vm.runInNewContext(extract(html, 'async function saveBooking()'), context);
    await context.saveBooking();
    assert.equal(submitted.email, values['bk-email']);
    assert.equal(submitted.time, values['bk-time']);
    assert.equal(submitted.addReq, values['bk-addreq']);
    assert.equal(data.bookings[0].id, 'DB-42');

    data.bookings.length = 0;
    context.window.createSharedBooking = async () => {
      data.bookings.push({ id: 'DB-42', client: 'Synced first' });
      return 'DB-42';
    };
    await context.saveBooking();
    assert.equal(data.bookings.length, 1);
    assert.equal(data.bookings[0].client, values['bk-client']);

    data.bookings.length = 0;
    context.window.createSharedBooking = async () => { throw new Error('Server unavailable'); };
    await context.saveBooking();
    assert.equal(data.bookings.length, 0);
  });
}

test('all portals use a single notification bell with an activity section', () => {
  const shared = read('Admin/portal-ui.js');
  assert.match(shared, /id="alerts-list"/);
  assert.doesNotMatch(shared, /alerts-btn/);
  for (const portal of portals) {
    const html = read(portal);
    assert.equal((html.match(/id="notif-bell-btn"/g) || []).length, 1);
    assert.match(html, /id="event-notification-modal"/);
  }
});

test('combined notification panel shows activity and opens linked views', async () => {
  const source = read('Admin/portal-ui.js').replace(/^  /gm, '');
  const list = { innerHTML: '', addEventListener(type, handler) { this[type] = handler; } };
  const readButton = { addEventListener(type, handler) { this[type] = handler; } };
  const section = {
    innerHTML: '',
    querySelector(selector) { return selector === '.alerts-list' ? list : readButton; }
  };
  const bell = { setAttribute() {}, appendChild(child) { this.badge = child; } };
  let attached = false;
  const modal = { querySelector: () => ({ before() { attached = true; } }) };
  let destination = '';
  let closed = false;
  const document = {
    hidden: false,
    getElementById(id) {
      if (id === 'event-notification-modal') return modal;
      if (id === 'notif-bell-btn') return bell;
      if (id === 'alerts-list') return attached ? list : null;
      if (id === 'view-bookings') return {};
      return null;
    },
    createElement(tag) { return tag === 'span' ? {} : section; },
    querySelector(selector) { return selector === '#notif-bell-btn .alerts-badge' ? bell.badge : null; },
    addEventListener() {}
  };
  const context = {
    document, user: { role: 'manager' }, alertState: { lastId: null }, Date,
    window: { closeModal() { closed = true; }, navigate(view) { destination = view; } },
    fetch: async () => ({ ok: true, json: async () => ({ unread: 1, lastRead: 0, notifications: [{ id: 1, title: 'Booking', message: 'New request', link_view: 'bookings', created_at: new Date().toISOString() }] }) }),
    esc: (value) => String(value || ''), toast() {}, setInterval() {}, console
  };
  vm.runInNewContext([
    extract(source, 'function buildAlerts()'),
    extract(source, 'function timeAgo(value)'),
    extract(source, 'function poll()')
  ].join('\n'), context);
  context.buildAlerts();
  await context.poll();
  assert.equal(bell.badge.hidden, false);
  assert.match(list.innerHTML, /New request/);
  list.click({ target: { closest: () => ({ dataset: { view: 'bookings' } }) } });
  assert.equal(closed, true);
  assert.equal(destination, 'bookings');
  context.fetch = async () => ({ ok: false });
  context.console = { error() {} };
  await context.poll();
  assert.equal(list.textContent, 'Could not load activity alerts.');
});

test('internal booking route requires authentication and booking-management permission', () => {
  const routes = [];
  const router = {};
  for (const method of ['get', 'post', 'patch', 'put', 'delete']) {
    router[method] = (url, ...handlers) => routes.push({ method, url, handlers });
  }
  const auth = () => {};
  const permission = () => {};
  const controller = new Proxy({}, { get: () => () => {} });
  const module = { exports: {} };
  vm.runInNewContext(read('Backend/Routes/bookings.js'), {
    module,
    require(name) {
      if (name === 'express') return { Router: () => router };
      if (name === '../Controller/bookingsController') return controller;
      if (name === '../Middleware/authMiddleware') return { requireInternalUser: auth };
      if (name === '../Middleware/upload') return { receipt: () => () => {} };
      if (name === '../Model/permissions') return { requirePermission: (key) => { assert.equal(key, 'bookings.manage'); return permission; } };
      throw new Error(`Unexpected dependency ${name}`);
    }
  });
  const internal = routes.find((route) => route.method === 'post' && route.url === '/internal');
  assert.equal(internal.handlers[0], auth);
  assert.equal(internal.handlers[1], permission);
});

test('booking creation persists submitted fields and limits extra charges to internal requests', async () => {
  const inserts = [];
  const pool = {
    async query(sql, values) {
      if (sql.includes('SELECT name, max_guests')) return [[{ name: 'Gold', max_guests: 100 }]];
      if (sql.includes('INSERT INTO Bookings')) { inserts.push({ sql, values }); return [{ insertId: 42 }]; }
      if (sql.includes('SELECT price FROM Packages')) return [[{ price: 1000 }]];
      throw new Error(`Unexpected query: ${sql}`);
    }
  };
  const module = { exports: {} };
  vm.runInNewContext(read('Backend/Controller/bookingsController.js'), {
    module, exports: module.exports, process: { env: {} }, Date, console,
    require(name) {
      if (name === '../Model/db') return pool;
      if (name === '../Model/audit') return { writeAudit: async () => {} };
      if (name === '../Model/validators') return { isRealName: () => true, isValidEmail: () => true, isWithinBusinessHours: () => true };
      if (name === '../Model/notifications') return { notify: async () => {} };
      if (name === '../Model/address') return { validatePhilippineAddress: () => ({ valid: true }) };
      if (name === 'stripe') return () => ({});
      throw new Error(`Unexpected dependency ${name}`);
    }
  });
  const body = { clientName: 'Test Client', address: 'Test venue', eventType: 'Wedding', package: 'Gold', eventDate: '2099-01-02', eventTime: '10:30', phone: '09123456789', email: 'test@example.invalid', guests: 65, notes: 'Notes', additionalRequest: 'Extra table', additionalCost: 100 };
  function response() {
    return { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; } };
  }
  const internal = response();
  await module.exports.createBooking({ body, internalBooking: true, is: () => false }, internal);
  assert.equal(internal.statusCode, 201);
  assert.equal(internal.body.bookingId, 42);
  assert.equal(inserts[0].values[5], '10:30:00');
  assert.equal(inserts[0].values[7], body.email);
  assert.equal(inserts[0].values[8], body.guests);
  assert.equal(inserts[0].values.at(-2), body.additionalRequest);
  assert.equal(inserts[0].values.at(-1), body.additionalCost);
  const customer = response();
  await module.exports.createBooking({ body, is: () => false }, customer);
  assert.equal(customer.statusCode, 201);
  assert.equal(inserts[1].values.at(-2), null);
  assert.equal(inserts[1].values.at(-1), 0);
  const invalid = response();
  await module.exports.createBooking({ body: { ...body, additionalCost: -1 }, internalBooking: true, is: () => false }, invalid);
  assert.equal(invalid.statusCode, 400);
  assert.equal(inserts.length, 2);
  const tooLong = response();
  await module.exports.createBooking({ body: { ...body, additionalRequest: 'x'.repeat(501) }, internalBooking: true, is: () => false }, tooLong);
  assert.equal(tooLong.statusCode, 400);
  const tooLongUpdate = response();
  await module.exports.updateBooking({ body: { ...body, additionalRequest: 'x'.repeat(501) }, params: { id: 42 } }, tooLongUpdate);
  assert.equal(tooLongUpdate.statusCode, 400);
});

test('transport fee uses 09 Track n Field base, gas-based van formula nationwide, and pin coords', async () => {
  const { validatePhilippineAddress, calculateTransportFeeFromAddress, resolveAddressWithMaps, CAINTA_ORIGIN_LABEL } = require(path.join(root, 'Backend/Model/address.js'));
  assert.ok(CAINTA_ORIGIN_LABEL.includes('09 Track n Field'));
  const cainta = validatePhilippineAddress('09 Track n Field, New St. Francis Village, Brgy. San Juan, Cainta, Rizal');
  assert.equal(cainta.valid, true);
  assert.equal(cainta.distanceKm, 0);
  assert.equal(cainta.transportFee, 500);
  assert.ok(cainta.googleMapsUrl.includes('Track'));

  const exactLimit = calculateTransportFeeFromAddress('42 Dona Soledad Ave, Brgy. Don Bosco, Paranaque');
  assert.equal(exactLimit.distanceKm, 20);
  assert.equal(exactLimit.excessKm, 0);
  assert.equal(exactLimit.transportFee, 500);

  // Tanay, Rizal (30 km): P500 + (10 * P25/km) = P750 (gas + van dispatch)
  const tanay = calculateTransportFeeFromAddress('123 Rizal St., Brgy. Plaza Aldea, Tanay, Rizal');
  assert.equal(tanay.distanceKm, 30);
  assert.equal(tanay.excessKm, 10);
  assert.equal(tanay.transportFee, 750);

  const exceeding = calculateTransportFeeFromAddress('45 Aguinaldo Highway, Brgy. Maharlika, Tagaytay, Cavite');
  assert.equal(exceeding.distanceKm, 65);
  assert.equal(exceeding.excessKm, 45);
  assert.equal(exceeding.transportFee, 500 + (45 * 25));

  const manual = calculateTransportFeeFromAddress('123 Bonifacio Ave, Brgy. Sto. Domingo, Cainta, Rizal', 45, { enforceFloor: true });
  assert.equal(manual.distanceKm, 45);
  assert.equal(manual.excessKm, 25);
  assert.equal(manual.transportFee, 500 + (25 * 25));

  // Verify pinned map coordinates anywhere nationwide (e.g., Tanay coords) compute road km + van fee.
  const pinnedTanay = await resolveAddressWithMaps('Brgy. Tandang Kutyo, Tanay, Rizal', undefined, { lat: 14.4995, lng: 121.2856, preferPinCoords: true });
  assert.ok(pinnedTanay.distanceKm > 15 && pinnedTanay.distanceKm < 60);
  assert.ok(pinnedTanay.googleMapsUrl.includes('14.499500'));

  // Verify customer booking total + sales sync includes transport_fee & itemized breakdown fields.
  const html = read('Admin/Admin.html');
  const existing = { id: 'DB-9', client: 'Maria Santos', guests: 100, date: '2030-05-01', venue: 'Tagaytay' };
  const context = {
    API: '', packagesList: [{ name: 'Package A', price: 25000 }],
    data: { bookings: [existing], deletedBookingIds: [] },
    fetch: async () => ({
      ok: true,
      json: async () => [{
        id: 9, clientName: 'Maria Santos', phone: '09171234567', email: 'maria@example.com',
        eventType: 'Wedding', eventDate: '2030-05-01', eventTime: '10:00:00',
        guests: 100, package: 'Package A', address: '45 Aguinaldo Hwy, Tagaytay', status: 'completed',
        distance_km: 65, transport_fee: 1625, additional_cost: 0, additional_guests: 0, paymentStatus: 'paid'
      }]
    }),
    saveData() {}
  };
  vm.runInNewContext(extract(html, 'function paymentFieldsFromRow(row)') + '\n' + extract(html, 'async function syncFromAPI()'), context);
  await context.syncFromAPI();
  assert.equal(existing.distanceKm, 65);
  assert.equal(existing.transportFee, 1625);
  assert.equal(existing.basePkgAmount, 25000);
  assert.equal(existing.amount, 26625);
});

test('per-dish additional menu prices scale by package pax and update dishes controller', async () => {
  const dishQueries = [];
  const dishesCtrlModule = { exports: {} };
  vm.runInNewContext(read('Backend/Controller/dishesController.js'), {
    module: dishesCtrlModule,
    exports: dishesCtrlModule.exports,
    require(name) {
      if (name === '../Model/db') {
        return {
          async query(sql, values) {
            dishQueries.push({ sql, values });
            if (sql.includes('SELECT id, price FROM Dishes')) return [[{ id: 5, price: 2500 }]];
            if (sql.includes('SELECT id FROM Dishes')) return [[]];
            if (sql.includes('UPDATE Dishes')) return [{ affectedRows: 1 }];
            return [{ insertId: 99 }];
          }
        };
      }
      if (name === '../Model/notifications') return { notify: async () => {} };
      if (name === '../Model/stockMovements') return { createApprovalRequest: async () => 12 };
      throw new Error(`Unexpected dependency ${name}`);
    }
  });
  function resObj() {
    return { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; } };
  }
  const adminRes = resObj();
  await dishesCtrlModule.exports.updateDish({ params: { id: 5 }, body: { name: 'Pork Menudo', category: 'Pork', price: 2900 }, user: { role: 'admin', username: 'Admin' } }, adminRes);
  assert.equal(adminRes.statusCode, 200);
  assert.equal(dishQueries.at(-1).values[2], 2900);

  const mgrRes = resObj();
  await dishesCtrlModule.exports.updateDish({ params: { id: 5 }, body: { name: 'Pork Menudo', category: 'Pork', price: 3100 }, user: { role: 'manager', username: 'Mgr' } }, mgrRes);
  assert.equal(mgrRes.statusCode, 202);
  assert.equal(mgrRes.body.pendingApproval, true);
});

test('reminder email excludes OTP and includes booking reminder & details', async () => {
  const sent = [];
  const mailerModule = { exports: {} };
  vm.runInNewContext(read('Backend/Model/mailer.js'), {
    module: mailerModule,
    exports: mailerModule.exports,
    process: { env: { GMAIL_USER: 'test@gmail.com', GMAIL_APP_PASSWORD: 'app-password' } },
    require(name) {
      if (name === 'nodemailer') {
        return {
          createTransport() {
            return { async sendMail(msg) { sent.push(msg); } };
          }
        };
      }
      throw new Error(`Unexpected dependency ${name}`);
    }
  });
  await mailerModule.exports.sendBookingFollowUpEmail('client@gmail.com', {
    bookingId: 77,
    clientName: 'Ana Reyes',
    eventType: 'Wedding',
    packageName: 'Package A',
    menuSummary: 'Main: Cordon Blue | Desserts: Fruit Salad, Graham',
    guests: 50,
    eventDate: '2030-06-15',
    eventTime: '10:00',
    address: '123 Bonifacio Ave, Cainta, Rizal',
    transportFee: 500,
    distanceKm: 0,
    paymentOption: 'down',
    amountDue: 5100,
    awaitingPayment: true
  });
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0].text, /OTP/i);
  assert.doesNotMatch(sent[0].html, /OTP/i);
  assert.match(sent[0].text, /Booking Reminder/i);
  assert.match(sent[0].text, /Fruit Salad, Graham/);
  assert.match(sent[0].html, /DB-77/);
});

test('calendar status color keys map Pending, Confirmed, Completed, Cancelled, and Rescheduled', () => {
  for (const portal of portals) {
    const html = read(portal);
    const context = {};
    vm.runInNewContext(extract(html, 'function calStatusKey(b)'), context);
    assert.equal(context.calStatusKey({ status: 'Pending' }), 'pending');
    assert.equal(context.calStatusKey({ status: 'Confirmed' }), 'confirmed');
    assert.equal(context.calStatusKey({ status: 'Completed' }), 'completed');
    assert.equal(context.calStatusKey({ status: 'Cancelled' }), 'cancelled');
    assert.equal(context.calStatusKey({ status: 'Confirmed', requestType: 'reschedule', requestDecision: 'approved' }), 'rescheduled');
  }
});

test('asset deployment on confirm and damage return check on complete adjust inventory accurately', async () => {
  let tableStock = 50;
  let tableDmg = 0;
  let deployedQty = 0;
  const controllerMod = { exports: {} };
  const conn = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async query(sql, values) {
      if (sql.includes('SELECT id, package, status, eventDate')) return [[{ id: 10, package: 'Package A', status: 'pending', eventDate: '2030-07-01', eventTime: '10:00:00', guests: 50 }]];
      if (sql.includes('SELECT COUNT(*) AS cnt')) return [[{ cnt: 0 }]];
      if (sql.includes('SELECT id FROM Bookings WHERE DATE')) return [[]];
      if (sql.includes('SELECT id FROM Packages')) return [[{ id: 5 }]];
      if (sql.includes('FROM (SELECT DISTINCT dish_id')) return [[]];
      if (sql.includes('FROM PackageAssets pa')) return [[]];
      if (sql.includes('DELETE FROM booking_deployed_assets')) return [{ affectedRows: 0 }];
      if (sql.includes('SELECT id, name, unit, quantity FROM CateringAssets')) return [[{ id: 6, name: 'Table', unit: 'pcs', quantity: tableStock }]];
      if (sql.includes('UPDATE CateringAssets SET quantity = ? WHERE id')) { tableStock = values[0]; return [{ affectedRows: 1 }]; }
      if (sql.includes('UPDATE CateringAssets SET quantity = ?, damaged_qty = ?')) { tableStock = values[0]; tableDmg = values[1]; return [{ affectedRows: 1 }]; }
      if (sql.includes('INSERT INTO booking_deployed_assets')) { deployedQty = values[4]; return [{ insertId: 1 }]; }
      if (sql.includes('INSERT INTO inventory_movements')) return [{ insertId: 1 }];
      if (sql.includes('FROM booking_deployed_assets')) return [[{ asset_id: 6, name: 'Table', current_stock: tableStock, damaged_qty: tableDmg, required_qty: deployedQty, from_deployed: 1 }]];
      if (sql.includes('UPDATE booking_deployed_assets')) return [{ affectedRows: 1 }];
      if (sql.includes('UPDATE Bookings SET status')) return [{ affectedRows: 1 }];
      throw new Error('Unexpected SQL: ' + sql);
    }
  };
  vm.runInNewContext(read('Backend/Controller/bookingsController.js'), {
    module: controllerMod,
    exports: controllerMod.exports,
    process: { env: {} }, Date, console,
    require(name) {
      if (name === '../Model/db') return { getConnection: async () => conn };
      if (name === '../Model/audit') return { writeAudit: async () => {} };
      if (name === '../Model/validators') return { isRealName: () => true, isValidEmail: () => true, isWithinBusinessHours: () => true };
      if (name === '../Model/notifications') return { notify: async () => {} };
      if (name === '../Model/address') return { validatePhilippineAddress: () => ({ valid: true }) };
      if (name === 'stripe') return () => ({});
      throw new Error(`Unexpected dependency ${name}`);
    }
  });
  const resConfirm = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; } };
  await controllerMod.exports.updateBookingStatus({
    params: { id: 10 },
    body: { status: 'confirmed', deployedAssets: [{ asset_id: 6, qty_deployed: 50 }] },
    user: { username: 'Admin' }
  }, resConfirm);
  assert.equal(resConfirm.statusCode, 200);
  assert.equal(deployedQty, 50);
  assert.equal(tableStock, 0);

  // Switch mock booking current status to confirmed before completing with 5 damaged tables.
  const origQuery = conn.query;
  conn.query = async (sql, values) => {
    if (sql.includes('SELECT id, package, status, eventDate')) return [[{ id: 10, package: 'Package A', status: 'confirmed', eventDate: '2030-07-01', eventTime: '10:00:00', guests: 50 }]];
    return origQuery(sql, values);
  };
  const resComplete = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; } };
  await controllerMod.exports.updateBookingStatus({
    params: { id: 10 },
    body: { status: 'completed', damagedAssets: [{ asset_id: 6, damaged_qty: 5 }], damageFee: 2500, damageFeePaid: true, conflictNotes: '5 tables damaged' },
    user: { username: 'Admin' }
  }, resComplete);
  assert.equal(resComplete.statusCode, 200);
  assert.equal(tableStock, 45);
  assert.equal(tableDmg, 5);
  assert.equal(resComplete.body.damageFeeAmount, 2500);
});

test('settings controller records, lists, and deletes catering expenses (Money Out)', async () => {
  const inserted = [];
  let deletedId = null;
  const ctrlMod = { exports: {} };
  vm.runInNewContext(read('Backend/Controller/settingsController.js'), {
    module: ctrlMod,
    exports: ctrlMod.exports,
    require(name) {
      if (name === '../Model/db') {
        return {
          query: async (sql, params) => {
            if (sql.includes('INSERT INTO catering_expenses')) {
              inserted.push(params);
              return [{ insertId: 12 }];
            }
            if (sql.includes('FROM catering_expenses') && sql.startsWith('SELECT')) {
              return [[{ id: 12, category: params ? '' : 'Transport & Fuel', description: 'Gas Cainta', amount: 1500, expense_date: '2030-05-10' }]];
            }
            if (sql.includes('DELETE FROM catering_expenses')) {
              deletedId = params[0];
              return [{ affectedRows: 1 }];
            }
            return [[]];
          },
          ensureStaffUsersTableSchema: async () => {}
        };
      }
      if (name === '../Model/audit') return { recordAudit: async () => {} };
      if (name === '../Model/stockCheck') return { checkAllPackagesStock: async () => ({}), checkPackageStock: async () => ({}) };
      if (name === '../Model/uploads') return { saveUpload: async () => ({}), removeUpload: async () => {} };
      return require(name);
    },
    console
  });

  const resCreate = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; } };
  await ctrlMod.exports.createExpense({
    body: { category: 'Transport & Fuel', description: 'Van fuel Cainta-Tagaytay', amount: 1500, expenseDate: '2030-05-10' },
    user: { username: 'Admin' }
  }, resCreate);
  assert.equal(resCreate.statusCode, 201);
  assert.equal(inserted.length, 1);

  const resList = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; } };
  await ctrlMod.exports.listExpenses({}, resList);
  assert.equal(resList.body.length, 1);

  const resDel = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; } };
  await ctrlMod.exports.deleteExpense({ params: { id: 12 }, user: { username: 'Admin' } }, resDel);
  assert.equal(deletedId, 12);
});

test('sales analytics renders SVG multi-line chart and breaks down Money In sources and Money Out', () => {
  const els = {};
  const makeEl = (id, initVal = '') => {
    const el = {
      id,
      value: initVal,
      textContent: '',
      innerHTML: '',
      style: {},
      children: [],
      parentElement: {
        querySelector: () => null,
        appendChild: (c) => { el.children.push(c); }
      },
      querySelectorAll: () => []
    };
    els[id] = el;
    return el;
  };
  ['sales-period', 'sales-week', 'sales-year', 'sales-range', 'sales-total', 'sales-money-out',
   'sales-profit', 'sales-bookings', 'sales-avg', 'sales-best-label', 'sales-best',
   'sales-title-rev', 'sales-title-count', 'sales-month-chart', 'sales-count-chart',
   'sales-money-in-sources', 'sales-money-out-sources', 'sales-expenses-tbody',
   'sales-by-status', 'sales-by-type'].forEach(id => makeEl(id));
  els['sales-period'].value = 'monthly';
  els['sales-year'].value = '2030';

  let exportedCsv = null;
  const ctx = {
    window: {
      _salesExpensesCache: [
        { id: 1, category: 'Transport & Fuel', description: 'Van Diesel', amount: 1200, expense_date: '2030-05-03' }
      ],
      _salesMovementsCache: [
        { id: 2, item_type: 'inventory', item_id: 10, item_name: 'Pork Belly', change_qty: 10, reason: 'Restock', created_at: '2030-05-02T09:00:00Z' }
      ]
    },
    globalThis: {},
    document: {
      getElementById: (id) => els[id] || makeEl(id),
      createElement: () => ({ id: '', style: {}, textContent: '' })
    },
    fmtMoney: (n) => '₱' + Number(n || 0).toLocaleString('en-PH'),
    auditEscape: (s) => String(s || ''),
    NardsExport: {
      csv: (_name, rows) => { exportedCsv = rows; },
      xlsx: () => {}
    },
    data: {
      inventory: [{ id: 10, name: 'Pork Belly', costPerUnit: 380 }],
      bookings: [
        {
          id: 'DB-10', client: 'Juan', event: 'Wedding', date: '2030-05-15', status: 'Completed',
          basePkgAmount: 25000, transportFee: 1250, addCost: 2000, addGuestsCost: 3500,
          amount: 31750, damageFee: 1000, damageFeePaid: true
        }
      ]
    }
  };
  ctx.globalThis = ctx;

  vm.runInNewContext(read('Admin/sales-analytics.js'), ctx);
  ctx.renderSalesAnalytics();

  // Money In = 25000 + 1250 + 2000 + 3500 + 1000 = 32750; Money Out = 1200 + (10 * 380 = 3800) = 5000; Net = 27750
  assert.equal(els['sales-total'].textContent, '₱32,750');
  assert.equal(els['sales-money-out'].textContent, '₱5,000');
  assert.equal(els['sales-profit'].textContent, '₱27,750');
  assert.ok(els['sales-month-chart'].innerHTML.includes('<svg'));
  assert.ok(els['sales-month-chart'].innerHTML.includes('<path'));
  assert.ok(els['sales-count-chart'].innerHTML.includes('<svg'));
  assert.ok(els['sales-money-in-sources'].innerHTML.includes('Transport Fees'));
  assert.ok(els['sales-money-in-sources'].innerHTML.includes('Additional Menus'));
  assert.ok(els['sales-money-out-sources'].innerHTML.includes('Inventory Restock'));
  assert.ok(els['sales-expenses-tbody'].innerHTML.includes('Van Diesel'));

  ctx.exportSalesData('csv');
  assert.ok(exportedCsv && exportedCsv.length >= 2);
  assert.deepEqual(Array.from(exportedCsv[0]), ['Month', 'Bookings', 'Money In (Sales)', 'Money Out (Costs)', 'Net Profit']);
  const totalRow = exportedCsv[exportedCsv.length - 1];
  assert.equal(totalRow[2], 32750);
  assert.equal(totalRow[3], 5000);
  assert.equal(totalRow[4], 27750);
});

test('cancelled bookings and accepted cancel requests are excluded from All and shown in Cancelled section', () => {
  for (const portalFile of ['Admin/Admin.html', 'Manager/Manager.html', 'Staff/Staff.html']) {
    const html = read(portalFile);
    const pills = [
      { dataset: { filter: 'all' }, textContent: '', classList: { toggle() {} } },
      { dataset: { filter: 'pending' }, textContent: '', classList: { toggle() {} } },
      { dataset: { filter: 'confirmed' }, textContent: '', classList: { toggle() {} } },
      { dataset: { filter: 'cancelled' }, textContent: '', classList: { toggle() {} } },
      { dataset: { filter: 'requests' }, textContent: '', classList: { toggle() {} } }
    ];
    const tbody = { innerHTML: '' };
    const activeBtn = { className: '', textContent: '' };
    const archiveBtn = { className: '', textContent: '' };
    const pillsEl = { style: {} };
    const ctx = {
      bookingStatusFilter: 'all',
      bookingArchiveView: false,
      window: {
        compareBookingNewest: (a, b) => String(a.id).localeCompare(String(b.id)),
        NardsUI: { can: () => true }
      },
      data: {
        bookings: [
          { id: 'DB-1', client: 'Active Client', event: 'Wedding', date: '2030-05-01', guests: 50, package: 'Package A', amount: 25000, status: 'Confirmed', archived: false },
          { id: 'DB-2', client: 'Cancelled Client', event: 'Birthday', date: '2030-05-02', guests: 50, package: 'Package A', amount: 25000, status: 'Cancelled', archived: true, requestType: 'cancel', requestHandled: true }
        ]
      },
      document: {
        getElementById: (id) => {
          if (id === 'bookings-tbody') return tbody;
          if (id === 'booking-active-btn') return activeBtn;
          if (id === 'booking-archive-btn') return archiveBtn;
          if (id === 'booking-status-pills') return pillsEl;
          return { value: '' };
        },
        querySelectorAll: () => pills
      },
      auditEscape: (s) => String(s || ''),
      fmtDate: (d) => String(d || ''),
      fmtTime: (t) => String(t || ''),
      fmtMoney: (n) => '₱' + Number(n || 0),
      statusBadge: (s) => String(s || '')
    };

    vm.runInNewContext(extract(html, 'function renderBookings()'), ctx);

    // Default "All" view must exclude Cancelled bookings (even archived cancel-request bookings).
    ctx.renderBookings();
    assert.ok(tbody.innerHTML.includes('Active Client'), `${portalFile}: expected Active Client in All view`);
    assert.ok(!tbody.innerHTML.includes('Cancelled Client'), `${portalFile}: expected Cancelled Client removed from All view`);
    assert.equal(pills[0].textContent, 'All (1)');
    assert.equal(pills[3].textContent, 'Cancelled (1)');

    // Switching to "Cancelled" pill shows Cancelled Client.
    ctx.bookingStatusFilter = 'cancelled';
    ctx.renderBookings();
    assert.ok(tbody.innerHTML.includes('Cancelled Client'), `${portalFile}: expected Cancelled Client in Cancelled section`);
    assert.ok(!tbody.innerHTML.includes('Active Client'), `${portalFile}: expected Active Client excluded from Cancelled section`);
  }
});

test('optional custom event pax auto-subtracts unused head rate from fixed package price', async () => {
  // 1. Backend controller helper test: 25,000 for 50 persons, client enters 37 -> subtracts 13 * 500 = 6,500 -> 18,500
  const ctrlMod = { exports: {} };
  vm.runInNewContext(read('Backend/Controller/bookingsController.js'), {
    module: ctrlMod,
    exports: ctrlMod.exports,
    process: { env: {} },
    Date,
    console,
    require(name) {
      if (name === '../Model/db') return { query: async () => [[]] };
      if (name === '../Model/audit') return { writeAudit: async () => {} };
      if (name === '../Model/validators') return { isRealName: () => true, isValidEmail: () => true, isWithinBusinessHours: () => true };
      if (name === '../Model/notifications') return { notify: async () => {} };
      if (name === '../Model/address') return { validatePhilippineAddress: () => ({ valid: true }) };
      if (name === 'stripe') return () => ({});
      throw new Error(`Unexpected dependency ${name}`);
    }
  });

  const reduced = ctrlMod.exports.computePackageGuestPricing(25000, 50, 37, 0);
  assert.equal(reduced.subtractedPax, 13);
  assert.equal(reduced.perHeadRate, 500);
  assert.equal(reduced.deductionAmount, 6500);
  assert.equal(reduced.adjustedPkgPrice, 18500);
  assert.equal(reduced.totalGuests, 37);
  assert.equal(reduced.effectiveAddGuests, 0);

  const defaultFull = ctrlMod.exports.computePackageGuestPricing(25000, 50, '', 4);
  assert.equal(defaultFull.subtractedPax, 0);
  assert.equal(defaultFull.adjustedPkgPrice, 25000);
  assert.equal(defaultFull.addGuestsCost, 4 * 350);
  assert.equal(defaultFull.totalGuests, 54);

  // 2. Customer portal getSelectedPackageDetails() + Admin syncFromAPI() parity check
  const adminHtml = read('Admin/Admin.html');
  const existing = { id: 'DB-77', client: 'Ana Reyes', guests: 37, date: '2030-06-10', venue: 'Tanay, Rizal' };
  const adminCtx = {
    API: '',
    packagesList: [{ name: 'Package A', price: 25000, max_guests: 50 }],
    data: { bookings: [existing], deletedBookingIds: [] },
    fetch: async () => ({
      ok: true,
      json: async () => [{
        id: 77, clientName: 'Ana Reyes', phone: '09171234567', email: 'ana@example.com',
        eventType: 'Birthday Party', eventDate: '2030-06-10', eventTime: '12:00:00',
        guests: 37, package: 'Package A', address: 'Brgy. Sampaloc, Tanay, Rizal', status: 'completed',
        distance_km: 30, transport_fee: 750, additional_cost: 0, additional_guests: 0, paymentStatus: 'paid'
      }]
    }),
    saveData() {}
  };
  vm.runInNewContext(extract(adminHtml, 'function paymentFieldsFromRow(row)') + '\n' + extract(adminHtml, 'async function syncFromAPI()'), adminCtx);
  await adminCtx.syncFromAPI();
  assert.equal(existing.basePkgAmount, 18500);
  assert.equal(existing.transportFee, 750);
  assert.equal(existing.amount, 19250);
});

test('admin bookings restrict add/edit/delete while calendar hides edit on admin and manager', async () => {
  const adminHtml = read('Admin/Admin.html');
  assert.equal(adminHtml.includes('>+ New Booking<'), false);
  assert.equal(adminHtml.includes('onclick="deleteBooking('), false);
  assert.equal(adminHtml.includes('>View / Edit<'), false);
  assert.match(adminHtml, /adminHandleBookingDecision\([^)]*confirmed/);
  assert.match(adminHtml, /adminHandleBookingDecision\([^)]*cancelled/);

  const managerHtml = read('Manager/Manager.html');
  assert.match(managerHtml, /showConfirmation\(data\.bookings\[\$\{realIdx\}\],\s*\{\s*hideEdit:\s*true\s*\}\)/);

  const pool = {
    query: async () => [[{ id: 1 }]],
    getConnection: async () => ({ query: async () => [[]], beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} })
  };
  const mod = { exports: {} };
  vm.runInNewContext(read('Backend/Controller/bookingsController.js'), {
    module: mod,
    exports: mod.exports,
    process: { env: {} },
    Date,
    console,
    require(name) {
      if (name === '../Model/db') return pool;
      if (name === '../Model/audit') return { writeAudit: async () => {} };
      if (name === '../Model/validators') return { isRealName: () => true, isValidEmail: () => true, isWithinBusinessHours: () => true };
      if (name === '../Model/notifications') return { notify: async () => {} };
      if (name === '../Model/address') return { validatePhilippineAddress: () => ({ valid: true }) };
      if (name === 'stripe') return () => ({});
      throw new Error(`Unexpected dependency ${name}`);
    }
  });
  const resObj = () => ({ statusCode: 200, payload: null, status(c) { this.statusCode = c; return this; }, json(b) { this.payload = b; return this; } });

  const adminCreate = resObj();
  await mod.exports.createBooking({ internalBooking: true, user: { role: 'admin', username: 'Admin' }, body: {} }, adminCreate);
  assert.equal(adminCreate.statusCode, 403);

  const adminUpd = resObj();
  await mod.exports.updateBooking({ user: { role: 'admin', username: 'Admin' }, params: { id: 1 }, body: {} }, adminUpd);
  assert.equal(adminUpd.statusCode, 403);

  const adminDel = resObj();
  await mod.exports.deleteBooking({ user: { role: 'admin', username: 'Admin' }, params: { id: 1 } }, adminDel);
  assert.equal(adminDel.statusCode, 403);
});

test('asset retail prices persist and damaged asset completion fee auto-calculates', async () => {
  const adminHtml = read('Admin/Admin.html');
  const managerHtml = read('Manager/Manager.html');
  const extrasJs = read('Admin/operations-extras.js');
  assert.match(adminHtml, /id="ast-price"/);
  assert.match(managerHtml, /id="ast-price"/);
  assert.match(extrasJs, /Auto-calculated:/);
  assert.match(extrasJs, /Deployed Catering Assets &amp; Remaining Inventory Stocks/);

  // Verify assetsController persists retail_price for admin and includes it for manager approvals
  const savedQueries = [];
  const assetPool = {
    query: async (sql, params) => {
      savedQueries.push({ sql, params });
      if (sql.includes('SELECT id FROM CateringAssets WHERE LOWER(TRIM(name))')) return [[]];
      if (sql.includes('INSERT INTO CateringAssets')) return [{ insertId: 12 }];
      if (sql.includes('INSERT INTO inventory_movements')) return [{ insertId: 1 }];
      return [[{ quantity: 50 }]];
    }
  };
  const assetsMod = { exports: {} };
  const assetsFile = read('Backend/Controller/assetsController.js');
  vm.runInNewContext(assetsFile, {
    module: assetsMod,
    exports: assetsMod.exports,
    require: (id) => {
      if (id.includes('/db')) return assetPool;
      if (id.includes('/notifications')) return { notify: async () => {} };
      if (id.includes('/stockMovements')) return { recordMovement: async () => {}, createApprovalRequest: async () => 55 };
      return require(id);
    },
    console
  });
  const res = { statusCode: 200, payload: null, status(c) { this.statusCode = c; return this; }, json(b) { this.payload = b; return this; } };
  await assetsMod.exports.createAsset({ body: { name: 'Monobloc Chair', quantity: 50, unit: 'pcs', retail_price: 350 }, user: { role: 'admin', username: 'Admin' } }, res);
  assert.equal(res.statusCode, 201);
  const ins = savedQueries.find((q) => q.sql.includes('INSERT INTO CateringAssets'));
  assert.ok(ins && ins.params[3] === 350);

  // Verify operations-extras promptCompletionConflicts auto-calculates 4 damaged chairs * 350 = 1400
  const feeInp = { value: '0' };
  const breakdownEl = { innerHTML: '' };
  const statusTag = { style: {}, textContent: '' };
  const completeCb = { checked: true, listeners: {}, addEventListener(e, fn) { this.listeners[e] = fn; } };
  const dmgInp = {
    value: '0',
    dataset: { assetId: '6', req: '50', unit: 'pcs', retail: '350', name: 'Monobloc Chair', idx: '0' },
    listeners: {},
    addEventListener(e, fn) { this.listeners[e] = fn; }
  };
  const prevLine = { style: {}, textContent: '' };
  const opsCtx = {
    API: '',
    sessionStorage: { getItem: () => JSON.stringify({ role: 'manager', username: 'Manager1' }) },
    Event: function Event(type) { this.type = type; },
    fetch: async (url) => {
      if (String(url).includes('/assets')) {
        return { ok: true, json: async () => ({ assets: [{ asset_id: 6, name: 'Monobloc Chair', unit: 'pcs', qty_required: 50, retail_price: 350 }] }) };
      }
      return { ok: true, json: async () => [] };
    },
    setInterval: () => 0,
    document: {
      hidden: false,
      getElementById(id) {
        if (id === 'swal-comp-fee') return feeInp;
        if (id === 'swal-comp-fee-breakdown') return breakdownEl;
        if (id === 'swal-assets-status-tag') return statusTag;
        if (id === 'swal-assets-complete') return completeCb;
        if (id === 'swal-comp-paid') return { checked: true };
        if (id === 'swal-comp-notes') return { value: '' };
        return null;
      },
      querySelector(sel) {
        if (sel === '.dmg-preview-line[data-idx="0"]') return prevLine;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === '.swal-dmg-asset-qty') return [dmgInp];
        return [];
      }
    },
    window: {
      assetsList: [{ id: 6, name: 'Monobloc Chair', quantity: 100, unit: 'pcs', retail_price: 350 }],
      Swal: {
        async fire(cfg) {
          if (typeof cfg.didOpen === 'function') cfg.didOpen();
          dmgInp.value = '4';
          dmgInp.listeners.input();
          const val = cfg.preConfirm();
          return { isConfirmed: true, value: val };
        }
      }
    }
  };
  opsCtx.window.document = opsCtx.document;
  vm.runInNewContext(extrasJs, opsCtx);
  const compResult = await opsCtx.window.promptCompletionConflicts({ id: 'DB-55', client: 'Ana', event: 'Wedding', package: 'Package A' });
  assert.equal(compResult.cancelled, false);
  assert.equal(feeInp.value, '1400');
  assert.equal(compResult.damageFee, 1400);
  assert.match(breakdownEl.innerHTML, /1,400/);

  // Verify Customer Confirm Venue button exists and submit checks _custVenueConfirmed
  const custHtml = read('Customer/index.html');
  assert.match(custHtml, /id="cust-confirm-venue-btn"/);
  assert.match(custHtml, /async function confirmVenueAddress\(\)/);
  assert.match(custHtml, /!window\._custVenueConfirmed/);
});

test('unavailable dish/dessert ingredients disable specific menu options while keeping package selectable, and admin uses confirm/decline only', async () => {
  // 1. dishesController marks Beef and Broccoli + Fruit Salad unavailable when an ingredient is missing
  const dishesPool = {
    query: async (sql) => {
      if (sql.includes('FROM Dishes')) {
        return [[
          { id: 1, name: 'Pork Adobo', category: 'Pork', price: 2500, is_archived: 0 },
          { id: 2, name: 'Beef and Broccoli', category: 'Beef', price: 3200, is_archived: 0 },
          { id: 3, name: 'Chopsuey', category: 'Vegetable', price: 2100, is_archived: 0 },
          { id: 4, name: 'Leche Flan', category: 'Dessert', price: 1800, is_archived: 0 },
          { id: 5, name: 'Fruit Salad', category: 'Dessert', price: 1900, is_archived: 0 },
          { id: 6, name: 'Graham', category: 'Dessert', price: 1800, is_archived: 0 }
        ]];
      }
      if (sql.includes('FROM DishIngredients di')) {
        return [[
          { dish_id: 1, qty_required: 2, inventory_id: 10, name: 'Pork Belly', unit: 'kg', available_qty: 20, is_archived: 0 },
          { dish_id: 2, qty_required: 3, inventory_id: 11, name: 'Broccoli', unit: 'kg', available_qty: 0, is_archived: 0 },
          { dish_id: 3, qty_required: 2, inventory_id: 12, name: 'Mixed Veggies', unit: 'kg', available_qty: 10, is_archived: 0 },
          { dish_id: 5, qty_required: 2, inventory_id: 13, name: 'All Purpose Cream', unit: 'pcs', available_qty: 0, is_archived: 0 }
        ]];
      }
      return [[]];
    }
  };
  const dishesMod = { exports: {} };
  vm.runInNewContext(read('Backend/Controller/dishesController.js'), {
    module: dishesMod,
    exports: dishesMod.exports,
    require: (id) => {
      if (id.includes('/db')) return dishesPool;
      if (id.includes('/notifications')) return { notify: async () => {} };
      if (id.includes('/stockMovements')) return { createApprovalRequest: async () => 1 };
      return require(id);
    },
    console
  });
  const dRes = { statusCode: 200, payload: null, status(c) { this.statusCode = c; return this; }, json(b) { this.payload = b; return this; } };
  await dishesMod.exports.getAllDishes({}, dRes);
  const byName = new Map(dRes.payload.map((d) => [d.name, d]));
  assert.equal(byName.get('Pork Adobo').is_available, true);
  assert.equal(byName.get('Beef and Broccoli').is_available, false);
  assert.equal(byName.get('Beef and Broccoli').unavailable_ingredients[0].name, 'Broccoli');
  assert.equal(byName.get('Fruit Salad').is_available, false);
  assert.equal(byName.get('Graham').is_available, true);

  // 2. Customer HTML renders disabled option + bottom message for both mains and desserts
  const custHtml = read('Customer/index.html');
  assert.match(custHtml, /menu-unavailable-msg/);
  assert.match(custHtml, /dessert-unavailable-msg/);
  assert.match(custHtml, /The dish is unavailable/);
  assert.match(custHtml, /data-available="\$\{avail \? '1' : '0'\}"/);

  // 3. Admin HTML has only View + Accept (Confirm) + Decline on bookings (no Complete, Edit, Delete, or New Booking)
  const adminHtml = read('Admin/Admin.html');
  assert.equal(adminHtml.includes("adminHandleBookingDecision('${auditEscape(b.id)}', 'completed')"), false);
  assert.equal(adminHtml.includes("addAct('Mark Completed'"), false);
  assert.match(adminHtml, /Why is this booking declined\?/);
  assert.match(adminHtml, /Accept & Confirm Booking\?/);
  assert.match(adminHtml, /Deployed Staff \(\$\{booking\.assignedEmployees\.length\}\)/);
  assert.equal(adminHtml.includes('promptConfirmDeploymentAssets'), false);

  // 4. Manager HTML supports Deploy Staff & Deploy Assets, and backend blocks Admin on setBookingAssets
  const managerHtml = read('Manager/Manager.html');
  assert.match(managerHtml, /Deploy Assets/);
  assert.match(managerHtml, /async function managerDeployAssets/);

  const bookingsCtrl = { exports: {} };
  vm.runInNewContext(read('Backend/Controller/bookingsController.js'), {
    module: bookingsCtrl,
    exports: bookingsCtrl.exports,
    process: { env: {} },
    Date,
    console,
    require(name) {
      if (name === '../Model/db') return { query: async () => [[]], getConnection: async () => ({ query: async () => [[]], beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} }) };
      if (name === '../Model/audit') return { writeAudit: async () => {} };
      if (name === '../Model/validators') return { isRealName: () => true, isValidEmail: () => true, isWithinBusinessHours: () => true };
      if (name === '../Model/notifications') return { notify: async () => {} };
      if (name === '../Model/address') return { validatePhilippineAddress: () => ({ valid: true }) };
      if (name === 'stripe') return () => ({});
      throw new Error(`Unexpected dependency ${name}`);
    }
  });
  const setRes = { statusCode: 200, payload: null, status(c) { this.statusCode = c; return this; }, json(b) { this.payload = b; return this; } };
  await bookingsCtrl.exports.setBookingAssets({ user: { role: 'admin', username: 'Admin' }, params: { id: 1 }, body: { deployedAssets: [] } }, setRes);
  assert.equal(setRes.statusCode, 403);
});
