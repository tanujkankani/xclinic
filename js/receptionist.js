let currentStaff = null;
let clinicSettings = null;
let activeView = "dashboard";
let selectedDate = todayIST();
let apptDeptFilter = "ALL";
let dashDeptFilter = "ALL";
let lastCurrentToken = { Physician: null, Neurologist: null };
let appointmentsCache = [];
let todayDashCache = [];

const VIEW_TITLES = {
  dashboard: "Dashboard",
  register: "Register Patient",
  search: "Search & Book",
  physician: "Physician Queue",
  neurologist: "Neurologist Queue",
  appointments: "Today's Appointments",
  settings: "Settings"
};

const DEFAULT_WA_TEMPLATE =
  "Hello {patient_name},\n\n" +
  "Welcome to *{clinic_name}*! Your appointment is confirmed.\n" +
  "• Department: {department}\n" +
  "• Patient ID: {patient_code}\n" +
  "• Token Number: *#{token}*\n\n" +
  "Track your live queue status here:\n{track_link}\n\n" +
  "Thank you!";

function setBtnBusy(btn, busy, busyText = "Working…") {
  if (!btn) return;
  if (busy) {
    btn.dataset.origText = btn.textContent;
    btn.textContent = busyText;
    btn.disabled = true;
  } else {
    btn.textContent = btn.dataset.origText || btn.textContent;
    btn.disabled = false;
  }
}

(async function init() {
  currentStaff = await requireRole("receptionist");
  if (!currentStaff) return;

  document.getElementById("staffLabel").textContent =
    `${currentStaff.full_name} (${currentStaff.staff_id})`;
  document.getElementById("todayLabel").textContent = `Today (IST): ${todayIST()}`;
  document.getElementById("logoutBtn").addEventListener("click", signOut);

  document.getElementById("menuToggle").addEventListener("click", () => {
    document.getElementById("sidebar").classList.toggle("open");
  });

  document.getElementById("backBtn").addEventListener("click", () => {
    if (window.history.state && window.history.state.view && window.history.state.view !== "dashboard") {
      window.history.back();
    } else {
      switchView("dashboard");
    }
  });

  document.querySelectorAll(".nav-item[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      switchView(btn.dataset.view);
      document.getElementById("sidebar").classList.remove("open");
    });
  });

  // Wire browser & phone hardware Back button
  const initialView = (window.location.hash || "#dashboard").replace("#", "");
  const startView = VIEW_TITLES[initialView] ? initialView : "dashboard";
  window.history.replaceState({ view: startView }, "", `#${startView}`);

  window.addEventListener("popstate", (e) => {
    const targetView = e.state?.view || "dashboard";
    switchView(targetView, true);
  });

  // Keyboard shortcut "/" to focus search
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName)) {
      e.preventDefault();
      switchView("search");
      document.getElementById("searchInput").focus();
    }
  });

  document.getElementById("allotTokenNow").addEventListener("change", (e) => {
    document.getElementById("regDeptWrap").classList.toggle("hidden", !e.target.checked);
  });

  document.getElementById("patientForm").addEventListener("submit", registerPatient);
  document.getElementById("searchBtn").addEventListener("click", searchPatients);
  document.getElementById("searchInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") searchPatients();
  });

  document.getElementById("dashDeptFilter").addEventListener("change", (e) => {
    dashDeptFilter = e.target.value;
    renderDashAppointments();
  });

  const dateInput = document.getElementById("apptDateFilter");
  dateInput.value = selectedDate;
  dateInput.addEventListener("change", () => {
    selectedDate = dateInput.value || todayIST();
    loadAppointments();
  });

  document.getElementById("apptDeptFilter").addEventListener("change", (e) => {
    apptDeptFilter = e.target.value;
    renderAppointmentsTable();
  });

  document.getElementById("settingsForm").addEventListener("submit", saveSettings);
  document.getElementById("passwordForm").addEventListener("submit", handleChangePassword);

  switchView(startView, true);
  subscribeRealtime();
})();

function switchView(view, fromHistory = false) {
  if (!VIEW_TITLES[view]) view = "dashboard";
  activeView = view;

  document.querySelectorAll(".view").forEach((el) => el.classList.add("hidden"));
  document.getElementById(`view-${view}`)?.classList.remove("hidden");

  document.querySelectorAll(".nav-item[data-view]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === view);
  });

  document.getElementById("pageTitle").textContent = VIEW_TITLES[view] || view;
  document.getElementById("backBtn").classList.toggle("hidden", view === "dashboard");
  document.getElementById("sidebar").classList.remove("open");

  if (!fromHistory) {
    const currentHash = window.location.hash.replace("#", "");
    if (currentHash !== view) {
      window.history.pushState({ view }, "", `#${view}`);
    }
  }

  if (view === "dashboard") {
    loadDashboardSummary();
    loadDashAppointments();
  }
  if (view === "physician") loadDepartmentQueue("Physician");
  if (view === "neurologist") loadDepartmentQueue("Neurologist");
  if (view === "appointments") loadAppointments();
  if (view === "settings") populateSettingsForm();
}

function subscribeRealtime() {
  sb.channel("reception-live")
    .on("postgres_changes", { event: "*", schema: "public", table: "appointments" }, (payload) => {
      const dept = payload.new?.department || payload.old?.department;
      if (activeView === "dashboard") {
        loadDashboardSummary();
        loadDashAppointments();
      }
      if (activeView === "physician" && (!dept || dept === "Physician")) loadDepartmentQueue("Physician");
      if (activeView === "neurologist" && (!dept || dept === "Neurologist")) loadDepartmentQueue("Neurologist");
      if (activeView === "appointments") loadAppointments();
    })
    .on("postgres_changes", { event: "*", schema: "public", table: "daily_token_counters" }, () => {
      if (activeView === "dashboard") loadDashboardSummary();
      if (activeView === "physician") loadDepartmentQueue("Physician");
      if (activeView === "neurologist") loadDepartmentQueue("Neurologist");
    })
    .subscribe();
}

async function loadDashboardSummary() {
  const { data, error } = await sb.rpc("get_dashboard_summary");
  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }
  clinicSettings = data.settings;
  document.getElementById("sidebarClinicName").textContent = clinicSettings.clinic_name || "X Clinic";

  const setCard = (prefix, info) => {
    document.getElementById(`dash-${prefix}-current`).textContent = info.current_token ? `#${info.current_token}` : "—";
    document.getElementById(`dash-${prefix}-waiting`).textContent = info.waiting_count;
    const badge = document.getElementById(`dash-${prefix}-badge`);
    badge.textContent = info.is_closed ? "Closed" : "Open";
    badge.className = `badge ${info.is_closed ? "badge-closed" : "badge-open"}`;
  };
  setCard("phy", data.Physician);
  setCard("neuro", data.Neurologist);
}

async function loadDashAppointments() {
  const { data, error } = await sb
    .from("appointments")
    .select("*, patients(patient_code, full_name, mobile)")
    .eq("appointment_date", todayIST())
    .order("created_at", { ascending: false })
    .limit(50);

  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }
  todayDashCache = data || [];
  renderDashAppointments();
}

function renderDashAppointments() {
  const tbody = document.getElementById("dashAppointmentsBody");
  const rows = dashDeptFilter === "ALL"
    ? todayDashCache
    : todayDashCache.filter((a) => a.department === dashDeptFilter);

  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="muted">No appointments recorded today.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((a) => `
    <tr>
      <td><strong>${escapeHtml(a.patients?.full_name)}</strong><br><span class="muted">${escapeHtml(a.patients?.patient_code)}</span></td>
      <td>${escapeHtml(a.department)}</td>
      <td>${a.token_number ? `<strong>#${a.token_number}</strong>` : "—"}</td>
      <td><span class="badge ${statusBadgeClass(a.status)}">${escapeHtml(a.status)}</span></td>
      <td>
        <div class="btn-row">
          ${!a.token_number && ["Booked", "Checked In"].includes(a.status)
            ? `<button class="btn-sm" onclick="issueToken('${a.id}', this)">Issue Token</button>` : ""}
          ${a.tracking_token ? `<button class="btn-sm btn-outline" onclick="openWhatsAppForRow('${a.id}', this)">WhatsApp</button>` : ""}
          ${a.token_number ? `<button class="btn-sm btn-neutral" onclick="printSlipForRow('${escapeHtml(a.department)}','${a.token_number}','${escapeHtml(a.patients?.patient_code)}','${a.appointment_date}')">Print</button>` : ""}
        </div>
      </td>
    </tr>
  `).join("");
}

async function registerPatient(e) {
  e.preventDefault();
  const btn = document.getElementById("savePatientBtn");
  setBtnBusy(btn, true, "Saving…");

  try {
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

    const allotNow = document.getElementById("allotTokenNow").checked;
    const dept = document.getElementById("regDepartment").value;

    const { data: patient, error } = await sb.from("patients").insert(payload).select().single();
    if (error) {
      showAlert("globalAlert", error.message, "error");
      return;
    }

    e.target.reset();
    document.getElementById("regDeptWrap").classList.add("hidden");

    if (!allotNow) {
      showAlert("globalAlert", `Registered ${patient.full_name} (${patient.patient_code}). No token allotted yet.`);
      return;
    }

    const { data: appt, error: aErr } = await sb
      .from("appointments")
      .insert({
        patient_id: patient.id,
        department: dept,
        appointment_date: todayIST(),
        is_walk_in: true,
        status: "Checked In",
        created_by: currentStaff.id
      })
      .select()
      .single();

    if (aErr) {
      showAlert("globalAlert", `Patient saved, but booking failed: ${aErr.message}`, "error");
      return;
    }

    await issueToken(appt.id);
  } finally {
    setBtnBusy(btn, false);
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
      <td><strong>${escapeHtml(p.patient_code)}</strong></td>
      <td>${escapeHtml(p.full_name)}</td>
      <td>${escapeHtml(p.mobile)}</td>
      <td>
        <div class="btn-row">
          <button class="btn-sm" onclick="bookAppointment('${p.id}','Physician',true,null,this)">Physician (Book)</button>
          <button class="btn-sm btn-neutral" onclick="bookAppointment('${p.id}','Neurologist',true,null,this)">Neurologist (Book)</button>
          <button class="btn-sm btn-outline" onclick="bookFuturePrompt('${p.id}')">Future Date</button>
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

async function bookAppointment(patientId, department, isWalkIn, dateOverride, btn) {
  setBtnBusy(btn, true, "Booking…");
  try {
    const apptDate = dateOverride || todayIST();
    const { error } = await sb
      .from("appointments")
      .insert({
        patient_id: patientId,
        department,
        appointment_date: apptDate,
        is_walk_in: isWalkIn,
        status: isWalkIn ? "Checked In" : "Booked",
        created_by: currentStaff.id
      });

    if (error) {
      showAlert("globalAlert", error.message, "error");
      return;
    }
    showAlert("globalAlert", `Booked ${department} appointment for ${apptDate}. Issue token when patient arrives.`);
    if (activeView === "appointments") loadAppointments();
    if (activeView === "dashboard") loadDashAppointments();
  } finally {
    setBtnBusy(btn, false);
  }
}

async function issueToken(appointmentId, btn) {
  setBtnBusy(btn, true, "Issuing…");
  try {
    const { data, error } = await sb.rpc("assign_token", { p_appointment_id: appointmentId });
    if (error) {
      showAlert("globalAlert", error.message, "error");
      return;
    }
    showAlert("globalAlert", `Token #${data.token_number} allotted for ${data.department}.`);
    if (activeView === "physician" && data.department === "Physician") loadDepartmentQueue("Physician");
    if (activeView === "neurologist" && data.department === "Neurologist") loadDepartmentQueue("Neurologist");
    if (activeView === "appointments") loadAppointments();
    if (activeView === "dashboard") {
      loadDashboardSummary();
      loadDashAppointments();
    }
  } finally {
    setBtnBusy(btn, false);
  }
}

async function loadDepartmentQueue(dept) {
  const { data, error } = await sb.rpc("get_department_queue", { p_department: dept });
  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }

  if (lastCurrentToken[dept] !== null && data.current_token && data.current_token !== lastCurrentToken[dept]) {
    playCallChime();
  }
  lastCurrentToken[dept] = data.current_token;

  document.getElementById(`current-${dept}`).textContent = data.current_token ? `#${data.current_token}` : "—";
  document.getElementById(`waiting-${dept}`).textContent = data.waiting_count;

  const badge = document.getElementById(`badge-${dept}`);
  badge.textContent = data.is_closed ? "Closed" : "Open";
  badge.className = `badge ${data.is_closed ? "badge-closed" : "badge-open"}`;
  document.getElementById(`close-${dept}`).classList.toggle("hidden", data.is_closed);
  document.getElementById(`reopen-${dept}`).classList.toggle("hidden", !data.is_closed);

  const tbody = document.getElementById(`tbody-${dept}`);
  const activeRows = (data.items || []).filter((r) => ["Waiting", "In Consultation", "No Show"].includes(r.status));
  if (!activeRows.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="muted">No active tokens in ${dept}.</td></tr>`;
    return;
  }

  let waitIdx = 0;
  tbody.innerHTML = activeRows.map((a) => {
    let estText = "—";
    let isAlmost = false;
    if (a.status === "Waiting") {
      estText = `~${waitIdx * data.avg_minutes} min`;
      isAlmost = waitIdx === 1 || waitIdx === 2;
      waitIdx += 1;
    }
    const rowCls = a.status === "In Consultation" ? "row-serving" : isAlmost ? "row-almost" : "";
    return `
      <tr class="${rowCls}">
        <td><strong>#${a.token_number}</strong></td>
        <td>
          ${escapeHtml(a.full_name)} <span class="muted">(${escapeHtml(a.patient_code)})</span>
          ${isAlmost ? `<br><span class="badge badge-almost">Almost your turn</span>` : ""}
        </td>
        <td><span class="badge ${statusBadgeClass(a.status)}">${escapeHtml(a.status)}</span></td>
        <td>${estText}</td>
        <td>
          <div class="btn-row">
            ${a.status === "Waiting" ? `<button class="btn-sm btn-warning" onclick="updateStatus('${a.id}','No Show','${dept}',this)">Skip</button>` : ""}
            ${a.status === "No Show" ? `<button class="btn-sm btn-outline" onclick="updateStatus('${a.id}','Waiting','${dept}',this)">Recall</button>` : ""}
            ${a.status === "In Consultation" ? `<button class="btn-sm btn-success" onclick="updateStatus('${a.id}','Completed','${dept}',this)">Complete</button>` : ""}
            <button class="btn-sm btn-outline" onclick="openWhatsAppForRow('${a.id}',this)">WhatsApp</button>
            <button class="btn-sm btn-neutral" onclick="printSlipForRow('${escapeHtml(a.department)}','${a.token_number}','${escapeHtml(a.patient_code)}','${a.appointment_date}')">Print</button>
          </div>
        </td>
      </tr>
    `;
  }).join("");
}

async function callNext(dept, btn) {
  setBtnBusy(btn, true, "Calling…");
  try {
    const { data, error } = await sb.rpc("call_next_token", { p_department: dept });
    if (error) {
      showAlert("globalAlert", error.message, "error");
      return;
    }
    if (!data) {
      showAlert("globalAlert", `No waiting tokens in ${dept}.`, "error");
      return;
    }
    playCallChime();
    showAlert("globalAlert", `Now serving Token #${data.token_number} (${dept}).`);
    loadDepartmentQueue(dept);
  } finally {
    setBtnBusy(btn, false);
  }
}

async function updateStatus(appointmentId, status, dept, btn) {
  setBtnBusy(btn, true, "Updating…");
  try {
    const { error } = await sb
      .from("appointments")
      .update({ status, updated_at: new Date().toISOString() })
      .eq("id", appointmentId);
    if (error) {
      showAlert("globalAlert", error.message, "error");
      return;
    }
    await sb.rpc("log_audit", {
      p_action: `status_${status.toLowerCase().replace(/\s+/g, "_")}`,
      p_department: dept || null,
      p_appointment_id: appointmentId
    });
    if (activeView === "physician" && dept === "Physician") loadDepartmentQueue("Physician");
    if (activeView === "neurologist" && dept === "Neurologist") loadDepartmentQueue("Neurologist");
    if (activeView === "appointments") loadAppointments();
    if (activeView === "dashboard") {
      loadDashboardSummary();
      loadDashAppointments();
    }
  } finally {
    setBtnBusy(btn, false);
  }
}

async function toggleQueueClosed(dept, closed, btn) {
  setBtnBusy(btn, true, "Saving…");
  try {
    const { error } = await sb.rpc("set_queue_closed", { p_department: dept, p_closed: closed });
    if (error) {
      showAlert("globalAlert", error.message, "error");
      return;
    }
    showAlert("globalAlert", `${dept} queue ${closed ? "closed" : "reopened"}.`);
    loadDepartmentQueue(dept);
  } finally {
    setBtnBusy(btn, false);
  }
}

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
  appointmentsCache = data || [];
  renderAppointmentsTable();
}

function renderAppointmentsTable() {
  const tbody = document.getElementById("appointmentsBody");
  const rows = apptDeptFilter === "ALL"
    ? appointmentsCache
    : appointmentsCache.filter((a) => a.department === apptDeptFilter);

  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted">No appointments for ${selectedDate}.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((a) => `
    <tr>
      <td>${escapeHtml(a.patients?.full_name)}<br><span class="muted">${escapeHtml(a.patients?.patient_code)}</span></td>
      <td>${escapeHtml(a.department)}</td>
      <td>${a.is_walk_in ? "Walk-in" : "Scheduled"}</td>
      <td>${a.token_number ? `#${a.token_number}` : "—"}</td>
      <td><span class="badge ${statusBadgeClass(a.status)}">${escapeHtml(a.status)}</span></td>
      <td>
        <div class="btn-row">
          ${!a.token_number && selectedDate === todayIST() && ["Booked", "Checked In"].includes(a.status)
            ? `<button class="btn-sm" onclick="issueToken('${a.id}',this)">Issue Token</button>` : ""}
          ${a.tracking_token ? `<button class="btn-sm btn-outline" onclick="openWhatsAppForRow('${a.id}',this)">WhatsApp</button>` : ""}
          ${a.token_number ? `<button class="btn-sm btn-neutral" onclick="printSlipForRow('${escapeHtml(a.department)}','${a.token_number}','${escapeHtml(a.patients?.patient_code)}','${a.appointment_date}')">Print</button>` : ""}
          ${["Booked", "Checked In", "Waiting"].includes(a.status)
            ? `<button class="btn-sm btn-danger" onclick="updateStatus('${a.id}','Cancelled','${a.department}',this)">Cancel</button>` : ""}
        </div>
      </td>
    </tr>
  `).join("");
}

async function openWhatsAppForRow(appointmentId, btn) {
  setBtnBusy(btn, true, "Opening…");
  try {
    const { data: a, error } = await sb
      .from("appointments")
      .select("*, patients(patient_code, full_name, mobile)")
      .eq("id", appointmentId)
      .single();
    if (error || !a?.tracking_token) {
      showAlert("globalAlert", "Tracking link not available.", "error");
      return;
    }
    if (!clinicSettings) {
      const { data: s } = await sb.from("clinic_settings").select("*").eq("id", 1).single();
      clinicSettings = s;
    }
    const clinicName = clinicSettings?.clinic_name || window.X_CLINIC_CONFIG.CLINIC_NAME || "X Clinic";
    const trackUrl = `${window.X_CLINIC_CONFIG.BASE_URL}/track.html?t=${a.tracking_token}`;
    const rawTpl = a.department === "Physician"
      ? clinicSettings?.physician_wa_template
      : clinicSettings?.neurologist_wa_template;

    const tpl = (rawTpl && rawTpl.includes("{patient_name}")) ? rawTpl : DEFAULT_WA_TEMPLATE;

    const msg = tpl
      .replaceAll("{clinic_name}", clinicName)
      .replaceAll("{patient_name}", a.patients.full_name || "Patient")
      .replaceAll("{patient_code}", a.patients.patient_code || "")
      .replaceAll("{department}", a.department)
      .replaceAll("{token}", String(a.token_number))
      .replaceAll("{track_link}", trackUrl);

    const phone = normalisePhone(a.patients.mobile);
    window.open(`https://wa.me/${phone}?text=${encodeURIComponent(msg)}`, "_blank", "noopener,noreferrer");
  } finally {
    setBtnBusy(btn, false);
  }
}

function printSlipForRow(department, tokenNumber, patientCode, date) {
  printTokenSlip({
    clinicName: clinicSettings?.clinic_name || window.X_CLINIC_CONFIG.CLINIC_NAME,
    department,
    tokenNumber,
    patientCode,
    date
  });
}

async function exportTodayCsv() {
  const { data, error } = await sb
    .from("appointments")
    .select("appointment_date, department, token_number, status, is_walk_in, patients(patient_code, full_name, mobile)")
    .eq("appointment_date", todayIST())
    .order("department", { ascending: true })
    .order("token_number", { ascending: true });
  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }
  const rows = (data || []).map((a) => [
    a.appointment_date,
    a.department,
    a.token_number || "",
    a.status,
    a.is_walk_in ? "Walk-in" : "Scheduled",
    a.patients?.patient_code || "",
    a.patients?.full_name || "",
    a.patients?.mobile || ""
  ]);
  exportRowsToCsv(
    `xclinic-${todayIST()}.csv`,
    ["Date", "Department", "Token", "Status", "Type", "Patient Code", "Patient Name", "Mobile"],
    rows
  );
}

async function populateSettingsForm() {
  const { data, error } = await sb.from("clinic_settings").select("*").eq("id", 1).single();
  if (error) return;
  clinicSettings = data;
  document.getElementById("sClinicName").value = data.clinic_name;
  document.getElementById("sPhyMins").value = data.physician_avg_minutes;
  document.getElementById("sNeuroMins").value = data.neurologist_avg_minutes;
  document.getElementById("sPhyWa").value = data.physician_wa_template || DEFAULT_WA_TEMPLATE;
  document.getElementById("sNeuroWa").value = data.neurologist_wa_template || DEFAULT_WA_TEMPLATE;
}

async function saveSettings(e) {
  e.preventDefault();
  const btn = document.getElementById("saveSettingsBtn");
  setBtnBusy(btn, true, "Saving…");
  try {
    const payload = {
      clinic_name: document.getElementById("sClinicName").value.trim(),
      physician_avg_minutes: Number(document.getElementById("sPhyMins").value),
      neurologist_avg_minutes: Number(document.getElementById("sNeuroMins").value),
      physician_wa_template: document.getElementById("sPhyWa").value,
      neurologist_wa_template: document.getElementById("sNeuroWa").value,
      updated_at: new Date().toISOString()
    };
    const { error } = await sb.from("clinic_settings").update(payload).eq("id", 1);
    if (error) {
      showAlert("globalAlert", error.message, "error");
      return;
    }
    clinicSettings = { ...clinicSettings, ...payload };
    document.getElementById("sidebarClinicName").textContent = payload.clinic_name;
    showAlert("globalAlert", "Settings saved.");
  } finally {
    setBtnBusy(btn, false);
  }
}

async function handleChangePassword(e) {
  e.preventDefault();
  try {
    await changeOwnPassword(document.getElementById("newPassword").value);
    e.target.reset();
    showAlert("globalAlert", "Password updated.");
  } catch (err) {
    showAlert("globalAlert", err.message, "error");
  }
}
