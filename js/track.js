const params = new URLSearchParams(window.location.search);
const token = params.get("t");

async function loadTracking() {
  if (!token) {
    document.getElementById("tDept").textContent = "Invalid tracking link.";
    return;
  }
  const { data, error } = await sb.rpc("get_public_tracking", { p_tracking_token: token });
  if (error || !data || !data.found) {
    document.getElementById("tDept").textContent = "Token not found.";
    return;
  }

  document.getElementById("tClinic").textContent = data.clinic_name;
  document.getElementById("tDept").textContent = `${data.department} Department`;
  document.getElementById("tNumber").textContent = data.token_number ? `#${data.token_number}` : "—";

  const statusEl = document.getElementById("tStatus");
  statusEl.textContent = data.status;
  statusEl.className = `badge ${statusBadgeClass(data.status)}`;

  document.getElementById("tServing").textContent = data.now_serving ? `#${data.now_serving}` : "—";
  document.getElementById("tAhead").textContent = data.status === "Waiting" ? data.patients_ahead : "—";
  document.getElementById("tWait").textContent =
    data.status === "Waiting"
      ? `Estimated wait: ~${data.estimated_wait_minutes} minutes`
      : data.is_today
        ? `Status updated live for ${data.appointment_date}`
        : `This token was for ${data.appointment_date}`;
}

loadTracking();
setInterval(loadTracking, 15000);