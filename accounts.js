const fs = require("fs");
const path = require("path");
const crypto = require("node:crypto");

// Same flat-JSON-file approach as the rest of this project. Accounts don't
// replace the anonymous userId every other module already keys everything
// by (phrases, content, preferences, srs, usage) - they just give one a
// durable email+password handle, the same way pairing.js gives one a
// short-lived code. Logging in on a new device returns the account's
// userId and, via reassignUserId (see server.js's /api/auth/login), merges
// whatever that device already saved anonymously into it - the exact same
// mechanism pairing already uses, not a second one.
const DATA_DIR = path.join(__dirname, "data");
const ACCOUNTS_FILE = path.join(DATA_DIR, "accounts.json");
const SESSIONS_FILE = path.join(DATA_DIR, "sessions.json");

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function ensureStore(file, emptyContent) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, emptyContent);
}

function readJson(file, emptyContent) {
  ensureStore(file, emptyContent);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

// scrypt (Node built-in, no extra dependency) with a random per-account
// salt - same security property as bcrypt for this purpose, without adding
// a native-compiled package to the Docker build.
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

/** Creates a new account tied to `userId` - the device's own existing
 * anonymous id. Fails if the email is already registered (one account per
 * email) or if that userId already has a different account (one account
 * per anonymous id too, so a signup can't silently orphan an earlier one). */
function createAccount(email, password, userId) {
  const key = normalizeEmail(email);
  const accounts = readJson(ACCOUNTS_FILE, "{}");
  if (accounts[key]) return { error: "email_taken" };
  if (Object.values(accounts).some((a) => a.userId === userId)) return { error: "already_has_account" };
  const salt = crypto.randomBytes(16).toString("hex");
  // "free" until something actually sets it to "pro" - see setPlan, called
  // today only by scripts/set-plan.js (manual, while there's no Stripe
  // integration yet to call it from a webhook instead).
  const account = { email: key, userId, salt, passwordHash: hashPassword(password, salt), plan: "free", createdAt: Date.now() };
  accounts[key] = account;
  writeJson(ACCOUNTS_FILE, accounts);
  return { account };
}

/** Returns the matching account on correct credentials, null otherwise.
 * timingSafeEqual avoids leaking whether the email exists via how fast a
 * wrong password gets rejected. */
function verifyLogin(email, password) {
  const key = normalizeEmail(email);
  const accounts = readJson(ACCOUNTS_FILE, "{}");
  const account = accounts[key];
  if (!account) return null;
  const candidate = Buffer.from(hashPassword(password, account.salt), "hex");
  const actual = Buffer.from(account.passwordHash, "hex");
  if (candidate.length !== actual.length || !crypto.timingSafeEqual(candidate, actual)) return null;
  return account;
}

function findAccountByUserId(userId) {
  const accounts = readJson(ACCOUNTS_FILE, "{}");
  return Object.values(accounts).find((a) => a.userId === userId) || null;
}

// No account at all (anonymous, never signed up) is "free" by definition -
// there's nothing to upgrade without a durable identity to attach a plan to,
// so an anonymous user can never be "pro".
function getPlan(userId) {
  return findAccountByUserId(userId)?.plan || "free";
}

/** Sets an account's plan - the only thing today that can move someone off
 * "free" (see scripts/set-plan.js), until a real Stripe webhook exists to
 * call this instead. Looks the account up by userId, not email, since
 * that's what every caller already has on hand. */
function setPlan(userId, plan) {
  if (plan !== "free" && plan !== "pro") throw new Error(`Nieznany plan: ${plan}`);
  const accounts = readJson(ACCOUNTS_FILE, "{}");
  const key = Object.keys(accounts).find((k) => accounts[k].userId === userId);
  if (!key) return false;
  accounts[key].plan = plan;
  writeJson(ACCOUNTS_FILE, accounts);
  return true;
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  const sessions = readJson(SESSIONS_FILE, "{}");
  sessions[token] = { userId, createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS };
  writeJson(SESSIONS_FILE, sessions);
  return token;
}

function deleteSession(token) {
  const sessions = readJson(SESSIONS_FILE, "{}");
  if (!sessions[token]) return false;
  delete sessions[token];
  writeJson(SESSIONS_FILE, sessions);
  return true;
}

/** Returns {userId} for a live, unexpired token, null otherwise - also
 * sweeps the expired entry out so a stale session doesn't keep accumulating
 * forever. Nothing calls this yet to actually gate a route (see server.js's
 * resolveSession middleware) - it only attaches req.authenticatedUserId for
 * now, logged but not enforced, so existing web/Android/extension clients
 * that don't send a token keep working unchanged until a later pass
 * migrates every route off the client-supplied userId. */
function getSession(token) {
  const sessions = readJson(SESSIONS_FILE, "{}");
  const session = sessions[token];
  if (!session) return null;
  if (session.expiresAt < Date.now()) {
    delete sessions[token];
    writeJson(SESSIONS_FILE, sessions);
    return null;
  }
  return session;
}

/** Same as setPlan, but looked up by email - what scripts/set-plan.js has on
 * hand, since that's run by a human who knows the user's email, not their
 * internal anonymous userId. Returns "not_found", "bad_plan", or true. */
function setPlanByEmail(email, plan) {
  if (plan !== "free" && plan !== "pro") return "bad_plan";
  const key = normalizeEmail(email);
  const accounts = readJson(ACCOUNTS_FILE, "{}");
  if (!accounts[key]) return "not_found";
  accounts[key].plan = plan;
  writeJson(ACCOUNTS_FILE, accounts);
  return true;
}

module.exports = {
  createAccount,
  verifyLogin,
  findAccountByUserId,
  createSession,
  getSession,
  deleteSession,
  getPlan,
  setPlan,
  setPlanByEmail,
};
