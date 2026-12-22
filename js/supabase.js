const cfg = window.X_CLINIC_CONFIG;
if (!cfg || !cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY) {
  throw new Error("Missing X_CLINIC_CONFIG in config.js");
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

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalisePhone(raw) {
  let digits = String(raw || "").replace(/\D/g, "");
  const cc = (window.X_CLINIC_CONFIG.DEFAULT_COUNTRY_CODE || "91").replace(/\D/g, "");
  if (digits.length === 10) return cc + digits;
  if (digits.length === 11 && digits.startsWith("0")) return cc + digits.slice(1);
  return digits;
}

function statusBadgeClass(status) {
  switch (status) {
    case "In Consultation": return "badge-serving";
    case "Waiting": return "badge-waiting";
    case "No Show": return "badge-noshow";
    case "Completed": return "badge-done";
    case "Cancelled": return "badge-cancelled";
    default: return "badge-waiting";
  }
}

function showAlert(id, message, type = "success") {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = message;
  el.className = `alert show ${type === "error" ? "alert-error" : "alert-success"}`;
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.remove("show"), 5000);
}

function playCallChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(660, ctx.currentTime);
    osc.frequency.setValueAtTime(880, ctx.currentTime + 0.12);
    gain.gain.setValueAtTime(0.12, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.36);
  } catch (_) {
    // Browser may block audio until user interacts
  }
}

function printTokenSlip({ clinicName, department, tokenNumber, patientCode, date }) {
  const slip = document.getElementById("printSlip");
  if (!slip) return;
  slip.innerHTML = `
    <div style="max-width:300px;margin:0 auto;border:2px dashed #000;padding:18px;font-family:monospace;">
      <h2 style="margin:0 0 6px;font-size:22px;">${escapeHtml(clinicName)}</h2>
      <div style="font-size:16px;font-weight:bold;margin-bottom:8px;">${escapeHtml(department)}</div>
      <div style="font-size:52px;font-weight:900;margin:10px 0;">#${escapeHtml(tokenNumber)}</div>
      <div style="font-size:14px;">Patient ID: ${escapeHtml(patientCode)}</div>
      <div style="font-size:14px;margin-top:4px;">Date: ${escapeHtml(date)}</div>
    </div>
  `;
  window.print();
}

function exportRowsToCsv(filename, headers, rows) {
  const csvEscape = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [headers.map(csvEscape).join(",")];
  rows.forEach((r) => lines.push(r.map(csvEscape).join(",")));
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}