(function () {
  let employees = [];
  let editingId = null;
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  window.loadEmployees = async function () {
    try {
      const [res, payRes] = await Promise.all([
        fetch('/employees'),
        fetch('/employees/payroll', { cache: 'no-store' }).catch(() => null)
      ]);
      employees = await res.json();
      if (!res.ok) throw new Error(employees.error || 'Could not load employees.');
      render();
      if (payRes && payRes.ok) {
        const payData = await payRes.json().catch(() => null);
        renderPayrollSection(payData);
      }
    } catch (error) {
      if ($('employees-tbody')) $('employees-tbody').innerHTML = `<tr><td colspan="7">${esc(error.message)}</td></tr>`;
    }
  };

  function renderPayrollSection(payData) {
    const view = $('view-employees');
    if (!view || !payData || !Array.isArray(payData.entries)) return;
    let card = $('employees-payroll-card');
    if (!card) {
      card = document.createElement('div');
      card.className = 'card';
      card.id = 'employees-payroll-card';
      card.style.marginTop = '16px';
      view.appendChild(card);
    }
    let role = '';
    try { role = String((JSON.parse(sessionStorage.getItem('nards_internal_user') || 'null') || {}).role || '').toLowerCase(); } catch (e) {}
    const canManagePay = role === 'admin' || role === 'manager';
    const sum = payData.summary || { totalAccrued: 0, totalPaid: 0, totalUnpaid: 0 };
    const entries = payData.entries;
    card.innerHTML = `<div class="card-title" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
        <span>Crew Attendance &amp; Event Payroll</span>
        <span style="font-size:12px;font-weight:600;color:var(--text-muted)">Accrued: <strong>₱${Number(sum.totalAccrued || 0).toLocaleString('en-PH')}</strong> &middot; Paid: <strong style="color:#15803d">₱${Number(sum.totalPaid || 0).toLocaleString('en-PH')}</strong> &middot; Unpaid: <strong style="color:#b42318">₱${Number(sum.totalUnpaid || 0).toLocaleString('en-PH')}</strong></span>
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>Event Date</th><th>Booking</th><th>Employee</th><th>Role</th><th>Attendance</th><th>Payout</th><th>Actions</th></tr></thead>
        <tbody>${entries.length ? entries.map((r) => `<tr>
          <td>${esc(r.eventDate || '')}${r.eventTime ? ' <small>' + esc(String(r.eventTime).slice(0, 5)) + '</small>' : ''}</td>
          <td>#${Number(r.booking_id)} &middot; ${esc(r.clientName || r.eventType || '')}</td>
          <td><strong>${esc(r.employee_name)}</strong></td>
          <td>${esc(r.job_role || 'Crew')}</td>
          <td><span class="status-pill ${r.attendance_status === 'present' ? 'active' : r.attendance_status === 'absent' ? 'inactive' : ''}">${esc(String(r.attendance_status || 'assigned').toUpperCase())}</span></td>
          <td><strong>₱${Number(r.payout_amount || 0).toLocaleString('en-PH')}</strong> <small style="color:${r.payout_status === 'paid' ? '#15803d' : '#b45309'}">${esc(String(r.payout_status || 'unpaid').toUpperCase())}</small></td>
          <td>${canManagePay ? `<div class="role-actions">
            <button class="icon-action success" onclick="updateCrewPayroll(${Number(r.booking_id)},${Number(r.employee_id)},{attendanceStatus:'present'})">Present</button>
            <button class="icon-action danger" onclick="updateCrewPayroll(${Number(r.booking_id)},${Number(r.employee_id)},{attendanceStatus:'absent'})">Absent</button>
            ${r.payout_status === 'paid'
              ? `<button class="icon-action" onclick="updateCrewPayroll(${Number(r.booking_id)},${Number(r.employee_id)},{payoutStatus:'unpaid'})">Unmark Paid</button>`
              : (r.attendance_status !== 'absent' && Number(r.payout_amount || 0) > 0
                  ? `<button class="icon-action" onclick="updateCrewPayroll(${Number(r.booking_id)},${Number(r.employee_id)},{payoutStatus:'paid'})">Mark Paid</button>`
                  : '')}
          </div>` : '<small style="color:var(--text-muted)">View only</small>'}</td>
        </tr>`).join('') : '<tr><td colspan="7">No crew event assignments recorded yet.</td></tr>'}</tbody>
      </table></div>`;
  }

  window.updateCrewPayroll = async function (bookingId, employeeId, patch) {
    try {
      const res = await fetch(`/employees/booking/${encodeURIComponent(bookingId)}/team/${encodeURIComponent(employeeId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch || {})
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) return notify(out.error || 'Could not update crew payroll.', '❌');
      if (window.notify) notify(out.message || 'Crew attendance & payroll updated.', '✅');
      if (typeof window.refreshSalesFinancialData === 'function') window.refreshSalesFinancialData(false);
      loadEmployees();
      return out;
    } catch (e) {
      if (window.notify) notify('Could not reach server.', '❌');
    }
  };

  function render() {
    const query = ($('employee-search')?.value || '').trim().toLowerCase();
    const rows = employees.filter((e) => !query || `${e.name} ${e.address}`.toLowerCase().includes(query));
    $('employees-tbody').innerHTML = rows.length ? rows.map((e) => `<tr>
      <td><strong>${esc(e.name)}</strong></td><td>${e.age}</td><td>${esc(e.address)}</td><td>${esc(e.job_role)}</td><td>₱${Number(e.daily_rate || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
      <td><span class="status-pill ${Number(e.is_active) ? 'active' : 'inactive'}">${Number(e.is_active) ? 'Active' : 'Inactive'}</span></td>
      <td><div class="role-actions"><button class="icon-action" onclick="openEmployeeModal(${e.id})">Edit</button><button class="icon-action ${Number(e.is_active) ? 'danger' : 'success'}" onclick="toggleEmployee(${e.id},${Number(e.is_active) ? 0 : 1})">${Number(e.is_active) ? 'Deactivate' : 'Activate'}</button></div></td>
    </tr>`).join('') : '<tr><td colspan="7">No employees found.</td></tr>';
  }

  window.openEmployeeModal = function (id) {
    editingId = id || null;
    const e = employees.find((x) => x.id === id);
    $('employee-modal-title').textContent = e ? 'Edit Staff Member' : 'Add Staff Member';
    $('employee-name').value = e?.name || ''; $('employee-age').value = e?.age || '';
    $('employee-address').value = e?.address || ''; $('employee-job-role').value = e?.job_role || '';
    if ($('employee-daily-rate')) $('employee-daily-rate').value = e?.daily_rate != null ? Number(e.daily_rate) : '';
    openModal('employee-modal');
  };
  window.saveEmployee = async function () {
    const name = ($('employee-name').value || '').trim();
    const age = Number($('employee-age').value);
    const address = ($('employee-address').value || '').trim();
    const jobRole = ($('employee-job-role').value || '').trim();
    const dailyRateRaw = $('employee-daily-rate') ? $('employee-daily-rate').value : 0;
    const dailyRate = Math.max(0, Math.round((Number(dailyRateRaw) || 0) * 100) / 100);
    if (typeof window.isRealName === 'function' && !window.isRealName(name)) {
      return notify('Enter a real full name (first and last name). Random text is not allowed.', '⚠️');
    }
    if (!Number.isInteger(age) || age < 15 || age > 100) {
      return notify('Age must be a whole number between 15 and 100.', '⚠️');
    }
    if (address.length < 5 || !/[A-Za-z]/.test(address) || /(.)\1{4,}/.test(address)) {
      return notify('Enter a valid complete address.', '⚠️');
    }
    if (jobRole.length < 2 || /\d/.test(jobRole) || /(.)\1{3,}/.test(jobRole)) {
      return notify('Enter a valid job role (letters only, e.g. Cook, Server, Driver).', '⚠️');
    }
    const body = { name, age, address, jobRole, dailyRate };
    const res = await fetch(editingId ? `/employees/${editingId}` : '/employees', { method: editingId ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) return notify(out.error || 'Could not save employee.', '❌');
    closeModal('employee-modal'); notify(editingId ? 'Employee updated.' : 'Employee added.', '✅'); loadEmployees();
  };
  window.toggleEmployee = async function (id, active) {
    const res = await fetch(`/employees/${id}/status`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ is_active: Boolean(active) }) });
    const out = await res.json().catch(() => ({})); notify(res.ok ? out.message : (out.error || 'Could not update employee.'), res.ok ? '✅' : '❌'); if (res.ok) loadEmployees();
  };
  window.filterEmployees = render;

  window.bookingAssignedBadgeHtml = function (booking) {
    const team = Array.isArray(booking?.assignedEmployees) ? booking.assignedEmployees : [];
    if (!team.length) return '';
    const preview = team.slice(0, 2).map((m) => esc(m.name)).join(', ') + (team.length > 2 ? ` +${team.length - 2}` : '');
    return `<div class="booking-team-chip" title="${esc(team.map((m) => `${m.name} (${m.job_role || 'Crew'})`).join(', '))}">&#128101; ${preview}</div>`;
  };

  function ensureTeamModal() {
    if ($('booking-team-modal')) return;
    const div = document.createElement('div');
    div.className = 'modal-overlay';
    div.id = 'booking-team-modal';
    div.innerHTML = `<div class="modal role-modal-card">
      <div class="modal-title"><span id="bt-modal-title">Assigned Employees</span><button class="modal-close" onclick="closeModal('booking-team-modal')">&#10005;</button></div>
      <p id="bt-modal-sub" class="role-modal-help"></p>
      <div id="bt-view-section"></div>
      <div id="bt-edit-section" style="display:none">
        <div class="form-group" style="margin-bottom:8px"><input id="bt-search" type="text" placeholder="Search employee name or role..."></div>
        <div class="booking-team-list" id="bt-checklist"></div>
      </div>
      <div class="modal-actions" id="bt-modal-actions"></div>
    </div>`;
    div.addEventListener('click', (e) => { if (e.target === div) closeModal('booking-team-modal'); });
    document.body.appendChild(div);
  }

  window.openBookingTeamModal = async function (booking, options = {}) {
    if (!booking) return;
    ensureTeamModal();
    let userRole = '';
    try { userRole = String((JSON.parse(sessionStorage.getItem('nards_internal_user') || 'null') || {}).role || '').toLowerCase(); } catch (e) {}
    const isStaffViewer = userRole === 'staff';
    const mode = !isStaffViewer && options.mode === 'confirm' ? 'confirm' : 'view';
    const canEdit = !isStaffViewer && Boolean(options.canEdit);
    const dbId = String(booking.id || '').replace(/^DB-/, '');
    const titleEl = $('bt-modal-title');
    const subEl = $('bt-modal-sub');
    const viewSec = $('bt-view-section');
    const editSec = $('bt-edit-section');
    const checklistEl = $('bt-checklist');
    const searchEl = $('bt-search');
    const actionsEl = $('bt-modal-actions');

    titleEl.textContent = mode === 'confirm' ? 'Confirm Booking & Assign Staff' : 'Assigned Staff Crew';
    subEl.textContent = `${booking.client || ''} — ${booking.event || 'Event'}${booking.date ? ' on ' + booking.date : ''}`;
    viewSec.innerHTML = '<p style="color:var(--text-muted);font-size:13px">Loading assigned employees...</p>';
    editSec.style.display = 'none';
    actionsEl.replaceChildren();
    openModal('booking-team-modal');

    let activeEmployees = [];
    let busyEmployees = {};
    let assigned = Array.isArray(booking.assignedEmployees) ? booking.assignedEmployees.slice() : [];
    try {
      const [teamRes, empRes, conflictRes] = await Promise.all([
        dbId ? fetch(`/employees/booking/${dbId}/team`, { cache: 'no-store' }) : Promise.resolve(null),
        (mode === 'confirm' || canEdit) ? fetch('/employees', { cache: 'no-store' }) : Promise.resolve(null),
        (dbId && (mode === 'confirm' || canEdit)) ? fetch(`/employees/booking/${dbId}/conflicts`, { cache: 'no-store' }) : Promise.resolve(null)
      ]);
      if (teamRes && teamRes.ok) assigned = await teamRes.json();
      if (empRes && empRes.ok) {
        const all = await empRes.json();
        activeEmployees = Array.isArray(all) ? all.filter((e) => Number(e.is_active)) : [];
      }
      if (conflictRes && conflictRes.ok) {
        const conflictData = await conflictRes.json().catch(() => ({}));
        if (conflictData && conflictData.busyEmployees) busyEmployees = conflictData.busyEmployees;
      }
    } catch (e) {}

    const selected = new Set(assigned.map((m) => Number(m.id)));

    function renderChecklist() {
      const q = (searchEl.value || '').trim().toLowerCase();
      const filtered = activeEmployees.filter((e) => !q || `${e.name} ${e.job_role}`.toLowerCase().includes(q));
      checklistEl.innerHTML = filtered.length
        ? filtered.map((e) => {
            const conflicts = busyEmployees[e.id] || [];
            const isBusy = conflicts.length > 0 && !selected.has(Number(e.id));
            const conflictNote = conflicts.length
              ? ` · Conflict: Booking #${conflicts[0].conflictingBookingId}${conflicts[0].eventTime ? ' @ ' + conflicts[0].eventTime : ''}`
              : '';
            return `<div class="booking-team-item" style="${isBusy ? 'opacity:0.75;background:#fef2f2' : ''}">
              <label><input type="checkbox" value="${e.id}" ${selected.has(Number(e.id)) ? 'checked' : ''} ${isBusy ? 'disabled' : ''}><span>${esc(e.name)}${conflictNote ? `<br><small style="color:#b42318">${esc(conflictNote.replace(/^ · /, ''))}</small>` : ''}</span></label>
              <small>${esc(e.job_role || 'Crew')}</small>
            </div>`;
          }).join('')
        : '<div style="padding:14px;text-align:center;color:var(--text-muted);font-size:13px">No active employees found. Add crew in the Employees tab.</div>';
      checklistEl.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        cb.addEventListener('change', () => {
          const id = Number(cb.value);
          if (cb.checked) selected.add(id); else selected.delete(id);
        });
      });
    }

    function renderViewList() {
      viewSec.innerHTML = assigned.length
        ? `<div class="booking-team-list">${assigned.map((m) => `<div class="booking-team-item" style="cursor:default">
            <strong style="color:var(--dark);font-size:14px">${esc(m.name)}</strong>
            <span class="badge badge-gold">${esc(m.job_role || 'Crew')}</span>
          </div>`).join('')}</div>`
        : '<div style="padding:16px;text-align:center;color:var(--text-muted);font-size:13px;border:1px dashed var(--border);border-radius:10px">No employees assigned to this booking yet.</div>';
    }

    function addBtn(label, cls, fn) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = cls;
      b.textContent = label;
      b.addEventListener('click', () => fn(b));
      actionsEl.appendChild(b);
    }

    searchEl.value = '';
    searchEl.oninput = renderChecklist;

    if (mode === 'confirm') {
      viewSec.style.display = 'none';
      editSec.style.display = 'block';
      renderChecklist();
      addBtn('Cancel', 'btn btn-outline', () => closeModal('booking-team-modal'));
      addBtn('Confirm Booking & Assign', 'btn btn-success', async (btn) => {
        btn.disabled = true;
        btn.textContent = 'Confirming...';
        try {
          const ids = [...selected];
          const ok = options.onConfirm ? await options.onConfirm(ids) : true;
          if (ok) closeModal('booking-team-modal');
        } finally {
          btn.disabled = false;
          btn.textContent = 'Confirm Booking & Assign';
        }
      });
    } else {
      let editingTeam = false;
      function showReadMode() {
        editingTeam = false;
        viewSec.style.display = 'block';
        editSec.style.display = 'none';
        renderViewList();
        actionsEl.replaceChildren();
        addBtn('Close', 'btn btn-outline', () => closeModal('booking-team-modal'));
        if (canEdit && activeEmployees.length) {
          addBtn(assigned.length ? 'Edit Employees' : '+ Assign Employees', 'btn btn-primary', showEditMode);
        }
      }
      function showEditMode() {
        editingTeam = true;
        viewSec.style.display = 'none';
        editSec.style.display = 'block';
        renderChecklist();
        actionsEl.replaceChildren();
        addBtn('Back', 'btn btn-outline', showReadMode);
        addBtn('Save Employees', 'btn btn-success', async (btn) => {
          btn.disabled = true;
          btn.textContent = 'Saving...';
          try {
            const ids = [...selected];
            const res = await fetch(`/employees/booking/${dbId}/team`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ employeeIds: ids })
            });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(out.error || 'Could not save assigned employees.');
            assigned = activeEmployees.filter((e) => selected.has(Number(e.id))).map((e) => ({ id: e.id, name: e.name, job_role: e.job_role }));
            booking.assignedEmployees = assigned;
            if (options.onSaved) await options.onSaved(assigned);
            if (window.notify) window.notify('Assigned employees updated.', '✅');
            showReadMode();
          } catch (err) {
            if (window.notify) window.notify(err.message, '❌');
          } finally {
            btn.disabled = false;
            btn.textContent = 'Save Employees';
          }
        });
      }
      showReadMode();
    }
  };
})();
