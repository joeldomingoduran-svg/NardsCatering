const pool = require('../Model/db');
const { notify } = require('../Model/notifications');
const { createApprovalRequest } = require('../Model/stockMovements');

async function buildDishAvailabilityMap() {
  const missingByDishId = new Map();
  try {
    const [ingRows] = await pool.query(
      `SELECT di.dish_id, di.qty_required, i.id AS inventory_id, i.name, i.unit,
              i.quantity AS available_qty, COALESCE(i.is_archived, 0) AS is_archived
       FROM DishIngredients di
       JOIN Inventory i ON i.id = di.inventory_id`
    );
    for (const r of ingRows || []) {
      const avail = Number(r.available_qty) || 0;
      const reqQty = Number(r.qty_required) || 0;
      const archived = Number(r.is_archived) === 1;
      if (archived || avail <= 0 || avail < reqQty) {
        const did = Number(r.dish_id);
        if (!missingByDishId.has(did)) missingByDishId.set(did, []);
        missingByDishId.get(did).push({
          inventory_id: r.inventory_id,
          name: r.name,
          available: avail,
          required: reqQty,
          unit: r.unit || ''
        });
      }
    }
  } catch (e) {
    // Gracefully fallback if DishIngredients/Inventory is absent in minimal mocks.
  }
  return missingByDishId;
}

exports.buildDishAvailabilityMap = buildDishAvailabilityMap;

exports.getAllDishes = async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM Dishes ORDER BY category ASC, name ASC');
    const missingByDishId = await buildDishAvailabilityMap();
    const enriched = rows.map((d) => {
      const missing = missingByDishId.get(Number(d.id)) || [];
      return {
        ...d,
        is_available: missing.length === 0,
        unavailable_ingredients: missing
      };
    });
    res.json(enriched);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

function parseDishPrice(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 100) / 100;
}

exports.createDish = async (req, res) => {
  try {
    const { name, category, price } = req.body;
    if (!name) return res.status(400).json({ error: 'Name is required' });
    const parsedPrice = price === undefined || price === null || String(price).trim() === '' ? 2000 : parseDishPrice(price);
    if (parsedPrice === null) return res.status(400).json({ error: 'Enter a valid non-negative dish price.' });
    const [existing] = await pool.query(
      'SELECT id FROM Dishes WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) LIMIT 1',
      [name]
    );
    if (existing.length) return res.status(409).json({ error: 'A dish with this name already exists' });
    if (req.user?.role === 'manager') {
      const requestId = await createApprovalRequest({
        actionType: 'dish_create',
        targetType: 'dish',
        itemName: name,
        payload: { name, category: category || 'Main Course', price: parsedPrice },
        summary: `Add dish "${name}" (${category || 'Main Course'} · ₱${parsedPrice.toLocaleString('en-PH')} / 50 pax)`,
        user: req.user
      });
      await notify('approval', 'Dish Approval Required', `${req.user.username} requested to add dish "${name}".`, ['admin'], 'dishes');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Dish submitted for Administrator approval.' });
    }
    const [result] = await pool.query(
      'INSERT INTO Dishes (name, category, price) VALUES (?, ?, ?)',
      [name, category || 'Main Course', parsedPrice]
    );
    res.status(201).json({ message: 'Dish created', dishId: result.insertId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.updateDish = async (req, res) => {
  try {
    const { name, category, price } = req.body;
    if (!name) return res.status(400).json({ error: 'Name is required' });
    const [curRows] = await pool.query('SELECT id, price FROM Dishes WHERE id=? LIMIT 1', [req.params.id]);
    if (!curRows.length) return res.status(404).json({ error: 'Dish not found' });
    const fallbackPrice = Number(curRows[0].price) >= 0 ? Number(curRows[0].price) : 2000;
    const parsedPrice = price === undefined || price === null || String(price).trim() === '' ? fallbackPrice : parseDishPrice(price);
    if (parsedPrice === null) return res.status(400).json({ error: 'Enter a valid non-negative dish price.' });
    const [existing] = await pool.query(
      'SELECT id FROM Dishes WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) AND id<>? LIMIT 1',
      [name, req.params.id]
    );
    if (existing.length) return res.status(409).json({ error: 'A dish with this name already exists' });
    if (req.user?.role === 'manager') {
      const requestId = await createApprovalRequest({
        actionType: 'dish_update',
        targetType: 'dish',
        targetId: curRows[0].id,
        itemName: name,
        payload: { name, category: category || 'Main Course', price: parsedPrice },
        summary: `Update dish "${name}" (${category || 'Main Course'} · ₱${parsedPrice.toLocaleString('en-PH')} / 50 pax)`,
        user: req.user
      });
      await notify('approval', 'Dish Approval Required', `${req.user.username} requested to update dish "${name}".`, ['admin'], 'dishes');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Dish update submitted for Administrator approval.' });
    }
    const [result] = await pool.query(
      'UPDATE Dishes SET name=?, category=?, price=? WHERE id=?',
      [name, category || 'Main Course', parsedPrice, req.params.id]
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Dish not found' });
    res.json({ message: 'Dish updated' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.deleteDish = async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT id, name FROM Dishes WHERE id=? AND is_archived=0 LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Dish not found' });
    if (req.user?.role === 'manager') {
      const requestId = await createApprovalRequest({
        actionType: 'dish_archive',
        targetType: 'dish',
        targetId: rows[0].id,
        itemName: rows[0].name,
        payload: { archived: true },
        summary: `Archive dish "${rows[0].name}"`,
        user: req.user
      });
      await notify('approval', 'Dish Approval Required', `${req.user.username} requested to archive dish "${rows[0].name}".`, ['admin'], 'dishes');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Dish archive submitted for Administrator approval.' });
    }
    const [result] = await pool.query('UPDATE Dishes SET is_archived=1 WHERE id=? AND is_archived=0', [req.params.id]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Dish not found' });
    res.json({ message: 'Dish archived' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.archiveDish = async (req, res) => {
  try {
    const archived = req.body?.archived === true;
    const [current] = await pool.query('SELECT id, name FROM Dishes WHERE id=?', [req.params.id]);
    if (!current.length) return res.status(404).json({ error: 'Dish not found' });
    if (!archived) {
      const [existing] = await pool.query(
        'SELECT id FROM Dishes WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) AND id<>? LIMIT 1',
        [current[0].name, req.params.id]
      );
      if (existing.length) return res.status(409).json({ error: 'Another dish with this name already exists' });
    }
    if (req.user?.role === 'manager') {
      const requestId = await createApprovalRequest({
        actionType: archived ? 'dish_archive' : 'dish_restore',
        targetType: 'dish',
        targetId: current[0].id,
        itemName: current[0].name,
        payload: { archived },
        summary: `${archived ? 'Archive' : 'Restore'} dish "${current[0].name}"`,
        user: req.user
      });
      await notify('approval', 'Dish Approval Required', `${req.user.username} requested to ${archived ? 'archive' : 'restore'} dish "${current[0].name}".`, ['admin'], 'dishes');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Submitted for Administrator approval.' });
    }
    const [result] = await pool.query(
      'UPDATE Dishes SET is_archived=? WHERE id=?',
      [archived ? 1 : 0, req.params.id]
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Dish not found' });
    res.json({ message: archived ? 'Dish archived' : 'Dish restored' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getDishIngredients = async (req, res) => {
  try {
    const [dishRows] = await pool.query('SELECT id, name, category FROM Dishes WHERE id=?', [req.params.id]);
    if (!dishRows.length) return res.status(404).json({ error: 'Dish not found' });

    const [rows] = await pool.query(
      `SELECT di.id, di.inventory_id, di.qty_required, i.name AS inventory_name, i.quantity AS current_stock
       FROM DishIngredients di
       JOIN Inventory i ON i.id = di.inventory_id
       WHERE di.dish_id = ?
       ORDER BY i.name ASC`,
      [req.params.id]
    );

    res.json({
      dish: dishRows[0],
      ingredients: rows
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.replaceDishIngredients = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const { ingredients } = req.body;
    if (!Array.isArray(ingredients)) {
      return res.status(400).json({ error: 'ingredients must be an array' });
    }

    const [dishRows] = await conn.query('SELECT id, name FROM Dishes WHERE id=?', [req.params.id]);
    if (!dishRows.length) return res.status(404).json({ error: 'Dish not found' });

    const normalized = ingredients
      .map((item) => ({
        inventory_id: Number(item.inventory_id),
        qty_required: Math.round((Number(item.qty_required) || 0) * 1000) / 1000
      }))
      .filter((item) => Number.isInteger(item.inventory_id) && Number.isFinite(item.qty_required) && item.qty_required > 0);

    
    
    const mergedMap = new Map();
    for (const item of normalized) {
      mergedMap.set(item.inventory_id, item.qty_required);
    }
    const merged = Array.from(mergedMap.entries()).map(([inventory_id, qty_required]) => ({
      inventory_id,
      qty_required
    }));

    if (merged.length) {
      const placeholders = merged.map(() => '?').join(',');
      const [existing] = await conn.query(
        `SELECT id FROM Inventory WHERE id IN (${placeholders}) AND is_archived=0`,
        merged.map((i) => i.inventory_id)
      );
      if (existing.length !== merged.length) {
        return res.status(400).json({ error: 'One or more ingredients do not exist in inventory' });
      }
    }

    if (req.user?.role === 'manager') {
      const requestId = await createApprovalRequest({
        actionType: 'dish_ingredients',
        targetType: 'dish',
        targetId: dishRows[0].id,
        itemName: dishRows[0].name,
        payload: { ingredients: merged },
        summary: `Update ingredients (${merged.length} item${merged.length === 1 ? '' : 's'}) for dish "${dishRows[0].name}"`,
        user: req.user
      });
      await notify('approval', 'Dish Ingredients Approval Required', `${req.user.username} requested ingredient updates for "${dishRows[0].name}".`, ['admin'], 'dishes');
      return res.status(202).json({ pendingApproval: true, requestId, message: 'Dish ingredients update submitted for Administrator approval.' });
    }

    await conn.beginTransaction();
    await conn.query('DELETE FROM DishIngredients WHERE dish_id=?', [req.params.id]);

    for (const item of merged) {
      await conn.query(
        'INSERT INTO DishIngredients (dish_id, inventory_id, qty_required) VALUES (?, ?, ?)',
        [req.params.id, item.inventory_id, item.qty_required]
      );
    }

    await conn.commit();
    res.json({ message: 'Dish ingredients updated', count: merged.length });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};
