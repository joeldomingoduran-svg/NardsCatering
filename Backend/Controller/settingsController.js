const pool = require('../Model/db');

const DEFAULT_ADVISORY = {
  active: false,
  title: 'Online Reservation Notice — Temporarily Unavailable Due to Inventory Replenishment',
  message: 'Dear Valued Guests,\n\nPlease be advised that online booking submissions are temporarily unavailable at this time as our culinary and operations teams replenish essential inventory stocks to guarantee the quality and completeness of every event.\n\nFor urgent event inquiries, advance consultations, or schedule checks, please contact our coordination desk directly via phone (+63 9477604320) or email (nardscatering@gmail.com).\n\nThank you for your continued understanding and trust in Nard’s Catering & Setup.'
};

exports.DEFAULT_ADVISORY = DEFAULT_ADVISORY;

exports.evaluateInventoryAvailability = async () => {
  try {
    const [invRows] = await pool.query(
      'SELECT id, name, quantity, threshold FROM Inventory WHERE COALESCE(is_archived, 0) = 0'
    );
    if (!Array.isArray(invRows) || invRows.length === 0) {
      return { insufficient: true, reason: 'empty', shortages: ['No available items in inventory'] };
    }
    if (invRows.every((r) => Number(r.quantity) <= 0)) {
      return { insufficient: true, reason: 'empty', shortages: ['All inventory stocks are currently depleted'] };
    }

    let pkgs = [];
    try {
      const [pkgRows] = await pool.query('SELECT id, name, COALESCE(main_course_limit, 0) AS main_course_limit, COALESCE(dessert_limit, 0) AS dessert_limit FROM Packages WHERE COALESCE(is_archived, 0) = 0');
      pkgs = Array.isArray(pkgRows) ? pkgRows : [];
    } catch (e) {
      pkgs = [];
    }

    if (pkgs.length > 0) {
      const allShortages = [];
      let availableCount = 0;
      let availMainCount = 0;
      let availDessertCount = 0;
      let totalMainDishes = 0;
      let totalDessertDishes = 0;
      try {
        const [activeDishes] = await pool.query('SELECT id, category FROM Dishes WHERE COALESCE(is_archived, 0) = 0');
        const [ingRows] = await pool.query(
          `SELECT di.dish_id, di.qty_required, i.quantity AS current_stock, COALESCE(i.is_archived, 0) AS is_archived
           FROM DishIngredients di
           JOIN Inventory i ON i.id = di.inventory_id`
        );
        const badDishes = new Set();
        for (const r of ingRows || []) {
          const avail = Number(r.current_stock) || 0;
          const reqQty = Number(r.qty_required) || 0;
          if (Number(r.is_archived) === 1 || avail <= 0 || avail < reqQty) {
            badDishes.add(Number(r.dish_id));
          }
        }
        for (const d of activeDishes || []) {
          const isDes = String(d.category || '').toLowerCase() === 'dessert';
          if (isDes) totalDessertDishes += 1;
          else totalMainDishes += 1;
          if (!badDishes.has(Number(d.id))) {
            if (isDes) availDessertCount += 1;
            else availMainCount += 1;
          }
        }
      } catch (e) {}

      for (const pkg of pkgs) {
        let pkgOk = true;
        const mainLimit = Math.max(0, Number(pkg.main_course_limit) || 0);
        const dessertLimit = Math.max(0, Number(pkg.dessert_limit) || 0);
        if (mainLimit > 0 && totalMainDishes > 0 && availMainCount < Math.min(mainLimit, totalMainDishes)) {
          pkgOk = false;
          allShortages.push(`${pkg.name}: only ${availMainCount} main courses available (needs ${mainLimit})`);
        }
        if (dessertLimit > 0 && totalDessertDishes > 0 && availDessertCount < Math.min(dessertLimit, totalDessertDishes)) {
          pkgOk = false;
          allShortages.push(`${pkg.name}: only ${availDessertCount} desserts available (needs ${dessertLimit})`);
        }

        try {
          const [assetRows] = await pool.query(
            `SELECT ca.name, ca.quantity AS current_stock, COALESCE(ca.is_archived, 0) AS is_archived, pa.qty_required
             FROM PackageAssets pa
             JOIN CateringAssets ca ON ca.id = pa.asset_id
             WHERE pa.package_id = ?`,
            [pkg.id]
          );
          for (const a of assetRows || []) {
            const avail = Number(a.current_stock) || 0;
            const reqQty = Number(a.qty_required) || 0;
            if (Number(a.is_archived) === 1 || avail <= 0 || avail < reqQty) {
              pkgOk = false;
              allShortages.push(`${pkg.name}: ${a.name} (available ${avail}, needs ${reqQty})`);
            }
          }
        } catch (e) {}

        if (pkgOk) availableCount += 1;
      }

      if (availableCount > 0) {
        return { insufficient: false, reason: 'ok', shortages: [] };
      }
      return { insufficient: true, reason: 'insufficient', shortages: [...new Set(allShortages)] };
    }

    const lowOrZero = invRows
      .filter((r) => Number(r.quantity) <= 0 || Number(r.quantity) < Number(r.threshold || 0))
      .map((r) => `${r.name} (available: ${r.quantity}, min: ${r.threshold || 0})`);
    if (lowOrZero.length > 0) {
      return { insufficient: true, reason: 'insufficient', shortages: lowOrZero };
    }
    return { insufficient: false, reason: 'ok', shortages: [] };
  } catch (err) {
    return { insufficient: false, reason: 'unknown', shortages: [] };
  }
};

exports.readBookingAdvisory = async () => {
  const availability = await exports.evaluateInventoryAvailability();
  let custom = {};
  try {
    const [rows] = await pool.query("SELECT settingValue FROM Settings WHERE settingKey = 'bookingAdvisory' LIMIT 1");
    if (rows.length && rows[0].settingValue) custom = JSON.parse(rows[0].settingValue);
  } catch (err) {
    custom = {};
  }
  return {
    active: Boolean(availability.insufficient),
    autoInventoryTriggered: true,
    reason: availability.reason,
    shortages: availability.shortages,
    title: String(custom.title || DEFAULT_ADVISORY.title).trim(),
    message: String(custom.message || DEFAULT_ADVISORY.message).trim(),
    updatedAt: custom.updatedAt || new Date().toISOString()
  };
};

exports.getGcashQr = async (req, res) => {
  try {
    const [rows] = await pool.query("SELECT settingValue FROM Settings WHERE settingKey = 'gcashQr'");
    res.json({ url: rows[0]?.settingValue || null });
  } catch (err) {
    res.status(500).json({ error: 'Could not load GCash QR.' });
  }
};

async function upsertSetting(key, value) {
  const [existing] = await pool.query(
    'SELECT settingKey FROM Settings WHERE settingKey = ? LIMIT 1',
    [key]
  );
  if (existing.length) {
    await pool.query('UPDATE Settings SET settingValue = ? WHERE settingKey = ?', [value, key]);
  } else {
    await pool.query('INSERT INTO Settings (settingKey, settingValue) VALUES (?, ?)', [key, value]);
  }
}

exports.setGcashQr = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Please choose an image.' });
    const url = req.file.url;
    await upsertSetting('gcashQr', url);
    res.json({ message: 'GCash QR updated.', url });
  } catch (err) {
    res.status(500).json({ error: 'Could not save GCash QR.' });
  }
};

exports.getBookingAdvisory = async (req, res) => {
  const advisory = await exports.readBookingAdvisory();
  res.json(advisory);
};

exports.setBookingAdvisory = async (req, res) => {
  try {
    const active = Boolean(req.body?.active);
    const title = String(req.body?.title || DEFAULT_ADVISORY.title).trim().slice(0, 140) || DEFAULT_ADVISORY.title;
    const message = String(req.body?.message || DEFAULT_ADVISORY.message).trim().slice(0, 1500) || DEFAULT_ADVISORY.message;
    const value = JSON.stringify({ active, title, message, updatedAt: new Date().toISOString() });
    await upsertSetting('bookingAdvisory', value);
    const current = await exports.readBookingAdvisory();
    res.json({
      message: 'Booking availability advisory updated.',
      active: current.active,
      title: current.title,
      advisoryMessage: current.message
    });
  } catch (err) {
    console.error('setBookingAdvisory error:', err);
    res.status(500).json({ error: 'Could not save booking advisory.' });
  }
};

exports.listExpenses = async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT id, category, description, amount, expense_date, booking_id, created_by, created_at,
              COALESCE(source_type, 'manual') AS source_type, source_id, reference_key,
              item_type, item_id, item_name, quantity, unit_cost, unit, supplier,
              COALESCE(status, 'active') AS status
       FROM catering_expenses
       WHERE COALESCE(status, 'active') <> 'deleted'
       ORDER BY expense_date DESC, id DESC`
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.createExpense = async (req, res) => {
  try {
    const category = String(req.body?.category || '').trim().slice(0, 60) || 'Other';
    const description = String(req.body?.description || '').trim().slice(0, 300);
    const amount = Math.round((Number(req.body?.amount) || 0) * 100) / 100;
    const rawDate = String(req.body?.expenseDate || req.body?.expense_date || '').trim();
    const expenseDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
      ? rawDate
      : new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
    const bookingId = req.body?.bookingId ? Number(req.body.bookingId) : null;
    if (!description || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Enter a valid expense description and amount greater than 0.' });
    }
    const sourceType = String(req.body?.sourceType || 'manual').trim().slice(0, 30) || 'manual';
    const referenceKey = req.body?.referenceKey ? String(req.body.referenceKey).trim().slice(0, 100) : null;
    const itemType = req.body?.itemType ? String(req.body.itemType).trim().slice(0, 30) : null;
    const itemId = req.body?.itemId ? Number(req.body.itemId) : null;
    const itemName = req.body?.itemName ? String(req.body.itemName).trim().slice(0, 150) : null;
    const quantity = req.body?.quantity != null && req.body.quantity !== '' ? Math.max(0, Number(req.body.quantity) || 0) : null;
    const unitCost = req.body?.unitCost != null && req.body.unitCost !== '' ? Math.max(0, Math.round((Number(req.body.unitCost) || 0) * 100) / 100) : null;
    const unit = req.body?.unit ? String(req.body.unit).trim().slice(0, 40) : null;
    const supplier = req.body?.supplier ? String(req.body.supplier).trim().slice(0, 120) : null;

    if (referenceKey) {
      const [existing] = await pool.query('SELECT id FROM catering_expenses WHERE reference_key = ? LIMIT 1', [referenceKey]);
      if (existing.length) {
        await pool.query(
          `UPDATE catering_expenses
           SET category=?, description=?, amount=?, expense_date=?, booking_id=?, status='active',
               item_type=COALESCE(?, item_type), item_id=COALESCE(?, item_id), item_name=COALESCE(?, item_name),
               quantity=COALESCE(?, quantity), unit_cost=COALESCE(?, unit_cost), unit=COALESCE(?, unit), supplier=COALESCE(?, supplier)
           WHERE id=?`,
          [category, description, amount, expenseDate, Number.isInteger(bookingId) && bookingId > 0 ? bookingId : null,
           itemType, itemId, itemName, quantity, unitCost, unit, supplier, existing[0].id]
        );
        return res.status(200).json({ id: existing[0].id, category, description, amount, expense_date: expenseDate, status: 'active' });
      }
    }

    const [result] = await pool.query(
      `INSERT INTO catering_expenses
        (category, description, amount, expense_date, booking_id, created_by, source_type, reference_key, item_type, item_id, item_name, quantity, unit_cost, unit, supplier, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
      [category, description, amount, expenseDate, Number.isInteger(bookingId) && bookingId > 0 ? bookingId : null, req.user?.username || 'Admin',
       sourceType, referenceKey, itemType, itemId, itemName, quantity, unitCost, unit, supplier]
    );
    res.status(201).json({
      id: result.insertId,
      category,
      description,
      amount,
      expense_date: expenseDate,
      booking_id: Number.isInteger(bookingId) && bookingId > 0 ? bookingId : null,
      created_by: req.user?.username || 'Admin',
      source_type: sourceType,
      status: 'active'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.updateExpense = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const [rows] = await pool.query('SELECT * FROM catering_expenses WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Expense entry not found.' });
    const cur = rows[0];
    if (String(cur.status || 'active') === 'cancelled') {
      return res.status(400).json({ error: 'Cancelled purchase expenses cannot be edited.' });
    }

    const category = String(req.body?.category ?? cur.category).trim().slice(0, 60) || cur.category;
    const description = String(req.body?.description ?? cur.description).trim().slice(0, 300);
    const rawQty = req.body?.quantity !== undefined && req.body.quantity !== '' ? Number(req.body.quantity) : cur.quantity;
    const quantity = rawQty != null ? Math.max(0, Number(rawQty) || 0) : null;
    const rawUnitCost = req.body?.unitCost !== undefined && req.body.unitCost !== '' ? Number(req.body.unitCost) : cur.unit_cost;
    const unitCost = rawUnitCost != null ? Math.max(0, Math.round((Number(rawUnitCost) || 0) * 100) / 100) : null;
    let amount = req.body?.amount !== undefined && req.body.amount !== ''
      ? Math.round((Number(req.body.amount) || 0) * 100) / 100
      : Number(cur.amount) || 0;
    if ((req.body?.amount === undefined || req.body.amount === '') && quantity > 0 && unitCost > 0) {
      amount = Math.round(quantity * unitCost * 100) / 100;
    }
    const rawDate = String(req.body?.expenseDate || req.body?.expense_date || cur.expense_date || '').trim();
    const expenseDate = /^\d{4}-\d{2}-\d{2}/.test(rawDate) ? rawDate.slice(0, 10) : String(cur.expense_date).slice(0, 10);
    const supplier = req.body?.supplier !== undefined ? (String(req.body.supplier || '').trim().slice(0, 120) || null) : cur.supplier;

    if (!description || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Enter a valid description and amount greater than 0.' });
    }

    await conn.beginTransaction();
    await conn.query(
      `UPDATE catering_expenses
       SET category = ?, description = ?, amount = ?, expense_date = ?, quantity = ?, unit_cost = ?, supplier = ?
       WHERE id = ?`,
      [category, description, amount, expenseDate, quantity, unitCost, supplier, cur.id]
    );

    // Optional stock delta sync if caller explicitly requests adjusting item stock when quantity changes.
    if (req.body?.adjustStock === true && cur.item_id && quantity != null && cur.quantity != null) {
      const diff = Math.trunc(quantity) - Math.trunc(Number(cur.quantity) || 0);
      if (diff !== 0) {
        const table = cur.source_type === 'asset_purchase' ? 'CateringAssets' : 'Inventory';
        const movType = cur.source_type === 'asset_purchase' ? 'asset' : 'ingredient';
        const [itemRows] = await conn.query(`SELECT id, name, quantity FROM ${table} WHERE id = ? FOR UPDATE`, [cur.item_id]);
        if (itemRows.length) {
          const prevQty = Math.trunc(Number(itemRows[0].quantity) || 0);
          const newQty = Math.max(0, prevQty + diff);
          await conn.query(`UPDATE ${table} SET quantity = ? WHERE id = ?`, [newQty, itemRows[0].id]);
          const { recordMovement } = require('../Model/stockMovements');
          await recordMovement(conn, {
            itemType: movType,
            itemId: itemRows[0].id,
            itemName: itemRows[0].name,
            changeQty: newQty - prevQty,
            previousQty: prevQty,
            newQty,
            reason: `Purchase #${cur.id} quantity edited (${cur.quantity} -> ${quantity})`,
            actor: req.user?.username || 'Admin'
          });
        }
      }
    }

    await conn.commit();
    res.json({
      id: cur.id,
      category,
      description,
      amount,
      expense_date: expenseDate,
      quantity,
      unit_cost: unitCost,
      supplier,
      status: cur.status || 'active',
      message: 'Expense updated.'
    });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

exports.cancelExpense = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const [rows] = await pool.query('SELECT * FROM catering_expenses WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Expense entry not found.' });
    const cur = rows[0];
    if (String(cur.status || 'active') === 'cancelled') {
      return res.json({ message: 'Expense is already cancelled.', id: cur.id, status: 'cancelled' });
    }

    await conn.beginTransaction();
    await conn.query("UPDATE catering_expenses SET status = 'cancelled' WHERE id = ?", [cur.id]);

    // Revert purchased stock safely when requested or when cancelling an inventory/asset purchase.
    const shouldRevert = req.body?.revertStock === true;
    const revQty = Math.max(0, Math.trunc(Number(cur.quantity) || 0));
    if (shouldRevert && revQty > 0 && cur.item_id && ['inventory_purchase', 'asset_purchase'].includes(cur.source_type)) {
      const table = cur.source_type === 'asset_purchase' ? 'CateringAssets' : 'Inventory';
      const movType = cur.source_type === 'asset_purchase' ? 'asset' : 'ingredient';
      const [itemRows] = await conn.query(`SELECT id, name, quantity FROM ${table} WHERE id = ? FOR UPDATE`, [cur.item_id]);
      if (itemRows.length) {
        const prevQty = Math.trunc(Number(itemRows[0].quantity) || 0);
        const deduct = Math.min(prevQty, revQty);
        const newQty = Math.max(0, prevQty - deduct);
        await conn.query(`UPDATE ${table} SET quantity = ? WHERE id = ?`, [newQty, itemRows[0].id]);
        if (deduct > 0) {
          const { recordMovement } = require('../Model/stockMovements');
          await recordMovement(conn, {
            itemType: movType,
            itemId: itemRows[0].id,
            itemName: itemRows[0].name,
            changeQty: -deduct,
            previousQty: prevQty,
            newQty,
            reason: `Cancelled purchase #${cur.id}`,
            actor: req.user?.username || 'Admin'
          });
        }
      }
    }

    await conn.commit();
    res.json({ message: 'Purchase expense cancelled without altering other records.', id: cur.id, status: 'cancelled' });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

exports.deleteExpense = async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT id, source_type FROM catering_expenses WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Expense entry not found.' });
    // Soft-cancel auto-linked purchase records so historical reference keys stay traceable and never re-insert duplicates.
    if (rows[0].source_type && rows[0].source_type !== 'manual') {
      await pool.query("UPDATE catering_expenses SET status = 'cancelled' WHERE id = ?", [req.params.id]);
      return res.json({ message: 'Purchase expense voided and excluded from Money Out.', status: 'cancelled' });
    }
    const [result] = await pool.query('DELETE FROM catering_expenses WHERE id = ?', [req.params.id]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Expense entry not found.' });
    res.json({ message: 'Expense deleted.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
