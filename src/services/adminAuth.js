// Admin session helpers.
//
// The admin password is NOT in the frontend anymore (it used to be VITE_ADMIN,
// which Vite bakes into the public JavaScript bundle). The password is sent to
// the scanner, which checks it on the server and returns a session token that
// expires. Only that token is kept in this browser tab.

const SCANNER_URL = import.meta.env.VITE_SCANNER_URL || "http://localhost:3001";
const TOKEN_KEY = "alertgods_admin_token";

export function getAdminToken() {
  try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
}

export function clearAdminToken() {
  try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
}

// Sends the password to the server. Resolves on success, throws with a
// readable message on failure.
export async function adminLogin(password) {
  let res;
  try {
    res = await fetch(`${SCANNER_URL}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
  } catch {
    throw new Error("Can't reach the scanner. Is it running?");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.token) throw new Error(data.error || `Login failed (${res.status})`);
  try { sessionStorage.setItem(TOKEN_KEY, data.token); } catch { /* ignore */ }
}

// True if this tab holds a token the server still accepts.
export async function checkAdminSession() {
  const token = getAdminToken();
  if (!token) return false;
  try {
    const res = await fetch(`${SCANNER_URL}/api/admin/check`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) clearAdminToken();
    return res.ok;
  } catch {
    return false;
  }
}

// fetch() for admin routes: adds the session token automatically.
export function adminFetch(pathname, options = {}) {
  return fetch(`${SCANNER_URL}${pathname}`, {
    ...options,
    headers: { ...(options.headers || {}), Authorization: `Bearer ${getAdminToken() || ""}` },
  });
}
