async function getStaffProfile() {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) return null;
  const { data, error } = await sb
    .from("staff_profiles")
    .select("*")
    .eq("id", session.user.id)
    .single();
  if (error || !data) return null;
  return data;
}

async function requireRole(expectedRole) {
  const profile = await getStaffProfile();
  if (!profile) {
    window.location.href = "index.html";
    return null;
  }
  if (expectedRole && profile.role !== expectedRole) {
    window.location.href = profile.role === "doctor" ? "doctor.html" : "receptionist.html";
    return null;
  }
  return profile;
}

async function signInWithStaffId(staffId, password) {
  const email = `${staffId.trim().toLowerCase()}@xclinic.local`;
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw error;

  const { data: profile, error: pErr } = await sb
    .from("staff_profiles")
    .select("*")
    .eq("id", data.user.id)
    .single();
  if (pErr || !profile) {
    await sb.auth.signOut();
    throw new Error("Staff profile not found for this account.");
  }
  return profile;
}

async function signOut() {
  await sb.auth.signOut();
  window.location.href = "index.html";
}

async function changeOwnPassword(newPassword) {
  if (!newPassword || newPassword.length < 6) {
    throw new Error("Password must be at least 6 characters.");
  }
  const { error } = await sb.auth.updateUser({ password: newPassword });
  if (error) throw error;
}
