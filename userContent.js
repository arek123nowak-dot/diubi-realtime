const fs = require("fs");
const path = require("path");

// Same flat-JSON-file pattern as store.js/usage.js. One record per
// (userId, contentId) - the user's content library: what they've engaged
// with across sources, updated automatically whenever a phrase gets saved
// from something (see server.js's POST /api/phrases), never through a
// dedicated action. Deliberately minimal for now - no watch progress, no
// completion tracking, no accounts - just "what did I last learn from, and
// how much have I saved from it." Named (and kept separate from store.js's
// phrases) as `content`, not `history`, on purpose: this is meant to grow
// into the user's library of the world they're exploring with DIUBI, not a
// log of pages visited.
const DATA_DIR = path.join(__dirname, "data");
const CONTENT_FILE = path.join(DATA_DIR, "content.json");

function extractYouTubeVideoId(value) {
  if (!value) return null;
  if (/^[a-zA-Z0-9_-]{11}$/.test(value)) return value;
  const match = value.match(/(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
  return match ? match[1] : null;
}

// YouTube thumbnails are deterministic from the video ID, so they're always
// derivable server-side - a client-supplied thumbnail that never arrived
// (e.g. a phrase saved before the player reported its metadata) no longer
// has to mean a permanently blank thumbnail in Moj swiat.
function deriveYouTubeThumbnail(source, contentId, url) {
  if (source !== "youtube") return "";
  const videoId = extractYouTubeVideoId(contentId) || extractYouTubeVideoId(url);
  return videoId ? `https://img.youtube.com/vi/${videoId}/mqdefault.jpg` : "";
}

function ensureStore() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(CONTENT_FILE)) fs.writeFileSync(CONTENT_FILE, "{}");
}

function readAll() {
  ensureStore();
  return JSON.parse(fs.readFileSync(CONTENT_FILE, "utf8"));
}

function writeAll(data) {
  fs.writeFileSync(CONTENT_FILE, JSON.stringify(data, null, 2));
}

function listContent(userId) {
  const all = readAll();
  // The saved transcript (see appendTranscriptRows) can get long - strip it
  // out of the library listing, which only needs title/thumbnail/counts;
  // fetched separately (getContentTranscript) only when actually resuming.
  return Object.values(all[userId] || {})
    .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
    .map(({ transcript, ...rest }) => ({
      // Self-heals records saved before deriveYouTubeThumbnail existed -
      // otherwise a record's blank thumbnail only gets backfilled the next
      // time a phrase is saved (or a transcript flushed) for it, which may
      // never happen again for something already fully learned from.
      ...rest,
      thumbnail: rest.thumbnail || deriveYouTubeThumbnail(rest.source, rest.contentId, rest.url),
    }));
}

// A long video's worth of lines, generous but bounded - keeps one very long
// or frequently-resumed video from growing content.json without limit.
const MAX_TRANSCRIPT_ROWS = 4000;

/** Creates/refreshes a content record's basic metadata WITHOUT bumping
 * savedPhrasesCount - unlike upsertContent, this runs the moment a live
 * session starts transcribing something, which can happen long before (or
 * without) the user ever saving a phrase from it, so there's somewhere for
 * appendTranscriptRows below to attach rows to. */
function ensureContent(userId, { contentId, source, url, title, thumbnail }) {
  if (!contentId) return;
  const all = readAll();
  if (!all[userId]) all[userId] = {};
  const existing = all[userId][contentId];
  const resolvedSource = source || existing?.source || "";
  const resolvedUrl = url || existing?.url || "";
  all[userId][contentId] = {
    contentId,
    source: resolvedSource,
    url: resolvedUrl,
    title: title || existing?.title || "",
    thumbnail: thumbnail || existing?.thumbnail || deriveYouTubeThumbnail(resolvedSource, contentId, resolvedUrl),
    lastOpenedAt: Date.now(),
    savedPhrasesCount: existing?.savedPhrasesCount || 0,
    transcript: existing?.transcript || [],
  };
  writeAll(all);
}

/** Appends newly-heard lines ({text, translation, elapsedMs}) to a content's
 * saved transcript, so reopening the same video later (see
 * getContentTranscript) can resume from where the user left off instead of
 * re-transcribing - and re-paying OpenAI for - everything from the start. */
function appendTranscriptRows(userId, contentId, newRows) {
  if (!contentId || !Array.isArray(newRows) || !newRows.length) return;
  const all = readAll();
  if (!all[userId]) all[userId] = {};
  if (!all[userId][contentId]) return; // ensureContent() should always run first
  const existing = all[userId][contentId];
  existing.transcript = [...(existing.transcript || []), ...newRows].slice(-MAX_TRANSCRIPT_ROWS);
  existing.lastOpenedAt = Date.now();
  writeAll(all);
}

function getContentTranscript(userId, contentId) {
  const all = readAll();
  return all[userId]?.[contentId]?.transcript || [];
}

/** Creates or refreshes one content record for `userId`, bumping its saved-
 * phrase count. Later fields (title/thumbnail) fill in gaps rather than
 * overwrite with blanks, in case a later save for the same content arrives
 * with less metadata than the first one did. Preserves `transcript` (NOT
 * reset to [] here) - this used to rebuild the record without carrying it
 * over, so saving any phrase during a session silently wiped out whatever
 * resumable transcript appendTranscriptRows had already saved for it. */
function upsertContent(userId, { contentId, source, url, title, thumbnail }) {
  if (!contentId) return;
  const all = readAll();
  if (!all[userId]) all[userId] = {};
  const existing = all[userId][contentId];
  const resolvedSource = source || existing?.source || "";
  const resolvedUrl = url || existing?.url || "";
  all[userId][contentId] = {
    contentId,
    source: resolvedSource,
    url: resolvedUrl,
    title: title || existing?.title || "",
    thumbnail: thumbnail || existing?.thumbnail || deriveYouTubeThumbnail(resolvedSource, contentId, resolvedUrl),
    lastOpenedAt: Date.now(),
    savedPhrasesCount: (existing?.savedPhrasesCount || 0) + 1,
    transcript: existing?.transcript || [],
  };
  writeAll(all);
}

/** Removes one content record (and its saved transcript) entirely - the
 * user explicitly asking to drop something added by mistake, or that they
 * just don't want cluttering Moj swiat anymore. Unlike deletePhrase, this
 * has no separate clip file to clean up - transcript rows never had audio
 * attached, only text. */
function deleteContent(userId, contentId) {
  const all = readAll();
  if (!all[userId] || !all[userId][contentId]) return false;
  delete all[userId][contentId];
  writeAll(all);
  return true;
}

/** Merges all of `fromUserId`'s content records into `toUserId` - used when
 * logging in on a device that already has its own anonymous history (see
 * server.js's /api/auth/login), so switching to a durable account doesn't
 * silently abandon what that device had already saved. On a contentId
 * collision (the same video saved under both ids), keeps whichever record
 * has more saved phrases, breaking ties by whichever was opened more
 * recently - deliberately never drops one outright, since getting the
 * "richer" side wrong is a far smaller loss than discarding real history. */
function reassignUserId(fromUserId, toUserId) {
  const all = readAll();
  const source = all[fromUserId];
  if (!source || !Object.keys(source).length) return 0;
  if (!all[toUserId]) all[toUserId] = {};
  const target = all[toUserId];
  let moved = 0;
  for (const [contentId, record] of Object.entries(source)) {
    const existing = target[contentId];
    const recordWins =
      !existing ||
      record.savedPhrasesCount > existing.savedPhrasesCount ||
      (record.savedPhrasesCount === existing.savedPhrasesCount && record.lastOpenedAt > existing.lastOpenedAt);
    if (recordWins) target[contentId] = record;
    moved++;
  }
  delete all[fromUserId];
  writeAll(all);
  return moved;
}

module.exports = {
  listContent,
  upsertContent,
  ensureContent,
  appendTranscriptRows,
  getContentTranscript,
  deleteContent,
  reassignUserId,
};
