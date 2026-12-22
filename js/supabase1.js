const cfg = window.X_CLINIC_CONFIG;
if (!cfg || !cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY) {
  console.error("Missing X_CLINIC_CONFIG in config.js");
}

const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);

function todayIST() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalisePhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.length === 10) return (cfg.DEFAULT_COUNTRY_CODE || "91") + digits;
  return digits;
}

function statusBadgeClass(status) {
  if (status === "Waiting" || status === "Almost Your Turn") return "badge-waiting";
  if (status === "In Consultation" || status === "Now Serving") return "badge-consulting";
  if (status === "Completed") return "badge-completed";
  if (status === "Cancelled" || status === "No Show") return "badge-cancelled";
  return "";
}

function showAlert(elId, msg, type = "success") {
  const el = document.getElementById(elId);
  if (!el) return;
  el.textContent = msg;
  el.className = `alert show alert-${type}`;
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.remove("show"), 5000);
}
