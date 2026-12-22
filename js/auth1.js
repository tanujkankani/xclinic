function staffIdToEmail(staffId) {
  return `${staffId.trim().toLowerCase()}@${window.X_CLINIC_CONFIG.STAFF_EMAIL_DOMAIN}`;
}

async function signInWithStaffId(staffId, password) {
  const email = staffIdToEmail(staffId);
  const { error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw new Error("Invalid Staff ID or password.");

  const profile = await getCurrentStaffProfile();
  if (!profile) {
    await sb.auth.signOut();
    throw new Error("Staff profile is not configured. Contact the administrator.");
  }
  return profile;
}

async function getCurrentStaffProfile() {
  const { data: sessionData } = await sb.auth.getSession();
  if (!sessionData?.session?.user) return null;

  const { data, error } = await sb
    .from("staff_profiles")
    .select("*")
    .eq("id", sessionData.session.user.id)
    .single();

  if (error) throw new Error(error.message + " (code: " + error.code + ")");
  return data;
}

function redirectByRole(profile) {
  if (profile.role === "receptionist") {
    window.location.href = "receptionist.html";
  } else if (profile.role === "doctor") {
    window.location.href = "doctor.html";
  }
}

async function requireRole(expectedRole) {
  const profile = await getCurrentStaffProfile();
  if (!profile) {
    window.location.href = "index.html";
    return null;
  }
  if (profile.role !== expectedRole) {
    redirectByRole(profile);
    return null;
  }
  return profile;
}

async function signOut() {
  await sb.auth.signOut();
  window.location.href = "index.html";
}
