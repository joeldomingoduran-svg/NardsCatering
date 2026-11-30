const pool = require('../Model/db');
const { isRealName, isValidHumanText } = require('../Model/validators');

function clean(value, max) {
  return String(value || '').trim().slice(0, max);
}

exports.list = async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT id, name, age, address, job_role, is_active, created_at FROM employees ORDER BY name ASC'
    );
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.create = async (req, res) => {
  try {
    const name = clean(req.body.name, 120);
    const age = Number(req.body.age);
    const address = clean(req.body.address, 255);
    const jobRole = clean(req.body.jobRole, 60);
    if (!isRealName(name)) {
      return res.status(400).json({ error: 'Enter the staff member\'s real full name (first and last name).' });
    }
    if (!Number.isInteger(age) || age < 15 || age > 100) {
      return res.status(400).json({ error: 'Age must be a whole number between 15 and 100.' });
    }
    if (!isValidHumanText(address, 5)) {
      return res.status(400).json({ error: 'Enter a valid complete address (at least 5 characters).' });
    }
    if (!isValidHumanText(jobRole, 2) || /\d/.test(jobRole)) {
      return res.status(400).json({ error: 'Enter a valid job role (letters only, e.g. Cook, Server, Driver).' });
    }
    const [result] = await pool.query(
      'INSERT INTO employees (name, age, address, job_role, is_active) VALUES (?, ?, ?, ?, 1) RETURNING id',
      [name, age, address, jobRole]
    );
    res.status(201).json({ message: 'Employee added.', id: result.insertId });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.update = async (req, res) => {
  try {
    const name = clean(req.body.name, 120);
    const age = Number(req.body.age);
    const address = clean(req.body.address, 255);
    const jobRole = clean(req.body.jobRole, 60);
    if (!isRealName(name)) {
      return res.status(400).json({ error: 'Enter the staff member\'s real full name (first and last name).' });
    }
    if (!Number.isInteger(age) || age < 15 || age > 100) {
      return res.status(400).json({ error: 'Age must be a whole number between 15 and 100.' });
    }
    if (!isValidHumanText(address, 5)) {
      return res.status(400).json({ error: 'Enter a valid complete address (at least 5 characters).' });
    }
    if (!isValidHumanText(jobRole, 2) || /\d/.test(jobRole)) {
      return res.status(400).json({ error: 'Enter a valid job role (letters only, e.g. Cook, Server, Driver).' });
    }
    const [result] = await pool.query(
      'UPDATE employees SET name = ?, age = ?, address = ?, job_role = ?, updated_at = NOW() WHERE id = ?',
      [name, age, address, jobRole, req.params.id]
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Employee not found.' });
    res.json({ message: 'Employee updated.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.setStatus = async (req, res) => {
  try {
    const active = req.body?.is_active ? 1 : 0;
    const [result] = await pool.query('UPDATE employees SET is_active = ? WHERE id = ?', [active, req.params.id]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Employee not found.' });
    res.json({ message: active ? 'Employee activated.' : 'Employee deactivated.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

function toIsoDateStr(val) {
  if (!val) return '';
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return `${val.getFullYear()}-${String(val.getMonth() + 1).padStart(2, '0')}-${String(val.getDate()).padStart(2, '0')}`;
  }
  return String(val).slice(0, 10);
}

function parseTimeMinutes(val) {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(String(val || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function eventsTimeOverlap(timeA, timeB) {
  const minA = parseTimeMinutes(timeA);
  const minB = parseTimeMinutes(timeB);
  if (minA === null || minB === null) return true;
  return Math.abs(minA - minB) < 240;
}

async function findEmployeeScheduleConflicts(bookingId, employeeIds = null) {
  const [targetRows] = await pool.query(
    'SELECT id, clientName, eventType, eventDate, eventTime, status FROM Bookings WHERE id = ? LIMIT 1',
    [bookingId]
  );
  if (!targetRows.length) return { booking: null, conflicts: [] };
  const target = targetRows[0];
  const dateStr = toIsoDateStr(target.eventDate);
  if (!dateStr) return { booking: target, conflicts: [] };

  let sql = `SELECT a.employee_id, e.name, e.job_role, b.id AS conflicting_booking_id, b.clientName, b.eventType, b.eventDate, b.eventTime, b.status
     FROM booking_employee_assignments a
     JOIN employees e ON e.id = a.employee_id
     JOIN Bookings b ON b.id = a.booking_id
     WHERE b.id <> ?
       AND DATE(b.eventDate) = DATE(?)
       AND LOWER(b.status) IN ('pending', 'confirmed')
       AND COALESCE(b.is_archived, 0) = 0`;
  const params = [bookingId, dateStr];
  if (Array.isArray(employeeIds) && employeeIds.length) {
    sql += ` AND a.employee_id IN (${employeeIds.map(() => '?').join(',')})`;
    params.push(...employeeIds);
  }
  sql += ' ORDER BY e.name ASC, b.id ASC';

  const [rows] = await pool.query(sql, params);
  const conflicts = (rows || [])
    .filter((r) => eventsTimeOverlap(target.eventTime, r.eventTime))
    .map((r) => ({
      employeeId: Number(r.employee_id),
      employeeName: r.name,
      jobRole: r.job_role || 'Crew',
      conflictingBookingId: Number(r.conflicting_booking_id),
      clientName: r.clientName || '',
      eventType: r.eventType || 'Event',
      eventDate: toIsoDateStr(r.eventDate) || dateStr,
      eventTime: r.eventTime ? String(r.eventTime).slice(0, 5) : '',
      status: r.status || ''
    }));
  return { booking: target, conflicts };
}

exports.findEmployeeScheduleConflicts = findEmployeeScheduleConflicts;

exports.getTeam = async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT e.id, e.name, e.job_role FROM booking_employee_assignments a
       JOIN employees e ON e.id = a.employee_id
       WHERE a.booking_id = ? AND e.is_active = 1 ORDER BY e.name`,
      [req.params.id]
    );
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.getTeamConflicts = async (req, res) => {
  try {
    const { booking, conflicts } = await findEmployeeScheduleConflicts(req.params.id);
    if (!booking) return res.status(404).json({ error: 'Booking not found.' });
    const busyEmployees = {};
    for (const c of conflicts) {
      if (!busyEmployees[c.employeeId]) busyEmployees[c.employeeId] = [];
      busyEmployees[c.employeeId].push(c);
    }
    res.json({ bookingId: Number(req.params.id), conflicts, busyEmployees });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.setTeam = async (req, res) => {
  try {
    if (String(req.user?.role || '').toLowerCase() === 'staff') {
      return res.status(403).json({ error: 'Staff accounts have view-only access to assigned bookings.' });
    }
    const ids = Array.isArray(req.body.employeeIds) ? [...new Set(req.body.employeeIds.map(Number).filter(Number.isInteger))] : [];
    const { booking, conflicts } = await findEmployeeScheduleConflicts(req.params.id, ids.length ? ids : []);
    if (!booking) {
      return res.status(404).json({ error: 'Booking not found.' });
    }
    if (ids.length && conflicts.length) {
      const details = conflicts
        .map((c) => `${c.employeeName} (${c.jobRole}) is already booked on ${c.eventDate}${c.eventTime ? ' at ' + c.eventTime : ''} (Booking #${c.conflictingBookingId} - ${c.clientName || c.eventType})`)
        .join('; ');
      return res.status(409).json({
        error: `Schedule conflict detected: ${details}`,
        conflicts
      });
    }
    await pool.query('DELETE FROM booking_employee_assignments WHERE booking_id = ?', [req.params.id]);
    for (const employeeId of ids) {
      await pool.query(
        'INSERT INTO booking_employee_assignments (booking_id, employee_id) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING booking_id',
        [req.params.id, employeeId]
      );
    }
    res.json({ message: 'Event team updated.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};
