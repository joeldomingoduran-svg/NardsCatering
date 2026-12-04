// Booking form rules shared by the Admin, Manager and Staff portals:
// business-hours scheduling, package guest limits, automatic package pricing and email validation.
(function () {
  'use strict';

  var OPEN = '08:00', CLOSE = '18:00';
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (v) { return window.NardsUI ? window.NardsUI.esc(v) : String(v); };

  window.createSharedBooking = async function (booking) {
    var payload = {
      clientName: booking.client, address: booking.venue, eventType: booking.event,
      package: booking.package, eventDate: booking.date, eventTime: booking.time,
      phone: booking.phone, email: booking.email, guests: booking.guests,
      notes: booking.notes, additionalRequest: booking.addReq, additionalCost: booking.addCost
    };
    if (booking.addGuests !== undefined) payload.additionalGuests = booking.addGuests;
    if (booking.distanceKm !== undefined) payload.distanceKm = booking.distanceKm;
    var coords = window._teamBookingCoords;
    if (coords && Number.isFinite(coords.lat) && Number.isFinite(coords.lng)) {
      payload.venueLat = coords.lat;
      payload.venueLng = coords.lng;
    }
    var response;
    try {
      response = await fetch('/bookings/internal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
    } catch (error) {
      console.error('Booking submission failed:', error);
      throw new Error('Could not verify whether the booking was saved. Refresh the list before trying again.');
    }
    var result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not save booking.');
    if (!Number.isInteger(Number(result.bookingId)) || Number(result.bookingId) < 1) {
      throw new Error('Booking was submitted, but the server did not return its ID. Refresh the list before trying again.');
    }
    return 'DB-' + result.bookingId;
  };

  window.compareBookingNewest = function (a, b) {
    var aDb = /^DB-(\d+)$/.exec(String(a.id || ''));
    var bDb = /^DB-(\d+)$/.exec(String(b.id || ''));
    if (aDb && bDb) return Number(bDb[1]) - Number(aDb[1]);
    if (aDb || bDb) return aDb ? -1 : 1;
    return (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
  };

  function manilaDateStr(offsetDays) {
    var parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Manila',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date()).split('-').map(Number);
    var d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + (Number(offsetDays) || 0)));
    return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
  }
  function todayStr() {
    return manilaDateStr(0);
  }
  function minBookingStr() {
    return manilaDateStr(3);
  }
  function toMinutes(t) {
    var m = /^(\d{2}):(\d{2})/.exec(t || '');
    return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
  }
  function fmt12(t) {
    var m = toMinutes(t), h = Math.floor(m / 60), mm = m % 60;
    return (h % 12 || 12) + ':' + String(mm).padStart(2, '0') + ' ' + (h >= 12 ? 'PM' : 'AM');
  }
  function peso(n) { return '\u20B1' + Number(n || 0).toLocaleString('en-PH'); }

  function packages() {
    try { if (typeof packagesList !== 'undefined' && packagesList.length) return packagesList; } catch (e) {}
    try { return data.menus || []; } catch (e) { return []; }
  }
  function selectedPackage() {
    var name = $('bk-package') && $('bk-package').value;
    return packages().find(function (p) { return p.name === name; }) || null;
  }
  function maxGuests(pkg) { return pkg ? Number(pkg.max_guests || pkg.maxGuests || 0) : 0; }

  function errorBox(input) {
    if (!input) return null;
    var box = input.parentNode.querySelector('.field-error');
    if (!box) {
      box = document.createElement('span');
      box.className = 'field-error';
      box.setAttribute('role', 'alert');
      input.parentNode.appendChild(box);
    }
    return box;
  }
  function setError(input, message) {
    var box = errorBox(input);
    if (!box) return;
    box.textContent = message || '';
    box.classList.toggle('show', Boolean(message));
    input.classList.toggle('invalid', Boolean(message));
  }
  function hint(input, text) {
    if (!input) return;
    var h = input.parentNode.querySelector('.field-hint');
    if (!h) {
      h = document.createElement('span');
      h.className = 'field-hint';
      input.parentNode.insertBefore(h, input.parentNode.querySelector('.field-error'));
    }
    h.textContent = text;
  }

  /* ------------------------------------------------------------- Validators */
  window.isValidEmail = function (value) {
    return /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(String(value || '').trim());
  };
  window.isValidPhone = function (value) {
    var s = String(value || '').trim();
    return /^09\d{9}$/.test(s) && !/^09(\d)\1{8}$/.test(s) && !/^09(012345678|987654321)$/.test(s);
  };
  window.isValidHumanText = function (value, minLen) {
    var s = String(value || '').trim();
    if (s.length < (minLen || 2)) return false;
    if (!/[A-Za-z\u00C0-\u00FF]/.test(s)) return false;
    if (/(.)\1{4,}/.test(s)) return false;
    return ['na', 'n/a', 'none', 'asdf', 'qwerty', 'zxcv', 'xxxx', 'test'].indexOf(s.toLowerCase()) === -1;
  };

  function checkEmail(show) {
    var input = $('bk-email');
    if (!input) return true;
    var value = input.value.trim();
    var ok = !value || window.isValidEmail(value);
    if (show || ok) setError(input, ok ? '' : 'Enter a valid email address, for example name@email.com.');
    return ok;
  }

  function editingBooking() {
    try { return editIdx.booking >= 0 ? data.bookings[editIdx.booking] : null; } catch (e) { return null; }
  }

  function checkDate(show) {
    var input = $('bk-date');
    if (!input || !input.value) return true;
    var original = editingBooking();
    var unchanged = original && original.date === input.value;
    var minDate = minBookingStr();
    var ok = unchanged || input.value >= minDate;
    var msg = '';
    if (!ok) {
      msg = input.value < todayStr()
        ? 'Past dates cannot be selected. Choose a date at least 3 days from today.'
        : 'Bookings require at least 3 days advance notice (earliest: ' + minDate + ').';
    }
    if (show || ok) setError(input, msg);
    return ok;
  }

  function parseBusinessTime(rawVal) {
    var raw = String(rawVal || '').trim().toLowerCase();
    if (!raw) return null;
    var h, mm = 0;
    var m24 = /^([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/.exec(raw);
    if (m24 && !/(am|pm)$/.test(raw)) {
      h = Number(m24[1]);
      mm = Number(m24[2]);
    } else {
      var m12 = /^(\d{1,2})(?::([0-5]\d))?\s*(am|pm)?$/.exec(raw);
      if (!m12) return null;
      h = Number(m12[1]);
      mm = Number(m12[2] || 0);
      var mer = m12[3];
      if (mer === 'am') { if (h === 12) h = 0; }
      else if (mer === 'pm') { if (h < 12) h += 12; }
      else if (h >= 1 && h <= 6) { h += 12; }
    }
    var mins = h * 60 + mm;
    if (mins < toMinutes(OPEN) || mins > toMinutes(CLOSE)) return null;
    return String(h).padStart(2, '0') + ':' + String(mm).padStart(2, '0');
  }

  function checkTime(show) {
    var input = $('bk-time');
    if (!input) return true;
    var message = '';
    var normalized = parseBusinessTime(input.value);
    if (!input.value || !String(input.value).trim()) {
      message = 'Enter the event time (8:00 AM - 6:00 PM).';
    } else if (!normalized) {
      message = 'Event time must be between ' + fmt12(OPEN) + ' and ' + fmt12(CLOSE) + ' (e.g. 9:00 AM, 2:00 PM).';
    } else {
      if (show) input.value = normalized;
      var m = toMinutes(normalized);
      if (checkDate(false) && $('bk-date').value === todayStr() && m <= new Date().getHours() * 60 + new Date().getMinutes()) message = 'That time has already passed today.';
      else if (slotTaken(normalized)) message = 'This time slot is already booked for the selected date. Choose another time.';
    }
    if (show || !message) setError(input, message);
    return !message;
  }

  function slotTaken(timeVal) {
    var date = $('bk-date').value, time = timeVal || parseBusinessTime($('bk-time').value) || $('bk-time').value, own = editingBooking();
    if (!date || !time) return false;
    try {
      return data.bookings.some(function (b) {
        return b !== own && !b.archived && b.date === date && String(b.time || '').slice(0, 5) === time && ['Pending', 'Confirmed'].indexOf(b.status) !== -1;
      });
    } catch (e) { return false; }
  }

  var MAX_CATERING_PAX = 150;
  function sanitizePaxField(el, maxAllowed) {
    if (!el || el.tagName === 'SELECT') return;
    var cap = Math.max(0, Math.min(MAX_CATERING_PAX, Number.isFinite(Number(maxAllowed)) ? Number(maxAllowed) : MAX_CATERING_PAX));
    var raw = String(el.value || '').replace(/\D/g, '').slice(0, 3);
    if (raw === '') {
      if (el.value !== '') el.value = '';
      return;
    }
    var n = parseInt(raw, 10);
    if (n > cap) n = cap;
    if (String(el.value) !== String(n)) el.value = String(n);
  }
  function effectiveBasePaxForForm() {
    var pkg = selectedPackage();
    var basePax = pkg ? (Number(pkg.max_guests || pkg.maxGuests || pkg.min_guests || pkg.minGuests || 0) || 0) : 0;
    var paxEl = $('bk-pax');
    var rawPax = paxEl && String(paxEl.value || '').trim() !== '' ? Math.max(1, Math.trunc(Number(paxEl.value) || 0)) : null;
    if (basePax > 0 && rawPax !== null && rawPax < basePax) return rawPax;
    return basePax > 0 ? basePax : (rawPax || 0);
  }
  function checkGuests(show) {
    var paxEl = $('bk-pax');
    if (paxEl) {
      var pRaw = String(paxEl.value || '').trim();
      var pVal = Number(pRaw);
      var pMsg = pRaw !== '' && (!Number.isInteger(pVal) || pVal < 1 || pVal > MAX_CATERING_PAX)
        ? 'Event persons must be between 1 and ' + MAX_CATERING_PAX + '.'
        : '';
      if (show || !pMsg) setError(paxEl, pMsg);
      if (pMsg) return false;
    }
    var addEl = $('bk-addguests');
    if (addEl) {
      var raw = String(addEl.value || '').trim();
      var val = Number(raw);
      var base = effectiveBasePaxForForm();
      var remainingCap = Math.max(0, MAX_CATERING_PAX - base);
      var msg = '';
      if (raw !== '' && (!Number.isInteger(val) || val < 0)) {
        msg = 'Additional guests must be 0 or a whole number.';
      } else if (raw !== '' && (val > MAX_CATERING_PAX || base + val > MAX_CATERING_PAX)) {
        msg = 'Maximum catering capacity is ' + MAX_CATERING_PAX + ' persons total (up to ' + remainingCap + ' additional guests).';
      }
      if (show || !msg) setError(addEl, msg);
      return !msg;
    }
    var input = $('bk-guests');
    if (!input || input.tagName === 'SELECT') return true;
    var value = Number(input.value);
    var message = '';
    if (input.value !== '' && (!Number.isInteger(value) || value < 0 || value > MAX_CATERING_PAX)) {
      message = 'Guests must be between 1 and ' + MAX_CATERING_PAX + '.';
    }
    if (show || !message) setError(input, message);
    return !message;
  }

  /* --------------------------------------------------------------- Pricing */
  function computeTransportFee(kmRaw) {
    var km = Math.max(0, Number(kmRaw) || 0);
    var excessKm = Math.max(0, Math.round((km - 20) * 10) / 10);
    return 500 + Math.round(excessKm * 25);
  }

  function updateVenueMapLink(addr, out) {
    var venueEl = $('bk-venue');
    if (!venueEl || !venueEl.parentNode || typeof document.createElement !== 'function') return;
    var badge = $('bk-venue-gmaps');
    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'bk-venue-gmaps';
      badge.style.marginTop = '4px';
      badge.style.fontSize = '12px';
      venueEl.parentNode.appendChild(badge);
    }
    var trimmed = String(addr || '').trim();
    if (!trimmed || (out && out.valid === false)) {
      badge.style.display = 'none';
      badge.innerHTML = '';
      return;
    }
    var gUrl = (out && out.googleMapsUrl) ||
      ('https://www.google.com/maps/dir/?api=1&origin=' + encodeURIComponent('09 Track n Field, New St. Francis Village, Brgy. San Juan, Cainta, Rizal') + '&destination=' + encodeURIComponent(trimmed) + '&travelmode=driving');
    var distKm = out && typeof out.distanceKm === 'number' ? out.distanceKm : null;
    var feeAmt = out && typeof out.transportFee === 'number' ? out.transportFee : (distKm != null ? computeTransportFee(distKm) : null);
    var distNote = distKm != null
      ? ' (' + distKm + ' km · Van Fee: ₱' + Number(feeAmt).toLocaleString('en-PH') + ')'
      : '';
    badge.style.display = 'block';
    badge.innerHTML = '<a href="' + String(gUrl).replace(/"/g, '&quot;') + '" target="_blank" rel="noopener noreferrer" style="color:#92400e;font-weight:600;text-decoration:underline">&#128205; Open Route in Google Maps' + distNote + ' &#8599;</a>';
  }

  function recalc() {
    var priceEl = $('bk-pkgprice'), totalEl = $('bk-amount');
    if (!priceEl || !totalEl) return;
    var pkg = selectedPackage();
    var price = pkg ? Number(pkg.price) || 0 : 0;
    var addEl = $('bk-addguests');
    var paxEl = $('bk-pax');
    var basePax = pkg ? (Number(pkg.max_guests || pkg.maxGuests || pkg.min_guests || pkg.minGuests || 0) || 0) : 0;
    var rawPax = paxEl && String(paxEl.value || '').trim() !== '' ? Math.max(1, Math.trunc(Number(paxEl.value) || 0)) : null;
    var addGuests = addEl ? Math.max(0, Math.trunc(Number(addEl.value) || 0)) : 0;

    var effectivePkgBase = price;
    if (pkg && basePax > 0 && rawPax !== null && rawPax < basePax) {
      var perHead = price / basePax;
      var subtracted = basePax - rawPax;
      var deduction = Math.round(subtracted * perHead);
      effectivePkgBase = Math.max(0, price - deduction);
      addGuests = 0;
      if (addEl) { addEl.value = ''; addEl.disabled = true; addEl.max = '0'; }
      if ($('bk-guests')) $('bk-guests').value = Math.min(MAX_CATERING_PAX, rawPax);
      if (paxEl) hint(paxEl, 'Reduced ' + rawPax + ' pax (−' + subtracted + ' × ₱' + Math.round(perHead).toLocaleString('en-PH') + ' = −₱' + deduction.toLocaleString('en-PH') + ' off)');
    } else {
      var effBase = basePax > 0 ? basePax : (rawPax || 0);
      var maxAddCap = Math.max(0, MAX_CATERING_PAX - effBase);
      if (addEl) {
        addEl.max = String(maxAddCap);
        addEl.disabled = maxAddCap === 0;
        if (maxAddCap === 0) {
          addEl.value = '';
          addGuests = 0;
        } else if (addGuests > maxAddCap) {
          addGuests = maxAddCap;
          addEl.value = String(maxAddCap);
        }
      }
      if (pkg && basePax > 0 && rawPax !== null && rawPax > basePax && addGuests === 0) {
        addGuests = Math.min(maxAddCap, rawPax - basePax);
      }
      if ($('bk-guests')) {
        var computedGuests = pkg ? ((basePax + addGuests) || rawPax || 1) : (rawPax || addGuests || 0);
        $('bk-guests').value = Math.min(MAX_CATERING_PAX, computedGuests);
      }
      if (paxEl) hint(paxEl, basePax ? ('Package offer covers ' + basePax + ' pax (max ' + MAX_CATERING_PAX + ' total; up to ' + maxAddCap + ' additional).') : ('Max ' + MAX_CATERING_PAX + ' persons.'));
    }

    var guestExtraFee = addGuests * 350;
    var extra = Math.max(0, Number($('bk-addcost') && $('bk-addcost').value) || 0);
    var distEl = $('bk-distance');
    var transportFee = distEl ? computeTransportFee(distEl.value) : 0;
    if ($('bk-transportfee')) $('bk-transportfee').value = pkg ? transportFee : (distEl ? transportFee : '');
    var adjustedPkgPrice = pkg ? (effectivePkgBase + guestExtraFee) : '';
    priceEl.value = adjustedPkgPrice;
    var total = pkg ? (adjustedPkgPrice + extra + transportFee) : '';
    totalEl.value = total;
    // Down payment follows the customer rule: 20% of the total.
    if ($('bk-dp')) $('bk-dp').value = total === '' ? '' : Math.round(total * 0.2);
  }

  var addonDishes = [];
  function ensureMenuAddonPicker() {
    if (typeof document.createElement !== 'function') return;
    var reqEl = $('bk-addreq');
    if (!reqEl || !reqEl.parentNode || $('bk-addon-picker-wrap')) return;
    var wrap = document.createElement('div');
    wrap.id = 'bk-addon-picker-wrap';
    wrap.style.marginTop = '6px';
    wrap.innerHTML = '<button type="button" id="bk-addon-toggle" class="btn btn-outline btn-sm">+ Add Menu Dishes (Auto-Price)</button>' +
      '<div id="bk-addon-list" style="display:none;margin-top:8px;padding:10px;border:1px solid #d9c39a;border-radius:8px;background:#fffdf8;max-height:170px;overflow-y:auto"></div>';
    reqEl.parentNode.appendChild(wrap);
    var toggle = $('bk-addon-toggle');
    var listEl = $('bk-addon-list');
    if (toggle && listEl) {
      toggle.addEventListener('click', function () {
        var open = listEl.style.display !== 'none';
        listEl.style.display = open ? 'none' : 'block';
        if (!open) renderMenuAddonCheckboxes();
      });
    }
    if (!addonDishes.length && typeof fetch === 'function') {
      fetch('/dishes').then(function (r) { return r.ok ? r.json() : []; }).then(function (rows) {
        addonDishes = Array.isArray(rows) ? rows.filter(function (d) { return !Number(d.is_archived); }) : [];
      }).catch(function () { addonDishes = []; });
    }
  }

  function renderMenuAddonCheckboxes() {
    var listEl = $('bk-addon-list');
    if (!listEl) return;
    var prevChecked = new Set(Array.from(listEl.querySelectorAll('input[type="checkbox"]:checked')).map(function (c) { return c.value; }));
    if (!addonDishes.length) {
      listEl.innerHTML = '<small style="color:var(--text-muted)">No menu dishes loaded.</small>';
      return;
    }
    listEl.innerHTML = '<div style="font-size:11.5px;color:#65523b;margin-bottom:6px">Add-on pricing per <strong>10 kg dish</strong> batch:</div>' +
      addonDishes.map(function (d) {
        var est = Math.round(Number(d.price != null ? d.price : 2000) || 0);
        var chk = prevChecked.has(String(d.name)) ? ' checked' : '';
        return '<label style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 6px;border:1px solid #ece0c8;border-radius:6px;margin-bottom:4px;font-size:12.5px;cursor:pointer">' +
          '<span><input type="checkbox" value="' + String(d.name).replace(/"/g, '&quot;') + '" data-est="' + est + '"' + chk + '> ' + String(d.name) + ' <small style="color:#77664e">(' + String(d.category) + ' &middot; 10 kg)</small></span>' +
          '<strong style="color:#76501c">+₱' + est.toLocaleString('en-PH') + '</strong></label>';
      }).join('');
    listEl.querySelectorAll('input[type="checkbox"]').forEach(function (cb) {
      cb.addEventListener('change', syncAddonDishesToBooking);
    });
  }

  function syncAddonDishesToBooking() {
    var listEl = $('bk-addon-list');
    if (!listEl) return;
    var chosen = Array.from(listEl.querySelectorAll('input[type="checkbox"]:checked'));
    if (chosen.length) {
      var names = chosen.map(function (cb) { return cb.value + ' (+₱' + Number(cb.dataset.est || 0).toLocaleString('en-PH') + ')'; });
      var totalAddon = chosen.reduce(function (s, cb) { return s + (Number(cb.dataset.est) || 0); }, 0);
      if ($('bk-addreq')) $('bk-addreq').value = 'Extra menu: ' + names.join(', ');
      if ($('bk-addcost')) $('bk-addcost').value = totalAddon;
    } else {
      if ($('bk-addreq') && String($('bk-addreq').value || '').startsWith('Extra menu:')) $('bk-addreq').value = '';
      if ($('bk-addcost')) $('bk-addcost').value = '';
    }
    recalc();
  }

  function onPackageChange() {
    var pkg = selectedPackage(), addEl = $('bk-addguests');
    if (addEl) {
      var basePax = pkg ? (Number(pkg.max_guests || pkg.maxGuests || pkg.min_guests || pkg.minGuests || 0) || 0) : 0;
      hint(addEl, pkg ? ('Includes ' + (basePax ? basePax + ' pax' : 'package capacity') + '. Optional extra guests: \u20b1350/person.') : 'Optional additional guests (\u20b1350 per person).');
      checkGuests(false);
    }
    if ($('bk-addon-list') && $('bk-addon-list').style.display !== 'none') {
      renderMenuAddonCheckboxes();
      if ($('bk-addon-list').querySelector('input[type="checkbox"]:checked')) syncAddonDishesToBooking();
    }
    recalc();
  }

  /* ----------------------------------------------------------------- Setup */
  function prepareFields() {
    ensureMenuAddonPicker();
    if ($('bk-addon-list')) {
      $('bk-addon-list').style.display = 'none';
      $('bk-addon-list').querySelectorAll('input[type="checkbox"]').forEach(function (c) { c.checked = false; });
    }
    var date = $('bk-date'), time = $('bk-time');
    if (date) date.min = editingBooking() ? todayStr() : minBookingStr();
    if (time) { hint(time, 'Type or choose a time between ' + fmt12(OPEN) + ' and ' + fmt12(CLOSE) + '.'); }
    var email = $('bk-email');
    if (email) email.setAttribute('autocomplete', 'off');
    ['bk-date', 'bk-time', 'bk-addguests', 'bk-guests', 'bk-email', 'bk-package', 'bk-addcost'].forEach(function (id) {
      var el = $(id);
      if (el) el.classList.remove('invalid');
    });
    document.querySelectorAll('#booking-modal .field-error').forEach(function (e) { e.classList.remove('show'); e.textContent = ''; });
    onPackageChange();
  }

  function bind() {
    var map = { 'bk-date': ['change', function () { checkDate(true); checkTime(false); }], 'bk-time': ['blur', function () { checkTime(true); }],
      'bk-addguests': ['input', function () {
        var remaining = Math.max(0, MAX_CATERING_PAX - effectiveBasePaxForForm());
        sanitizePaxField($('bk-addguests'), remaining);
        checkGuests(true);
        recalc();
      }],
      'bk-pax': ['input', function () {
        sanitizePaxField($('bk-pax'), MAX_CATERING_PAX);
        checkGuests(true);
        recalc();
      }],
      'bk-guests': ['input', function () {
        sanitizePaxField($('bk-guests'), MAX_CATERING_PAX);
        checkGuests(true);
      }], 'bk-email': ['blur', function () { checkEmail(true); }],
      'bk-package': ['change', onPackageChange], 'bk-addcost': ['input', recalc], 'bk-distance': ['input', recalc] };
    Object.keys(map).forEach(function (id) { if ($(id)) $(id).addEventListener(map[id][0], map[id][1]); });
    ['bk-pax', 'bk-addguests', 'bk-guests'].forEach(function (id) {
      var el = $(id);
      if (el && el.tagName === 'INPUT') {
        el.addEventListener('keydown', function (e) {
          if (['e', 'E', '+', '-', '.', ','].indexOf(e.key) !== -1) e.preventDefault();
        });
      }
    });
    if ($('bk-venue') && $('bk-distance') && typeof fetch === 'function') {
      $('bk-venue').addEventListener('blur', function () {
        var addr = $('bk-venue').value.trim();
        if (!addr) return;
        fetch('/bookings/validate-address', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ address: addr })
        }).then(function (r) { return r.json(); }).then(function (out) {
          if (out && out.valid && typeof out.distanceKm === 'number' && $('bk-distance')) {
            $('bk-distance').value = out.distanceKm;
            window._teamBookingCoords = (out.lat != null && out.lon != null)
              ? { lat: Number(out.lat), lng: Number(out.lon) }
              : null;
            recalc();
          } else {
            window._teamBookingCoords = null;
          }
          updateVenueMapLink(addr, out);
        }).catch(function () {});
      });
    }
    if ($('bk-email')) $('bk-email').addEventListener('input', function () { if (this.classList.contains('invalid')) checkEmail(true); });
    if ($('bk-time')) $('bk-time').addEventListener('input', function () { if (this.classList.contains('invalid')) checkTime(false); });
    ['bk-amount', 'bk-dp', 'bk-pkgprice', 'bk-transportfee'].forEach(function (id) { if ($(id)) $(id).readOnly = true; });
  }

  var originalOpen = window.openBookingModal;
  if (typeof originalOpen === 'function') {
    window.openBookingModal = async function (idx) {
      var result = await originalOpen.apply(this, arguments);
      prepareFields();
      var b = editingBooking();
      if (b) {
        var bPkg = selectedPackage();
        var bBase = bPkg ? (Number(bPkg.max_guests || bPkg.maxGuests || bPkg.min_guests || bPkg.minGuests || 0) || 0) : 0;
        if ($('bk-pax')) $('bk-pax').value = (bBase > 0 && Number(b.guests) > 0 && Number(b.guests) < bBase) ? b.guests : '';
        if ($('bk-addguests')) $('bk-addguests').value = b.addGuests || '';
        if ($('bk-addreq')) $('bk-addreq').value = b.addReq || '';
        if ($('bk-addcost')) $('bk-addcost').value = b.addCost || '';
        if ($('bk-distance')) $('bk-distance').value = b.distanceKm || 0;
        updateVenueMapLink(b.venue || '', b.distanceKm ? { valid: true, distanceKm: b.distanceKm } : null);
        recalc();
      } else {
        if ($('bk-pax')) $('bk-pax').value = '';
        if ($('bk-addguests')) $('bk-addguests').value = '';
        if ($('bk-distance')) $('bk-distance').value = '';
        updateVenueMapLink('', null);
        recalc();
      }
      return result;
    };
  }

  var originalSave = window.saveBooking;
  if (typeof originalSave === 'function') {
    var saving = false;
    window.saveBooking = function () {
      if (saving) {
        if (window.notify) window.notify('A booking is already being saved. Please wait.', '\u26A0\uFE0F');
        return;
      }
      // Run every check so each problem is flagged, then stop on the first failure.
      var results = [checkEmail(true), checkDate(true), checkTime(true), checkGuests(true, false)];
      if ($('bk-client') && typeof window.isRealName === 'function' && !window.isRealName($('bk-client').value)) {
        setError($('bk-client'), 'Enter a real full name (first and last name).');
        results.push(false);
      } else if ($('bk-client')) setError($('bk-client'), '');
      if ($('bk-phone') && !window.isValidPhone($('bk-phone').value)) {
        setError($('bk-phone'), 'Phone must start with 09, have 11 digits, and be a valid mobile number.');
        results.push(false);
      } else if ($('bk-phone')) setError($('bk-phone'), '');
      if ($('bk-venue') && $('bk-venue').value.trim() && !window.isValidHumanText($('bk-venue').value, 5)) {
        setError($('bk-venue'), 'Enter a valid complete venue address.');
        results.push(false);
      } else if ($('bk-venue')) setError($('bk-venue'), '');
      if (!selectedPackage() && $('bk-package')) {
        setError($('bk-package'), 'Select a package.');
        results.push(false);
      } else if ($('bk-package')) setError($('bk-package'), '');
      if (results.indexOf(false) !== -1) {
        if (window.notify) window.notify('Please fix the highlighted fields.', '\u26A0\uFE0F');
        return;
      }
      saving = true;
      return Promise.resolve().then(() => originalSave.apply(this, arguments)).finally(function () { saving = false; });
    };
  }

  /* ----------------------------------------------- Payment column and receipt */
  // Paid bookings get a clear "view receipt" action; unpaid ones with a receipt are flagged for review.
  window.paymentCell = function (b) {
    if (!b.paymentProof) {
      return b.paid
        ? '<span class="badge badge-success">Paid</span>'
        : '<span class="badge badge-danger">Unpaid</span>';
    }
    var url = esc(b.paymentProof).replace(/'/g, '&#39;');
    if (b.paid) {
      return '<button type="button" class="badge badge-success" style="border:0;cursor:pointer" onclick="openReceiptModal(\'' + url + '\')" title="Payment verified. View receipt">Paid &middot; Receipt</button>';
    }
    return '<button type="button" class="badge badge-gold" style="border:0;cursor:pointer" onclick="openReceiptModal(\'' + url + '\')" title="Receipt submitted. Click to review">Review Receipt</button>';
  };

  bind();
  prepareFields();
})();
