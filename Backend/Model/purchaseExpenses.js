const pool = require('./db');

const EQUIPMENT_PATTERN = /\b(chafing|warmer|burner|tent|canopy|pavilion|sound|speaker|mic|microphone|cooler|dispenser|fountain|spotlight|light|lights|stove|oven|freezer|refrigerator|fridge|generator|equipment)\b/i;
const DESSERT_PATTERN = /\b(dessert|desserts|buko|pandan|mango|tapioca|graham|gulaman|sago|gelatin|jelly|fruit salad|condensed milk|all-purpose cream|leche flan|halo|ube|cake|pastry)\b/i;
const SUPPLY_PATTERN = /\b(suppl|packaging|disposable|container|napkin|tissue|foil|cling|wrap|bag|gloves|apron|detergent|soap|sanitizer|charcoal|lpg|gas)\b/i;

function roundMoney(v) {
  const num = Number(v);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num * 100) / 100;
}

function normalizeIsoDate(raw) {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return raw.toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
  }
  const s = String(raw || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
}

function classifyInventoryExpenseCategory({
  targetType = 'ingredient',
  itemCategory = '',
  itemName = '',
  explicitCategory = '',
  isDessertLinked = false
} = {}) {
  const explicit = String(explicitCategory || '').trim();
  if (explicit && explicit.toLowerCase() !== 'auto') {
    return explicit.slice(0, 60);
  }

  const catLower = String(itemCategory || '').trim().toLowerCase();
  const nameLower = String(itemName || '').trim().toLowerCase();

  if (targetType === 'asset') {
    if (catLower === 'equipment' || EQUIPMENT_PATTERN.test(nameLower)) return 'Equipment';
    return 'Assets';
  }

  if (catLower === 'dessert' || catLower === 'desserts' || isDessertLinked) {
    return 'Desserts';
  }
  if (catLower === 'supplies' || catLower === 'supply' || SUPPLY_PATTERN.test(catLower) || SUPPLY_PATTERN.test(nameLower)) {
    return 'Supplies';
  }
  if (catLower === 'other') {
    if (DESSERT_PATTERN.test(nameLower)) return 'Desserts';
    return 'Other Inventory';
  }
  if (DESSERT_PATTERN.test(nameLower) && (catLower === 'dairy' || catLower === 'beverages')) {
    return 'Desserts';
  }
  return 'Ingredients';
}

async function isInventoryDessertLinked(connOrPool, inventoryId) {
  const db = connOrPool || pool;
  const id = Number(inventoryId);
  if (!Number.isInteger(id) || id <= 0) return false;
  try {
    const [rows] = await db.query(
      `SELECT d.category
       FROM DishIngredients di
       JOIN Dishes d ON d.id = di.dish_id
       WHERE di.inventory_id = ? AND COALESCE(d.is_archived, 0) = 0`,
      [id]
    );
    if (!Array.isArray(rows) || !rows.length) return false;
    return rows.every((r) => String(r.category || '').trim().toLowerCase() === 'dessert');
  } catch (e) {
    return false;
  }
}

function resolveActualPurchaseAmount({ quantity = 0, unitCost = 0, totalCost = null } = {}) {
  const explicitTotal = totalCost !== undefined && totalCost !== null && String(totalCost).trim() !== ''
    ? roundMoney(totalCost)
    : 0;
  if (explicitTotal > 0) return explicitTotal;
  const qty = Math.max(0, Number(quantity) || 0);
  const uc = roundMoney(unitCost);
  if (qty <= 0 || uc <= 0) return 0;
  return roundMoney(qty * uc);
}

async function recordPurchaseExpense(connOrPool, entry = {}) {
  const db = connOrPool || pool;
  const qty = Math.max(0, Number(entry.quantity) || 0);
  const unitCostInput = roundMoney(entry.unitCost);
  const amount = resolveActualPurchaseAmount({
    quantity: qty,
    unitCost: unitCostInput,
    totalCost: entry.totalCost ?? entry.purchaseCost ?? entry.amount
  });
  if (amount <= 0 || qty <= 0) return null;

  const effectiveUnitCost = unitCostInput > 0
    ? unitCostInput
    : (qty > 0 ? roundMoney(amount / qty) : 0);

  const category = classifyInventoryExpenseCategory({
    targetType: entry.targetType || 'ingredient',
    itemCategory: entry.itemCategory,
    itemName: entry.itemName,
    explicitCategory: entry.category,
    isDessertLinked: Boolean(entry.isDessertLinked)
  });

  const itemName = String(entry.itemName || 'Inventory Item').trim().slice(0, 150);
  const unit = String(entry.unit || 'pcs').trim().slice(0, 40) || 'pcs';
  const supplier = entry.supplier ? String(entry.supplier).trim().slice(0, 120) : null;
  const expenseDate = normalizeIsoDate(entry.expenseDate || entry.purchaseDate);
  const actor = String(entry.actor || 'Admin').trim().slice(0, 80) || 'Admin';
  const sourceType = String(entry.sourceType || (entry.targetType === 'asset' ? 'asset_purchase' : 'inventory_purchase')).slice(0, 30);
  const sourceId = entry.sourceId ? Number(entry.sourceId) : null;
  const itemType = String(entry.itemType || (category.toLowerCase().replace(/\s+/g, '_'))).slice(0, 30);
  const itemId = entry.itemId ? Number(entry.itemId) : null;
  const refKey = entry.referenceKey
    ? String(entry.referenceKey).trim().slice(0, 100)
    : (sourceId ? `${sourceType}:${sourceId}` : null);

  const unitCostNote = effectiveUnitCost > 0 ? ` @ ₱${effectiveUnitCost.toLocaleString('en-PH')}/${unit}` : '';
  const supplierNote = supplier ? ` (${supplier})` : '';
  const notesNote = entry.notes ? ` - ${String(entry.notes).trim().slice(0, 90)}` : '';
  const description = String(
    entry.description || `Purchase: ${itemName} (+${qty} ${unit}${unitCostNote})${supplierNote}${notesNote}`
  ).trim().slice(0, 300);

  if (refKey) {
    const [existing] = await db.query(
      'SELECT id FROM catering_expenses WHERE reference_key = ? LIMIT 1',
      [refKey]
    );
    if (existing.length) {
      await db.query(
        `UPDATE catering_expenses
         SET category = ?, description = ?, amount = ?, expense_date = ?, source_type = ?, source_id = ?,
             item_type = ?, item_id = ?, item_name = ?, quantity = ?, unit_cost = ?, unit = ?, supplier = ?,
             created_by = ?, status = 'active'
         WHERE id = ?`,
        [
          category, description, amount, expenseDate, sourceType, sourceId,
          itemType, itemId, itemName, qty, effectiveUnitCost, unit, supplier,
          actor, existing[0].id
        ]
      );
      return existing[0].id;
    }
  }

  const [res] = await db.query(
    `INSERT INTO catering_expenses
      (category, description, amount, expense_date, booking_id, created_by,
       source_type, source_id, reference_key, item_type, item_id, item_name,
       quantity, unit_cost, unit, supplier, status)
     VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
    [
      category, description, amount, expenseDate, actor,
      sourceType, sourceId, refKey, itemType, itemId, itemName,
      qty, effectiveUnitCost, unit, supplier
    ]
  );
  return res.insertId || null;
}

module.exports = {
  roundMoney,
  normalizeIsoDate,
  classifyInventoryExpenseCategory,
  isInventoryDessertLinked,
  resolveActualPurchaseAmount,
  recordPurchaseExpense
};
