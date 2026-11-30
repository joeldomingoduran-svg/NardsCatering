// Admin Sales & Cash Flow Analytics. Relies on page globals: data, fmtMoney, auditEscape, API, openModal, closeModal, notify.
const SALES_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SALES_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const salesIso = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');

const _salesGlobal = typeof window !== 'undefined' ? window : globalThis;
let salesExpensesCache = Array.isArray(_salesGlobal._salesExpensesCache) ? _salesGlobal._salesExpensesCache : [];
let salesMovementsCache = Array.isArray(_salesGlobal._salesMovementsCache) ? _salesGlobal._salesMovementsCache : [];
let salesDataFetchPromise = null;
let salesDataLoaded = false;

function refreshSalesFinancialData(force) {
  if (typeof fetch !== 'function') return Promise.resolve();
  if (salesDataFetchPromise && !force) return salesDataFetchPromise;
  const apiBase = typeof API !== 'undefined' ? API : '';
  salesDataFetchPromise = Promise.all([
    fetch(`${apiBase}/settings/expenses`).then(r => (r.ok ? r.json() : [])).catch(() => []),
    fetch(`${apiBase}/inventory/movements?limit=500`).then(r => (r.ok ? r.json() : [])).catch(() => [])
  ]).then(([expenses, movements]) => {
    salesExpensesCache = Array.isArray(expenses) ? expenses : [];
    salesMovementsCache = Array.isArray(movements) ? movements : [];
    _salesGlobal._salesExpensesCache = salesExpensesCache;
    _salesGlobal._salesMovementsCache = salesMovementsCache;
    salesDataLoaded = true;
    salesDataFetchPromise = null;
    if (document.getElementById('sales-month-chart')) renderSalesAnalytics();
  }).catch(() => {
    salesDataFetchPromise = null;
  });
  return salesDataFetchPromise;
}

// Monday of the week containing the given date.
function salesWeekStart(date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}

function salesKeyForDateStr(dateStr, period) {
  const raw = String(dateStr || '').slice(0, 10);
  if (period === 'weekly') return raw;
  if (period === 'yearly') return raw.slice(0, 4);
  return raw.slice(0, 7);
}

// Builds the chart buckets and the bookings that fall inside the selected period.
function salesBuckets(period) {
  const all = Array.isArray(data && data.bookings) ? data.bookings : [];
  if (period === 'weekly') {
    const weekInput = document.getElementById('sales-week');
    if (!weekInput.value) weekInput.value = salesIso(new Date());
    const [y, m, d] = weekInput.value.split('-').map(Number);
    const start = salesWeekStart(new Date(y, m - 1, d));
    const buckets = SALES_DAYS.map((label, i) => {
      const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      return { label, key: salesIso(day), title: label + ' ' + salesIso(day) };
    });
    const keyOf = (b) => String(b.date || '').slice(0, 10);
    const startKey = salesIso(start);
    const endKey = salesIso(new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6));
    const dateInRange = (dateStr) => {
      const k = String(dateStr || '').slice(0, 10);
      return k >= startKey && k <= endKey;
    };
    return { buckets, keyOf, dateInRange, inRange: all.filter(b => dateInRange(b.date)), range: startKey + ' to ' + endKey, unit: 'Day' };
  }
  if (period === 'yearly') {
    const keyOf = (b) => String(b.date || '').slice(0, 4);
    const allDates = [
      ...all.map(keyOf),
      ...salesExpensesCache.map(e => String(e.expenseDate || e.expense_date || '').slice(0, 4)),
      ...salesMovementsCache.map(mv => String(mv.created_at || mv.createdAt || '').slice(0, 4))
    ].filter(k => /^\d{4}$/.test(k));
    const years = [...new Set(allDates)];
    const current = String(new Date().getFullYear());
    if (!years.includes(current)) years.push(current);
    const buckets = years.sort().map(y => ({ label: y, key: y, title: y }));
    const dateInRange = (dateStr) => /^\d{4}$/.test(String(dateStr || '').slice(0, 4));
    return { buckets, keyOf, dateInRange, inRange: all.filter(b => dateInRange(b.date)), range: 'All years', unit: 'Year' };
  }
  const yearSelect = document.getElementById('sales-year');
  const bookingYears = all.map(b => Number(String(b.date || '').slice(0, 4))).filter(Boolean);
  const expYears = salesExpensesCache.map(e => Number(String(e.expenseDate || e.expense_date || '').slice(0, 4))).filter(Boolean);
  const years = [...new Set([...bookingYears, ...expYears])].sort((a, b) => b - a);
  const currentYear = new Date().getFullYear();
  if (!years.includes(currentYear)) years.unshift(currentYear);
  const previous = Number(yearSelect.value);
  yearSelect.innerHTML = years.map(y => `<option value="${y}">${y}</option>`).join('');
  yearSelect.value = years.includes(previous) ? previous : currentYear;
  const year = Number(yearSelect.value);
  const keyOf = (b) => String(b.date || '').slice(0, 7);
  const buckets = SALES_MONTHS.map((label, i) => ({ label, key: year + '-' + String(i + 1).padStart(2, '0'), title: label + ' ' + year }));
  const dateInRange = (dateStr) => String(dateStr || '').slice(0, 4) === String(year);
  return { buckets, keyOf, dateInRange, inRange: all.filter(b => dateInRange(b.date)), range: String(year), unit: 'Month' };
}

function bookingMoneyInBreakdown(b) {
  const totalAmount = Math.max(0, Number(b && b.amount) || 0);
  const transportFee = Math.max(0, Number(b && b.transportFee) || 0);
  const addCost = Math.max(0, Number(b && b.addCost) || 0);
  const addGuestsCost = b && b.addGuestsCost != null
    ? Math.max(0, Number(b.addGuestsCost) || 0)
    : Math.max(0, (Number(b && b.addGuests) || 0) * 350);
  const basePkg = b && b.basePkgAmount != null
    ? Math.max(0, Number(b.basePkgAmount) || 0)
    : Math.max(0, totalAmount - transportFee - addCost - addGuestsCost);
  const damageFee = (b && b.status === 'Completed' && b.damageFeePaid && Number(b.damageFee) > 0)
    ? Number(b.damageFee)
    : 0;
  return {
    basePkg,
    transportFee,
    addCost,
    addGuestsCost,
    damageFee,
    total: basePkg + transportFee + addCost + addGuestsCost + damageFee
  };
}

function bookingCashCollected(b) {
  if (!b || b.status === 'Cancelled') return 0;
  if (Array.isArray(b.payments) && b.payments.length > 0) {
    return Math.round(
      b.payments
        .filter(p => ['verified', 'paid', 'succeeded'].includes(String(p.status || '').toLowerCase()))
        .reduce((s, p) => s + (Number(p.amount) || 0), 0) * 100
    ) / 100;
  }
  if (typeof window !== 'undefined' && typeof window.bookingCollectedAmount === 'function') {
    return window.bookingCollectedAmount(b);
  }
  if (b.status === 'Completed') return bookingRevenue(b);
  if (b.paid) {
    if (b.paymentOption === 'down') return Math.min(Number(b.amount) || 0, Number(b.amountDue || b.dp) || 0);
    return Number(b.amount) || 0;
  }
  return 0;
}

function bookingBalanceDue(b) {
  if (!b || b.status === 'Cancelled') return 0;
  if (Array.isArray(b.payments) && b.payments.length > 0) {
    const dmg = Number(b.damageFee) > 0 ? Number(b.damageFee) : 0;
    const contractTotal = (Number(b.amount) || 0) + dmg;
    return Math.max(0, Math.round((contractTotal - bookingCashCollected(b)) * 100) / 100);
  }
  if (typeof window !== 'undefined' && typeof window.bookingBalanceAmount === 'function') {
    return window.bookingBalanceAmount(b);
  }
  if (b.status !== 'Confirmed') return 0;
  return Math.max(0, (Number(b.amount) || 0) - bookingCashCollected(b));
}

function bookingRevenue(b) {
  const base = Number(b && b.amount) || 0;
  const dmg = (b && b.status === 'Completed' && b.damageFeePaid && Number(b.damageFee) > 0) ? Number(b.damageFee) : 0;
  return base + dmg;
}

function computeInventoryCostLookup() {
  const map = new Map();
  const inv = Array.isArray(data && data.inventory) ? data.inventory : [];
  inv.forEach(item => {
    const cost = Math.max(0, Number(item.costPerUnit ?? item.cost_per_unit ?? 0) || 0);
    if (item.id != null) map.set(String(item.id), cost);
    if (item.name) map.set('name:' + String(item.name).toLowerCase(), cost);
  });
  return map;
}

function isPurchaseMovementFallback(mv) {
  const qty = Number(mv && mv.change_qty) || 0;
  const itemType = String(mv && mv.item_type || '').toLowerCase();
  if (qty <= 0 || (itemType !== 'inventory' && itemType !== 'ingredient' && itemType !== 'asset')) return false;
  const reason = String(mv && mv.reason || '').trim();
  if (!reason) return false;
  if (/(seed|initial|restored|booking|adjust|correction|opening|transfer|repair|dispose|damag)/i.test(reason)) return false;
  return /^(purchased\b|restock)/i.test(reason);
}

function collectMoneyOutEntries(dateInRange) {
  const entries = [];
  const costLookup = computeInventoryCostLookup();
  const coveredRefKeys = new Set();
  const coveredSourceIds = new Set();

  salesExpensesCache.forEach(exp => {
    if (exp.reference_key) coveredRefKeys.add(String(exp.reference_key));
    if (exp.source_id != null && (exp.source_type === 'inventory_purchase' || exp.source_type === 'asset_purchase')) {
      coveredSourceIds.add(String(exp.source_id));
    }
    const status = String(exp.status || 'active').toLowerCase();
    if (status === 'cancelled' || status === 'deleted') return;
    const d = String(exp.expenseDate || exp.expense_date || exp.createdAt || '').slice(0, 10);
    if (!dateInRange(d)) return;
    entries.push({
      id: exp.id,
      date: d,
      category: exp.category || 'Other Business Expense',
      description: exp.description || '',
      amount: Math.max(0, Number(exp.amount) || 0),
      source: exp.source_type || 'manual',
      itemName: exp.item_name || '',
      quantity: exp.quantity != null ? Number(exp.quantity) : null,
      unitCost: exp.unit_cost != null ? Number(exp.unit_cost) : null,
      supplier: exp.supplier || '',
      editable: true,
      deletable: true
    });
  });

  salesMovementsCache.forEach(mv => {
    if (coveredRefKeys.has('inv_mov:' + mv.id) || coveredSourceIds.has(String(mv.id))) return;
    if (!isPurchaseMovementFallback(mv)) return;
    const qty = Number(mv.change_qty) || 0;
    const d = String(mv.created_at || mv.createdAt || '').slice(0, 10);
    if (!dateInRange(d)) return;
    const unitCost = costLookup.get(String(mv.item_id)) ?? costLookup.get('name:' + String(mv.item_name || '').toLowerCase()) ?? 0;
    const totalCost = Math.round(qty * unitCost * 100) / 100;
    if (totalCost <= 0) return;
    entries.push({
      id: 'mv-' + mv.id,
      date: d,
      category: 'Inventory Restock & Ingredients',
      description: `${mv.item_name || 'Ingredient'} (+${qty} restocked${mv.reason ? ' · ' + mv.reason : ''})`,
      amount: totalCost,
      source: 'inventory_restock',
      editable: false,
      deletable: false
    });
  });

  return entries.sort((a, b) => String(b.date).localeCompare(String(a.date)));
}

function collectMoneyLossEntries(dateInRange, inRangeBookings) {
  const entries = [];
  const costLookup = computeInventoryCostLookup();
  const invList = Array.isArray(data && data.inventory) ? data.inventory : [];
  const todayStr = salesIso(new Date());

  // 1. Expired Perishable Stock currently in Inventory / FEFO batches
  if (typeof _salesGlobal.computeExpiredInventoryLosses === 'function') {
    const expiredStats = _salesGlobal.computeExpiredInventoryLosses(invList);
    (expiredStats.details || []).forEach((d, idx) => {
      if (!(Number(d.lossAmount) > 0)) return;
      entries.push({
        id: 'exp-inv-' + idx,
        date: d.expiryDate || todayStr,
        category: 'Expired Perishable Stock',
        description: `${d.name} (expired ${d.expiryDate || 'lot'})`,
        qtyInfo: `${d.expiredQty} ${d.unit || 'units'}`,
        amount: Math.round(Number(d.lossAmount) * 100) / 100
      });
    });
  } else {
    invList.forEach((item, idx) => {
      if (!item || item.archived || !item.isPerishable) return;
      const defaultCost = Math.max(0, Number(item.costPerUnit ?? item.cost_per_unit ?? 0) || 0);
      const lots = Array.isArray(item.batches) ? item.batches : [];
      if (lots.length > 0) {
        lots.forEach((lot, lidx) => {
          const rem = Math.max(0, Number(lot.qty_remaining) || 0);
          const exp = lot.expiry_date ? String(lot.expiry_date).slice(0, 10) : '';
          if (rem > 0 && exp && exp <= todayStr) {
            const uCost = Number(lot.unit_cost) > 0 ? Number(lot.unit_cost) : defaultCost;
            const loss = Math.round(rem * uCost * 100) / 100;
            if (loss > 0) {
              entries.push({
                id: `exp-lot-${idx}-${lidx}`,
                date: exp,
                category: 'Expired Perishable Stock',
                description: `${item.name} (${lot.batch_code || 'Lot'})`,
                qtyInfo: `${rem} ${item.unit || 'units'}`,
                amount: loss
              });
            }
          }
        });
      } else {
        const exp = String(item.expiryDate ?? item.expiry_date ?? '').slice(0, 10);
        const qty = Math.max(0, Number(item.stock) || 0);
        if (exp && exp <= todayStr && qty > 0) {
          const loss = Math.round(qty * defaultCost * 100) / 100;
          if (loss > 0) {
            entries.push({
              id: 'exp-item-' + idx,
              date: exp,
              category: 'Expired Perishable Stock',
              description: `${item.name} (expired ${exp})`,
              qtyInfo: `${qty} ${item.unit || 'units'}`,
              amount: loss
            });
          }
        }
      }
    });
  }

  // 2. Disposed / Spoiled Inventory Write-offs in selected period
  salesMovementsCache.forEach(mv => {
    const chg = Number(mv && mv.change_qty) || 0;
    const reason = String(mv && mv.reason || '').trim();
    if (chg >= 0 || !/(dispos|expir|spoil|waste|loss|write.?off)/i.test(reason)) return;
    const d = String(mv.created_at || mv.createdAt || '').slice(0, 10);
    if (!dateInRange(d)) return;
    const qty = Math.abs(chg);
    const unitCost = costLookup.get(String(mv.item_id)) ?? costLookup.get('name:' + String(mv.item_name || '').toLowerCase()) ?? 0;
    const loss = Math.round(qty * unitCost * 100) / 100;
    if (loss <= 0) return;
    entries.push({
      id: 'mv-loss-' + mv.id,
      date: d,
      category: 'Disposed / Spoiled Stock',
      description: `${mv.item_name || 'Inventory Item'} (${reason})`,
      qtyInfo: `${qty} disposed`,
      amount: loss
    });
  });

  // 3. Unpaid Damaged Asset / Event Losses in selected period
  (Array.isArray(inRangeBookings) ? inRangeBookings : []).forEach(b => {
    if (!b || b.status !== 'Completed') return;
    const dmg = Number(b.damageFee) || 0;
    if (dmg > 0 && !b.damageFeePaid) {
      entries.push({
        id: 'bk-dmg-loss-' + b.id,
        date: String(b.date || '').slice(0, 10),
        category: 'Unpaid Damage Losses',
        description: `${b.client || 'Booking'} (${b.id}) — uncollected damage fee`,
        qtyInfo: b.damageConflictNotes || 'Unpaid damage',
        amount: Math.round(dmg * 100) / 100
      });
    }
  });

  return entries.sort((a, b) => String(b.date).localeCompare(String(a.date)));
}

function buildSmoothSvgPath(points, minY, maxY) {
  if (!points.length) return '';
  if (points.length === 1) return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i === 0 ? 0 : i - 1];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[i + 2 < points.length ? i + 2 : points.length - 1];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    let cp1y = p1.y + (p2.y - p0.y) / 6;
    let cp2y = p2.y - (p3.y - p1.y) / 6;
    const low = Math.min(p1.y, p2.y);
    const high = Math.max(p1.y, p2.y);
    cp1y = Math.max(minY, Math.min(maxY, Math.max(low, Math.min(high, cp1y))));
    cp2y = Math.max(minY, Math.min(maxY, Math.max(low, Math.min(high, cp2y))));
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

function salesFormatAxisVal(v, isCurrency) {
  if (!isCurrency) return String(Math.round(v));
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (abs >= 1000000) return sign + '\u20b1' + (abs / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (abs >= 1000) return sign + '\u20b1' + (abs / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  return sign + '\u20b1' + Math.round(abs);
}

_salesGlobal._salesHoverPoint = function (chartId, idx) {
  const tip = document.getElementById(chartId + '-tooltip');
  const store = _salesGlobal._salesChartTooltipData && _salesGlobal._salesChartTooltipData[chartId];
  if (!tip || !store || !store[idx]) return;
  tip.innerHTML = store[idx];
  const container = document.getElementById(chartId);
  if (container) {
    container.querySelectorAll('.sales-svg-guide').forEach((line, i) => {
      line.setAttribute('opacity', i === idx ? '0.9' : '0');
    });
  }
};

function salesLineChart(chartId, buckets, seriesList, options) {
  const isCurrency = Boolean(options && options.isCurrency);
  const formatter = (options && options.formatter) || fmtMoney;
  const safeId = String(chartId || 'chart').replace(/[^a-zA-Z0-9_-]/g, '');

  const allVals = seriesList.flatMap(s => s.values);
  let rawMin = Math.min(0, ...allVals);
  let rawMax = Math.max(isCurrency ? 1000 : 4, ...allVals);
  if (rawMax === rawMin) rawMax = rawMin + (isCurrency ? 1000 : 4);
  const span = rawMax - rawMin;
  const maxVal = rawMax + span * 0.08;
  const minVal = rawMin < 0 ? rawMin - span * 0.08 : 0;

  const W = 820;
  const H = 225;
  const pad = { top: 18, right: 24, bottom: 34, left: 68 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const yOf = (val) => pad.top + ((maxVal - val) / (maxVal - minVal || 1)) * plotH;
  const xOf = (i) => (buckets.length <= 1 ? pad.left + plotW / 2 : pad.left + (i / (buckets.length - 1)) * plotW);
  const zeroY = Math.max(pad.top, Math.min(pad.top + plotH, yOf(0)));

  // Y grid ticks (5 levels)
  const ticks = [];
  for (let t = 0; t <= 4; t++) {
    const val = minVal + ((maxVal - minVal) * t) / 4;
    const y = yOf(val);
    ticks.push(`
      <line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}" stroke="${Math.abs(val) < 0.01 ? '#c9b38c' : '#eadfcd'}" stroke-dasharray="${Math.abs(val) < 0.01 ? '' : '4 4'}" stroke-width="1"/>
      <text x="${pad.left - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#6f5d44">${auditEscape(salesFormatAxisVal(val, isCurrency))}</text>`);
  }

  // Tooltip payloads per bucket
  _salesGlobal._salesChartTooltipData = _salesGlobal._salesChartTooltipData || {};
  const tooltipList = buckets.map((b, i) => {
    const parts = seriesList.map(s => `<span style="color:${s.color};font-weight:700">${auditEscape(s.label)}: ${auditEscape(formatter(s.values[i] || 0))}</span>`);
    return `<strong>${auditEscape(b.title)}:</strong> ${parts.join(' &middot; ')}`;
  });
  _salesGlobal._salesChartTooltipData[safeId] = tooltipList;

  const defaultIdx = (() => {
    for (let i = buckets.length - 1; i >= 0; i--) {
      if (seriesList.some(s => (s.values[i] || 0) !== 0)) return i;
    }
    return Math.max(0, buckets.length - 1);
  })();

  const defs = seriesList.map((s, idx) => s.area ? `
    <linearGradient id="${safeId}-grad-${idx}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${s.color}" stop-opacity="0.24"/>
      <stop offset="100%" stop-color="${s.color}" stop-opacity="0.02"/>
    </linearGradient>` : '').join('');

  const paths = seriesList.map((s, idx) => {
    const pts = buckets.map((_, i) => ({ x: xOf(i), y: yOf(s.values[i] || 0) }));
    const linePath = buildSmoothSvgPath(pts, pad.top, pad.top + plotH);
    const areaPath = s.area && pts.length
      ? `${linePath} L ${pts[pts.length - 1].x.toFixed(1)} ${zeroY.toFixed(1)} L ${pts[0].x.toFixed(1)} ${zeroY.toFixed(1)} Z`
      : '';
    const dots = pts.map((p, i) => `
      <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${s.values[i] ? 4.5 : 3}" fill="#fffdf8" stroke="${s.color}" stroke-width="2.5">
        <title>${auditEscape(bLabel(buckets[i], s, formatter(s.values[i] || 0)))}</title>
      </circle>`).join('');
    return `
      ${areaPath ? `<path d="${areaPath}" fill="url(#${safeId}-grad-${idx})"/>` : ''}
      <path d="${linePath}" fill="none" stroke="${s.color}" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"${s.dashed ? ' stroke-dasharray="6 4"' : ''}/>
      ${dots}`;
  }).join('');

  const stepW = buckets.length > 1 ? plotW / (buckets.length - 1) : plotW;
  const hitZones = buckets.map((b, i) => {
    const x = xOf(i);
    const zoneX = Math.max(pad.left, x - stepW / 2);
    const zoneW = Math.min(W - pad.right, x + stepW / 2) - zoneX;
    return `
      <line class="sales-svg-guide" x1="${x.toFixed(1)}" y1="${pad.top}" x2="${x.toFixed(1)}" y2="${pad.top + plotH}" stroke="#b89352" stroke-width="1.2" stroke-dasharray="3 3" opacity="${i === defaultIdx ? '0.9' : '0'}"/>
      <text x="${x.toFixed(1)}" y="${H - 10}" text-anchor="middle" font-size="11.5" font-weight="600" fill="#5a4526">${auditEscape(b.label)}</text>
      <rect x="${zoneX.toFixed(1)}" y="${pad.top}" width="${Math.max(10, zoneW).toFixed(1)}" height="${plotH + 22}" fill="transparent" style="cursor:pointer" onmouseenter="_salesHoverPoint('${safeId}', ${i})" onclick="_salesHoverPoint('${safeId}', ${i})"/>`;
  }).join('');

  const legend = seriesList.map(s => {
    const total = s.values.reduce((acc, v) => acc + (Number(v) || 0), 0);
    return `<span class="sales-legend-pill"><span class="sales-legend-dot" style="background:${s.color}"></span>${auditEscape(s.label)}: <strong>${auditEscape(formatter(total))}</strong></span>`;
  }).join('');

  return `
    <div class="sales-line-header">
      <div class="sales-line-legend">${legend}</div>
      <div class="sales-line-tooltip" id="${safeId}-tooltip">${tooltipList[defaultIdx] || 'Hover or click a point to inspect details'}</div>
    </div>
    <svg class="sales-line-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${auditEscape(options && options.ariaLabel || 'Line Chart')}">
      <defs>${defs}</defs>
      ${ticks.join('')}
      ${paths}
      ${hitZones}
    </svg>`;
}

function bLabel(bucket, series, formatted) {
  return `${bucket.title} — ${series.label}: ${formatted}`;
}

function renderProgressRows(containerId, items, totalBase, footerNote) {
  const el = document.getElementById(containerId);
  if (!el) return;
  const denom = totalBase > 0 ? totalBase : 1;
  const rowsHtml = items.map(item => {
    const pct = totalBase > 0 ? Math.round((item.amount / denom) * 1000) / 10 : 0;
    return `<div class="sales-source-row">
      <div class="sales-source-head">
        <span><strong>${auditEscape(item.label)}</strong> <span class="sales-source-meta">(${pct}%)</span></span>
        <strong style="color:${item.color || 'var(--dark)'}">${fmtMoney(item.amount)}</strong>
      </div>
      <div class="progress-bar"><div class="progress-fill" style="width:${Math.min(100, Math.round(pct))}%;background:${item.color || '#15803d'}"></div></div>
    </div>`;
  }).join('');
  el.innerHTML = rowsHtml + (footerNote || '');
}

function renderSalesAnalytics() {
  if (!salesDataLoaded && !salesDataFetchPromise && typeof fetch === 'function') {
    refreshSalesFinancialData(false);
  }
  const periodEl = document.getElementById('sales-period');
  if (!periodEl) return;
  const period = periodEl.value;
  document.getElementById('sales-year').style.display = period === 'monthly' ? '' : 'none';
  document.getElementById('sales-week').style.display = period === 'weekly' ? '' : 'none';

  const { buckets, keyOf, dateInRange, inRange, range, unit } = salesBuckets(period);
  const sold = inRange.filter(b => b.status === 'Completed');
  const activeConfirmed = inRange.filter(b => b.status === 'Confirmed');
  const indexByKey = new Map(buckets.map((b, i) => [b.key, i]));

  const moneyIn = new Array(buckets.length).fill(0);
  const moneyOut = new Array(buckets.length).fill(0);
  const counts = new Array(buckets.length).fill(0);

  let sumBasePkg = 0;
  let sumTransport = 0;
  let sumAddCost = 0;
  let sumAddGuests = 0;
  let sumDamageFees = 0;

  inRange.forEach(b => {
    const i = indexByKey.get(keyOf(b));
    if (i !== undefined) counts[i]++;
  });

  sold.forEach(b => {
    const bd = bookingMoneyInBreakdown(b);
    sumBasePkg += bd.basePkg;
    sumTransport += bd.transportFee;
    sumAddCost += bd.addCost;
    sumAddGuests += bd.addGuestsCost;
    sumDamageFees += bd.damageFee;
    const i = indexByKey.get(keyOf(b));
    if (i !== undefined) moneyIn[i] += bd.total;
  });

  const outEntries = collectMoneyOutEntries(dateInRange);
  outEntries.forEach(entry => {
    const k = salesKeyForDateStr(entry.date, period);
    const i = indexByKey.get(k);
    if (i !== undefined) moneyOut[i] += entry.amount;
  });

  const netSeries = buckets.map((_, i) => Math.round((moneyIn[i] - moneyOut[i]) * 100) / 100);
  const totalMoneyIn = moneyIn.reduce((s, n) => s + n, 0);
  const totalMoneyOut = moneyOut.reduce((s, n) => s + n, 0);
  const netProfit = Math.round((totalMoneyIn - totalMoneyOut) * 100) / 100;
  const best = moneyIn.indexOf(Math.max(...moneyIn));

  const confirmedDeposits = activeConfirmed.reduce((s, b) => {
    const cash = bookingCashCollected(b);
    return s + cash;
  }, 0);
  const cashCollected = Math.round(inRange.reduce((s, b) => s + bookingCashCollected(b), 0) * 100) / 100;
  const totalBalanceDue = Math.round(inRange.reduce((s, b) => s + bookingBalanceDue(b), 0) * 100) / 100;

  document.getElementById('sales-range').textContent = range;
  const totalEl = document.getElementById('sales-total');
  totalEl.textContent = fmtMoney(totalMoneyIn);
  if (totalEl && totalEl.parentElement) {
    let dmgSub = totalEl.parentElement.querySelector('#sales-damage-sub');
    if (!dmgSub) {
      dmgSub = document.createElement('div');
      dmgSub.id = 'sales-damage-sub';
      dmgSub.style.cssText = 'font-size:11px;color:var(--text-muted);margin-top:3px';
      totalEl.parentElement.appendChild(dmgSub);
    }
    const subNotes = [];
    if (cashCollected > 0 || totalBalanceDue > 0) {
      subNotes.push(`Cash Collected: ${fmtMoney(cashCollected)}`);
      subNotes.push(`Balance Due: ${fmtMoney(totalBalanceDue)}`);
    }
    if (sumTransport > 0) subNotes.push(`Transport: ${fmtMoney(sumTransport)}`);
    if (sumDamageFees > 0) subNotes.push(`Damages: ${fmtMoney(sumDamageFees)}`);
    dmgSub.textContent = subNotes.join(' · ');
  }

  const outEl = document.getElementById('sales-money-out');
  if (outEl) outEl.textContent = fmtMoney(totalMoneyOut);

  const lossEntries = collectMoneyLossEntries(dateInRange, inRange);
  const totalMoneyLosses = Math.round(lossEntries.reduce((s, e) => s + e.amount, 0) * 100) / 100;
  const lossesEl = document.getElementById('sales-money-losses');
  if (lossesEl) lossesEl.textContent = fmtMoney(totalMoneyLosses);
  const lossesBadgeEl = document.getElementById('sales-money-losses-badge');
  if (lossesBadgeEl) lossesBadgeEl.textContent = 'Total Losses: ' + fmtMoney(totalMoneyLosses);

  const lossByCat = new Map();
  lossEntries.forEach(e => lossByCat.set(e.category, Math.round(((lossByCat.get(e.category) || 0) + e.amount) * 100) / 100));
  const lossesSubEl = document.getElementById('sales-money-losses-sub');
  if (lossesSubEl) {
    lossesSubEl.textContent = lossByCat.size
      ? Array.from(lossByCat.entries()).map(([cat, amt]) => `${cat.split(' ')[0]}: ${fmtMoney(amt)}`).join(' · ')
      : 'No recorded losses';
  }

  const profitEl = document.getElementById('sales-profit');
  if (profitEl) {
    profitEl.textContent = (netProfit < 0 ? '-' : '') + fmtMoney(Math.abs(netProfit));
    profitEl.style.color = netProfit < 0 ? '#b42318' : '#1d4ed8';
  }
  const netAfterLossesEl = document.getElementById('sales-net-after-losses');
  if (netAfterLossesEl) {
    const netAfter = Math.round((netProfit - totalMoneyLosses) * 100) / 100;
    netAfterLossesEl.textContent = totalMoneyLosses > 0
      ? `After Losses: ${netAfter < 0 ? '-' : ''}${fmtMoney(Math.abs(netAfter))}`
      : '';
  }

  document.getElementById('sales-bookings').textContent = inRange.length;
  document.getElementById('sales-avg').textContent = fmtMoney(sold.length ? Math.round(totalMoneyIn / sold.length) : 0);
  document.getElementById('sales-best-label').textContent = 'Best ' + unit;
  document.getElementById('sales-best').textContent = totalMoneyIn > 0 ? buckets[best].label : '-';
  document.getElementById('sales-title-rev').textContent = '📈 Financial Flow per ' + unit + ' (Money In vs Money Out & Net Profit)';
  document.getElementById('sales-title-count').textContent = '🗓️ Bookings Trend per ' + unit;

  document.getElementById('sales-month-chart').innerHTML = salesLineChart('sales-month-chart', buckets, [
    { label: 'Money In (Sales)', color: '#15803d', values: moneyIn, area: true },
    { label: 'Money Out (Costs)', color: '#b42318', values: moneyOut },
    { label: 'Net Profit', color: '#1d4ed8', values: netSeries, dashed: true }
  ], { isCurrency: true, formatter: fmtMoney, ariaLabel: 'Financial Flow Line Chart' });

  document.getElementById('sales-count-chart').innerHTML = salesLineChart('sales-count-chart', buckets, [
    { label: 'Total Bookings', color: '#9a6b24', values: counts, area: true }
  ], { isCurrency: false, formatter: (n) => `${n} booking${n === 1 ? '' : 's'}`, ariaLabel: 'Bookings Line Chart' });

  // Money In Sources breakdown
  renderProgressRows('sales-money-in-sources', [
    { label: 'Base Catering Packages', amount: sumBasePkg, color: '#15803d' },
    { label: 'Transport Fees (Delivery & Setup)', amount: sumTransport, color: '#0284c7' },
    { label: 'Additional Menus & Special Requests', amount: sumAddCost, color: '#9333ea' },
    { label: 'Additional Guests (₱350/pax)', amount: sumAddGuests, color: '#d97706' },
    { label: 'Paid Damage / Conflict Fees', amount: sumDamageFees, color: '#dc2626' }
  ], totalMoneyIn, `${(cashCollected > 0 || totalBalanceDue > 0)
    ? `<div class="sales-summary-note"><span><strong>Cash Collected</strong> (Verified): <strong>${fmtMoney(cashCollected)}</strong></span><span><strong>Balance Due:</strong> <strong style="color:${totalBalanceDue > 0 ? '#b42318' : '#15803d'}">${fmtMoney(totalBalanceDue)}</strong></span></div>`
    : ''}${confirmedDeposits > 0
    ? `<div class="sales-summary-note"><span><strong>Confirmed Deposits Held</strong> (Upcoming events)</span><strong>${fmtMoney(confirmedDeposits)}</strong></div>`
    : `<div class="sales-summary-note"><span>Completed Events Included: <strong>${sold.length}</strong></span><span>Avg/Event: <strong>${fmtMoney(sold.length ? Math.round(totalMoneyIn / sold.length) : 0)}</strong></span></div>`}`);

  // Money Out breakdown by category
  const outByCat = new Map();
  outEntries.forEach(e => {
    outByCat.set(e.category, (outByCat.get(e.category) || 0) + e.amount);
  });
  const outItems = Array.from(outByCat.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([label, amount], idx) => ({
      label,
      amount,
      color: idx === 0 ? '#b42318' : idx === 1 ? '#dc2626' : '#ea580c'
    }));
  if (!outItems.length) {
    outItems.push({ label: 'No Money Out recorded for this period yet', amount: 0, color: '#9ca3af' });
  }
  renderProgressRows('sales-money-out-sources', outItems, totalMoneyOut, '');

  const lossesSourcesEl = document.getElementById('sales-money-losses-sources');
  if (lossesSourcesEl) {
    const lossItems = Array.from(lossByCat.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([label, amount], idx) => ({
        label,
        amount,
        color: idx === 0 ? '#991b1b' : idx === 1 ? '#b45309' : '#dc2626'
      }));
    if (!lossItems.length) {
      lossItems.push({ label: 'No inventory expiry, disposal, or unpaid damage losses', amount: 0, color: '#9ca3af' });
    }
    renderProgressRows('sales-money-losses-sources', lossItems, totalMoneyLosses, '');
  }

  const lossesTbody = document.getElementById('sales-money-losses-tbody');
  if (lossesTbody) {
    lossesTbody.innerHTML = lossEntries.length
      ? lossEntries.slice(0, 20).map(e => `<tr>
          <td>${auditEscape(e.date || '—')}</td>
          <td><strong>${auditEscape(e.category)}</strong><br><small style="color:var(--text-muted)">${auditEscape(e.description || '—')}</small></td>
          <td>${auditEscape(e.qtyInfo || '—')}</td>
          <td><strong style="color:#991b1b">-${fmtMoney(e.amount)}</strong></td>
        </tr>`).join('')
      : '<tr><td colspan="4" style="color:var(--text-muted)">No money losses recorded (no expired items, disposals, or unpaid damage losses).</td></tr>';
  }

  const expTbody = document.getElementById('sales-expenses-tbody');
  if (expTbody) {
    expTbody.innerHTML = outEntries.length
      ? outEntries.slice(0, 20).map(e => `<tr>
          <td>${auditEscape(e.date)}</td>
          <td><strong>${auditEscape(e.category)}</strong><br><small style="color:var(--text-muted)">${auditEscape(e.description || '—')}</small></td>
          <td><strong style="color:#b42318">-${fmtMoney(e.amount)}</strong></td>
          <td style="white-space:nowrap">${e.deletable
            ? `${e.editable ? `<button type="button" class="btn btn-outline btn-sm" onclick="openExpenseModal(${Number(e.id)})" title="Edit expense">Edit</button> ` : ''}<button type="button" class="btn btn-outline btn-sm" onclick="deleteExpense(${Number(e.id)}, '${auditEscape(e.source || 'manual')}')" title="${e.source && e.source !== 'manual' ? 'Cancel purchase expense' : 'Delete expense'}">✕</button>`
            : '<small style="color:var(--text-muted)">Auto</small>'}</td>
        </tr>`).join('')
      : '<tr><td colspan="4" style="color:var(--text-muted)">No recorded expenses or stock purchases for this period.</td></tr>';
  }

  const statuses = ['Pending', 'Confirmed', 'Completed', 'Cancelled'];
  const statusCls = { Pending: 'fill-warning', Confirmed: 'fill-success', Completed: 'fill-success', Cancelled: 'fill-danger' };
  const totalBookings = inRange.length || 1;
  document.getElementById('sales-by-status').innerHTML = statuses.map(s => {
    const n = inRange.filter(b => b.status === s).length;
    return `<div style="margin-bottom:12px">
      <div style="display:flex;justify-content:space-between;font-size:14px;margin-bottom:4px"><span>${s}</span><strong>${n}</strong></div>
      <div class="progress-bar"><div class="progress-fill ${statusCls[s]}" style="width:${Math.round(n / totalBookings * 100)}%"></div></div>
    </div>`;
  }).join('');

  const byType = {};
  sold.forEach(b => {
    const key = b.event || 'Other';
    byType[key] = byType[key] || { count: 0, amount: 0 };
    byType[key].count++;
    byType[key].amount += bookingRevenue(b);
  });
  const rows = Object.entries(byType).sort((a, b) => b[1].amount - a[1].amount);
  document.getElementById('sales-by-type').innerHTML = rows.length
    ? rows.map(([type, v]) => `<tr><td>${auditEscape(type)}</td><td>${v.count}</td><td><strong>${fmtMoney(v.amount)}</strong></td></tr>`).join('')
    : '<tr><td colspan="3">No sales recorded for this period.</td></tr>';
}

let editingExpenseId = null;

function openExpenseModal(expenseId) {
  editingExpenseId = Number(expenseId) > 0 ? Number(expenseId) : null;
  const existing = editingExpenseId
    ? salesExpensesCache.find(x => Number(x.id) === editingExpenseId)
    : null;
  const catEl = document.getElementById('exp-cat');
  const descEl = document.getElementById('exp-desc');
  const amtEl = document.getElementById('exp-amount');
  const dateEl = document.getElementById('exp-date');
  if (existing) {
    if (catEl) {
      if (![...catEl.options].some(o => o.value === existing.category)) {
        const opt = document.createElement('option');
        opt.value = existing.category;
        opt.textContent = existing.category;
        catEl.appendChild(opt);
      }
      catEl.value = existing.category || 'Other Business Expense';
    }
    if (descEl) descEl.value = existing.description || '';
    if (amtEl) amtEl.value = existing.amount != null ? String(existing.amount) : '';
    if (dateEl) dateEl.value = String(existing.expense_date || existing.expenseDate || salesIso(new Date())).slice(0, 10);
  } else {
    if (descEl) descEl.value = '';
    if (amtEl) amtEl.value = '';
    if (dateEl) dateEl.value = salesIso(new Date());
  }
  if (typeof openModal === 'function') openModal('expense-modal');
}

async function saveExpense() {
  const category = document.getElementById('exp-cat')?.value || 'Other Business Expense';
  const description = String(document.getElementById('exp-desc')?.value || '').trim();
  const amount = Number(document.getElementById('exp-amount')?.value || 0);
  const expenseDate = document.getElementById('exp-date')?.value || salesIso(new Date());
  if (!description || !Number.isFinite(amount) || amount <= 0) {
    if (typeof notify === 'function') notify('Please enter description and a valid amount greater than 0.', '⚠️');
    return;
  }
  const apiBase = typeof API !== 'undefined' ? API : '';
  const url = editingExpenseId
    ? `${apiBase}/settings/expenses/${editingExpenseId}`
    : `${apiBase}/settings/expenses`;
  const method = editingExpenseId ? 'PUT' : 'POST';
  try {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ category, description, amount, expenseDate })
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.error || 'Failed to save expense');
    editingExpenseId = null;
    if (typeof closeModal === 'function') closeModal('expense-modal');
    if (typeof notify === 'function') notify(method === 'PUT' ? 'Money Out updated!' : 'Business Money Out recorded!', '✅');
    await refreshSalesFinancialData(true);
  } catch (e) {
    if (typeof notify === 'function') notify(e.message || 'Could not save expense.', '❌');
  }
}

async function deleteExpense(id, sourceType) {
  if (!id || typeof fetch !== 'function') return;
  const isPurchase = sourceType && sourceType !== 'manual';
  const msg = isPurchase
    ? 'Cancel this inventory purchase Money Out record? (Stock remains untouched unless adjusted in Inventory.)'
    : 'Delete this Money Out entry?';
  if (typeof confirm === 'function' && !confirm(msg)) return;
  const apiBase = typeof API !== 'undefined' ? API : '';
  try {
    const res = isPurchase
      ? await fetch(`${apiBase}/settings/expenses/${Number(id)}/cancel`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ revertStock: false })
        })
      : await fetch(`${apiBase}/settings/expenses/${Number(id)}`, { method: 'DELETE' });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.error || 'Action failed');
    if (typeof notify === 'function') notify(isPurchase ? 'Purchase expense cancelled.' : 'Expense removed.', '🗑️');
    await refreshSalesFinancialData(true);
  } catch (e) {
    if (typeof notify === 'function') notify(e.message || 'Could not delete expense.', '❌');
  }
}

function exportSalesData(format) {
  const period = document.getElementById('sales-period').value;
  const { buckets, keyOf, dateInRange, inRange, range, unit } = salesBuckets(period);
  const idx = new Map(buckets.map((b, i) => [b.key, i]));
  const moneyIn = new Array(buckets.length).fill(0);
  const moneyOut = new Array(buckets.length).fill(0);
  const counts = new Array(buckets.length).fill(0);
  inRange.forEach(b => {
    const i = idx.get(keyOf(b));
    if (i === undefined) return;
    counts[i]++;
    if (b.status === 'Completed') moneyIn[i] += bookingRevenue(b);
  });
  collectMoneyOutEntries(dateInRange).forEach(entry => {
    const i = idx.get(salesKeyForDateStr(entry.date, period));
    if (i !== undefined) moneyOut[i] += entry.amount;
  });
  const totalIn = moneyIn.reduce((s, n) => s + n, 0);
  const totalOut = moneyOut.reduce((s, n) => s + n, 0);
  const rows = [[unit, 'Bookings', 'Money In (Sales)', 'Money Out (Costs)', 'Net Profit']]
    .concat(buckets.map((b, i) => [b.label, counts[i], moneyIn[i], moneyOut[i], Number((moneyIn[i] - moneyOut[i]).toFixed(2))]))
    .concat([['Total', counts.reduce((s, n) => s + n, 0), totalIn, totalOut, Number((totalIn - totalOut).toFixed(2))]]);
  const name = 'sales-' + period + '-' + String(range).replace(/[^\w]+/g, '-');
  if (format === 'xlsx') NardsExport.xlsx(name, [{ name: 'Sales & Cash Flow', rows }]);
  else NardsExport.csv(name, rows);
}
