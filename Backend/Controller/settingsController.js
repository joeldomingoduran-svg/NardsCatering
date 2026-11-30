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
      'SELECT id, category, description, amount, expense_date, booking_id, created_by, created_at FROM catering_expenses ORDER BY expense_date DESC, id DESC'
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
      : new Date().toISOString().slice(0, 10);
    const bookingId = req.body?.bookingId ? Number(req.body.bookingId) : null;
    if (!description || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Enter a valid expense description and amount greater than 0.' });
    }
    const [result] = await pool.query(
      'INSERT INTO catering_expenses (category, description, amount, expense_date, booking_id, created_by) VALUES (?, ?, ?, ?, ?, ?)',
      [category, description, amount, expenseDate, Number.isInteger(bookingId) && bookingId > 0 ? bookingId : null, req.user?.username || 'Admin']
    );
    res.status(201).json({
      id: result.insertId,
      category,
      description,
      amount,
      expense_date: expenseDate,
      booking_id: Number.isInteger(bookingId) && bookingId > 0 ? bookingId : null,
      created_by: req.user?.username || 'Admin'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.deleteExpense = async (req, res) => {
  try {
    const [result] = await pool.query('DELETE FROM catering_expenses WHERE id = ?', [req.params.id]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Expense entry not found.' });
    res.json({ message: 'Expense deleted.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
