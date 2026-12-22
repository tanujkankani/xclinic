let currentStaff = null;
let myDept = null;
let activeAppt = null;
let lastToken = null;

(async function init() {
  currentStaff = await requireRole("doctor");
  if (!currentStaff) return;
  myDept = currentStaff.department;

  document.getElementById("staffLabel").textContent =
    `${currentStaff.full_name} (${currentStaff.staff_id})`;
  document.getElementById("sidebarDept").textContent = myDept;
  document.getElementById("logoutBtn").addEventListener("click", signOut);
  document.getElementById("menuToggle").addEventListener("click", () => {
    document.getElementById("sidebar").classList.toggle("open");
  });

  document.querySelectorAll(".nav-item[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      switchDocView(btn.dataset.view);
      document.getElementById("sidebar").classList.remove("open");
    });
  });

  document.getElementById("consultForm").addEventListener("submit", saveConsultation);
  document.getElementById("docPasswordForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await changeOwnPassword(document.getElementById("docNewPass").value);
      e.target.reset();
      showAlert("globalAlert", "Password updated.");
    } catch (err) {
      showAlert("globalAlert", err.message, "error");
    }
  });

  await loadMyQueue();
  sb.channel(`doc-${myDept}`)
    .on("postgres_changes", { event: "*", schema: "public", table: "appointments" }, (p) => {
      if ((p.new?.department || p.old?.department) === myDept) loadMyQueue();
    })
    .on("postgres_changes", { event: "*", schema: "public", table: "daily_token_counters" }, () => loadMyQueue())
    .subscribe();
})();

function switchDocView(view) {
  document.querySelectorAll(".view").forEach((el) => el.classList.add("hidden"));
  document.getElementById(`view-${view}`).classList.remove("hidden");
  document.querySelectorAll(".nav-item[data-view]").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === view);
  });
  if (view === "queue") loadMyQueue();
  if (view === "history") loadHistory();
}

async function loadMyQueue() {
  const { data, error } = await sb.rpc("get_department_queue", { p_department: myDept });
  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }

  if (lastToken !== null && data.current_token && data.current_token !== lastToken) {
    playCallChime();
  }
  lastToken = data.current_token;

  document.getElementById("docCurrent").textContent = data.current_token ? `#${data.current_token}` : "—";
  document.getElementById("docWaiting").textContent = data.waiting_count;

  const badge = document.getElementById("queueBadge");
  badge.textContent = data.is_closed ? "Closed" : "Open";
  badge.className = `badge ${data.is_closed ? "badge-closed" : "badge-open"}`;
  document.getElementById("docCloseBtn").classList.toggle("hidden", data.is_closed);
  document.getElementById("docReopenBtn").classList.toggle("hidden", !data.is_closed);

  const items = (data.items || []).filter((r) => ["Waiting", "In Consultation", "No Show"].includes(r.status));
  activeAppt = items.find((r) => r.status === "In Consultation") || null;

  const consultCard = document.getElementById("consultCard");
  if (activeAppt) {
    consultCard.classList.remove("hidden");
    document.getElementById("consultHeader").textContent =
      `Token #${activeAppt.token_number} — ${activeAppt.full_name} (${activeAppt.patient_code})`;
  } else {
    consultCard.classList.add("hidden");
  }

  const tbody = document.getElementById("docQueueBody");
  if (!items.length) {
    tbody.innerHTML = `<tr><td colspan="4" class="muted">No active tokens.</td></tr>`;
    return;
  }

  let waitIdx = 0;
  tbody.innerHTML = items.map((a) => {
    let est = "—";
    if (a.status === "Waiting") {
      est = `~${waitIdx * data.avg_minutes} min`;
      waitIdx += 1;
    }
    return `
      <tr class="${a.status === "In Consultation" ? "row-serving" : ""}">
        <td><strong>#${a.token_number}</strong></td>
        <td>${escapeHtml(a.full_name)} <span class="muted">(${escapeHtml(a.patient_code)})</span></td>
        <td><span class="badge ${statusBadgeClass(a.status)}">${escapeHtml(a.status)}</span></td>
        <td>${est}</td>
      </tr>
    `;
  }).join("");
}

async function docCallNext() {
  const { data, error } = await sb.rpc("call_next_token", { p_department: myDept });
  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }
  if (!data) {
    showAlert("globalAlert", "No waiting patients right now.", "error");
    return;
  }
  playCallChime();
  document.getElementById("consultForm").reset();
  loadMyQueue();
}

async function docToggleClose(closed) {
  const { error } = await sb.rpc("set_queue_closed", { p_department: myDept, p_closed: closed });
  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }
  loadMyQueue();
}

async function saveConsultation(e) {
  e.preventDefault();
  if (!activeAppt) return;

  const payload = {
    appointment_id: activeAppt.id,
    patient_id: activeAppt.patient_id,
    doctor_id: currentStaff.id,
    department: myDept,
    symptoms: document.getElementById("cSymptoms").value.trim() || null,
    observations: document.getElementById("cObservations").value.trim() || null,
    diagnosis: document.getElementById("cDiagnosis").value.trim() || null,
    notes: document.getElementById("cNotes").value.trim() || null,
    follow_up_date: document.getElementById("cFollowUp").value || null
  };

  const { error } = await sb.from("consultations").upsert(payload, { onConflict: "appointment_id" });
  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }
  await sb.from("appointments").update({ status: "Completed", completed_at: new Date().toISOString() }).eq("id", activeAppt.id);
  await sb.rpc("log_audit", { p_action: "consultation_completed", p_department: myDept, p_appointment_id: activeAppt.id });

  e.target.reset();
  showAlert("globalAlert", "Consultation saved and completed.");
  loadMyQueue();
}

async function loadHistory() {
  const { data, error } = await sb
    .from("consultations")
    .select("created_at, diagnosis, follow_up_date, patients(patient_code, full_name)")
    .eq("department", myDept)
    .order("created_at", { ascending: false })
    .limit(50);

  if (error) {
    showAlert("globalAlert", error.message, "error");
    return;
  }
  const tbody = document.getElementById("docHistoryBody");
  if (!data.length) {
    tbody.innerHTML = `<tr><td colspan="4" class="muted">No consultations yet.</td></tr>`;
    return;
  }
  tbody.innerHTML = data.map((c) => `
    <tr>
      <td>${new Date(c.created_at).toLocaleDateString()}</td>
      <td>${escapeHtml(c.patients?.full_name)} <span class="muted">(${escapeHtml(c.patients?.patient_code)})</span></td>
      <td>${escapeHtml(c.diagnosis || "—")}</td>
      <td>${escapeHtml(c.follow_up_date || "—")}</td>
    </tr>
  `).join("");
}