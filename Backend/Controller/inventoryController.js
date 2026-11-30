const pool = require('../Model/db');
const { writeAudit } = require('../Model/audit');
const { notify } = require('../Model/notifications');
const {
  recordMovement,
  listMovements,
  getUpcomingReadiness,
  createApprovalRequest,
  listApprovalRequests
} = require('../Model/stockMovements');
const {
  roundMoney,
  normalizeIsoDate,
  isInventoryDessertLinked,
  resolveActualPurchaseAmount,
  recordPurchaseExpense
} = require('../Model/purchaseExpenses');

let _batchMod = null;
function batchesHelper() {
  if (_batchMod) return _batchMod;
  try {
    _batchMod = require('../Model/inventoryBatches');
  } catch (e) {
    _batchMod = {
      ensureInitialBatchIfEmpty: async () => {},
      addBatchLot: async () => null,
      consumeBatchesFEFO: async () => [],
      restoreToBatches: async () => {},
      getBatchesMap: async () => new Map()
    };
  }
  return _batchMod;
}

function parseBoolFlag(v) {
  return v === true || v === 1 || String(v || '').toLowerCase() === 'true' || String(v || '') === '1';
}

function parsePurchaseMeta(body = {}) {
  const recordPurchase = parseBoolFlag(body.recordPurchase ?? body.record_purchase ?? body.isPurchase ?? body.is_purchase);
  const purchaseCost = body.purchaseCost ?? body.purchase_cost ?? body.totalCost ?? body.total_cost;
  const purchaseDate = normalizeIsoDate(body.purchaseDate ?? body.purchase_date ?? body.expenseDate ?? body.expense_date);
  const expenseCategory = String(body.expenseCategory ?? body.expense_category ?? '').trim().slice(0, 60);
  const referenceKey = body.purchaseRef ? String(body.purchaseRef).trim().slice(0, 100) : '';
  const notes = String(body.notes ?? body.purchaseNotes ?? '').trim().slice(0, 120);
  return { recordPurchase, purchaseCost, purchaseDate, expenseCategory, referenceKey, notes };
}

function parseIngredientInput(body = {}) {
  const name = String(body.name || '').trim().slice(0, 120);
  const category = String(body.category || 'Other').trim().slice(0, 80) || 'Other';
  const unit = String(body.unit || 'pcs').trim().slice(0, 40) || 'pcs';
  const quantity = Number(body.quantity ?? 0);
  const threshold = Number(body.threshold ?? 0);
  const goodLevelRaw = body.good_level ?? body.goodLevel;
  const good_level = goodLevelRaw != null && goodLevelRaw !== ''
    ? Math.max(0, Math.trunc(Number(goodLevelRaw) || 0))
    : Math.max(threshold * 3, 1);
  const is_perishable = body.is_perishable ? 1 : 0;
  const rawExpVal = body.expiry_date ?? body.expiryDate ?? '';
  let rawExp = '';
  if (rawExpVal instanceof Date && !Number.isNaN(rawExpVal.getTime())) {
    rawExp = rawExpVal.toISOString().slice(0, 10);
  } else {
    rawExp = String(rawExpVal || '').trim();
    if (/^\d{4}-\d{2}-\d{2}T/.test(rawExp)) rawExp = rawExp.slice(0, 10);
  }
  const expiry_date = /^\d{4}-\d{2}-\d{2}$/.test(rawExp) ? rawExp : null;
  const cost_per_unit = Math.max(0, Math.round((Number(body.cost_per_unit ?? body.costPerUnit ?? 0) || 0) * 100) / 100);
  const supplier = String(body.supplier || '').trim().slice(0, 120) || null;
  return { name, category, unit, quantity, threshold, good_level, is_perishable, expiry_date, cost_per_unit, supplier };
}

exports.getAllInventory = async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM Inventory ORDER BY id DESC');
    const batchesMap = await batchesHelper().getBatchesMap(pool);
    res.json(rows.map((r) => ({ ...r, batches: batchesMap.get(Number(r.id)) || [] })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getBatches = async (req, res) => {
  try {
    const [itemRows] = await pool.query('SELECT * FROM Inventory WHERE id = ? LIMIT 1', [req.params.id]);
    if (!itemRows.length) return res.status(404).json({ error: 'Inventory item not found' });
    await batchesHelper().ensureInitialBatchIfEmpty(pool, itemRows[0]);
    const [batches] = await pool.query(
      `SELECT * FROM inventory_batches
       WHERE inventory_id = ?
       ORDER BY (qty_remaining > 0) DESC, (expiry_date IS NULL) ASC, expiry_date ASC, received_at ASC, id ASC`,
      [req.params.id]
    );
    res.json({ inventoryId: Number(req.params.id), name: itemRows[0].name, unit: itemRows[0].unit, batches });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.createInventory = async (req, res) => {
  try {
    const parsed = parseIngredientInput(req.body);
    if (!parsed.name) return res.status(400).json({ error: 'Name is required' });
    const [existing] = await pool.query(
      'SELECT id FROM Inventory WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) LIMIT 1',
      [parsed.name]
    );
    if (existing.length) return res.status(409).json({ error: 'An ingredient with this name already exists' });
    if (!Number.isInteger(parsed.quantity) || parsed.quantity < 0 || !Number.isInteger(parsed.threshold) || parsed.threshold < 0) {
      return res.status(400).json({ error: 'Quantity and threshold must be whole numbers (0 or greater)' });
    }
    if (parsed.is_perishable && !parsed.expiry_date) {
      return res.status(400).json({ error: 'Expiration date is required for perishable items.' });
    }

    const pMeta = parsePurchaseMeta(req.body);
    const actualPurchaseTotal = pMeta.recordPurchase
      ? resolveActualPurchaseAmount({ quantity: parsed.quantity, unitCost: parsed.cost_per_unit, totalCost: pMeta.purchaseCost })
      : 0;
    if (pMeta.recordPurchase && parsed.quantity > 0 && actualPurchaseTotal <= 0) {
      return res.status(400).json({ error: 'Enter the actual unit cost or total purchase cost greater than 0 to record a purchase expense.' });
    }

    if (req.user?.role === 'manager') {
      const requestId = await createApprovalRequest({
        actionType: 'create',
        targetType: 'ingredient',
        itemName: parsed.name,
        payload: {
          ...parsed,
          recordPurchase: pMeta.recordPurchase,
          purchaseCost: actualPurchaseTotal,
          purchaseDate: pMeta.purchaseDate,
          expenseCategory: pMeta.expenseCategory,
          referenceKey: pMeta.referenceKey,
          notes: pMeta.notes
        },
        summary: `Add ingredient "${parsed.name}" (${parsed.quantity} ${parsed.unit}${parsed.is_perishable ? ', perishable, exp ' + parsed.expiry_date : ''}${pMeta.recordPurchase && actualPurchaseTotal > 0 ? ', Purchase ₱' + actualPurchaseTotal.toLocaleString('en-PH') : ''})`,
        user: req.user
      });
      await notify('approval', 'Inventory Approval Required', `${req.user.username} requested to add "${parsed.name}" (${parsed.quantity} ${parsed.unit}).`, ['admin'], 'inventory');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Submitted for Administrator approval.' });
    }

    const [result] = await pool.query(
      `INSERT INTO Inventory (name, category, quantity, unit, threshold, good_level, is_perishable, expiry_date, cost_per_unit, supplier, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [parsed.name, parsed.category, parsed.quantity, parsed.unit, parsed.threshold, parsed.good_level, parsed.is_perishable, parsed.expiry_date, parsed.cost_per_unit, parsed.supplier]
    );
    if (parsed.quantity > 0) {
      await batchesHelper().addBatchLot(pool, {
        inventoryId: result.insertId,
        qty: parsed.quantity,
        unitCost: parsed.cost_per_unit,
        expiryDate: parsed.expiry_date,
        supplier: parsed.supplier,
        notes: pMeta.recordPurchase && actualPurchaseTotal > 0 ? 'Initial purchase lot' : 'Initial stock lot'
      });
    }
    const movId = await recordMovement(pool, {
      itemType: 'ingredient',
      itemId: result.insertId,
      itemName: parsed.name,
      changeQty: parsed.quantity,
      previousQty: 0,
      newQty: parsed.quantity,
      reason: pMeta.recordPurchase && actualPurchaseTotal > 0 ? 'Purchased initial stock' : 'Initial stock added',
      actor: req.user?.username || 'system'
    });
    let expenseId = null;
    if (pMeta.recordPurchase && parsed.quantity > 0 && actualPurchaseTotal > 0) {
      expenseId = await recordPurchaseExpense(pool, {
        targetType: 'ingredient',
        sourceType: 'inventory_purchase',
        sourceId: movId || result.insertId,
        referenceKey: pMeta.referenceKey || (movId ? `inv_mov:${movId}` : `inv_init:${result.insertId}`),
        itemId: result.insertId,
        itemName: parsed.name,
        itemCategory: parsed.category,
        category: pMeta.expenseCategory,
        quantity: parsed.quantity,
        unitCost: parsed.cost_per_unit,
        totalCost: actualPurchaseTotal,
        unit: parsed.unit,
        supplier: parsed.supplier,
        purchaseDate: pMeta.purchaseDate,
        notes: pMeta.notes,
        actor: req.user?.username || 'Admin'
      });
    }
    res.status(201).json({ message: 'Inventory item created', inventoryId: result.insertId, expenseId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getInventoryById = async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM Inventory WHERE id = ?', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Inventory item not found' });
    const batchesMap = await batchesHelper().getBatchesMap(pool);
    res.json({ ...rows[0], batches: batchesMap.get(Number(rows[0].id)) || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.updateInventory = async (req, res) => {
  try {
    const [prevRows] = await pool.query('SELECT * FROM Inventory WHERE id=? LIMIT 1', [req.params.id]);
    if (!prevRows.length) return res.status(404).json({ error: 'Inventory item not found' });
    const prev = prevRows[0];

    const mergedBody = {
      ...prev,
      ...req.body,
      category: req.body.category ?? prev.category,
      unit: req.body.unit ?? prev.unit,
      good_level: req.body.good_level ?? req.body.goodLevel ?? prev.good_level,
      is_perishable: req.body.is_perishable !== undefined ? req.body.is_perishable : prev.is_perishable,
      expiry_date: req.body.expiry_date !== undefined ? req.body.expiry_date : (req.body.expiryDate !== undefined ? req.body.expiryDate : prev.expiry_date),
      cost_per_unit: req.body.cost_per_unit ?? req.body.costPerUnit ?? prev.cost_per_unit,
      supplier: req.body.supplier !== undefined ? req.body.supplier : prev.supplier
    };
    const parsed = parseIngredientInput(mergedBody);
    if (!parsed.name) return res.status(400).json({ error: 'Name is required' });

    const [existing] = await pool.query(
      'SELECT id FROM Inventory WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) AND id<>? LIMIT 1',
      [parsed.name, req.params.id]
    );
    if (existing.length) return res.status(409).json({ error: 'An ingredient with this name already exists' });
    if (!Number.isInteger(parsed.quantity) || parsed.quantity < 0 || !Number.isInteger(parsed.threshold) || parsed.threshold < 0) {
      return res.status(400).json({ error: 'Quantity and threshold must be whole numbers (0 or greater)' });
    }
    if (parsed.is_perishable && !parsed.expiry_date) {
      return res.status(400).json({ error: 'Expiration date is required for perishable items.' });
    }

    const prevQty = Math.trunc(Number(prev.quantity) || 0);
    if (req.user?.role === 'manager') {
      const diff = parsed.quantity - prevQty;
      const isRestock = diff > 0 && req.body.reason && String(req.body.reason).toLowerCase().includes('restock');
      const requestId = await createApprovalRequest({
        actionType: isRestock ? 'restock' : 'update',
        targetType: 'ingredient',
        targetId: prev.id,
        itemName: parsed.name,
        payload: { ...parsed, reason: req.body.reason || '' },
        summary: diff !== 0
          ? `${isRestock ? 'Restock' : 'Update'} "${parsed.name}": stock ${prevQty} -> ${parsed.quantity} ${parsed.unit}`
          : `Update details for "${parsed.name}"`,
        user: req.user
      });
      await notify('approval', 'Inventory Approval Required', `${req.user.username} requested to update "${parsed.name}".`, ['admin'], 'inventory');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Submitted for Administrator approval.' });
    }

    await pool.query(
      `UPDATE Inventory
       SET name=?, category=?, quantity=?, unit=?, threshold=?, good_level=?, is_perishable=?, expiry_date=?, cost_per_unit=?, supplier=?, updated_at=NOW()
       WHERE id=?`,
      [parsed.name, parsed.category, parsed.quantity, parsed.unit, parsed.threshold, parsed.good_level, parsed.is_perishable, parsed.expiry_date, parsed.cost_per_unit, parsed.supplier, req.params.id]
    );
    if (parsed.quantity !== prevQty) {
      const diff = parsed.quantity - prevQty;
      if (diff > 0) {
        await batchesHelper().ensureInitialBatchIfEmpty(pool, prev);
        await batchesHelper().addBatchLot(pool, {
          inventoryId: Number(req.params.id),
          qty: diff,
          unitCost: parsed.cost_per_unit,
          expiryDate: parsed.expiry_date,
          supplier: parsed.supplier,
          notes: req.body.reason || `Restocked (+${diff})`
        });
      } else {
        await batchesHelper().consumeBatchesFEFO(pool, {
          inventoryId: Number(req.params.id),
          qty: Math.abs(diff),
          fallbackItem: prev
        });
      }
      await recordMovement(pool, {
        itemType: 'ingredient',
        itemId: req.params.id,
        itemName: parsed.name,
        changeQty: diff,
        previousQty: prevQty,
        newQty: parsed.quantity,
        reason: req.body.reason || (diff > 0 ? `Restocked (+${diff})` : `Manual adjustment (${diff})`),
        actor: req.user?.username || 'system'
      });
    }
    res.json({ message: 'Inventory updated' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.purchaseInventory = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const qty = Math.trunc(Number(req.body?.quantity ?? 0));
    if (!Number.isInteger(qty) || qty <= 0) {
      return res.status(400).json({ error: 'Purchase quantity must be a whole number greater than 0.' });
    }
    const [curRows] = await pool.query('SELECT * FROM Inventory WHERE id=? LIMIT 1', [req.params.id]);
    if (!curRows.length) return res.status(404).json({ error: 'Inventory item not found' });
    const item = curRows[0];

    const rawUnitCost = req.body?.unitCost ?? req.body?.unit_cost ?? req.body?.cost_per_unit ?? req.body?.costPerUnit;
    const unitCost = rawUnitCost !== undefined && rawUnitCost !== null && String(rawUnitCost).trim() !== ''
      ? roundMoney(rawUnitCost)
      : roundMoney(item.cost_per_unit);
    const rawTotal = req.body?.purchaseCost ?? req.body?.purchase_cost ?? req.body?.totalCost ?? req.body?.amount;
    const actualTotal = resolveActualPurchaseAmount({ quantity: qty, unitCost, totalCost: rawTotal });
    if (actualTotal <= 0) {
      return res.status(400).json({ error: 'Enter the actual purchase cost or unit cost greater than 0.' });
    }
    const effectiveUnitCost = unitCost > 0 ? unitCost : roundMoney(actualTotal / qty);
    const purchaseDate = normalizeIsoDate(req.body?.purchaseDate ?? req.body?.purchase_date ?? req.body?.expenseDate);
    const supplier = req.body?.supplier !== undefined
      ? (String(req.body.supplier || '').trim().slice(0, 120) || null)
      : (item.supplier || null);
    const expenseCategory = String(req.body?.expenseCategory ?? req.body?.expense_category ?? '').trim().slice(0, 60);
    const notes = String(req.body?.notes ?? '').trim().slice(0, 120);
    const referenceKey = req.body?.purchaseRef ? String(req.body.purchaseRef).trim().slice(0, 100) : '';
    const rawExp = req.body?.expiryDate ?? req.body?.expiry_date ?? '';
    const expiryDate = /^\d{4}-\d{2}-\d{2}/.test(String(rawExp || '').trim()) ? String(rawExp).trim().slice(0, 10) : item.expiry_date;

    if (req.user?.role === 'manager') {
      const requestId = await createApprovalRequest({
        actionType: 'purchase',
        targetType: 'ingredient',
        targetId: item.id,
        itemName: item.name,
        payload: {
          quantity: qty,
          unit_cost: effectiveUnitCost,
          purchaseCost: actualTotal,
          purchaseDate,
          supplier,
          expenseCategory,
          expiry_date: expiryDate,
          notes,
          referenceKey,
          recordPurchase: true
        },
        summary: `Purchase +${qty} ${item.unit || 'pcs'} of "${item.name}" (₱${actualTotal.toLocaleString('en-PH')})`,
        user: req.user
      });
      await notify('approval', 'Inventory Purchase Approval Required', `${req.user.username} requested purchase of ${qty} ${item.unit || 'pcs'} "${item.name}" (₱${actualTotal.toLocaleString('en-PH')}).`, ['admin'], 'inventory');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Purchase request submitted for Administrator approval.' });
    }

    await conn.beginTransaction();
    const [locked] = await conn.query('SELECT * FROM Inventory WHERE id=? FOR UPDATE', [req.params.id]);
    if (!locked.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'Inventory item not found' });
    }
    const prevQty = Math.trunc(Number(locked[0].quantity) || 0);
    const newQty = prevQty + qty;
    await batchesHelper().ensureInitialBatchIfEmpty(conn, locked[0]);
    const lotId = await batchesHelper().addBatchLot(conn, {
      inventoryId: item.id,
      qty,
      unitCost: effectiveUnitCost,
      expiryDate: expiryDate || null,
      supplier,
      notes: notes || 'Purchased lot'
    });
    const nextExpiry = typeof batchesHelper().syncEarliestExpiryDate === 'function'
      ? await batchesHelper().syncEarliestExpiryDate(conn, item.id)
      : null;
    await conn.query(
      'UPDATE Inventory SET quantity=?, cost_per_unit=?, supplier=?, expiry_date=?, updated_at=NOW() WHERE id=?',
      [newQty, effectiveUnitCost > 0 ? effectiveUnitCost : locked[0].cost_per_unit, supplier, nextExpiry || expiryDate || null, item.id]
    );
    const movId = await recordMovement(conn, {
      itemType: 'ingredient',
      itemId: item.id,
      itemName: locked[0].name,
      changeQty: qty,
      previousQty: prevQty,
      newQty,
      reason: `Purchased (+${qty} ${locked[0].unit || 'pcs'} @ ₱${effectiveUnitCost.toLocaleString('en-PH')}${expiryDate ? ', exp ' + expiryDate : ''})${notes ? ' · ' + notes : ''}`,
      actor: req.user?.username || 'system'
    });
    const dessertLinked = await isInventoryDessertLinked(conn, item.id);
    const expenseId = await recordPurchaseExpense(conn, {
      targetType: 'ingredient',
      sourceType: 'inventory_purchase',
      sourceId: movId || item.id,
      referenceKey: referenceKey || (movId ? `inv_mov:${movId}` : `inv_purch:${item.id}:${Date.now()}`),
      itemId: item.id,
      itemName: locked[0].name,
      itemCategory: locked[0].category,
      isDessertLinked: dessertLinked,
      category: expenseCategory,
      quantity: qty,
      unitCost: effectiveUnitCost,
      totalCost: actualTotal,
      unit: locked[0].unit || 'pcs',
      supplier,
      purchaseDate,
      notes,
      actor: req.user?.username || 'Admin'
    });
    await conn.commit();
    res.status(201).json({
      message: `Purchased ${qty} ${locked[0].unit || 'pcs'} of ${locked[0].name} and recorded ₱${actualTotal.toLocaleString('en-PH')} in Money Out.`,
      inventoryId: item.id,
      batchId: lotId,
      newQuantity: newQty,
      earliestExpiryDate: nextExpiry || expiryDate || null,
      expenseId,
      expenseAmount: actualTotal
    });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

exports.disposeInventory = async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM Inventory WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Inventory item not found' });
    const item = rows[0];
    const currentQty = Math.trunc(Number(item.quantity) || 0);
    const disposeQty = Math.trunc(Number(req.body?.quantity ?? currentQty));
    if (!Number.isInteger(disposeQty) || disposeQty < 1 || disposeQty > currentQty) {
      return res.status(400).json({ error: `Enter a disposal quantity between 1 and ${currentQty}.` });
    }
    const reason = String(req.body?.reason || 'Expired / Spoiled stock disposed').trim().slice(0, 180);

    if (req.user?.role === 'manager') {
      const requestId = await createApprovalRequest({
        actionType: 'dispose',
        targetType: 'ingredient',
        targetId: item.id,
        itemName: item.name,
        payload: { quantity: disposeQty, reason, batchId: req.body?.batchId || null },
        summary: `Dispose ${disposeQty} ${item.unit || 'pcs'} of "${item.name}" (${reason})`,
        user: req.user
      });
      await notify('approval', 'Inventory Disposal Approval Required', `${req.user.username} requested disposal of ${disposeQty} "${item.name}".`, ['admin'], 'inventory');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Disposal request submitted for Administrator approval.' });
    }

    const newQty = Math.max(0, currentQty - disposeQty);
    await pool.query('UPDATE Inventory SET quantity = ?, updated_at = NOW() WHERE id = ?', [newQty, item.id]);
    const consumedLots = await batchesHelper().consumeBatchesFEFO(pool, {
      inventoryId: item.id,
      qty: disposeQty,
      batchId: req.body?.batchId || null,
      fallbackItem: item
    });
    await recordMovement(pool, {
      itemType: 'ingredient',
      itemId: item.id,
      itemName: item.name,
      changeQty: -disposeQty,
      previousQty: currentQty,
      newQty,
      reason: consumedLots.length
        ? `${reason} (FEFO: ${consumedLots.map((l) => `${l.batchCode || 'lot'}${l.expiryDate ? ' exp ' + l.expiryDate : ''}`).join(', ')})`
        : reason,
      actor: req.user?.username || 'system'
    });
    res.json({ message: `Disposed ${disposeQty} ${item.unit || ''} of ${item.name}.`, consumedLots });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.deleteInventory = async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT id, name FROM Inventory WHERE id=? AND is_archived=0 LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Inventory item not found' });
    if (req.user?.role === 'manager') {
      const requestId = await createApprovalRequest({
        actionType: 'archive',
        targetType: 'ingredient',
        targetId: rows[0].id,
        itemName: rows[0].name,
        payload: { archived: true },
        summary: `Archive ingredient "${rows[0].name}"`,
        user: req.user
      });
      await notify('approval', 'Inventory Approval Required', `${req.user.username} requested to archive "${rows[0].name}".`, ['admin'], 'inventory');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Archive request submitted for Administrator approval.' });
    }
    const [result] = await pool.query('UPDATE Inventory SET is_archived=1 WHERE id=? AND is_archived=0', [req.params.id]);
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Inventory item not found' });
    res.json({ message: 'Inventory archived' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.archiveInventory = async (req, res) => {
  try {
    const archived = req.body?.archived === true;
    const [current] = await pool.query('SELECT id, name FROM Inventory WHERE id=?', [req.params.id]);
    if (!current.length) return res.status(404).json({ error: 'Inventory item not found' });
    if (!archived) {
      const [existing] = await pool.query(
        'SELECT id FROM Inventory WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) AND id<>? LIMIT 1',
        [current[0].name, req.params.id]
      );
      if (existing.length) return res.status(409).json({ error: 'Another ingredient with this name already exists' });
    }
    if (req.user?.role === 'manager') {
      const requestId = await createApprovalRequest({
        actionType: archived ? 'archive' : 'restore',
        targetType: 'ingredient',
        targetId: current[0].id,
        itemName: current[0].name,
        payload: { archived },
        summary: `${archived ? 'Archive' : 'Restore'} ingredient "${current[0].name}"`,
        user: req.user
      });
      await notify('approval', 'Inventory Approval Required', `${req.user.username} requested to ${archived ? 'archive' : 'restore'} "${current[0].name}".`, ['admin'], 'inventory');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Submitted for Administrator approval.' });
    }
    const [result] = await pool.query(
      'UPDATE Inventory SET is_archived=? WHERE id=?',
      [archived ? 1 : 0, req.params.id]
    );
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Inventory item not found' });
    res.json({ message: archived ? 'Inventory archived' : 'Inventory restored' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getMovements = async (req, res) => {
  try {
    const rows = await listMovements(String(req.query.item_type || ''), req.query.limit);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getReadiness = async (req, res) => {
  try {
    const summary = await getUpcomingReadiness(req.query.days);
    res.json(summary);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getApprovals = async (req, res) => {
  try {
    const rows = await listApprovalRequests(String(req.query.status || ''));
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.reviewApproval = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const decision = String(req.body?.decision || '').toLowerCase();
    if (!['approved', 'rejected'].includes(decision)) {
      return res.status(400).json({ error: 'Choose approved or rejected.' });
    }
    const reviewNotes = String(req.body?.reviewNotes || '').trim().slice(0, 300);

    await conn.beginTransaction();
    const [rows] = await conn.query('SELECT * FROM inventory_approval_requests WHERE id = ? FOR UPDATE', [req.params.id]);
    const reqRow = rows[0];
    if (!reqRow) {
      await conn.rollback();
      return res.status(404).json({ error: 'Approval request not found.' });
    }
    if (reqRow.status !== 'pending') {
      await conn.rollback();
      return res.status(400).json({ error: `This request was already ${reqRow.status}.` });
    }

    if (decision === 'approved') {
      const payload = JSON.parse(reqRow.payload || '{}');
      const actorLabel = `${reqRow.requested_by} (approved by ${req.user.username})`;
      if (reqRow.target_type === 'ingredient') {
        if (reqRow.action_type === 'create') {
          const [dupe] = await conn.query('SELECT id FROM Inventory WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) LIMIT 1', [payload.name]);
          if (dupe.length) {
            await conn.rollback();
            return res.status(409).json({ error: 'An ingredient with this name already exists.' });
          }
          const [ins] = await conn.query(
            `INSERT INTO Inventory (name, category, quantity, unit, threshold, good_level, is_perishable, expiry_date, cost_per_unit, supplier, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
            [payload.name, payload.category || 'Other', payload.quantity || 0, payload.unit || 'pcs', payload.threshold || 0, payload.good_level || 0, payload.is_perishable ? 1 : 0, payload.expiry_date || null, payload.cost_per_unit || 0, payload.supplier || null]
          );
          if (Number(payload.quantity) > 0) {
            await batchesHelper().addBatchLot(conn, {
              inventoryId: ins.insertId,
              qty: Number(payload.quantity) || 0,
              unitCost: Number(payload.cost_per_unit) || 0,
              expiryDate: payload.expiry_date || null,
              supplier: payload.supplier || null,
              notes: payload.recordPurchase ? 'Initial purchase lot (Admin approved)' : 'Initial stock lot (Admin approved)'
            });
          }
          const movId = await recordMovement(conn, {
            itemType: 'ingredient', itemId: ins.insertId, itemName: payload.name,
            changeQty: Number(payload.quantity) || 0, previousQty: 0, newQty: Number(payload.quantity) || 0,
            reason: payload.recordPurchase ? 'Purchased initial stock (Admin approved)' : 'Initial stock added (Admin approved)',
            actor: actorLabel
          });
          if (payload.recordPurchase && Number(payload.quantity) > 0) {
            await recordPurchaseExpense(conn, {
              targetType: 'ingredient',
              sourceType: 'inventory_purchase',
              sourceId: movId || reqRow.id,
              referenceKey: payload.referenceKey || `approval:${reqRow.id}`,
              itemId: ins.insertId,
              itemName: payload.name,
              itemCategory: payload.category || 'Other',
              category: payload.expenseCategory,
              quantity: Number(payload.quantity) || 0,
              unitCost: Number(payload.cost_per_unit) || 0,
              totalCost: payload.purchaseCost,
              unit: payload.unit || 'pcs',
              supplier: payload.supplier || null,
              purchaseDate: payload.purchaseDate,
              notes: payload.notes,
              actor: actorLabel
            });
          }
        } else if (reqRow.action_type === 'purchase') {
          const [cur] = await conn.query('SELECT * FROM Inventory WHERE id=? FOR UPDATE', [reqRow.target_id]);
          if (!cur.length) { await conn.rollback(); return res.status(404).json({ error: 'Target ingredient no longer exists.' }); }
          const prevQty = Math.trunc(Number(cur[0].quantity) || 0);
          const addQty = Math.max(0, Math.trunc(Number(payload.quantity) || 0));
          const newQty = prevQty + addQty;
          const unitCost = Number(payload.unit_cost) > 0 ? Number(payload.unit_cost) : Number(cur[0].cost_per_unit) || 0;
          const supplier = payload.supplier !== undefined ? payload.supplier : cur[0].supplier;
          const expDate = payload.expiry_date || cur[0].expiry_date;
          await batchesHelper().ensureInitialBatchIfEmpty(conn, cur[0]);
          await batchesHelper().addBatchLot(conn, {
            inventoryId: cur[0].id,
            qty: addQty,
            unitCost,
            expiryDate: expDate || null,
            supplier: supplier || null,
            notes: payload.notes || 'Purchased lot (Admin approved)'
          });
          const nextExp = typeof batchesHelper().syncEarliestExpiryDate === 'function'
            ? await batchesHelper().syncEarliestExpiryDate(conn, cur[0].id)
            : null;
          await conn.query(
            'UPDATE Inventory SET quantity=?, cost_per_unit=?, supplier=?, expiry_date=?, updated_at=NOW() WHERE id=?',
            [newQty, unitCost, supplier || null, nextExp || expDate || null, cur[0].id]
          );
          const movId = await recordMovement(conn, {
            itemType: 'ingredient', itemId: cur[0].id, itemName: cur[0].name,
            changeQty: addQty, previousQty: prevQty, newQty,
            reason: `Purchased (+${addQty} ${cur[0].unit || 'pcs'}${expDate ? ', exp ' + expDate : ''}) (Admin approved)`,
            actor: actorLabel
          });
          const dessertLinked = await isInventoryDessertLinked(conn, cur[0].id);
          await recordPurchaseExpense(conn, {
            targetType: 'ingredient',
            sourceType: 'inventory_purchase',
            sourceId: movId || reqRow.id,
            referenceKey: payload.referenceKey || `approval:${reqRow.id}`,
            itemId: cur[0].id,
            itemName: cur[0].name,
            itemCategory: cur[0].category,
            isDessertLinked: dessertLinked,
            category: payload.expenseCategory,
            quantity: addQty,
            unitCost,
            totalCost: payload.purchaseCost,
            unit: cur[0].unit || 'pcs',
            supplier: supplier || null,
            purchaseDate: payload.purchaseDate,
            notes: payload.notes,
            actor: actorLabel
          });
        } else if (reqRow.action_type === 'update' || reqRow.action_type === 'restock') {
          const [cur] = await conn.query('SELECT * FROM Inventory WHERE id=? LIMIT 1', [reqRow.target_id]);
          if (!cur.length) { await conn.rollback(); return res.status(404).json({ error: 'Target ingredient no longer exists.' }); }
          const prevQty = Math.trunc(Number(cur[0].quantity) || 0);
          const newQty = Math.trunc(Number(payload.quantity) || 0);
          await conn.query(
            `UPDATE Inventory SET name=?, category=?, quantity=?, unit=?, threshold=?, good_level=?, is_perishable=?, expiry_date=?, cost_per_unit=?, supplier=?, updated_at=NOW() WHERE id=?`,
            [payload.name, payload.category || 'Other', newQty, payload.unit || 'pcs', payload.threshold || 0, payload.good_level || 0, payload.is_perishable ? 1 : 0, payload.expiry_date || null, payload.cost_per_unit || 0, payload.supplier || null, reqRow.target_id]
          );
          if (newQty !== prevQty) {
            const diff = newQty - prevQty;
            if (diff > 0) {
              await batchesHelper().ensureInitialBatchIfEmpty(conn, cur[0]);
              await batchesHelper().addBatchLot(conn, {
                inventoryId: reqRow.target_id,
                qty: diff,
                unitCost: Number(payload.cost_per_unit) || 0,
                expiryDate: payload.expiry_date || null,
                supplier: payload.supplier || null,
                notes: (payload.reason || `Restocked (+${diff})`) + ' (Admin approved)'
              });
            } else {
              await batchesHelper().consumeBatchesFEFO(conn, {
                inventoryId: reqRow.target_id,
                qty: Math.abs(diff),
                fallbackItem: cur[0]
              });
            }
            await recordMovement(conn, {
              itemType: 'ingredient', itemId: reqRow.target_id, itemName: payload.name,
              changeQty: diff, previousQty: prevQty, newQty,
              reason: (payload.reason || (diff > 0 ? `Restocked (+${diff})` : `Adjustment (${diff})`)) + ' (Admin approved)',
              actor: actorLabel
            });
          }
        } else if (reqRow.action_type === 'dispose') {
          const [cur] = await conn.query('SELECT * FROM Inventory WHERE id=? LIMIT 1', [reqRow.target_id]);
          if (!cur.length) { await conn.rollback(); return res.status(404).json({ error: 'Target ingredient no longer exists.' }); }
          const prevQty = Math.trunc(Number(cur[0].quantity) || 0);
          const disp = Math.min(prevQty, Math.trunc(Number(payload.quantity) || 0));
          const newQty = Math.max(0, prevQty - disp);
          await conn.query('UPDATE Inventory SET quantity=?, updated_at=NOW() WHERE id=?', [newQty, reqRow.target_id]);
          await batchesHelper().consumeBatchesFEFO(conn, {
            inventoryId: reqRow.target_id,
            qty: disp,
            batchId: payload.batchId || null,
            fallbackItem: cur[0]
          });
          await recordMovement(conn, {
            itemType: 'ingredient', itemId: reqRow.target_id, itemName: cur[0].name,
            changeQty: -disp, previousQty: prevQty, newQty,
            reason: (payload.reason || 'Expired/Spoiled disposed') + ' (Admin approved)', actor: actorLabel
          });
        } else if (reqRow.action_type === 'archive' || reqRow.action_type === 'restore') {
          await conn.query('UPDATE Inventory SET is_archived=? WHERE id=?', [reqRow.action_type === 'archive' ? 1 : 0, reqRow.target_id]);
        }
      } else if (reqRow.target_type === 'asset') {
        if (reqRow.action_type === 'asset_create') {
          const retailPrice = Math.max(0, Math.round((Number(payload.retail_price ?? payload.retailPrice) || 0) * 100) / 100);
          const costPerUnit = Math.max(0, Math.round((Number(payload.cost_per_unit ?? payload.costPerUnit) || 0) * 100) / 100);
          const [ins] = await conn.query(
            'INSERT INTO CateringAssets (name, quantity, unit, retail_price, cost_per_unit, damaged_qty, damage_notes) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [payload.name, Number(payload.quantity) || 0, payload.unit || 'pcs', retailPrice, costPerUnit, Number(payload.damaged_qty) || 0, payload.damage_notes || null]
          );
          const movId = await recordMovement(conn, {
            itemType: 'asset', itemId: ins.insertId, itemName: payload.name,
            changeQty: Number(payload.quantity) || 0, previousQty: 0, newQty: Number(payload.quantity) || 0,
            reason: payload.recordPurchase ? 'Purchased initial asset stock (Admin approved)' : 'Initial asset stock added (Admin approved)',
            actor: actorLabel
          });
          if (payload.recordPurchase && Number(payload.quantity) > 0) {
            await recordPurchaseExpense(conn, {
              targetType: 'asset',
              sourceType: 'asset_purchase',
              sourceId: movId || reqRow.id,
              referenceKey: payload.referenceKey || `approval:${reqRow.id}`,
              itemId: ins.insertId,
              itemName: payload.name,
              itemCategory: payload.category || '',
              category: payload.expenseCategory,
              quantity: Number(payload.quantity) || 0,
              unitCost: costPerUnit,
              totalCost: payload.purchaseCost,
              unit: payload.unit || 'pcs',
              supplier: payload.supplier || null,
              purchaseDate: payload.purchaseDate,
              notes: payload.notes,
              actor: actorLabel
            });
          }
        } else if (reqRow.action_type === 'asset_purchase') {
          const [cur] = await conn.query('SELECT * FROM CateringAssets WHERE id=? FOR UPDATE', [reqRow.target_id]);
          if (!cur.length) { await conn.rollback(); return res.status(404).json({ error: 'Target asset no longer exists.' }); }
          const prevQty = Math.trunc(Number(cur[0].quantity) || 0);
          const addQty = Math.max(0, Math.trunc(Number(payload.quantity) || 0));
          const newQty = prevQty + addQty;
          const unitCost = Number(payload.unit_cost) > 0 ? Number(payload.unit_cost) : Number(cur[0].cost_per_unit) || 0;
          await conn.query('UPDATE CateringAssets SET quantity=?, cost_per_unit=? WHERE id=?', [newQty, unitCost, cur[0].id]);
          const movId = await recordMovement(conn, {
            itemType: 'asset', itemId: cur[0].id, itemName: cur[0].name,
            changeQty: addQty, previousQty: prevQty, newQty,
            reason: `Purchased (+${addQty} ${cur[0].unit || 'pcs'}) (Admin approved)`,
            actor: actorLabel
          });
          await recordPurchaseExpense(conn, {
            targetType: 'asset',
            sourceType: 'asset_purchase',
            sourceId: movId || reqRow.id,
            referenceKey: payload.referenceKey || `approval:${reqRow.id}`,
            itemId: cur[0].id,
            itemName: cur[0].name,
            category: payload.expenseCategory,
            quantity: addQty,
            unitCost,
            totalCost: payload.purchaseCost,
            unit: cur[0].unit || 'pcs',
            supplier: payload.supplier || null,
            purchaseDate: payload.purchaseDate,
            notes: payload.notes,
            actor: actorLabel
          });
        } else if (reqRow.action_type === 'asset_update') {
          const [cur] = await conn.query('SELECT quantity, COALESCE(retail_price, 0) AS retail_price, COALESCE(cost_per_unit, 0) AS cost_per_unit FROM CateringAssets WHERE id=? LIMIT 1', [reqRow.target_id]);
          if (!cur.length) { await conn.rollback(); return res.status(404).json({ error: 'Target asset no longer exists.' }); }
          const prevQty = Math.trunc(Number(cur[0].quantity) || 0);
          const newQty = Math.trunc(Number(payload.quantity) || 0);
          const retailPrice = payload.retail_price !== undefined || payload.retailPrice !== undefined
            ? Math.max(0, Math.round((Number(payload.retail_price ?? payload.retailPrice) || 0) * 100) / 100)
            : Number(cur[0].retail_price) || 0;
          const costPerUnit = payload.cost_per_unit !== undefined || payload.costPerUnit !== undefined
            ? Math.max(0, Math.round((Number(payload.cost_per_unit ?? payload.costPerUnit) || 0) * 100) / 100)
            : Number(cur[0].cost_per_unit) || 0;
          await conn.query('UPDATE CateringAssets SET name=?, quantity=?, unit=?, retail_price=?, cost_per_unit=? WHERE id=?', [payload.name, newQty, payload.unit || 'pcs', retailPrice, costPerUnit, reqRow.target_id]);
          if (newQty !== prevQty) {
            await recordMovement(conn, {
              itemType: 'asset', itemId: reqRow.target_id, itemName: payload.name,
              changeQty: newQty - prevQty, previousQty: prevQty, newQty,
              reason: (payload.reason || 'Asset updated') + ' (Admin approved)', actor: actorLabel
            });
          }
        } else if (reqRow.action_type === 'asset_damage') {
          const [cur] = await conn.query('SELECT name, quantity, damaged_qty FROM CateringAssets WHERE id=? LIMIT 1', [reqRow.target_id]);
          if (!cur.length) { await conn.rollback(); return res.status(404).json({ error: 'Target asset no longer exists.' }); }
          const prevQty = Math.trunc(Number(cur[0].quantity) || 0);
          const dmgQty = Math.min(prevQty, Math.trunc(Number(payload.qty) || 0));
          const newQty = Math.max(0, prevQty - dmgQty);
          const newDamaged = Math.trunc(Number(cur[0].damaged_qty) || 0) + dmgQty;
          await conn.query('UPDATE CateringAssets SET quantity=?, damaged_qty=?, damage_notes=? WHERE id=?', [newQty, newDamaged, payload.notes || null, reqRow.target_id]);
          await recordMovement(conn, {
            itemType: 'asset', itemId: reqRow.target_id, itemName: cur[0].name,
            changeQty: -dmgQty, previousQty: prevQty, newQty,
            reason: `Marked damaged (-${dmgQty}): ${payload.notes || 'Reported damage'} (Admin approved)`, actor: actorLabel
          });
        } else if (reqRow.action_type === 'asset_damage_resolve') {
          const [cur] = await conn.query('SELECT name, quantity, damaged_qty FROM CateringAssets WHERE id=? LIMIT 1', [reqRow.target_id]);
          if (!cur.length) { await conn.rollback(); return res.status(404).json({ error: 'Target asset no longer exists.' }); }
          const prevUsable = Math.trunc(Number(cur[0].quantity) || 0);
          const prevDamaged = Math.trunc(Number(cur[0].damaged_qty) || 0);
          const resolveQty = Math.min(prevDamaged, Math.trunc(Number(payload.qty) || 0));
          const newDamaged = Math.max(0, prevDamaged - resolveQty);
          const newUsable = payload.action === 'repair' ? prevUsable + resolveQty : prevUsable;
          await conn.query('UPDATE CateringAssets SET quantity=?, damaged_qty=?, damage_notes=CASE WHEN ? = 0 THEN NULL ELSE damage_notes END WHERE id=?', [newUsable, newDamaged, newDamaged, reqRow.target_id]);
          if (payload.action === 'repair' && resolveQty > 0) {
            await recordMovement(conn, {
              itemType: 'asset', itemId: reqRow.target_id, itemName: cur[0].name,
              changeQty: resolveQty, previousQty: prevUsable, newQty: newUsable,
              reason: `Repaired damaged asset (+${resolveQty}) (Admin approved)`, actor: actorLabel
            });
          }
        } else if (reqRow.action_type === 'asset_archive' || reqRow.action_type === 'asset_restore') {
          await conn.query('UPDATE CateringAssets SET is_archived=? WHERE id=?', [reqRow.action_type === 'asset_archive' ? 1 : 0, reqRow.target_id]);
        }
      } else if (reqRow.target_type === 'package') {
        if (reqRow.action_type === 'package_create') {
          const [dupe] = await conn.query('SELECT id FROM Packages WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) LIMIT 1', [payload.name]);
          if (dupe.length) { await conn.rollback(); return res.status(409).json({ error: 'A package with this name already exists.' }); }
          const [ins] = await conn.query(
            'INSERT INTO Packages (name, price, min_guests, max_guests, main_course_limit, dessert_limit) VALUES (?, ?, ?, ?, ?, ?)',
            [payload.name, payload.price, payload.min_guests || 0, payload.max_guests || 0, Math.max(0, Math.trunc(Number(payload.main_course_limit) || 0)), Math.max(0, Math.trunc(Number(payload.dessert_limit) || 0))]
          );
          const pkgId = ins.insertId;
          for (const a of payload.assets || []) {
            await conn.query('INSERT INTO PackageAssets (package_id, asset_id, qty_required) VALUES (?, ?, ?)', [pkgId, a.asset_id, a.qty_required || 1]);
          }
          for (const d of payload.dishes || []) {
            await conn.query('INSERT INTO PackageDishes (package_id, dish_id) VALUES (?, ?)', [pkgId, d.dish_id]);
          }
          for (const f of payload.freebies || []) {
            await conn.query('INSERT INTO PackageFreebies (package_id, name) VALUES (?, ?)', [pkgId, f.name]);
          }
        } else if (reqRow.action_type === 'package_update') {
          const [cur] = await conn.query('SELECT id FROM Packages WHERE id=? LIMIT 1', [reqRow.target_id]);
          if (!cur.length) { await conn.rollback(); return res.status(404).json({ error: 'Target package no longer exists.' }); }
          await conn.query('UPDATE Packages SET name=?, price=?, min_guests=?, max_guests=?, main_course_limit=?, dessert_limit=? WHERE id=?', [payload.name, payload.price, payload.min_guests || 0, payload.max_guests || 0, Math.max(0, Math.trunc(Number(payload.main_course_limit) || 0)), Math.max(0, Math.trunc(Number(payload.dessert_limit) || 0)), reqRow.target_id]);
          await conn.query('DELETE FROM PackageAssets WHERE package_id=?', [reqRow.target_id]);
          for (const a of payload.assets || []) {
            await conn.query('INSERT INTO PackageAssets (package_id, asset_id, qty_required) VALUES (?, ?, ?)', [reqRow.target_id, a.asset_id, a.qty_required || 1]);
          }
          await conn.query('DELETE FROM PackageDishes WHERE package_id=?', [reqRow.target_id]);
          for (const d of payload.dishes || []) {
            await conn.query('INSERT INTO PackageDishes (package_id, dish_id) VALUES (?, ?)', [reqRow.target_id, d.dish_id]);
          }
          await conn.query('DELETE FROM PackageFreebies WHERE package_id=?', [reqRow.target_id]);
          for (const f of payload.freebies || []) {
            await conn.query('INSERT INTO PackageFreebies (package_id, name) VALUES (?, ?)', [reqRow.target_id, f.name]);
          }
        } else if (reqRow.action_type === 'package_archive' || reqRow.action_type === 'package_restore') {
          await conn.query('UPDATE Packages SET is_archived=? WHERE id=?', [reqRow.action_type === 'package_archive' ? 1 : 0, reqRow.target_id]);
        } else if (reqRow.action_type === 'package_popular') {
          if (payload.popular) await conn.query('UPDATE Packages SET is_popular=0 WHERE is_popular=1');
          await conn.query('UPDATE Packages SET is_popular=? WHERE id=?', [payload.popular ? 1 : 0, reqRow.target_id]);
        }
      } else if (reqRow.target_type === 'dish') {
        if (reqRow.action_type === 'dish_create') {
          const [dupe] = await conn.query('SELECT id FROM Dishes WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) LIMIT 1', [payload.name]);
          if (dupe.length) { await conn.rollback(); return res.status(409).json({ error: 'A dish with this name already exists.' }); }
          await conn.query('INSERT INTO Dishes (name, category, price) VALUES (?, ?, ?)', [payload.name, payload.category || 'Main Course', Number(payload.price) >= 0 ? Number(payload.price) : 2000]);
        } else if (reqRow.action_type === 'dish_update') {
          await conn.query('UPDATE Dishes SET name=?, category=?, price=? WHERE id=?', [payload.name, payload.category || 'Main Course', Number(payload.price) >= 0 ? Number(payload.price) : 2000, reqRow.target_id]);
        } else if (reqRow.action_type === 'dish_archive' || reqRow.action_type === 'dish_restore') {
          await conn.query('UPDATE Dishes SET is_archived=? WHERE id=?', [reqRow.action_type === 'dish_archive' ? 1 : 0, reqRow.target_id]);
        } else if (reqRow.action_type === 'dish_ingredients') {
          await conn.query('DELETE FROM DishIngredients WHERE dish_id=?', [reqRow.target_id]);
          for (const item of payload.ingredients || []) {
            await conn.query('INSERT INTO DishIngredients (dish_id, inventory_id, qty_required) VALUES (?, ?, ?)', [reqRow.target_id, item.inventory_id, item.qty_required]);
          }
        }
      }
    }

    await conn.query(
      'UPDATE inventory_approval_requests SET status=?, reviewed_by=?, review_notes=?, reviewed_at=NOW() WHERE id=?',
      [decision, req.user.username, reviewNotes || null, req.params.id]
    );
    await conn.commit();
    await writeAudit(req.user, `Inventory request ${decision}`, 'inventory', req.params.id, reqRow.summary);
    const notifView = reqRow.target_type === 'asset' ? 'assets' : reqRow.target_type === 'package' ? 'menu' : reqRow.target_type === 'dish' ? 'dishes' : 'inventory';
    await notify('approval', `Request ${decision}`, `Administrator ${req.user.username} ${decision}: ${reqRow.summary}`, ['manager'], notifView);
    res.json({ message: `Request ${decision}.` });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};
