// Shared operational expansions across Admin, Manager, and Staff portals:
// 1) Real-time Inventory expiration & perishables, disposal, readiness & stock movement log
// 2) Manager -> Admin approval queue for Inventory, Assets, Packages & Dishes mutations
// 3) Catering Assets Damaged section & Booking Completion Conflict/Damage Tracker
// 4) Expanded Business Reports (Sales + Paid Damage Fees + Inventory/Expiry/Damaged + Financial Projections)
// 5) Grouped Hub Sub-Tabs, Compact Alerts, Printable Event Sheet & Admin Booking Advisory
(function () {
  'use strict';

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function money(n) {
    return typeof window.fmtMoney === 'function'
      ? window.fmtMoney(n)
      : ('₱' + Number(n || 0).toLocaleString('en-PH'));
  }

  function apiBase() {
    return typeof window.API === 'string' ? window.API : '';
  }

  function currentUser() {
    try { return JSON.parse(sessionStorage.getItem('nards_internal_user') || 'null') || {}; } catch (e) { return {}; }
  }

  function manilaTodayStr() {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
  }

  window.getExpiryInfo = function (ing) {
    if (!ing || !ing.isPerishable) {
      return { key: 'none', label: 'Non-Perishable', cls: '', style: 'background:#f2eee6;color:#655a4a' };
    }
    const exp = String(ing.expiryDate || '').slice(0, 10);
    if (!exp) {
      return { key: 'missing', label: 'No Expiry Set', cls: 'badge-warning', daysLeft: null };
    }
    const todayMs = new Date(manilaTodayStr() + 'T00:00:00Z').getTime();
    const expMs = new Date(exp + 'T00:00:00Z').getTime();
    const daysLeft = Math.round((expMs - todayMs) / 86400000);
    if (daysLeft < 0) {
      return { key: 'expired', label: 'Expired (' + Math.abs(daysLeft) + 'd ago)', cls: 'badge-danger', daysLeft };
    }
    if (daysLeft === 0) {
      return { key: 'expired', label: 'Expires Today!', cls: 'badge-danger', daysLeft: 0 };
    }
    if (daysLeft <= 3) {
      return { key: 'soon', label: 'Expiring in ' + daysLeft + 'd', cls: 'badge-warning', daysLeft };
    }
    return { key: 'fresh', label: 'Fresh (' + daysLeft + 'd left)', cls: 'badge-success', daysLeft };
  };

  window.computeExpiredInventoryLosses = function (invList) {
    const today = manilaTodayStr();
    const list = Array.isArray(invList) ? invList : ((window.data && Array.isArray(window.data.inventory)) ? window.data.inventory : []);
    let totalLossAmount = 0;
    let totalExpiredUnits = 0;
    const details = [];
    list.forEach(function (item) {
      if (!item || item.archived) return;
      const defaultUnitCost = Math.max(0, Number(item.costPerUnit) || 0);
      const lots = Array.isArray(item.batches) ? item.batches : [];
      if (lots.length > 0) {
        let itemQty = 0;
        let itemLoss = 0;
        const expiredLots = [];
        lots.forEach(function (lot) {
          const rem = Math.max(0, Number(lot.qty_remaining) || 0);
          const exp = lot.expiry_date ? String(lot.expiry_date).slice(0, 10) : '';
          if (rem > 0 && exp && exp <= today) {
            const uCost = Number(lot.unit_cost) > 0 ? Number(lot.unit_cost) : defaultUnitCost;
            const loss = Math.round(rem * uCost * 100) / 100;
            itemQty += rem;
            itemLoss += loss;
            expiredLots.push({ batchCode: lot.batch_code, qty: rem, expiryDate: exp, unitCost: uCost, loss });
          }
        });
        if (itemQty > 0) {
          totalExpiredUnits += itemQty;
          totalLossAmount += itemLoss;
          details.push({ name: item.name, unit: item.unit || 'pcs', expiredQty: itemQty, lossAmount: Math.round(itemLoss * 100) / 100, expiryDate: expiredLots[0].expiryDate, expiredLots: expiredLots });
        }
      } else {
        const expInfo = window.getExpiryInfo(item);
        const qty = Math.max(0, Number(item.stock) || 0);
        if (expInfo.key === 'expired' && qty > 0) {
          const loss = Math.round(qty * defaultUnitCost * 100) / 100;
          totalExpiredUnits += qty;
          totalLossAmount += loss;
          details.push({ name: item.name, unit: item.unit || 'pcs', expiredQty: qty, lossAmount: loss, expiryDate: String(item.expiryDate || '').slice(0, 10), expiredLots: [] });
        }
      }
    });
    return {
      totalLossAmount: Math.round(totalLossAmount * 100) / 100,
      totalExpiredUnits: Math.round(totalExpiredUnits * 1000) / 1000,
      expiredItemCount: details.length,
      details: details
    };
  };

  function bookingTotalWithDamages(b) {
    if (!b) return 0;
    const base = Number(b.amount) || 0;
    const dmg = (b.status === 'Completed' && b.damageFeePaid && Number(b.damageFee) > 0) ? Number(b.damageFee) : 0;
    return base + dmg;
  }
  window.bookingTotalWithDamages = bookingTotalWithDamages;

  function collectedAmount(b) {
    if (!b || b.status === 'Cancelled') return 0;
    if (Array.isArray(b.payments) && b.payments.length > 0) {
      return Math.round(
        b.payments
          .filter(function (p) { return ['verified', 'paid', 'succeeded'].includes(String(p.status || '').toLowerCase()); })
          .reduce(function (s, p) { return s + (Number(p.amount) || 0); }, 0) * 100
      ) / 100;
    }
    const total = bookingTotalWithDamages(b);
    if (b.status === 'Completed') return total;
    if (b.paid) {
      if (b.paymentOption === 'down') return Math.min(Number(b.amount) || 0, Number(b.amountDue || b.dp) || 0);
      return Number(b.amount) || 0;
    }
    return 0;
  }

  function balanceAmount(b) {
    if (!b || b.status === 'Cancelled') return 0;
    if (Array.isArray(b.payments) && b.payments.length > 0) {
      const dmg = Number(b.damageFee) > 0 ? Number(b.damageFee) : 0;
      const totalContract = (Number(b.amount) || 0) + dmg;
      return Math.max(0, Math.round((totalContract - collectedAmount(b)) * 100) / 100);
    }
    if (b.status === 'Completed' || b.status !== 'Confirmed') return 0;
    return Math.max(0, (Number(b.amount) || 0) - collectedAmount(b));
  }

  window.bookingCollectedAmount = collectedAmount;
  window.bookingBalanceAmount = balanceAmount;

  window.notifyStockShortages = function (response) {
    if (response && Array.isArray(response.stockShortages) && response.stockShortages.length) {
      const list = response.stockShortages.map(function (s) {
        return s.ingredient + ' (need ' + s.required + ', had ' + s.available + ')';
      }).join(', ');
      if (window.notify) {
        window.notify('Booking confirmed with insufficient stock for: ' + list + '. Please restock soon.', '⚠️');
      }
    }
  };

  /* -------------------------------- 1. Booking Deployment & Completion Modals */
  window.promptConfirmDeploymentAssets = async function (booking) {
    if (!booking) return { cancelled: true };
    let assets = [];
    try {
      const res = await fetch(apiBase() + '/assets', { cache: 'no-store' });
      if (res.ok) {
        const rows = await res.json().catch(function () { return []; });
        if (Array.isArray(rows)) assets = rows.filter(function (a) { return !Number(a.is_archived); });
      }
    } catch (e) {}
    if (!assets.length && Array.isArray(window.assetsList)) {
      assets = window.assetsList.filter(function (a) { return !Number(a.is_archived); });
    }
    const pkgMatch = Array.isArray(window.packagesList)
      ? window.packagesList.find(function (p) { return p.name === booking.package; })
      : null;
    const pkgDefaults = new Map();
    if (String(booking.id || '').startsWith('DB-')) {
      try {
        const dbId = String(booking.id).replace(/^DB-/, '');
        const bRes = await fetch(apiBase() + '/bookings/' + encodeURIComponent(dbId) + '/assets', { cache: 'no-store' });
        if (bRes.ok) {
          const bPayload = await bRes.json().catch(function () { return {}; });
          if (Array.isArray(bPayload.assets) && bPayload.assets.length) {
            bPayload.assets.forEach(function (ba) {
              pkgDefaults.set(Number(ba.asset_id), Math.max(0, Math.trunc(Number(ba.qty_required) || 0)));
            });
          }
        }
      } catch (e) {}
    }
    if (!pkgDefaults.size && pkgMatch && Array.isArray(pkgMatch.assets)) {
      pkgMatch.assets.forEach(function (pa) {
        pkgDefaults.set(Number(pa.asset_id), Math.max(0, Math.trunc(Number(pa.qty_required) || 0)));
      });
    }

    if (!window.Swal) {
      return { cancelled: false, deployedAssets: [] };
    }
    const rowsHtml = assets.length
      ? '<div style="margin:10px 0;border:1px solid #e6dcc8;border-radius:8px;max-height:300px;overflow-y:auto">' +
          '<div style="background:#faf6ed;padding:8px 10px;font-size:11.5px;font-weight:700;color:#5a4626;text-transform:uppercase;letter-spacing:.5px">Enter Catering Asset Quantities to Deploy for This Event</div>' +
          assets.map(function (a) {
            const avail = Math.max(0, Math.trunc(Number(a.quantity) || 0));
            const retail = Math.max(0, Number(a.retail_price) || 0);
            const suggested = Math.min(avail, pkgDefaults.get(Number(a.id)) || 0);
            return '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border-top:1px solid #f2eadb;font-size:13px">' +
              '<div><strong>' + esc(a.name) + '</strong><div style="font-size:11px;color:#706454">' + avail + ' ' + esc(a.unit || 'pcs') + ' available in inventory' + (retail > 0 ? ' &middot; Retail: ' + esc(money(retail)) + '/' + esc(a.unit || 'pc') : '') + '</div></div>' +
              '<div style="display:flex;align-items:center;gap:6px"><label style="font-size:11px;color:#666;margin:0">Deploy:</label>' +
              '<input type="number" class="swal-deploy-asset-qty" data-asset-id="' + esc(a.id) + '" data-avail="' + avail + '" data-name="' + esc(a.name) + '" min="0" max="' + avail + '" value="' + suggested + '" style="width:78px;padding:5px 8px;border:1px solid #d5cfc6;border-radius:6px;text-align:center"></div>' +
            '</div>';
          }).join('') +
        '</div>'
      : '<p style="font-size:13px;color:#666;margin:8px 0">No active catering assets in inventory yet. You can confirm this booking without deploying assets.</p>';

    const result = await window.Swal.fire({
      title: 'Confirm Booking & Asset Deployment',
      width: 560,
      html:
        '<div style="text-align:left">' +
          '<p style="font-size:13px;color:#555;margin:0 0 8px"><strong>' + esc(booking.client) + '</strong> &mdash; ' + esc(booking.event) + ' (' + esc(booking.package || 'No package') + ' &middot; ' + esc(booking.guests || 0) + ' pax)</p>' +
          rowsHtml +
          '<p style="font-size:11.5px;color:#706454;margin:6px 0 0">Deployed quantities will be deducted from usable Catering Assets upon confirmation and checked for returns/damages upon completion.</p>' +
        '</div>',
      showCancelButton: true,
      confirmButtonText: 'Confirm Booking & Deploy Assets',
      cancelButtonText: 'Go Back',
      confirmButtonColor: '#2563eb',
      reverseButtons: true,
      preConfirm: function () {
        const deployedAssets = [];
        let errorMsg = '';
        document.querySelectorAll('.swal-deploy-asset-qty').forEach(function (inp) {
          const avail = Number(inp.dataset.avail) || 0;
          const val = Math.trunc(Number(inp.value) || 0);
          if (val < 0 || val > avail) {
            errorMsg = (inp.dataset.name || 'Asset') + ' deploy quantity must be between 0 and ' + avail + '.';
          } else if (val > 0) {
            deployedAssets.push({ asset_id: Number(inp.dataset.assetId), qty_deployed: val });
          }
        });
        if (errorMsg) {
          window.Swal.showValidationMessage(errorMsg);
          return false;
        }
        return { deployedAssets: deployedAssets };
      }
    });
    if (!result.isConfirmed || !result.value) return { cancelled: true };
    return { cancelled: false, deployedAssets: result.value.deployedAssets || [] };
  };

  /* -------------------------------- Booking Completion Conflict / Damage Modal */
  window.promptCompletionConflicts = async function (booking) {
    if (!booking) return { cancelled: true };
    let dispatchedAssets = [];
    if (String(booking.id || '').startsWith('DB-')) {
      const dbId = String(booking.id).replace(/^DB-/, '');
      try {
        const res = await fetch(apiBase() + '/bookings/' + encodeURIComponent(dbId) + '/assets', { cache: 'no-store' });
        if (res.ok) {
          const payload = await res.json().catch(function () { return {}; });
          if (Array.isArray(payload.assets)) dispatchedAssets = payload.assets;
        }
      } catch (e) {}
    }
    if (!dispatchedAssets.length && booking.package && Array.isArray(window.packagesList)) {
      const pkg = window.packagesList.find(function (p) { return p.name === booking.package; });
      if (pkg && Array.isArray(pkg.assets)) dispatchedAssets = pkg.assets;
    }

    if (!window.Swal) {
      const feeRaw = window.prompt('Enter damaged asset fee (PHP, 0 if none):', '0');
      if (feeRaw === null) return { cancelled: true };
      const fee = Math.max(0, Number(feeRaw) || 0);
      return { cancelled: false, damagedAssets: [], damageFee: fee, damageFeePaid: fee > 0, conflictNotes: '' };
    }

    const completeCheckHtml = dispatchedAssets.length
      ? '<div style="margin:0 0 10px;padding:9px 12px;border-radius:8px;border:1px solid #b9dfc4;background:#eef9f1;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">' +
          '<label style="display:flex;align-items:center;gap:8px;font-size:13px;font-weight:700;color:#155e34;cursor:pointer;margin:0">' +
            '<input id="swal-assets-complete" type="checkbox" checked> Are all deployed assets complete (No Damages)?' +
          '</label>' +
          '<span id="swal-assets-status-tag" style="font-size:11.5px;font-weight:700;color:#155e34">Complete — Full Return</span>' +
        '</div>'
      : '';

    const assetRowsHtml = dispatchedAssets.length
      ? '<div style="margin:8px 0 12px;border:1px solid #e6dcc8;border-radius:8px;max-height:240px;overflow-y:auto">' +
          '<div style="background:#faf6ed;padding:8px 10px;font-size:11.5px;font-weight:700;color:#5a4626;text-transform:uppercase;letter-spacing:.5px">Deployed Assets Check &mdash; Verify Return &amp; Damages</div>' +
          dispatchedAssets.map(function (a, i) {
            const req = Math.max(0, Math.trunc(Number(a.qty_required) || 0));
            const assetLookup = Array.isArray(window.assetsList)
              ? window.assetsList.find(function (x) { return Number(x.id) === Number(a.asset_id); })
              : null;
            const retailPrice = Math.max(0, Number(a.retail_price != null ? a.retail_price : (assetLookup && assetLookup.retail_price)) || 0);
            const unitLabel = a.unit || (assetLookup && assetLookup.unit) || 'pcs';
            return '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border-top:1px solid #f2eadb;font-size:13px">' +
              '<div><strong>' + esc(a.name) + '</strong> <small style="color:#776c5d">(' + req + ' ' + esc(unitLabel) + ' deployed' + (retailPrice > 0 ? ' &middot; ' + esc(money(retailPrice)) + '/' + esc(unitLabel) : '') + ')</small>' +
              '<div class="dmg-preview-line" data-idx="' + i + '" style="font-size:11px;color:#1e6b34">Complete: all ' + req + ' return to inventory</div></div>' +
              '<div style="display:flex;align-items:center;gap:6px"><label style="font-size:11px;color:#666;margin:0">Damaged:</label>' +
              '<input type="number" class="swal-dmg-asset-qty" data-asset-id="' + esc(a.asset_id) + '" data-req="' + req + '" data-unit="' + esc(unitLabel) + '" data-retail="' + retailPrice + '" data-name="' + esc(a.name) + '" data-idx="' + i + '" min="0" max="' + req + '" value="0" style="width:72px;padding:5px 8px;border:1px solid #d5cfc6;border-radius:6px;text-align:center"></div>' +
            '</div>';
          }).join('') +
        '</div>'
      : '<p style="font-size:12.5px;color:#666;margin:0 0 10px">No assets were recorded as deployed for this booking. Record any completion notes or fees below if applicable.</p>';

    const result = await window.Swal.fire({
      title: 'Complete Booking & Asset Return Check',
      width: 590,
      html:
        '<div style="text-align:left">' +
          '<p style="font-size:13px;color:#555;margin:0 0 10px"><strong>' + esc(booking.client) + '</strong> &mdash; ' + esc(booking.event) + ' (' + esc(booking.package || 'No package') + ')</p>' +
          completeCheckHtml +
          assetRowsHtml +
          '<div style="display:grid;grid-template-columns:1fr auto;gap:10px;align-items:start;margin-bottom:10px">' +
            '<div><label style="display:block;font-size:12px;font-weight:700;margin-bottom:4px">Damage / Conflict Fee (&#8369;)</label>' +
            '<input id="swal-comp-fee" type="number" min="0" step="0.01" value="0" style="width:100%;padding:8px 10px;border:1px solid #d5cfc6;border-radius:8px;box-sizing:border-box">' +
            '<small id="swal-comp-fee-breakdown" style="display:block;font-size:11px;color:#706454;margin-top:4px"></small></div>' +
            '<label style="display:flex;align-items:center;gap:6px;padding:8px 10px;margin-top:20px;background:#faf6ed;border:1px solid #e6dcc8;border-radius:8px;font-size:12.5px;font-weight:600;cursor:pointer">' +
            '<input id="swal-comp-paid" type="checkbox" checked> Paid by Client</label>' +
          '</div>' +
          '<label style="display:block;font-size:12px;font-weight:700;margin-bottom:4px">Asset Return / Damage Notes (optional)</label>' +
          '<textarea id="swal-comp-notes" rows="2" maxlength="500" placeholder="e.g. All assets complete or 4 chairs damaged — auto-computed damage fee" style="width:100%;padding:8px 10px;border:1px solid #d5cfc6;border-radius:8px;box-sizing:border-box"></textarea>' +
          '<p style="font-size:11.5px;color:#706454;margin:8px 0 0">Damaged quantities stay out of usable inventory and appear in Damaged Assets. Auto-calculated fees are added to Sales Monitoring when paid.</p>' +
        '</div>',
      showCancelButton: true,
      confirmButtonText: 'Complete Booking',
      cancelButtonText: 'Go Back',
      confirmButtonColor: '#2d7a3a',
      didOpen: function () {
        const completeCb = document.getElementById('swal-assets-complete');
        const statusTag = document.getElementById('swal-assets-status-tag');
        const feeInp = document.getElementById('swal-comp-fee');
        const breakdownEl = document.getElementById('swal-comp-fee-breakdown');
        function refreshCompleteIndicator(syncFee) {
          let totalDmg = 0;
          let autoTotalFee = 0;
          const parts = [];
          document.querySelectorAll('.swal-dmg-asset-qty').forEach(function (inp) {
            const req = Number(inp.dataset.req) || 0;
            const dmg = Math.min(req, Math.max(0, Math.trunc(Number(inp.value) || 0)));
            const rp = Math.max(0, Number(inp.dataset.retail) || 0);
            totalDmg += dmg;
            if (dmg > 0) {
              const lineAmt = Math.round(dmg * rp * 100) / 100;
              autoTotalFee += lineAmt;
              if (rp > 0) parts.push(dmg + ' &times; ' + esc(inp.dataset.name || 'Asset') + ' (' + esc(money(rp)) + ') = ' + esc(money(lineAmt)));
            }
          });
          autoTotalFee = Math.round(autoTotalFee * 100) / 100;
          if (syncFee && feeInp) {
            feeInp.value = String(autoTotalFee);
          }
          if (breakdownEl) {
            breakdownEl.innerHTML = parts.length
              ? '<strong>Auto-calculated:</strong> ' + parts.join(' + ')
              : '';
          }
          if (completeCb) completeCb.checked = totalDmg === 0;
          if (statusTag) {
            statusTag.style.color = totalDmg === 0 ? '#155e34' : '#9b1c1c';
            statusTag.textContent = totalDmg === 0
              ? 'Complete — Full Return'
              : (totalDmg + ' Damaged Item(s)' + (autoTotalFee > 0 ? ' · ' + money(autoTotalFee) : ''));
          }
        }
        if (completeCb) {
          completeCb.addEventListener('change', function () {
            if (completeCb.checked) {
              document.querySelectorAll('.swal-dmg-asset-qty').forEach(function (inp) {
                inp.value = '0';
                inp.dispatchEvent(new Event('input'));
              });
              if (feeInp) feeInp.value = '0';
              if (breakdownEl) breakdownEl.innerHTML = '';
            }
          });
        }
        document.querySelectorAll('.swal-dmg-asset-qty').forEach(function (inp) {
          inp.addEventListener('input', function () {
            const req = Number(inp.dataset.req) || 0;
            const dmg = Math.min(req, Math.max(0, Math.trunc(Number(inp.value) || 0)));
            const rp = Math.max(0, Number(inp.dataset.retail) || 0);
            const ret = Math.max(0, req - dmg);
            const prev = document.querySelector('.dmg-preview-line[data-idx="' + inp.dataset.idx + '"]');
            if (prev) {
              prev.style.color = dmg > 0 ? '#9b1c1c' : '#1e6b34';
              prev.textContent = dmg > 0
                ? (ret + ' return complete · ' + dmg + ' damaged' + (rp > 0 ? ' (' + money(dmg * rp) + ')' : '') + ' — excluded from usable stock')
                : ('Complete: all ' + req + ' return to inventory');
            }
            refreshCompleteIndicator(true);
          });
        });
      },
      preConfirm: function () {
        const feeVal = Number(document.getElementById('swal-comp-fee').value);
        if (!Number.isFinite(feeVal) || feeVal < 0) {
          window.Swal.showValidationMessage('Enter a valid damage fee (0 or greater).');
          return false;
        }
        const damagedAssets = [];
        let badQty = false;
        document.querySelectorAll('.swal-dmg-asset-qty').forEach(function (inp) {
          const req = Number(inp.dataset.req) || 0;
          const val = Math.trunc(Number(inp.value) || 0);
          if (val < 0 || val > req) badQty = true;
          if (val > 0) damagedAssets.push({ asset_id: Number(inp.dataset.assetId), damaged_qty: val });
        });
        if (badQty) {
          window.Swal.showValidationMessage('Damaged quantity cannot exceed the deployed asset count.');
          return false;
        }
        return {
          damagedAssets: damagedAssets,
          damageFee: Math.round(feeVal * 100) / 100,
          damageFeePaid: feeVal > 0 ? Boolean(document.getElementById('swal-comp-paid').checked) : false,
          conflictNotes: document.getElementById('swal-comp-notes').value.trim()
        };
      }
    });
    if (!result.isConfirmed || !result.value) return { cancelled: true };
    return Object.assign({ cancelled: false }, result.value);
  };

  /* -------------------------------- 1b. Grouped Hub Navigation */
  const HUB_GROUPS = {
    inventory: [
      { view: 'inventory', label: 'Ingredients', perm: 'inventory.manage' },
      { view: 'assets', label: 'Catering Assets', perm: 'assets.manage' },
      { view: 'menu', label: 'Menu Packages', perm: 'packages.manage' },
      { view: 'dishes', label: 'Dishes', perm: 'dishes.manage' }
    ],
    settings: [
      { view: 'staff', label: 'Accounts & Settings', perm: 'users.manage' },
      { view: 'roles', label: 'Roles & Permissions', perm: 'roles.manage' },
      { view: 'dropdowns', label: 'Dropdown Library', perm: 'dropdowns.manage' },
      { view: 'audit', label: 'Audit Trail', perm: 'audit.view' },
      { view: 'logins', label: 'Login Activity', perm: 'audit.view' }
    ]
  };

  function ensureCategoryHubs() {
    Object.entries(HUB_GROUPS).forEach(function ([groupKey, tabs]) {
      tabs.forEach(function (t) {
        const viewEl = document.getElementById('view-' + t.view);
        if (!viewEl) return;
        let bar = viewEl.querySelector('.category-hub-bar[data-hub="' + groupKey + '"]');
        const visibleTabs = tabs.filter(function (item) {
          if (!document.getElementById('view-' + item.view)) return false;
          if (window.NardsUI && typeof window.NardsUI.can === 'function' && item.perm) {
            return window.NardsUI.can(item.perm);
          }
          return true;
        });
        if (visibleTabs.length < 2) {
          if (bar) bar.style.display = 'none';
          return;
        }
        if (!bar) {
          bar = document.createElement('div');
          bar.className = 'category-hub-bar';
          bar.dataset.hub = groupKey;
          viewEl.prepend(bar);
        }
        bar.style.display = 'flex';
        bar.innerHTML = visibleTabs.map(function (item) {
          return '<button type="button" class="category-hub-tab' + (item.view === t.view ? ' active' : '') + '" onclick="navigate(\'' + item.view + '\')">' + esc(item.label) + '</button>';
        }).join('');
      });
    });
  }

  function highlightGroupedNav(activeView) {
    const isInvChild = HUB_GROUPS.inventory.some(function (t) { return t.view === activeView; });
    const isSetChild = HUB_GROUPS.settings.some(function (t) { return t.view === activeView; });
    document.querySelectorAll('.nav-item').forEach(function (btn) {
      const oc = btn.getAttribute('onclick') || '';
      if (isInvChild && oc.includes("'inventory'")) btn.classList.add('active');
      if (isSetChild && oc.includes("'staff'")) btn.classList.add('active');
    });
  }

  /* -------------------------------------- 2. Inventory Filter, Expiry & Log */
  let inventoryMode = 'items'; // 'items' | 'log' | 'approvals'
  let inventoryPerishableFilter = 'all'; // 'all' | 'perishable' | 'expiring'
  let assetMode = 'active'; // 'active' | 'archive' | 'damaged' | 'log'

  function ensureInventoryEnhancements() {
    const user = currentUser();
    const isAdmin = user.role === 'admin';
    const viewInv = document.getElementById('view-inventory');
    if (viewInv && !document.getElementById('inventory-log-btn')) {
      const headerBtns = viewInv.querySelector('.section-header > div');
      const archiveBtn = document.getElementById('inventory-archive-btn');
      if (headerBtns && archiveBtn) {
        const logBtn = document.createElement('button');
        logBtn.className = 'btn btn-outline';
        logBtn.id = 'inventory-log-btn';
        logBtn.type = 'button';
        logBtn.textContent = 'Stock In / Out Log';
        logBtn.addEventListener('click', function () { setInvMode(inventoryMode === 'log' ? 'items' : 'log'); });
        archiveBtn.after(logBtn);

        if (isAdmin) {
          const appBtn = document.createElement('button');
          appBtn.className = 'btn btn-outline';
          appBtn.id = 'inventory-approvals-btn';
          appBtn.type = 'button';
          appBtn.textContent = 'Pending Approvals (0)';
          appBtn.addEventListener('click', function () { setInvMode(inventoryMode === 'approvals' ? 'items' : 'approvals'); });
          logBtn.after(appBtn);
        }
      }

      const alertsEl = document.getElementById('inv-alerts');
      if (alertsEl && !document.getElementById('inv-approval-banner')) {
        if (isAdmin) {
          const appBanner = document.createElement('div');
          appBanner.id = 'inv-approval-banner';
          alertsEl.before(appBanner);
        } else if (user.role === 'manager') {
          const mgrNote = document.createElement('div');
          mgrNote.className = 'approval-banner';
          mgrNote.innerHTML = '<div><strong>Manager Approval Policy:</strong> Operations for Ingredients, Catering Assets, Menu Packages, and Dishes require Administrator approval before taking effect.</div>';
          alertsEl.before(mgrNote);
        }
        const readyDiv = document.createElement('div');
        readyDiv.id = 'inv-readiness-banner';
        readyDiv.style.marginBottom = '14px';
        alertsEl.after(readyDiv);
      }

      const viewAssetsEl = document.getElementById('view-assets');
      if (viewAssetsEl && isAdmin && !document.getElementById('assets-approval-banner')) {
        const assetHeader = viewAssetsEl.querySelector('.section-header');
        if (assetHeader) {
          const aBanner = document.createElement('div');
          aBanner.id = 'assets-approval-banner';
          assetHeader.after(aBanner);
        }
      }

      const searchBar = viewInv.querySelector('.search-bar');
      if (searchBar && !document.getElementById('inv-perish-pills')) {
        const pills = document.createElement('div');
        pills.className = 'filter-pills';
        pills.id = 'inv-perish-pills';
        pills.innerHTML =
          '<button type="button" class="filter-pill active" data-pf="all">All Items</button>' +
          '<button type="button" class="filter-pill" data-pf="perishable">Perishables Only</button>' +
          '<button type="button" class="filter-pill" data-pf="expiring">Expiring Soon &amp; Expired</button>';
        pills.addEventListener('click', function (e) {
          const btn = e.target.closest('[data-pf]');
          if (!btn) return;
          inventoryPerishableFilter = btn.dataset.pf;
          pills.querySelectorAll('.filter-pill').forEach(function (b) {
            b.classList.toggle('active', b === btn);
          });
          if (typeof window.renderInventory === 'function') window.renderInventory();
        });
        searchBar.after(pills);
      }

      const activeSec = document.getElementById('inventory-active-section');
      if (activeSec && !document.getElementById('inventory-log-section')) {
        const theadRow = activeSec.querySelector('thead tr');
        if (theadRow) {
          theadRow.innerHTML = '<th>Ingredient &amp; Category</th><th>Current Stock</th><th>Min / Good</th><th>Perishable &amp; Expiry</th><th>Stock Level</th><th>Status</th><th>Last Updated</th><th>Actions</th>';
        }

        const logCard = document.createElement('div');
        logCard.className = 'card';
        logCard.id = 'inventory-log-section';
        logCard.style.display = 'none';
        logCard.innerHTML =
          '<div class="card-title" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">' +
            '<span>Stock In / Stock Out Movement History</span>' +
            '<select id="inv-log-type-filter" style="padding:7px 12px;border:1px solid var(--border);border-radius:8px;font-size:13px">' +
              '<option value="">All Items (Ingredients + Assets)</option>' +
              '<option value="ingredient">Ingredients Only</option>' +
              '<option value="asset">Catering Assets Only</option>' +
            '</select>' +
          '</div>' +
          '<div class="table-wrap"><table><thead>' +
            '<tr><th>Date &amp; Time</th><th>Type</th><th>Item</th><th>Change</th><th>Before &rarr; After</th><th>Reason</th><th>Recorded By</th></tr>' +
          '</thead><tbody id="inventory-log-tbody"><tr><td colspan="7">Loading movements...</td></tr></tbody></table></div>';
        activeSec.after(logCard);
        logCard.querySelector('#inv-log-type-filter').addEventListener('change', function () {
          loadMovementLog('inventory-log-tbody', this.value);
        });

        if (isAdmin) {
          const appCard = document.createElement('div');
          appCard.className = 'card';
          appCard.id = 'inventory-approvals-section';
          appCard.style.display = 'none';
          appCard.innerHTML =
            '<div class="card-title" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">' +
              '<span>Manager Inventory &amp; Asset Approval Queue</span>' +
              '<select id="inv-app-status-filter" style="padding:7px 12px;border:1px solid var(--border);border-radius:8px;font-size:13px">' +
                '<option value="pending">Pending Requests</option>' +
                '<option value="">All History</option>' +
                '<option value="approved">Approved</option>' +
                '<option value="rejected">Rejected</option>' +
              '</select>' +
            '</div>' +
            '<div class="table-wrap"><table><thead>' +
              '<tr><th>Requested</th><th>Manager</th><th>Module</th><th>Requested Change</th><th>Status</th><th>Actions</th></tr>' +
            '</thead><tbody id="inventory-approvals-tbody"><tr><td colspan="6">Loading approvals...</td></tr></tbody></table></div>';
          logCard.after(appCard);
          appCard.querySelector('#inv-app-status-filter').addEventListener('change', function () {
            loadApprovalsList(this.value);
          });
        }
      }
    }

    const viewAssets = document.getElementById('view-assets');
    if (viewAssets && !document.getElementById('assets-damaged-btn')) {
      const headerBtns = viewAssets.querySelector('.section-header > div');
      const archiveBtn = document.getElementById('assets-archive-btn');
      if (headerBtns && archiveBtn) {
        const dmgBtn = document.createElement('button');
        dmgBtn.className = 'btn btn-outline';
        dmgBtn.id = 'assets-damaged-btn';
        dmgBtn.type = 'button';
        dmgBtn.textContent = 'Damaged Assets (0)';
        dmgBtn.addEventListener('click', function () { setAssetMode(assetMode === 'damaged' ? 'active' : 'damaged'); });

        const aLogBtn = document.createElement('button');
        aLogBtn.className = 'btn btn-outline';
        aLogBtn.id = 'assets-log-btn';
        aLogBtn.type = 'button';
        aLogBtn.textContent = 'Asset Movements';
        aLogBtn.addEventListener('click', function () { setAssetMode(assetMode === 'log' ? 'active' : 'log'); });

        archiveBtn.after(dmgBtn);
        dmgBtn.after(aLogBtn);
      }

      const activeSec = document.getElementById('assets-active-section');
      if (activeSec) {
        const theadRow = activeSec.querySelector('thead tr');
        if (theadRow) {
          theadRow.innerHTML = '<th>Asset Name</th><th>Usable Qty</th><th>Damaged Qty</th><th>Unit</th><th>Retail Price</th><th>Actions</th>';
        }
      }

      const archiveSec = document.getElementById('assets-archive-section');
      if (archiveSec && !document.getElementById('assets-damaged-section')) {
        const dmgCard = document.createElement('div');
        dmgCard.className = 'card';
        dmgCard.id = 'assets-damaged-section';
        dmgCard.style.display = 'none';
        dmgCard.style.marginTop = '16px';
        dmgCard.innerHTML =
          '<div class="card-title">Damaged Catering Assets</div>' +
          '<div class="table-wrap"><table><thead>' +
            '<tr><th>Asset Name</th><th>Usable Qty</th><th>Damaged Qty</th><th>Unit</th><th>Damage Notes</th><th>Actions</th></tr>' +
          '</thead><tbody id="assets-damaged-tbody"></tbody></table></div>';
        archiveSec.after(dmgCard);

        const aCard = document.createElement('div');
        aCard.className = 'card';
        aCard.id = 'assets-log-section';
        aCard.style.display = 'none';
        aCard.style.marginTop = '16px';
        aCard.innerHTML =
          '<div class="card-title">Catering Asset Stock In / Out Log</div>' +
          '<div class="table-wrap"><table><thead>' +
            '<tr><th>Date &amp; Time</th><th>Type</th><th>Asset</th><th>Change</th><th>Before &rarr; After</th><th>Reason</th><th>Recorded By</th></tr>' +
          '</thead><tbody id="assets-log-tbody"><tr><td colspan="7">Loading movements...</td></tr></tbody></table></div>';
        dmgCard.after(aCard);
      }
    }
  }

  function setInvMode(mode) {
    inventoryMode = mode;
    const activeSec = document.getElementById('inventory-active-section');
    const logSec = document.getElementById('inventory-log-section');
    const appSec = document.getElementById('inventory-approvals-section');
    const pills = document.getElementById('inv-perish-pills');
    const logBtn = document.getElementById('inventory-log-btn');
    const appBtn = document.getElementById('inventory-approvals-btn');

    if (activeSec) activeSec.style.display = mode === 'items' ? 'block' : 'none';
    if (pills) pills.style.display = mode === 'items' ? 'flex' : 'none';
    if (logSec) logSec.style.display = mode === 'log' ? 'block' : 'none';
    if (appSec) appSec.style.display = mode === 'approvals' ? 'block' : 'none';
    if (logBtn) logBtn.className = 'btn ' + (mode === 'log' ? 'btn-primary' : 'btn-outline');
    if (appBtn) appBtn.className = 'btn ' + (mode === 'approvals' ? 'btn-primary' : 'btn-outline');

    if (mode === 'log') {
      const f = document.getElementById('inv-log-type-filter');
      loadMovementLog('inventory-log-tbody', f ? f.value : '');
    } else if (mode === 'approvals') {
      const af = document.getElementById('inv-app-status-filter');
      loadApprovalsList(af ? af.value : 'pending');
    }
  }

  function setAssetMode(mode) {
    assetMode = mode;
    const activeSec = document.getElementById('assets-active-section');
    const archSec = document.getElementById('assets-archive-section');
    const dmgSec = document.getElementById('assets-damaged-section');
    const logSec = document.getElementById('assets-log-section');
    const activeBtn = document.getElementById('assets-active-btn');
    const archBtn = document.getElementById('assets-archive-btn');
    const dmgBtn = document.getElementById('assets-damaged-btn');
    const logBtn = document.getElementById('assets-log-btn');

    if (activeSec) activeSec.style.display = mode === 'active' ? 'block' : 'none';
    if (archSec) archSec.style.display = mode === 'archive' ? 'block' : 'none';
    if (dmgSec) dmgSec.style.display = mode === 'damaged' ? 'block' : 'none';
    if (logSec) logSec.style.display = mode === 'log' ? 'block' : 'none';

    if (activeBtn) activeBtn.className = 'btn ' + (mode === 'active' ? 'btn-primary' : 'btn-outline');
    if (archBtn) archBtn.className = 'btn ' + (mode === 'archive' ? 'btn-primary' : 'btn-outline');
    if (dmgBtn) dmgBtn.className = 'btn ' + (mode === 'damaged' ? 'btn-primary' : 'btn-outline');
    if (logBtn) logBtn.className = 'btn ' + (mode === 'log' ? 'btn-primary' : 'btn-outline');

    if (mode === 'log') loadMovementLog('assets-log-tbody', 'asset');
  }

  async function loadMovementLog(tbodyId, itemType) {
    const tbody = document.getElementById(tbodyId);
    if (!tbody) return;
    try {
      const qs = itemType ? '?item_type=' + encodeURIComponent(itemType) : '';
      const res = await fetch(apiBase() + '/inventory/movements' + qs, { cache: 'no-store' });
      const rows = await res.json().catch(function () { return []; });
      if (!res.ok) throw new Error(rows.error || 'Could not load movements.');
      const fmtDt = window.NardsUI && window.NardsUI.fmtDateTime
        ? window.NardsUI.fmtDateTime
        : function (v) { return String(v || '-'); };
      tbody.innerHTML = rows.length ? rows.map(function (r) {
        const diff = Number(r.change_qty) || 0;
        const badgeCls = diff >= 0 ? 'badge-success' : 'badge-danger';
        const diffLabel = (diff >= 0 ? '+' : '') + diff;
        const typeLabel = r.item_type === 'asset' ? 'Asset' : 'Ingredient';
        return '<tr>' +
          '<td style="font-size:12px;white-space:nowrap">' + esc(fmtDt(r.created_at)) + '</td>' +
          '<td><span class="badge badge-gold">' + esc(typeLabel) + '</span></td>' +
          '<td><strong>' + esc(r.item_name) + '</strong></td>' +
          '<td><span class="badge ' + badgeCls + '">' + esc(diffLabel) + '</span></td>' +
          '<td>' + esc(r.previous_qty) + ' &rarr; <strong>' + esc(r.new_qty) + '</strong></td>' +
          '<td>' + esc(r.reason) + '</td>' +
          '<td style="font-size:12px;color:var(--text-muted)">' + esc(r.actor || 'system') + '</td>' +
        '</tr>';
      }).join('') : '<tr><td colspan="7">No stock movements recorded yet.</td></tr>';
    } catch (e) {
      tbody.innerHTML = '<tr><td colspan="7">' + esc(e.message || 'Could not load movements.') + '</td></tr>';
    }
  }

  async function loadApprovalsList(statusFilter) {
    const user = currentUser();
    if (user.role !== 'admin') return;
    try {
      const pRes = await fetch(apiBase() + '/inventory/approvals?status=pending', { cache: 'no-store' });
      const pendingRows = pRes.ok ? await pRes.json() : [];
      const count = Array.isArray(pendingRows) ? pendingRows.length : 0;
      const appBtn = document.getElementById('inventory-approvals-btn');
      if (appBtn) appBtn.textContent = 'Pending Approvals (' + count + ')';
      const bannerHtml = count > 0
        ? '<div class="approval-banner"><div><strong>&#128276; ' + count + ' Manager Inventory Request' + (count === 1 ? '' : 's') + ' Pending Approval</strong><br><span style="font-size:13px">Review and approve/reject Manager stock changes before they take effect.</span></div><button type="button" class="btn btn-primary btn-sm" data-open-approvals="1">Review Pending Requests</button></div>'
        : '';
      ['inv-approval-banner', 'assets-approval-banner', 'menu-approval-banner', 'dishes-approval-banner'].forEach(function (bid) {
        const banner = document.getElementById(bid);
        if (!banner) return;
        banner.innerHTML = bannerHtml;
        const openBtn = banner.querySelector('[data-open-approvals]');
        if (openBtn) {
          openBtn.addEventListener('click', function () {
            if (typeof window.openPendingApprovals === 'function') window.openPendingApprovals();
          });
        }
      });

      const tbody = document.getElementById('inventory-approvals-tbody');
      if (!tbody) return;
      const qs = statusFilter ? '?status=' + encodeURIComponent(statusFilter) : '';
      const res = await fetch(apiBase() + '/inventory/approvals' + qs, { cache: 'no-store' });
      const rows = res.ok ? await res.json() : [];
      const fmtDt = window.NardsUI && window.NardsUI.fmtDateTime
        ? window.NardsUI.fmtDateTime
        : function (v) { return String(v || '-'); };
      const typeLabelMap = { asset: 'Asset', package: 'Package', dish: 'Dish', ingredient: 'Ingredient' };
      tbody.innerHTML = rows.length ? rows.map(function (r) {
        const stCls = r.status === 'approved' ? 'badge-success' : r.status === 'rejected' ? 'badge-danger' : 'badge-warning';
        return '<tr>' +
          '<td style="font-size:12px;white-space:nowrap">' + esc(fmtDt(r.created_at)) + '</td>' +
          '<td><strong>' + esc(r.requested_by) + '</strong></td>' +
          '<td><span class="badge badge-gold">' + esc(typeLabelMap[r.target_type] || 'Operation') + '</span></td>' +
          '<td>' + esc(r.summary) + (r.review_notes ? '<br><small style="color:var(--text-muted)">Note: ' + esc(r.review_notes) + '</small>' : '') + '</td>' +
          '<td><span class="badge ' + stCls + '">' + esc(r.status) + '</span></td>' +
          '<td>' + (r.status === 'pending'
            ? '<div class="ops-actions"><button type="button" class="btn btn-success btn-sm" data-app-id="' + r.id + '" data-dec="approved">Approve</button><button type="button" class="btn btn-danger btn-sm" data-app-id="' + r.id + '" data-dec="rejected">Reject</button></div>'
            : '<small style="color:var(--text-muted)">By ' + esc(r.reviewed_by || '-') + '</small>') + '</td>' +
        '</tr>';
      }).join('') : '<tr><td colspan="6">No pending approval requests found.</td></tr>';

      tbody.querySelectorAll('[data-app-id]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          reviewInventoryApproval(Number(btn.dataset.appId), btn.dataset.dec);
        });
      });
    } catch (e) {}
  }

  async function reviewInventoryApproval(id, decision) {
    let notes = '';
    if (window.Swal) {
      const res = await window.Swal.fire({
        title: (decision === 'approved' ? 'Approve' : 'Reject') + ' this manager request?',
        input: 'text',
        inputLabel: 'Notes (optional)',
        showCancelButton: true,
        confirmButtonText: decision === 'approved' ? 'Approve & Apply' : 'Reject Request',
        confirmButtonColor: decision === 'approved' ? '#2d7a3a' : '#b42318'
      });
      if (!res.isConfirmed) return;
      notes = String(res.value || '').trim();
    }
    try {
      const res = await fetch(apiBase() + '/inventory/approvals/' + id, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision, reviewNotes: notes })
      });
      const out = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        if (window.notify) window.notify(out.error || 'Could not review request.', '❌');
        return;
      }
      if (window.notify) window.notify(out.message || ('Request ' + decision + '.'), '✅');
      if (typeof window.syncInventoryFromAPI === 'function') await window.syncInventoryFromAPI();
      if (typeof window.fetchAssets === 'function') await window.fetchAssets();
      if (typeof window.renderInventory === 'function') window.renderInventory();
      if (typeof window.renderAssets === 'function') window.renderAssets();
      if (typeof window.renderMenuCards === 'function') window.renderMenuCards();
      if (typeof window.renderDishes === 'function') window.renderDishes();
      if (typeof window.refreshSalesFinancialData === 'function') window.refreshSalesFinancialData(true);
      const af = document.getElementById('inv-app-status-filter');
      loadApprovalsList(af ? af.value : 'pending');
    } catch (e) {
      if (window.notify) window.notify('Could not reach the server.', '❌');
    }
  }

  window.openDisposeModal = async function (idx) {
    const ing = window.data && window.data.inventory && window.data.inventory[idx];
    if (!ing || !Number(ing.id)) return;
    if (Number(ing.stock) <= 0) {
      if (window.notify) window.notify('No remaining stock to dispose.', '⚠️');
      return;
    }
    let qty = Number(ing.stock);
    let reason = 'Expired / Spoiled stock disposed';
    if (window.Swal) {
      const res = await window.Swal.fire({
        title: 'Dispose Expired / Spoiled Stock',
        html:
          '<p style="font-size:13px;color:#666;margin:0 0 10px"><strong>' + esc(ing.name) + '</strong> (Available: ' + ing.stock + ' ' + esc(ing.unit || '') + ')</p>' +
          '<label style="display:block;text-align:left;font-size:12px;font-weight:700;margin-bottom:4px">Quantity to Dispose</label>' +
          '<input id="swal-disp-qty" type="number" min="1" max="' + ing.stock + '" value="' + ing.stock + '" style="width:100%;padding:8px 10px;border:1px solid #d5cfc6;border-radius:8px;box-sizing:border-box;margin-bottom:10px">' +
          '<label style="display:block;text-align:left;font-size:12px;font-weight:700;margin-bottom:4px">Reason</label>' +
          '<input id="swal-disp-reason" type="text" maxlength="180" value="Expired / Spoiled stock disposed" style="width:100%;padding:8px 10px;border:1px solid #d5cfc6;border-radius:8px;box-sizing:border-box">',
        showCancelButton: true,
        confirmButtonText: 'Confirm Disposal',
        confirmButtonColor: '#b42318',
        preConfirm: function () {
          const q = parseInt(document.getElementById('swal-disp-qty').value, 10);
          if (!Number.isInteger(q) || q < 1 || q > Number(ing.stock)) {
            window.Swal.showValidationMessage('Enter a quantity between 1 and ' + ing.stock + '.');
            return false;
          }
          return { quantity: q, reason: document.getElementById('swal-disp-reason').value.trim() || 'Expired / Spoiled stock disposed' };
        }
      });
      if (!res.isConfirmed || !res.value) return;
      qty = res.value.quantity;
      reason = res.value.reason;
    }
    try {
      const res = await fetch(apiBase() + '/inventory/' + ing.id + '/dispose', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: qty, reason })
      });
      const out = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        if (window.notify) window.notify(out.error || 'Could not dispose stock.', '❌');
        return;
      }
      if (res.status === 202 || out.pendingApproval) {
        if (window.notify) window.notify(out.message || 'Disposal submitted for Administrator approval.', '⏳');
        return;
      }
      if (typeof window.syncInventoryFromAPI === 'function') await window.syncInventoryFromAPI();
      if (typeof window.renderInventory === 'function') window.renderInventory();
      if (window.notify) window.notify(out.message || 'Stock disposed.', '✅');
    } catch (e) {
      if (window.notify) window.notify('Could not reach the server.', '❌');
    }
  };


  window.reviewBookingPaymentEntry = async function (bookingId, paymentId, status) {
    const bookings = window.data && Array.isArray(window.data.bookings) ? window.data.bookings : [];
    const booking = bookings.find(function (b) { return b.id === bookingId; });
    if (!booking || !String(booking.id).startsWith('DB-')) return;
    const dbId = String(booking.id).replace(/^DB-/, '');
    try {
      const r = await fetch(apiBase() + '/bookings/' + encodeURIComponent(dbId) + '/payments/' + encodeURIComponent(paymentId), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: status })
      });
      const out = await r.json().catch(function () { return {}; });
      if (!r.ok) {
        if (window.notify) window.notify(out.error || 'Could not update payment status.', '❌');
        return;
      }
      if (Array.isArray(out.payments)) booking.payments = out.payments;
      if (out.totalPaid != null) booking.totalPaid = Number(out.totalPaid);
      if (out.remainingBalance != null) booking.remainingBalance = Number(out.remainingBalance);
      if (typeof window.saveData === 'function') window.saveData();
      if (typeof window.renderBookings === 'function') window.renderBookings();
      if (typeof window.renderSalesAnalytics === 'function') window.renderSalesAnalytics();
      const modal = document.getElementById('confirm-modal');
      if (modal && modal.classList.contains('open') && typeof window.showConfirmation === 'function') {
        window.showConfirmation(booking);
      }
      if (window.notify) window.notify(out.message || 'Payment updated.', '✅');
    } catch (e) {
      if (window.notify) window.notify('Could not reach the server.', '❌');
    }
  };

  window.openDamageAssetModal = async function (assetId) {
    const assets = Array.isArray(window.assetsList) ? window.assetsList : [];
    const asset = assets.find(function (a) { return a.id === assetId; });
    if (!asset || Number(asset.quantity) <= 0) {
      if (window.notify) window.notify('No usable stock left to mark damaged.', '⚠️');
      return;
    }
    let qty = 1;
    let notes = '';
    if (window.Swal) {
      const res = await window.Swal.fire({
        title: 'Report Damaged Asset',
        html:
          '<p style="font-size:13px;color:#666;margin:0 0 10px"><strong>' + esc(asset.name) + '</strong> (Usable: ' + asset.quantity + ' ' + esc(asset.unit || 'pcs') + ')</p>' +
          '<label style="display:block;text-align:left;font-size:12px;font-weight:700;margin-bottom:4px">Damaged Quantity</label>' +
          '<input id="swal-dmg-qty" type="number" min="1" max="' + asset.quantity + '" value="1" style="width:100%;padding:8px 10px;border:1px solid #d5cfc6;border-radius:8px;box-sizing:border-box;margin-bottom:10px">' +
          '<label style="display:block;text-align:left;font-size:12px;font-weight:700;margin-bottom:4px">Damage Notes</label>' +
          '<input id="swal-dmg-notes" type="text" maxlength="300" placeholder="e.g. Broken leg after event" style="width:100%;padding:8px 10px;border:1px solid #d5cfc6;border-radius:8px;box-sizing:border-box">',
        showCancelButton: true,
        confirmButtonText: 'Report Damage',
        confirmButtonColor: '#b42318',
        preConfirm: function () {
          const q = parseInt(document.getElementById('swal-dmg-qty').value, 10);
          if (!Number.isInteger(q) || q < 1 || q > Number(asset.quantity)) {
            window.Swal.showValidationMessage('Enter a quantity between 1 and ' + asset.quantity + '.');
            return false;
          }
          return { qty: q, notes: document.getElementById('swal-dmg-notes').value.trim() || 'Reported damaged' };
        }
      });
      if (!res.isConfirmed || !res.value) return;
      qty = res.value.qty;
      notes = res.value.notes;
    }
    try {
      const res = await fetch(apiBase() + '/assets/' + assetId + '/damage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ qty, notes })
      });
      const out = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        if (window.notify) window.notify(out.error || 'Could not report damage.', '❌');
        return;
      }
      if (res.status === 202 || out.pendingApproval) {
        if (window.notify) window.notify(out.message || 'Submitted for Administrator approval.', '⏳');
        return;
      }
      if (typeof window.renderAssets === 'function') await window.renderAssets();
      if (window.notify) window.notify(out.message || 'Damage recorded.', '✅');
    } catch (e) {
      if (window.notify) window.notify('Could not reach the server.', '❌');
    }
  };


  window.reviewBookingPaymentEntry = async function (bookingId, paymentId, status) {
    const bookings = window.data && Array.isArray(window.data.bookings) ? window.data.bookings : [];
    const booking = bookings.find(function (b) { return b.id === bookingId; });
    if (!booking || !String(booking.id).startsWith('DB-')) return;
    const dbId = String(booking.id).replace(/^DB-/, '');
    try {
      const r = await fetch(apiBase() + '/bookings/' + encodeURIComponent(dbId) + '/payments/' + encodeURIComponent(paymentId), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: status })
      });
      const out = await r.json().catch(function () { return {}; });
      if (!r.ok) {
        if (window.notify) window.notify(out.error || 'Could not update payment status.', '❌');
        return;
      }
      if (Array.isArray(out.payments)) booking.payments = out.payments;
      if (out.totalPaid != null) booking.totalPaid = Number(out.totalPaid);
      if (out.remainingBalance != null) booking.remainingBalance = Number(out.remainingBalance);
      if (typeof window.saveData === 'function') window.saveData();
      if (typeof window.renderBookings === 'function') window.renderBookings();
      if (typeof window.renderSalesAnalytics === 'function') window.renderSalesAnalytics();
      const modal = document.getElementById('confirm-modal');
      if (modal && modal.classList.contains('open') && typeof window.showConfirmation === 'function') {
        window.showConfirmation(booking);
      }
      if (window.notify) window.notify(out.message || 'Payment updated.', '✅');
    } catch (e) {
      if (window.notify) window.notify('Could not reach the server.', '❌');
    }
  };

  window.openAssetPurchaseModal = async function (assetId) {
    const assets = Array.isArray(window.assetsList) ? window.assetsList : [];
    const asset = assets.find(function (a) { return Number(a.id) === Number(assetId); });
    if (!asset || !window.Swal) return;
    const isEquip = /\b(chafing|warmer|burner|tent|canopy|pavilion|sound|speaker|mic|cooler|dispenser|fountain|spotlight|light|stove|oven|freezer|fridge|equipment)\b/i.test(String(asset.name || ''));
    const defCat = isEquip ? 'Equipment' : 'Assets';
    const defUnitCost = Math.max(0, Number(asset.cost_per_unit) || 0);
    const todayStr = manilaTodayStr();
    const res = await window.Swal.fire({
      title: 'Record Asset / Equipment Purchase',
      width: 470,
      html:
        '<div style="text-align:left">' +
          '<p style="font-size:13px;color:#666;margin:0 0 10px"><strong>' + esc(asset.name) + '</strong> (Current usable: ' + asset.quantity + ' ' + esc(asset.unit || 'pcs') + ')</p>' +
          '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">' +
            '<div><label style="display:block;font-size:12px;font-weight:700;margin-bottom:4px">Quantity Purchased *</label>' +
            '<input id="swal-astp-qty" type="number" min="1" step="1" value="1" style="width:100%;padding:8px;border:1px solid #d5cfc6;border-radius:8px;box-sizing:border-box"></div>' +
            '<div><label style="display:block;font-size:12px;font-weight:700;margin-bottom:4px">Unit Purchase Cost (&#8369;)</label>' +
            '<input id="swal-astp-ucost" type="number" min="0" step="0.01" value="' + (defUnitCost || '') + '" placeholder="Actual unit cost" style="width:100%;padding:8px;border:1px solid #d5cfc6;border-radius:8px;box-sizing:border-box"></div>' +
            '<div><label style="display:block;font-size:12px;font-weight:700;margin-bottom:4px">Total Purchase Cost (&#8369;) *</label>' +
            '<input id="swal-astp-total" type="number" min="0.01" step="0.01" value="' + (defUnitCost || '') + '" placeholder="Actual amount spent" style="width:100%;padding:8px;border:1px solid #d5cfc6;border-radius:8px;box-sizing:border-box"></div>' +
            '<div><label style="display:block;font-size:12px;font-weight:700;margin-bottom:4px">Purchase Date *</label>' +
            '<input id="swal-astp-date" type="date" value="' + todayStr + '" style="width:100%;padding:8px;border:1px solid #d5cfc6;border-radius:8px;box-sizing:border-box"></div>' +
            '<div><label style="display:block;font-size:12px;font-weight:700;margin-bottom:4px">Money Out Category</label>' +
            '<select id="swal-astp-cat" style="width:100%;padding:8px;border:1px solid #d5cfc6;border-radius:8px;box-sizing:border-box">' +
              '<option value="Assets"' + (defCat === 'Assets' ? ' selected' : '') + '>Assets</option>' +
              '<option value="Equipment"' + (defCat === 'Equipment' ? ' selected' : '') + '>Equipment</option>' +
              '<option value="Supplies">Supplies</option>' +
            '</select></div>' +
            '<div><label style="display:block;font-size:12px;font-weight:700;margin-bottom:4px">Supplier (optional)</label>' +
            '<input id="swal-astp-sup" type="text" maxlength="120" placeholder="Store / Supplier" style="width:100%;padding:8px;border:1px solid #d5cfc6;border-radius:8px;box-sizing:border-box"></div>' +
          '</div>' +
          '<p style="font-size:11.5px;color:#706454;margin:10px 0 0">Automatically records the actual purchase amount in Sales Analytics &rarr; Money Out without using replacement retail price.</p>' +
        '</div>',
      showCancelButton: true,
      confirmButtonText: 'Record Purchase & Add Stock',
      confirmButtonColor: '#2d7a3a',
      didOpen: function () {
        const qEl = document.getElementById('swal-astp-qty');
        const uEl = document.getElementById('swal-astp-ucost');
        const tEl = document.getElementById('swal-astp-total');
        const syncTotal = function () {
          const q = Number(qEl?.value || 0);
          const u = Number(uEl?.value || 0);
          if (q > 0 && u > 0 && tEl) tEl.value = String(Math.round(q * u * 100) / 100);
        };
        if (qEl) qEl.addEventListener('input', syncTotal);
        if (uEl) uEl.addEventListener('input', syncTotal);
      },
      preConfirm: function () {
        const q = parseInt(document.getElementById('swal-astp-qty')?.value, 10);
        const u = parseFloat(document.getElementById('swal-astp-ucost')?.value || '0') || 0;
        const tot = parseFloat(document.getElementById('swal-astp-total')?.value || '0') || 0;
        const dt = document.getElementById('swal-astp-date')?.value || todayStr;
        const cat = document.getElementById('swal-astp-cat')?.value || defCat;
        const sup = document.getElementById('swal-astp-sup')?.value?.trim() || '';
        if (!Number.isInteger(q) || q <= 0) {
          window.Swal.showValidationMessage('Enter a whole number quantity greater than 0.');
          return false;
        }
        if (tot <= 0 && u <= 0) {
          window.Swal.showValidationMessage('Enter the actual unit purchase cost or total purchase cost greater than 0.');
          return false;
        }
        return { quantity: q, unitCost: u, purchaseCost: tot > 0 ? tot : Math.round(q * u * 100) / 100, purchaseDate: dt, expenseCategory: cat, supplier: sup };
      }
    });
    if (!res.isConfirmed || !res.value) return;
    try {
      const r = await fetch(apiBase() + '/assets/' + Number(assetId) + '/purchase', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(res.value)
      });
      const out = await r.json().catch(function () { return {}; });
      if (!r.ok) {
        if (window.notify) window.notify(out.error || 'Could not record asset purchase.', '❌');
        return;
      }
      if (r.status === 202 || out.pendingApproval) {
        if (window.loadApprovalsList) window.loadApprovalsList();
        if (window.notify) window.notify(out.message || 'Purchase submitted for Administrator approval.', '⏳');
        return;
      }
      if (typeof window.renderAssets === 'function') await window.renderAssets();
      if (typeof window.refreshSalesFinancialData === 'function') await window.refreshSalesFinancialData(true);
      if (window.notify) window.notify(out.message || 'Asset purchase & Money Out recorded!', '✅');
    } catch (e) {
      if (window.notify) window.notify('Could not reach the server.', '❌');
    }
  };


  window.reviewBookingPaymentEntry = async function (bookingId, paymentId, status) {
    const bookings = window.data && Array.isArray(window.data.bookings) ? window.data.bookings : [];
    const booking = bookings.find(function (b) { return b.id === bookingId; });
    if (!booking || !String(booking.id).startsWith('DB-')) return;
    const dbId = String(booking.id).replace(/^DB-/, '');
    try {
      const r = await fetch(apiBase() + '/bookings/' + encodeURIComponent(dbId) + '/payments/' + encodeURIComponent(paymentId), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: status })
      });
      const out = await r.json().catch(function () { return {}; });
      if (!r.ok) {
        if (window.notify) window.notify(out.error || 'Could not update payment status.', '❌');
        return;
      }
      if (Array.isArray(out.payments)) booking.payments = out.payments;
      if (out.totalPaid != null) booking.totalPaid = Number(out.totalPaid);
      if (out.remainingBalance != null) booking.remainingBalance = Number(out.remainingBalance);
      if (typeof window.saveData === 'function') window.saveData();
      if (typeof window.renderBookings === 'function') window.renderBookings();
      if (typeof window.renderSalesAnalytics === 'function') window.renderSalesAnalytics();
      const modal = document.getElementById('confirm-modal');
      if (modal && modal.classList.contains('open') && typeof window.showConfirmation === 'function') {
        window.showConfirmation(booking);
      }
      if (window.notify) window.notify(out.message || 'Payment updated.', '✅');
    } catch (e) {
      if (window.notify) window.notify('Could not reach the server.', '❌');
    }
  };

  window.resolveAssetDamage = async function (assetId, action) {
    const assets = Array.isArray(window.assetsList) ? window.assetsList : [];
    const asset = assets.find(function (a) { return a.id === assetId; });
    if (!asset || Number(asset.damaged_qty) <= 0) return;
    let qty = Number(asset.damaged_qty);
    if (window.Swal) {
      const res = await window.Swal.fire({
        title: (action === 'repair' ? 'Repair & Return to Stock' : 'Write Off Damaged Assets'),
        input: 'number',
        inputLabel: 'Quantity (max ' + asset.damaged_qty + ')',
        inputValue: asset.damaged_qty,
        inputAttributes: { min: 1, max: asset.damaged_qty, step: 1 },
        showCancelButton: true,
        confirmButtonText: action === 'repair' ? 'Mark Repaired' : 'Write Off',
        confirmButtonColor: action === 'repair' ? '#2d7a3a' : '#b42318',
        inputValidator: function (val) {
          const n = Number(val);
          if (!Number.isInteger(n) || n < 1 || n > Number(asset.damaged_qty)) return 'Enter between 1 and ' + asset.damaged_qty;
        }
      });
      if (!res.isConfirmed) return;
      qty = Number(res.value);
    }
    try {
      const res = await fetch(apiBase() + '/assets/' + assetId + '/damage/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, qty })
      });
      const out = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        if (window.notify) window.notify(out.error || 'Could not update damaged asset.', '❌');
        return;
      }
      if (res.status === 202 || out.pendingApproval) {
        if (window.notify) window.notify(out.message || 'Submitted for Administrator approval.', '⏳');
        return;
      }
      if (typeof window.renderAssets === 'function') await window.renderAssets();
      if (window.notify) window.notify(out.message || 'Updated.', '✅');
    } catch (e) {
      if (window.notify) window.notify('Could not reach the server.', '❌');
    }
  };


  window.reviewBookingPaymentEntry = async function (bookingId, paymentId, status) {
    const bookings = window.data && Array.isArray(window.data.bookings) ? window.data.bookings : [];
    const booking = bookings.find(function (b) { return b.id === bookingId; });
    if (!booking || !String(booking.id).startsWith('DB-')) return;
    const dbId = String(booking.id).replace(/^DB-/, '');
    try {
      const r = await fetch(apiBase() + '/bookings/' + encodeURIComponent(dbId) + '/payments/' + encodeURIComponent(paymentId), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: status })
      });
      const out = await r.json().catch(function () { return {}; });
      if (!r.ok) {
        if (window.notify) window.notify(out.error || 'Could not update payment status.', '❌');
        return;
      }
      if (Array.isArray(out.payments)) booking.payments = out.payments;
      if (out.totalPaid != null) booking.totalPaid = Number(out.totalPaid);
      if (out.remainingBalance != null) booking.remainingBalance = Number(out.remainingBalance);
      if (typeof window.saveData === 'function') window.saveData();
      if (typeof window.renderBookings === 'function') window.renderBookings();
      if (typeof window.renderSalesAnalytics === 'function') window.renderSalesAnalytics();
      const modal = document.getElementById('confirm-modal');
      if (modal && modal.classList.contains('open') && typeof window.showConfirmation === 'function') {
        window.showConfirmation(booking);
      }
      if (window.notify) window.notify(out.message || 'Payment updated.', '✅');
    } catch (e) {
      if (window.notify) window.notify('Could not reach the server.', '❌');
    }
  };

  window.loadInventoryReadiness = async function () {
    const box = document.getElementById('inv-readiness-banner');
    if (!box) return;
    try {
      const res = await fetch(apiBase() + '/inventory/readiness?days=14', { cache: 'no-store' });
      const data = await res.json().catch(function () { return null; });
      if (!res.ok || !data) return;
      window._latestReadinessData = data;
      renderCompactInventoryNoticeBar();
    } catch (e) {}
  };

  function renderCompactInventoryNoticeBar() {
    const alertsBox = document.getElementById('inv-alerts');
    const readyBox = document.getElementById('inv-readiness-banner');
    if (readyBox) readyBox.innerHTML = '';
    if (!alertsBox) return;

    const invList = window.data && Array.isArray(window.data.inventory) ? window.data.inventory : [];
    const activeInventory = invList.filter(function (i) { return !i.archived; });
    const critical = activeInventory.filter(function (i) { return typeof window.stockStatus === 'function' && window.stockStatus(i).key === 'critical'; });
    const low = activeInventory.filter(function (i) { return typeof window.stockStatus === 'function' && window.stockStatus(i).key === 'low'; });
    const expired = activeInventory.filter(function (i) { return window.getExpiryInfo(i).key === 'expired' && Number(i.stock) > 0; });
    const expiring = activeInventory.filter(function (i) { return window.getExpiryInfo(i).key === 'soon' && Number(i.stock) > 0; });
    const lossStats = window.computeExpiredInventoryLosses(activeInventory);
    const rData = window._latestReadinessData || null;

    const chips = [];
    const detailLines = [];
    if (expired.length || lossStats.expiredItemCount > 0) {
      const lossTxt = lossStats.totalLossAmount > 0 ? ' (Loss: ' + money(lossStats.totalLossAmount) + ')' : '';
      chips.push('<span class="compact-chip compact-chip-danger" style="cursor:pointer" title="Filter expired items" onclick="document.querySelector(\'#inv-perish-pills [data-pf=expiring]\')?.click()">&#9200; ' + Math.max(expired.length, lossStats.expiredItemCount) + ' Expired' + esc(lossTxt) + '</span>');
      const lossDetails = lossStats.details.length
        ? lossStats.details.map(function (d) { return esc(d.name) + ' (' + d.expiredQty + ' ' + esc(d.unit) + (d.lossAmount > 0 ? ', Loss ' + money(d.lossAmount) : '') + ', exp ' + esc(d.expiryDate) + ')'; }).join(', ')
        : expired.map(function (i) { return esc(i.name) + ' (' + esc(i.expiryDate) + ')'; }).join(', ');
      detailLines.push('<div><strong style="color:#9b1c1c">Expired Perishables' + (lossStats.totalLossAmount > 0 ? ' &mdash; Est. Loss: ' + money(lossStats.totalLossAmount) : '') + ':</strong> ' + lossDetails + '</div>');
    }
    if (expiring.length) {
      chips.push('<span class="compact-chip compact-chip-warn">&#9888;&#65039; ' + expiring.length + ' Expiring Soon</span>');
      detailLines.push('<div><strong style="color:#92400e">Expiring Within 3 Days:</strong> ' + expiring.map(function (i) { return esc(i.name) + ' (' + esc(i.expiryDate) + ')'; }).join(', ') + '</div>');
    }
    if (critical.length) {
      chips.push('<span class="compact-chip compact-chip-danger">&#128680; ' + critical.length + ' Critical Stock</span>');
      detailLines.push('<div><strong style="color:#9b1c1c">Critical Stock:</strong> ' + critical.map(function (i) { return esc(i.name); }).join(', ') + '</div>');
    }
    if (low.length) {
      chips.push('<span class="compact-chip compact-chip-warn">' + low.length + ' Low Stock</span>');
      detailLines.push('<div><strong style="color:#92400e">Low Stock:</strong> ' + low.map(function (i) { return esc(i.name); }).join(', ') + '</div>');
    }
    if (rData) {
      if (!rData.upcomingEvents) {
        chips.push('<span class="compact-chip compact-chip-info">&#128197; No upcoming events (14d)</span>');
      } else if (rData.shortages && rData.shortages.length) {
        chips.push('<span class="compact-chip compact-chip-danger">&#9888;&#65039; ' + rData.shortages.length + ' Upcoming Event Shortage</span>');
        detailLines.push('<div><strong style="color:#9b1c1c">Stock Forecast (' + rData.upcomingEvents + ' event' + (rData.upcomingEvents === 1 ? '' : 's') + '):</strong> ' + rData.shortages.slice(0, 6).map(function (s) { return esc(s.name) + ' (need ' + s.required_qty + ', have ' + s.current_stock + ')'; }).join(', ') + '</div>');
      } else {
        chips.push('<span class="compact-chip compact-chip-ok">&#9989; Event Stocks Ready (' + rData.upcomingEvents + ')</span>');
      }
    }
    if (!chips.length) {
      alertsBox.innerHTML = '';
      return;
    }

    const toggleBtn = detailLines.length
      ? '<button type="button" class="btn btn-outline btn-sm" id="inv-alerts-toggle" style="padding:4px 10px;font-size:11.5px">' + (window._invAlertsExpanded ? 'Hide Details' : 'View Details (' + detailLines.length + ')') + '</button>'
      : '';
    alertsBox.innerHTML =
      '<div class="compact-alert-strip">' +
        '<div class="compact-alert-row">' +
          '<div class="compact-alert-chips">' + chips.join('') + '</div>' +
          toggleBtn +
        '</div>' +
        (detailLines.length && window._invAlertsExpanded ? '<div class="compact-alert-details">' + detailLines.join('') + '</div>' : '') +
      '</div>';

    const tgl = document.getElementById('inv-alerts-toggle');
    if (tgl) {
      tgl.addEventListener('click', function () {
        window._invAlertsExpanded = !window._invAlertsExpanded;
        renderCompactInventoryNoticeBar();
      });
    }
  }

  /* ------------------------------------------ 3. Enhanced Business Reports */
  function ensureReportsSections() {
    const viewRep = document.getElementById('view-reports');
    if (!viewRep) return;
    const grid = viewRep.querySelector('.stats-grid');
    if (grid && !document.getElementById('rep-profit-15')) {
      grid.style.gridTemplateColumns = 'repeat(5,1fr)';
      grid.insertAdjacentHTML('beforeend',
        '<div class="stat-card stat-accent"><div class="stat-label">Net Profit (15%)</div><div class="stat-value" id="rep-profit-15">&#8369;0</div></div>' +
        '<div class="stat-card stat-accent"><div class="stat-label">Paid Damage Fees</div><div class="stat-value" id="rep-damage-fees">&#8369;0</div></div>'
      );
    }
    if (!document.getElementById('rep-sales-detail-card')) {
      const card = document.createElement('div');
      card.className = 'card';
      card.id = 'rep-sales-detail-card';
      card.style.marginTop = '20px';
      card.innerHTML =
        '<div class="card-title">Sales Monitoring (Completed Events &amp; Damage Fees)</div>' +
        '<div class="table-wrap"><table><thead>' +
          '<tr><th>Booking ID</th><th>Date</th><th>Client &amp; Event</th><th>Package Sale</th><th>Paid Damage Fee</th><th>Total Sale</th><th>15% Net Profit</th><th>Conflict Notes</th></tr>' +
        '</thead><tbody id="rep-sales-detail-tbody"></tbody></table></div>';
      viewRep.appendChild(card);

      const invCard = document.createElement('div');
      invCard.className = 'card';
      invCard.id = 'rep-inv-detail-card';
      invCard.style.marginTop = '20px';
      invCard.innerHTML =
        '<div class="card-title">Inventory, Perishables &amp; Damaged Assets Report</div>' +
        '<div class="stats-grid" style="grid-template-columns:repeat(5,1fr);margin-bottom:14px">' +
          '<div class="stat-card"><div class="stat-label">Perishable Items</div><div class="stat-value" id="rep-perish-count">0</div></div>' +
          '<div class="stat-card"><div class="stat-label">Expiring / Expired</div><div class="stat-value" id="rep-expiring-count">0</div></div>' +
          '<div class="stat-card"><div class="stat-label">Expired Stock Loss</div><div class="stat-value" style="color:#b42318" id="rep-expired-loss">&#8369;0</div></div>' +
          '<div class="stat-card"><div class="stat-label">Damaged Asset Units</div><div class="stat-value" id="rep-damaged-count">0</div></div>' +
          '<div class="stat-card"><div class="stat-label">Total Stock Cost Value</div><div class="stat-value" id="rep-inv-value">&#8369;0</div></div>' +
        '</div>' +
        '<div class="table-wrap"><table><thead>' +
          '<tr><th>Item</th><th>Category</th><th>Stock</th><th>Perishable / Expiry</th><th>Stock Status</th><th>Supplier</th></tr>' +
        '</thead><tbody id="rep-inv-detail-tbody"></tbody></table></div>';
      viewRep.appendChild(invCard);

      const projCard = document.createElement('div');
      projCard.className = 'card';
      projCard.id = 'rep-proj-card';
      projCard.style.marginTop = '20px';
      projCard.innerHTML =
        '<div class="card-title">Financial Projections &amp; Pipeline Outlook</div>' +
        '<div class="stats-grid" style="grid-template-columns:repeat(4,1fr);margin-bottom:10px">' +
          '<div class="stat-card stat-accent"><div class="stat-label">Confirmed Pipeline Sales</div><div class="stat-value" id="rep-proj-confirmed">&#8369;0</div></div>' +
          '<div class="stat-card"><div class="stat-label">Pending Pipeline</div><div class="stat-value" id="rep-proj-pending">&#8369;0</div></div>' +
          '<div class="stat-card stat-accent"><div class="stat-label">Next-Month Projected Sales</div><div class="stat-value" id="rep-proj-next">&#8369;0</div></div>' +
          '<div class="stat-card stat-accent"><div class="stat-label">Projected 15% Net Profit</div><div class="stat-value" id="rep-proj-profit">&#8369;0</div></div>' +
        '</div>' +
        '<p id="rep-proj-note" style="margin:6px 0 0;font-size:13px;color:var(--text-muted)"></p>';
      viewRep.appendChild(projCard);
    }

    const sheet = document.getElementById('reports-print-sheet');
    if (sheet && !document.getElementById('rep-print-sales')) {
      sheet.insertAdjacentHTML('beforeend',
        '<h2>Completed Event Sales &amp; Paid Damage Fees</h2>' +
        '<table class="report-print-table"><thead>' +
          '<tr><th>Booking ID</th><th>Date</th><th>Client</th><th>Event</th><th>Package Sale</th><th>Paid Damage Fee</th><th>Total Sale</th><th>15% Profit</th></tr>' +
        '</thead><tbody id="rep-print-sales"></tbody></table>' +
        '<h2>Financial Projections</h2>' +
        '<table class="report-print-table"><thead>' +
          '<tr><th>Confirmed Pipeline</th><th>Pending Pipeline</th><th>Next-Month Projected Sales</th><th>Projected 15% Profit</th></tr>' +
        '</thead><tbody id="rep-print-projections"></tbody></table>'
      );
    }
  }

  /* ---------------------------------------- 4. Admin Booking Advisory Card */
  function ensureAdvisoryCard() {
    const viewStaff = document.getElementById('view-staff');
    const user = currentUser();
    if (!viewStaff || user.role !== 'admin' || document.getElementById('booking-advisory-card')) return;
    const card = document.createElement('div');
    card.className = 'card';
    card.id = 'booking-advisory-card';
    card.style.padding = '18px';
    card.style.marginBottom = '16px';
    card.innerHTML =
      '<h3 style="margin-top:0">Customer News &amp; Inventory-Linked Booking Advisory</h3>' +
      '<p style="margin:0 0 12px;font-size:13px;color:var(--text-muted)">The unavailability notice on the customer site turns on <strong>automatically</strong> whenever active inventory stocks are empty, depleted, or insufficient for package ingredients. Customize the announcement text displayed when triggered below.</p>' +
      '<div id="adv-live-status" style="margin-bottom:12px;padding:10px 14px;border-radius:8px;font-size:13px;background:#f8f4eb;border:1px solid #e6d7b8">Checking live inventory availability...</div>' +
      '<div class="form-group" style="margin-bottom:10px"><label for="adv-title">Advisory Headline</label><input id="adv-title" type="text" maxlength="140"></div>' +
      '<div class="form-group" style="margin-bottom:12px"><label for="adv-message">Professional Advisory Message</label><textarea id="adv-message" rows="4" maxlength="1500"></textarea></div>' +
      '<button type="button" class="btn btn-primary" id="adv-save-btn">Save Advisory Text</button>';
    viewStaff.prepend(card);

    fetch(apiBase() + '/settings/booking-advisory', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (adv) {
        if (!adv) return;
        const statusEl = document.getElementById('adv-live-status');
        if (statusEl) {
          statusEl.innerHTML = adv.active
            ? '<strong style="color:#9b1c1c">Currently Showing Advisory to Customers:</strong> Inventory stocks are empty or insufficient (' + esc((adv.shortages || []).slice(0, 3).join(', ') || 'restock needed') + ').'
            : '<strong style="color:#1e6b34">Online Reservations Open:</strong> All required inventory stocks are currently sufficient.';
        }
        document.getElementById('adv-title').value = adv.title || '';
        document.getElementById('adv-message').value = adv.message || '';
      }).catch(function () {});

    document.getElementById('adv-save-btn').addEventListener('click', async function () {
      const btn = this;
      const title = document.getElementById('adv-title').value.trim();
      const message = document.getElementById('adv-message').value.trim();
      btn.disabled = true;
      try {
        const res = await fetch(apiBase() + '/settings/booking-advisory', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ active: false, title, message })
        });
        const out = await res.json().catch(function () { return {}; });
        if (res.ok) {
          if (out.title) document.getElementById('adv-title').value = out.title;
          if (out.advisoryMessage) document.getElementById('adv-message').value = out.advisoryMessage;
        }
        if (window.notify) window.notify(res.ok ? (out.message || 'Advisory updated.') : (out.error || 'Could not save advisory.'), res.ok ? '✅' : '❌');
      } catch (e) {
        if (window.notify) window.notify('Could not reach the server.', '❌');
      } finally {
        btn.disabled = false;
      }
    });
  }

  /* ---------------------------------------- 5. Printable Event Sheet */
  window.printBookingEventSheet = function (booking) {
    if (!booking) return;
    const pkgs = Array.isArray(window.packagesList) ? window.packagesList : [];
    const pkg = pkgs.find(function (p) { return p.name === booking.package; });
    const team = Array.isArray(booking.assignedEmployees) ? booking.assignedEmployees : [];
    const baseTotal = Number(booking.amount) || 0;
    const dmgFee = (booking.status === 'Completed' && booking.damageFeePaid && Number(booking.damageFee) > 0) ? Number(booking.damageFee) : 0;
    const total = baseTotal + dmgFee;
    const dp = Number(booking.dp) || Math.round(baseTotal * 0.2);
    const dishesHtml = pkg && Array.isArray(pkg.dishes) && pkg.dishes.length
      ? pkg.dishes.map(function (d) { return '<li>' + esc(d.name) + ' <small>(' + esc(d.category) + ')</small></li>'; }).join('')
      : '<li>See package configuration</li>';
    const assetsHtml = pkg && Array.isArray(pkg.assets) && pkg.assets.length
      ? pkg.assets.map(function (a) { return '<li>&#9744; ' + esc(a.name) + ' &times; ' + esc(a.qty_required) + ' ' + esc(a.unit || 'pcs') + '</li>'; }).join('')
      : '<li>No package assets listed</li>';
    const freebiesHtml = pkg && Array.isArray(pkg.freebies) && pkg.freebies.length
      ? pkg.freebies.map(function (f) { return '<li>' + esc(f.name) + '</li>'; }).join('')
      : '<li>None</li>';
    const teamHtml = team.length
      ? team.map(function (m) { return '<li>' + esc(m.name) + ' &mdash; ' + esc(m.job_role || 'Crew') + '</li>'; }).join('')
      : '<li>No crew assigned yet</li>';

    const win = window.open('', '_blank', 'width=860,height=740');
    if (!win) {
      if (window.notify) window.notify('Allow pop-ups to open the printable Event Sheet.', '⚠️');
      return;
    }
    win.document.write(
      '<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Event Sheet - ' + esc(booking.id) + '</title>' +
      '<style>body{font-family:Segoe UI,Arial,sans-serif;color:#222;margin:28px;line-height:1.45}' +
      '.hdr{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:2px solid #8d6a36;padding-bottom:10px;margin-bottom:18px}' +
      '.brand{font-size:22px;font-weight:700;color:#6c4f24}.meta{text-align:right;font-size:12px;color:#666}' +
      '.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px 20px;margin-bottom:16px;font-size:13px}' +
      '.box{border:1px solid #ddd;border-radius:8px;padding:12px;margin-bottom:14px}' +
      '.box h3{margin:0 0 8px;font-size:14px;color:#6c4f24;text-transform:uppercase;letter-spacing:.4px}' +
      'ul{margin:0;padding-left:18px;font-size:13px}li{margin:2px 0}' +
      'table{width:100%;border-collapse:collapse;font-size:13px}td,th{border:1px solid #ddd;padding:6px 8px;text-align:left}' +
      '@media print{button{display:none!important}}</style></head><body>' +
      '<div class="hdr"><div><div class="brand">Nard\'s Catering &amp; Setup</div><div>Event Details &amp; Dispatch Sheet</div></div>' +
      '<div class="meta"><strong>' + esc(booking.id) + '</strong><br>Status: ' + esc(booking.status) + '<br>Printed: ' + esc(new Date().toLocaleString('en-PH')) + '</div></div>' +
      '<div class="grid">' +
        '<div><strong>Client:</strong> ' + esc(booking.client) + '</div>' +
        '<div><strong>Phone:</strong> ' + esc(booking.phone) + '</div>' +
        '<div><strong>Event:</strong> ' + esc(booking.event) + ' (' + esc(booking.guests || 0) + ' pax)</div>' +
        '<div><strong>Date &amp; Time:</strong> ' + esc(booking.date) + ' ' + esc(booking.time || '') + '</div>' +
        '<div style="grid-column:1/-1"><strong>Venue / Address:</strong> ' + esc(booking.venue || 'TBD') + '</div>' +
        '<div><strong>Package:</strong> ' + esc(booking.package || 'TBD') + '</div>' +
        '<div><strong>Transport Fee:</strong> ' + (Number(booking.transportFee) > 0 ? esc(money(booking.transportFee)) + (Number(booking.distanceKm) > 0 ? ' (' + esc(booking.distanceKm) + ' km from Cainta)' : ' (30 km base)') : 'Included (₱500 base)') + '</div>' +
        '<div><strong>Payment:</strong> ' + (booking.paid ? 'Paid' : booking.paymentProof ? 'Receipt Submitted' : 'Unpaid') + (booking.gcashRef ? ' (Ref: ' + esc(booking.gcashRef) + ')' : '') + '</div>' +
      '</div>' +
      '<div class="grid">' +
        '<div class="box"><h3>Menu Dishes</h3><ul>' + dishesHtml + '</ul></div>' +
        '<div class="box"><h3>Catering Assets Dispatch &amp; Return Checklist</h3><ul>' + assetsHtml + '</ul></div>' +
        '<div class="box"><h3>Freebies / Inclusions</h3><ul>' + freebiesHtml + '</ul></div>' +
        '<div class="box"><h3>Assigned Crew (' + team.length + ')</h3><ul>' + teamHtml + '</ul></div>' +
      '</div>' +
      (booking.addReq || booking.notes || booking.damageConflictNotes ? '<div class="box"><h3>Special Requests &amp; Conflict Notes</h3>' +
        (booking.addReq ? '<div><strong>Additional Request:</strong> ' + esc(booking.addReq) + '</div>' : '') +
        (booking.notes ? '<div><strong>Notes:</strong> ' + esc(booking.notes) + '</div>' : '') +
        (booking.damageConflictNotes ? '<div><strong>Conflict / Return Notes:</strong> ' + esc(booking.damageConflictNotes) + '</div>' : '') +
      '</div>' : '') +
      '<div class="box"><h3>Payment Summary</h3><table><thead><tr><th>Package Contract</th><th>20% Down Payment</th><th>Paid Damage Fee</th><th>Total Collected / Due</th></tr></thead>' +
      '<tbody><tr><td>' + esc(money(baseTotal)) + '</td><td>' + esc(money(dp)) + '</td><td>' + esc(money(dmgFee)) + '</td><td><strong>' + esc(money(total)) + '</strong></td></tr></tbody></table></div>' +
      '<div style="text-align:right;margin-top:16px"><button onclick="window.print()" style="padding:8px 16px;background:#8d6a36;color:#fff;border:0;border-radius:6px;cursor:pointer">Print Event Sheet</button></div>' +
      '</body></html>'
    );
    win.document.close();
  };

  /* ------------------------------------------- 6. Hook existing portal APIs */
  function installHooks() {
    ensureInventoryEnhancements();
    ensureCategoryHubs();
    ensureReportsSections();
    ensureAdvisoryCard();

    if (typeof window.navigate === 'function' && !window.navigate._wrappedOps) {
      const origNav = window.navigate;
      window.navigate = function (view) {
        const res = origNav.apply(this, arguments);
        ensureCategoryHubs();
        highlightGroupedNav(view);
        return res;
      };
      window.navigate._wrappedOps = true;
    }

    if (typeof window.setInventoryArchiveView === 'function' && !window.setInventoryArchiveView._wrappedOps) {
      const origArch = window.setInventoryArchiveView;
      window.setInventoryArchiveView = function (showArchive) {
        window.inventoryArchiveView = Boolean(showArchive);
        setInvMode('items');
        return origArch.apply(this, arguments);
      };
      window.setInventoryArchiveView._wrappedOps = true;
    }

    if (typeof window.setAssetArchiveView === 'function' && !window.setAssetArchiveView._wrappedOps) {
      const origAssetArch = window.setAssetArchiveView;
      window.setAssetArchiveView = function (showArchive) {
        window.assetArchiveView = Boolean(showArchive);
        setAssetMode(showArchive ? 'archive' : 'active');
        return origAssetArch.apply(this, arguments);
      };
      window.setAssetArchiveView._wrappedOps = true;
    }

    window.renderInventory = function () {
      ensureInventoryEnhancements();
      const invList = window.data && Array.isArray(window.data.inventory) ? window.data.inventory : [];
      const search = (document.getElementById('inv-search')?.value || '').toLowerCase();
      const arch = Boolean(window.inventoryArchiveView);
      const items = invList.filter(function (i) {
        if (Boolean(i.archived) !== arch) return false;
        if (!arch && inventoryPerishableFilter === 'perishable' && !i.isPerishable) return false;
        if (!arch && inventoryPerishableFilter === 'expiring') {
          const ex = window.getExpiryInfo(i);
          if (ex.key !== 'expired' && ex.key !== 'soon') return false;
        }
        return !search || String(i.name || '').toLowerCase().includes(search) || String(i.category || '').toLowerCase().includes(search) || String(i.supplier || '').toLowerCase().includes(search);
      });

      const tbody = document.getElementById('inventory-tbody');
      if (tbody) {
        const archivedCount = invList.filter(function (i) { return Boolean(i.archived); }).length;
        const emptyHtml = arch
          ? '<tr><td colspan="8"><div class="empty-state"><div class="empty-icon">&#129474;</div><p>No archived ingredients.</p></div></td></tr>'
          : (!search && inventoryPerishableFilter === 'all' && archivedCount > 0
              ? '<tr><td colspan="8"><div class="empty-state"><div class="empty-icon">&#129474;</div><p>No active ingredients.</p><p style="font-size:12.5px;color:var(--text-muted);margin-top:4px">You have <strong>' + archivedCount + '</strong> archived ingredient(s) in the Archive tab.</p><button type="button" class="btn btn-outline btn-sm" style="margin-top:10px" onclick="setInventoryArchiveView(true)">Open Archive (' + archivedCount + ')</button></div></td></tr>'
              : '<tr><td colspan="8"><div class="empty-state"><div class="empty-icon">&#129474;</div><p>No matching ingredients found.</p></div></td></tr>');
        tbody.innerHTML = items.length ? items.map(function (i) {
          const realIdx = invList.indexOf(i);
          const s = typeof window.stockStatus === 'function' ? window.stockStatus(i) : { label: 'OK', cls: 'badge-success', fillCls: 'fill-success', pct: 100 };
          const ex = window.getExpiryInfo(i);
          const expPill = ex.cls
            ? '<span class="badge ' + ex.cls + '" style="cursor:pointer" title="Click to inspect FEFO batch lots &amp; expiry losses" onclick="window.openInventoryBatchesModal(' + realIdx + ')">' + esc(ex.label) + '</span>'
            : '<span class="badge" style="cursor:pointer;' + (ex.style || '') + '" title="Click to inspect FEFO batch lots" onclick="window.openInventoryBatchesModal(' + realIdx + ')">' + esc(ex.label) + '</span>';
          const expDateLine = i.isPerishable && i.expiryDate ? '<br><small style="color:var(--text-muted)">Exp: ' + esc(i.expiryDate) + '</small>' : '';
          const itemLossData = window.computeExpiredInventoryLosses([i]);
          const expLossLine = itemLossData.totalLossAmount > 0
            ? '<br><small style="color:#b42318;font-weight:700">Expired Loss: ' + esc(money(itemLossData.totalLossAmount)) + '</small>'
            : '';
          const lots = Array.isArray(i.batches) ? i.batches : [];
          const lotsLine = (lots.length > 0 || (i.isPerishable && i.dbId))
            ? '<br><button type="button" class="btn btn-outline btn-sm" style="margin-top:4px;padding:2px 8px;font-size:11px;cursor:pointer" onclick="window.openInventoryBatchesModal(' + realIdx + ')">'
              + (lots.length > 1 ? 'FEFO Lots (' + lots.length + ')' : 'FEFO Lots')
              + '</button>'
            : '';
          const metaLine = esc(i.category || 'Other') + (i.supplier ? ' &middot; ' + esc(i.supplier) : '') + (Number(i.costPerUnit) > 0 ? ' &middot; ' + money(i.costPerUnit) + '/' + esc(i.unit || 'pc') : '');
          const actionsHtml = arch
            ? '<button class="btn btn-success btn-sm" onclick="restoreIngredient(' + realIdx + ')">Restore</button>'
            : '<div class="ops-actions">' +
                '<button class="btn btn-success btn-sm" onclick="openRestockModal(' + realIdx + ')">+ Restock</button>' +
                '<button class="btn btn-outline btn-sm" onclick="openIngredientModal(' + realIdx + ')">Edit</button>' +
                (i.isPerishable && Number(i.stock) > 0 && (ex.key === 'expired' || ex.key === 'soon')
                  ? '<button class="btn btn-warning btn-sm" style="background:#b45309;color:#fff;border:0" onclick="openDisposeModal(' + realIdx + ')">Dispose</button>' : '') +
                '<button class="btn btn-danger btn-sm" onclick="deleteIngredient(' + realIdx + ')">Archive</button>' +
              '</div>';
          return '<tr>' +
            '<td><strong>' + esc(i.name) + '</strong><br><small style="color:var(--text-muted)">' + metaLine + '</small></td>' +
            '<td><strong>' + esc(i.stock) + '</strong> ' + esc(i.unit || '') + '</td>' +
            '<td>' + esc(i.min) + ' / ' + esc(i.good) + '</td>' +
            '<td>' + expPill + expDateLine + expLossLine + lotsLine + '</td>' +
            '<td style="min-width:110px"><div style="font-size:12px;color:var(--text-muted)">' + Math.round(s.pct) + '%</div><div class="progress-bar"><div class="progress-fill ' + s.fillCls + '" style="width:' + s.pct + '%"></div></div></td>' +
            '<td>' + (arch ? '<span class="badge badge-warning">Archived</span>' : '<span class="badge ' + s.cls + '">' + esc(s.label) + '</span>') + '</td>' +
            '<td style="font-size:12px;color:var(--text-muted)">' + esc(arch ? (i.archivedAt || i.updated || '-') : (i.updated || '-')) + '</td>' +
            '<td>' + actionsHtml + '</td>' +
          '</tr>';
        }).join('') : emptyHtml;
      }

      const activeBtn = document.getElementById('inventory-active-btn');
      const archBtn = document.getElementById('inventory-archive-btn');
      if (activeBtn) activeBtn.className = 'btn ' + (!arch && inventoryMode === 'items' ? 'btn-primary' : 'btn-outline');
      if (archBtn) archBtn.className = 'btn ' + (arch && inventoryMode === 'items' ? 'btn-primary' : 'btn-outline');

      const alertsBox = document.getElementById('inv-alerts');
      if (alertsBox) renderCompactInventoryNoticeBar();

      window.loadInventoryReadiness();
      loadApprovalsList('pending');
      if (inventoryMode === 'log') {
        const f = document.getElementById('inv-log-type-filter');
        loadMovementLog('inventory-log-tbody', f ? f.value : '');
      }
    };
    window.renderInventory._wrappedOps = true;

    window.renderAssets = async function () {
      ensureInventoryEnhancements();
      if (typeof window.fetchAssets === 'function') await window.fetchAssets();
      const assets = Array.isArray(window.assetsList) ? window.assetsList : [];
      const search = (document.getElementById('asset-search')?.value || '').toLowerCase();
      const active = assets.filter(function (a) { return !Number(a.is_archived) && (!search || String(a.name || '').toLowerCase().includes(search)); });
      const archived = assets.filter(function (a) { return Number(a.is_archived); });
      const damaged = assets.filter(function (a) { return !Number(a.is_archived) && Number(a.damaged_qty) > 0; });

      const tbody = document.getElementById('assets-tbody');
      if (tbody) {
        tbody.innerHTML = active.length ? active.map(function (a) {
          const dmgBadge = Number(a.damaged_qty) > 0
            ? '<span class="badge badge-danger">' + Number(a.damaged_qty) + ' damaged</span>'
            : '<span style="color:var(--text-muted)">0</span>';
          const retail = Math.max(0, Number(a.retail_price) || 0);
          return '<tr>' +
            '<td><strong>' + esc(a.name) + '</strong></td>' +
            '<td><strong>' + esc(a.quantity) + '</strong></td>' +
            '<td>' + dmgBadge + '</td>' +
            '<td>' + esc(a.unit || 'pcs') + '</td>' +
            '<td><strong>' + esc(money(retail)) + '</strong></td>' +
            '<td><div class="ops-actions">' +
              '<button class="btn btn-success btn-sm" onclick="openAssetPurchaseModal(' + a.id + ')">+ Purchase</button>' +
              '<button class="btn btn-outline btn-sm" onclick="openAssetModal(' + a.id + ')">Edit</button>' +
              (Number(a.quantity) > 0 ? '<button class="btn btn-outline btn-sm" style="color:#b42318;border-color:#f3c6c3" onclick="openDamageAssetModal(' + a.id + ')">Report Damage</button>' : '') +
              '<button class="btn btn-danger btn-sm" onclick="deleteAsset(' + a.id + ')">Archive</button>' +
            '</div></td>' +
          '</tr>';
        }).join('') : '<tr><td colspan="6"><div class="empty-state"><div class="empty-icon">&#129681;</div><p>No assets yet. Add your first catering asset.</p></div></td></tr>';
      }

      const archBody = document.getElementById('assets-archive-tbody');
      if (archBody) {
        archBody.innerHTML = archived.length ? archived.map(function (a) {
          return '<tr><td><strong>' + esc(a.name) + '</strong></td><td>' + esc(a.quantity) + '</td><td>' + esc(a.unit) + '</td><td style="font-size:12px;color:var(--text-muted)">Archived</td><td><button class="btn btn-success btn-sm" onclick="restoreAsset(' + a.id + ')">Restore</button></td></tr>';
        }).join('') : '<tr><td colspan="5"><div class="empty-state"><div class="empty-icon">&#128230;</div><p>No archived assets.</p></div></td></tr>';
      }

      const dmgBtn = document.getElementById('assets-damaged-btn');
      if (dmgBtn) dmgBtn.textContent = 'Damaged Assets (' + damaged.length + ')';
      const dmgBody = document.getElementById('assets-damaged-tbody');
      if (dmgBody) {
        dmgBody.innerHTML = damaged.length ? damaged.map(function (a) {
          return '<tr>' +
            '<td><strong>' + esc(a.name) + '</strong></td>' +
            '<td>' + esc(a.quantity) + '</td>' +
            '<td><span class="badge badge-danger">' + esc(a.damaged_qty) + '</span></td>' +
            '<td>' + esc(a.unit || 'pcs') + '</td>' +
            '<td>' + esc(a.damage_notes || '-') + '</td>' +
            '<td><div class="ops-actions">' +
              '<button class="btn btn-success btn-sm" onclick="resolveAssetDamage(' + a.id + ', \'repair\')">Mark Repaired</button>' +
              '<button class="btn btn-danger btn-sm" onclick="resolveAssetDamage(' + a.id + ', \'writeoff\')">Write Off</button>' +
            '</div></td>' +
          '</tr>';
        }).join('') : '<tr><td colspan="6"><div class="empty-state"><div class="empty-icon">&#9989;</div><p>No damaged assets reported.</p></div></td></tr>';
      }

      if (assetMode === 'log') loadMovementLog('assets-log-tbody', 'asset');
      else setAssetMode(window.assetArchiveView ? 'archive' : (assetMode === 'damaged' ? 'damaged' : 'active'));
      loadApprovalsList('pending');
    };
    window.renderAssets._wrappedOps = true;

    if (typeof window.renderReports === 'function' && !window.renderReports._wrappedOps) {
      const origRenderRep = window.renderReports;
      window.renderReports = function () {
        ensureReportsSections();
        origRenderRep.apply(this, arguments);
        const bookings = window.data && Array.isArray(window.data.bookings) ? window.data.bookings : [];
        const inv = window.data && Array.isArray(window.data.inventory) ? window.data.inventory.filter(function (i) { return !i.archived; }) : [];
        const assets = Array.isArray(window.assetsList) ? window.assetsList.filter(function (a) { return !Number(a.is_archived); }) : [];

        const completedBookings = bookings.filter(function (b) { return b.status === 'Completed'; });
        const confirmedBookings = bookings.filter(function (b) { return b.status === 'Confirmed' && !b.archived; });
        const pendingBookings = bookings.filter(function (b) { return b.status === 'Pending' && !b.archived; });

        const totalRev = completedBookings.reduce(function (s, b) { return s + bookingTotalWithDamages(b); }, 0);
        const totalDamageFees = completedBookings.reduce(function (s, b) { return s + (b.damageFeePaid && Number(b.damageFee) > 0 ? Number(b.damageFee) : 0); }, 0);
        const profit15 = Number((totalRev * 0.15).toFixed(2));
        const completedCount = completedBookings.length;
        const avg = completedCount ? Math.round(totalRev / completedCount) : 0;

        const setTxt = function (id, txt) { var el = document.getElementById(id); if (el) el.textContent = txt; };
        setTxt('rep-total-rev', money(totalRev));
        setTxt('rep-completed', String(completedCount));
        setTxt('rep-avg', money(avg));
        setTxt('rep-profit-15', money(profit15));
        setTxt('rep-damage-fees', money(totalDamageFees));
        setTxt('rep-print-total-rev', money(totalRev));
        setTxt('rep-print-completed', String(completedCount));
        setTxt('rep-print-avg', money(avg));

        // Inventory + Perishables + Damaged summary in Reports
        const perishCount = inv.filter(function (i) { return i.isPerishable; }).length;
        const expSoonOrExpired = inv.filter(function (i) { const k = window.getExpiryInfo(i).key; return (k === 'expired' || k === 'soon') && Number(i.stock) > 0; }).length;
        const expLossSummary = window.computeExpiredInventoryLosses(inv);
        const dmgUnits = assets.reduce(function (s, a) { return s + (Number(a.damaged_qty) || 0); }, 0);
        const stockVal = inv.reduce(function (s, i) { return s + (Number(i.stock) || 0) * (Number(i.costPerUnit) || 0); }, 0);
        setTxt('rep-perish-count', String(perishCount));
        setTxt('rep-expiring-count', String(expSoonOrExpired));
        setTxt('rep-expired-loss', money(expLossSummary.totalLossAmount));
        setTxt('rep-damaged-count', String(dmgUnits));
        setTxt('rep-inv-value', money(Number(stockVal.toFixed(2))));

        const invTbody = document.getElementById('rep-inv-detail-tbody');
        if (invTbody) {
          invTbody.innerHTML = inv.length ? inv.map(function (i) {
            const st = typeof window.stockStatus === 'function' ? window.stockStatus(i) : { label: 'OK', cls: 'badge-success' };
            const ex = window.getExpiryInfo(i);
            return '<tr><td><strong>' + esc(i.name) + '</strong></td><td>' + esc(i.category || 'Other') + '</td><td>' + esc(i.stock) + ' ' + esc(i.unit || '') + '</td><td>' + esc(ex.label) + (i.expiryDate ? ' (' + esc(i.expiryDate) + ')' : '') + '</td><td><span class="badge ' + st.cls + '">' + esc(st.label) + '</span></td><td>' + esc(i.supplier || '-') + '</td></tr>';
          }).join('') : '<tr><td colspan="6">No active inventory items.</td></tr>';
        }

        // Financial Projections
        const confirmedPipeline = confirmedBookings.reduce(function (s, b) { return s + (Number(b.amount) || 0); }, 0);
        const pendingPipeline = pendingBookings.reduce(function (s, b) { return s + (Number(b.amount) || 0); }, 0);
        const now = new Date();
        const nextMonthDate = new Date(now.getFullYear(), now.getMonth() + 1, 1);
        const nextPrefix = nextMonthDate.getFullYear() + '-' + String(nextMonthDate.getMonth() + 1).padStart(2, '0');
        const nextMonthConfirmed = confirmedBookings.filter(function (b) { return String(b.date || '').slice(0, 7) === nextPrefix; }).reduce(function (s, b) { return s + (Number(b.amount) || 0); }, 0);
        const recentMonths = new Set();
        for (let m = 1; m <= 3; m++) {
          const d = new Date(now.getFullYear(), now.getMonth() - m, 1);
          recentMonths.add(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'));
        }
        const trailingAvg = Math.round(completedBookings.filter(function (b) { return recentMonths.has(String(b.date || '').slice(0, 7)); }).reduce(function (s, b) { return s + bookingTotalWithDamages(b); }, 0) / 3);
        const projectedNextSales = nextMonthConfirmed + Math.round(pendingPipeline * 0.5) + (nextMonthConfirmed ? 0 : trailingAvg);
        const projected15Profit = Number((projectedNextSales * 0.15).toFixed(2));

        setTxt('rep-proj-confirmed', money(confirmedPipeline));
        setTxt('rep-proj-pending', money(pendingPipeline));
        setTxt('rep-proj-next', money(projectedNextSales));
        setTxt('rep-proj-profit', money(projected15Profit));
        setTxt('rep-proj-note', 'Based on ' + confirmedBookings.length + ' confirmed event(s) in pipeline, 50% conversion weight on ' + pendingBookings.length + ' pending request(s), and trailing 3-month completed average (' + money(trailingAvg) + '/mo).');

        const printProj = document.getElementById('rep-print-projections');
        if (printProj) {
          printProj.innerHTML = '<tr><td>' + esc(money(confirmedPipeline)) + '</td><td>' + esc(money(pendingPipeline)) + '</td><td>' + esc(money(projectedNextSales)) + '</td><td>' + esc(money(projected15Profit)) + '</td></tr>';
        }

        const salesBody = document.getElementById('rep-sales-detail-tbody');
        const printSales = document.getElementById('rep-print-sales');
        const sorted = completedBookings.slice().sort(function (a, b) { return String(b.date || '').localeCompare(String(a.date || '')); });
        if (salesBody) {
          salesBody.innerHTML = sorted.length ? sorted.map(function (b) {
            const pkgAmt = Number(b.amount) || 0;
            const dmgAmt = (b.damageFeePaid && Number(b.damageFee) > 0) ? Number(b.damageFee) : 0;
            const totAmt = pkgAmt + dmgAmt;
            const p15 = Number((totAmt * 0.15).toFixed(2));
            return '<tr>' +
              '<td><span class="badge badge-gold">' + esc(b.id) + '</span></td>' +
              '<td>' + esc(b.date || '-') + '</td>' +
              '<td><strong>' + esc(b.client) + '</strong><br><span style="font-size:12px;color:var(--text-muted)">' + esc(b.event) + '</span></td>' +
              '<td>' + esc(money(pkgAmt)) + (Number(b.transportFee) > 0 ? '<br><span style="font-size:11px;color:var(--text-muted)">incl. ' + esc(money(b.transportFee)) + ' transport</span>' : '') + '</td>' +
              '<td>' + (dmgAmt > 0 ? '<span class="badge badge-warning">' + esc(money(dmgAmt)) + '</span>' : '-') + '</td>' +
              '<td><strong>' + esc(money(totAmt)) + '</strong></td>' +
              '<td>' + esc(money(p15)) + '</td>' +
              '<td style="font-size:12px">' + esc(b.damageConflictNotes || '-') + '</td>' +
            '</tr>';
          }).join('') : '<tr><td colspan="8">No completed events recorded yet.</td></tr>';
        }
        if (printSales) {
          printSales.innerHTML = sorted.length ? sorted.map(function (b) {
            const pkgAmt = Number(b.amount) || 0;
            const dmgAmt = (b.damageFeePaid && Number(b.damageFee) > 0) ? Number(b.damageFee) : 0;
            const totAmt = pkgAmt + dmgAmt;
            const p15 = Number((totAmt * 0.15).toFixed(2));
            return '<tr><td>' + esc(b.id) + '</td><td>' + esc(b.date || '-') + '</td><td>' + esc(b.client) + '</td><td>' + esc(b.event) + '</td><td>' + esc(money(pkgAmt)) + '</td><td>' + esc(money(dmgAmt)) + '</td><td>' + esc(money(totAmt)) + '</td><td>' + esc(money(p15)) + '</td></tr>';
          }).join('') : '<tr><td colspan="8">No completed events recorded yet.</td></tr>';
        }
      };
      window.renderReports._wrappedOps = true;
    }

    if (typeof window.showConfirmation === 'function' && !window.showConfirmation._wrappedOps) {
      const origShow = window.showConfirmation;
      window.showConfirmation = function (booking) {
        const res = origShow.apply(this, arguments);
        const grid = document.querySelector('#confirm-box-content .confirm-grid');
        if (grid && booking) {
          const renderDeployedAssetsPanel = function (depList) {
            if (!Array.isArray(depList) || !depList.length) return;
            const prev = grid.querySelector('[data-op="deployed-assets"]');
            if (prev) prev.remove();
            const liveAssets = Array.isArray(window.assetsList) ? window.assetsList : [];
            const rowsHtml = depList.map(function (d) {
              const live = liveAssets.find(function (a) { return Number(a.id) === Number(d.asset_id); });
              const stockNow = live ? Number(live.quantity) : (d.current_stock != null ? Number(d.current_stock) : 0);
              const retail = Number(d.retail_price != null ? d.retail_price : (live && live.retail_price)) || 0;
              const deployed = Number(d.qty_deployed ?? d.qty_required) || 0;
              const extraCompleted = String(booking.status || '').toLowerCase() === 'completed'
                ? ' &middot; Returned: ' + (Number(d.qty_returned) || 0) + (Number(d.qty_damaged) > 0 ? ' &middot; <strong style="color:#9b1c1c">Damaged: ' + Number(d.qty_damaged) + (retail > 0 ? ' (' + esc(money(Number(d.qty_damaged) * retail)) + ')' : '') + '</strong>' : '')
                : '';
              return '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:5px 0;border-bottom:1px dashed #e6dcc8;font-size:12.5px">' +
                '<div><strong>' + esc(d.name) + '</strong> &mdash; Deployed: <strong>' + deployed + '</strong> ' + esc(d.unit || 'pcs') + extraCompleted + '</div>' +
                '<div style="white-space:nowrap;font-size:12px"><span class="badge ' + (stockNow > 0 ? 'badge-success' : 'badge-warning') + '">Stock Left: ' + stockNow + ' ' + esc(d.unit || 'pcs') + '</span>' + (retail > 0 ? ' <span style="color:#706454">(' + esc(money(retail)) + ')</span>' : '') + '</div>' +
              '</div>';
            }).join('');
            const div = document.createElement('div');
            div.className = 'confirm-field';
            div.dataset.op = 'deployed-assets';
            div.style.gridColumn = '1/-1';
            div.innerHTML = '<label>Deployed Catering Assets &amp; Remaining Inventory Stocks</label><div style="margin-top:4px;padding:8px 10px;border-radius:8px;background:#faf6ed;border:1px solid #e6dcc8">' + rowsHtml + '</div>';
            grid.appendChild(div);
          };

          if (Array.isArray(booking.deployedAssets) && booking.deployedAssets.length) {
            renderDeployedAssetsPanel(booking.deployedAssets);
          } else if (String(booking.id || '').startsWith('DB-') && ['confirmed', 'completed'].includes(String(booking.status || '').toLowerCase())) {
            const dbId = String(booking.id).replace(/^DB-/, '');
            fetch(apiBase() + '/bookings/' + encodeURIComponent(dbId) + '/assets', { cache: 'no-store' })
              .then(function (r) { return r.ok ? r.json() : null; })
              .then(function (payload) {
                if (payload && Array.isArray(payload.assets) && payload.assets.length) {
                  booking.deployedAssets = payload.assets;
                  renderDeployedAssetsPanel(payload.assets);
                }
              }).catch(function () {});
          }

          if (booking.selectedMenus && !grid.querySelector('[data-op="selected-menus"]')) {
            let formatted = esc(booking.selectedMenus);
            try {
              const p = typeof booking.selectedMenus === 'string' ? JSON.parse(booking.selectedMenus) : booking.selectedMenus;
              if (p && (Array.isArray(p.main) || Array.isArray(p.desserts))) {
                const lines = [];
                if (Array.isArray(p.main) && p.main.length) lines.push('<strong>Main:</strong> ' + p.main.map(esc).join(', '));
                if (Array.isArray(p.desserts) && p.desserts.length) lines.push('<strong>Desserts:</strong> ' + p.desserts.map(esc).join(', '));
                formatted = lines.join('<br>');
              }
            } catch (e) {}
            const div = document.createElement('div');
            div.className = 'confirm-field';
            div.dataset.op = 'selected-menus';
            div.style.gridColumn = '1/-1';
            div.innerHTML = '<label>Customer Selected Menus</label><p>' + formatted + '</p>';
            grid.appendChild(div);
          }
          if (booking.refundReceipt && !grid.querySelector('[data-op="refund-receipt-field"]')) {
            const safeUrl = esc(booking.refundReceipt).replace(/'/g, '&#39;');
            const div = document.createElement('div');
            div.className = 'confirm-field';
            div.dataset.op = 'refund-receipt-field';
            div.innerHTML = '<label>Cancellation Refund Receipt</label><p><button type="button" class="btn btn-success btn-sm" onclick="window.open(\'' + safeUrl + '\', \'_blank\', \'noopener\')">View Refund Receipt</button></p>';
            grid.appendChild(div);
          }

          if (String(booking.id || '').startsWith('DB-')) {
            const oldLedger = grid.querySelector('[data-op="payment-ledger-field"]');
            if (oldLedger) oldLedger.remove();
            const ledgerDiv = document.createElement('div');
            ledgerDiv.className = 'confirm-field';
            ledgerDiv.dataset.op = 'payment-ledger-field';
            ledgerDiv.style.gridColumn = '1/-1';
            const dbId = String(booking.id).replace(/^DB-/, '');
            const u = currentUser();
            const canVerifyPay = u.role === 'admin' || u.role === 'manager';
            const renderLedgerPanel = function (ledgerRows) {
              const rows = Array.isArray(ledgerRows) ? ledgerRows : [];
              const collected = collectedAmount(Object.assign({}, booking, { payments: rows }));
              const balance = balanceAmount(Object.assign({}, booking, { payments: rows }));
              const itemsHtml = rows.length
                ? rows.map(function (p) {
                    const st = String(p.status || 'pending_review').toLowerCase();
                    const badgeColor = st === 'verified' || st === 'paid' || st === 'succeeded' ? '#15803d' : st === 'rejected' ? '#b42318' : '#b45309';
                    const verifyBtns = canVerifyPay && st === 'pending_review'
                      ? ' <button type="button" class="btn btn-success btn-sm" data-verify-pay="' + Number(p.id) + '" style="padding:2px 7px;font-size:11px">Verify</button> <button type="button" class="btn btn-outline btn-sm" data-reject-pay="' + Number(p.id) + '" style="padding:2px 7px;font-size:11px;color:#b42318">Reject</button>'
                      : '';
                    return '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid #ece7df;font-size:12px">'
                      + '<div><strong>' + esc(String(p.payment_kind || 'payment').replace(/_/g, ' ')) + '</strong> (' + esc(String(p.method || 'gcash').toUpperCase()) + ')'
                      + (p.reference_no ? ' &middot; Ref: <code>' + esc(p.reference_no) + '</code>' : '')
                      + (p.notes ? '<br><small style="color:var(--text-muted)">' + esc(p.notes) + '</small>' : '')
                      + '</div>'
                      + '<div style="text-align:right;white-space:nowrap"><strong>' + esc(money(p.amount)) + '</strong> <span style="color:' + badgeColor + ';font-weight:600;text-transform:uppercase;font-size:11px">' + esc(st.replace(/_/g, ' ')) + '</span>' + verifyBtns + '</div>'
                      + '</div>';
                  }).join('')
                : '<div style="font-size:12px;color:var(--text-muted);padding:4px 0">No payment ledger entries recorded yet.</div>';
              ledgerDiv.innerHTML = '<label>Payment Ledger &amp; Balance</label>'
                + '<div style="background:#faf7f2;border:1px solid #e6dfd5;border-radius:8px;padding:10px 12px">'
                + '<div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:6px;padding-bottom:6px;border-bottom:1px solid #e6dfd5">'
                + '<span>Cash Collected: <strong style="color:#15803d">' + esc(money(collected)) + '</strong></span>'
                + '<span>Balance Due: <strong style="color:' + (balance > 0 ? '#b42318' : '#15803d') + '">' + esc(money(balance)) + '</strong></span>'
                + '</div>'
                + itemsHtml
                + '</div>';
              ledgerDiv.querySelectorAll('[data-verify-pay]').forEach(function (btn) {
                btn.addEventListener('click', function () {
                  window.reviewBookingPaymentEntry(booking.id, Number(btn.getAttribute('data-verify-pay')), 'verified');
                });
              });
              ledgerDiv.querySelectorAll('[data-reject-pay]').forEach(function (btn) {
                btn.addEventListener('click', function () {
                  window.reviewBookingPaymentEntry(booking.id, Number(btn.getAttribute('data-reject-pay')), 'rejected');
                });
              });
            };
            renderLedgerPanel(booking.payments || []);
            grid.appendChild(ledgerDiv);
            fetch(apiBase() + '/bookings/' + encodeURIComponent(dbId) + '/payments', { cache: 'no-store' })
              .then(function (r) { return r.ok ? r.json() : null; })
              .then(function (payload) {
                if (payload && Array.isArray(payload.payments)) {
                  booking.payments = payload.payments;
                  booking.totalPaid = payload.totalPaid;
                  booking.remainingBalance = payload.remainingBalance;
                  renderLedgerPanel(payload.payments);
                }
              }).catch(function () {});
          }
        }
        const actions = document.querySelector('#confirm-modal .modal-actions');
        if (actions && booking) {
          const oldSheet = actions.querySelector('[data-op="event-sheet"]');
          if (oldSheet) oldSheet.remove();
          const btnSheet = document.createElement('button');
          btnSheet.type = 'button';
          btnSheet.className = 'btn btn-outline';
          btnSheet.dataset.op = 'event-sheet';
          btnSheet.textContent = 'Print Event Sheet';
          btnSheet.addEventListener('click', function () { window.printBookingEventSheet(booking); });
          actions.appendChild(btnSheet);

          const oldContract = actions.querySelector('[data-op="contract-invoice"]');
          if (oldContract) oldContract.remove();
          if (String(booking.id || '').startsWith('DB-')) {
            const btnContract = document.createElement('button');
            btnContract.type = 'button';
            btnContract.className = 'btn btn-outline';
            btnContract.dataset.op = 'contract-invoice';
            btnContract.textContent = 'Contract / Invoice';
            btnContract.addEventListener('click', function () { window.printBookingContractInvoice(booking); });
            actions.appendChild(btnContract);

            const oldPull = actions.querySelector('[data-op="kitchen-pulllist"]');
            if (oldPull) oldPull.remove();
            const btnPull = document.createElement('button');
            btnPull.type = 'button';
            btnPull.className = 'btn btn-primary';
            btnPull.dataset.op = 'kitchen-pulllist';
            btnPull.textContent = 'Kitchen Pull-List';
            btnPull.addEventListener('click', function () { window.printKitchenPullList(booking); });
            actions.appendChild(btnPull);
          }

          const oldPay = actions.querySelector('[data-op="record-payment"]');
          if (oldPay) oldPay.remove();
          const u = currentUser();
          const canRecordPay = (u.role === 'admin' || u.role === 'manager')
            && String(booking.id || '').startsWith('DB-')
            && String(booking.status || '').toLowerCase() !== 'cancelled';
          if (canRecordPay) {
            const btnPay = document.createElement('button');
            btnPay.type = 'button';
            btnPay.className = 'btn btn-success';
            btnPay.dataset.op = 'record-payment';
            btnPay.textContent = '+ Record Payment';
            btnPay.addEventListener('click', function () { window.openRecordPaymentModal(booking.id); });
            actions.appendChild(btnPay);
          }

          const oldRef = actions.querySelector('[data-op="refund-receipt"]');
          if (oldRef) oldRef.remove();
          const canUploadRefund = (u.role === 'admin' || u.role === 'manager')
            && String(booking.id || '').startsWith('DB-')
            && String(booking.status || '').toLowerCase() === 'cancelled'
            && (booking.paid || booking.paymentProof || booking.paymentOption);
          if (canUploadRefund) {
            const btnRef = document.createElement('button');
            btnRef.type = 'button';
            btnRef.className = 'btn btn-primary';
            btnRef.dataset.op = 'refund-receipt';
            btnRef.textContent = booking.refundReceipt ? 'Update Refund Receipt' : 'Upload Refund Receipt';
            btnRef.addEventListener('click', function () { window.openRefundReceiptModal(booking.id); });
            actions.appendChild(btnRef);
          }
        }
        return res;
      };
      window.showConfirmation._wrappedOps = true;
    }
  }

  window.openRefundReceiptModal = async function (bookingId) {
    const bookings = window.data && Array.isArray(window.data.bookings) ? window.data.bookings : [];
    const booking = bookings.find(function (b) { return b.id === bookingId; });
    if (!booking || !String(booking.id).startsWith('DB-')) return;
    if (!window.Swal) {
      if (window.notify) window.notify('Upload dialog requires SweetAlert2.', '⚠️');
      return;
    }
    const dbId = String(booking.id).replace(/^DB-/, '');
    const res = await window.Swal.fire({
      title: 'Upload Cancellation Refund Receipt',
      html:
        '<div style="text-align:left">' +
          '<p style="font-size:13px;color:#555;margin:0 0 10px"><strong>' + esc(booking.client) + '</strong> &mdash; ' + esc(booking.event) + ' (' + esc(booking.package || '') + ')</p>' +
          '<p style="font-size:12px;color:#666;margin:0 0 10px">The uploaded refund receipt will appear directly on the customer\'s My Bookings dashboard so they can view it.</p>' +
          '<input id="swal-refund-file" type="file" accept="image/png,image/jpeg" style="width:100%;padding:8px;border:1px solid #d5cfc6;border-radius:8px;box-sizing:border-box">' +
        '</div>',
      showCancelButton: true,
      confirmButtonText: 'Upload & Share Receipt',
      confirmButtonColor: '#2d7a3a',
      preConfirm: function () {
        const fileEl = document.getElementById('swal-refund-file');
        const file = fileEl && fileEl.files && fileEl.files[0];
        if (!file) { window.Swal.showValidationMessage('Please choose a JPG or PNG refund receipt image.'); return false; }
        if (file.size > 5 * 1024 * 1024) { window.Swal.showValidationMessage('Image must be 5MB or smaller.'); return false; }
        return file;
      }
    });
    if (!res.isConfirmed || !res.value) return;
    const fd = new FormData();
    fd.append('refundReceipt', res.value);
    try {
      const r = await fetch(apiBase() + '/bookings/' + encodeURIComponent(dbId) + '/refund-receipt', {
        method: 'POST',
        body: fd
      });
      const out = await r.json().catch(function () { return {}; });
      if (!r.ok) {
        if (window.notify) window.notify(out.error || 'Could not upload refund receipt.', '❌');
        return;
      }
      booking.refundReceipt = out.refund_receipt || '';
      if (typeof window.saveData === 'function') window.saveData();
      if (typeof window.renderBookings === 'function') window.renderBookings();
      const modal = document.getElementById('confirm-modal');
      if (modal && modal.classList.contains('open') && typeof window.showConfirmation === 'function') {
        window.showConfirmation(booking);
      }
      if (window.notify) window.notify(out.message || 'Refund receipt uploaded!', '✅');
    } catch (e) {
      if (window.notify) window.notify('Could not reach the server.', '❌');
    }
  };

  window.openRecordPaymentModal = async function (bookingId) {
    const bookings = window.data && Array.isArray(window.data.bookings) ? window.data.bookings : [];
    const booking = bookings.find(function (b) { return b.id === bookingId; });
    if (!booking || !String(booking.id).startsWith('DB-') || !window.Swal) return;
    const dbId = String(booking.id).replace(/^DB-/, '');
    const rem = balanceAmount(booking);
    const defaultAmt = rem > 0 ? rem : (Number(booking.amountDue || booking.dp) || 0);
    const res = await window.Swal.fire({
      title: 'Record Booking Payment',
      html:
        '<div style="text-align:left;font-size:13px">' +
          '<p style="margin:0 0 10px;color:#555"><strong>' + esc(booking.client) + '</strong> &mdash; Balance Due: <strong>' + esc(money(rem)) + '</strong></p>' +
          '<label style="display:block;font-weight:600;margin-bottom:4px">Payment Kind</label>' +
          '<select id="swal-pay-kind" style="width:100%;padding:8px;border:1px solid #d5cfc6;border-radius:8px;margin-bottom:10px">' +
            '<option value="balance">Remaining Balance</option>' +
            '<option value="down_payment">Down Payment</option>' +
            '<option value="full">Full Payment</option>' +
            '<option value="damage_fee">Damage / Conflict Fee</option>' +
          '</select>' +
          '<label style="display:block;font-weight:600;margin-bottom:4px">Method</label>' +
          '<select id="swal-pay-method" style="width:100%;padding:8px;border:1px solid #d5cfc6;border-radius:8px;margin-bottom:10px">' +
            '<option value="cash">Cash</option>' +
            '<option value="gcash">GCash</option>' +
            '<option value="bank_transfer">Bank Transfer</option>' +
          '</select>' +
          '<label style="display:block;font-weight:600;margin-bottom:4px">Amount (&#8369;)</label>' +
          '<input id="swal-pay-amount" type="number" min="1" step="0.01" value="' + (defaultAmt > 0 ? defaultAmt : '') + '" style="width:100%;padding:8px;border:1px solid #d5cfc6;border-radius:8px;margin-bottom:10px;box-sizing:border-box">' +
          '<label style="display:block;font-weight:600;margin-bottom:4px">Reference No. (required for GCash)</label>' +
          '<input id="swal-pay-ref" type="text" maxlength="80" placeholder="Optional for Cash, e.g. 901234567890" style="width:100%;padding:8px;border:1px solid #d5cfc6;border-radius:8px;margin-bottom:10px;box-sizing:border-box">' +
          '<label style="display:block;font-weight:600;margin-bottom:4px">Notes</label>' +
          '<input id="swal-pay-notes" type="text" maxlength="250" placeholder="Optional remarks" style="width:100%;padding:8px;border:1px solid #d5cfc6;border-radius:8px;box-sizing:border-box">' +
        '</div>',
      showCancelButton: true,
      confirmButtonText: 'Save Payment',
      confirmButtonColor: '#2d7a3a',
      preConfirm: function () {
        const amt = Number(document.getElementById('swal-pay-amount').value);
        const method = document.getElementById('swal-pay-method').value;
        const ref = String(document.getElementById('swal-pay-ref').value || '').trim();
        if (!Number.isFinite(amt) || amt <= 0) {
          window.Swal.showValidationMessage('Enter a valid payment amount greater than 0.');
          return false;
        }
        if (method === 'gcash' && !/^[A-Za-z0-9]{8,20}$/.test(ref)) {
          window.Swal.showValidationMessage('Enter a valid 8-20 character GCash reference number.');
          return false;
        }
        return {
          paymentKind: document.getElementById('swal-pay-kind').value,
          method: method,
          amount: Math.round(amt * 100) / 100,
          referenceNo: ref,
          notes: String(document.getElementById('swal-pay-notes').value || '').trim()
        };
      }
    });
    if (!res.isConfirmed || !res.value) return;
    try {
      const r = await fetch(apiBase() + '/bookings/' + encodeURIComponent(dbId) + '/payments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(res.value)
      });
      const out = await r.json().catch(function () { return {}; });
      if (!r.ok) {
        if (window.notify) window.notify(out.error || 'Could not record payment.', '❌');
        return;
      }
      booking.payments = Array.isArray(out.payments) ? out.payments : (booking.payments || []);
      booking.totalPaid = out.totalPaid != null ? Number(out.totalPaid) : booking.totalPaid;
      booking.remainingBalance = out.remainingBalance != null ? Number(out.remainingBalance) : booking.remainingBalance;
      if (out.remainingBalance <= 0) booking.paid = true;
      if (res.value.paymentKind === 'damage_fee') booking.damageFeePaid = true;
      if (typeof window.saveData === 'function') window.saveData();
      if (typeof window.renderBookings === 'function') window.renderBookings();
      if (typeof window.renderSalesAnalytics === 'function') window.renderSalesAnalytics();
      if (typeof window.renderReports === 'function') window.renderReports();
      const modal = document.getElementById('confirm-modal');
      if (modal && modal.classList.contains('open') && typeof window.showConfirmation === 'function') {
        window.showConfirmation(booking);
      }
      if (window.notify) window.notify(out.message || 'Payment recorded!', '✅');
    } catch (e) {
      if (window.notify) window.notify('Could not reach the server.', '❌');
    }
  };

  window.reviewBookingPaymentEntry = async function (bookingId, paymentId, status) {
    const bookings = window.data && Array.isArray(window.data.bookings) ? window.data.bookings : [];
    const booking = bookings.find(function (b) { return b.id === bookingId; });
    if (!booking || !String(booking.id).startsWith('DB-')) return;
    const dbId = String(booking.id).replace(/^DB-/, '');
    try {
      const r = await fetch(apiBase() + '/bookings/' + encodeURIComponent(dbId) + '/payments/' + encodeURIComponent(paymentId), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: status })
      });
      const out = await r.json().catch(function () { return {}; });
      if (!r.ok) {
        if (window.notify) window.notify(out.error || 'Could not update payment status.', '❌');
        return;
      }
      if (Array.isArray(out.payments)) booking.payments = out.payments;
      if (out.totalPaid != null) booking.totalPaid = Number(out.totalPaid);
      if (out.remainingBalance != null) booking.remainingBalance = Number(out.remainingBalance);
      if (typeof window.saveData === 'function') window.saveData();
      if (typeof window.renderBookings === 'function') window.renderBookings();
      if (typeof window.renderSalesAnalytics === 'function') window.renderSalesAnalytics();
      const modal = document.getElementById('confirm-modal');
      if (modal && modal.classList.contains('open') && typeof window.showConfirmation === 'function') {
        window.showConfirmation(booking);
      }
      if (window.notify) window.notify(out.message || 'Payment updated.', '✅');
    } catch (e) {
      if (window.notify) window.notify('Could not reach the server.', '❌');
    }
  };

  window.openInventoryBatchesModal = async function (idx) {
    const inv = window.data && Array.isArray(window.data.inventory) ? window.data.inventory : [];
    const item = inv[idx];
    if (!item || !item.dbId || !window.Swal) return;
    try {
      const res = await fetch(apiBase() + '/inventory/' + encodeURIComponent(item.dbId) + '/batches', { cache: 'no-store' });
      const payload = await res.json().catch(function () { return {}; });
      if (!res.ok) throw new Error(payload.error || 'Could not load batch lots.');
      const batches = Array.isArray(payload.batches) ? payload.batches : [];
      const today = manilaTodayStr();
      const defaultCost = Math.max(0, Number(item.costPerUnit) || 0);
      let totalExpiredQty = 0;
      let totalExpiredLoss = 0;
      const rowsHtml = batches.length
        ? batches.map(function (b) {
            const rem = Number(b.qty_remaining) || 0;
            const ini = Number(b.qty_initial) || 0;
            const exp = b.expiry_date ? String(b.expiry_date).slice(0, 10) : '';
            const isExpired = rem > 0 && exp && exp <= today;
            const uCost = Number(b.unit_cost) > 0 ? Number(b.unit_cost) : defaultCost;
            const lotLoss = isExpired ? Math.round(rem * uCost * 100) / 100 : 0;
            if (isExpired) {
              totalExpiredQty += rem;
              totalExpiredLoss += lotLoss;
            }
            const status = rem <= 0 ? 'Depleted' : (isExpired ? 'Expired' : 'Active FEFO');
            const color = rem <= 0 ? '#6b7280' : (isExpired ? '#b42318' : '#15803d');
            return '<tr>'
              + '<td><code>' + esc(b.batch_code || ('LOT-' + b.id)) + '</code></td>'
              + '<td><strong>' + rem + '</strong> / ' + ini + ' ' + esc(item.unit || '') + '</td>'
              + '<td>' + esc(exp || 'No expiry') + '</td>'
              + '<td>' + (uCost > 0 ? esc(money(uCost)) : '&mdash;') + '</td>'
              + '<td>' + (isExpired ? '<strong style="color:#b42318">' + esc(money(lotLoss)) + '</strong>' : '<span style="color:#666">&mdash;</span>') + '</td>'
              + '<td style="color:' + color + ';font-weight:600">' + esc(status)
              + (isExpired ? '<br><button type="button" class="btn btn-warning btn-sm" style="margin-top:3px;padding:2px 6px;font-size:10px;background:#b45309;color:#fff;border:0;cursor:pointer" data-dispose-batch="' + Number(b.id) + '" data-dispose-qty="' + Math.trunc(rem) + '">Dispose</button>' : '')
              + '</td>'
              + '</tr>';
          }).join('')
        : '<tr><td colspan="6" style="text-align:center;color:#666">No batch lots recorded yet for this item.</td></tr>';
      const lossBanner = totalExpiredQty > 0
        ? '<div style="margin:0 0 10px;padding:8px 10px;border-radius:8px;background:#fef2f2;border:1px solid #fecaca;color:#9b1c1c;font-size:12.5px;text-align:left"><strong>Expired Stock Loss Computed:</strong> ' + totalExpiredQty + ' ' + esc(item.unit || 'units') + ' expired &mdash; <strong>Estimated Loss: ' + esc(money(Math.round(totalExpiredLoss * 100) / 100)) + '</strong></div>'
        : '';
      await window.Swal.fire({
        title: 'FEFO Batch Lots &mdash; ' + esc(item.name),
        width: 760,
        html: '<p style="font-size:12px;color:#555;margin:0 0 10px;text-align:left">Ordered by <strong>First-Expired, First-Out (FEFO)</strong>. Earliest expiring lots are consumed first on event confirmation and disposal.</p>'
          + lossBanner
          + '<div style="max-height:320px;overflow:auto"><table style="width:100%;border-collapse:collapse;font-size:12.5px;text-align:left">'
          + '<thead><tr style="background:#faf7f2"><th style="padding:6px;border:1px solid #ddd">Batch Code</th><th style="padding:6px;border:1px solid #ddd">Remaining</th><th style="padding:6px;border:1px solid #ddd">Expiry Date</th><th style="padding:6px;border:1px solid #ddd">Unit Cost</th><th style="padding:6px;border:1px solid #ddd">Expired Loss</th><th style="padding:6px;border:1px solid #ddd">Status / Action</th></tr></thead>'
          + '<tbody>' + rowsHtml + '</tbody></table></div>',
        didOpen: function (popup) {
          popup.querySelectorAll('[data-dispose-batch]').forEach(function (btn) {
            btn.addEventListener('click', async function () {
              const bid = Number(btn.getAttribute('data-dispose-batch'));
              const dq = Math.max(1, Number(btn.getAttribute('data-dispose-qty')) || 1);
              window.Swal.close();
              try {
                const dr = await fetch(apiBase() + '/inventory/' + encodeURIComponent(item.dbId) + '/dispose', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ quantity: dq, batchId: bid, reason: 'Expired FEFO lot disposed' })
                });
                const dout = await dr.json().catch(function () { return {}; });
                if (!dr.ok) {
                  if (window.notify) window.notify(dout.error || 'Could not dispose lot.', '❌');
                  return;
                }
                if (typeof window.syncInventoryFromAPI === 'function') await window.syncInventoryFromAPI();
                if (typeof window.renderInventory === 'function') window.renderInventory();
                if (window.notify) window.notify(dout.message || 'Expired lot disposed!', '✅');
              } catch (err) {
                if (window.notify) window.notify('Could not reach the server.', '❌');
              }
            });
          });
        },
        confirmButtonText: 'Close',
        confirmButtonColor: '#8d6a36'
      });
    } catch (e) {
      if (window.notify) window.notify(e.message || 'Could not load batch lots.', '❌');
    }
  };

  window.printBookingContractInvoice = async function (booking) {
    if (!booking || !String(booking.id || '').startsWith('DB-')) return;
    const dbId = String(booking.id).replace(/^DB-/, '');
    try {
      const r = await fetch(apiBase() + '/bookings/' + encodeURIComponent(dbId) + '/print-docs', { cache: 'no-store' });
      const doc = await r.json().catch(function () { return {}; });
      if (!r.ok) {
        if (window.notify) window.notify(doc.error || 'Could not load contract/invoice.', '❌');
        return;
      }
      const b = doc.booking || {};
      const p = doc.pricing || {};
      const payRows = Array.isArray(doc.payments) ? doc.payments : [];
      const win = window.open('', '_blank', 'width=880,height=780');
      if (!win) {
        if (window.notify) window.notify('Allow pop-ups to print Contract / Invoice.', '⚠️');
        return;
      }
      const payHtml = payRows.length
        ? payRows.map(function (it) {
            return '<tr><td>' + esc(String(it.paid_at || '').slice(0, 10) || '-') + '</td><td>' + esc(String(it.payment_kind || 'payment').replace(/_/g, ' ').toUpperCase()) + '</td><td>' + esc(String(it.method || 'gcash').toUpperCase()) + '</td><td>' + esc(it.reference_no || '-') + '</td><td>' + esc(String(it.status || '').toUpperCase()) + '</td><td style="text-align:right">' + esc(money(it.amount)) + '</td></tr>';
          }).join('')
        : '<tr><td colspan="6" style="text-align:center;color:#666">No recorded payments yet.</td></tr>';
      win.document.write(
        '<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Contract &amp; Invoice - ' + esc(doc.contractNumber) + '</title>' +
        '<style>body{font-family:Segoe UI,Arial,sans-serif;color:#222;margin:28px;line-height:1.45}.hdr{display:flex;justify-content:space-between;border-bottom:2px solid #8d6a36;padding-bottom:10px;margin-bottom:16px}.brand{font-size:22px;font-weight:700;color:#6c4f24}.box{border:1px solid #ddd;border-radius:8px;padding:12px;margin-bottom:14px}.box h3{margin:0 0 8px;font-size:13px;color:#6c4f24;text-transform:uppercase}table{width:100%;border-collapse:collapse;font-size:13px}td,th{border:1px solid #ddd;padding:6px 8px}th{background:#faf7f2;text-align:left}.tot{font-weight:700;font-size:14.5px}.sigs{display:grid;grid-template-columns:1fr 1fr;gap:36px;margin-top:26px}.sig{border-top:1px solid #444;padding-top:6px;font-size:12px;text-align:center}@media print{button{display:none!important}}</style></head><body>' +
        '<div class="hdr"><div><div class="brand">Nard\'s Catering &amp; Setup Services</div><div>Official Catering Service Contract &amp; Billing Invoice</div></div><div style="text-align:right;font-size:12px"><strong>' + esc(doc.contractNumber) + '</strong><br>Status: ' + esc(String(b.status || '').toUpperCase()) + '<br>Date: ' + esc(new Date().toLocaleDateString('en-PH')) + '</div></div>' +
        '<div class="box"><h3>Client &amp; Event Information</h3><p style="margin:0;font-size:13px"><strong>Client:</strong> ' + esc(b.clientName) + ' &middot; ' + esc(b.phone || '') + (b.email ? ' &middot; ' + esc(b.email) : '') + '<br><strong>Event:</strong> ' + esc(b.eventType) + ' &mdash; ' + esc(b.package) + ' (' + esc(b.guests || 0) + ' pax)<br><strong>Schedule:</strong> ' + esc(String(b.eventDate || '').slice(0, 10)) + ' ' + esc(String(b.eventTime || '').slice(0, 5)) + '<br><strong>Venue:</strong> ' + esc(b.address) + '</p></div>' +
        '<div class="box"><h3>Itemized Charges &amp; Balance Summary</h3><table><tbody>' +
          '<tr><td>Package Contract (' + esc(b.package) + ' &middot; ' + esc(b.guests || 0) + ' pax)</td><td style="text-align:right">' + esc(money(p.adjustedPkgPrice)) + '</td></tr>' +
          (Number(p.addGuestsCost) > 0 ? '<tr><td>Additional Guests (' + esc(p.addGuestsCount) + ' pax)</td><td style="text-align:right">' + esc(money(p.addGuestsCost)) + '</td></tr>' : '') +
          (Number(p.additionalCost) > 0 ? '<tr><td>Extra Menu Selections / Special Requests</td><td style="text-align:right">' + esc(money(p.additionalCost)) + '</td></tr>' : '') +
          '<tr><td>Delivery &amp; Transport Fee' + (Number(p.distanceKm) > 0 ? ' (' + esc(p.distanceKm) + ' km)' : '') + '</td><td style="text-align:right">' + esc(money(p.transportFee)) + '</td></tr>' +
          (Number(p.damageFeeAmount) > 0 ? '<tr><td>Damage / Conflict Fee</td><td style="text-align:right">' + esc(money(p.damageFeeAmount)) + '</td></tr>' : '') +
          '<tr class="tot"><td>Total Contract Value</td><td style="text-align:right">' + esc(money(p.contractTotal)) + '</td></tr>' +
          '<tr><td style="color:#15803d;font-weight:600">Less: Verified Cash Collected</td><td style="text-align:right;color:#15803d;font-weight:600">-' + esc(money(p.totalPaid)) + '</td></tr>' +
          '<tr class="tot"><td style="color:' + (Number(p.remainingBalance) > 0 ? '#b42318' : '#15803d') + '">Remaining Balance Due</td><td style="text-align:right;color:' + (Number(p.remainingBalance) > 0 ? '#b42318' : '#15803d') + '">' + esc(money(p.remainingBalance)) + '</td></tr>' +
        '</tbody></table></div>' +
        '<div class="box"><h3>Payment Ledger History</h3><table><thead><tr><th>Date</th><th>Kind</th><th>Method</th><th>Ref No.</th><th>Status</th><th style="text-align:right">Amount</th></tr></thead><tbody>' + payHtml + '</tbody></table></div>' +
        '<div class="box"><h3>Terms &amp; Acceptance Snapshot</h3><p style="margin:0;font-size:12px;color:#555">Terms Version: <strong>' + esc(b.termsVersion || 'Current') + '</strong>' + (b.termsAcceptedAt ? ' &middot; Accepted: ' + esc(String(b.termsAcceptedAt).slice(0, 16).replace('T', ' ')) : '') + '<br>' + esc(doc.termsText || '20% reservation down payment is non-refundable within 3 days of event date. Client agrees to settle remaining balance on or before event completion and assumes responsibility for damaged/lost catering equipment.') + '</p></div>' +
        '<div class="sigs"><div class="sig">' + esc(b.clientName) + '<br>Client Signature / Date</div><div class="sig">Nard\'s Catering &amp; Setup<br>Authorized Representative</div></div>' +
        '<div style="text-align:right;margin-top:16px"><button onclick="window.print()" style="padding:8px 16px;background:#8d6a36;color:#fff;border:0;border-radius:6px;cursor:pointer">Print / Save as PDF</button></div>' +
        '</body></html>'
      );
      win.document.close();
    } catch (e) {
      if (window.notify) window.notify('Could not generate Contract / Invoice.', '❌');
    }
  };

  window.printKitchenPullList = async function (booking) {
    if (!booking || !String(booking.id || '').startsWith('DB-')) return;
    const dbId = String(booking.id).replace(/^DB-/, '');
    try {
      const r = await fetch(apiBase() + '/bookings/' + encodeURIComponent(dbId) + '/print-docs', { cache: 'no-store' });
      const doc = await r.json().catch(function () { return {}; });
      if (!r.ok || !doc.pullList) {
        if (window.notify) window.notify(doc.error || 'Could not load Kitchen Pull-List.', '❌');
        return;
      }
      const b = doc.booking || {};
      const pl = doc.pullList;
      const win = window.open('', '_blank', 'width=900,height=800');
      if (!win) {
        if (window.notify) window.notify('Allow pop-ups to print Kitchen Pull-List.', '⚠️');
        return;
      }
      const ingHtml = (pl.aggregatedIngredients || []).length
        ? pl.aggregatedIngredients.map(function (it) {
            const lotsText = Array.isArray(it.fefoLots) && it.fefoLots.length
              ? it.fefoLots.map(function (l) { return esc(l.batchCode || 'Lot') + (l.expiryDate ? ' (exp ' + esc(l.expiryDate) + ')' : '') + ': ' + l.qtyFromBatch; }).join('<br>')
              : '<span style="color:#666">Standard stock</span>';
            return '<tr>'
              + '<td>&#9744; <strong>' + esc(it.name) + '</strong><br><small style="color:#666">Used in: ' + esc((it.dishes || []).join(', ')) + '</small></td>'
              + '<td>' + it.baseQty + ' ' + esc(it.unit) + '</td>'
              + '<td><strong>' + it.scaledQty + ' ' + esc(it.unit) + '</strong> (Pull ' + it.pullQty + ')</td>'
              + '<td>' + it.currentStock + ' ' + esc(it.unit) + (it.shortfall > 0 ? '<br><strong style="color:#b42318">Short ' + it.shortfall + '</strong>' : '') + '</td>'
              + '<td style="font-size:12px">' + lotsText + '</td>'
              + '</tr>';
          }).join('')
        : '<tr><td colspan="5" style="text-align:center;color:#666">No dish ingredients configured for selected dishes.</td></tr>';
      const assetHtml = (pl.assets || []).length
        ? pl.assets.map(function (a) { return '<li>&#9744; ' + esc(a.name) + ' &times; ' + esc(a.qty_required || 0) + ' ' + esc(a.unit || 'pcs') + '</li>'; }).join('')
        : '<li>None listed</li>';
      const crewHtml = (pl.crew || []).length
        ? pl.crew.map(function (c) { return '<li>' + esc(c.name) + ' &mdash; ' + esc(c.job_role || 'Crew') + ' (' + esc(String(c.attendance_status || 'assigned').toUpperCase()) + ')</li>'; }).join('')
        : '<li>No crew assigned yet</li>';
      win.document.write(
        '<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Kitchen Pull-List - ' + esc(doc.contractNumber) + '</title>' +
        '<style>body{font-family:Segoe UI,Arial,sans-serif;color:#222;margin:28px;line-height:1.45}.hdr{display:flex;justify-content:space-between;border-bottom:2px solid #8d6a36;padding-bottom:10px;margin-bottom:16px}.brand{font-size:21px;font-weight:700;color:#6c4f24}.box{border:1px solid #ddd;border-radius:8px;padding:12px;margin-bottom:14px}.box h3{margin:0 0 8px;font-size:13px;color:#6c4f24;text-transform:uppercase}.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}table{width:100%;border-collapse:collapse;font-size:12.5px}td,th{border:1px solid #ddd;padding:6px 8px;text-align:left}th{background:#faf7f2}ul{margin:0;padding-left:18px;font-size:13px}@media print{button{display:none!important}}</style></head><body>' +
        '<div class="hdr"><div><div class="brand">Nard\'s Catering &mdash; Kitchen &amp; Logistics Pull-List</div><div>Booking #' + esc(b.id) + ' &middot; ' + esc(b.clientName) + ' (' + esc(b.eventType) + ')</div></div><div style="text-align:right;font-size:12px"><strong>Scale: ' + esc(pl.paxScale) + '&times;</strong> (' + esc(pl.guests || 0) + ' guests' + (pl.basePax ? ' / ' + esc(pl.basePax) + ' base' : '') + ')<br>Date: ' + esc(String(b.eventDate || '').slice(0, 10)) + ' ' + esc(String(b.eventTime || '').slice(0, 5)) + '</div></div>' +
        '<div class="box"><h3>Scaled Ingredient Pull-List (FEFO Order)</h3><table><thead><tr><th>Ingredient &amp; Dishes</th><th>Base Recipe</th><th>Scaled Qty Needed</th><th>On Hand</th><th>FEFO Batch Pull Order</th></tr></thead><tbody>' + ingHtml + '</tbody></table></div>' +
        '<div class="grid"><div class="box"><h3>Equipment &amp; Assets Pull-List</h3><ul>' + assetHtml + '</ul></div><div class="box"><h3>Dispatched Crew Roster</h3><ul>' + crewHtml + '</ul></div></div>' +
        '<div style="text-align:right;margin-top:12px"><button onclick="window.print()" style="padding:8px 16px;background:#8d6a36;color:#fff;border:0;border-radius:6px;cursor:pointer">Print Kitchen Pull-List</button></div>' +
        '</body></html>'
      );
      win.document.close();
    } catch (e) {
      if (window.notify) window.notify('Could not generate Kitchen Pull-List.', '❌');
    }
  };

  window.loadApprovalsList = loadApprovalsList;
  window.openPendingApprovals = function () {
    if (typeof window.navigate === 'function') window.navigate('inventory');
    setInvMode('approvals');
  };

  installHooks();
  if (currentUser().role === 'admin') {
    loadApprovalsList('pending');
    setInterval(function () {
      if (!document.hidden) loadApprovalsList('pending');
    }, 15000);
  }
})();

