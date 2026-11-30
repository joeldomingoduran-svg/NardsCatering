function toIsoDate(val) {
  if (!val) return null;
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return `${val.getUTCFullYear()}-${String(val.getUTCMonth() + 1).padStart(2, '0')}-${String(val.getUTCDate()).padStart(2, '0')}`;
  }
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  return null;
}

function makeBatchCode(inventoryId, expiryDate) {
  const tag = expiryDate ? String(expiryDate).replace(/-/g, '').slice(2) : new Date().toISOString().slice(2, 10).replace(/-/g, '');
  const rnd = Math.random().toString(36).slice(2, 5).toUpperCase();
  return `LOT-${inventoryId}-${tag}-${rnd}`;
}

async function syncEarliestExpiryDate(db, inventoryId) {
  try {
    const [rows] = await db.query(
      `SELECT MIN(expiry_date) AS next_expiry
       FROM inventory_batches
       WHERE inventory_id = ? AND qty_remaining > 0 AND expiry_date IS NOT NULL`,
      [inventoryId]
    );
    const nextExp = toIsoDate(rows && rows[0] ? rows[0].next_expiry : null);
    if (nextExp) {
      await db.query('UPDATE Inventory SET expiry_date = ? WHERE id = ?', [nextExp, inventoryId]);
    }
    return nextExp;
  } catch (err) {
    return null;
  }
}

async function ensureInitialBatchIfEmpty(db, itemRow) {
  if (!itemRow || !itemRow.id) return;
  const qty = Math.max(0, Number(itemRow.quantity) || 0);
  if (qty <= 0) return;
  try {
    const [existing] = await db.query(
      'SELECT COUNT(*) AS cnt FROM inventory_batches WHERE inventory_id = ? AND qty_remaining > 0',
      [itemRow.id]
    );
    if (Number(existing && existing[0] ? existing[0].cnt : 0) > 0) return;
    const exp = toIsoDate(itemRow.expiry_date);
    await db.query(
      `INSERT INTO inventory_batches (inventory_id, batch_code, qty_initial, qty_remaining, unit_cost, expiry_date, supplier, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        itemRow.id,
        `LOT-${itemRow.id}-INIT`,
        qty,
        qty,
        Math.max(0, Number(itemRow.cost_per_unit) || 0),
        exp,
        itemRow.supplier || null,
        'Existing stock lot'
      ]
    );
  } catch (err) {
    // Allow minimal unit-test mocks without inventory_batches.
  }
}

async function addBatchLot(db, opts = {}) {
  const inventoryId = Number(opts.inventoryId);
  const qty = Math.max(0, Math.round((Number(opts.qty) || 0) * 1000) / 1000);
  if (!inventoryId || qty <= 0) return null;
  const exp = toIsoDate(opts.expiryDate);
  try {
    const [res] = await db.query(
      `INSERT INTO inventory_batches (inventory_id, batch_code, qty_initial, qty_remaining, unit_cost, expiry_date, supplier, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        inventoryId,
        opts.batchCode ? String(opts.batchCode).slice(0, 60) : makeBatchCode(inventoryId, exp),
        qty,
        qty,
        Math.max(0, Math.round((Number(opts.unitCost) || 0) * 100) / 100),
        exp,
        opts.supplier ? String(opts.supplier).trim().slice(0, 120) : null,
        opts.notes ? String(opts.notes).trim().slice(0, 255) : null
      ]
    );
    await syncEarliestExpiryDate(db, inventoryId);
    return res && res.insertId ? res.insertId : null;
  } catch (err) {
    return null;
  }
}

async function consumeBatchesFEFO(db, opts = {}) {
  const inventoryId = Number(opts.inventoryId);
  const targetQty = Math.max(0, Math.round((Number(opts.qty) || 0) * 1000) / 1000);
  if (!inventoryId || targetQty <= 0) return [];
  try {
    if (opts.fallbackItem) {
      await ensureInitialBatchIfEmpty(db, opts.fallbackItem);
    }
    if (opts.batchId) {
      const [specRows] = await db.query(
        'SELECT * FROM inventory_batches WHERE id = ? AND inventory_id = ? AND qty_remaining > 0 LIMIT 1',
        [opts.batchId, inventoryId]
      );
      if (specRows.length) {
        const b = specRows[0];
        const rem = Math.max(0, Number(b.qty_remaining) || 0);
        const take = Math.min(rem, targetQty);
        const nextRem = Math.round((rem - take) * 1000) / 1000;
        await db.query('UPDATE inventory_batches SET qty_remaining = ? WHERE id = ?', [nextRem, b.id]);
        await syncEarliestExpiryDate(db, inventoryId);
        return [{ batchId: b.id, batchCode: b.batch_code, expiryDate: toIsoDate(b.expiry_date), qtyTaken: take }];
      }
    }
    const [batches] = await db.query(
      `SELECT id, batch_code, qty_remaining, expiry_date
       FROM inventory_batches
       WHERE inventory_id = ? AND qty_remaining > 0
       ORDER BY (expiry_date IS NULL) ASC, expiry_date ASC, received_at ASC, id ASC`,
      [inventoryId]
    );
    let left = targetQty;
    const consumed = [];
    for (const b of batches || []) {
      if (left <= 0) break;
      const rem = Math.max(0, Number(b.qty_remaining) || 0);
      if (rem <= 0) continue;
      const take = Math.min(rem, left);
      const nextRem = Math.max(0, Math.round((rem - take) * 1000) / 1000);
      await db.query('UPDATE inventory_batches SET qty_remaining = ? WHERE id = ?', [nextRem, b.id]);
      consumed.push({
        batchId: b.id,
        batchCode: b.batch_code,
        expiryDate: toIsoDate(b.expiry_date),
        qtyTaken: take
      });
      left = Math.round((left - take) * 1000) / 1000;
    }
    await syncEarliestExpiryDate(db, inventoryId);
    return consumed;
  } catch (err) {
    return [];
  }
}

async function restoreToBatches(db, opts = {}) {
  const inventoryId = Number(opts.inventoryId);
  const qty = Math.max(0, Math.round((Number(opts.qty) || 0) * 1000) / 1000);
  if (!inventoryId || qty <= 0) return;
  try {
    const [batches] = await db.query(
      `SELECT id, qty_remaining
       FROM inventory_batches
       WHERE inventory_id = ?
       ORDER BY (expiry_date IS NULL) ASC, expiry_date DESC, id DESC
       LIMIT 1`,
      [inventoryId]
    );
    if (batches.length) {
      const nextRem = Math.round(((Number(batches[0].qty_remaining) || 0) + qty) * 1000) / 1000;
      await db.query('UPDATE inventory_batches SET qty_remaining = ? WHERE id = ?', [nextRem, batches[0].id]);
      await syncEarliestExpiryDate(db, inventoryId);
    } else {
      await addBatchLot(db, {
        inventoryId,
        qty,
        expiryDate: opts.expiryDate || null,
        notes: opts.notes || 'Restored from cancelled booking'
      });
    }
  } catch (err) {}
}

async function getBatchesMap(db) {
  const map = new Map();
  try {
    const [rows] = await db.query(
      `SELECT * FROM inventory_batches
       WHERE qty_remaining > 0
       ORDER BY (expiry_date IS NULL) ASC, expiry_date ASC, received_at ASC, id ASC`
    );
    for (const r of rows || []) {
      const key = Number(r.inventory_id);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push({
        id: r.id,
        inventory_id: key,
        batch_code: r.batch_code,
        qty_initial: Number(r.qty_initial) || 0,
        qty_remaining: Number(r.qty_remaining) || 0,
        unit_cost: Number(r.unit_cost) || 0,
        expiry_date: toIsoDate(r.expiry_date),
        supplier: r.supplier || null,
        received_at: r.received_at,
        notes: r.notes || null
      });
    }
  } catch (err) {}
  return map;
}

module.exports = {
  toIsoDate,
  syncEarliestExpiryDate,
  ensureInitialBatchIfEmpty,
  addBatchLot,
  consumeBatchesFEFO,
  restoreToBatches,
  getBatchesMap
};
