let currentStaff = null;
let selectedDate = todayIST();
let allTodayAppointments = [];
let cachedHistoryRows = [];
let currentView = "dashboard";

let clinicSettings = {
  clinic_name: "X Clinic",
  phy_avg_mins: 10,
  neuro_avg_mins: 15,
  phy_wa_template:
    "*{clinic_name}*\nHello {patient_name} ({patient_code})\nDepartment: {department}\nToken: #{token}\nTrack live: {track_link}",
  neuro_wa_template:
    "*{clinic_name}*\nHello {patient_name} ({patient_code})\nDepartment: {department}\nToken: #{token}\nTrack live: {track_link}"
};

const VIEW_TITLES = {
  dashboard: "Dashboard",
  register: "Register Patient",
  search: "Search & Book",
  physician: "Physician Queue",
  neurologist: "Neurologist Queue",
  appointments: "Today's Appointments",
  history: "Record History",
  settings: "Settings"
};

(async function init() {
  currentStaff = await requireRole("receptionist");
  if (!currentStaff) return;

  document.getElementById("staffLabel").textContent =
    `${currentStaff.full_name} (${currentStaff.staff_id})`;
  document.getElementById("todayLabel").textContent = todayIST();
  document.getElementById("logoutBtn").addEventListener("click", signOut);

  // Sidebar navigation & mobile menu
  document.querySelectorAll(".nav-item[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      switchView(btn.dataset.view);
      document.getElementById("sidebar")?.classList.remove("open");
    });
  });

  document.getElementById("menuToggle")?.addEventListener("click", () => {
    document.getElementById("sidebar")?.classList.toggle("open");
  });

  document.getElementById("backBtn")?.addEventListener("click", () => {
    switchView("dashboard");
  });

  // Keyboard shortcut: "/" jumps to Search & Book
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) {
      e.preventDefault();
      switchView("search");
      document.getElementById("searchInput")?.focus();
    }
  });

  // Date & department filters
  const dateInput = document.getElementById("apptDateFilter");
  if (dateInput) {
    dateInput.value = selectedDate;
    dateInput.addEventListener("change", () => {
      selectedDate = dateInput.value || todayIST();
      loadAppointments();
    });
  }

  document.getElementById("apptDeptFilter")?.addEventListener("change", renderAppointmentsTable);
  document.getElementById("dashDeptFilter")?.addEventListener("change", renderDashboardAppointments);

  // Register form defaults
  const regDate = document.getElementById("regApptDate");
  if (regDate) regDate.value = todayIST();
  document.getElementById("patientForm")?.addEventListener("submit", registerPatient);

  // Search form
  document.getElementById("searchBtn")?.addEventListener("click", searchPatients);
  document.getElementById("searchInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") searchPatients();
  });

  // History filters & export
  ["historySearch", "historyDate", "historyDept"].forEach((id) => {
    const el = document.getElementById(id);
    el?.addEventListener("input", renderHistoryList);
    el?.addEventListener("change", renderHistoryList);
  });
  document.getElementById("exportHistoryCsvBtn")?.addEventListener("click", exportHistoryCsv);

  // Settings & password forms
  document.getElementById("settingsForm")?.addEventListener("submit", saveSettings);
  document.getElementById("passwordForm")?.addEventListener("submit", handlePasswordChange);

  await loadSettings();
  await Promise.all([loadDoctors(), loadQueues(), loadAppointments(), loadHistory()]);
  subscribeRealtime();
})();

function switchView(view) {
  if (!VIEW_TITLES[view]) view = "dashboard";
  currentView = view;

  document.querySelectorAll(".view").forEach((s) => s.classList.add("hidden"));
  document.getElementById(`view-${view}`)?.classList.remove("hidden");

  document.querySelectorAll(".nav-item[data-view]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === view);
  });

  const titleEl = document.getElementById("pageTitle");
  if (titleEl) titleEl.textContent = VIEW_TITLES[view];

  const backBtn = document.getElementById("backBtn");
  if (backBtn) backBtn.classList.toggle("hidden", view === "dashboard");

  if (view === "history") loadHistory();
  if (view === "appointments") loadAppointments();
  if (view === "dashboard" || view === "physician" || view === "neurologist") loadQueues();
}

function subscribeRealtime() {
  sb.channel("reception-live")
    .on("postgres_changes", { event: "*", schema: "public", table: "appointments" }, () => {
      loadQueues();
      loadAppointments();
    })
    .subscribe();
}

async function loadDoctors() {
  const select = document.getElementById("regDoctor");
  if (!select) return;

  const { data, error } = await sb
    .from("staff_profiles")
    .select("id, full_name, staff_id")
    .eq("role", "doctor")
    .order("full_name", { ascending: true });

  if (error) {
    console.warn("Could not load doctors:", error.message);
    return;
  }

  select.innerHTML =
    `<option value="">Select Doctor (Required)</option>` +
    (data || [])
      .map((d) => `<option value="${d.id}">${escapeHtml(d.full_name || d.staff_id)}</option>`)
      .join("");
}

async function registerPatient(e) {
  e.preventDefault();

  const doctorId = document.getElementById("regDoctor")?.value || "";
  if (!doctorId) {
    showAlert("globalAlert", "Please select a doctor before saving.", "error");
    return;
  }

  const apptDate = document.getElementById("regApptDate")?.value || todayIST();
  const department = document.getElementById("regDepartment")?.value || "Physician";
  const allotNow = Boolean(document.getElementById("allotTokenNow")?.checked);

  const payload = {
    full_name: document.getElementById("pName").value.trim(),
    mobile: document.getElementById("pMobile").value.trim(),
    age: document.getElementById("pAge").value ? Number(document.getElementById("pAge").value) : null,
    dob: document.getElementById("pDob").value || null,
    gender: document.getElementById("pGender").value,
    emergency_contact: document.getElementById("pEmergency").value.trim() || null,
    address: document.getElementById("pAddress").value.trim() || null,
    created_by: currentStaff.id
  };

  const { data: patient, error: pErr } = await sb.from("patients").insert(payload).select().single();
  if (pErr) {
    showAlert("globalAlert", pErr.message, "error");
    return;
  }

  const { data: appt, error: aErr } = await sb
    .from("appointments")
    .insert({
      patient_id: patient.id,
      department,
      appointment_date: apptDate,
      is_walk_in: allotNow && apptDate === todayIST(),
      status: allotNow && apptDate === todayIST() ? "Checked In" : "Booked",
      created_by: currentStaff.id
    })
    .select()
    .single();

  if (aErr) {
    showAlert("globalAlert", `Patient saved (${patient.patient_code}), but booking failed: ${aErr.message}`, "error");
    return;
  }

  e.target.reset();
  document.getElementById("regApptDate").value = todayIST();

  if (allotNow && apptDate === todayIST()) {
    await issueToken(appt.id);
  } else {
    showAlert("globalAlert", `Registered ${patient.full_name} (${patient.patient_code}) for ${department} on ${apptDate}.`);
    await Promise.all([loadQueues(), loadAppointments(), loadHistory()]);
  }
}

async function searchPatients() {
  const q = document.getElementById("searchInput").value.trim();
  const tbody = document.getElementById("searchResults");
  if (!q) {
    tbody.innerHTML = "";
    return;
  }

  const safe = q.replace(/,/g, "");
  const { data, error } = await sb
    .from("patients")
    .select("id, patient_code, full_name, mobile")
    .or(`full_name.ilike.%${safe}%,patient_code.ilike.%${safe}%,mobile.ilike.%${safe}%`)
    .order("created_at", { ascending: false })
    .limit(20);

  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }

  if (!data.length) {
    tbody.innerHTML = `<tr><td colspan="4" class="muted">No matching patients.</td></tr>`;
    return;
  }

  tbody.innerHTML = data.map((p) => `
    <tr>
      <td data-label="ID"><strong>${escapeHtml(p.patient_code)}</strong></td>
      <td data-label="Name">${escapeHtml(p.full_name)}</td>
      <td data-label="Mobile">${escapeHtml(p.mobile)}</td>
      <td data-label="Book">
        <div class="btn-row" style="margin:0;">
          <button class="btn-sm" onclick="bookAppointment('${p.id}', 'Physician', true)">+ Phy Walk-in</button>
          <button class="btn-sm btn-neutral" onclick="bookAppointment('${p.id}', 'Neurologist', true)">+ Neuro Walk-in</button>
          <button class="btn-sm btn-outline" onclick="bookFuturePrompt('${p.id}')">Future</button>
        </div>
      </td>
    </tr>
  `).join("");
}

async function bookFuturePrompt(patientId) {
  const dept = prompt("Department (Physician or Neurologist):", "Physician");
  if (!dept || !["Physician", "Neurologist"].includes(dept.trim())) return;
  const date = prompt("Appointment date (YYYY-MM-DD):", todayIST());
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date.trim())) return;
  await bookAppointment(patientId, dept.trim(), false, date.trim());
}

async function bookAppointment(patientId, department, isWalkIn, dateOverride) {
  const apptDate = dateOverride || todayIST();
  const { data, error } = await sb
    .from("appointments")
    .insert({
      patient_id: patientId,
      department,
      appointment_date: apptDate,
      is_walk_in: isWalkIn,
      status: isWalkIn ? "Checked In" : "Booked",
      created_by: currentStaff.id
    })
    .select()
    .single();

  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }

  if (isWalkIn && apptDate === todayIST()) {
    await issueToken(data.id);
  } else {
    showAlert("globalAlert", `Booked ${department} appointment for ${apptDate}.`);
    await loadAppointments();
  }
}

async function issueToken(appointmentId) {
  const { data, error } = await sb.rpc("assign_token", { p_appointment_id: appointmentId });
  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }
  const tokenNum = data?.token_number ?? "-";
  showAlert("globalAlert", `Token #${tokenNum} assigned for ${data?.department || "queue"}.`);
  await Promise.all([loadQueues(), loadAppointments(), loadHistory()]);
}

async function updateStatus(appointmentId, status) {
  const { error } = await sb.from("appointments").update({ status }).eq("id", appointmentId);
  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }
  await Promise.all([loadQueues(), loadAppointments(), loadHistory()]);
}

async function callNext(department, btn) {
  if (btn) btn.disabled = true;
  try {
    const { data, error } = await sb.rpc("call_next_token", { p_department: department });
    if (error) {
      showAlert("globalAlert", error.message, "error");
      return;
    }
    if (!data || data.ok === false || data.token_number == null) {
      showAlert("globalAlert", data?.message || `No waiting tokens in ${department}.`, "error");
      return;
    }
    showAlert("globalAlert", `Now serving Token #${data.token_number} (${department}).`);
    await Promise.all([loadQueues(), loadAppointments(), loadHistory()]);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function loadQueues() {
  const today = todayIST();
  const { data: appts, error } = await sb
    .from("appointments")
    .select("*, patients(patient_code, full_name, mobile)")
    .eq("appointment_date", today)
    .order("token_number", { ascending: true, nullsFirst: false });

  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }

  allTodayAppointments = appts || [];

  ["Physician", "Neurologist"].forEach((dept) => {
    const prefix = dept === "Physician" ? "phy" : "neuro";
    const avgMins = dept === "Physician"
      ? Number(clinicSettings.phy_avg_mins || 10)
      : Number(clinicSettings.neuro_avg_mins || 15);

    const deptAll = allTodayAppointments.filter((a) => a.department === dept);
    const current = deptAll.find((a) => a.status === "In Consultation" || a.status === "in_consultation");
    const waiting = deptAll.filter((a) => a.status === "Waiting" || a.status === "waiting");

    const curText = current?.token_number ? `#${current.token_number}` : "—";
    const waitText = String(waiting.length);

    const dashCur = document.getElementById(`dash-${prefix}-current`);
    const dashWait = document.getElementById(`dash-${prefix}-waiting`);
    const qCur = document.getElementById(`current-${dept}`);
    const qWait = document.getElementById(`waiting-${dept}`);
    if (dashCur) dashCur.textContent = curText;
    if (dashWait) dashWait.textContent = waitText;
    if (qCur) qCur.textContent = curText;
    if (qWait) qWait.textContent = waitText;

    const tbody = document.getElementById(`tbody-${dept}`);
    if (!tbody) return;

    const rows = deptAll.filter(
      (a) => a.token_number && ["Waiting", "In Consultation", "No Show", "waiting", "in_consultation"].includes(a.status)
    );

    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="muted">No active tokens.</td></tr>`;
      return;
    }

    let waitIdx = 0;
    tbody.innerHTML = rows.map((a) => {
      const isWaiting = a.status.toLowerCase() === "waiting";
      const estWait = isWaiting ? `~${(++waitIdx) * avgMins} mins` : "—";
      return `
        <tr>
          <td data-label="Token"><strong>#${a.token_number}</strong></td>
          <td data-label="Patient">${escapeHtml(a.patients?.full_name)} <span class="muted">(${escapeHtml(a.patients?.patient_code)})</span></td>
          <td data-label="Status"><span class="badge ${statusBadgeClass(a.status)}">${escapeHtml(a.status)}</span></td>
          <td data-label="Est. Wait">${estWait}</td>
          <td data-label="Actions">
            <div class="btn-row" style="margin:0;">
              ${isWaiting ? `<button class="btn-sm btn-warning" onclick="updateStatus('${a.id}','No Show')">Skip</button>` : ""}
              ${a.status === "No Show" ? `<button class="btn-sm btn-outline" onclick="updateStatus('${a.id}','Waiting')">Recall</button>` : ""}
              ${a.status.toLowerCase() === "in consultation" || a.status === "in_consultation" ? `<button class="btn-sm btn-success" onclick="updateStatus('${a.id}','Completed')">Complete</button>` : ""}
              <button class="btn-sm btn-outline" onclick="openWhatsApp('${a.id}')">WhatsApp</button>
            </div>
          </td>
        </tr>
      `;
    }).join("");
  });

  renderDashboardAppointments();
}

function renderDashboardAppointments() {
  const tbody = document.getElementById("dashAppointmentsBody");
  if (!tbody) return;
  const filter = document.getElementById("dashDeptFilter")?.value || "ALL";
  const rows = allTodayAppointments.filter((a) => filter === "ALL" || a.department === filter);

  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="muted">No appointments recorded today.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((a) => `
    <tr>
      <td data-label="Patient"><strong>${escapeHtml(a.patients?.full_name)}</strong> <span class="muted">(${escapeHtml(a.patients?.patient_code)})</span></td>
      <td data-label="Dept">${escapeHtml(a.department)}</td>
      <td data-label="Token">${a.token_number ? `#${a.token_number}` : "—"}</td>
      <td data-label="Status"><span class="badge ${statusBadgeClass(a.status)}">${escapeHtml(a.status)}</span></td>
      <td data-label="Actions">
        <div class="btn-row" style="margin:0;">
          ${!a.token_number && ["Booked", "Checked In"].includes(a.status)
            ? `<button class="btn-sm" onclick="issueToken('${a.id}')">Issue Token</button>` : ""}
          ${a.tracking_token ? `<button class="btn-sm btn-outline" onclick="openWhatsApp('${a.id}')">WhatsApp</button>` : ""}
          <button class="btn-sm btn-outline" onclick="window.print()">Print</button>
          ${["Waiting", "waiting"].includes(a.status) ? `<button class="btn-sm btn-warning" onclick="updateStatus('${a.id}','No Show')">Skip</button>` : ""}
        </div>
      </td>
    </tr>
  `).join("");
}

let loadedAppointments = [];
async function loadAppointments() {
  const { data, error } = await sb
    .from("appointments")
    .select("*, patients(patient_code, full_name, mobile)")
    .eq("appointment_date", selectedDate)
    .order("created_at", { ascending: false });

  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }
  loadedAppointments = data || [];
  renderAppointmentsTable();
}

function renderAppointmentsTable() {
  const tbody = document.getElementById("appointmentsBody");
  if (!tbody) return;
  const dept = document.getElementById("apptDeptFilter")?.value || "ALL";
  const rows = loadedAppointments.filter((a) => dept === "ALL" || a.department === dept);

  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted">No appointments for ${selectedDate}.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((a) => `
    <tr>
      <td data-label="Patient"><strong>${escapeHtml(a.patients?.full_name)}</strong> <span class="muted">(${escapeHtml(a.patients?.patient_code)})</span></td>
      <td data-label="Dept">${escapeHtml(a.department)}</td>
      <td data-label="Type">${a.is_walk_in ? "Walk-in" : "Scheduled"}</td>
      <td data-label="Token">${a.token_number ? `#${a.token_number}` : "—"}</td>
      <td data-label="Status"><span class="badge ${statusBadgeClass(a.status)}">${escapeHtml(a.status)}</span></td>
      <td data-label="Actions">
        <div class="btn-row" style="margin:0;">
          ${!a.token_number && selectedDate === todayIST() && ["Booked", "Checked In"].includes(a.status)
            ? `<button class="btn-sm" onclick="issueToken('${a.id}')">Issue Token</button>` : ""}
          ${a.tracking_token ? `<button class="btn-sm btn-outline" onclick="openWhatsApp('${a.id}')">WhatsApp</button>` : ""}
          ${["Booked", "Checked In", "Waiting", "waiting"].includes(a.status)
            ? `<button class="btn-sm btn-danger" onclick="updateStatus('${a.id}','Cancelled')">Cancel</button>` : ""}
        </div>
      </td>
    </tr>
  `).join("");
}

async function openWhatsApp(appointmentId) {
  const { data: a, error } = await sb
    .from("appointments")
    .select("*, patients(patient_code, full_name, mobile)")
    .eq("id", appointmentId)
    .single();

  if (error || !a?.patients?.mobile) {
    showAlert("globalAlert", "Patient mobile number not available.", "error");
    return;
  }

  const baseUrl = window.X_CLINIC_CONFIG?.BASE_URL || `${location.origin}${location.pathname.replace(/[^/]+$/, "")}`.replace(/\/$/, "");
  const trackUrl = a.tracking_token ? `${baseUrl}/track.html?t=${a.tracking_token}` : "";
  const tpl = a.department === "Neurologist" ? clinicSettings.neuro_wa_template : clinicSettings.phy_wa_template;

  const msg = (tpl || "")
    .replaceAll("{clinic_name}", clinicSettings.clinic_name || "X Clinic")
    .replaceAll("{patient_name}", a.patients.full_name || "Patient")
    .replaceAll("{patient_code}", a.patients.patient_code || "")
    .replaceAll("{department}", a.department || "")
    .replaceAll("{token}", a.token_number ? String(a.token_number) : "—")
    .replaceAll("{track_link}", trackUrl);

  const phone = normalisePhone(a.patients.mobile);
  window.open(`https://wa.me/${phone}?text=${encodeURIComponent(msg)}`, "_blank", "noopener");
}

async function loadSettings() {
  const { data, error } = await sb.from("clinic_settings").select("*").eq("id", 1).maybeSingle();
  if (!error && data) {
    clinicSettings = { ...clinicSettings, ...data };
  }
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val ?? "";
  };
  setVal("sClinicName", clinicSettings.clinic_name);
  setVal("sPhyMins", clinicSettings.phy_avg_mins);
  setVal("sNeuroMins", clinicSettings.neuro_avg_mins);
  setVal("sPhyWa", clinicSettings.phy_wa_template);
  setVal("sNeuroWa", clinicSettings.neuro_wa_template);

  const brand = document.getElementById("sidebarClinicName");
  if (brand) brand.textContent = clinicSettings.clinic_name || "X Clinic";
}

async function saveSettings(e) {
  e.preventDefault();
  const payload = {
    id: 1,
    clinic_name: document.getElementById("sClinicName").value.trim() || "X Clinic",
    phy_avg_mins: Number(document.getElementById("sPhyMins").value) || 10,
    neuro_avg_mins: Number(document.getElementById("sNeuroMins").value) || 15,
    phy_wa_template: document.getElementById("sPhyWa").value.trim(),
    neuro_wa_template: document.getElementById("sNeuroWa").value.trim(),
    updated_at: new Date().toISOString()
  };

  const { error } = await sb.from("clinic_settings").upsert(payload, { onConflict: "id" });
  if (error) {
    showAlert("globalAlert", `Settings save failed: ${error.message}`, "error");
    return;
  }

  clinicSettings = payload;
  const brand = document.getElementById("sidebarClinicName");
  if (brand) brand.textContent = payload.clinic_name;
  showAlert("globalAlert", "Clinic settings saved.");
}

async function handlePasswordChange(e) {
  e.preventDefault();
  try {
    await changeOwnPassword(document.getElementById("newPassword").value);
    e.target.reset();
    showAlert("globalAlert", "Password updated.");
  } catch (err) {
    showAlert("globalAlert", err.message, "error");
  }
}

async function loadHistory() {
  const { data, error } = await sb
    .from("appointments")
    .select("*, patients(patient_code, full_name, mobile)")
    .order("appointment_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(500);

  if (error) {
    showAlert("globalAlert", `History load failed: ${error.message}`, "error");
    return;
  }
  cachedHistoryRows = data || [];
  renderHistoryList();
}

function renderHistoryList() {
  const box = document.getElementById("historyList");
  if (!box) return;

  const q = (document.getElementById("historySearch")?.value || "").trim().toLowerCase();
  const dateFilter = document.getElementById("historyDate")?.value || "";
  const deptFilter = document.getElementById("historyDept")?.value || "ALL";

  const rows = cachedHistoryRows.filter((r) => {
    if (dateFilter && r.appointment_date !== dateFilter) return false;
    if (deptFilter !== "ALL" && r.department !== deptFilter) return false;
    if (q) {
      const hay = `${r.patients?.full_name || ""} ${r.patients?.patient_code || ""} ${r.patients?.mobile || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!rows.length) {
    box.innerHTML = `<p class="muted">No matching records found.</p>`;
    return;
  }

  box.innerHTML = rows.map((r) => `
    <div class="appt-card">
      <div class="appt-card-top">
        <div class="appt-card-title">${escapeHtml(r.patients?.full_name || "Patient")} <span class="muted">(${escapeHtml(r.patients?.patient_code || "")})</span></div>
        <span class="badge ${statusBadgeClass(r.status)}">${escapeHtml(r.status)}</span>
      </div>
      <div class="appt-card-meta">${escapeHtml(r.appointment_date)} • ${escapeHtml(r.department)} • ${r.token_number ? `Token #${r.token_number}` : "No token"}</div>
      <div class="appt-card-actions">
        ${r.patients?.mobile ? `<button class="btn-sm btn-outline" onclick="openWhatsApp('${r.id}')">WhatsApp</button>` : ""}
      </div>
    </div>
  `).join("");
}

function exportCsvRows(rows, filename) {
  const header = ["Date", "Patient ID", "Name", "Mobile", "Department", "Token", "Status"];
  const lines = [header, ...rows.map((r) => [
    r.appointment_date || "",
    r.patients?.patient_code || "",
    r.patients?.full_name || "",
    r.patients?.mobile || "",
    r.department || "",
    r.token_number || "",
    r.status || ""
  ])];
  const csv = lines.map((row) => row.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = filename;
  a.click();
}

function exportTodayCsv() {
  exportCsvRows(allTodayAppointments, `xclinic-today-${todayIST()}.csv`);
}

function exportHistoryCsv() {
  exportCsvRows(cachedHistoryRows, `xclinic-history-${todayIST()}.csv`);
}
