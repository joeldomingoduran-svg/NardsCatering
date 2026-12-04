const pool = require('../Model/db');
const { writeAudit } = require('../Model/audit');
const { isRealName, isValidEmail, isWithinBusinessHours, parseBusinessTime, isElevenDigitPhone } = require('../Model/validators');
const { notify } = require('../Model/notifications');
const addressModel = require('../Model/address');
const validatePhilippineAddress = addressModel.validatePhilippineAddress;
const calculateTransportFeeFromAddress = addressModel.calculateTransportFeeFromAddress;
const resolveAddressWithMaps = addressModel.resolveAddressWithMaps;
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY || 'sk_missing_key');

let _invBatchMod = null;
function batchesHelper() {
  if (_invBatchMod) return _invBatchMod;
  try {
    _invBatchMod = require('../Model/inventoryBatches');
  } catch (e) {
    _invBatchMod = {
      ensureInitialBatchIfEmpty: async () => {},
      addBatchLot: async () => null,
      consumeBatchesFEFO: async () => [],
      restoreToBatches: async () => {},
      getBatchesMap: async () => new Map()
    };
  }
  return _invBatchMod;
}

const TERMS_VERSION = '2026-10-15';
const MAX_EVENTS_PER_DAY = 2;
const MIN_BOOKING_LEAD_DAYS = 3;
const MAX_CATERING_PAX = 150;
const ADDITIONAL_GUEST_RATE = 350;
const CAINTA_BASE_TRANSPORT_FEE = 500;
const CAINTA_FREE_DISTANCE_KM = 20;
const TRANSPORT_EXCESS_KM_RATE = 25;

function manilaDateStr(offsetDays = 0) {
  const todayManila = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
  const [y, m, d] = todayManila.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + offsetDays));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function isValidIsoDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function computePackageGuestPricing(pkgPriceRaw, basePaxRaw, customPaxRaw, addGuestsRaw) {
  const pkgPrice = Math.max(0, Number(pkgPriceRaw) || 0);
  const basePax = Math.max(0, Math.trunc(Number(basePaxRaw) || 0));
  const addGuestsInput = Math.max(0, Math.trunc(Number(addGuestsRaw) || 0));
  const hasCustomPax = customPaxRaw !== undefined && customPaxRaw !== null && String(customPaxRaw).trim() !== '' && Number(customPaxRaw) >= 1;
  const customPax = hasCustomPax ? Math.max(1, Math.trunc(Number(customPaxRaw))) : null;

  if (hasCustomPax && basePax > 0 && customPax < basePax) {
    const perHeadRate = pkgPrice / basePax;
    const subtractedPax = basePax - customPax;
    const deductionAmount = Math.round(subtractedPax * perHeadRate);
    const adjustedPkgPrice = Math.max(0, pkgPrice - deductionAmount);
    return {
      basePax,
      customPax,
      subtractedPax,
      perHeadRate,
      deductionAmount,
      adjustedPkgPrice,
      effectiveAddGuests: 0,
      addGuestsCost: 0,
      totalGuests: customPax
    };
  }

  const extraFromCustom = (hasCustomPax && basePax > 0 && customPax > basePax && addGuestsInput === 0)
    ? (customPax - basePax)
    : 0;
  const effectiveAddGuests = addGuestsInput + extraFromCustom;
  const addGuestsCost = effectiveAddGuests * ADDITIONAL_GUEST_RATE;
  const totalGuests = basePax > 0 ? (basePax + effectiveAddGuests) : (customPax || effectiveAddGuests);
  return {
    basePax,
    customPax,
    subtractedPax: 0,
    perHeadRate: basePax > 0 ? (pkgPrice / basePax) : 0,
    deductionAmount: 0,
    adjustedPkgPrice: pkgPrice,
    effectiveAddGuests,
    addGuestsCost,
    totalGuests
  };
}
exports.computePackageGuestPricing = computePackageGuestPricing;

function resolveTransportMeta(address, rawDistanceKm, enforceFloor = true) {
  const hasExplicit = rawDistanceKm !== undefined && rawDistanceKm !== null && String(rawDistanceKm).trim() !== '';
  if (typeof calculateTransportFeeFromAddress === 'function') {
    return calculateTransportFeeFromAddress(address, rawDistanceKm, { enforceFloor });
  }
  if (hasExplicit) {
    const num = Number(rawDistanceKm);
    const km = Number.isFinite(num) && num >= 0 ? Math.round(num * 10) / 10 : 0;
    const excessKm = Math.max(0, Math.round((km - CAINTA_FREE_DISTANCE_KM) * 10) / 10);
    const excessFee = Math.round(excessKm * TRANSPORT_EXCESS_KM_RATE);
    return { distanceKm: km, excessKm, excessFee, transportFee: CAINTA_BASE_TRANSPORT_FEE + excessFee };
  }
  return null;
}

async function recordBookingStockMovement(conn, entry) {
  try {
    await conn.query(
      `INSERT INTO inventory_movements
        (item_type, item_id, item_name, change_qty, previous_qty, new_qty, reason, reference_booking_id, actor)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.itemType,
        entry.itemId,
        entry.itemName,
        entry.changeQty,
        entry.previousQty,
        entry.newQty,
        entry.reason,
        entry.bookingId || null,
        entry.actor || null
      ]
    );
  } catch (err) {
    // Ignore when movement logging table is absent in unit test mocks.
  }
}

async function readAdvisoryFlag() {
  try {
    const { readBookingAdvisory } = require('./settingsController');
    return await readBookingAdvisory();
  } catch (err) {
    return { active: false };
  }
}

async function sendBookingOtpFollowUp(email, details, bookingId, awaitingPayment) {
  if (!email || !process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD) return { sent: false };
  try {
    const { sendBookingFollowUpEmail } = require('../Model/mailer');
    await sendBookingFollowUpEmail(email, { ...details, bookingId, awaitingPayment });
    return { sent: true };
  } catch (err) {
    console.error('Booking reminder email failed:', err.message);
    return { sent: false };
  }
}

const CASH_PAYMENT_STATUSES = new Set(['verified', 'paid', 'succeeded']);

async function isDuplicateReferenceNo(db, ref, excludeBookingId = null) {
  const cleanRef = String(ref || '').trim();
  if (!cleanRef) return false;
  try {
    const [ledRows] = await db.query(
      excludeBookingId
        ? `SELECT booking_id FROM booking_payments
           WHERE LOWER(TRIM(reference_no)) = LOWER(TRIM(?)) AND status <> 'rejected' AND booking_id <> ?
           LIMIT 1`
        : `SELECT booking_id FROM booking_payments
           WHERE LOWER(TRIM(reference_no)) = LOWER(TRIM(?)) AND status <> 'rejected'
           LIMIT 1`,
      excludeBookingId ? [cleanRef, excludeBookingId] : [cleanRef]
    );
    if (ledRows.length) return true;
  } catch (err) {}
  try {
    const [bRows] = await db.query(
      excludeBookingId
        ? `SELECT id FROM Bookings
           WHERE LOWER(TRIM(gcashRef)) = LOWER(TRIM(?)) AND status <> 'cancelled' AND id <> ?
           LIMIT 1`
        : `SELECT id FROM Bookings
           WHERE LOWER(TRIM(gcashRef)) = LOWER(TRIM(?)) AND status <> 'cancelled'
           LIMIT 1`,
      excludeBookingId ? [cleanRef, excludeBookingId] : [cleanRef]
    );
    if (bRows.length) return true;
  } catch (err) {}
  return false;
}

async function insertPaymentLedgerEntry(db, entry) {
  try {
    const amt = Math.round((Number(entry.amount) || 0) * 100) / 100;
    if (!entry.bookingId || amt <= 0) return null;
    const status = String(entry.status || 'pending_review').toLowerCase();
    const [res] = await db.query(
      `INSERT INTO booking_payments
         (booking_id, amount, method, payment_kind, reference_no, receipt_url, status, notes, verified_by, verified_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.bookingId,
        amt,
        String(entry.method || 'gcash').slice(0, 30),
        String(entry.paymentKind || 'payment').slice(0, 30),
        entry.referenceNo ? String(entry.referenceNo).trim().slice(0, 80) : null,
        entry.receiptUrl || null,
        status,
        entry.notes ? String(entry.notes).trim().slice(0, 300) : null,
        entry.verifiedBy || null,
        status === 'verified' ? new Date() : null,
        entry.createdBy || null
      ]
    );
    return res.insertId || null;
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') throw err;
    return null;
  }
}

function computeBookingContractTotal(booking, pkg = null) {
  if (!booking) return 0;
  const basePax = pkg ? (Number(pkg.max_guests) || Number(pkg.min_guests) || 0) : 0;
  const guestsCount = Number(booking.guests) || 0;
  const addGuests = Math.max(0, Math.trunc(Number(booking.additional_guests) || 0));
  const pkgPrice = pkg ? Number(pkg.price) || 0 : 0;
  let pkgAmount = 0;
  if (pkgPrice > 0) {
    const customPax = (basePax > 0 && guestsCount > 0) ? guestsCount : null;
    const pricing = computePackageGuestPricing(pkgPrice, basePax, customPax, addGuests);
    pkgAmount = pricing.adjustedPkgPrice + pricing.addGuestsCost;
  } else {
    const due = Math.max(0, Number(booking.amountDue) || 0);
    pkgAmount = (booking.paymentOption === 'down' && due > 0) ? Math.round((due / 0.2) * 100) / 100 : due;
  }
  const addCost = Math.max(0, Number(booking.additional_cost) || 0);
  const transportFee = Math.max(0, Number(booking.transport_fee) || 0);
  const damageFee = Math.max(0, Number(booking.damage_fee_amount) || 0);
  return Math.round((pkgAmount + addCost + transportFee + damageFee) * 100) / 100;
}

function summarizeBookingLedger(booking, ledgerRows = [], pkg = null) {
  const rows = Array.isArray(ledgerRows) ? ledgerRows : [];
  const verifiedTotal = Math.round(
    rows
      .filter((p) => CASH_PAYMENT_STATUSES.has(String(p.status || '').toLowerCase()))
      .reduce((sum, p) => sum + (Number(p.amount) || 0), 0) * 100
  ) / 100;
  const pendingTotal = Math.round(
    rows
      .filter((p) => String(p.status || '').toLowerCase() === 'pending_review')
      .reduce((sum, p) => sum + (Number(p.amount) || 0), 0) * 100
  ) / 100;
  const contractTotal = computeBookingContractTotal(booking, pkg);
  const statusLower = String(booking?.status || '').toLowerCase();
  const amountDue = Math.max(0, Number(booking?.amountDue) || 0);
  let totalPaid = verifiedTotal;
  if (!rows.length) {
    if (statusLower === 'completed') {
      const damageFee = booking?.damage_fee_paid ? Math.max(0, Number(booking.damage_fee_amount) || 0) : 0;
      totalPaid = Math.round((Math.max(0, contractTotal - Math.max(0, Number(booking?.damage_fee_amount) || 0)) + damageFee) * 100) / 100;
    } else if (statusLower === 'confirmed' || String(booking?.paymentStatus || '').toLowerCase() === 'paid') {
      totalPaid = Math.round(amountDue * 100) / 100;
    }
  }
  const remainingBalance = statusLower === 'cancelled'
    ? 0
    : Math.max(0, Math.round((contractTotal - totalPaid) * 100) / 100);
  return {
    contractTotal,
    payments: rows,
    totalPaid,
    pendingPayments: pendingTotal,
    remainingBalance
  };
}

// Rejects a guest count above the package limit (a limit of 0 means no package-specific limit, but 150 max catering capacity still applies).
async function guestLimitError(packageName, guests) {
  const count = Number(guests);
  if (!Number.isFinite(count) || count < 0) return 'Enter a valid number of guests.';
  if (count > MAX_CATERING_PAX) return `Maximum catering capacity is ${MAX_CATERING_PAX} persons.`;
  const [rows] = await pool.query('SELECT name, max_guests FROM Packages WHERE name = ? LIMIT 1', [packageName]);
  const max = rows.length ? Number(rows[0].max_guests) : 0;
  if (max > 0 && count > max) return `The ${rows[0].name} allows a maximum of ${max} guests.`;
  return null;
}

exports.createPaymentIntent = async (req, res) => {
  try {
    const { clientName, address, eventType, package: eventPackage, eventDate, phone, email, guests, notes } = req.body;
    if (!clientName || !address || !eventType || !eventPackage || !eventDate || !phone) {
      return res.status(400).json({ error: 'All required fields must be filled in.' });
    }

    // Fetch Stripe product price for reservation fee
    const productId = 'prod_UYIjt3ddPNgUbH';
    // Get price object for the product
    const prices = await stripe.prices.list({ product: productId, active: true, limit: 1 });
    if (!prices.data.length) {
      return res.status(400).json({ error: 'Stripe product price not found.' });
    }
    const priceObj = prices.data[0];
    const amountCentavos = priceObj.unit_amount;
    const reservationFee = amountCentavos / 100;

    // Insert booking with paymentStatus = 'unpaid' (not yet confirmed)
    const [result] = await pool.query(
      `INSERT INTO Bookings (clientName, address, eventType, package, eventDate, phone, email, guests, status, notes, paymentStatus, downPaymentAmount)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, 'unpaid', ?)`,
      [clientName, address, eventType, eventPackage, eventDate, phone, email || null, guests || 0, notes || null, reservationFee]
    );
    const bookingId = result.insertId;

    // Create Stripe PaymentIntent for reservation fee
    const paymentIntent = await stripe.paymentIntents.create({
      amount:   amountCentavos,
      currency: priceObj.currency,
      metadata: {
        bookingId: String(bookingId),
        package: eventPackage,
        productId,
        paymentType: 'reservation'
      }
    });

    res.json({ clientSecret: paymentIntent.client_secret, bookingId, amount: reservationFee });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.confirmPayment = async (req, res) => {
  try {
    const { bookingId, paymentIntentId } = req.body;
    if (!bookingId || !paymentIntentId) {
      return res.status(400).json({ error: 'bookingId and paymentIntentId are required.' });
    }

    // Verify payment status with Stripe server-side
    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (paymentIntent.status !== 'succeeded') {
      return res.status(400).json({ error: 'Payment has not succeeded yet.' });
    }

    // Confirm the booking in the DB
    await pool.query(
      "UPDATE Bookings SET paymentStatus = 'paid', stripePaymentIntentId = ? WHERE id = ?",
      [paymentIntentId, bookingId]
    );
    const paidAmt = paymentIntent && Number(paymentIntent.amount) > 0
      ? Math.round((Number(paymentIntent.amount) / 100) * 100) / 100
      : 0;
    if (paidAmt > 0 && !(await isDuplicateReferenceNo(pool, paymentIntentId))) {
      await insertPaymentLedgerEntry(pool, {
        bookingId: Number(bookingId),
        amount: paidAmt,
        method: 'stripe',
        paymentKind: 'down_payment',
        referenceNo: paymentIntentId,
        status: 'verified',
        notes: 'Stripe payment confirmed',
        verifiedBy: req.user?.username || 'stripe',
        createdBy: req.user?.username || 'customer'
      });
    }

    res.json({ message: 'Payment confirmed.', bookingId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// Customer bookings without payment proof are cancelled once the 24-hour window ends.
async function expireUnpaidBookings() {
  const [result] = await pool.query(
    `UPDATE Bookings SET status = 'cancelled'
     WHERE status = 'pending' AND paymentOption IS NOT NULL AND paymentProof IS NULL
       AND paymentDeadline IS NOT NULL AND paymentDeadline < NOW()`
  );
  return result.affectedRows;
}
exports.expireUnpaidBookings = expireUnpaidBookings;

function validTime(value) {
  if (typeof parseBusinessTime === 'function') {
    const parsed = parseBusinessTime(value);
    if (parsed) return `${parsed}:00`;
  }
  const m = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/.exec(String(value || '').trim());
  return m ? `${m[1]}:${m[2]}:00` : null;
}

exports.validateAddress = async (req, res) => {
  const rawDist = req.body?.distanceKm;
  if (rawDist !== undefined && rawDist !== null && String(rawDist).trim() !== '' && (!Number.isFinite(Number(rawDist)) || Number(rawDist) < 0)) {
    return res.status(400).json({ valid: false, message: 'Enter a valid non-negative distance in kilometers.' });
  }
  const check = validatePhilippineAddress(req.body?.address, {
    lat: req.body?.venueLat,
    lng: req.body?.venueLng
  });
  if (!check || !check.valid) return res.json(check);
  const feeMeta = typeof resolveAddressWithMaps === 'function'
    ? await resolveAddressWithMaps(req.body?.address, req.body?.distanceKm, {
        enforceFloor: true,
        lat: req.body?.venueLat,
        lng: req.body?.venueLng,
        preferPinCoords: true
      })
    : resolveTransportMeta(req.body?.address, req.body?.distanceKm, true);
  res.json(feeMeta ? { ...check, ...feeMeta } : check);
};

exports.getCalendarBookings = async (req, res) => {
  try {
    await expireUnpaidBookings();
    const [rows] = await pool.query(
      "SELECT id, eventType, guests, eventDate, eventTime, status, requestType, requestDecision FROM Bookings WHERE COALESCE(is_archived, 0) = 0 ORDER BY id DESC"
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getAllBookings = async (req, res) => {
  try {
    await expireUnpaidBookings();
    const isCustomer = req.user?.role === 'customer';
    const customerEmail = isCustomer ? String(req.user.username || '').trim().toLowerCase() : '';
    const [rows] = isCustomer
      ? await pool.query(
          "SELECT *, GREATEST(TIMESTAMPDIFF(SECOND, NOW(), paymentDeadline), 0) AS paymentSecondsLeft FROM Bookings WHERE LOWER(email) = ? ORDER BY id DESC",
          [customerEmail]
        )
      : await pool.query(
          "SELECT *, GREATEST(TIMESTAMPDIFF(SECOND, NOW(), paymentDeadline), 0) AS paymentSecondsLeft FROM Bookings ORDER BY id DESC"
        );
    const teamByBooking = new Map();
    try {
      const [teamRows] = await pool.query(
        `SELECT a.booking_id, e.id, e.name, e.job_role
         FROM booking_employee_assignments a
         JOIN employees e ON e.id = a.employee_id
         ORDER BY e.name ASC`
      );
      teamRows.forEach((t) => {
        if (!teamByBooking.has(t.booking_id)) teamByBooking.set(t.booking_id, []);
        teamByBooking.get(t.booking_id).push({ id: t.id, name: t.name, job_role: t.job_role });
      });
    } catch (teamErr) {
      // Assignments table may be absent in stripped unit-test mocks.
    }
    const deployedByBooking = new Map();
    try {
      const [depRows] = await pool.query(
        `SELECT bda.booking_id, bda.asset_id, bda.asset_name AS name, COALESCE(ca.unit, bda.unit) AS unit,
                COALESCE(ca.quantity, 0) AS current_stock, COALESCE(ca.retail_price, 0) AS retail_price,
                bda.qty_deployed, bda.qty_returned, bda.qty_damaged
         FROM booking_deployed_assets bda
         LEFT JOIN CateringAssets ca ON ca.id = bda.asset_id
         ORDER BY bda.id ASC`
      );
      depRows.forEach((d) => {
        if (!deployedByBooking.has(d.booking_id)) deployedByBooking.set(d.booking_id, []);
        deployedByBooking.get(d.booking_id).push({
          asset_id: d.asset_id,
          name: d.name,
          unit: d.unit || 'pcs',
          current_stock: Math.trunc(Number(d.current_stock) || 0),
          retail_price: Number(d.retail_price) || 0,
          qty_deployed: Math.trunc(Number(d.qty_deployed) || 0),
          qty_returned: Math.trunc(Number(d.qty_returned) || 0),
          qty_damaged: Math.trunc(Number(d.qty_damaged) || 0)
        });
      });
    } catch (depErr) {
      // Deployed assets table may be absent in stripped unit-test mocks.
    }
    const paymentsByBooking = new Map();
    try {
      const [payRows] = await pool.query('SELECT * FROM booking_payments ORDER BY paid_at ASC, id ASC');
      (payRows || []).forEach((p) => {
        if (!paymentsByBooking.has(p.booking_id)) paymentsByBooking.set(p.booking_id, []);
        paymentsByBooking.get(p.booking_id).push(p);
      });
    } catch (payErr) {}
    const pkgByName = new Map();
    try {
      const [pkgRows] = await pool.query('SELECT name, price, max_guests, min_guests FROM Packages ORDER BY id DESC');
      (pkgRows || []).forEach((p) => {
        const key = String(p.name || '').trim().toLowerCase();
        if (key && !pkgByName.has(key)) pkgByName.set(key, p);
      });
    } catch (pkgErr) {}
    res.json(rows.map((r) => {
      const pkg = pkgByName.get(String(r.package || '').trim().toLowerCase()) || null;
      const ledger = summarizeBookingLedger(r, paymentsByBooking.get(r.id) || [], pkg);
      return {
        ...r,
        ...ledger,
        assignedEmployees: teamByBooking.get(r.id) || [],
        deployedAssets: deployedByBooking.get(r.id) || []
      };
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.createBooking = async (req, res) => {
  try {
    if (req.internalBooking && req.user?.role === 'admin') {
      return res.status(403).json({ error: 'Administrator accounts can only review, accept, complete, or decline bookings.' });
    }
    const { clientName, address, eventType, package: eventPackage, eventDate, eventTime, phone, email, guests, additionalGuests, customPax, selectedMenus, selectedDesserts, notes, paymentOption, gcashRef, additionalRequest, additionalCost, distanceKm } = req.body;
    if (!clientName || !address || !eventType || !eventPackage || !eventDate || !phone) {
      return res.status(400).json({ error: "All fields are required" });
    }
    if (!isRealName(clientName)) {
      return res.status(400).json({ error: 'Enter a real full name (first and last name).' });
    }
    if (typeof isElevenDigitPhone === 'function' && !isElevenDigitPhone(phone)) {
      return res.status(400).json({ error: 'Phone number must start with 09, be 11 digits, and be a real mobile number.' });
    }
    const rawDist = distanceKm !== undefined && distanceKm !== null ? String(distanceKm).trim() : '';
    if (rawDist !== '' && (!Number.isFinite(Number(rawDist)) || Number(rawDist) < 0)) {
      return res.status(400).json({ error: 'Enter a valid non-negative distance in kilometers.' });
    }
    const addressCheck = validatePhilippineAddress(address, {
      lat: req.body?.venueLat,
      lng: req.body?.venueLng
    });
    if (!addressCheck.valid) return res.status(400).json({ error: addressCheck.message });
    if (email && !isValidEmail(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (!isValidIsoDate(eventDate)) return res.status(400).json({ error: 'Enter a valid event date (YYYY-MM-DD).' });
    const earliestDateStr = manilaDateStr(MIN_BOOKING_LEAD_DAYS);
    if (String(eventDate) < earliestDateStr) {
      return res.status(400).json({ error: `Bookings require at least ${MIN_BOOKING_LEAD_DAYS} days advance notice. The earliest available date is ${earliestDateStr}.` });
    }
    if (eventTime && !isWithinBusinessHours(eventTime)) {
      return res.status(400).json({ error: 'Event time must be within business hours (8:00 AM to 6:00 PM).' });
    }
    const hasCustomPaxInput = customPax !== undefined && customPax !== null && String(customPax).trim() !== '';
    if (hasCustomPaxInput && (!Number.isInteger(Number(customPax)) || Number(customPax) < 1 || Number(customPax) > MAX_CATERING_PAX)) {
      return res.status(400).json({ error: `Number of persons in event must be between 1 and ${MAX_CATERING_PAX}.` });
    }
    const rawAddGuestsProvided = additionalGuests !== undefined && additionalGuests !== null && String(additionalGuests).trim() !== '';
    if (rawAddGuestsProvided && (!Number.isInteger(Number(additionalGuests)) || Number(additionalGuests) < 0 || Number(additionalGuests) > MAX_CATERING_PAX)) {
      return res.status(400).json({ error: `Additional guests must be between 0 and ${MAX_CATERING_PAX}.` });
    }
    if (guests !== undefined && guests !== null && String(guests).trim() !== '' && Number(guests) > MAX_CATERING_PAX) {
      return res.status(400).json({ error: `Maximum catering capacity is ${MAX_CATERING_PAX} persons per booking.` });
    }
    const addGuestsCount = Math.max(0, Math.trunc(Number(additionalGuests) || 0));
    const hasExplicitAdditionalGuests = additionalGuests !== undefined && additionalGuests !== null;
    if (req.internalBooking && !hasExplicitAdditionalGuests && (!Number.isInteger(Number(guests)) || Number(guests) < 1)) {
      return res.status(400).json({ error: 'Enter a valid number of guests.' });
    }
    if (req.internalBooking && (!Number.isFinite(Number(additionalCost || 0)) || Number(additionalCost || 0) < 0)) {
      return res.status(400).json({ error: 'Enter a valid additional cost.' });
    }
    if (req.internalBooking && String(additionalRequest || '').length > 500) {
      return res.status(400).json({ error: 'Additional request must be at most 500 characters.' });
    }
    if (!hasExplicitAdditionalGuests) {
      const guestError = await guestLimitError(eventPackage, guests || 0);
      if (guestError) return res.status(400).json({ error: guestError });
    }

    // Multipart requests come from the customer form; admin JSON requests skip payment.
    let amountDue = null, proofPath = null, refValue = null, optionValue = null;
    let totalGuestsToStore = Number(guests) || addGuestsCount || 0;
    let effectiveAddGuestsToStore = addGuestsCount;
    let extraMenuCost = 0;
    let selectedMenusText = null;
    let multipartTransportMeta = null;
    if (req.is('multipart/form-data')) {
      const advisory = await readAdvisoryFlag();
      if (advisory.active) {
        return res.status(503).json({
          error: `${advisory.title}: Online booking submissions are temporarily unavailable. Please check the News & Advisories section or contact us directly.`
        });
      }
      if (req.body.termsAccepted !== 'true') {
        return res.status(400).json({ error: 'Please accept the Terms and Conditions before submitting your booking.' });
      }
      const [daySlots] = await pool.query(
        "SELECT COUNT(*) AS cnt FROM Bookings WHERE DATE(eventDate) = DATE(?) AND status = 'confirmed' AND COALESCE(is_archived, 0) = 0",
        [eventDate]
      );
      if (Number(daySlots[0]?.cnt || 0) >= MAX_EVENTS_PER_DAY) {
        return res.status(400).json({ error: `This date already has ${MAX_EVENTS_PER_DAY} confirmed events (daily maximum reached). Please select another date.` });
      }
      const slotTime = validTime(eventTime);
      if (slotTime) {
        const [timeClash] = await pool.query(
          "SELECT id FROM Bookings WHERE DATE(eventDate) = DATE(?) AND eventTime = ? AND status = 'confirmed' AND COALESCE(is_archived, 0) = 0 LIMIT 1",
          [eventDate, slotTime]
        );
        if (timeClash.length) {
          return res.status(400).json({ error: 'This date and time slot is already booked. Please choose another time.' });
        }
      }
      if (!isRealName(clientName)) {
        return res.status(400).json({ error: 'Please enter your real full name.' });
      }
      if (!['full', 'down'].includes(paymentOption)) {
        return res.status(400).json({ error: 'Please choose Full payment or Down payment.' });
      }
      // The receipt may be attached now or later; the reference number is optional.
      const hasRef = String(gcashRef || '').trim() !== '';
      if (hasRef && !/^[A-Za-z0-9]{8,20}$/.test(String(gcashRef).trim())) {
        return res.status(400).json({ error: 'Enter a valid GCash reference number.' });
      }
      if (hasRef && await isDuplicateReferenceNo(pool, gcashRef)) {
        return res.status(409).json({ error: 'This GCash reference number was already used on another booking or payment.' });
      }
      const [pkgRows] = await pool.query("SELECT id, name, price, min_guests, max_guests, COALESCE(main_course_limit, 0) AS main_course_limit, COALESCE(dessert_limit, 0) AS dessert_limit FROM Packages WHERE name = ? LIMIT 1", [eventPackage]);
      if (!pkgRows.length) return res.status(400).json({ error: 'Selected package not found.' });

      try {
        const missingPkgAssets = [];
        const [pkgAssetRows] = await pool.query(
          `SELECT ca.name, ca.quantity AS available_qty, COALESCE(ca.is_archived, 0) AS is_archived, pa.qty_required
           FROM PackageAssets pa
           JOIN CateringAssets ca ON ca.id = pa.asset_id
           WHERE pa.package_id = ?`,
          [pkgRows[0].id]
        );
        for (const a of pkgAssetRows || []) {
          const avail = Number(a.available_qty) || 0;
          const reqQty = Number(a.qty_required) || 0;
          if (Number(a.is_archived) === 1 || avail <= 0 || avail < reqQty) {
            missingPkgAssets.push(`${a.name} (available: ${avail}, needs ${reqQty})`);
          }
        }
        if (missingPkgAssets.length) {
          return res.status(400).json({
            error: `${pkgRows[0].name} is currently not available because required catering assets are insufficient: ${missingPkgAssets.join(', ')}. Please choose an available package.`
          });
        }
      } catch (pkgCheckErr) {}

      // Validate customer main course + dessert selections using each dish's 10 kg per dish price.
      const mainLimit = Math.max(0, Number(pkgRows[0].main_course_limit) || 0);
      const dessertLimit = Math.max(0, Number(pkgRows[0].dessert_limit) || 0);
      const pkgPax = Number(pkgRows[0].max_guests) || Number(pkgRows[0].min_guests) || 50;
      const paxScale = pkgPax > 0 ? (pkgPax / 50) : 1;
      const ingGuestPricing = computePackageGuestPricing(pkgRows[0].price, pkgPax, customPax, addGuestsCount);
      if (ingGuestPricing.totalGuests > MAX_CATERING_PAX) {
        return res.status(400).json({
          error: `Maximum catering capacity is ${MAX_CATERING_PAX} persons total (selected ${ingGuestPricing.totalGuests}). Please reduce the event pax or additional guests.`
        });
      }
      const ingPaxScale = (pkgPax > 0 && ingGuestPricing.totalGuests > 0)
        ? Math.round((ingGuestPricing.totalGuests / pkgPax) * 1000) / 1000
        : 1;
      const parseMenuArr = (rawVal) => {
        if (typeof rawVal === 'string' && rawVal.trim()) {
          try { const arr = JSON.parse(rawVal); if (Array.isArray(arr)) return arr; } catch (e) {}
          return rawVal.split(',').map((s) => s.trim()).filter(Boolean);
        }
        return Array.isArray(rawVal) ? rawVal : [];
      };
      const parsedMenus = parseMenuArr(selectedMenus);
      const parsedDesserts = parseMenuArr(selectedDesserts);
      let extraMenuSummary = '';
      let emailMenuSummary = '';
      try {
        const [dishRows] = await pool.query("SELECT id, name, category, COALESCE(price, 2000) AS price FROM Dishes WHERE COALESCE(is_archived, 0) = 0 ORDER BY category ASC, name ASC");
        const dishIdByName = new Map();
        const dishPriceByName = new Map();
        const validMainNames = new Set();
        const validDessertNames = new Set();
        const allDessertNames = [];
        for (const d of dishRows) {
          const p = Number(d.price) >= 0 ? Number(d.price) : 2000;
          dishIdByName.set(d.name, Number(d.id));
          dishPriceByName.set(d.name, p);
          if (String(d.category || '').toLowerCase() === 'dessert') {
            validDessertNames.add(d.name);
            allDessertNames.push(d.name);
          } else {
            validMainNames.add(d.name);
          }
        }
        const missingByDishId = new Map();
        try {
          const [ingRows] = await pool.query(
            `SELECT di.dish_id, di.qty_required, i.name, i.unit, i.quantity AS available_qty, COALESCE(i.is_archived, 0) AS is_archived
             FROM DishIngredients di
             JOIN Inventory i ON i.id = di.inventory_id`
          );
          for (const r of ingRows || []) {
            const avail = Number(r.available_qty) || 0;
            const rawReq = Number(r.qty_required) || 0;
            const scaledReq = rawReq * ingPaxScale;
            const reqQty = scaledReq > 0 ? Math.max(1, Math.ceil(Math.round(scaledReq * 1000) / 1000)) : 0;
            if (Number(r.is_archived) === 1 || avail <= 0 || avail < reqQty) {
              const did = Number(r.dish_id);
              if (!missingByDishId.has(did)) missingByDishId.set(did, []);
              missingByDishId.get(did).push(`${r.name} (available: ${avail}, needs ${reqQty})`);
            }
          }
        } catch (ingErr) {}
        const chosenMains = [];
        const seenMains = new Set();
        for (const rawName of parsedMenus) {
          const cleanName = String(rawName || '').trim();
          if (validMainNames.has(cleanName) && !seenMains.has(cleanName)) {
            const missing = missingByDishId.get(dishIdByName.get(cleanName)) || [];
            if (missing.length) {
              return res.status(400).json({ error: `${cleanName} is unavailable due to insufficient ingredients (${missing.join(', ')}). Please select another dish.` });
            }
            seenMains.add(cleanName);
            chosenMains.push(cleanName);
          }
        }
        if (mainLimit > 0 && validMainNames.size > 0 && chosenMains.length < Math.min(mainLimit, validMainNames.size)) {
          return res.status(400).json({ error: `Please select at least ${mainLimit} preferred main course(s) for ${pkgRows[0].name}.` });
        }

        let finalDesserts = allDessertNames.filter((name) => (missingByDishId.get(dishIdByName.get(name)) || []).length === 0);
        let extraDesserts = [];
        if (dessertLimit > 0 && validDessertNames.size > 0) {
          const chosenDesserts = [];
          const seenDesserts = new Set();
          for (const rawName of parsedDesserts) {
            const cleanName = String(rawName || '').trim();
            if (validDessertNames.has(cleanName) && !seenDesserts.has(cleanName)) {
              const missing = missingByDishId.get(dishIdByName.get(cleanName)) || [];
              if (missing.length) {
                return res.status(400).json({ error: `${cleanName} is unavailable due to insufficient ingredients (${missing.join(', ')}). Please select another dessert.` });
              }
              seenDesserts.add(cleanName);
              chosenDesserts.push(cleanName);
            }
          }
          if (chosenDesserts.length < Math.min(dessertLimit, validDessertNames.size)) {
            return res.status(400).json({ error: `Please select at least ${dessertLimit} dessert(s) for ${pkgRows[0].name}.` });
          }
          finalDesserts = chosenDesserts;
          extraDesserts = chosenDesserts.slice(dessertLimit);
        }

        const extraMains = mainLimit > 0 ? chosenMains.slice(mainLimit) : [];
        const extraItems = [...extraMains, ...extraDesserts].map((dishName) => {
          const baseDishPrice = dishPriceByName.has(dishName) ? dishPriceByName.get(dishName) : 2000;
          return { name: dishName, price: Math.round(baseDishPrice) };
        });
        extraMenuCost = extraItems.reduce((sum, item) => sum + item.price, 0);
        if (extraItems.length) {
          extraMenuSummary = `Extra menu (10 kg/dish): ${extraItems.map((it) => `${it.name} (+₱${it.price.toLocaleString('en-PH')})`).join(', ')}`;
        }
        const availMainNames = Array.from(validMainNames).filter((name) => (missingByDishId.get(dishIdByName.get(name)) || []).length === 0);
        const storedMains = mainLimit > 0 ? chosenMains : (chosenMains.length ? chosenMains : availMainNames);
        selectedMenusText = JSON.stringify({ main: storedMains, desserts: finalDesserts, extraCount: extraItems.length, extraItems, extraCost: extraMenuCost });
        emailMenuSummary = `Main: ${storedMains.join(', ')} | Desserts: ${finalDesserts.join(', ')}${extraMenuCost > 0 ? ` (Extra +₱${extraMenuCost.toLocaleString('en-PH')})` : ''}`;
      } catch (e) {}

      multipartTransportMeta = typeof resolveAddressWithMaps === 'function'
        ? await resolveAddressWithMaps(address, distanceKm, {
            enforceFloor: !req.internalBooking,
            lat: req.body?.venueLat,
            lng: req.body?.venueLng,
            preferPinCoords: true
          })
        : resolveTransportMeta(address, distanceKm, !req.internalBooking);
      const transportFee = multipartTransportMeta ? multipartTransportMeta.transportFee : 0;
      const basePax = Number(pkgRows[0].max_guests) || Number(pkgRows[0].min_guests) || 0;
      const guestPricing = computePackageGuestPricing(pkgRows[0].price, basePax, customPax, addGuestsCount);
      totalGuestsToStore = guestPricing.totalGuests || totalGuestsToStore;
      effectiveAddGuestsToStore = guestPricing.effectiveAddGuests;
      const price = guestPricing.adjustedPkgPrice + guestPricing.addGuestsCost + extraMenuCost + transportFee;
      amountDue = paymentOption === 'down' ? Math.round(price * 20) / 100 : price;
      optionValue = paymentOption;
      refValue = hasRef ? String(gcashRef).trim() : null;
      proofPath = req.file ? req.file.url : null;
      req._extraMenuSummary = extraMenuSummary;
      req._emailMenuSummary = emailMenuSummary;
    }

    const transportMeta = multipartTransportMeta || (typeof resolveAddressWithMaps === 'function'
      ? await resolveAddressWithMaps(address, distanceKm, {
          enforceFloor: !req.internalBooking,
          lat: req.body?.venueLat,
          lng: req.body?.venueLng,
          preferPinCoords: true
        })
      : resolveTransportMeta(address, distanceKm, !req.internalBooking));
    const awaitingPayment = Boolean(optionValue) && !proofPath;
    const deadlineSql = awaitingPayment ? 'DATE_ADD(NOW(), INTERVAL 24 HOUR)' : 'NULL';
    const [result] = await pool.query(
      `INSERT INTO Bookings (clientName, address, eventType, package, eventDate, eventTime, phone, email, guests, status, notes, paymentOption, amountDue, gcashRef, paymentProof, paymentDeadline, termsAcceptedAt, termsVersion, additional_request, additional_cost)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${deadlineSql}, ?, ?, ?, ?)`,
      [clientName, address, eventType, eventPackage, eventDate, validTime(eventTime), phone, email || null, totalGuestsToStore, "pending", notes || null, optionValue, amountDue, refValue, proofPath, optionValue ? new Date() : null, optionValue ? TERMS_VERSION : null, req.internalBooking ? String(additionalRequest || '') || null : (req._extraMenuSummary || (extraMenuCost > 0 ? `Extra menu selections (+₱${extraMenuCost.toLocaleString('en-PH')})` : null)), req.internalBooking ? Number(additionalCost || 0) : extraMenuCost]
    );
    if (effectiveAddGuestsToStore > 0) {
      try { await pool.query('UPDATE Bookings SET additional_guests = ? WHERE id = ?', [effectiveAddGuestsToStore, result.insertId]); } catch (e) {}
    }
    if (selectedMenusText) {
      try { await pool.query('UPDATE Bookings SET selected_menus = ? WHERE id = ?', [selectedMenusText, result.insertId]); } catch (e) {}
    }
    if (transportMeta) {
      try { await pool.query('UPDATE Bookings SET distance_km = ?, transport_fee = ? WHERE id = ?', [transportMeta.distanceKm, transportMeta.transportFee, result.insertId]); } catch (e) {}
    }
    if (optionValue && amountDue > 0 && (proofPath || refValue)) {
      await insertPaymentLedgerEntry(pool, {
        bookingId: result.insertId,
        amount: amountDue,
        method: refValue || proofPath ? 'gcash' : 'cash',
        paymentKind: optionValue === 'full' ? 'full' : 'down_payment',
        referenceNo: refValue,
        receiptUrl: proofPath,
        status: req.internalBooking ? 'verified' : 'pending_review',
        notes: `${optionValue === 'full' ? 'Full' : '20% Down'} payment submitted at booking`,
        verifiedBy: req.internalBooking ? (req.user?.username || 'system') : null,
        createdBy: email || req.user?.username || clientName
      });
    }
    if (optionValue) {
      await writeAudit({ username: email || clientName, role: 'customer' }, 'Submitted booking', 'bookings', result.insertId, `${eventType} on ${eventDate}, GCash ${optionValue} payment${awaitingPayment ? ' (awaiting payment, 24h)' : ''}`);
    }
    const followUp = await sendBookingOtpFollowUp(email, {
      clientName,
      address,
      eventType,
      packageName: eventPackage,
      eventDate,
      eventTime: validTime(eventTime) ? validTime(eventTime).slice(0, 5) : '',
      guests: totalGuestsToStore || guests || 0,
      paymentOption: optionValue,
      amountDue,
      distanceKm: transportMeta ? transportMeta.distanceKm : 0,
      transportFee: transportMeta ? transportMeta.transportFee : 0,
      menuSummary: req._emailMenuSummary || ''
    }, result.insertId, awaitingPayment);
    await notify('booking', 'New booking request', `${clientName} booked ${eventType} on ${eventDate}.`, ['admin', 'manager', 'staff'], 'bookings');
    res.status(201).json({
      message: "Booking created",
      bookingId: result.insertId,
      awaitingPayment,
      amountDue,
      distanceKm: transportMeta ? transportMeta.distanceKm : 0,
      transportFee: transportMeta ? transportMeta.transportFee : 0,
      followUpOtpSent: followUp.sent,
      bookingNotificationSent: followUp.sent
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// Customer sends payment proof for a booking that was created without it.
exports.submitPaymentProof = async (req, res) => {
  try {
    await expireUnpaidBookings();
    const [rows] = await pool.query('SELECT * FROM Bookings WHERE id = ?', [req.params.id]);
    const booking = rows[0];
    const tokenEmail = req.user?.role === 'customer' ? String(req.user.username || '').trim().toLowerCase() : '';
    const email = tokenEmail || String(req.body.email || '').trim().toLowerCase();
    if (!booking || !email || String(booking.email || '').trim().toLowerCase() !== email) {
      return res.status(req.user ? 403 : 404).json({ error: req.user ? 'Access denied for this booking.' : 'Booking not found.' });
    }
    if (booking.status !== 'pending') {
      return res.status(400).json({ error: booking.status === 'cancelled' ? 'This booking was cancelled because payment was not received within 24 hours.' : 'This booking is not awaiting payment.' });
    }
    if (booking.paymentProof) return res.status(400).json({ error: 'Payment proof was already submitted and is under review.' });
    const ref = String(req.body.gcashRef || '').trim();
    if (ref && !/^[A-Za-z0-9]{8,20}$/.test(ref)) return res.status(400).json({ error: 'Enter a valid GCash reference number.' });
    if (ref && await isDuplicateReferenceNo(pool, ref, booking.id)) {
      return res.status(409).json({ error: 'This GCash reference number was already used on another booking or payment.' });
    }
    if (!req.file) return res.status(400).json({ error: 'Please attach your payment receipt.' });

    let paymentOption = booking.paymentOption;
    let amountDue = booking.amountDue;
    if (!paymentOption) {
      const chosen = String(req.body.paymentOption || 'down').trim();
      if (!['full', 'down'].includes(chosen)) return res.status(400).json({ error: 'Choose Full payment or Down payment.' });
      paymentOption = chosen;
      const [pkgRows] = await pool.query('SELECT price FROM Packages WHERE name = ? LIMIT 1', [booking.package]);
      const price = pkgRows.length ? Number(pkgRows[0].price) : 0;
      amountDue = paymentOption === 'down' ? Math.round(price * 20) / 100 : price;
    }

    await pool.query('UPDATE Bookings SET paymentOption = ?, amountDue = ?, gcashRef = ?, paymentProof = ?, paymentDeadline = NULL WHERE id = ?', [paymentOption, amountDue, ref || null, req.file.url, booking.id]);
    await insertPaymentLedgerEntry(pool, {
      bookingId: booking.id,
      amount: amountDue,
      method: 'gcash',
      paymentKind: paymentOption === 'full' ? 'full' : 'down_payment',
      referenceNo: ref || null,
      receiptUrl: req.file.url,
      status: 'pending_review',
      notes: 'Customer submitted payment proof',
      createdBy: booking.email || email
    });
    await writeAudit({ username: booking.email, role: 'customer' }, 'Submitted payment receipt', 'bookings', booking.id, ref ? `GCash ref ${ref}` : 'Receipt attached');
    await notify('payment', 'Payment receipt submitted', `Booking #${booking.id} (${booking.clientName}) sent a payment receipt for review.`, ['admin', 'manager', 'staff'], 'bookings');
    res.json({ message: 'Payment proof submitted. Our staff will verify it shortly.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.uploadRefundReceipt = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Please attach the refund receipt image.' });
    const [rows] = await pool.query('SELECT id, clientName, status, email FROM Bookings WHERE id = ? LIMIT 1', [req.params.id]);
    const booking = rows[0];
    if (!booking) return res.status(404).json({ error: 'Booking not found.' });
    if (String(booking.status || '').toLowerCase() !== 'cancelled') {
      return res.status(400).json({ error: 'Refund receipts can only be uploaded for cancelled bookings.' });
    }
    await pool.query('UPDATE Bookings SET refund_receipt = ? WHERE id = ?', [req.file.url, booking.id]);
    await writeAudit(req.user, 'Uploaded refund receipt', 'bookings', booking.id, `Refund receipt uploaded for ${booking.clientName}`);
    await notify('payment', 'Refund receipt uploaded', `Refund receipt uploaded for cancelled booking #${booking.id} (${booking.clientName}).`, ['admin', 'manager', 'staff'], 'bookings');
    res.json({ message: 'Refund receipt uploaded and shared on the customer portal.', refund_receipt: req.file.url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// A valid note is at least 20 characters of real words, not keyboard mashing.
function validateNote(text) {
  const msg = 'Please write a valid note of at least 20 characters explaining your reason.';
  if (text.length < 20) return msg;
  const words = text.split(/\s+/).filter((w) => /[A-Za-z]{2,}/.test(w));
  if (words.length < 4) return msg + ' Use complete words.';
  if ((text.match(/[A-Za-z]/g) || []).length < 15) return msg;
  if (/(.)\1{4,}/.test(text)) return msg + ' Avoid repeated characters.';
  if (new Set(words.map((w) => w.toLowerCase())).size < 3) return msg + ' Avoid repeating the same word.';
  return null;
}

// Customer asks to cancel or reschedule; staff and managers see the reason on the bookings page.
exports.requestChange = async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM Bookings WHERE id = ?', [req.params.id]);
    const booking = rows[0];
    const tokenEmail = req.user?.role === 'customer' ? String(req.user.username || '').trim().toLowerCase() : '';
    const email = tokenEmail || String(req.body.email || '').trim().toLowerCase();
    if (!booking || !email || String(booking.email || '').trim().toLowerCase() !== email) {
      return res.status(req.user ? 403 : 404).json({ error: req.user ? 'Access denied for this booking.' : 'Booking not found.' });
    }
    if (!['pending', 'confirmed'].includes(booking.status)) {
      return res.status(400).json({ error: 'Only pending or confirmed bookings can be cancelled or rescheduled.' });
    }
    if (booking.requestType && !booking.requestHandled) {
      return res.status(400).json({ error: 'You already have a request waiting for staff. Please wait for their reply.' });
    }
    const type = String(req.body.type || '');
    if (!['cancel', 'reschedule'].includes(type)) return res.status(400).json({ error: 'Choose Cancel or Reschedule.' });
    const reason = String(req.body.reason || '').trim();
    const noteError = validateNote(reason);
    if (noteError) return res.status(400).json({ error: noteError });
    if (reason.length > 1000) return res.status(400).json({ error: 'Reason must be 1000 characters or fewer.' });

    let newDate = null;
    let newTime = null;
    if (type === 'reschedule') {
      const bookedDate = booking.eventDate instanceof Date
        ? `${booking.eventDate.getFullYear()}-${String(booking.eventDate.getMonth() + 1).padStart(2, '0')}-${String(booking.eventDate.getDate()).padStart(2, '0')}`
        : String(booking.eventDate || '').slice(0, 10);
      const todayStr = manilaDateStr(0);
      if (bookedDate && bookedDate <= todayStr) {
        return res.status(400).json({ error: 'Rescheduling is not available on the day of the event.' });
      }
      newTime = String(req.body.newTime || '').trim();
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(newTime) || (typeof isWithinBusinessHours === 'function' && !isWithinBusinessHours(newTime))) {
        return res.status(400).json({ error: 'Choose a valid new time within business hours (8:00 AM to 6:00 PM).' });
      }
      newDate = String(req.body.newDate || '').trim();
      if (!isValidIsoDate(newDate)) return res.status(400).json({ error: 'Choose your preferred new date.' });
      const earliestStr = manilaDateStr(MIN_BOOKING_LEAD_DAYS);
      if (newDate < earliestStr) return res.status(400).json({ error: `Bookings require at least ${MIN_BOOKING_LEAD_DAYS} days advance notice. The earliest valid new date is ${earliestStr}.` });
    }

    await pool.query(
      'UPDATE Bookings SET requestType = ?, requestReason = ?, requestNewDate = ?, requestNewTime = ?, requestAt = NOW(), requestHandled = 0, requestDecision = NULL, requestResponse = NULL WHERE id = ?',
      [type, reason, newDate, newTime, booking.id]
    );
    await writeAudit({ username: booking.email, role: 'customer' }, type === 'cancel' ? 'Requested cancellation' : 'Requested reschedule', 'bookings', booking.id, reason.slice(0, 200));
    await notify('request', type === 'cancel' ? 'Cancellation requested' : 'Reschedule requested', `Booking #${booking.id} (${booking.clientName}) needs a decision.`, ['admin', 'manager', 'staff'], 'bookings');
    res.json({ message: type === 'cancel' ? 'Your cancellation request was sent to our staff.' : 'Your reschedule request was sent to our staff.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// Deduct (direction = -1) or restore (direction = +1) Inventory ingredients (from chosen selected_menus or package recipes)
// and CateringAssets (when not overridden by explicit deployed assets).
async function adjustPackageStocks(conn, packageName, direction, bookingId = null, actor = null, options = {}) {
  const skipAssets = Boolean(options && options.skipAssets);
  let selectedNames = [];
  if (options && options.selectedMenus) {
    try {
      const parsed = typeof options.selectedMenus === 'string' ? JSON.parse(options.selectedMenus) : options.selectedMenus;
      if (parsed && typeof parsed === 'object') {
        selectedNames = [...(Array.isArray(parsed.main) ? parsed.main : []), ...(Array.isArray(parsed.desserts) ? parsed.desserts : [])]
          .map((s) => String(s || '').trim())
          .filter(Boolean);
      }
    } catch (e) {}
  }

  let invRows = [];
  if (selectedNames.length) {
    const uniqNames = [...new Set(selectedNames)];
    const placeholders = uniqNames.map(() => '?').join(',');
    try {
      const [selInvRows] = await conn.query(
        `SELECT di.inventory_id, i.name, i.quantity AS current_stock, SUM(di.qty_required) AS required_qty
         FROM Dishes d
         JOIN DishIngredients di ON di.dish_id = d.id
         JOIN Inventory i ON i.id = di.inventory_id
         WHERE d.name IN (${placeholders}) AND COALESCE(d.is_archived, 0) = 0
         GROUP BY di.inventory_id, i.name, i.quantity`,
        uniqNames
      );
      invRows = selInvRows || [];
    } catch (e) {
      invRows = [];
    }
  }

  const [pkgRows] = await conn.query(
    'SELECT id FROM Packages WHERE name = ? ORDER BY id DESC LIMIT 1',
    [packageName]
  );
  if (!pkgRows.length && !invRows.length) return { ok: true, changed: false, shortages: [] };
  const pkgId = pkgRows.length ? pkgRows[0].id : null;
  let basePax = Number(pkgRows[0]?.max_guests) || Number(pkgRows[0]?.min_guests) || 0;
  if (!basePax && pkgId) {
    try {
      const [paxRows] = await conn.query('SELECT max_guests, min_guests FROM Packages WHERE id = ? LIMIT 1', [pkgId]);
      if (paxRows.length) basePax = Number(paxRows[0].max_guests) || Number(paxRows[0].min_guests) || 0;
    } catch (e) {}
  }
  const bookingGuests = Math.max(0, Number(options && options.guests) || 0);
  const paxScale = (basePax > 0 && bookingGuests > 0)
    ? Math.round((bookingGuests / basePax) * 1000) / 1000
    : 1;

  if (!invRows.length && pkgId) {
    const [pkgInvRows] = await conn.query(
      `SELECT di.inventory_id, i.name, i.quantity AS current_stock, SUM(di.qty_required) AS required_qty
       FROM (SELECT DISTINCT dish_id FROM PackageDishes WHERE package_id = ?) pd
       JOIN DishIngredients di ON di.dish_id = pd.dish_id
       JOIN Inventory i ON i.id = di.inventory_id
       GROUP BY di.inventory_id, i.name, i.quantity`,
      [pkgId]
    );
    invRows = pkgInvRows || [];
  }

  let assetRows = [];
  if (!skipAssets && pkgId) {
    const [pkgAssetRows] = await conn.query(
      `SELECT pa.asset_id, a.name, a.quantity AS current_stock, CAST(SUM(pa.qty_required) AS SIGNED) AS required_qty
       FROM PackageAssets pa
       JOIN CateringAssets a ON a.id = pa.asset_id
       WHERE pa.package_id = ?
       GROUP BY pa.asset_id, a.name, a.quantity`,
      [pkgId]
    );
    assetRows = pkgAssetRows || [];
  }

  const scaledInvQty = (rawVal) => {
    const scaled = Math.max(0, Number(rawVal) || 0) * paxScale;
    return scaled > 0 ? Math.max(1, Math.ceil(Math.round(scaled * 1000) / 1000)) : 0;
  };

  const shortages = [];
  if (direction < 0) {
    for (const r of invRows) {
      const reqQty = scaledInvQty(r.required_qty);
      const avail = Math.trunc(Number(r.current_stock));
      if (avail < reqQty) shortages.push({ itemType: 'ingredient', ingredient: r.name, required: reqQty, available: avail, deficit: reqQty - Math.max(0, avail) });
    }
    for (const a of assetRows) {
      const reqQty = Math.trunc(Number(a.required_qty));
      const avail = Math.trunc(Number(a.current_stock));
      if (avail < reqQty) shortages.push({ itemType: 'asset', ingredient: a.name, required: reqQty, available: avail, deficit: reqQty - Math.max(0, avail) });
    }
  }

  for (const r of invRows) {
    const qty = scaledInvQty(r.required_qty);
    if (qty > 0) {
      const prev = Math.trunc(Number(r.current_stock) || 0);
      const deduct = direction < 0 ? Math.min(Math.max(0, prev), qty) : qty;
      const newQty = direction < 0 ? Math.max(0, prev - deduct) : prev + qty;
      const delta = newQty - prev;
      await conn.query('UPDATE Inventory SET quantity = ? WHERE id = ?', [newQty, r.inventory_id]);
      let lotNote = '';
      if (direction < 0 && deduct > 0) {
        const lots = await batchesHelper().consumeBatchesFEFO(conn, {
          inventoryId: r.inventory_id,
          qty: deduct,
          fallbackItem: { id: r.inventory_id, quantity: prev }
        });
        if (lots.length) {
          lotNote = ` [FEFO: ${lots.map((l) => `${l.batchCode || 'lot'}${l.expiryDate ? ' exp ' + l.expiryDate : ''} x${l.qtyTaken}`).join(', ')}]`;
        }
      } else if (direction > 0 && qty > 0) {
        await batchesHelper().restoreToBatches(conn, {
          inventoryId: r.inventory_id,
          qty,
          notes: `Restored from cancelled Booking #${bookingId || ''}`
        });
      }
      if (delta !== 0) {
        await recordBookingStockMovement(conn, {
          itemType: 'ingredient',
          itemId: r.inventory_id,
          itemName: r.name,
          changeQty: delta,
          previousQty: prev,
          newQty,
          reason: direction < 0
            ? `Booking #${bookingId || ''} confirmed${prev < qty ? ` (shortage: needed ${qty})` : ''}${lotNote}`
            : `Booking #${bookingId || ''} cancelled (stock restored)`,
          bookingId,
          actor
        });
      }
    }
  }
  for (const a of assetRows) {
    const qty = Math.trunc(Number(a.required_qty));
    if (qty > 0) {
      const prev = Math.trunc(Number(a.current_stock) || 0);
      const deduct = direction < 0 ? Math.min(Math.max(0, prev), qty) : qty;
      const newQty = direction < 0 ? Math.max(0, prev - deduct) : prev + qty;
      const delta = newQty - prev;
      await conn.query('UPDATE CateringAssets SET quantity = ? WHERE id = ?', [newQty, a.asset_id]);
      if (delta !== 0) {
        await recordBookingStockMovement(conn, {
          itemType: 'asset',
          itemId: a.asset_id,
          itemName: a.name,
          changeQty: delta,
          previousQty: prev,
          newQty,
          reason: direction < 0
            ? `Booking #${bookingId || ''} confirmed${prev < qty ? ` (shortage: needed ${qty})` : ''}`
            : `Booking #${bookingId || ''} cancelled (stock restored)`,
          bookingId,
          actor
        });
      }
    }
  }
  return { ok: true, changed: Boolean(invRows.length || assetRows.length), shortages };
}

exports.resolveRequest = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const decision = String(req.body.decision || '');
    if (!['approved', 'declined'].includes(decision)) return res.status(400).json({ error: 'Choose Approve or Decline.' });
    const response = String(req.body.response || '').trim().slice(0, 500);

    await conn.beginTransaction();
    const [rows] = await conn.query('SELECT * FROM Bookings WHERE id = ? AND requestType IS NOT NULL AND requestHandled = 0 FOR UPDATE', [req.params.id]);
    const booking = rows[0];
    if (!booking) {
      await conn.rollback();
      return res.status(404).json({ error: 'No open request found for this booking.' });
    }
    if (decision === 'declined' && booking.requestType === 'cancel') {
      await conn.rollback();
      return res.status(400).json({ error: 'Cancellation requests cannot be declined. Approve them to cancel and archive the booking.' });
    }
    let stockRestored = false;
    if (decision === 'approved' && booking.requestType === 'cancel') {
      if (booking.status === 'confirmed') {
        let depRows = [];
        try {
          const [dRows] = await conn.query('SELECT asset_id, asset_name, qty_deployed FROM booking_deployed_assets WHERE booking_id = ?', [booking.id]);
          if (Array.isArray(dRows)) depRows = dRows;
        } catch (e) {}
        const restored = await adjustPackageStocks(conn, booking.package, +1, booking.id, req.user?.username || 'system', { skipAssets: depRows.length > 0, selectedMenus: booking.selected_menus, guests: booking.guests });
        stockRestored = restored.changed || depRows.length > 0;
        for (const d of depRows) {
          const depQty = Math.max(0, Math.trunc(Number(d.qty_deployed) || 0));
          if (!depQty) continue;
          const [aRows] = await conn.query('SELECT id, quantity FROM CateringAssets WHERE id = ? LIMIT 1', [d.asset_id]);
          if (!aRows.length) continue;
          const prev = Math.trunc(Number(aRows[0].quantity) || 0);
          const newQty = prev + depQty;
          await conn.query('UPDATE CateringAssets SET quantity = ? WHERE id = ?', [newQty, aRows[0].id]);
          await recordBookingStockMovement(conn, {
            itemType: 'asset',
            itemId: aRows[0].id,
            itemName: d.asset_name,
            changeQty: depQty,
            previousQty: prev,
            newQty,
            reason: `Booking #${booking.id} cancelled (deployed assets restored)`,
            bookingId: booking.id,
            actor: req.user?.username || 'system'
          });
        }
      }
      try {
        await conn.query(
          "UPDATE booking_payments SET status = 'rejected', verified_by = ?, verified_at = NOW() WHERE booking_id = ? AND status = 'pending_review'",
          [req.user?.username || 'system', booking.id]
        );
      } catch (payErr) {}
      await conn.query("UPDATE Bookings SET status = 'cancelled', is_archived = 1, cancellationReason = COALESCE(NULLIF(cancellationReason, ''), ?) WHERE id = ?", [`Cancelled at customer request: ${booking.requestReason}`.slice(0, 500), booking.id]);
    }
    if (decision === 'approved' && booking.requestType === 'reschedule') {
      const [dayCnt] = await conn.query(
        "SELECT COUNT(*) AS cnt FROM Bookings WHERE DATE(eventDate) = DATE(?) AND status = 'confirmed' AND COALESCE(is_archived, 0) = 0 AND id <> ?",
        [booking.requestNewDate, booking.id]
      );
      if (Number(dayCnt[0]?.cnt || 0) >= MAX_EVENTS_PER_DAY) {
        await conn.rollback();
        return res.status(400).json({ error: `Cannot approve reschedule: ${booking.requestNewDate} already has ${MAX_EVENTS_PER_DAY} confirmed events.` });
      }
      if (booking.requestNewTime) {
        const [clash] = await conn.query(
          "SELECT id FROM Bookings WHERE DATE(eventDate) = DATE(?) AND eventTime = ? AND status = 'confirmed' AND COALESCE(is_archived, 0) = 0 AND id <> ? LIMIT 1",
          [booking.requestNewDate, booking.requestNewTime, booking.id]
        );
        if (clash.length) {
          await conn.rollback();
          return res.status(400).json({ error: 'Cannot approve reschedule: another confirmed booking already uses that date and time slot.' });
        }
      }
      await conn.query('UPDATE Bookings SET eventDate = ?, eventTime = ? WHERE id = ?', [booking.requestNewDate, booking.requestNewTime, booking.id]);
    }
    await conn.query('UPDATE Bookings SET requestHandled = 1, requestDecision = ?, requestResponse = ? WHERE id = ?', [decision, response || null, booking.id]);
    await conn.commit();

    await notify('approval', `Request ${decision}`, `The ${booking.requestType} request for booking #${booking.id} was ${decision} by ${req.user.username}.`, ['admin', 'manager', 'staff'], 'bookings');
    res.json({ message: `Request ${decision}.`, stockRestored });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

exports.getBookingById = async (req, res) => {
  try {
    const [rows] = await pool.query("SELECT * FROM Bookings WHERE id = ?", [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ error: "Booking not found" });
    if (req.user?.role === 'customer' && String(rows[0].email || '').trim().toLowerCase() !== String(req.user.username || '').trim().toLowerCase()) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    const booking = rows[0];
    let payRows = [];
    try {
      const [led] = await pool.query('SELECT * FROM booking_payments WHERE booking_id = ? ORDER BY paid_at ASC, id ASC', [booking.id]);
      payRows = led || [];
    } catch (e) {}
    let pkg = null;
    try {
      const [pkgRows] = await pool.query('SELECT name, price, max_guests, min_guests FROM Packages WHERE name = ? ORDER BY id DESC LIMIT 1', [booking.package || '']);
      if (pkgRows.length) pkg = pkgRows[0];
    } catch (e) {}
    const ledger = summarizeBookingLedger(booking, payRows, pkg);
    res.json({ ...booking, ...ledger });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getBookingAssets = async (req, res) => {
  try {
    const [bRows] = await pool.query('SELECT id, package, status FROM Bookings WHERE id = ? LIMIT 1', [req.params.id]);
    if (!bRows.length) return res.status(404).json({ error: 'Booking not found' });
    const b = bRows[0];
    let assets = [];
    try {
      const [deployedRows] = await pool.query(
        `SELECT bda.asset_id, bda.asset_name AS name, COALESCE(ca.unit, bda.unit) AS unit,
                COALESCE(ca.quantity, 0) AS current_stock, COALESCE(ca.damaged_qty, 0) AS damaged_qty,
                COALESCE(ca.retail_price, 0) AS retail_price,
                bda.qty_deployed AS qty_required, bda.qty_returned, bda.qty_damaged
         FROM booking_deployed_assets bda
         LEFT JOIN CateringAssets ca ON ca.id = bda.asset_id
         WHERE bda.booking_id = ?
         ORDER BY bda.id ASC`,
        [b.id]
      );
      if (deployedRows.length) assets = deployedRows;
    } catch (e) {}
    if (!assets.length && b.package) {
      const [pkgRows] = await pool.query('SELECT id FROM Packages WHERE name = ? ORDER BY id DESC LIMIT 1', [b.package]);
      if (pkgRows.length) {
        const [aRows] = await pool.query(
          `SELECT pa.asset_id, a.name, a.unit, a.quantity AS current_stock, COALESCE(a.damaged_qty, 0) AS damaged_qty,
                  COALESCE(a.retail_price, 0) AS retail_price,
                  CAST(SUM(pa.qty_required) AS SIGNED) AS qty_required
           FROM PackageAssets pa
           JOIN CateringAssets a ON a.id = pa.asset_id
           WHERE pa.package_id = ?
           GROUP BY pa.asset_id, a.name, a.unit, a.quantity, a.damaged_qty, a.retail_price`,
          [pkgRows[0].id]
        );
        assets = aRows;
      }
    }
    res.json({ bookingId: b.id, package: b.package, status: b.status, assets });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.setBookingAssets = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    if (req.user?.role === 'admin') {
      return res.status(403).json({ error: 'Only Managers can assign or deploy catering assets to bookings.' });
    }
    const deployedInput = Array.isArray(req.body?.deployedAssets) ? req.body.deployedAssets : [];
    await conn.beginTransaction();
    const [bRows] = await conn.query('SELECT id, status FROM Bookings WHERE id = ? FOR UPDATE', [req.params.id]);
    if (!bRows.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'Booking not found' });
    }
    const b = bRows[0];
    const st = String(b.status || '').toLowerCase();
    if (!['pending', 'confirmed'].includes(st)) {
      await conn.rollback();
      return res.status(400).json({ error: 'Assets can only be updated for Pending or Confirmed bookings.' });
    }

    const oldMap = new Map();
    const [existingRows] = await conn.query(
      'SELECT asset_id, asset_name, unit, qty_deployed FROM booking_deployed_assets WHERE booking_id = ?',
      [b.id]
    );
    for (const row of existingRows || []) {
      oldMap.set(Number(row.asset_id), Math.trunc(Number(row.qty_deployed) || 0));
    }

    const newMap = new Map();
    for (const item of deployedInput) {
      const aid = Number(item?.asset_id);
      const qty = Math.max(0, Math.trunc(Number(item?.qty_deployed) || 0));
      if (aid > 0 && qty > 0) newMap.set(aid, qty);
    }

    await conn.query('DELETE FROM booking_deployed_assets WHERE booking_id = ?', [b.id]);

    const affectedIds = new Set([...oldMap.keys(), ...newMap.keys()]);
    const savedAssets = [];
    for (const aid of affectedIds) {
      const prevDeployed = oldMap.get(aid) || 0;
      const nextDeployed = newMap.get(aid) || 0;
      const [aRows] = await conn.query('SELECT id, name, unit, quantity, COALESCE(retail_price, 0) AS retail_price FROM CateringAssets WHERE id = ? LIMIT 1', [aid]);
      if (!aRows.length) continue;
      const a = aRows[0];
      let stockAfter = Math.trunc(Number(a.quantity) || 0);
      if (st === 'confirmed' && prevDeployed !== nextDeployed) {
        const diff = nextDeployed - prevDeployed; // positive = deploy more (deduct); negative = return unused (restore)
        const nextStock = diff > 0 ? Math.max(0, stockAfter - Math.min(stockAfter, diff)) : (stockAfter + Math.abs(diff));
        const delta = nextStock - stockAfter;
        await conn.query('UPDATE CateringAssets SET quantity = ? WHERE id = ?', [nextStock, a.id]);
        stockAfter = nextStock;
        if (delta !== 0) {
          await recordBookingStockMovement(conn, {
            itemType: 'asset',
            itemId: a.id,
            itemName: a.name,
            changeQty: delta,
            previousQty: Math.trunc(Number(a.quantity) || 0),
            newQty: nextStock,
            reason: `Booking #${b.id} assets updated by Manager (${nextDeployed} ${a.unit || 'pcs'} deployed)`,
            bookingId: b.id,
            actor: req.user?.username || 'manager'
          });
        }
      }
      if (nextDeployed > 0) {
        await conn.query(
          `INSERT INTO booking_deployed_assets (booking_id, asset_id, asset_name, unit, qty_deployed, qty_returned, qty_damaged)
           VALUES (?, ?, ?, ?, ?, 0, 0)`,
          [b.id, a.id, a.name, a.unit || 'pcs', nextDeployed]
        );
        savedAssets.push({
          asset_id: a.id,
          name: a.name,
          unit: a.unit || 'pcs',
          qty_deployed: nextDeployed,
          current_stock: stockAfter,
          retail_price: Number(a.retail_price) || 0
        });
      }
    }
    await conn.commit();
    await writeAudit(req.user, 'Updated booking deployed assets', 'bookings', b.id, `${savedAssets.length} asset(s) configured by Manager`);
    res.json({ message: 'Booking deployed assets saved.', assets: savedAssets });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

exports.updateBookingStatus = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const { status } = req.body;
    const cancellationReason = typeof req.body.cancellationReason === 'string'
      ? req.body.cancellationReason.trim()
      : '';
    const validStatuses = ["pending", "confirmed", "completed", "cancelled"];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: "Invalid status. Use: pending, confirmed, completed, or cancelled" });
    }
    if (status === 'cancelled' && !cancellationReason) {
      return res.status(400).json({ error: 'A reason is required when cancelling a booking.' });
    }
    if (cancellationReason.length > 500) {
      return res.status(400).json({ error: 'Cancellation reason must be 500 characters or fewer.' });
    }

    await conn.beginTransaction();

    const [bookingRows] = await conn.query(
      "SELECT id, package, status, eventDate, eventTime, guests, paymentOption, paymentProof, selected_menus, amountDue, gcashRef, manager_confirmed, manager_confirmed_by, manager_confirmed_at, admin_decision, admin_decision_by, admin_decision_at FROM Bookings WHERE id = ? FOR UPDATE",
      [req.params.id]
    );
    if (!bookingRows.length) {
      await conn.rollback();
      return res.status(404).json({ error: "Booking not found" });
    }

    const booking = bookingRows[0];
    const actorRole = String(req.user?.role || '').toLowerCase();
    const actorName = req.user?.username || 'system';
    const requestedAdminDecision = typeof req.body.adminDecision === 'string'
      ? req.body.adminDecision.trim().toLowerCase()
      : '';

    if (booking.status === 'completed' && status !== 'completed') {
      await conn.rollback();
      return res.status(400).json({ error: 'Completed bookings cannot change status.' });
    }
    if (booking.status === 'cancelled' && status !== 'cancelled') {
      await conn.rollback();
      return res.status(400).json({ error: 'Cancelled bookings cannot be reopened.' });
    }
    const isTransitionToConfirmed = status === 'confirmed' && booking.status !== 'confirmed';
    const isConfirmedCancelled = booking.status === 'confirmed' && status === 'cancelled';
    const isTransitionToCompleted = status === 'completed' && booking.status !== 'completed';
    const isManagerConfirming = isTransitionToConfirmed && actorRole !== 'admin';
    const isAdminConfirmingDirectly = isTransitionToConfirmed && actorRole === 'admin';
    const isAdminAccepting = actorRole === 'admin' && status === 'confirmed';
    const isAdminDeclining = actorRole === 'admin' && status === 'cancelled' && (requestedAdminDecision === 'declined' || !booking.admin_decision || booking.admin_decision === 'pending');
    let stockShortages = [];
    let returnedAssetsSummary = [];
    let deployedAssetsSummary = [];

    let damageFeeAmount = Math.max(0, Math.round((Number(req.body.damageFee) || 0) * 100) / 100);
    const damageFeePaid = Boolean(req.body.damageFeePaid);
    const conflictNotes = typeof req.body.conflictNotes === 'string'
      ? req.body.conflictNotes.trim().slice(0, 500)
      : '';
    const damagedInput = Array.isArray(req.body.damagedAssets) ? req.body.damagedAssets : [];
    const dmgByAssetId = new Map();
    damagedInput.forEach((d) => {
      const aid = Number(d?.asset_id);
      const qty = Math.max(0, Math.trunc(Number(d?.damaged_qty) || 0));
      if (aid > 0) dmgByAssetId.set(aid, qty);
    });

    if (isTransitionToConfirmed) {
      const [dayCountRows] = await conn.query(
        "SELECT COUNT(*) AS cnt FROM Bookings WHERE DATE(eventDate) = DATE(?) AND status = 'confirmed' AND COALESCE(is_archived, 0) = 0 AND id <> ?",
        [booking.eventDate, booking.id]
      );
      if (Number(dayCountRows[0]?.cnt || 0) >= MAX_EVENTS_PER_DAY) {
        await conn.rollback();
        return res.status(400).json({ error: `This date already has ${MAX_EVENTS_PER_DAY} confirmed events (daily maximum reached).` });
      }
      if (booking.eventTime) {
        const [clashRows] = await conn.query(
          "SELECT id FROM Bookings WHERE DATE(eventDate) = DATE(?) AND eventTime = ? AND status = 'confirmed' AND COALESCE(is_archived, 0) = 0 AND id <> ? LIMIT 1",
          [booking.eventDate, booking.eventTime, booking.id]
        );
        if (clashRows.length) {
          await conn.rollback();
          return res.status(400).json({ error: 'Another confirmed booking already uses this date and time slot.' });
        }
      }
      const deployedInput = Array.isArray(req.body.deployedAssets) ? req.body.deployedAssets : null;
      if (deployedInput && deployedInput.length) {
        // Deduct ingredients via selected/package recipes, then deploy chosen catering assets (without double-deducting PackageAssets).
        const check = await adjustPackageStocks(conn, booking.package, -1, booking.id, req.user?.username || 'system', { skipAssets: true, selectedMenus: booking.selected_menus, guests: booking.guests });
        stockShortages = check.shortages || [];
        try { await conn.query('DELETE FROM booking_deployed_assets WHERE booking_id = ?', [booking.id]); } catch (e) {}
        for (const item of deployedInput) {
          const aid = Number(item?.asset_id);
          const deployQty = Math.max(0, Math.trunc(Number(item?.qty_deployed) || 0));
          if (!aid || deployQty <= 0) continue;
          const [aRows] = await conn.query('SELECT id, name, unit, quantity FROM CateringAssets WHERE id = ? LIMIT 1', [aid]);
          if (!aRows.length) continue;
          const assetRow = aRows[0];
          const prev = Math.trunc(Number(assetRow.quantity) || 0);
          const deduct = Math.min(prev, deployQty);
          const newQty = Math.max(0, prev - deduct);
          if (prev < deployQty) {
            stockShortages.push({ itemType: 'asset', ingredient: assetRow.name, required: deployQty, available: prev, deficit: deployQty - prev });
          }
          await conn.query('UPDATE CateringAssets SET quantity = ? WHERE id = ?', [newQty, assetRow.id]);
          deployedAssetsSummary.push({
            asset_id: assetRow.id,
            name: assetRow.name,
            unit: assetRow.unit || 'pcs',
            qty_deployed: deployQty,
            current_stock: newQty
          });
          try {
            await conn.query(
              `INSERT INTO booking_deployed_assets (booking_id, asset_id, asset_name, unit, qty_deployed, qty_returned, qty_damaged)
               VALUES (?, ?, ?, ?, ?, 0, 0)
               ON CONFLICT (booking_id, asset_id) DO UPDATE SET qty_deployed = EXCLUDED.qty_deployed, updated_at = NOW()`,
              [booking.id, assetRow.id, assetRow.name, assetRow.unit || 'pcs', deployQty]
            );
          } catch (e) {}
          if (deduct > 0) {
            await recordBookingStockMovement(conn, {
              itemType: 'asset',
              itemId: assetRow.id,
              itemName: assetRow.name,
              changeQty: -deduct,
              previousQty: prev,
              newQty,
              reason: `Booking #${booking.id} confirmed (${deployQty} ${assetRow.unit || 'pcs'} deployed for event)`,
              bookingId: booking.id,
              actor: req.user?.username || 'system'
            });
          }
        }
      } else {
        let stagedAssets = [];
        try {
          const [stagedRows] = await conn.query(
            'SELECT asset_id, asset_name, unit, qty_deployed FROM booking_deployed_assets WHERE booking_id = ?',
            [booking.id]
          );
          if (Array.isArray(stagedRows)) stagedAssets = stagedRows;
        } catch (e) {}

        // Only deduct PackageAssets when Manager has NOT pre-staged assets for this booking.
        const check = await adjustPackageStocks(conn, booking.package, -1, booking.id, req.user?.username || 'system', { skipAssets: stagedAssets.length > 0, selectedMenus: booking.selected_menus, guests: booking.guests });
        stockShortages = check.shortages || [];

        for (const stAsset of stagedAssets) {
          const aid = Number(stAsset.asset_id);
          const deployQty = Math.max(0, Math.trunc(Number(stAsset.qty_deployed) || 0));
          if (!aid || deployQty <= 0) continue;
          const [aRows] = await conn.query('SELECT id, name, unit, quantity FROM CateringAssets WHERE id = ? LIMIT 1', [aid]);
          if (!aRows.length) continue;
          const assetRow = aRows[0];
          const prev = Math.trunc(Number(assetRow.quantity) || 0);
          const deduct = Math.min(prev, deployQty);
          const newQty = Math.max(0, prev - deduct);
          if (prev < deployQty) {
            stockShortages.push({ itemType: 'asset', ingredient: assetRow.name, required: deployQty, available: prev, deficit: deployQty - prev });
          }
          await conn.query('UPDATE CateringAssets SET quantity = ? WHERE id = ?', [newQty, assetRow.id]);
          deployedAssetsSummary.push({
            asset_id: assetRow.id,
            name: assetRow.name,
            unit: assetRow.unit || 'pcs',
            qty_deployed: deployQty,
            current_stock: newQty
          });
          if (deduct > 0) {
            await recordBookingStockMovement(conn, {
              itemType: 'asset',
              itemId: assetRow.id,
              itemName: assetRow.name,
              changeQty: -deduct,
              previousQty: prev,
              newQty,
              reason: `Booking #${booking.id} accepted (${deployQty} ${assetRow.unit || 'pcs'} deployed for event)`,
              bookingId: booking.id,
              actor: req.user?.username || 'system'
            });
          }
        }
      }
    } else if (isConfirmedCancelled) {
      let depRows = [];
      try {
        const [dRows] = await conn.query('SELECT asset_id, asset_name, qty_deployed FROM booking_deployed_assets WHERE booking_id = ?', [booking.id]);
        if (Array.isArray(dRows)) depRows = dRows;
      } catch (e) {}
      await adjustPackageStocks(conn, booking.package, +1, booking.id, req.user?.username || 'system', { skipAssets: depRows.length > 0, selectedMenus: booking.selected_menus, guests: booking.guests });
      for (const d of depRows) {
        const depQty = Math.max(0, Math.trunc(Number(d.qty_deployed) || 0));
        if (!depQty) continue;
        const [aRows] = await conn.query('SELECT id, quantity FROM CateringAssets WHERE id = ? LIMIT 1', [d.asset_id]);
        if (!aRows.length) continue;
        const prev = Math.trunc(Number(aRows[0].quantity) || 0);
        const newQty = prev + depQty;
        await conn.query('UPDATE CateringAssets SET quantity = ? WHERE id = ?', [newQty, aRows[0].id]);
        await recordBookingStockMovement(conn, {
          itemType: 'asset',
          itemId: aRows[0].id,
          itemName: d.asset_name,
          changeQty: depQty,
          previousQty: prev,
          newQty,
          reason: `Booking #${booking.id} cancelled (deployed assets restored)`,
          bookingId: booking.id,
          actor: req.user?.username || 'system'
        });
      }
    } else if (isTransitionToCompleted) {
      // Return undamaged deployed (or package) assets back to CateringAssets; damaged ones stay out of usable inventory.
      const wasConfirmed = booking.status === 'confirmed';
      let eventAssetRows = [];
      try {
        const [depRows] = await conn.query(
          `SELECT bda.asset_id, bda.asset_name AS name, COALESCE(ca.quantity, 0) AS current_stock,
                  COALESCE(ca.damaged_qty, 0) AS damaged_qty, COALESCE(ca.retail_price, 0) AS retail_price,
                  bda.qty_deployed AS required_qty, 1 AS from_deployed
           FROM booking_deployed_assets bda
           JOIN CateringAssets ca ON ca.id = bda.asset_id
           WHERE bda.booking_id = ?`,
          [booking.id]
        );
        if (depRows.length) eventAssetRows = depRows;
      } catch (e) {}
      if (!eventAssetRows.length) {
        const [pkgRows] = await conn.query(
          'SELECT id FROM Packages WHERE name = ? ORDER BY id DESC LIMIT 1',
          [booking.package || '']
        );
        if (pkgRows.length) {
          const [pkgAssetRows] = await conn.query(
            `SELECT pa.asset_id, a.name, a.quantity AS current_stock, COALESCE(a.damaged_qty, 0) AS damaged_qty,
                    COALESCE(a.retail_price, 0) AS retail_price, CAST(SUM(pa.qty_required) AS SIGNED) AS required_qty, 0 AS from_deployed
             FROM PackageAssets pa
             JOIN CateringAssets a ON a.id = pa.asset_id
             WHERE pa.package_id = ?
             GROUP BY pa.asset_id, a.name, a.quantity, a.damaged_qty, a.retail_price`,
            [pkgRows[0].id]
          );
          eventAssetRows = pkgAssetRows;
        }
      }
      let computedAutoFee = 0;
      for (const a of eventAssetRows) {
        const usedQty = Math.max(0, Math.trunc(Number(a.required_qty) || 0));
        if (!usedQty) continue;
        const dmgQty = Math.min(usedQty, dmgByAssetId.get(Number(a.asset_id)) || 0);
        computedAutoFee += dmgQty * (Number(a.retail_price) || 0);
      }
      if (!(damageFeeAmount > 0) && computedAutoFee > 0) {
        damageFeeAmount = Math.round(computedAutoFee * 100) / 100;
      }
      for (const a of eventAssetRows) {
        const usedQty = Math.max(0, Math.trunc(Number(a.required_qty) || 0));
        if (!usedQty) continue;
        const prevUsable = Math.trunc(Number(a.current_stock) || 0);
        const prevDmg = Math.trunc(Number(a.damaged_qty) || 0);
        const dmgQty = Math.min(usedQty, dmgByAssetId.get(Number(a.asset_id)) || 0);
        const returnedUsable = wasConfirmed ? Math.max(0, usedQty - dmgQty) : 0;
        const directDeduct = !wasConfirmed && dmgQty > 0 ? Math.min(prevUsable, dmgQty) : 0;
        const newUsable = prevUsable + returnedUsable - directDeduct;
        const newDmg = prevDmg + dmgQty;
        const noteSuffix = dmgQty > 0
          ? `Booking #${booking.id}: ${dmgQty} damaged${damageFeePaid ? ` (Paid ₱${damageFeeAmount.toLocaleString('en-PH')})` : ' (Unpaid)'}${conflictNotes ? ' - ' + conflictNotes : ''}`.slice(0, 300)
          : null;
        if (dmgQty > 0) {
          await conn.query(
            'UPDATE CateringAssets SET quantity = ?, damaged_qty = ?, damage_notes = ? WHERE id = ?',
            [newUsable, newDmg, noteSuffix, a.asset_id]
          );
        } else if (returnedUsable > 0) {
          await conn.query('UPDATE CateringAssets SET quantity = ? WHERE id = ?', [newUsable, a.asset_id]);
        }
        if (Number(a.from_deployed) === 1) {
          try {
            await conn.query(
              'UPDATE booking_deployed_assets SET qty_returned = ?, qty_damaged = ?, updated_at = NOW() WHERE booking_id = ? AND asset_id = ?',
              [returnedUsable, dmgQty, booking.id, a.asset_id]
            );
          } catch (e) {}
        }
        if (newUsable !== prevUsable || dmgQty > 0) {
          await recordBookingStockMovement(conn, {
            itemType: 'asset',
            itemId: a.asset_id,
            itemName: a.name,
            changeQty: newUsable - prevUsable,
            previousQty: prevUsable,
            newQty: newUsable,
            force: dmgQty > 0,
            reason: dmgQty > 0
              ? `Completed Booking #${booking.id}: returned ${returnedUsable}/${usedQty}, ${dmgQty} damaged${damageFeePaid ? ' (paid)' : ''}`
              : `Completed Booking #${booking.id}: all ${returnedUsable} assets returned undamaged`,
            bookingId: booking.id,
            actor: req.user?.username || 'system'
          });
        }
        returnedAssetsSummary.push({ asset_id: a.asset_id, name: a.name, used: usedQty, returned: returnedUsable, damaged: dmgQty });
      }
    }

    if (isTransitionToCompleted) {
      await conn.query(
        "UPDATE Bookings SET status = ?, cancellationReason = NULL, damage_fee_amount = ?, damage_fee_paid = ?, damage_conflict_notes = ? WHERE id = ?",
        [status, damageFeeAmount, damageFeePaid ? 1 : 0, conflictNotes || null, req.params.id]
      );
    } else if (isManagerConfirming) {
      await conn.query(
        "UPDATE Bookings SET status = ?, cancellationReason = NULL, manager_confirmed = 1, manager_confirmed_by = ?, manager_confirmed_at = NOW(), admin_decision = 'pending', admin_decision_by = NULL, admin_decision_at = NULL WHERE id = ?",
        [status, actorName, req.params.id]
      );
    } else if (isAdminAccepting) {
      await conn.query(
        "UPDATE Bookings SET status = ?, cancellationReason = NULL, manager_confirmed = 1, admin_decision = 'accepted', admin_decision_by = ?, admin_decision_at = NOW() WHERE id = ?",
        [status, actorName, req.params.id]
      );
    } else if (isAdminDeclining) {
      await conn.query(
        "UPDATE Bookings SET status = ?, cancellationReason = ?, admin_decision = 'declined', admin_decision_by = ?, admin_decision_at = NOW() WHERE id = ?",
        [status, cancellationReason, actorName, req.params.id]
      );
    } else {
      await conn.query(
        "UPDATE Bookings SET status = ?, cancellationReason = ? WHERE id = ?",
        [status, status === 'cancelled' ? cancellationReason : null, req.params.id]
      );
    }

    try {
      if (isTransitionToConfirmed) {
        await conn.query(
          "UPDATE booking_payments SET status = 'verified', verified_by = ?, verified_at = NOW() WHERE booking_id = ? AND status = 'pending_review'",
          [req.user?.username || 'system', booking.id]
        );
        const [existingVerified] = await conn.query(
          "SELECT id FROM booking_payments WHERE booking_id = ? AND status IN ('verified', 'paid', 'succeeded') LIMIT 1",
          [booking.id]
        );
        if (!existingVerified.length && Number(booking.amountDue) > 0 && (booking.paymentOption || booking.paymentProof)) {
          await insertPaymentLedgerEntry(conn, {
            bookingId: booking.id,
            amount: Number(booking.amountDue),
            method: booking.gcashRef || booking.paymentProof ? 'gcash' : 'cash',
            paymentKind: booking.paymentOption === 'full' ? 'full' : 'down_payment',
            referenceNo: booking.gcashRef || null,
            receiptUrl: booking.paymentProof || null,
            status: 'verified',
            notes: 'Initial booking payment verified on confirmation',
            verifiedBy: req.user?.username || 'system',
            createdBy: req.user?.username || 'system'
          });
        }
      } else if (status === 'cancelled') {
        await conn.query(
          "UPDATE booking_payments SET status = 'rejected', verified_by = ?, verified_at = NOW() WHERE booking_id = ? AND status = 'pending_review'",
          [req.user?.username || 'system', booking.id]
        );
      } else if (isTransitionToCompleted) {
        const balancePaidAmt = Number(req.body.balancePaidAmount) || 0;
        if (balancePaidAmt > 0) {
          await insertPaymentLedgerEntry(conn, {
            bookingId: booking.id,
            amount: balancePaidAmt,
            method: String(req.body.balancePaymentMethod || 'cash'),
            paymentKind: 'balance',
            referenceNo: req.body.balanceReferenceNo || null,
            status: 'verified',
            notes: 'Balance collected on event completion',
            verifiedBy: req.user?.username || 'system',
            createdBy: req.user?.username || 'system'
          });
        }
        if (damageFeePaid && damageFeeAmount > 0) {
          const [dmgExisting] = await conn.query(
            "SELECT id FROM booking_payments WHERE booking_id = ? AND payment_kind = 'damage_fee' AND status IN ('verified', 'paid', 'succeeded') LIMIT 1",
            [booking.id]
          );
          if (!dmgExisting.length) {
            await insertPaymentLedgerEntry(conn, {
              bookingId: booking.id,
              amount: damageFeeAmount,
              method: 'cash',
              paymentKind: 'damage_fee',
              status: 'verified',
              notes: 'Damage / conflict fee paid on completion',
              verifiedBy: req.user?.username || 'system',
              createdBy: req.user?.username || 'system'
            });
          }
        }
      }
    } catch (paySyncErr) {}

    await conn.commit();
    const notifyTitle = isAdminConfirmingDirectly
      ? 'Booking confirmed by Admin'
      : isAdminAccepting
        ? 'Booking accepted by Admin'
        : isAdminDeclining
          ? 'Booking declined by Admin'
          : isManagerConfirming
            ? 'Booking confirmed by Manager — awaiting Admin approval'
            : 'Booking status updated';
    const notifyMsg = isAdminConfirmingDirectly
      ? `Booking #${req.params.id} was confirmed directly by Admin (${actorName}) — no additional approval required.`
      : isAdminAccepting
        ? `Booking #${req.params.id} was accepted by Admin (${actorName}).`
        : isAdminDeclining
          ? `Booking #${req.params.id} was declined by Admin (${actorName}). Reason: ${cancellationReason}`
          : isManagerConfirming
            ? `Booking #${req.params.id} was confirmed by Manager (${actorName}) and is awaiting Admin approval.`
            : `Booking #${req.params.id} is now ${status} (by ${actorName}).`;
    await notify('status', notifyTitle, notifyMsg, ['admin', 'manager', 'staff'], 'bookings');
    if (stockShortages.length) {
      await notify(
        'warning',
        'Restock Needed for Confirmed Booking',
        `Booking #${req.params.id} was confirmed with insufficient stock for: ${stockShortages.map((s) => `${s.ingredient} (short ${s.deficit})`).join(', ')}.`,
        ['admin', 'manager', 'staff'],
        'inventory'
      );
    }
    res.json({
      message: "Booking status updated",
      inventoryDeducted: isTransitionToConfirmed,
      stockRestored: isConfirmedCancelled,
      stockShortages,
      deployedAssets: deployedAssetsSummary,
      returnedAssetsSummary,
      damageFeeAmount,
      damageFeePaid,
      conflictNotes,
      managerConfirmed: isManagerConfirming || isAdminAccepting ? true : Number(booking.manager_confirmed) === 1,
      managerConfirmedBy: isManagerConfirming ? actorName : (booking.manager_confirmed_by || null),
      adminDecision: isAdminAccepting ? 'accepted' : isAdminDeclining ? 'declined' : isManagerConfirming ? 'pending' : (booking.admin_decision || 'pending'),
      adminDecisionBy: (isAdminAccepting || isAdminDeclining) ? actorName : isManagerConfirming ? null : (booking.admin_decision_by || null)
    });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

exports.updateBooking = async (req, res) => {
  try {
    if (req.user?.role === 'admin') {
      return res.status(403).json({ error: 'Administrator accounts can only accept, complete, or decline bookings and cannot edit booking details.' });
    }
    const { clientName, address, eventType, package: eventPackage, eventDate, eventTime, phone, email, guests, additionalGuests, notes, additionalRequest, additionalCost, distanceKm } = req.body;
    if (!clientName || !address || !eventType || !eventPackage || !eventDate || !phone) {
      return res.status(400).json({ error: "All fields are required" });
    }
    if (!isRealName(clientName)) {
      return res.status(400).json({ error: 'Enter a real full name (first and last name).' });
    }
    if (typeof isElevenDigitPhone === 'function' && !isElevenDigitPhone(phone)) {
      return res.status(400).json({ error: 'Phone number must start with 09, be 11 digits, and be a real mobile number.' });
    }
    const rawAddGuestsProvided = additionalGuests !== undefined && additionalGuests !== null && String(additionalGuests).trim() !== '';
    if (rawAddGuestsProvided && (!Number.isInteger(Number(additionalGuests)) || Number(additionalGuests) < 0 || Number(additionalGuests) > MAX_CATERING_PAX)) {
      return res.status(400).json({ error: `Additional guests must be between 0 and ${MAX_CATERING_PAX}.` });
    }
    if (guests !== undefined && guests !== null && String(guests).trim() !== '' && Number(guests) > MAX_CATERING_PAX) {
      return res.status(400).json({ error: `Maximum catering capacity is ${MAX_CATERING_PAX} persons per booking.` });
    }
    const addGuestsCount = Math.max(0, Math.trunc(Number(additionalGuests) || 0));
    const hasExplicitAdditionalGuests = additionalGuests !== undefined && additionalGuests !== null;
    if (!hasExplicitAdditionalGuests && (!Number.isInteger(Number(guests)) || Number(guests) < 1)) {
      return res.status(400).json({ error: 'Enter a valid number of guests.' });
    }
    if (!hasExplicitAdditionalGuests) {
      const guestError = await guestLimitError(eventPackage, guests);
      if (guestError) return res.status(400).json({ error: guestError });
    }
    if (email && !isValidEmail(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (!isValidIsoDate(eventDate)) return res.status(400).json({ error: 'Enter a valid event date (YYYY-MM-DD).' });
    if (eventTime && !isWithinBusinessHours(eventTime)) {
      return res.status(400).json({ error: 'Event time must be within business hours (8:00 AM to 6:00 PM).' });
    }
    if (String(additionalRequest || '').length > 500) {
      return res.status(400).json({ error: 'Additional request must be at most 500 characters.' });
    }
    const extraCost = Math.max(0, Number(additionalCost) || 0);
    const [current] = await pool.query('SELECT address, eventDate FROM Bookings WHERE id = ?', [req.params.id]);
    if (current.length) {
      const prevDateStr = current[0].eventDate instanceof Date
        ? `${current[0].eventDate.getFullYear()}-${String(current[0].eventDate.getMonth() + 1).padStart(2, '0')}-${String(current[0].eventDate.getDate()).padStart(2, '0')}`
        : String(current[0].eventDate || '').slice(0, 10);
      const earliestDateStr = manilaDateStr(MIN_BOOKING_LEAD_DAYS);
      if (String(eventDate) !== prevDateStr && String(eventDate) < earliestDateStr) {
        return res.status(400).json({ error: `Bookings require at least ${MIN_BOOKING_LEAD_DAYS} days advance notice. The earliest available date is ${earliestDateStr}.` });
      }
      if (current[0].address !== address) {
        const addressCheck = validatePhilippineAddress(address, {
          lat: req.body?.venueLat,
          lng: req.body?.venueLng
        });
        if (!addressCheck.valid) return res.status(400).json({ error: addressCheck.message });
      }
    }
    const [result] = await pool.query(
      `UPDATE Bookings SET clientName=?, address=?, eventType=?, package=?, eventDate=?, eventTime=?, phone=?, email=?, guests=?, notes=?, additional_request=?, additional_cost=? WHERE id=?`,
      [clientName, address, eventType, eventPackage, eventDate, validTime(eventTime), phone, email || null, guests || addGuestsCount || 0, notes || null, String(additionalRequest || '') || null, extraCost, req.params.id]
    );
    if (result.affectedRows === 0) return res.status(404).json({ error: "Booking not found" });
    if (hasExplicitAdditionalGuests) {
      try { await pool.query('UPDATE Bookings SET additional_guests = ? WHERE id = ?', [addGuestsCount, req.params.id]); } catch (e) {}
    }
    const transportMeta = typeof resolveAddressWithMaps === 'function'
      ? await resolveAddressWithMaps(address, distanceKm, {
          enforceFloor: false,
          lat: req.body?.venueLat,
          lng: req.body?.venueLng,
          preferPinCoords: Boolean(req.body?.venueLat && req.body?.venueLng)
        })
      : resolveTransportMeta(address, distanceKm, false);
    if (transportMeta) {
      try { await pool.query('UPDATE Bookings SET distance_km = ?, transport_fee = ? WHERE id = ?', [transportMeta.distanceKm, transportMeta.transportFee, req.params.id]); } catch (e) {}
    }
    res.json({ message: "Booking updated" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.archiveBooking = async (req, res) => {
  try {
    const archived = req.body?.archived === false ? 0 : 1;
    const [result] = await pool.query('UPDATE Bookings SET is_archived = ? WHERE id = ?', [archived, req.params.id]);
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Booking not found' });
    res.json({ message: archived ? 'Booking archived' : 'Booking restored' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getEventTypes = async (req, res) => {
  const fallback = ['Wedding', 'Birthday Party', 'Christening', 'Debut', 'Baptismal', 'Party', 'Anniversary', 'House Blessing', 'Corporate Event', 'Other'];
  try {
    // The dropdown library (managed by administrators) is the source of truth.
    const [rows] = await pool.query("SELECT label FROM dropdown_options WHERE category = 'event_type' AND is_active = 1 ORDER BY sort_order ASC, id ASC");
    res.json(rows.length ? rows.map((r) => r.label) : fallback);
  } catch (err) {
    res.json(fallback);
  }
};
exports.deleteBooking = async (req, res) => {
  try {
    if (req.user?.role === 'admin') {
      return res.status(403).json({ error: 'Administrator accounts can only accept, complete, or decline bookings and cannot delete bookings.' });
    }
    const [result] = await pool.query("DELETE FROM Bookings WHERE id = ?", [req.params.id]);
    if (result.affectedRows === 0) return res.status(404).json({ error: "Booking not found" });
    res.json({ message: "Booking deleted" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};


exports.getTodayEvents = async (req, res) => {
  try {
    const n = new Date();
    const today = n.getFullYear() + '-' + String(n.getMonth()+1).padStart(2,'0') + '-' + String(n.getDate()).padStart(2,'0');
    const [rows] = await pool.query(
      "SELECT * FROM Bookings WHERE status = 'confirmed' AND DATE(eventDate) = ? ORDER BY eventDate ASC",
      [today]
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};


exports.getUpcomingEvents = async (req, res) => {
  try {
    const n = new Date();
    const today = n.getFullYear() + '-' + String(n.getMonth()+1).padStart(2,'0') + '-' + String(n.getDate()).padStart(2,'0');
    const f = new Date(n.getFullYear(), n.getMonth(), n.getDate() + 30);
    const limit = f.getFullYear() + '-' + String(f.getMonth()+1).padStart(2,'0') + '-' + String(f.getDate()).padStart(2,'0');
    const [rows] = await pool.query(
      "SELECT * FROM Bookings WHERE status = 'confirmed' AND DATE(eventDate) > ? AND DATE(eventDate) <= ? ORDER BY eventDate ASC LIMIT 15",
      [today, limit]
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};


exports.getStatusSummary = async (req, res) => {
  try {
    const [rows] = await pool.query(
      "SELECT status, COUNT(*) AS count FROM Bookings GROUP BY status"
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.listBookingPayments = async (req, res) => {
  try {
    const [bRows] = await pool.query('SELECT * FROM Bookings WHERE id = ? LIMIT 1', [req.params.id]);
    if (!bRows.length) return res.status(404).json({ error: 'Booking not found.' });
    const booking = bRows[0];
    if (req.user?.role === 'customer' && String(booking.email || '').trim().toLowerCase() !== String(req.user.username || '').trim().toLowerCase()) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    const [payRows] = await pool.query(
      'SELECT * FROM booking_payments WHERE booking_id = ? ORDER BY paid_at ASC, id ASC',
      [booking.id]
    );
    let pkg = null;
    try {
      const [pkgRows] = await pool.query('SELECT name, price, max_guests, min_guests FROM Packages WHERE name = ? ORDER BY id DESC LIMIT 1', [booking.package || '']);
      if (pkgRows.length) pkg = pkgRows[0];
    } catch (e) {}
    const ledger = summarizeBookingLedger(booking, payRows || [], pkg);
    res.json({ bookingId: booking.id, status: booking.status, ...ledger });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.addBookingPayment = async (req, res) => {
  try {
    const [bRows] = await pool.query('SELECT * FROM Bookings WHERE id = ? LIMIT 1', [req.params.id]);
    if (!bRows.length) return res.status(404).json({ error: 'Booking not found.' });
    const booking = bRows[0];
    if (String(booking.status || '').toLowerCase() === 'cancelled') {
      return res.status(400).json({ error: 'Cannot record payment for a cancelled booking.' });
    }
    const amount = Math.round((Number(req.body?.amount) || 0) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Payment amount must be greater than 0.' });
    }
    const allowedMethods = new Set(['cash', 'gcash', 'bank_transfer', 'stripe', 'other']);
    const method = String(req.body?.method || 'cash').trim().toLowerCase();
    if (!allowedMethods.has(method)) {
      return res.status(400).json({ error: 'Invalid payment method.' });
    }
    const allowedKinds = new Set(['down_payment', 'balance', 'full', 'damage_fee', 'payment']);
    const paymentKind = String(req.body?.paymentKind || 'balance').trim().toLowerCase();
    if (!allowedKinds.has(paymentKind)) {
      return res.status(400).json({ error: 'Invalid payment kind.' });
    }
    const referenceNo = String(req.body?.referenceNo || req.body?.gcashRef || '').trim();
    if (method === 'gcash' && referenceNo && !/^[A-Za-z0-9]{8,20}$/.test(referenceNo)) {
      return res.status(400).json({ error: 'Enter a valid GCash reference number.' });
    }
    if (referenceNo && await isDuplicateReferenceNo(pool, referenceNo)) {
      return res.status(409).json({ error: 'This payment reference number was already used on another booking or payment.' });
    }
    const receiptUrl = req.file ? req.file.url : null;
    const notes = typeof req.body?.notes === 'string' ? req.body.notes.trim().slice(0, 300) : '';
    const status = String(req.body?.status || 'verified').toLowerCase() === 'pending_review' ? 'pending_review' : 'verified';

    const paymentId = await insertPaymentLedgerEntry(pool, {
      bookingId: booking.id,
      amount,
      method,
      paymentKind,
      referenceNo: referenceNo || null,
      receiptUrl,
      status,
      notes: notes || `${paymentKind.replace(/_/g, ' ')} recorded (${method})`,
      verifiedBy: status === 'verified' ? (req.user?.username || 'system') : null,
      createdBy: req.user?.username || 'system'
    });

    if (paymentKind === 'damage_fee' && status === 'verified') {
      await pool.query('UPDATE Bookings SET damage_fee_paid = 1 WHERE id = ?', [booking.id]);
    }
    const [payRows] = await pool.query('SELECT * FROM booking_payments WHERE booking_id = ? ORDER BY paid_at ASC, id ASC', [booking.id]);
    let pkg = null;
    try {
      const [pkgRows] = await pool.query('SELECT name, price, max_guests, min_guests FROM Packages WHERE name = ? ORDER BY id DESC LIMIT 1', [booking.package || '']);
      if (pkgRows.length) pkg = pkgRows[0];
    } catch (e) {}
    const ledger = summarizeBookingLedger(booking, payRows || [], pkg);
    if (status === 'verified' && ledger.remainingBalance <= 0) {
      try { await pool.query("UPDATE Bookings SET paymentStatus = 'paid' WHERE id = ?", [booking.id]); } catch (e) {}
    }
    await writeAudit(req.user, 'Recorded booking payment', 'bookings', booking.id, `${paymentKind} ${method} ₱${amount.toLocaleString('en-PH')}${referenceNo ? ' ref ' + referenceNo : ''}`);
    res.status(201).json({
      message: 'Payment recorded.',
      paymentId,
      ...ledger
    });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'This payment reference number was already used on another booking or payment.' });
    }
    res.status(500).json({ error: err.message });
  }
};

exports.verifyBookingPayment = async (req, res) => {
  try {
    const decision = String(req.body?.status || '').trim().toLowerCase();
    if (!['verified', 'rejected'].includes(decision)) {
      return res.status(400).json({ error: 'Status must be verified or rejected.' });
    }
    const [rows] = await pool.query('SELECT * FROM booking_payments WHERE id = ? AND booking_id = ? LIMIT 1', [req.params.paymentId, req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Payment record not found.' });

    await pool.query(
      'UPDATE booking_payments SET status = ?, verified_by = ?, verified_at = NOW() WHERE id = ?',
      [decision, req.user?.username || 'system', req.params.paymentId]
    );
    const [bRows] = await pool.query('SELECT * FROM Bookings WHERE id = ? LIMIT 1', [req.params.id]);
    const booking = bRows[0] || { id: Number(req.params.id) };
    if (decision === 'verified' && String(rows[0].payment_kind || '').toLowerCase() === 'damage_fee') {
      try { await pool.query('UPDATE Bookings SET damage_fee_paid = 1 WHERE id = ?', [booking.id]); } catch (e) {}
    }
    const [payRows] = await pool.query('SELECT * FROM booking_payments WHERE booking_id = ? ORDER BY paid_at ASC, id ASC', [booking.id]);
    let pkg = null;
    try {
      const [pkgRows] = await pool.query('SELECT name, price, max_guests, min_guests FROM Packages WHERE name = ? ORDER BY id DESC LIMIT 1', [booking.package || '']);
      if (pkgRows.length) pkg = pkgRows[0];
    } catch (e) {}
    const ledger = summarizeBookingLedger(booking, payRows || [], pkg);
    if (decision === 'verified' && ledger.remainingBalance <= 0) {
      try { await pool.query("UPDATE Bookings SET paymentStatus = 'paid' WHERE id = ?", [booking.id]); } catch (e) {}
    }
    await writeAudit(req.user, `Payment ${decision}`, 'bookings', booking.id, `Payment #${req.params.paymentId} marked ${decision}`);
    res.json({ message: `Payment marked ${decision}.`, ...ledger });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getBookingPrintDocs = async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM Bookings WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Booking not found.' });
    const booking = rows[0];
    const isCustomer = req.user?.role === 'customer';
    if (isCustomer && String(booking.email || '').trim().toLowerCase() !== String(req.user.username || '').trim().toLowerCase()) {
      return res.status(403).json({ error: 'Access denied.' });
    }

    let pkg = null;
    try {
      const [pkgRows] = await pool.query('SELECT * FROM Packages WHERE name = ? ORDER BY id DESC LIMIT 1', [booking.package || '']);
      if (pkgRows.length) pkg = pkgRows[0];
    } catch (e) {}

    let payRows = [];
    try {
      const [led] = await pool.query('SELECT * FROM booking_payments WHERE booking_id = ? ORDER BY paid_at ASC, id ASC', [booking.id]);
      payRows = led || [];
    } catch (e) {}
    const ledger = summarizeBookingLedger(booking, payRows, pkg);

    const basePax = pkg ? (Number(pkg.max_guests) || Number(pkg.min_guests) || 0) : 0;
    const guestsCount = Number(booking.guests) || 0;
    const addGuests = Math.max(0, Math.trunc(Number(booking.additional_guests) || 0));
    const pkgPrice = pkg ? Number(pkg.price) || 0 : 0;
    const pricing = pkgPrice > 0
      ? computePackageGuestPricing(pkgPrice, basePax, (basePax > 0 && guestsCount > 0) ? guestsCount : null, addGuests)
      : { adjustedPkgPrice: ledger.contractTotal, addGuestsCost: 0, basePax, deductionAmount: 0 };
    const paxScale = (basePax > 0 && guestsCount > 0)
      ? Math.round((guestsCount / basePax) * 1000) / 1000
      : 1;

    let termsText = '';
    try {
      const [setRows] = await pool.query("SELECT settingValue FROM Settings WHERE settingKey IN ('terms_conditions', 'terms', 'termsText') LIMIT 1");
      if (setRows.length) termsText = String(setRows[0].settingValue || '');
    } catch (e) {}

    const contractNumber = `NC-${String(booking.eventDate || new Date().toISOString()).slice(0, 4)}-${String(booking.id).padStart(4, '0')}`;
    const docPayload = {
      contractNumber,
      booking: {
        id: booking.id,
        clientName: booking.clientName,
        phone: booking.phone,
        email: booking.email,
        address: booking.address,
        eventType: booking.eventType,
        package: booking.package,
        eventDate: booking.eventDate,
        eventTime: booking.eventTime,
        guests: guestsCount,
        additional_guests: addGuests,
        status: booking.status,
        notes: booking.notes || '',
        additional_request: booking.additional_request || '',
        selected_menus: booking.selected_menus || null,
        termsVersion: booking.termsVersion || TERMS_VERSION,
        termsAcceptedAt: booking.termsAcceptedAt || null,
        damage_conflict_notes: booking.damage_conflict_notes || ''
      },
      pricing: {
        packageBasePrice: pkgPrice,
        basePax,
        adjustedPkgPrice: pricing.adjustedPkgPrice,
        deductionAmount: pricing.deductionAmount || 0,
        addGuestsCount: addGuests,
        addGuestsCost: pricing.addGuestsCost || 0,
        additionalCost: Math.max(0, Number(booking.additional_cost) || 0),
        transportFee: Math.max(0, Number(booking.transport_fee) || 0),
        distanceKm: Math.max(0, Number(booking.distance_km) || 0),
        damageFeeAmount: Math.max(0, Number(booking.damage_fee_amount) || 0),
        contractTotal: ledger.contractTotal,
        totalPaid: ledger.totalPaid,
        pendingPayments: ledger.pendingPayments,
        remainingBalance: ledger.remainingBalance
      },
      payments: ledger.payments,
      termsText
    };

    if (!isCustomer) {
      let selectedNames = [];
      if (booking.selected_menus) {
        try {
          const parsed = typeof booking.selected_menus === 'string' ? JSON.parse(booking.selected_menus) : booking.selected_menus;
          if (parsed && typeof parsed === 'object') {
            selectedNames = [...(Array.isArray(parsed.main) ? parsed.main : []), ...(Array.isArray(parsed.desserts) ? parsed.desserts : [])]
              .map((s) => String(s || '').trim())
              .filter(Boolean);
          }
        } catch (e) {}
      }

      let dishIngredientRows = [];
      if (selectedNames.length) {
        const uniqNames = [...new Set(selectedNames)];
        try {
          const [rowsByName] = await pool.query(
            `SELECT d.id AS dish_id, d.name AS dish_name, d.category AS dish_category,
                    di.inventory_id, di.qty_required, i.name AS ingredient_name, i.unit, i.quantity AS current_stock
             FROM Dishes d
             JOIN DishIngredients di ON di.dish_id = d.id
             JOIN Inventory i ON i.id = di.inventory_id
             WHERE d.name IN (${uniqNames.map(() => '?').join(',')}) AND COALESCE(d.is_archived, 0) = 0
             ORDER BY d.name ASC, i.name ASC`,
            uniqNames
          );
          dishIngredientRows = rowsByName || [];
        } catch (e) {}
      }
      if (!dishIngredientRows.length && pkg && pkg.id) {
        try {
          const [rowsByPkg] = await pool.query(
            `SELECT d.id AS dish_id, d.name AS dish_name, d.category AS dish_category,
                    di.inventory_id, di.qty_required, i.name AS ingredient_name, i.unit, i.quantity AS current_stock
             FROM PackageDishes pd
             JOIN Dishes d ON d.id = pd.dish_id
             JOIN DishIngredients di ON di.dish_id = d.id
             JOIN Inventory i ON i.id = di.inventory_id
             WHERE pd.package_id = ?
             ORDER BY d.name ASC, i.name ASC`,
            [pkg.id]
          );
          dishIngredientRows = rowsByPkg || [];
        } catch (e) {}
      }

      const batchesMap = await batchesHelper().getBatchesMap(pool);
      const aggMap = new Map();
      const dishRecipes = [];
      const dishGroup = new Map();
      for (const r of dishIngredientRows) {
        const baseQty = Math.max(0, Number(r.qty_required) || 0);
        const scaledExact = Math.round(baseQty * paxScale * 1000) / 1000;
        if (!dishGroup.has(r.dish_name)) {
          const entry = { dishName: r.dish_name, category: r.dish_category || 'Main Course', ingredients: [] };
          dishGroup.set(r.dish_name, entry);
          dishRecipes.push(entry);
        }
        dishGroup.get(r.dish_name).ingredients.push({
          inventoryId: Number(r.inventory_id),
          name: r.ingredient_name,
          unit: r.unit || 'pcs',
          baseQty,
          scaledQty: scaledExact
        });

        const iid = Number(r.inventory_id);
        if (!aggMap.has(iid)) {
          aggMap.set(iid, {
            inventoryId: iid,
            name: r.ingredient_name,
            unit: r.unit || 'pcs',
            baseQty: 0,
            scaledQty: 0,
            currentStock: Number(r.current_stock) || 0,
            dishes: []
          });
        }
        const agg = aggMap.get(iid);
        agg.baseQty = Math.round((agg.baseQty + baseQty) * 1000) / 1000;
        agg.scaledQty = Math.round((agg.scaledQty + scaledExact) * 1000) / 1000;
        if (!agg.dishes.includes(r.dish_name)) agg.dishes.push(r.dish_name);
      }

      const aggregatedIngredients = Array.from(aggMap.values()).map((item) => {
        const pullQty = item.scaledQty > 0 ? Math.max(1, Math.ceil(item.scaledQty)) : 0;
        const lots = batchesMap.get(item.inventoryId) || [];
        let left = pullQty;
        const fefoLots = [];
        for (const lot of lots) {
          if (left <= 0) break;
          const rem = Number(lot.qty_remaining) || 0;
          if (rem <= 0) continue;
          const take = Math.min(rem, left);
          fefoLots.push({ batchCode: lot.batch_code, expiryDate: lot.expiry_date, qtyFromBatch: Math.round(take * 1000) / 1000 });
          left = Math.round((left - take) * 1000) / 1000;
        }
        return {
          ...item,
          pullQty,
          shortfall: Math.max(0, pullQty - item.currentStock),
          fefoLots
        };
      });

      let assets = [];
      try {
        const [depAssets] = await pool.query('SELECT asset_id, asset_name AS name, unit, qty_deployed AS qty_required, qty_returned, qty_damaged FROM booking_deployed_assets WHERE booking_id = ?', [booking.id]);
        if (depAssets.length) assets = depAssets;
      } catch (e) {}
      if (!assets.length && pkg && pkg.id) {
        try {
          const [pkgAssets] = await pool.query(
            'SELECT pa.asset_id, a.name, a.unit, pa.qty_required FROM PackageAssets pa JOIN CateringAssets a ON a.id = pa.asset_id WHERE pa.package_id = ?',
            [pkg.id]
          );
          assets = pkgAssets || [];
        } catch (e) {}
      }
      let crew = [];
      try {
        const [crewRows] = await pool.query(
          `SELECT e.id, e.name, e.job_role, COALESCE(a.attendance_status, 'assigned') AS attendance_status
           FROM booking_employee_assignments a
           JOIN employees e ON e.id = a.employee_id
           WHERE a.booking_id = ? ORDER BY e.name ASC`,
          [booking.id]
        );
        crew = crewRows || [];
      } catch (e) {}

      docPayload.pullList = {
        paxScale,
        basePax,
        guests: guestsCount,
        dishRecipes,
        aggregatedIngredients,
        assets,
        crew
      };
    }

    res.json(docPayload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
