// ─────────────────────────────────────────────────────────────────────────────
// admin_auth.js — server-side admin login
//
// Why this exists: the admin password used to live in the frontend as
// VITE_ADMIN. Every VITE_ variable is baked into the public JavaScript bundle,
// so anyone could read it in their browser's dev tools and call admin routes
// (e.g. /api/admin/add-pro = free Pro access).
//
// Now the password only ever lives on the server (Railway env vars):
//   ADMIN_PASSWORD        what you type on the /admin page
//   ADMIN_SESSION_SECRET  long random string used to sign login sessions
//   ADMIN_KEY             (optional) for curl/scripts via the x-admin-key header
//
// Flow: the admin page POSTs the password to /api/admin/login. If it's right,
// the server returns a signed token that expires after SESSION_HOURS. The page
// sends it back as "Authorization: Bearer <token>" on admin requests, and
// requireAdmin checks the signature and expiry. No database needed.
// ─────────────────────────────────────────────────────────────────────────────

import crypto from "crypto";

const SESSION_HOURS = 12;
const MAX_ATTEMPTS = 5;                  // failed logins allowed per IP...
const ATTEMPT_WINDOW_MS = 15 * 60_000;   // ...in this window

const failedAttempts = new Map();        // ip -> { count, firstAt }

function secret() {
  return process.env.ADMIN_SESSION_SECRET || "";
}

// Compare two strings in constant time, so response timing can't leak how
// much of a guess was right. Hashing first makes both sides the same length.
export function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function sign(payload) {
  return crypto.createHmac("sha256", secret()).update(payload).digest("base64url");
}

export function createToken(now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ exp: now + SESSION_HOURS * 3600_000 })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

export function verifyToken(token, now = Date.now()) {
  if (!secret() || typeof token !== "string" || !token.includes(".")) return false;
  const [payload, sig] = token.split(".");
  if (!payload || !sig || !safeEqual(sig, sign(payload))) return false;
  try {
    const { exp } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof exp === "number" && exp > now;
  } catch {
    return false;
  }
}

function tooManyAttempts(ip, now = Date.now()) {
  const entry = failedAttempts.get(ip);
  if (!entry) return false;
  if (now - entry.firstAt > ATTEMPT_WINDOW_MS) {
    failedAttempts.delete(ip);
    return false;
  }
  return entry.count >= MAX_ATTEMPTS;
}

function recordFailure(ip, now = Date.now()) {
  const entry = failedAttempts.get(ip);
  if (!entry || now - entry.firstAt > ATTEMPT_WINDOW_MS) {
    failedAttempts.set(ip, { count: 1, firstAt: now });
  } else {
    entry.count++;
  }
}

// POST /api/admin/login  { "password": "..." }  ->  { token, expiresInHours }
export function loginHandler(req, res) {
  if (!process.env.ADMIN_PASSWORD || !secret()) {
    return res.status(503).json({ error: "Admin login is not configured on the server" });
  }
  const ip = req.ip;
  if (tooManyAttempts(ip)) {
    return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
  }
  const password = req.body?.password;
  if (typeof password !== "string" || !safeEqual(password, process.env.ADMIN_PASSWORD)) {
    recordFailure(ip);
    return res.status(401).json({ error: "Incorrect password" });
  }
  failedAttempts.delete(ip);
  res.json({ token: createToken(), expiresInHours: SESSION_HOURS });
}

// Express middleware: lets a request through only with a valid session token,
// or with the x-admin-key header matching ADMIN_KEY (for curl/scripts).
export function requireAdmin(req, res, next) {
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ") && verifyToken(auth.slice(7))) return next();

  const key = req.headers["x-admin-key"];
  if (process.env.ADMIN_KEY && typeof key === "string" && safeEqual(key, process.env.ADMIN_KEY)) {
    return next();
  }
  return res.status(403).json({ error: "Forbidden" });
}

// For tests only.
export function _resetAttempts() {
  failedAttempts.clear();
}
