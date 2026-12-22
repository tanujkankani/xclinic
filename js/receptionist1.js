let currentStaff = null;
let selectedDate = todayIST();

(async function init() {
  currentStaff = await requireRole("receptionist");
  if (!currentStaff) return;

  document.getElementById("staffLabel").textContent =
    `${currentStaff.full_name} (${currentStaff.staff_id})`;
  document.getElementById("logoutBtn").addEventListener("click", signOut);

  const dateInput = document.getElementById("apptDateFilter");
  dateInput.value = selectedDate;
  dateInput.addEventListener("change", () => {
    selectedDate = dateInput.value || todayIST();
    loadAppointments();
  });

  document.getElementById("patientForm").addEventListener("submit", registerPatient);
  document.getElementById("searchBtn").addEventListener("click", searchPatients);
  document.getElementById("searchInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") searchPatients();
  });

  await Promise.all([loadQueues(), loadAppointments()]);
  subscribeRealtime();
})();

function subscribeRealtime() {
  sb.channel("reception-live")
    .on("postgres_changes", { event: "*", schema: "public", table: "appointments" }, () => {
      loadQueues();
      loadAppointments();
    })
    .on("postgres_changes", { event: "*", schema: "public", table: "daily_token_counters" }, () => {
      loadQueues();
    })
    .subscribe();
}

async function registerPatient(e) {
  e.preventDefault();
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

  const { data, error } = await sb.from("patients").insert(payload).select().single();
  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }

  e.target.reset();
  showAlert("globalAlert", `Registered ${data.full_name} (${data.patient_code}).`);
  document.getElementById("searchInput").value = data.patient_code;
  searchPatients();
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

  tbody.innerHTML = data.map(p => `
    <tr>
      <td><strong>${escapeHtml(p.patient_code)}</strong></td>
      <td>${escapeHtml(p.full_name)}</td>
      <td>${escapeHtml(p.mobile)}</td>
      <td>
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
    loadAppointments();
  }
}

async function issueToken(appointmentId) {
  const { data, error } = await sb.rpc("assign_token", { p_appointment_id: appointmentId });
  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }
  showAlert("globalAlert", `Token #${data.token_number} assigned for ${data.department}.`);
  await loadQueues();
  await loadAppointments();
  await showWhatsAppCard(data.id);
}

async function updateStatus(appointmentId, status) {
  const { error } = await sb.from("appointments").update({ status }).eq("id", appointmentId);
  if (error) showAlert("globalAlert", error.message, "error");
}

async function callNext(department) {
  const { data, error } = await sb.rpc("call_next_token", { p_department: department });
  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }
  if (!data) {
    showAlert("globalAlert", `No waiting tokens in ${department}.`, "error");
    return;
  }
  showAlert("globalAlert", `Now serving Token #${data.token_number} (${department}).`);
}

async function toggleQueueClosed(department, closed) {
  const { error } = await sb.rpc("set_queue_closed", {
    p_department: department,
    p_closed: closed
  });
  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }
  showAlert("globalAlert", `${department} queue ${closed ? "closed" : "reopened"}.`);
}

async function loadQueues() {
  const today = todayIST();
  const [countersRes, apptsRes] = await Promise.all([
    sb.from("daily_token_counters").select("*").eq("token_date", today),
    sb.from("appointments")
      .select("*, patients(patient_code, full_name, mobile)")
      .eq("appointment_date", today)
      .not("token_number", "is", null)
      .order("token_number", { ascending: true })
  ]);

  const counters = {};
  (countersRes.data || []).forEach(c => { counters[c.department] = c; });

  ["Physician", "Neurologist"].forEach(dept => {
    const isClosed = Boolean(counters[dept]?.is_closed);
    const badge = document.getElementById(`status-${dept}`);
    badge.textContent = isClosed ? "Closed" : "Open";
    badge.className = `badge ${isClosed ? "badge-closed" : "badge-open"}`;
    document.getElementById(`reopen-${dept}`).classList.toggle("hidden", !isClosed);

    const rows = (apptsRes.data || []).filter(
      a => a.department === dept && ["Waiting", "In Consultation", "No Show"].includes(a.status)
    );
    const tbody = document.getElementById(`tbody-${dept}`);

    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="4" class="muted">No active tokens.</td></tr>`;
      return;
    }

    tbody.innerHTML = rows.map(a => `
      <tr>
        <td><strong>#${a.token_number}</strong></td>
        <td>${escapeHtml(a.patients?.full_name)} <span class="muted">(${escapeHtml(a.patients?.patient_code)})</span></td>
        <td><span class="badge ${statusBadgeClass(a.status)}">${escapeHtml(a.status)}</span></td>
        <td>
          <div class="btn-row" style="margin:0;">
            ${a.status === "Waiting" ? `<button class="btn-sm btn-warning" onclick="updateStatus('${a.id}','No Show')">Skip</button>` : ""}
            ${a.status === "No Show" ? `<button class="btn-sm btn-outline" onclick="updateStatus('${a.id}','Waiting')">Recall</button>` : ""}
            ${a.status === "In Consultation" ? `<button class="btn-sm btn-success" onclick="updateStatus('${a.id}','Completed')">Complete</button>` : ""}
            <button class="btn-sm btn-outline" onclick="showWhatsAppCard('${a.id}')">WhatsApp</button>
          </div>
        </td>
      </tr>
    `).join("");
  });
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

  const tbody = document.getElementById("appointmentsBody");
  if (!data.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted">No appointments for ${selectedDate}.</td></tr>`;
    return;
  }

  tbody.innerHTML = data.map(a => `
    <tr>
      <td>${escapeHtml(a.patients?.full_name)}<br><span class="muted">${escapeHtml(a.patients?.patient_code)}</span></td>
      <td>${escapeHtml(a.department)}</td>
      <td>${a.is_walk_in ? "Walk-in" : "Scheduled"}</td>
      <td>${a.token_number ? `#${a.token_number}` : "-"}</td>
      <td><span class="badge ${statusBadgeClass(a.status)}">${escapeHtml(a.status)}</span></td>
      <td>
        <div class="btn-row" style="margin:0;">
          ${!a.token_number && selectedDate === todayIST() && ["Booked", "Checked In"].includes(a.status)
            ? `<button class="btn-sm" onclick="issueToken('${a.id}')">Issue Token</button>` : ""}
          ${a.tracking_token ? `<button class="btn-sm btn-outline" onclick="showWhatsAppCard('${a.id}')">WhatsApp</button>` : ""}
          ${["Booked", "Checked In", "Waiting"].includes(a.status)
            ? `<button class="btn-sm btn-danger" onclick="updateStatus('${a.id}','Cancelled')">Cancel</button>` : ""}
        </div>
      </td>
    </tr>
  `).join("");
}

async function showWhatsAppCard(appointmentId) {
  const { data: a, error } = await sb
    .from("appointments")
    .select("*, patients(patient_code, full_name, mobile)")
    .eq("id", appointmentId)
    .single();

  if (error || !a?.tracking_token) {
    showAlert("globalAlert", "Tracking link not available for this appointment.", "error");
    return;
  }

  const trackUrl = `${window.X_CLINIC_CONFIG.BASE_URL}/track.html?t=${a.tracking_token}`;
  const msg = [
    `*${window.X_CLINIC_CONFIG.CLINIC_NAME}*`,
    `Patient ID: ${a.patients.patient_code}`,
    `Department: ${a.department}`,
    `Token Number: #${a.token_number}`,
    `Track live status (valid today): ${trackUrl}`
  ].join("\n");

  document.getElementById("whatsappText").value = msg;
  const phone = normalisePhone(a.patients.mobile);
  document.getElementById("whatsappLink").href =
    `https://wa.me/${phone}?text=${encodeURIComponent(msg)}`;
  document.getElementById("whatsappCard").classList.remove("hidden");
}

async function copyWhatsAppText() {
  const text = document.getElementById("whatsappText").value;
  await navigator.clipboard.writeText(text);
  showAlert("globalAlert", "WhatsApp message copied.");
}
