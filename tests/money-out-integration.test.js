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

function loadWithMockPool(relPath, queryHandler, extraRequireMocks = {}) {
  const mod = { exports: {} };
  const pool = {
    query: queryHandler,
    getConnection: async () => ({
      query: queryHandler,
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release: () => {}
    })
  };
  const purchaseExpensesMod = { exports: {} };
  vm.runInNewContext(read('Backend/Model/purchaseExpenses.js'), {
    module: purchaseExpensesMod,
    exports: purchaseExpensesMod.exports,
    Date, Math, Number, String, Array, Object, Set, JSON, RegExp, Error, console,
    require(name) {
      if (name === './db') return pool;
      throw new Error(`Unexpected dep in purchaseExpenses: ${name}`);
    }
  });

  const stockMovementsMod = { exports: {} };
  vm.runInNewContext(read('Backend/Model/stockMovements.js'), {
    module: stockMovementsMod,
    exports: stockMovementsMod.exports,
    Date, Math, Number, String, Array, Object, Set, JSON, RegExp, Error, console,
    require(name) {
      if (name === './db') return pool;
      throw new Error(`Unexpected dep in stockMovements: ${name}`);
    }
  });

  vm.runInNewContext(read(relPath), {
    module: mod,
    exports: mod.exports,
    process: { env: {} },
    Date, Math, Number, String, Array, Object, Set, Map, JSON, RegExp, Error, console,
    require(name) {
      if (name === '../Model/db') return pool;
      if (name === '../Model/purchaseExpenses') return purchaseExpensesMod.exports;
      if (name === '../Model/stockMovements') return stockMovementsMod.exports;
      if (name === '../Model/audit') return { writeAudit: async () => {} };
      if (name === '../Model/notifications') return { notify: async () => {} };
      if (extraRequireMocks[name]) return extraRequireMocks[name];
      throw new Error(`Unexpected dependency in ${relPath}: ${name}`);
    }
  });
  return { ctrl: mod.exports, purchaseExpenses: purchaseExpensesMod.exports };
}

test('classifyInventoryExpenseCategory distinguishes Ingredients, Desserts, Equipment, Assets, Supplies, and Other', () => {
  const { classifyInventoryExpenseCategory } = require(path.join(root, 'Backend/Model/purchaseExpenses.js'));
  assert.equal(classifyInventoryExpenseCategory({ targetType: 'ingredient', itemCategory: 'Meat & Poultry', itemName: 'Pork Belly' }), 'Ingredients');
  assert.equal(classifyInventoryExpenseCategory({ targetType: 'ingredient', itemCategory: 'Desserts', itemName: 'Ube Halaya' }), 'Desserts');
  assert.equal(classifyInventoryExpenseCategory({ targetType: 'ingredient', itemCategory: 'Other', itemName: 'Sugar', isDessertLinked: true }), 'Desserts');
  assert.equal(classifyInventoryExpenseCategory({ targetType: 'ingredient', itemCategory: 'Supplies', itemName: 'Food Cling Wrap' }), 'Supplies');
  assert.equal(classifyInventoryExpenseCategory({ targetType: 'ingredient', itemCategory: 'Other', itemName: 'Special Herb Pack' }), 'Other Inventory');
  assert.equal(classifyInventoryExpenseCategory({ targetType: 'asset', itemName: 'Stainless Chafing Dish' }), 'Equipment');
  assert.equal(classifyInventoryExpenseCategory({ targetType: 'asset', itemName: 'Monoblock Chair' }), 'Assets');
});

test('opening stock and ordinary quantity edits do NOT create Money Out expenses', async () => {
  const insertedExpenses = [];
  const queryFn = async (sql, params = []) => {
    if (/SELECT id FROM Inventory WHERE LOWER/i.test(sql)) return [[]];
    if (/INSERT INTO Inventory/i.test(sql)) return [{ insertId: 12 }];
    if (/SELECT \* FROM Inventory WHERE id/i.test(sql)) {
      return [[{ id: 12, name: 'Chicken Breast', category: 'Meat & Poultry', quantity: 20, threshold: 5, unit: 'kg', cost_per_unit: 240, supplier: 'Farm' }]];
    }
    if (/INSERT INTO catering_expenses/i.test(sql)) {
      insertedExpenses.push(params);
      return [{ insertId: 99 }];
    }
    if (/INSERT INTO inventory_movements/i.test(sql)) return [{ insertId: 101 }];
    return [{ affectedRows: 1 }];
  };
  const { ctrl } = loadWithMockPool('Backend/Controller/inventoryController.js', queryFn);

  // 1. Adding opening stock without recordPurchase flag -> 0 expenses
  const addRes = makeRes();
  await ctrl.createInventory({
    user: { role: 'admin', username: 'Admin' },
    body: { name: 'Chicken Breast', category: 'Meat & Poultry', quantity: 20, threshold: 5, unit: 'kg', cost_per_unit: 240 }
  }, addRes);
  assert.equal(addRes.statusCode, 201);
  assert.equal(insertedExpenses.length, 0);

  // 2. Editing quantity directly via PUT /inventory/:id -> 0 expenses
  const editRes = makeRes();
  await ctrl.updateInventory({
    user: { role: 'admin', username: 'Admin' },
    params: { id: 12 },
    body: { name: 'Chicken Breast', quantity: 35, threshold: 5, cost_per_unit: 240, reason: 'Physical count fix' }
  }, editRes);
  assert.equal(editRes.statusCode, 200);
  assert.equal(insertedExpenses.length, 0);
});

test('purchasing ingredients, desserts, equipment, and assets records actual purchase cost (not retail price) in Money Out without duplicates', async () => {
  const expenses = [];
  let nextExpId = 1;
  let nextMovId = 10;
  const queryFn = async (sql, params = []) => {
    if (/FROM Inventory WHERE id/i.test(sql)) {
      return [[{ id: 5, name: 'Buko Shreds', category: 'Desserts', quantity: 10, unit: 'kg', cost_per_unit: 140, supplier: 'Laguna Fresh' }]];
    }
    if (/FROM CateringAssets WHERE id/i.test(sql)) {
      return [[{ id: 8, name: 'Stainless Chafing Dish', quantity: 4, unit: 'pcs', retail_price: 2800, cost_per_unit: 1650 }]];
    }
    if (/FROM DishIngredients di/i.test(sql)) return [[{ category: 'Dessert' }]];
    if (/INSERT INTO inventory_movements/i.test(sql)) return [{ insertId: ++nextMovId }];
    if (/SELECT id FROM catering_expenses WHERE reference_key/i.test(sql)) {
      const hit = expenses.find((e) => e.reference_key === params[0]);
      return [hit ? [{ id: hit.id }] : []];
    }
    if (/INSERT INTO catering_expenses/i.test(sql)) {
      expenses.push({
        id: nextExpId++,
        category: params[0],
        description: params[1],
        amount: params[2],
        expense_date: params[3],
        source_type: params[5],
        source_id: params[6],
        reference_key: params[7],
        item_name: params[10],
        quantity: params[11],
        unit_cost: params[12]
      });
      return [{ insertId: nextExpId - 1 }];
    }
    if (/UPDATE catering_expenses/i.test(sql)) {
      const target = expenses.find((e) => e.id === params[15]);
      if (target) target.amount = params[2];
      return [{ affectedRows: 1 }];
    }
    return [{ affectedRows: 1 }];
  };

  const { ctrl: invCtrl } = loadWithMockPool('Backend/Controller/inventoryController.js', queryFn);
  const { ctrl: astCtrl } = loadWithMockPool('Backend/Controller/assetsController.js', queryFn);

  // 1. Purchase Dessert inventory item with negotiated total cost
  const dRes = makeRes();
  await invCtrl.purchaseInventory({
    user: { role: 'admin', username: 'Admin' },
    params: { id: 5 },
    body: { quantity: 10, unitCost: 140, purchaseCost: 1350, purchaseDate: '2026-12-01', purchaseRef: 'PO-2026-001' }
  }, dRes);
  assert.equal(dRes.statusCode, 201);
  assert.equal(expenses.length, 1);
  assert.equal(expenses[0].category, 'Desserts');
  assert.equal(expenses[0].amount, 1350);

  // 2. Retrying same purchaseRef updates cleanly without creating duplicate expense row
  const dRetryRes = makeRes();
  await invCtrl.purchaseInventory({
    user: { role: 'admin', username: 'Admin' },
    params: { id: 5 },
    body: { quantity: 10, unitCost: 140, purchaseCost: 1350, purchaseDate: '2026-12-01', purchaseRef: 'PO-2026-001' }
  }, dRetryRes);
  assert.equal(dRetryRes.statusCode, 201);
  assert.equal(expenses.length, 1, 'Duplicate referenceKey must not insert a second Money Out row');

  // 3. Purchase Equipment asset -> uses actual purchaseCost (8000), NOT retail_price (2800 * 5 = 14000)
  const aRes = makeRes();
  await astCtrl.purchaseAsset({
    user: { role: 'admin', username: 'Admin' },
    params: { id: 8 },
    body: { quantity: 5, unitCost: 1600, purchaseCost: 8000, purchaseDate: '2026-12-01', purchaseRef: 'PO-2026-002' }
  }, aRes);
  assert.equal(aRes.statusCode, 201);
  assert.equal(expenses.length, 2);
  assert.equal(expenses[1].category, 'Equipment');
  assert.equal(expenses[1].amount, 8000);
});

test('manager purchase queues for approval with 0 Money Out until approved by Admin', async () => {
  const expenses = [];
  let approvalPayload = null;
  const queryFn = async (sql, params = []) => {
    if (/SELECT \* FROM CateringAssets WHERE id=\? LIMIT 1/i.test(sql)) {
      return [[{ id: 2, name: 'Monoblock Chair', quantity: 50, unit: 'pcs', retail_price: 350, cost_per_unit: 220 }]];
    }
    if (/SELECT \* FROM CateringAssets WHERE id=\? FOR UPDATE/i.test(sql)) {
      return [[{ id: 2, name: 'Monoblock Chair', quantity: 50, unit: 'pcs', retail_price: 350, cost_per_unit: 220 }]];
    }
    if (/INSERT INTO inventory_approval_requests/i.test(sql)) {
      approvalPayload = params[4];
      return [{ insertId: 77 }];
    }
    if (/FROM inventory_approval_requests WHERE id/i.test(sql)) {
      return [[{ id: 77, action_type: 'asset_purchase', target_type: 'asset', target_id: 2, status: 'pending', requested_by: 'mgr', summary: 'Purchase chairs', payload: approvalPayload }]];
    }
    if (/INSERT INTO inventory_movements/i.test(sql)) return [{ insertId: 501 }];
    if (/SELECT id FROM catering_expenses WHERE reference_key/i.test(sql)) return [[]];
    if (/INSERT INTO catering_expenses/i.test(sql)) {
      expenses.push({ category: params[0], amount: params[2], ref: params[7] });
      return [{ insertId: 88 }];
    }
    return [{ affectedRows: 1 }];
  };

  const { ctrl: astCtrl } = loadWithMockPool('Backend/Controller/assetsController.js', queryFn);
  const { ctrl: invCtrl } = loadWithMockPool('Backend/Controller/inventoryController.js', queryFn);

  const mgrRes = makeRes();
  await astCtrl.purchaseAsset({
    user: { role: 'manager', username: 'mgr' },
    params: { id: 2 },
    body: { quantity: 10, unitCost: 220, purchaseCost: 2150, purchaseDate: '2026-12-01' }
  }, mgrRes);
  assert.equal(mgrRes.statusCode, 202);
  assert.equal(expenses.length, 0, 'Pending approval must NOT record Money Out yet');

  const appRes = makeRes();
  await invCtrl.reviewApproval({
    user: { role: 'admin', username: 'Admin' },
    params: { id: 77 },
    body: { decision: 'approved' }
  }, appRes);
  assert.equal(appRes.statusCode, 200);
  assert.equal(expenses.length, 1);
  assert.equal(expenses[0].category, 'Assets');
  assert.equal(expenses[0].amount, 2150);
  assert.equal(expenses[0].ref, 'approval:77');
});

test('editing and cancelling purchase expenses updates Money Out and Sales Analytics totals accurately without double counting', async () => {
  const rows = [
    {
      id: 11, category: 'Ingredients', description: 'Purchase: Pork Belly', amount: 3400,
      expense_date: '2026-12-01', source_type: 'inventory_purchase', source_id: 201,
      reference_key: 'inv_mov:201', item_id: 3, item_name: 'Pork Belly', quantity: 10, unit_cost: 340, status: 'active'
    }
  ];
  const movements = [];
  const queryFn = async (sql, params = []) => {
    if (/FROM catering_expenses WHERE id = \?/i.test(sql)) return [[rows[0]]];
    if (/UPDATE catering_expenses\s+SET category/i.test(sql)) {
      rows[0].amount = params[2];
      rows[0].quantity = params[4];
      return [{ affectedRows: 1 }];
    }
    if (/UPDATE catering_expenses SET status = 'cancelled'/i.test(sql)) {
      rows[0].status = 'cancelled';
      return [{ affectedRows: 1 }];
    }
    if (/SELECT id, name, quantity FROM Inventory/i.test(sql)) {
      return [[{ id: 3, name: 'Pork Belly', quantity: 25 }]];
    }
    if (/INSERT INTO inventory_movements/i.test(sql)) {
      movements.push({ change_qty: params[3], reason: params[6] });
      return [{ insertId: 202 }];
    }
    return [{ affectedRows: 1 }];
  };
  const { ctrl: setCtrl } = loadWithMockPool('Backend/Controller/settingsController.js', queryFn);

  // 1. Edit purchase amount from 3400 -> 3600
  const editRes = makeRes();
  await setCtrl.updateExpense({
    user: { username: 'Admin' },
    params: { id: 11 },
    body: { amount: 3600, quantity: 10 }
  }, editRes);
  assert.equal(editRes.statusCode, 200);
  assert.equal(rows[0].amount, 3600);

  // 2. Verify Sales Analytics deduplicates persisted expense against its matching inventory_movements row and ignores stock restorations/initial seeds
  const makeEl = () => ({ value: '', textContent: '', innerHTML: '', style: {}, parentElement: { querySelector: () => null, appendChild() {} } });
  const els = {};
  ['sales-period', 'sales-week', 'sales-year', 'sales-range', 'sales-total', 'sales-money-out',
   'sales-profit', 'sales-bookings', 'sales-avg', 'sales-best-label', 'sales-best',
   'sales-title-rev', 'sales-title-count', 'sales-month-chart', 'sales-count-chart',
   'sales-money-in-sources', 'sales-money-out-sources', 'sales-expenses-tbody',
   'sales-by-status', 'sales-by-type'].forEach((id) => { els[id] = makeEl(); });
  els['sales-period'].value = 'monthly';
  els['sales-year'].value = '2026';

  const ctx = {
    window: {
      _salesExpensesCache: [
        { ...rows[0] },
        { id: 12, category: 'Equipment', description: 'Purchase: Chafing Dish', amount: 5000, expense_date: '2026-12-01', source_type: 'asset_purchase', status: 'active' }
      ],
      _salesMovementsCache: [
        { id: 201, item_type: 'ingredient', item_id: 3, item_name: 'Pork Belly', change_qty: 10, reason: 'Purchased (+10 kg)', created_at: '2026-12-01T08:00:00Z' },
        { id: 202, item_type: 'ingredient', item_id: 4, item_name: 'Carrots', change_qty: 5, reason: 'Booking #14 cancelled (stock restored)', created_at: '2026-12-01T09:00:00Z' },
        { id: 203, item_type: 'ingredient', item_id: 5, item_name: 'Onion', change_qty: 20, reason: 'Initial menu inventory stock seeded', created_at: '2026-12-01T07:00:00Z' },
        { id: 204, item_type: 'ingredient', item_id: 6, item_name: 'Garlic', change_qty: 3, reason: 'Manual adjustment (+3)', created_at: '2026-12-01T10:00:00Z' }
      ]
    },
    globalThis: {},
    document: { getElementById: (id) => els[id] || makeEl(), createElement: () => ({ id: '', style: {}, textContent: '' }) },
    fmtMoney: (n) => '₱' + Number(n || 0).toLocaleString('en-PH'),
    auditEscape: (s) => String(s || ''),
    data: {
      inventory: [{ id: 3, name: 'Pork Belly', costPerUnit: 340 }, { id: 4, name: 'Carrots', costPerUnit: 95 }, { id: 5, name: 'Onion', costPerUnit: 120 }, { id: 6, name: 'Garlic', costPerUnit: 140 }],
      bookings: [{ id: 'DB-1', client: 'Ana', event: 'Birthday', date: '2026-12-10', status: 'Completed', basePkgAmount: 25000, transportFee: 500, addCost: 0, addGuestsCost: 0, amount: 25500, damageFee: 0, damageFeePaid: false }]
    }
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(read('Admin/sales-analytics.js'), ctx);
  ctx.renderSalesAnalytics();

  // Only persisted Expenses (3600 + 5000 = 8600) count; mov 201 is deduplicated; mov 202/203/204 are non-purchase movements
  assert.equal(els['sales-money-out'].textContent, '₱8,600');
  assert.equal(els['sales-profit'].textContent, '₱16,900');

  // 3. Cancel purchase #11 with revertStock -> marks cancelled & excludes 3600 from active Money Out
  const cancelRes = makeRes();
  await setCtrl.cancelExpense({
    user: { username: 'Admin' },
    params: { id: 11 },
    body: { revertStock: true }
  }, cancelRes);
  assert.equal(cancelRes.statusCode, 200);
  assert.equal(rows[0].status, 'cancelled');
  assert.equal(movements.length, 1);
  assert.equal(movements[0].change_qty, -10);

  ctx.window._salesExpensesCache[0].status = 'cancelled';
  ctx.renderSalesAnalytics();
  assert.equal(els['sales-money-out'].textContent, '₱5,000');
  assert.equal(els['sales-profit'].textContent, '₱20,500');
});
