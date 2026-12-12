const fs = require("fs");
const path = require("path");
const crypto = require("node:crypto");

// Same flat-JSON-file approach as the rest of this project. A pairing code
// is a short-lived bridge between the two anonymous ids DIUBI hands out
// today - localStorage's diubi_user_id (web/Android, shared since they're
// the same origin) and the extension's own diubiUserId (chrome.storage.
// local, a separate context with no link to the other one). One side shows
// a code, the other side enters it, and store.js's reassignUserId() does
// the actual merge - this file only tracks the codes themselves.
const DATA_DIR = path.join(__dirname, "data");
const PAIRING_FILE = path.join(DATA_DIR, "pairingCodes.json");

const CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes - long enough to type a 6-digit code, short enough that a stale code lying around isn't a real risk

function ensureStore() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(PAIRING_FILE)) fs.writeFileSync(PAIRING_FILE, "[]");
}

function readAll() {
  ensureStore();
  return JSON.parse(fs.readFileSync(PAIRING_FILE, "utf8"));
}

function writeAll(codes) {
  fs.writeFileSync(PAIRING_FILE, JSON.stringify(codes, null, 2));
}

function generateCode() {
  // 6 digits, zero-padded - crypto.randomInt avoids Math.random()'s bias/
  // predictability for something that's effectively a short-lived password.
  return String(crypto.randomInt(0, 1000000)).padStart(6, "0");
}

/** Creates a fresh code tied to `userId` - any of that user's unused,
 * unexpired codes are dropped first, so showing the pairing screen twice
 * never leaves two simultaneously-valid codes around. */
function createPairingCode(userId) {
  const now = Date.now();
  let codes = readAll().filter((c) => c.userId !== userId && c.expiresAt > now);
  const code = generateCode();
  codes.push({ code, userId, createdAt: now, expiresAt: now + CODE_TTL_MS, used: false });
  writeAll(codes);
  return { code, expiresAt: now + CODE_TTL_MS };
}

/** Validates and one-time-consumes a code; returns the userId it was
 * created for, or null if the code doesn't exist, already got used, or
 * expired. Also sweeps out expired codes while it's at it - no separate
 * cleanup job needed at this volume. */
function consumePairingCode(code) {
  const now = Date.now();
  const codes = readAll().filter((c) => c.expiresAt > now);
  const match = codes.find((c) => c.code === code && !c.used);
  if (!match) {
    writeAll(codes);
    return null;
  }
  match.used = true;
  writeAll(codes);
  return match.userId;
}

module.exports = { createPairingCode, consumePairingCode };
