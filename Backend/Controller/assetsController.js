const pool = require('../Model/db');
const { notify } = require('../Model/notifications');
const { recordMovement, createApprovalRequest } = require('../Model/stockMovements');
let purchaseExpensesMod = null;
try {
  purchaseExpensesMod = require('../Model/purchaseExpenses');
} catch (e) {
  purchaseExpensesMod = {
    roundMoney: (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0; },
    normalizeIsoDate: (raw) => (/^\d{4}-\d{2}-\d{2}/.test(String(raw || '').trim()) ? String(raw).trim().slice(0, 10) : new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' })),
    resolveActualPurchaseAmount: ({ quantity = 0, unitCost = 0, totalCost = null } = {}) => {
      const t = Number(totalCost) || 0;
      return t > 0 ? Math.round(t * 100) / 100 : Math.max(0, Math.round((Number(quantity) || 0) * (Number(unitCost) || 0) * 100) / 100);
    },
    recordPurchaseExpense: async () => null
  };
}
const {
  roundMoney,
  normalizeIsoDate,
  resolveActualPurchaseAmount,
  recordPurchaseExpense
} = purchaseExpensesMod;

function parseBoolFlag(v) {
  return v === true || v === 1 || String(v || '').toLowerCase() === 'true' || String(v || '') === '1';
}

exports.getAllAssets = async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM CateringAssets ORDER BY name ASC');
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.createAsset = async (req, res) => {
  try {
    const { name, quantity, unit } = req.body;
    if (!name) return res.status(400).json({ error: 'Name is required' });
    const [existing] = await pool.query(
      'SELECT id FROM CateringAssets WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) LIMIT 1',
      [name]
    );
    if (existing.length) return res.status(409).json({ error: 'An asset with this name already exists' });
    const qty = Math.max(0, Math.trunc(Number(quantity) || 0));
    const cleanUnit = unit || 'pcs';
    const retailPrice = Math.max(0, Math.round((Number(req.body?.retail_price ?? req.body?.retailPrice) || 0) * 100) / 100);
    const costPerUnit = roundMoney(req.body?.cost_per_unit ?? req.body?.costPerUnit ?? req.body?.unitCost);
    const recordPurchase = parseBoolFlag(req.body?.recordPurchase ?? req.body?.record_purchase ?? req.body?.isPurchase);
    const purchaseDate = normalizeIsoDate(req.body?.purchaseDate ?? req.body?.purchase_date ?? req.body?.expenseDate);
    const expenseCategory = String(req.body?.expenseCategory ?? req.body?.expense_category ?? '').trim().slice(0, 60);
    const supplier = req.body?.supplier ? String(req.body.supplier).trim().slice(0, 120) : null;
    const notes = String(req.body?.notes ?? '').trim().slice(0, 120);
    const referenceKey = req.body?.purchaseRef ? String(req.body.purchaseRef).trim().slice(0, 100) : '';
    const actualTotal = recordPurchase
      ? resolveActualPurchaseAmount({
          quantity: qty,
          unitCost: costPerUnit,
          totalCost: req.body?.purchaseCost ?? req.body?.purchase_cost ?? req.body?.totalCost
        })
      : 0;
    if (recordPurchase && qty > 0 && actualTotal <= 0) {
      return res.status(400).json({ error: 'Enter the actual purchase unit cost or total cost greater than 0 (do not use retail replacement price).' });
    }
    const effectiveUnitCost = costPerUnit > 0 ? costPerUnit : (qty > 0 && actualTotal > 0 ? roundMoney(actualTotal / qty) : 0);

    if (req.user?.role === 'manager') {
      const requestId = await createApprovalRequest({
        actionType: 'asset_create',
        targetType: 'asset',
        itemName: name,
        payload: {
          name, quantity: qty, unit: cleanUnit, retail_price: retailPrice, cost_per_unit: effectiveUnitCost,
          recordPurchase, purchaseCost: actualTotal, purchaseDate, expenseCategory, supplier, notes, referenceKey
        },
        summary: `Add catering asset "${name}" (${qty} ${cleanUnit}, ₱${retailPrice.toLocaleString('en-PH')} retail${recordPurchase && actualTotal > 0 ? ', Purchase ₱' + actualTotal.toLocaleString('en-PH') : ''})`,
        user: req.user
      });
      await notify('approval', 'Asset Approval Required', `${req.user.username} requested to add asset "${name}".`, ['admin'], 'assets');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Asset addition submitted for Administrator approval.' });
    }

    const [result] = await pool.query(
      'INSERT INTO CateringAssets (name, quantity, unit, retail_price, cost_per_unit) VALUES (?, ?, ?, ?, ?)',
      [name, qty, cleanUnit, retailPrice, effectiveUnitCost]
    );
    const movId = await recordMovement(pool, {
      itemType: 'asset',
      itemId: result.insertId,
      itemName: name,
      changeQty: qty,
      previousQty: 0,
      newQty: qty,
      reason: recordPurchase && actualTotal > 0 ? 'Purchased initial asset stock' : 'Initial asset stock added',
      actor: req.user?.username || 'system'
    });
    let expenseId = null;
    if (recordPurchase && qty > 0 && actualTotal > 0) {
      expenseId = await recordPurchaseExpense(pool, {
        targetType: 'asset',
        sourceType: 'asset_purchase',
        sourceId: movId || result.insertId,
        referenceKey: referenceKey || (movId ? `inv_mov:${movId}` : `ast_init:${result.insertId}`),
        itemId: result.insertId,
        itemName: name,
        category: expenseCategory,
        quantity: qty,
        unitCost: effectiveUnitCost,
        totalCost: actualTotal,
        unit: cleanUnit,
        supplier,
        purchaseDate,
        notes,
        actor: req.user?.username || 'Admin'
      });
    }
    res.status(201).json({ message: 'Asset created', assetId: result.insertId, expenseId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.purchaseAsset = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const qty = Math.trunc(Number(req.body?.quantity ?? 0));
    if (!Number.isInteger(qty) || qty <= 0) {
      return res.status(400).json({ error: 'Purchase quantity must be a whole number greater than 0.' });
    }
    const [curRows] = await pool.query('SELECT * FROM CateringAssets WHERE id=? LIMIT 1', [req.params.id]);
    if (!curRows.length) return res.status(404).json({ error: 'Asset not found' });
    const asset = curRows[0];

    const rawUnitCost = req.body?.unitCost ?? req.body?.unit_cost ?? req.body?.cost_per_unit ?? req.body?.costPerUnit;
    const unitCost = rawUnitCost !== undefined && rawUnitCost !== null && String(rawUnitCost).trim() !== ''
      ? roundMoney(rawUnitCost)
      : roundMoney(asset.cost_per_unit);
    const actualTotal = resolveActualPurchaseAmount({
      quantity: qty,
      unitCost,
      totalCost: req.body?.purchaseCost ?? req.body?.purchase_cost ?? req.body?.totalCost ?? req.body?.amount
    });
    if (actualTotal <= 0) {
      return res.status(400).json({ error: 'Enter the actual purchase unit cost or total purchase cost greater than 0.' });
    }
    const effectiveUnitCost = unitCost > 0 ? unitCost : roundMoney(actualTotal / qty);
    const purchaseDate = normalizeIsoDate(req.body?.purchaseDate ?? req.body?.purchase_date ?? req.body?.expenseDate);
    const expenseCategory = String(req.body?.expenseCategory ?? req.body?.expense_category ?? '').trim().slice(0, 60);
    const supplier = req.body?.supplier ? String(req.body.supplier).trim().slice(0, 120) : null;
    const notes = String(req.body?.notes ?? '').trim().slice(0, 120);
    const referenceKey = req.body?.purchaseRef ? String(req.body.purchaseRef).trim().slice(0, 100) : '';

    if (req.user?.role === 'manager') {
      const requestId = await createApprovalRequest({
        actionType: 'asset_purchase',
        targetType: 'asset',
        targetId: asset.id,
        itemName: asset.name,
        payload: {
          quantity: qty,
          unit_cost: effectiveUnitCost,
          purchaseCost: actualTotal,
          purchaseDate,
          expenseCategory,
          supplier,
          notes,
          referenceKey,
          recordPurchase: true
        },
        summary: `Purchase +${qty} ${asset.unit || 'pcs'} of "${asset.name}" (₱${actualTotal.toLocaleString('en-PH')})`,
        user: req.user
      });
      await notify('approval', 'Asset Purchase Approval Required', `${req.user.username} requested purchase of ${qty} ${asset.unit || 'pcs'} "${asset.name}" (₱${actualTotal.toLocaleString('en-PH')}).`, ['admin'], 'assets');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Asset purchase submitted for Administrator approval.' });
    }

    await conn.beginTransaction();
    const [locked] = await conn.query('SELECT * FROM CateringAssets WHERE id=? FOR UPDATE', [req.params.id]);
    if (!locked.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'Asset not found' });
    }
    const prevQty = Math.trunc(Number(locked[0].quantity) || 0);
    const newQty = prevQty + qty;
    await conn.query(
      'UPDATE CateringAssets SET quantity=?, cost_per_unit=? WHERE id=?',
      [newQty, effectiveUnitCost > 0 ? effectiveUnitCost : locked[0].cost_per_unit, asset.id]
    );
    const movId = await recordMovement(conn, {
      itemType: 'asset',
      itemId: asset.id,
      itemName: locked[0].name,
      changeQty: qty,
      previousQty: prevQty,
      newQty,
      reason: `Purchased (+${qty} ${locked[0].unit || 'pcs'} @ ₱${effectiveUnitCost.toLocaleString('en-PH')})${notes ? ' · ' + notes : ''}`,
      actor: req.user?.username || 'system'
    });
    const expenseId = await recordPurchaseExpense(conn, {
      targetType: 'asset',
      sourceType: 'asset_purchase',
      sourceId: movId || asset.id,
      referenceKey: referenceKey || (movId ? `inv_mov:${movId}` : `ast_purch:${asset.id}:${Date.now()}`),
      itemId: asset.id,
      itemName: locked[0].name,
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
      assetId: asset.id,
      newQuantity: newQty,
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

exports.updateAsset = async (req, res) => {
  try {
    const { name, quantity, unit } = req.body;
    if (!name) return res.status(400).json({ error: 'Name is required' });
    const [existing] = await pool.query(
      'SELECT id FROM CateringAssets WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) AND id<>? LIMIT 1',
      [name, req.params.id]
    );
    if (existing.length) return res.status(409).json({ error: 'An asset with this name already exists' });
    const [prevRows] = await pool.query('SELECT quantity, COALESCE(cost_per_unit, 0) AS cost_per_unit FROM CateringAssets WHERE id=? LIMIT 1', [req.params.id]);
    if (!prevRows.length) return res.status(404).json({ error: 'Asset not found' });
    const prevQty = Math.trunc(Number(prevRows[0].quantity) || 0);
    const newQty = Math.max(0, Math.trunc(Number(quantity) || 0));
    const cleanUnit = unit || 'pcs';
    const retailPrice = Math.max(0, Math.round((Number(req.body?.retail_price ?? req.body?.retailPrice) || 0) * 100) / 100);
    const hasCost = req.body?.cost_per_unit !== undefined || req.body?.costPerUnit !== undefined;
    const costPerUnit = hasCost
      ? roundMoney(req.body?.cost_per_unit ?? req.body?.costPerUnit)
      : Number(prevRows[0].cost_per_unit) || 0;

    if (req.user?.role === 'manager') {
      const requestId = await createApprovalRequest({
        actionType: 'asset_update',
        targetType: 'asset',
        targetId: Number(req.params.id),
        itemName: name,
        payload: { name, quantity: newQty, unit: cleanUnit, retail_price: retailPrice, cost_per_unit: costPerUnit, reason: req.body.reason || '' },
        summary: `Update asset "${name}" (${prevQty} -> ${newQty} ${cleanUnit}, ₱${retailPrice.toLocaleString('en-PH')} retail)`,
        user: req.user
      });
      await notify('approval', 'Asset Approval Required', `${req.user.username} requested to update asset "${name}".`, ['admin'], 'assets');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Asset update submitted for Administrator approval.' });
    }

    const [result] = await pool.query(
      'UPDATE CateringAssets SET name=?, quantity=?, unit=?, retail_price=?, cost_per_unit=? WHERE id=?',
      [name, newQty, cleanUnit, retailPrice, costPerUnit, req.params.id]
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Asset not found' });
    if (newQty !== prevQty) {
      const diff = newQty - prevQty;
      await recordMovement(pool, {
        itemType: 'asset',
        itemId: req.params.id,
        itemName: name,
        changeQty: diff,
        previousQty: prevQty,
        newQty,
        reason: req.body.reason || (diff > 0 ? `Manual asset adjustment (+${diff})` : `Asset adjustment (${diff})`),
        actor: req.user?.username || 'system'
      });
    }
    res.json({ message: 'Asset updated' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.reportDamage = async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM CateringAssets WHERE id=? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Asset not found' });
    const asset = rows[0];
    const usable = Math.trunc(Number(asset.quantity) || 0);
    const qty = Math.trunc(Number(req.body?.qty ?? 0));
    if (!Number.isInteger(qty) || qty < 1 || qty > usable) {
      return res.status(400).json({ error: `Enter a damaged quantity between 1 and ${usable}.` });
    }
    const notes = String(req.body?.notes || 'Reported damaged during event/inspection').trim().slice(0, 300);

    if (req.user?.role === 'manager') {
      const requestId = await createApprovalRequest({
        actionType: 'asset_damage',
        targetType: 'asset',
        targetId: asset.id,
        itemName: asset.name,
        payload: { qty, notes },
        summary: `Report ${qty} ${asset.unit || 'pcs'} damaged for "${asset.name}" (${notes})`,
        user: req.user
      });
      await notify('approval', 'Asset Damage Approval Required', `${req.user.username} reported damaged "${asset.name}".`, ['admin'], 'assets');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Damage report submitted for Administrator approval.' });
    }

    const newUsable = Math.max(0, usable - qty);
    const newDamaged = Math.trunc(Number(asset.damaged_qty) || 0) + qty;
    await pool.query(
      'UPDATE CateringAssets SET quantity=?, damaged_qty=?, damage_notes=? WHERE id=?',
      [newUsable, newDamaged, notes, asset.id]
    );
    await recordMovement(pool, {
      itemType: 'asset',
      itemId: asset.id,
      itemName: asset.name,
      changeQty: -qty,
      previousQty: usable,
      newQty: newUsable,
      reason: `Marked damaged (-${qty}): ${notes}`,
      actor: req.user?.username || 'system'
    });
    res.json({ message: `Recorded ${qty} damaged ${asset.unit || ''} for ${asset.name}.` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.resolveDamage = async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM CateringAssets WHERE id=? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Asset not found' });
    const asset = rows[0];
    const damaged = Math.trunc(Number(asset.damaged_qty) || 0);
    const usable = Math.trunc(Number(asset.quantity) || 0);
    const action = String(req.body?.action || 'repair');
    if (!['repair', 'writeoff'].includes(action)) return res.status(400).json({ error: 'Choose repair or writeoff.' });
    const qty = Math.trunc(Number(req.body?.qty ?? damaged));
    if (!Number.isInteger(qty) || qty < 1 || qty > damaged) {
      return res.status(400).json({ error: `Enter a quantity between 1 and ${damaged}.` });
    }

    if (req.user?.role === 'manager') {
      const requestId = await createApprovalRequest({
        actionType: 'asset_damage_resolve',
        targetType: 'asset',
        targetId: asset.id,
        itemName: asset.name,
        payload: { action, qty },
        summary: `${action === 'repair' ? 'Repair & restore' : 'Write off'} ${qty} damaged "${asset.name}"`,
        user: req.user
      });
      await notify('approval', 'Asset Approval Required', `${req.user.username} requested to ${action} damaged "${asset.name}".`, ['admin'], 'assets');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Submitted for Administrator approval.' });
    }

    const newDamaged = Math.max(0, damaged - qty);
    const newUsable = action === 'repair' ? usable + qty : usable;
    await pool.query(
      'UPDATE CateringAssets SET quantity=?, damaged_qty=?, damage_notes=CASE WHEN ? = 0 THEN NULL ELSE damage_notes END WHERE id=?',
      [newUsable, newDamaged, newDamaged, asset.id]
    );
    if (action === 'repair') {
      await recordMovement(pool, {
        itemType: 'asset',
        itemId: asset.id,
        itemName: asset.name,
        changeQty: qty,
        previousQty: usable,
        newQty: newUsable,
        reason: `Repaired damaged asset (+${qty})`,
        actor: req.user?.username || 'system'
      });
    }
    res.json({ message: action === 'repair' ? `Restored ${qty} repaired ${asset.name}.` : `Wrote off ${qty} damaged ${asset.name}.` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.deleteAsset = async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT id, name FROM CateringAssets WHERE id=? AND is_archived=0 LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Asset not found' });
    if (req.user?.role === 'manager') {
      const requestId = await createApprovalRequest({
        actionType: 'asset_archive',
        targetType: 'asset',
        targetId: rows[0].id,
        itemName: rows[0].name,
        payload: { archived: true },
        summary: `Archive asset "${rows[0].name}"`,
        user: req.user
      });
      await notify('approval', 'Asset Approval Required', `${req.user.username} requested to archive asset "${rows[0].name}".`, ['admin'], 'assets');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Archive request submitted for Administrator approval.' });
    }
    const [result] = await pool.query('UPDATE CateringAssets SET is_archived=1 WHERE id=? AND is_archived=0', [req.params.id]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Asset not found' });
    res.json({ message: 'Asset archived' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.archiveAsset = async (req, res) => {
  try {
    const archived = req.body?.archived === true;
    const [current] = await pool.query('SELECT id, name FROM CateringAssets WHERE id=?', [req.params.id]);
    if (!current.length) return res.status(404).json({ error: 'Asset not found' });
    if (!archived) {
      const [existing] = await pool.query(
        'SELECT id FROM CateringAssets WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) AND id<>? LIMIT 1',
        [current[0].name, req.params.id]
      );
      if (existing.length) return res.status(409).json({ error: 'Another asset with this name already exists' });
    }
    if (req.user?.role === 'manager') {
      const requestId = await createApprovalRequest({
        actionType: archived ? 'asset_archive' : 'asset_restore',
        targetType: 'asset',
        targetId: current[0].id,
        itemName: current[0].name,
        payload: { archived },
        summary: `${archived ? 'Archive' : 'Restore'} asset "${current[0].name}"`,
        user: req.user
      });
      await notify('approval', 'Asset Approval Required', `${req.user.username} requested to ${archived ? 'archive' : 'restore'} "${current[0].name}".`, ['admin'], 'assets');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Submitted for Administrator approval.' });
    }
    const [result] = await pool.query(
      'UPDATE CateringAssets SET is_archived=? WHERE id=?',
      [archived ? 1 : 0, req.params.id]
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Asset not found' });
    res.json({ message: archived ? 'Asset archived' : 'Asset restored' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
