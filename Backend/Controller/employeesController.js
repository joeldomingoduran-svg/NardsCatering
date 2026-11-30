const pool = require('../Model/db');
const { isRealName, isValidHumanText } = require('../Model/validators');

function clean(value, max) {
  return String(value || '').trim().slice(0, max);
}

exports.list = async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT id, name, age, address, job_role, COALESCE(daily_rate, 0) AS daily_rate, is_active, created_at FROM employees ORDER BY name ASC'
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
    const rawRate = req.body.dailyRate ?? req.body.daily_rate;
    if (rawRate !== undefined && rawRate !== null && String(rawRate).trim() !== '' && (!Number.isFinite(Number(rawRate)) || Number(rawRate) < 0)) {
      return res.status(400).json({ error: 'Daily rate must be a non-negative number.' });
    }
    const dailyRate = Math.max(0, Math.round((Number(rawRate) || 0) * 100) / 100);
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
      'INSERT INTO employees (name, age, address, job_role, daily_rate, is_active) VALUES (?, ?, ?, ?, ?, 1) RETURNING id',
      [name, age, address, jobRole, dailyRate]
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
    const rawRate = req.body.dailyRate ?? req.body.daily_rate;
    if (rawRate !== undefined && rawRate !== null && String(rawRate).trim() !== '' && (!Number.isFinite(Number(rawRate)) || Number(rawRate) < 0)) {
      return res.status(400).json({ error: 'Daily rate must be a non-negative number.' });
    }
    const dailyRate = Math.max(0, Math.round((Number(rawRate) || 0) * 100) / 100);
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
      'UPDATE employees SET name = ?, age = ?, address = ?, job_role = ?, daily_rate = ?, updated_at = NOW() WHERE id = ?',
      [name, age, address, jobRole, dailyRate, req.params.id]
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
      `SELECT e.id, e.name, e.job_role,
              COALESCE(e.daily_rate, 0) AS daily_rate,
              COALESCE(a.attendance_status, 'assigned') AS attendance_status,
              CASE WHEN COALESCE(a.payout_amount, 0) > 0 THEN a.payout_amount ELSE COALESCE(e.daily_rate, 0) END AS payout_amount,
              COALESCE(a.payout_status, 'unpaid') AS payout_status,
              a.paid_at
       FROM booking_employee_assignments a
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
    const prevMap = new Map();
    try {
      const [prevRows] = await pool.query(
        'SELECT employee_id, attendance_status, payout_amount, payout_status, paid_at, expense_id FROM booking_employee_assignments WHERE booking_id = ?',
        [req.params.id]
      );
      for (const p of prevRows || []) prevMap.set(Number(p.employee_id), p);
    } catch (e) {}
    const rateMap = new Map();
    if (ids.length) {
      try {
        const [rateRows] = await pool.query(
          `SELECT id, COALESCE(daily_rate, 0) AS daily_rate FROM employees WHERE id IN (${ids.map(() => '?').join(',')})`,
          ids
        );
        for (const r of rateRows || []) rateMap.set(Number(r.id), Math.max(0, Number(r.daily_rate) || 0));
      } catch (e) {}
    }
    await pool.query('DELETE FROM booking_employee_assignments WHERE booking_id = ?', [req.params.id]);
    for (const employeeId of ids) {
      const prev = prevMap.get(Number(employeeId));
      const defaultPayout = rateMap.get(Number(employeeId)) || 0;
      if (prev) {
        await pool.query(
          `INSERT INTO booking_employee_assignments (booking_id, employee_id, attendance_status, payout_amount, payout_status, paid_at, expense_id)
           VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING booking_id`,
          [
            req.params.id,
            employeeId,
            prev.attendance_status || 'assigned',
            Number(prev.payout_amount) > 0 ? Number(prev.payout_amount) : defaultPayout,
            prev.payout_status || 'unpaid',
            prev.paid_at || null,
            prev.expense_id || null
          ]
        );
      } else {
        await pool.query(
          `INSERT INTO booking_employee_assignments (booking_id, employee_id, attendance_status, payout_amount, payout_status)
           VALUES (?, ?, 'assigned', ?, 'unpaid') ON CONFLICT DO NOTHING RETURNING booking_id`,
          [req.params.id, employeeId, defaultPayout]
        );
      }
    }
    res.json({ message: 'Event team updated.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.updateAssignmentPayroll = async (req, res) => {
  try {
    if (String(req.user?.role || '').toLowerCase() === 'staff') {
      return res.status(403).json({ error: 'Staff accounts have view-only access to payroll.' });
    }
    const bookingId = Number(req.params.id);
    const employeeId = Number(req.params.employeeId);
    const [rows] = await pool.query(
      `SELECT a.*, e.name AS employee_name, e.job_role, COALESCE(e.daily_rate, 0) AS daily_rate,
              b.clientName, b.eventType, b.eventDate
       FROM booking_employee_assignments a
       JOIN employees e ON e.id = a.employee_id
       JOIN Bookings b ON b.id = a.booking_id
       WHERE a.booking_id = ? AND a.employee_id = ? LIMIT 1`,
      [bookingId, employeeId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Assigned crew member not found for this booking.' });
    const row = rows[0];

    const allowedAttendance = new Set(['assigned', 'present', 'absent', 'excused']);
    const attendanceStatus = req.body?.attendanceStatus !== undefined
      ? String(req.body.attendanceStatus).trim().toLowerCase()
      : String(row.attendance_status || 'assigned').toLowerCase();
    if (!allowedAttendance.has(attendanceStatus)) {
      return res.status(400).json({ error: 'Invalid attendance status.' });
    }

    let payoutAmount = req.body?.payoutAmount !== undefined
      ? Math.max(0, Math.round((Number(req.body.payoutAmount) || 0) * 100) / 100)
      : (Number(row.payout_amount) > 0 ? Number(row.payout_amount) : Number(row.daily_rate) || 0);
    if (attendanceStatus === 'absent' && req.body?.payoutAmount === undefined) {
      payoutAmount = 0;
    }

    const allowedPayout = new Set(['unpaid', 'paid']);
    const payoutStatus = req.body?.payoutStatus !== undefined
      ? String(req.body.payoutStatus).trim().toLowerCase()
      : String(row.payout_status || 'unpaid').toLowerCase();
    if (!allowedPayout.has(payoutStatus)) {
      return res.status(400).json({ error: 'Invalid payout status.' });
    }
    const finalPayoutStatus = payoutAmount <= 0 ? 'unpaid' : payoutStatus;
    const paidAt = finalPayoutStatus === 'paid' ? (row.paid_at || new Date()) : null;

    let expenseId = row.expense_id || null;
    try {
      const refKey = `crew_pay:${bookingId}:${employeeId}`;
      const expDate = toIsoDateStr(row.eventDate) || new Date().toISOString().slice(0, 10);
      const desc = `Crew Payroll: ${row.employee_name} (${row.job_role || 'Crew'}) · Booking #${bookingId} (${row.clientName || row.eventType})`;
      if (finalPayoutStatus === 'paid' && payoutAmount > 0) {
        const [exRows] = await pool.query('SELECT id FROM catering_expenses WHERE reference_key = ? LIMIT 1', [refKey]);
        if (exRows.length) {
          expenseId = exRows[0].id;
          await pool.query(
            "UPDATE catering_expenses SET amount = ?, description = ?, expense_date = ?, status = 'active' WHERE id = ?",
            [payoutAmount, desc.slice(0, 300), expDate, expenseId]
          );
        } else {
          const [insExp] = await pool.query(
            `INSERT INTO catering_expenses (category, description, amount, expense_date, booking_id, source_type, source_id, reference_key, status, created_by)
             VALUES ('Crew Payroll & Labor', ?, ?, ?, ?, 'crew_payroll', ?, ?, 'active', ?) RETURNING id`,
            [desc.slice(0, 300), payoutAmount, expDate, bookingId, employeeId, refKey, req.user?.username || 'system']
          );
          expenseId = insExp.insertId || null;
        }
      } else if (expenseId || row.payout_status === 'paid') {
        await pool.query("UPDATE catering_expenses SET status = 'cancelled' WHERE reference_key = ?", [refKey]);
        expenseId = null;
      }
    } catch (expErr) {}

    await pool.query(
      `UPDATE booking_employee_assignments
       SET attendance_status = ?, payout_amount = ?, payout_status = ?, paid_at = ?, expense_id = ?
       WHERE booking_id = ? AND employee_id = ?`,
      [attendanceStatus, payoutAmount, finalPayoutStatus, paidAt, expenseId, bookingId, employeeId]
    );
    res.json({
      message: 'Crew attendance and payroll updated.',
      bookingId,
      employeeId,
      attendance_status: attendanceStatus,
      payout_amount: payoutAmount,
      payout_status: finalPayoutStatus,
      paid_at: paidAt,
      expense_id: expenseId
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.getPayrollSummary = async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT a.booking_id, a.employee_id, a.attendance_status,
              CASE WHEN COALESCE(a.payout_amount, 0) > 0 THEN a.payout_amount ELSE COALESCE(e.daily_rate, 0) END AS payout_amount,
              COALESCE(a.payout_status, 'unpaid') AS payout_status, a.paid_at,
              e.name AS employee_name, e.job_role, COALESCE(e.daily_rate, 0) AS daily_rate,
              b.clientName, b.eventType, b.eventDate, b.eventTime, b.status AS booking_status
       FROM booking_employee_assignments a
       JOIN employees e ON e.id = a.employee_id
       JOIN Bookings b ON b.id = a.booking_id
       WHERE COALESCE(b.is_archived, 0) = 0 AND LOWER(b.status) <> 'cancelled'
       ORDER BY b.eventDate DESC, e.name ASC`
    );
    let totalAccrued = 0;
    let totalPaid = 0;
    let totalUnpaid = 0;
    const entries = (rows || []).map((r) => {
      const amt = r.attendance_status === 'absent' ? 0 : Math.max(0, Number(r.payout_amount) || 0);
      totalAccrued += amt;
      if (String(r.payout_status).toLowerCase() === 'paid') totalPaid += amt;
      else totalUnpaid += amt;
      return {
        ...r,
        eventDate: toIsoDateStr(r.eventDate),
        payout_amount: amt,
        daily_rate: Math.max(0, Number(r.daily_rate) || 0)
      };
    });
    res.json({
      entries,
      summary: {
        totalAccrued: Math.round(totalAccrued * 100) / 100,
        totalPaid: Math.round(totalPaid * 100) / 100,
        totalUnpaid: Math.round(totalUnpaid * 100) / 100
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};
