const params = new URLSearchParams(window.location.search);
const token = params.get("t");

async function refreshTracking() {
  const errEl = document.getElementById("trackError");
  const contentEl = document.getElementById("trackContent");

  if (!token) {
    errEl.textContent = "Missing tracking link.";
    errEl.classList.add("show");
    return;
  }

  const { data, error } = await sb.rpc("get_public_tracking", { p_token: token });

  if (error || !data || data.error) {
    contentEl.classList.add("hidden");
    errEl.textContent = data?.error || error?.message || "Unable to load token status.";
    errEl.classList.add("show");
    return;
  }

  errEl.classList.remove("show");
  contentEl.classList.remove("hidden");

  document.getElementById("deptLabel").textContent = `${data.department} · ${data.token_date}`;
  document.getElementById("myToken").textContent = `#${data.token_number}`;
  document.getElementById("nowServing").textContent = data.now_serving ? `#${data.now_serving}` : "-";
  document.getElementById("queuePosition").textContent = data.position > 0 ? data.position : "-";

  const badge = document.getElementById("statusBadge");
  badge.textContent = data.status;
  badge.className = `badge ${statusBadgeClass(data.status)}`;
}

refreshTracking();
setInterval(refreshTracking, 10000);
