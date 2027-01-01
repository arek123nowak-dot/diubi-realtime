require("dotenv").config();

const crypto = require("node:crypto");
const express = require("express");
const http = require("http");
const { WebSocketServer, WebSocket } = require("ws");
const { listPhrases, addPhrase, updatePhrase, deletePhrase, reassignUserId } = require("./store");
const { getUsageMinutes, addUsageMs } = require("./usage");
const { logAttempt, getTodayStats } = require("./trainingLog");
const { CLIPS_DIR, saveClip, deleteClip, pcm16ToWav } = require("./clips");
const {
  listContent,
  upsertContent,
  ensureContent,
  appendTranscriptRows,
  getContentTranscript,
  deleteContent,
  reassignUserId: reassignContentUserId,
} = require("./userContent");
const { getPreferences, savePreferences } = require("./preferences");
const { logEvent } = require("./analytics");
const { ensureSrs, applySrsRating, isDueOrNew } = require("./srs");
const { createPairingCode, consumePairingCode } = require("./pairing");
const { createAccount, verifyLogin, findAccountByUserId, createSession, getSession, deleteSession, getPlan } = require("./accounts");
const rateLimit = require("express-rate-limit");
const { getYouTubeCaptions } = require("./youtubeCaptions");
const { searchYouTube, isConfigured: youtubeSearchConfigured } = require("./youtubeSearch");

// Looked up by sessionId when a "Zapamietaj" click needs that segment's
// audio clip — a REST request is stateless, so this is how POST
// /api/phrases finds its way back to the right live TranscriptionSession
// (and the right one specifically: segmentId alone isn't globally unique
// across concurrent sessions, only within one).
const activeSessionsById = new Map();

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const DEFAULT_TARGET_LANG = process.env.TARGET_LANG || "pl";
const DEFAULT_SOURCE_LANG = process.env.SOURCE_LANG || ""; // empty = auto-detect
const TRANSLATION_MODEL = process.env.TRANSLATION_MODEL || "gpt-4o-mini";
const TRANSCRIBE_MODEL = process.env.TRANSCRIBE_MODEL || "gpt-4o-transcribe";
// Voice-assistant replies (see POST /api/assistant/command) are spoken back
// with OpenAI TTS for now - swapping to ElevenLabs later (pending the
// startup-grant application) only ever touches synthesizeSpeech() below.
const TTS_MODEL = process.env.TTS_MODEL || "gpt-4o-mini-tts";
const TTS_VOICE = process.env.TTS_VOICE || "alloy";
const TARGET_SAMPLE_RATE = 24000; // GA API requires >= 24000; must match public/app.js
// How many freshly-generated, not-yet-attempted Trening exercises pile up
// before the live listening session gets one soft "your training is
// ready" banner - see notifyTrainingReadyIfDue(). Low enough that a
// focused listener sees it within a session, high enough it doesn't fire
// after every single "Zapamietaj" click.
const TRAINING_READY_THRESHOLD = 3;
const PORT = process.env.PORT || 3000;
// How many trailing words of the previous item's transcript the overlap-
// dedup comparison considers - generous for ~1s of speech at any
// reasonable pace (OVERLAP_MS, in TranscriptionSession.start()), without
// scanning the whole transcript on every delta.
const OVERLAP_MAX_WORDS = 10;

// TEMPORARY diagnostic (A/B test, off by default): when enabled, every
// completed sentence's audio clip - the exact same PCM window already built
// in captureClip() for Zapamietaj - is ALSO sent, fire-and-forget, as a
// single non-streaming request to OpenAI's standard (non-Realtime)
// transcription endpoint, purely for side-by-side comparison in the logs.
// Never awaited and always wrapped in try/catch, so a failure or slow
// response here cannot affect the live Realtime pipeline, its timing, the
// transcript shown to the user, or anything else in production. Remove
// once the A/B question is answered.
const AB_TEST_BATCH_TRANSCRIBE = process.env.AB_TEST_BATCH_TRANSCRIBE === "1";

// Per-device (anonymous userId, same one used for the notebook) and
// server-wide daily listening caps — the only realistic way to stop a
// public link from accidentally running up a large OpenAI bill before real
// accounts/billing exist. Not hardened against someone deliberately
// clearing their browser storage to reset their own counter - that's an
// acceptable gap for a friends-and-testers rollout, not a public launch.
// `env || default` would silently discard a deliberately-set 0 (falsy in
// JS) - matters here since 0 is a legitimate "pause everyone" value.
function envNumber(name, fallback) {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) ? parsed : fallback;
}
// MAX_USER_MINUTES_PER_DAY is now specifically the "free" plan's daily cap -
// the env var name stayed the same so an already-deployed .env keeps working
// unchanged; it just means "free" now that there's a second tier. No Stripe
// integration yet (blocked on Arek getting an account - see task #36/#37),
// so "pro" today only exists via scripts/set-plan.js run by hand; the limit
// check below is what will make a real subscription mean something the
// moment billing exists, without touching this file again.
const MAX_USER_MINUTES_PER_DAY = envNumber("MAX_USER_MINUTES_PER_DAY", 30);
const PRO_USER_MINUTES_PER_DAY = envNumber("PRO_USER_MINUTES_PER_DAY", 300);
const MAX_GLOBAL_MINUTES_PER_DAY = envNumber("MAX_GLOBAL_MINUTES_PER_DAY", 300);

function dailyLimitForUser(userId) {
  return getPlan(userId) === "pro" ? PRO_USER_MINUTES_PER_DAY : MAX_USER_MINUTES_PER_DAY;
}

// TEMPORARY, for the [USAGE] cost measurement only — public pricing as of
// this writing (not re-verified against the official OpenAI cennik from
// this environment, since openai.com/platform.openai.com are blocked here).
// Update these two $/1M rates if OpenAI changes pricing; the session summary
// below computes an exact dollar figure from them + the real token counts.
const PRICING_USD_PER_1M = {
  asrAudioIn: 6.0, // gpt-4o-transcribe, audio input tokens
  asrTextOut: 10.0, // gpt-4o-transcribe, transcript output tokens
  translateIn: 0.15, // gpt-4o-mini, input tokens
  translateOut: 0.6, // gpt-4o-mini, output tokens
};

const app = express();
// Needed for express-rate-limit (and anything else reading req.ip) to see
// the real client address instead of Caddy's - without this every request
// behind the reverse proxy looks like it comes from the same internal IP,
// which would rate-limit everyone as one caller.
app.set("trust proxy", 1);
// Explicit routes, registered before express.static below so they win over
// its default "serve index.html at /" behavior. Landing page at / (public-
// facing marketing, onboarding) is a separate file from the actual app at
// /app (unchanged since before this split) - no files moved, so every other
// existing reference (app.js, logo.png, favicon.png, relative paths inside
// index.html) keeps working exactly as before. See MainActivity.kt for the
// matching Android-side fix (always loads {server}/app, not bare {server}).
app.get("/", (req, res) => res.sendFile("landing.html", { root: "public" }));
app.get("/app", (req, res) => res.sendFile("index.html", { root: "public" }));
app.use(express.static("public"));
app.use("/clips", express.static(CLIPS_DIR));
// Default 100kb is too small for a base64-encoded pronunciation-practice
// recording (POST /api/pronunciation/:id/attempt) - a few seconds of
// webm/opus audio comfortably fits under this, everything else on this
// server sends much smaller JSON bodies anyway.
app.use(express.json({ limit: "5mb" }));

// The Chrome extension's content script calls these endpoints from whatever
// page it's injected into (YouTube, Spotify, ...) — a different origin than
// this backend, so it needs CORS even though the web app itself (same
// origin) doesn't. Scoped to /api/* only; the WebSocket stream and static
// files don't go through this.
app.use("/api", (req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
  // Authorization added alongside Content-Type now so a future client that
  // starts sending its session token cross-origin (the extension) isn't
  // silently blocked by the browser's own CORS preflight - nothing reads
  // this header from a request yet (see resolveSession below), so adding
  // it here is a no-op until a client actually sends it.
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// Foundation for session-based auth - see task #44/the commercial-readiness
// audit. Two distinct things happen here, with very different risk:
//
// 1. SAFE AND ALWAYS ON: when a request carries a valid token, its userId
//    silently REPLACES whatever userId the request claimed in body/query,
//    in place, before any route handler runs. Every existing route still
//    reads req.body.userId/req.query.userId exactly as it always has - none
//    of their 24 call sites needed to change - but a logged-in client can
//    no longer actually operate as anyone but itself, no matter what
//    userId it sends. This alone closes the "guess someone else's id"
//    attack for every authenticated request, and can never break an
//    anonymous/legacy request, since it only ever touches a request that
//    already carries a valid token - something no real client sent in
//    production before this session's work.
//
// 2. OFF BY DEFAULT, behind ENFORCE_AUTH: actually REQUIRING a valid token
//    (rejecting anonymous requests outright) is the real flag-gated,
//    reversible step - not enabled until web, Android and the extension
//    have all been confirmed sending one. Still only logs for now.
const ENFORCE_AUTH = process.env.ENFORCE_AUTH === "1";
app.use("/api", (req, res, next) => {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
  if (token) {
    const session = getSession(token);
    if (session) {
      req.authenticatedUserId = session.userId;
      const claimedUserId = req.body?.userId || req.query?.userId;
      if (claimedUserId && claimedUserId !== session.userId) {
        console.warn(
          `[AUTH] ${req.method} ${req.path}: token belongs to userId=${session.userId} but request claims userId=${claimedUserId} - overriding to the token's real owner`
        );
      }
      if (req.body && typeof req.body === "object" && "userId" in req.body) req.body.userId = session.userId;
      // req.query can't be mutated directly - Express 5 re-parses it fresh
      // from req.url on every access instead of caching the object, so a
      // mutation here would silently vanish by the time a route handler
      // reads req.query.userId (confirmed: this was the actual bug the
      // first version of this override shipped with). Rewriting req.url
      // itself is what actually sticks.
      if (req.query && "userId" in req.query) {
        const rewritten = new URL(req.url, "http://localhost");
        rewritten.searchParams.set("userId", session.userId);
        req.url = rewritten.pathname + rewritten.search;
      }
    } else {
      console.warn(`[AUTH] ${req.method} ${req.path}: bearer token sent but invalid/expired`);
    }
  } else if (ENFORCE_AUTH) {
    console.warn(`[AUTH] ${req.method} ${req.path}: ENFORCE_AUTH is on but no token was sent (not yet rejecting)`);
  }
  next();
});

const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Zbyt wiele prob. Sprobuj ponownie za kilkanascie minut." },
});

app.post("/api/explain", async (req, res) => {
  const { phrase, contextSentence, sourceLang, targetLang } = req.body || {};
  if (!phrase || typeof phrase !== "string" || !phrase.trim()) {
    return res.status(400).json({ error: "Brak frazy do wyjasnienia." });
  }
  try {
    const explanation = await explainPhrase(
      phrase.trim(),
      contextSentence || "",
      sourceLang || "",
      targetLang || DEFAULT_TARGET_LANG
    );
    res.json(explanation);
  } catch (err) {
    console.error("[explain] error:", err.message);
    res.status(502).json({ error: "Nie udalo sie wygenerowac wyjasnienia. Sprobuj ponownie." });
  }
});

// Attaches a computed `srs` field for phrases that don't have one yet
// (old data, from before the SRS field existed) - read-only here, not
// persisted; it's written to disk the first time the phrase is actually
// rated, in POST /api/training/:id/attempt below.
function withSrs(phrase) {
  return { ...phrase, srs: ensureSrs(phrase) };
}

app.get("/api/phrases", (req, res) => {
  const userId = req.query.userId;
  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak userId." });
  }
  // A saved phrase only stores contentId, not the material's title/
  // thumbnail (those live on the content record - see POST /api/phrases'
  // upsertContent call) - join them in here so Pamietnik can show which
  // material a phrase came from instead of just a generic sourceLabel.
  const contentById = new Map(listContent(userId).map((c) => [c.contentId, c]));
  res.json(
    listPhrases(userId).map((p) => {
      const content = p.contentId ? contentById.get(p.contentId) : null;
      return {
        ...withSrs(p),
        contentTitle: content?.title || "",
        contentThumbnail: content?.thumbnail || "",
      };
    })
  );
});

app.post("/api/phrases", (req, res) => {
  const {
    userId,
    phrase,
    sourceLang,
    translation,
    targetLang,
    contextSentence,
    sentenceTranslation,
    meaning,
    example,
    exampleTranslation,
    pronunciation,
    sourceLabel,
    sourceUrl,
    sessionId,
    segmentId,
    contentId,
    contentSource,
    contentUrl,
    contentTitle,
    contentThumbnail,
    sourceTimestampSec,
    lowConfidence: clientLowConfidence,
  } = req.body || {};
  if (!userId || !phrase || !translation) {
    return res.status(400).json({ error: "Brak wymaganych pol (userId, phrase, translation)." });
  }

  const id = crypto.randomUUID();

  // The audio clip (if any) was already extracted back when the sentence
  // was transcribed — see captureClip() — because by now the live rolling
  // buffer it came from has long since moved on. This just looks up what
  // was captured then and, if present, writes it out as this phrase's clip.
  const session = sessionId ? activeSessionsById.get(sessionId) : null;
  const clip = session && segmentId != null ? session.segmentClips.get(segmentId) : null;
  // See checkSentenceConfidence() - prefer the server's own record, but a
  // long-finished session can have aged it out of segmentConfidence (or the
  // async check simply hadn't resolved yet when the user clicked
  // Zapamietaj); the client already received the same transcript_confidence
  // message live and echoes it back as a fallback rather than the save
  // silently losing the flag.
  const lowConfidence =
    session && segmentId != null && session.segmentConfidence.has(segmentId)
      ? session.segmentConfidence.get(segmentId)
      : Boolean(clientLowConfidence);
  console.log(
    `[SAVE PHRASE] phrase="${phrase}" sentence="${contextSentence || ""}" ` +
      `sessionFound=${Boolean(session)} segmentId=${segmentId} ` +
      `bufferAvailable=${clip?.bufferAvailable ?? false} clipDurationMs=${(clip?.clipDurationMs ?? 0).toFixed?.(0) ?? 0}`
  );
  if (clip) saveClip(id, clip.buffer, TARGET_SAMPLE_RATE);

  const saved = addPhrase({
    id,
    userId,
    phrase,
    sourceLang: sourceLang || "",
    translation,
    targetLang: targetLang || DEFAULT_TARGET_LANG,
    contextSentence: contextSentence || "",
    sentenceTranslation: sentenceTranslation || "",
    meaning: meaning || "",
    example: example || "",
    exampleTranslation: exampleTranslation || "",
    pronunciation: pronunciation || "",
    sourceLabel: sourceLabel || "",
    sourceUrl: sourceUrl || "",
    contentId: contentId || "",
    // Only meaningful when there's no audio clip (captions-sync mode has no
    // live audio to snip from) - lets the saved phrase still link back to
    // the exact moment in the source video instead of nothing at all.
    sourceTimestampSec: typeof sourceTimestampSec === "number" ? sourceTimestampSec : null,
    hasClip: Boolean(clip),
    lowConfidence,
    capturedAt: Date.now(),
  });

  // Automatic, not a separate "add to history" action anywhere in the UI —
  // whatever content a saved phrase came from is, by definition, something
  // worth remembering as "recently learned from".
  if (contentId) {
    upsertContent(userId, {
      contentId,
      source: contentSource,
      url: contentUrl,
      title: contentTitle,
      thumbnail: contentThumbnail,
    });
  }

  res.status(201).json(saved);

  // Trening: turn this phrase into one fill-in-the-blank exercise in the
  // background - never on the save response's critical path. Skipped for
  // low-confidence transcriptions (see checkSentenceConfidence) and when
  // there's no captured sentence to blank out, per the "don't build
  // exercises on data we don't trust" rule from the product brief.
  if (!lowConfidence && contextSentence) {
    generateExercise(phrase, contextSentence, translation, saved.targetLang, saved.sourceLang)
      .then((exercise) => {
        const updated = updatePhrase(userId, id, {
          exercise,
          exerciseStatus: "ready",
          trainingStats: { attempts: 0, correct: 0, correctStreak: 0, mastered: false, lastResult: null, lastAttemptAt: null },
        });
        if (updated) notifyTrainingReadyIfDue(userId, session);
      })
      .catch((err) => {
        console.error(`[TRENING] exercise generation failed for phrase="${phrase}": ${err.message}`);
        updatePhrase(userId, id, { exerciseStatus: "skipped" });
      });
  }
});

/**
 * Lists this user's Trening-ready phrases (fill-in-the-blank exercise
 * already generated) for the client to build a session queue from -
 * both freshly-generated ones and ones due for review.
 */
app.get("/api/training", (req, res) => {
  const userId = req.query.userId;
  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak userId." });
  }
  res.json(
    listPhrases(userId)
      .filter((p) => p.exerciseStatus === "ready" && p.exercise)
      .map(withSrs)
  );
});

/**
 * Records one answered Trening question: updates that phrase's own
 * mastery state (two correct recalls in a row = mastered - see the
 * "punkty za wiedze, nie za klikanie" rule) and today's running tally.
 */
app.post("/api/training/:id/attempt", (req, res) => {
  const { userId, correct, answerText, rating } = req.body || {};
  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak userId." });
  }
  const phrase = listPhrases(userId).find((p) => p.id === req.params.id);
  if (!phrase) return res.status(404).json({ error: "Nie znaleziono." });

  // Three shapes: the existing multiple-choice path already knows the
  // answer client-side (the options came from us) and just reports it;
  // the production-check path (free-typed text, see
  // GET /api/training/:id/production) can't be trusted client-side, so
  // the server grades it itself against the phrase and the model's own
  // accepted variants; Powtorka's self-assessment (see srs.js) has no
  // objectively-right answer at all, so it reports a rating directly.
  let isCorrect;
  let srsRating;
  if (typeof rating === "string") {
    if (!["forgot", "hard", "good"].includes(rating)) {
      return res.status(400).json({ error: "Nieprawidlowy rating." });
    }
    srsRating = rating;
    isCorrect = rating !== "forgot";
  } else if (typeof answerText === "string") {
    const candidates = [phrase.phrase, ...(phrase.productionCheck?.acceptableAnswers || [])];
    isCorrect = candidates.some((c) => answerMatches(c, answerText));
    srsRating = isCorrect ? "good" : "forgot";
  } else if (typeof correct === "boolean") {
    isCorrect = correct;
    srsRating = isCorrect ? "good" : "forgot";
  } else {
    return res.status(400).json({ error: "Brak correct, answerText lub rating." });
  }

  const prev = phrase.trainingStats || { attempts: 0, correct: 0, correctStreak: 0, mastered: false };
  const correctStreak = isCorrect ? (prev.correctStreak || 0) + 1 : 0;
  const trainingStats = {
    attempts: prev.attempts + 1,
    correct: prev.correct + (isCorrect ? 1 : 0),
    correctStreak,
    mastered: prev.mastered || correctStreak >= 2,
    lastResult: isCorrect ? "correct" : "incorrect",
    lastAttemptAt: Date.now(),
  };
  const srs = applySrsRating(ensureSrs(phrase), srsRating);
  const updated = updatePhrase(userId, req.params.id, { trainingStats, srs });
  logAttempt(userId, isCorrect);
  res.json({ correct: isCorrect, trainingStats: updated.trainingStats, srs: updated.srs });
});

/**
 * The production-check question for a phrase one correct recall away from
 * mastery (see POST /api/training/:id/attempt) - a brand-new sentence the
 * user never heard, with the phrase blanked out, typed in freely rather
 * than picked from options. Generated lazily and cached on the phrase
 * (not pre-built for every saved phrase up front) since it only matters
 * for the handful of phrases actually close to mastered at any time.
 */
app.get("/api/training/:id/production", async (req, res) => {
  const userId = req.query.userId;
  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak userId." });
  }
  const phrase = listPhrases(userId).find((p) => p.id === req.params.id);
  if (!phrase) return res.status(404).json({ error: "Nie znaleziono." });

  // Also requires sentenceTranslation to already be cached, not just
  // blankedSentence - a phrase whose production check was generated before
  // that field existed would otherwise keep serving the old no-hint
  // version forever (confirmed as a real complaint, not hypothetical: the
  // same "old saved data doesn't get a later prompt fix" pattern as the
  // earlier translation-scoping bug). Falling through regenerates it once,
  // self-healing on the next request for that phrase.
  if (phrase.productionCheck?.blankedSentence && phrase.productionCheck?.sentenceTranslation) {
    return res.json({
      blankedSentence: phrase.productionCheck.blankedSentence,
      sentenceTranslation: phrase.productionCheck.sentenceTranslation,
    });
  }

  try {
    const productionCheck = await generateProductionCheck(
      phrase.phrase,
      phrase.translation,
      phrase.targetLang,
      phrase.sourceLang,
      phrase.contextSentence
    );
    updatePhrase(userId, req.params.id, { productionCheck });
    res.json({ blankedSentence: productionCheck.blankedSentence, sentenceTranslation: productionCheck.sentenceTranslation });
  } catch (err) {
    console.error(`[TRENING] production check failed for phrase="${phrase.phrase}": ${err.message}`);
    res.status(502).json({ error: "Nie udalo sie przygotowac pytania." });
  }
});

/**
 * Powtorka's "what does this mean" quiz (see generateMeaningOptions) -
 * works on any saved phrase, not just Trening-ready ones (Powtorka pulls
 * from the full set via GET /api/phrases). Generated lazily and cached on
 * the phrase the first time it's actually needed, same pattern as
 * productionCheck above.
 */
app.get("/api/phrases/:id/meaning-options", async (req, res) => {
  const userId = req.query.userId;
  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak userId." });
  }
  const phrase = listPhrases(userId).find((p) => p.id === req.params.id);
  if (!phrase) return res.status(404).json({ error: "Nie znaleziono." });

  if (phrase.meaningCheck?.options) {
    return res.json(phrase.meaningCheck);
  }

  try {
    const meaningCheck = await generateMeaningOptions(phrase.phrase, phrase.translation, phrase.sourceLang, phrase.targetLang);
    updatePhrase(userId, req.params.id, { meaningCheck });
    res.json(meaningCheck);
  } catch (err) {
    console.error(`[POWTORKA] meaning options failed for phrase="${phrase.phrase}": ${err.message}`);
    res.status(502).json({ error: "Nie udalo sie przygotowac pytania." });
  }
});

/**
 * Pronunciation practice: user reads a saved phrase's own context sentence
 * aloud (falling back to the AI example sentence, then the bare phrase,
 * if there's no real context one - same fallback the client uses to show
 * what to read, kept in sync here since this is what actually gets
 * graded). Whisper transcribes the recording, scorePronunciation() compares
 * it word-by-word against the target text for a % score plus a per-word
 * correct/incorrect breakdown for highlighting.
 */
app.post("/api/pronunciation/:id/attempt", async (req, res) => {
  const { userId, audioBase64, mimeType } = req.body || {};
  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak userId." });
  }
  if (!audioBase64 || typeof audioBase64 !== "string") {
    return res.status(400).json({ error: "Brak nagrania." });
  }
  const phrase = listPhrases(userId).find((p) => p.id === req.params.id);
  if (!phrase) return res.status(404).json({ error: "Nie znaleziono." });

  const targetText = phrase.contextSentence || phrase.example || phrase.phrase;

  let transcribedText;
  try {
    transcribedText = await transcribePronunciationAudio(audioBase64, mimeType, phrase.sourceLang);
  } catch (err) {
    console.error(`[PRONUNCIATION] transcription failed for phrase="${phrase.phrase}": ${err.message}`);
    return res.status(502).json({ error: "Nie udalo sie przetworzyc nagrania. Sprobuj ponownie." });
  }

  const { score, words } = scorePronunciation(targetText, transcribedText);

  const prev = phrase.pronunciationStats || { attempts: 0, bestScore: 0, lastScore: 0, lastAttemptAt: null };
  const pronunciationStats = {
    attempts: prev.attempts + 1,
    bestScore: Math.max(prev.bestScore, score),
    lastScore: score,
    lastAttemptAt: Date.now(),
  };
  updatePhrase(userId, req.params.id, { pronunciationStats });

  res.json({ score, words, transcribedText, targetText, bestScore: pronunciationStats.bestScore });
});

/**
 * The "D" floating-button voice assistant (see public/app.js's assistantBtn
 * flow): the client pauses whatever it's listening to, records a few
 * seconds of the user speaking a command, and posts it here along with the
 * last ~15 lines it's already heard. This works out what they're asking
 * about (classifyAssistantCommand), explains it (reusing explainPhrase - the
 * exact same quality as tapping a word), and speaks the answer back
 * (synthesizeSpeech) so the whole thing can run without the user looking at
 * or touching the phone again until it's done - see the original "driving
 * and can't safely dig through a transcript" problem this was built for.
 */
app.post("/api/assistant/command", async (req, res) => {
  const { userId, audioBase64, mimeType, targetLang, recentTranscript } = req.body || {};
  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak userId." });
  }
  if (!audioBase64 || typeof audioBase64 !== "string") {
    return res.status(400).json({ error: "Brak nagrania." });
  }
  const lang = targetLang || DEFAULT_TARGET_LANG;
  const lines = Array.isArray(recentTranscript)
    ? recentTranscript.filter((r) => r && typeof r.text === "string" && r.text.trim()).slice(-15)
    : [];

  let commandText;
  try {
    // No language hint here, deliberately - targetLang is what content gets
    // TRANSLATED into, which usually matches the learner's own language but
    // not always (e.g. someone using an English targetLang for immersion
    // while still speaking Polish to the assistant). Forcing a wrong hint
    // biases Whisper toward that language's phonetics and reliably produces
    // garbled multi-script hallucinations on a correctly-spoken command in
    // a different language - confirmed in production logs. Auto-detect has
    // no such failure mode, since it always matches whatever was actually
    // spoken.
    commandText = await transcribePronunciationAudio(audioBase64, mimeType, null);
  } catch (err) {
    console.error(`[ASSISTANT] command transcription failed: ${err.message}`);
    return res.status(502).json({ error: "Nie udalo sie przetworzyc nagrania." });
  }
  // TEMPORARY: unconditional logging (not just on failure) while tuning
  // classifyAssistantCommand's match quality - need to see what Whisper
  // actually heard and what the model matched it to, not just whether it
  // succeeded, since a wrong-but-"understood" match looks identical to a
  // right one from the response alone.
  console.log(
    `[ASSISTANT] heard: "${commandText}" (${lines.length} lines in context: ${lines
      .map((l) => `"${l.text}"`)
      .join(" | ")})`
  );

  async function replyWith(replyText, extra) {
    let replyAudioBase64 = "";
    try {
      replyAudioBase64 = await synthesizeSpeech(replyText);
    } catch (err) {
      console.error(`[ASSISTANT] TTS failed: ${err.message}`);
    }
    res.json({ transcript: commandText, replyText, replyAudioBase64, ...extra });
  }

  if (!lines.length) {
    return replyWith("Nie mam jeszcze zadnego fragmentu do wyjasnienia - poczekaj az cos sie nagra.", {
      understood: false,
    });
  }

  let result;
  try {
    // One combined call (classify + translate + explain) instead of two
    // separate ones - the single biggest lever on reply latency, which was
    // the main complaint once the mic itself started working.
    result = await classifyAndExplainCommand(commandText, lines, lang);
  } catch (err) {
    console.error(`[ASSISTANT] classify+explain failed: ${err.message}`);
    return replyWith("Cos poszlo nie tak przy rozpoznawaniu polecenia. Sprobuj jeszcze raz.", { understood: false });
  }
  console.log(`[ASSISTANT] result: ${JSON.stringify(result)}`);

  if (!result.understood) {
    return replyWith("Nie zrozumialem, o ktory fragment pytasz. Sprobuj powiedziec to inaczej.", {
      understood: false,
    });
  }

  // Broader question about the whole shown fragment ("o co w tym chodzi",
  // "streszcz to") rather than one specific word - answered directly, no
  // explainData/notebook save (there's no single phrase to save here), see
  // the client's handleAssistantRecordingDone which already skips saving
  // when explainData is absent.
  if (result.intent === "general") {
    return replyWith(result.answer, { understood: true, generalAnswer: true });
  }

  const matchedLine = lines[result.lineIndex];
  const phrase = result.phrase || matchedLine.text;
  // Shape-compatible with explainPhrase()'s full output so the client's
  // existing saveToNotebook/explainFieldsHtml work unchanged - the extra
  // fields (whyItMatters, relatedExpressions, example...) just stay blank
  // for a voice save, same as any saved phrase missing optional fields
  // already renders. A full explainPhrase() call for these would be
  // exactly the slow second round trip this change is meant to avoid.
  const explainData = {
    phrase,
    translation: result.translation,
    meaning: result.meaning,
    whyItMatters: "",
    relatedExpressions: [],
    example: "",
    exampleTranslation: "",
    pronunciation: "",
  };

  // Always saves - asking "czy zapisac?" every single time and waiting for
  // a second recording turned out to be more friction than it was worth
  // (confirmed in testing): if the user bothered asking what something
  // means, that's already a clear enough signal they want to keep it.
  const replyText = `${phrase}: ${result.translation}. ${result.meaning} Zapisalem to do pamietnika.`;

  await replyWith(replyText, {
    understood: true,
    phrase,
    contextSentence: matchedLine.text,
    sentenceTranslation: matchedLine.translation || "",
    segmentId: matchedLine.segmentId,
    explainData,
  });
});

/** Today's score plus a breakdown of the whole Trening set, for the
 * summary screen at the end of a session. */
app.get("/api/training/progress", (req, res) => {
  const userId = req.query.userId;
  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak userId." });
  }
  const all = listPhrases(userId);
  // Every saved phrase carries SRS state (see withSrs/ensureSrs) and is
  // reviewable through Powtorka regardless of whether it ever got a
  // Trening fill-in-the-blank exercise generated - these stats used to be
  // scoped to only the exerciseStatus==="ready" subset, so a whole Powtorka
  // session (which reviews every saved phrase) never moved these numbers
  // at all. Trening's own queue (GET /api/training) stays scoped to
  // exercise-ready phrases below - that's a real, intentional difference,
  // not this same bug - only this progress summary needed the wider set.
  const withSrsData = all.map(withSrs);
  // Pronunciation practice isn't gated on exerciseStatus like Trening is -
  // it works on any saved phrase - so this is measured over the full set too.
  const pronunciationAttempted = all.filter((p) => p.pronunciationStats?.attempts > 0);
  const pronunciationAvgBest = pronunciationAttempted.length
    ? Math.round(
        pronunciationAttempted.reduce((sum, p) => sum + p.pronunciationStats.bestScore, 0) / pronunciationAttempted.length
      )
    : null;

  const now = Date.now();
  // Field names below are unchanged from before the SRS redesign - only
  // the computation behind them changed. `mastered` now excludes a
  // mastered phrase whose periodic check has come due (it surfaces under
  // `needsReview` instead, same as any other due phrase); `scheduled` is
  // new, additive, and doesn't replace anything.
  res.json({
    today: getTodayStats(userId),
    mastered: withSrsData.filter((p) => p.srs.status === "mastered" && p.srs.nextReviewAt > now).length,
    needsReview: withSrsData.filter((p) => p.srs.status !== "new" && p.srs.nextReviewAt <= now).length,
    fresh: withSrsData.filter((p) => p.srs.status === "new").length,
    total: withSrsData.length,
    scheduled: withSrsData.filter((p) => p.srs.status === "learning" && p.srs.nextReviewAt > now).length,
    pronunciationAvgBest,
    pronunciationPracticed: pronunciationAttempted.length,
  });
});

/** Fires at most once per live session, the moment enough fresh exercises
 * have piled up - a soft banner, not an interruption, see public/app.js
 * showTrainingBanner(). */
function notifyTrainingReadyIfDue(userId, session) {
  if (!session || session.closed || session.trainingBannerShown) return;
  const pending = listPhrases(userId).filter(
    (p) => p.exerciseStatus === "ready" && (!p.trainingStats || p.trainingStats.attempts === 0)
  ).length;
  if (pending >= TRAINING_READY_THRESHOLD) {
    session.trainingBannerShown = true;
    sendJson(session.clientWs, { type: "training_ready", count: pending });
  }
}

app.get("/api/content", (req, res) => {
  const userId = req.query.userId;
  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak userId." });
  }
  res.json(listContent(userId));
});

// Removes one entry from Moj swiat (and its saved transcript) - added by
// mistake, or just something the user doesn't want cluttering their
// history anymore. Mirrors DELETE /api/phrases/:id's shape.
app.delete("/api/content/:contentId", (req, res) => {
  const userId = req.query.userId;
  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak userId." });
  }
  const ok = deleteContent(userId, req.params.contentId);
  if (!ok) return res.status(404).json({ error: "Nie znaleziono." });
  res.status(204).end();
});

// Saved transcript for one piece of content (currently YouTube-only, client
// side - see queueTranscriptPersist in app.js) - lets "Kontynuuj" resume a
// video from where the user left off instead of re-transcribing (and
// re-paying for) everything from 0:00. GET restores it, POST appends newly
// heard lines as they come in during a live session.
app.get("/api/content/:contentId/transcript", (req, res) => {
  const userId = req.query.userId;
  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak userId." });
  }
  res.json({ rows: getContentTranscript(userId, req.params.contentId) });
});

app.post("/api/content/:contentId/transcript", (req, res) => {
  const { userId, source, url, title, thumbnail, rows } = req.body || {};
  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak userId." });
  }
  if (!Array.isArray(rows) || !rows.length) {
    return res.status(400).json({ error: "Brak rows." });
  }
  const contentId = req.params.contentId;
  ensureContent(userId, { contentId, source, url, title, thumbnail });
  const cleanRows = rows
    .filter((r) => r && typeof r.text === "string" && r.text.trim() && typeof r.elapsedMs === "number")
    .map((r) => ({ text: r.text.trim(), translation: typeof r.translation === "string" ? r.translation : "", elapsedMs: r.elapsedMs }));
  appendTranscriptRows(userId, contentId, cleanRows);
  res.status(204).end();
});

// Onboarding preferences (public/landing.html) - keyed by the same
// anonymous userId as everything else here, no accounts involved. See
// preferences.js; GET returns null (not 404) for a userId with no record
// yet, since "nobody's saved anything" is the normal first-visit case,
// not an error.
app.get("/api/preferences", (req, res) => {
  const userId = req.query.userId;
  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak userId." });
  }
  res.json(getPreferences(userId));
});

app.post("/api/preferences", (req, res) => {
  const { userId, ...patch } = req.body || {};
  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak userId." });
  }
  res.json(savePreferences(userId, patch));
});

// Own, minimal analytics (no external provider) - see analytics.js for the
// event allow-list this rejects anything outside of.
app.post("/api/analytics/event", (req, res) => {
  const { event, userId, props } = req.body || {};
  if (!event || typeof event !== "string" || !userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak event lub userId." });
  }
  const entry = logEvent(event, userId, props);
  if (!entry) return res.status(400).json({ error: "Nieznane zdarzenie lub zbyt duze props." });
  res.status(204).end();
});

// Lightweight account linking: the browser extension and the web/Android
// app each generate their own anonymous id with nothing connecting them
// (see public/landing.html / extension/content.js getUserId()), so a
// user's saved phrases split across two identities depending on where
// they captured them. No registration, no password - one side shows a
// short-lived code, the other enters it, and the phrases follow.
app.post("/api/pair/code", (req, res) => {
  const { userId } = req.body || {};
  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak userId." });
  }
  res.json(createPairingCode(userId));
});

app.post("/api/pair/connect", (req, res) => {
  const { code, userId } = req.body || {};
  if (!code || typeof code !== "string" || !userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak code lub userId." });
  }
  const targetUserId = consumePairingCode(code);
  if (!targetUserId) {
    return res.status(400).json({ error: "Nieprawidlowy lub wygasly kod." });
  }
  // Already the same id (re-entering a code on the device that generated
  // it) - nothing to merge, but not an error either.
  const isDifferentDevice = targetUserId !== userId;
  const movedPhrases = isDifferentDevice ? reassignUserId(userId, targetUserId) : 0;
  const movedContent = isDifferentDevice ? reassignContentUserId(userId, targetUserId) : 0;
  // Pairing is this extension's only identity-proving act (no separate
  // email/password there) - a token here is what lets it start sending
  // Authorization headers like the web/Android client does, tied to
  // whichever userId it just confirmed it belongs to, account or not.
  const token = createSession(targetUserId);
  res.json({ mergedUserId: targetUserId, movedPhrases, movedContent, token });
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Email+password accounts, built on top of the same anonymous userId every
// other module already keys its data by - see accounts.js for why. Not yet
// enforced on any existing route (every endpoint still trusts whatever
// userId the client sends, same as before this existed) - that's a
// separate hardening pass before real payments go live, tracked
// separately, not done here.
app.post("/api/auth/signup", authRateLimiter, (req, res) => {
  const { email, password, userId } = req.body || {};
  if (!userId || typeof userId !== "string") return res.status(400).json({ error: "Brak userId." });
  if (!email || typeof email !== "string" || !EMAIL_RE.test(email)) {
    return res.status(400).json({ error: "Nieprawidlowy adres email." });
  }
  if (!password || typeof password !== "string" || password.length < 8) {
    return res.status(400).json({ error: "Haslo musi miec co najmniej 8 znakow." });
  }
  const result = createAccount(email, password, userId);
  if (result.error === "email_taken") {
    return res.status(409).json({ error: "Konto z tym adresem email juz istnieje." });
  }
  if (result.error === "already_has_account") {
    return res.status(409).json({ error: "To urzadzenie ma juz zalozone konto - zaloguj sie zamiast zakladac nowe." });
  }
  const token = createSession(userId);
  res.json({ userId, email: result.account.email, token });
});

app.post("/api/auth/login", authRateLimiter, (req, res) => {
  const { email, password, userId } = req.body || {};
  if (!email || typeof email !== "string" || !password || typeof password !== "string") {
    return res.status(400).json({ error: "Brak email lub hasla." });
  }
  const account = verifyLogin(email, password);
  if (!account) return res.status(401).json({ error: "Nieprawidlowy email lub haslo." });
  // Same merge pairing.js's /api/pair/connect does for phrases, extended to
  // content history too - a tester who used this device a while before
  // logging in should see that history survive, not just their notebook.
  const isDifferentDevice = userId && typeof userId === "string" && userId !== account.userId;
  const movedPhrases = isDifferentDevice ? reassignUserId(userId, account.userId) : 0;
  const movedContent = isDifferentDevice ? reassignContentUserId(userId, account.userId) : 0;
  const token = createSession(account.userId);
  res.json({ userId: account.userId, email: account.email, token, movedPhrases, movedContent });
});

app.post("/api/auth/logout", (req, res) => {
  const { token } = req.body || {};
  if (token && typeof token === "string") deleteSession(token);
  res.status(204).end();
});

app.get("/api/auth/me", (req, res) => {
  const userId = req.query.userId;
  if (!userId || typeof userId !== "string") return res.status(400).json({ error: "Brak userId." });
  const account = findAccountByUserId(userId);
  res.json({ email: account ? account.email : null });
});

app.delete("/api/phrases/:id", (req, res) => {
  const userId = req.query.userId;
  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Brak userId." });
  }
  const ok = deletePhrase(userId, req.params.id);
  if (!ok) return res.status(404).json({ error: "Nie znaleziono." });
  deleteClip(req.params.id);
  res.status(204).end();
});

/**
 * One-shot (non-streaming) explanation of a word/phrase the user picked out
 * of a transcript line: its translation, what it means in THAT sentence
 * (not a generic dictionary definition), a fresh example, and pronunciation.
 * JSON mode guarantees a parseable response instead of free-form prose.
 */
async function explainPhrase(phrase, contextSentence, sourceLang, targetLang) {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: TRANSLATION_MODEL,
      temperature: 0.3,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            `Jestes nauczycielem jezyka pomagajacym zrozumiec fraze usłyszana w prawdziwej mowie${
              sourceLang ? ` (jezyk: ${sourceLang})` : ""
            }. Odpowiedz WYLACZNIE czystym obiektem JSON (bez markdown, bez komentarzy) z polami: ` +
            `"translation" (NAJKROTSZE, scisle tlumaczenie WYLACZNIE podanej frazy na jezyk ${targetLang} - ` +
            `dokladnie tych slow co w polu "Fraza" ponizej, NIGDY calego zdania ani liczb/innych slow spoza niej, ` +
            `nawet jesli fraza jest tylko czescia wiekszego zwrotu/idiomu w zdaniu - np. jesli fraza to pojedyncze ` +
            `slowo "ciento" wyjete ze zwrotu "noventa y cinco por ciento", tlumaczysz WYLACZNIE to jedno slowo w ` +
            `jego kontekstowym sensie (np. "procent"), a NIE cala liczbe "dziewiecdziesiat piec procent" z otoczenia; ` +
            `szerszy sens w kontekscie zdania opisuje osobne pole "meaning" ponizej, wiec "translation" ma zostac krotkie), ` +
            `"meaning" (1-2 zdania w jezyku ${targetLang} wyjasniajace co ta fraza znaczy KONKRETNIE w podanym kontekscie, nie ogolna definicja slownikowa), ` +
            `"whyItMatters" (1-3 zdania w jezyku ${targetLang} wyjasniajace sens/intencje/implikacje CALEJ WYPOWIEDZI, w której ta fraza padla - nie powtarzaj tlumaczenia ani "meaning", skup sie na tym co autor chce przez to przekazac; opieraj sie WYLACZNIE na podanym zdaniu, nigdy nie zgaduj faktow spoza niego - jesli samo zdanie nie daje dosc kontekstu zeby to ocenic, napisz to wprost zamiast zgadywac), ` +
            `"relatedExpressions" (tablica 2-3 obiektow {"expression","translation","example"} - naturalne, uzyteczne zwroty powiazane znaczeniowo z fraza, ktorych user realnie moglby uzyc; "expression" w jezyku oryginalnej frazy, "translation" w jezyku ${targetLang}, "example" to krótkie nowe zdanie w jezyku oryginalnej frazy uzywajace tego zwrotu - NIE przypadkowe synonimy, tylko zwroty faktycznie bliskoznaczne/powiazane), ` +
            `"example" (jedno NOWE przykladowe zdanie w jezyku oryginalnej frazy, inne niz podany kontekst, uzywajace tej frazy), ` +
            `"exampleTranslation" (tlumaczenie TEGO WLASNIE przykladowego zdania na jezyk ${targetLang}), ` +
            `"pronunciation" (wymowa frazy - IPA jesli to sensowne dla tego jezyka, inaczej prosty zapis fonetyczny; pusty string jesli nie da sie sensownie podac).`,
        },
        {
          role: "user",
          content: `Fraza: "${phrase}"\nZdanie, w ktorym padla: "${contextSentence}"`,
        },
      ],
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}: ${errText}`);
  }

  const data = await response.json();
  const content = data.choices?.[0]?.message?.content || "{}";
  const parsed = JSON.parse(content);
  return {
    phrase,
    translation: parsed.translation || "",
    meaning: parsed.meaning || "",
    whyItMatters: parsed.whyItMatters || "",
    relatedExpressions: sanitizeRelatedExpressions(parsed.relatedExpressions),
    example: parsed.example || "",
    exampleTranslation: parsed.exampleTranslation || "",
    pronunciation: parsed.pronunciation || "",
  };
}

/** Defends explainPhrase's caller against a malformed/missing
 * "relatedExpressions" from the model - not an array, items with the wrong
 * shape, too many of them - so one odd completion can't break the endpoint
 * or hand the client junk to render. */
function sanitizeRelatedExpressions(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === "object" && typeof item.expression === "string" && item.expression.trim())
    .slice(0, 3)
    .map((item) => ({
      expression: item.expression.trim(),
      translation: typeof item.translation === "string" ? item.translation.trim() : "",
      example: typeof item.example === "string" ? item.example.trim() : "",
    }));
}

/**
 * The "D" assistant button's brain (see POST /api/assistant/command): given
 * what the user just said (in their own/target language, transcribed by the
 * caller) and the last ~15 original-language lines DIUBI already heard,
 * works out WHICH of those lines - and which exact word/phrase within it -
 * they're asking about, translates just that fragment, and gives a short
 * explanation of it - all in one model call (combines what used to be two
 * separate ones, classify then explainPhrase, to cut a full round trip off
 * reply latency). The explanation is deliberately short (translation + one
 * sentence) since it's only ever read aloud; every matched phrase gets
 * saved to Pamietnik automatically (see the endpoint), no separate
 * save-request field needed here.
 */
async function classifyAndExplainCommand(commandText, recentTranscript, targetLang) {
  const numberedLines = recentTranscript.map((r, i) => `${i}: "${r.text}"`).join("\n");
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: TRANSLATION_MODEL,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            `Sluchasz polecenia glosowego wydanego w jezyku ${targetLang} przez osobe uczaca sie jezyka przez ` +
            `nasluchiwanie materialu (podcast/film). Dostajesz ponumerowane linie tego materialu, ktore ` +
            `niedawno padly (w jego oryginalnym jezyku), oraz transkrypcje polecenia. ` +
            `WAZNE: transkrypcja polecenia jest zrobiona automatycznie (ASR) i CZESTO jest znieksztalcona - ` +
            `zawiera bledy rozpoznania mowy, przypadkowe mieszanie jezykow/alfabetow, obce/dziwnie brzmiace ` +
            `"slowa" ktore w rzeczywistosci sa znieksztalconym polskim lub proba wymowienia slowa z linii ` +
            `materialu. NIE odrzucaj polecenia jako niezrozumianego tylko dlatego ze brzmi dziwnie fonetycznie - ` +
            `staraj sie znalezc najbardziej prawdopodobna interpretacje, w tym dopasowanie fonetyczne/przyblizone ` +
            `(np. znieksztalcone "Archetas" moze byc proba powtorzenia slowa z linii materialu, znieksztalcone ` +
            `"Co oznacza X" nadal oznacza pytanie o znaczenie slowa X, nawet jesli X brzmi jak slowo z innego ` +
            `jezyka). Nie kazde polecenie pyta o jedno slowo/fraze - czesto to szersze pytanie o caly ten ` +
            `fragment material: o co w nim chodzi, jaki jest jego sens, o co pyta/co odpowiada rozmowca, streszczenie, ` +
            `kontekst, czyjas opinia na ten temat. Rozpoznaj TYP polecenia:\n` +
            `- "phrase": pytanie o znaczenie JEDNEGO konkretnego slowa/krotkiej frazy z jednej linii.\n` +
            `- "general": szersze pytanie o sens/temat/streszczenie/kontekst calego pokazanego fragmentu (nie jednego ` +
            `slowa) - np. "o co w tym chodzi", "streszcz to", "co on powiedzial", "o czym oni rozmawiaja".\n` +
            `- "none": naprawde nic sensownego nie da sie z tego wywnioskowac (czysty szum, cisza, cos zupelnie ` +
            `niezwiazane).\n\n` +
            `Odpowiedz WYLACZNIE czystym obiektem JSON z polami: ` +
            `"intent" ("phrase" | "general" | "none"), ` +
            `"lineIndex" (TYLKO dla intent="phrase": numer linii z listy, do ktorej odnosi sie pytanie; -1 w innym wypadku), ` +
            `"phrase" (TYLKO dla intent="phrase": NAJKROTSZY mozliwy fragment tekstu TEJ linii ktory odpowiada temu o ` +
            `co pyta uzytkownik - domyslnie POJEDYNCZE SLOWO lub bardzo krotki zwrot, NIGDY cale zdanie, chyba ze ` +
            `uzytkownik WYRAZNIE poprosil o wyjasnienie calego zdania/calej mysli, nie pojedynczego slowa - w razie ` +
            `watpliwosci wybierz krotszy fragment, nie dluzszy; pusty string w innym wypadku), ` +
            `"translation" (TYLKO dla intent="phrase": NAJKROTSZE tlumaczenie WYLACZNIE pola "phrase" na jezyk ` +
            `${targetLang}, nie calej linii; pusty string w innym wypadku), ` +
            `"meaning" (TYLKO dla intent="phrase": JEDNO krotkie zdanie w jezyku ${targetLang} wyjasniajace co ` +
            `"phrase" znaczy w kontekscie tej linii; pusty string w innym wypadku), ` +
            `"answer" (TYLKO dla intent="general": bezposrednia, naturalna odpowiedz w jezyku ${targetLang} na ` +
            `pytanie uzytkownika, oparta na WSZYSTKICH podanych liniach materialu razem (nie jednej) - kilka zdan, ` +
            `rozmowny ton, jakby ktos po prostu odpowiadal na pytanie na glos; pusty string w innym wypadku).`,
        },
        {
          role: "user",
          content: `Linie materialu:\n${numberedLines}\n\nPolecenie uzytkownika: "${commandText}"`,
        },
      ],
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}: ${errText}`);
  }

  const data = await response.json();
  const content = data.choices?.[0]?.message?.content || "{}";
  const parsed = JSON.parse(content);
  const intent = parsed.intent === "phrase" || parsed.intent === "general" ? parsed.intent : "none";
  const lineIndex = Number.isInteger(parsed.lineIndex) ? parsed.lineIndex : -1;
  const isPhrase = intent === "phrase" && lineIndex >= 0 && lineIndex < recentTranscript.length;
  const isGeneral = intent === "general" && typeof parsed.answer === "string" && parsed.answer.trim();
  return {
    understood: isPhrase || Boolean(isGeneral),
    intent: isPhrase ? "phrase" : isGeneral ? "general" : "none",
    lineIndex: isPhrase ? lineIndex : -1,
    phrase: isPhrase && typeof parsed.phrase === "string" ? parsed.phrase.trim() : "",
    translation: isPhrase && typeof parsed.translation === "string" ? parsed.translation.trim() : "",
    meaning: isPhrase && typeof parsed.meaning === "string" ? parsed.meaning.trim() : "",
    answer: isGeneral ? parsed.answer.trim() : "",
  };
}

/** Speaks `text` aloud for the assistant's reply - OpenAI TTS for now (see
 * TTS_MODEL/TTS_VOICE), swappable for ElevenLabs later without touching any
 * caller. Returns a base64 mp3, same transport shape as the audio the
 * client already sends up (audioBase64 in/out). */
async function synthesizeSpeech(text) {
  const response = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: TTS_MODEL, voice: TTS_VOICE, input: text, response_format: "mp3" }),
  });
  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}: ${errText}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  return buffer.toString("base64");
}

/**
 * Turns one saved Pamietnik phrase into a single Trening question: the
 * real sentence the user heard it in, with the phrase blanked out, plus
 * three multiple-choice options (one correct) and a short explanation.
 * The caller skips this entirely for low-confidence transcriptions - see
 * POST /api/phrases - so it never has to build a question on text we
 * already know might be wrong.
 */
async function generateExercise(phrase, contextSentence, translation, targetLang, sourceLang) {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: TRANSLATION_MODEL,
      temperature: 0.4,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            `Tworzysz jedno cwiczenie typu "uzupelnij luke" na podstawie zdania, ktore uczacy sie jezyka naprawde uslyszal. ` +
            // Without an explicit language name pinned down, the model has
            // nothing but the (short, sometimes ambiguous) phrase itself to
            // infer the source language from - and since every instruction
            // around it is in Polish, it would sometimes default to writing
            // the blanked sentence/options in Polish instead. Confirmed as a
            // real failure in testing, not a hypothetical.
            (sourceLang
              ? `Fraza i zdanie ponizej sa w jezyku "${sourceLang}" - pola "blankedSentence" i "options" MUSZA byc w tym samym jezyku (${sourceLang}), nigdy w jezyku tlumaczenia. `
              : "") +
            `Odpowiedz WYLACZNIE czystym obiektem JSON (bez markdown, bez komentarzy) z polami: ` +
            `"blankedSentence" (podane zdanie z podana fraza zastapiona przez "_____", reszta zdania bez zmian), ` +
            `"options" (tablica DOKLADNIE 3 stringow w jezyku oryginalnej frazy: jeden to poprawna fraza pasujaca do luki, ` +
            `dwa to prawdopodobne, ale w tym kontekscie BLEDNE dystraktory o podobnej dlugosci i formie gramatycznej), ` +
            `"correctIndex" (liczba 0-2, indeks poprawnej opcji w tablicy "options"), ` +
            `"explanation" (jedno zdanie w jezyku ${targetLang} tlumaczace, dlaczego to poprawna odpowiedz w tym kontekscie).`,
        },
        {
          role: "user",
          content: `Fraza: "${phrase}"\nTlumaczenie frazy: "${translation}"\nZdanie: "${contextSentence}"`,
        },
      ],
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}: ${errText}`);
  }

  const data = await response.json();
  const content = data.choices?.[0]?.message?.content || "{}";
  const parsed = JSON.parse(content);
  const options = Array.isArray(parsed.options) ? parsed.options.slice(0, 3) : [];
  if (options.length !== 3 || typeof parsed.correctIndex !== "number" || !parsed.blankedSentence) {
    throw new Error("malformed exercise response from model");
  }
  return {
    blankedSentence: parsed.blankedSentence,
    options,
    correctIndex: parsed.correctIndex,
    explanation: parsed.explanation || "",
  };
}

/**
 * The harder follow-up to generateExercise(): a brand-new sentence (never
 * the one the user actually heard, never reused across calls) using the
 * phrase, blanked out, with no options - see GET /api/training/:id/production.
 * Recognizing a phrase among three options is a much lower bar than
 * recalling and typing it unprompted; this is what actually earns
 * "mastered" rather than a second lucky multiple-choice guess.
 */
async function generateProductionCheck(phrase, translation, targetLang, sourceLang, contextSentence) {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: TRANSLATION_MODEL,
      temperature: 0.6,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            `Tworzysz jedno NOWE zdanie w jezyku oryginalnej frazy - inne niz jakikolwiek wczesniejszy przyklad - ` +
            `ktore naturalnie uzywa podanej frazy (w dowolnej poprawnej gramatycznie odmianie/formie). ` +
            // sourceLang is almost never known here in practice (DIUBI
            // auto-detects the source language live, it's never configured
            // up front) - so this alone isn't enough. The real fix is
            // contextSentence below: a short, isolated phrase gives the
            // model almost nothing to detect language from, and every
            // instruction around it is in Polish, so it would sometimes
            // default to writing the new sentence in Polish - confirmed as
            // a real failure in testing, not a hypothetical. A full real
            // sentence is something the model can reliably detect language
            // from.
            (sourceLang
              ? `Fraza jest w jezyku "${sourceLang}" - nowe zdanie i "acceptableAnswers" MUSZA byc w tym samym jezyku (${sourceLang}), nigdy w jezyku tlumaczenia. `
              : "") +
            (contextSentence
              ? `Ponizej (w "Przyklad uzycia") masz prawdziwe zdanie, w ktorym ta fraza faktycznie padla - rozpoznaj po nim jezyk oryginalu. ` +
                `Nowe zdanie i "acceptableAnswers" MUSZA byc w DOKLADNIE tym samym jezyku co to przykladowe zdanie, nigdy w jezyku tlumaczenia. `
              : "") +
            `Odpowiedz WYLACZNIE czystym obiektem JSON (bez markdown) z polami: ` +
            `"blankedSentence" (to nowe zdanie z fraza zastapiona przez "_____"), ` +
            `"acceptableAnswers" (tablica 1-3 stringow: dopuszczalne poprawne uzupelnienia luki - np. rozne odmiany/formy frazy pasujace gramatycznie do tego zdania), ` +
            `"sentenceTranslation" (tlumaczenie CALEGO nowego zdania - z fraza uzupelniona, nie z luka - na jezyk ${targetLang}; ` +
            `to jedyna podpowiedz jaka dostanie uczacy sie w tym kroku, wiec ma pozwolic mu wywnioskowac sens calego zdania, ` +
            `ale NIE moze zdradzac wprost samej brakujacej frazy pojedynczym slowem w nawiasie czy cudzyslowie).`,
        },
        {
          role: "user",
          content:
            `Fraza: "${phrase}"\nTlumaczenie: "${translation}"` +
            (contextSentence ? `\nPrzyklad uzycia: "${contextSentence}"` : ""),
        },
      ],
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}: ${errText}`);
  }

  const data = await response.json();
  const content = data.choices?.[0]?.message?.content || "{}";
  const parsed = JSON.parse(content);
  const acceptableAnswers = Array.isArray(parsed.acceptableAnswers) ? parsed.acceptableAnswers.slice(0, 3) : [];
  if (!parsed.blankedSentence || acceptableAnswers.length === 0) {
    throw new Error("malformed production-check response from model");
  }
  return {
    blankedSentence: parsed.blankedSentence,
    acceptableAnswers,
    sentenceTranslation: typeof parsed.sentenceTranslation === "string" ? parsed.sentenceTranslation : "",
  };
}

/**
 * Powtorka's quiz: "what does X mean" with 3 options, one correct - see
 * GET /api/phrases/:id/meaning-options. Distinct from generateExercise()
 * above, which distracts with other PHRASES that could fill a blank in a
 * sentence (source language); this distracts with other plausible
 * TRANSLATIONS of this same phrase (target language), since the question
 * here is "what does this mean", not "which word fits this sentence".
 */
async function generateMeaningOptions(phrase, translation, sourceLang, targetLang) {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: TRANSLATION_MODEL,
      temperature: 0.6,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            `Tworzysz quiz "co znaczy ta fraza" z 3 opcjami, z ktorych tylko jedna jest poprawna. ` +
            `Odpowiedz WYLACZNIE czystym obiektem JSON (bez markdown) z polem ` +
            `"distractors" (tablica DOKLADNIE 2 stringow w jezyku "${targetLang}" - prawdopodobne, ` +
            `ale BLEDNE tlumaczenia podanej frazy: podobnej dlugosci/formy co prawdziwe tlumaczenie, ` +
            `na tyle wiarygodne by nie byly oczywistym zgadywaniem, ale jednoznacznie inne znaczeniowo ` +
            `od prawdziwego tlumaczenia - NIE synonimy prawdziwego tlumaczenia).`,
        },
        {
          role: "user",
          content: `Fraza (jezyk ${sourceLang || "oryginalu"}): "${phrase}"\nPrawdziwe tlumaczenie: "${translation}"`,
        },
      ],
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}: ${errText}`);
  }

  const data = await response.json();
  const content = data.choices?.[0]?.message?.content || "{}";
  const parsed = JSON.parse(content);
  const distractors = Array.isArray(parsed.distractors)
    ? parsed.distractors.filter((d) => typeof d === "string" && d.trim()).slice(0, 2)
    : [];
  if (distractors.length !== 2) {
    throw new Error("malformed meaning-options response from model");
  }
  const correctIndex = Math.floor(Math.random() * 3);
  const options = distractors.map((d) => d.trim());
  options.splice(correctIndex, 0, translation);
  return { options, correctIndex };
}

function normalizeAnswer(text) {
  return text
    .toLowerCase()
    .trim()
    .replace(/[.,!?;:"'`]/g, "")
    .replace(/\s+/g, " ");
}

/** Small, dependency-free edit distance between two words - see
 * wordsClose() below for how the tolerance threshold is actually applied. */
function levenshtein(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] =
        a[i - 1] === b[j - 1]
          ? dp[i - 1][j - 1]
          : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[a.length][b.length];
}

/** Word-by-word, not whole-string - a multi-word phrase shouldn't get MORE
 * typo tolerance just because it's longer. "make"->"take" is edit-distance
 * 1, same as any single-letter typo, but it's a different verb, not a
 * typo - a standalone sanity check caught this exact false positive before
 * it shipped (see test_answer_match2.js). Short words (<5 chars) require
 * an exact match for that reason; longer words get a small typo allowance
 * that also covers common adjacent-letter transpositions. */
function wordsClose(word, other) {
  if (word === other) return true;
  if (word.length < 5 || other.length < 5) return false;
  const threshold = word.length >= 8 ? 2 : 1;
  return levenshtein(word, other) <= threshold;
}

function answerMatches(candidate, typed) {
  const a = normalizeAnswer(candidate);
  const b = normalizeAnswer(typed);
  if (!b) return false;
  if (a === b) return true;
  const aWords = a.split(" ");
  const bWords = b.split(" ");
  if (aWords.length !== bWords.length) return false;
  return aWords.every((word, i) => wordsClose(word, bWords[i]));
}

function tokenizeWords(text) {
  return text.trim().split(/\s+/).filter(Boolean);
}

/**
 * Edit-distance alignment between the TARGET sentence's words and what
 * Whisper actually heard the user say (see POST /api/pronunciation/:id/attempt)
 * - the same idea as levenshtein() above, but over whole words instead of
 * characters, using wordsClose() as the substitution cost. Backtracked to
 * tag each target word as heard correctly or not; extra words the speaker
 * added (fillers, false starts) are absorbed as insertions and never count
 * against the score either way. Verified against exact/typo/missing/extra-
 * word/silent cases in a standalone test before being written in here (see
 * test_pronunciation_align.js).
 */
function alignTargetWords(targetWords, spokenWords) {
  const n = targetWords.length;
  const m = spokenWords.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = 0; i <= n; i++) dp[i][0] = i;
  for (let j = 0; j <= m; j++) dp[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const subCost = wordsClose(targetWords[i - 1], spokenWords[j - 1]) ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j - 1] + subCost, dp[i - 1][j] + 1, dp[i][j - 1] + 1);
    }
  }
  const matched = new Array(n).fill(false);
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const subCost = wordsClose(targetWords[i - 1], spokenWords[j - 1]) ? 0 : 1;
    if (dp[i][j] === dp[i - 1][j - 1] + subCost) {
      matched[i - 1] = subCost === 0;
      i--;
      j--;
    } else if (dp[i][j] === dp[i - 1][j] + 1) {
      i--; // target word has no good match in what was heard
    } else {
      j--; // extra spoken word, not part of the target sentence
    }
  }
  return matched;
}

/**
 * This measures "did the model understand what you said", not true
 * phonetic pronunciation - no dedicated pronunciation-scoring API is wired
 * up, Whisper's transcription accuracy is the only signal available. A
 * reasonable proxy (a mangled word usually IS mangled in the transcript
 * too) but described to the user as such, never oversold as a clinical
 * pronunciation score.
 */
function scorePronunciation(targetText, spokenText) {
  const targetDisplay = tokenizeWords(targetText);
  const spokenDisplay = tokenizeWords(spokenText);
  const targetNorm = targetDisplay.map(normalizeAnswer);
  const spokenNorm = spokenDisplay.map(normalizeAnswer);
  const matched = alignTargetWords(targetNorm, spokenNorm);
  const correctCount = matched.filter(Boolean).length;
  const score = targetDisplay.length ? Math.round((correctCount / targetDisplay.length) * 100) : 0;
  const words = targetDisplay.map((text, idx) => ({ text, correct: matched[idx] }));
  return { score, words };
}

/** Sends the user's recorded attempt (whatever format MediaRecorder on the
 * client produced - webm/opus in every browser that matters here) straight
 * to OpenAI's standard transcription endpoint, same pattern as
 * TranscriptionSession.abTestBatchTranscribe() above. */
async function transcribePronunciationAudio(audioBase64, mimeType, sourceLang) {
  const buffer = Buffer.from(audioBase64, "base64");
  const type = mimeType || "audio/webm";
  const ext = type.includes("ogg") ? "ogg" : type.includes("mp4") ? "mp4" : type.includes("wav") ? "wav" : "webm";
  const form = new FormData();
  form.append("file", new Blob([buffer], { type }), `pronunciation.${ext}`);
  form.append("model", TRANSCRIBE_MODEL);
  if (sourceLang) form.append("language", sourceLang);

  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENAI_API_KEY}` },
    body: form,
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${JSON.stringify(body)}`);
  return (body.text || "").trim();
}

/** Translates one batch (<=25 sentences) in a single non-streaming call,
 * asking for a JSON array back in the same order - far cheaper than one
 * call per caption cue for a whole video. Defensively padded/truncated in
 * case the model drops or adds an entry despite the instruction. */
async function translateBatchChunk(sentences, sourceLang, targetLang) {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: TRANSLATION_MODEL,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            `Jestes tlumaczem napisow. Dostajesz tablice zdan w formacie JSON${
              sourceLang ? ` (jezyk: ${sourceLang})` : ""
            }. Przetlumacz KAZDE zdanie osobno na jezyk ${targetLang}, zachowujac dokladnie ta sama ` +
            `kolejnosc i liczbe elementow. Odpowiedz WYLACZNIE czystym obiektem JSON postaci ` +
            `{"translations": ["...", "...", ...]} - bez komentarzy, bez markdown.`,
        },
        { role: "user", content: JSON.stringify(sentences) },
      ],
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}: ${errText}`);
  }

  const data = await response.json();
  const content = data.choices?.[0]?.message?.content || "{}";
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    parsed = {};
  }
  const translations = Array.isArray(parsed.translations) ? parsed.translations.slice(0, sentences.length) : [];
  while (translations.length < sentences.length) translations.push("");
  return translations;
}

/** Splits `sentences` into batches and translates a few in parallel - fast
 * enough that fetching+translating a whole video's captions up front (the
 * point: zero lag once playback starts) stays within a few seconds for a
 * typical video instead of one request per cue. */
async function translateBatch(sentences, sourceLang, targetLang) {
  const BATCH_SIZE = 25;
  const CONCURRENCY = 3;
  const batches = [];
  for (let i = 0; i < sentences.length; i += BATCH_SIZE) batches.push(sentences.slice(i, i + BATCH_SIZE));

  const results = new Array(sentences.length);
  let nextBatch = 0;
  async function worker() {
    while (nextBatch < batches.length) {
      const batchIndex = nextBatch++;
      const translations = await translateBatchChunk(batches[batchIndex], sourceLang, targetLang);
      const offset = batchIndex * BATCH_SIZE;
      translations.forEach((t, i) => {
        results[offset + i] = t;
      });
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));
  return results;
}

/**
 * Lets the user search YouTube from inside DIUBI itself (tap the YouTube
 * source button -> type a query -> tap a result) instead of having to
 * leave the app for YouTube's own search and share a link back. Returns
 * {available:false} rather than an error when no key is configured, same
 * convention as /api/youtube-captions, so the client can fall back to the
 * plain paste-a-link input.
 */
app.get("/api/youtube-search", async (req, res) => {
  const q = (req.query.q || "").toString().trim();
  if (!q) return res.status(400).json({ error: "Brak zapytania." });
  if (!youtubeSearchConfigured()) return res.json({ available: false });

  try {
    const results = await searchYouTube(q);
    res.json({ available: true, results });
  } catch (err) {
    console.error(`[YT SEARCH] query="${q}" failed: ${err.message}`);
    res.status(502).json({ available: false, error: "Wyszukiwanie YouTube nie powiodlo sie." });
  }
});

/**
 * YouTube's own caption track, translated up front - when available, this
 * replaces the live-ASR path entirely for that video: perfectly synced to
 * the real video timestamps (no commit-timing lag) and not our own model's
 * mishearing of fast/accented speech. `available: false` (never an error
 * response) is the normal "no captions for this video" case - the client
 * falls back to live listening exactly as before.
 */
app.get("/api/youtube-captions", async (req, res) => {
  const videoId = req.query.videoId;
  const targetLang = (req.query.targetLang || DEFAULT_TARGET_LANG).toString();
  if (!videoId || typeof videoId !== "string") {
    return res.status(400).json({ error: "Brak videoId." });
  }

  try {
    const captions = await getYouTubeCaptions(videoId);
    if (!captions.available || captions.segments.length === 0) {
      return res.json({ available: false });
    }

    const texts = captions.segments.map((s) => s.text);
    const translations = await translateBatch(texts, captions.sourceLang, targetLang);

    console.log(`[YT CAPTIONS] videoId=${videoId} segments=${captions.segments.length} sourceLang=${captions.sourceLang || "?"}`);

    res.json({
      available: true,
      sourceLang: captions.sourceLang,
      segments: captions.segments.map((s, i) => ({
        start: s.start,
        end: s.end,
        text: s.text,
        translation: translations[i] || "",
      })),
    });
  } catch (err) {
    console.log(`[YT CAPTIONS] failed for videoId=${videoId}: ${err.message}`);
    res.json({ available: false });
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/stream" });

wss.on("connection", (clientWs, req) => {
  const url = new URL(req.url, "http://localhost");
  const targetLang = url.searchParams.get("target") || DEFAULT_TARGET_LANG;
  const sourceLang = url.searchParams.get("source") || DEFAULT_SOURCE_LANG;
  // A valid session token (if one was sent - see openSocket() in app.js)
  // is the authoritative source of userId; the raw ?user= param is only a
  // fallback for anonymous clients or an invalid/expired token, same
  // non-enforcing posture as the HTTP side (resolveSession middleware) -
  // this never refuses a connection over a bad token, just doesn't trust
  // it for identity.
  const wsToken = url.searchParams.get("token");
  const wsSession = wsToken ? getSession(wsToken) : null;
  if (wsToken && !wsSession) {
    console.warn(`[AUTH] WS connection: bearer token sent but invalid/expired`);
  }
  // Falls back to a shared "anonymous" bucket for any client that somehow
  // doesn't send one (e.g. a cached page from before this existed) rather
  // than refusing the connection outright - still covered by the global
  // cap either way.
  const claimedUserId = url.searchParams.get("user") || "anonymous";
  if (wsSession && wsSession.userId !== claimedUserId) {
    console.warn(`[AUTH] WS connection: token belongs to userId=${wsSession.userId} but request claims userId=${claimedUserId}`);
  }
  const userId = wsSession ? wsSession.userId : claimedUserId;

  console.log(`[client] connected (source=${sourceLang || "auto"} target=${targetLang} user=${userId})`);

  if (!OPENAI_API_KEY) {
    sendJson(clientWs, { type: "error", message: "Brak OPENAI_API_KEY na serwerze. Uzupelnij plik .env." });
    clientWs.close();
    return;
  }

  // Checked (and rejected) BEFORE opening the OpenAI connection, so an
  // already-exhausted limit costs nothing instead of spending a few more
  // seconds of audio while the session spins up.
  const { userMinutes, globalMinutes } = getUsageMinutes(userId);
  const userDailyLimit = dailyLimitForUser(userId);
  if (userMinutes >= userDailyLimit) {
    sendJson(clientWs, {
      type: "error",
      code: "daily_limit_reached",
      message: `Osiagnieto dzienny limit nasluchu (${userDailyLimit} min). Wroc jutro - plan Pro z wyzszym limitem pojawi sie wkrotce.`,
    });
    clientWs.close();
    return;
  }
  if (globalMinutes >= MAX_GLOBAL_MINUTES_PER_DAY) {
    sendJson(clientWs, {
      type: "error",
      message: "Dzienny limit calej aplikacji zostal wyczerpany. Sprobuj jutro.",
    });
    clientWs.close();
    return;
  }

  const session = new TranscriptionSession({ clientWs, sourceLang, targetLang, userId });
  session.start();

  clientWs.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type === "audio_chunk" && msg.audio) {
      session.sendAudioChunk(msg.audio);
    } else if (msg.type === "stop") {
      session.stop();
    }
  });

  clientWs.on("close", () => {
    console.log("[client] disconnected");
    session.stop();
  });

  clientWs.on("error", (err) => {
    console.error("[client] ws error:", err.message);
  });
});

/**
 * Wraps one end-to-end live session: relays mic audio to OpenAI's realtime
 * transcription endpoint, and fires an incremental translation call for
 * every completed source-language sentence it receives back.
 */
class TranscriptionSession {
  constructor({ clientWs, sourceLang, targetLang, userId }) {
    this.clientWs = clientWs;
    this.sourceLang = sourceLang;
    this.targetLang = targetLang;
    this.userId = userId;
    this.lastUsageFlushAt = Date.now();
    this.usageCheckTimer = null;
    this.upstream = null;
    this.closed = false;
    this.segmentCounter = 0;
    this.upstreamReady = false;
    // Lets a "Zapamietaj" click (a separate, stateless REST request) find
    // its way back to this session's audio clips — see activeSessionsById.
    this.sessionId = crypto.randomUUID();
    activeSessionsById.set(this.sessionId, this);
    // Rolling buffer of the last ~15s of raw PCM16 audio actually sent to
    // the ASR model, trimmed as new chunks arrive. Snapshotted into
    // segmentClips whenever a sentence completes, so "Zapamietaj" can offer
    // the real audio the phrase was heard in — not a re-download of the
    // source video/track, just a short clip of audio already streaming
    // through this server for the listener's own live session.
    this.audioRing = [];
    this.audioRingMs = 0;
    this.segmentClips = new Map();
    // Per-segment "does this sentence look like real speech, or ASR
    // noise/hallucination" result - see checkSentenceConfidence(). Separate
    // from segmentClips since it applies even when no audio clip exists
    // (captureClip can legitimately skip one, see its fail-closed check)
    // and needs to survive long enough for a "Zapamietaj" save (same
    // lifetime/eviction policy as segmentClips).
    this.segmentConfidence = new Map();
    // Set true the moment this session has shown its one "Trening gotowy"
    // banner - see notifyTrainingReadyIfDue() - so a long listening
    // session with many saved phrases gets a single soft nudge, not one
    // every time the pending count ticks past the threshold again.
    this.trainingBannerShown = false;
    // Real audio capture windows, keyed by the item_id OpenAI assigns to
    // each committed chunk — see the forceCommitTimer and the
    // input_audio_buffer.committed/delta handling below. This is what makes
    // clip extraction precise instead of a guess from when transcript text
    // happened to arrive (which lags true speech by a variable amount - our
    // own commit timer can batch up to 6s of audio before OpenAI even starts
    // transcribing it).
    this.pendingCommitWindows = [];
    this.itemAudioWindows = new Map();
    // Ordered record of which item_id contributed each span of textBuffer's
    // current content — {itemId, text}[], always covering textBuffer
    // exactly (concatenating every .text gives textBuffer back). Replaces a
    // single textBufferStartItemId scalar, which broke in two confirmed
    // ways: (1) when one feedSentenceText call produced more than one
    // complete sentence, every sentence after the first reused the FIRST
    // sentence's start item; (2) an item whose entire dedup-resolved
    // content was "" (pure overlap duplicate) hit the `if (!text) return`
    // guard and never touched the scalar at all, leaving it stuck on
    // whatever item set it last. See captureClip() for how this is walked
    // to find each sentence's true start item.
    this.textBufferContributions = [];
    // Audio the client sends before the OpenAI connection finishes its
    // handshake used to be silently dropped, which lost the first couple
    // seconds of a video that starts autoplaying the instant it's loaded.
    this.pendingAudio = [];
    // Tracks which writing system this session's speech has actually used,
    // so short bursts in an unrelated script (ASR hallucinating on silence
    // or background noise) can be told apart from genuine content — without
    // ever hardcoding an expected language, since the source is auto-detected
    // and could legitimately be anything.
    this.scriptCounts = {};
    // Accumulates transcript text ACROSS committed chunks (not reset per
    // item_id) so a sentence split awkwardly across a forced commit still
    // gets translated whole once it actually completes — see the
    // delta/completed handlers and the force-commit timer below.
    this.textBuffer = "";
    this.textBufferStartedAt = null;
    // Last few completed source sentences, oldest first - passed to
    // translate() as disambiguating context so a short/pronoun-only
    // sentence doesn't get mistranslated in isolation. See emitSentence.
    this.recentSourceSentences = [];
    this.lastDeltaAt = Date.now();
    this.hasUncommittedAudio = false;
    this.forceCommitTimer = null;
    this.idleFlushTimer = null;
    // RMS amplitude of the most recent audio chunk, used to wait for a
    // brief natural dip in volume (a micro-pause between words/syllables)
    // before forcing a commit, instead of cutting at a blind fixed instant
    // that's just as likely to land mid-word.
    this.recentAmplitude = 0;
    this.sinceLastCommitAt = Date.now();
    this.quietSinceMs = null;

    // Audio-overlap dedup (see forceCommitTimer and the delta handler): each
    // forced commit resends the tail of the just-committed audio as the
    // start of the next buffer, so a word straddling the cut has full
    // acoustic context on at least one side instead of being silently
    // dropped by the ASR model. That means the new item's first words are a
    // near-duplicate of the previous item's last words - this state tracks
    // that boundary so the duplicate text gets stripped once, right at the
    // seam, before it ever reaches textBuffer.
    this.lastItemTranscript = ""; // full completed transcript of the most recently finished item
    this.currentDeltaItemId = null; // item_id the delta handler is currently accumulating for
    this.dedupResolved = true; // false while still waiting to see if the current item's start duplicates the previous item's end
    this.pendingDedupRaw = ""; // raw (undeduped) delta text accumulated for the current item while dedupResolved is false
    this.lastFedItemId = null; // item_id of the most recent feedSentenceText call, for the item-boundary space fix below

    // TEMPORARY cost-measurement instrumentation (see [USAGE] log lines) —
    // lets a short real-world test session convert directly into an actual
    // $/minute figure instead of an estimate. Safe to remove once that
    // measurement is done; doesn't affect any behavior.
    this.startedAt = Date.now();
    this.sentAudioMs = 0;
    this.translationRequests = 0;
    this.usage = { asrAudioInputTokens: 0, asrOutputTokens: 0, translationInputTokens: 0, translationOutputTokens: 0 };
  }

  start() {
    // GA Realtime API (post 2026-05-12): ?intent=transcription still selects
    // a transcription-only session, but the OpenAI-Beta header is gone and
    // ?model= must be omitted here (it forces a full voice-agent session,
    // which then rejects a transcription-type session.update). The model
    // for transcription belongs in session.audio.input.transcription.model.
    const upstream = new WebSocket("wss://api.openai.com/v1/realtime?intent=transcription", {
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
      },
    });
    this.upstream = upstream;

    upstream.on("open", () => {
      console.log("[openai] transcription session open");
      upstream.send(
        JSON.stringify({
          type: "session.update",
          session: {
            type: "transcription",
            audio: {
              input: {
                format: { type: "audio/pcm", rate: TARGET_SAMPLE_RATE },
                transcription: {
                  model: TRANSCRIBE_MODEL,
                  ...(this.sourceLang ? { language: this.sourceLang } : {}),
                },
                noise_reduction: { type: "near_field" },
                // Automatic server_vad and our own forced periodic commits
                // (see the timer below) turned out not to coexist cleanly —
                // a manual commit landing anywhere near when VAD auto-commits
                // reliably hit an already-empty buffer and errored, in
                // practice far more often than a rare race (confirmed in
                // testing: a sustained error loop, not an occasional one).
                // Disabling VAD and driving 100% of the chunking ourselves
                // (via recentAmplitude, same mechanism as before) removes the
                // two mechanisms fighting over the same buffer.
                turn_detection: null,
              },
            },
          },
        })
      );

      this.upstreamReady = true;
      for (const audio of this.pendingAudio) {
        upstream.send(JSON.stringify({ type: "input_audio_buffer.append", audio }));
      }
      console.log(`[openai] flushed ${this.pendingAudio.length} buffered audio chunk(s)`);
      this.pendingAudio = [];

      sendJson(this.clientWs, { type: "status", message: "polaczono z ASR" });
      sendJson(this.clientWs, { type: "ready", sessionId: this.sessionId });

      // With turn_detection disabled above, this is now the ONLY thing
      // deciding when audio gets committed for transcription — our own
      // minimal VAD, built on the same recentAmplitude (RMS) reading
      // computed per chunk in sendAudioChunk:
      //   - commits on a genuine pause (quiet for QUIET_HOLD_MS), same idea
      //     as OpenAI's silence_duration_ms, so natural sentence breaks
      //     still produce natural commit points
      //   - otherwise commits anyway once a chunk has run MAX_CHUNK_MS, so
      //     continuous/fast speech with no real pause still gets
      //     transcribed regularly instead of piling up for 15-20+ seconds
      //   - never commits before MIN_CHUNK_MS, so a brief pause right after
      //     the previous commit doesn't immediately trigger another
      //     near-empty one
      const MIN_CHUNK_MS = 600;
      // Was 6000 - lowered after an A/B test (one chunked through the
      // Realtime pipeline, one sent as a single non-chunked request to the
      // standard transcription endpoint for the exact same audio) showed
      // content loss correlates with request duration regardless of
      // delivery mechanism: single-sentence clips under ~6s transcribed
      // perfectly every time (both ways), while 10s+ requests repeatedly
      // cut off mid-sentence even with zero chunking/overlap/dedup
      // involved. Keeping our own commits in that empirically-safe range
      // sidesteps the degradation rather than compensating for it.
      const MAX_CHUNK_MS = 3000;
      const QUIET_AMPLITUDE = 500; // out of 32767 (Int16 full scale)
      const QUIET_HOLD_MS = 450; // matches the old server_vad silence_duration_ms
      // Each forced (non-pause) commit lands at an essentially arbitrary
      // point in continuous speech - confirmed in a real test session: the
      // word exactly on the cut ("other," between "...with each" | "other,
      // secretly hacking...") was missing from BOTH chunks' transcripts,
      // because each chunk is transcribed independently with zero acoustic
      // context from the other side of the cut. Resending this much of the
      // just-committed audio again as the start of the next buffer gives
      // that boundary word full context in at least one chunk. See the
      // dedup logic in the delta handler for the text-side half of this.
      // Kept modest relative to the now-shorter MAX_CHUNK_MS above (was
      // pushed to 2500 at one point, but that was specifically to
      // compensate for 6s windows - at a 3s window it would be 1000+ms of
      // every single commit, which just means more duplicate text for
      // dedup to resolve and more chances for it to mis-resolve, as seen
      // with "four or five" vs. "three, four, five" during testing).
      const OVERLAP_MS = 1000;

      this.forceCommitTimer = setInterval(() => {
        if (!this.hasUncommittedAudio || !this.upstreamReady || this.upstream?.readyState !== WebSocket.OPEN) return;

        const now = Date.now();
        const elapsed = now - this.sinceLastCommitAt;
        if (elapsed < MIN_CHUNK_MS) return;

        if (this.recentAmplitude < QUIET_AMPLITUDE) {
          if (!this.quietSinceMs) this.quietSinceMs = now;
        } else {
          this.quietSinceMs = null;
        }
        const quietElapsed = this.quietSinceMs ? now - this.quietSinceMs : 0;

        if (quietElapsed < QUIET_HOLD_MS && elapsed < MAX_CHUNK_MS) return;

        this.upstream.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
        // Exact wall-clock window of audio in the chunk we just committed —
        // we control commit timing ourselves, so this is a real timestamp,
        // not a guess. Queued because we won't learn which item_id this
        // becomes until the matching input_audio_buffer.committed event
        // comes back (handleUpstreamEvent), in the same order we sent commits.
        this.pendingCommitWindows.push({ start: this.sinceLastCommitAt, end: now });
        const previousWindow = { start: this.sinceLastCommitAt, end: now };

        // Re-append the tail of what we just committed - OpenAI clears its
        // buffer on commit, so without this the next item would start from
        // true silence with no memory of the audio right before the cut.
        const overlapStart = Math.max(previousWindow.start, now - OVERLAP_MS);
        const overlapChunks = this.audioRing.filter((c) => c.ts >= overlapStart && c.ts <= now);
        let overlapMs = 0;
        if (overlapChunks.length) {
          const overlapBuffer = Buffer.concat(overlapChunks.map((c) => c.buf));
          overlapMs = (overlapBuffer.length / 2 / TARGET_SAMPLE_RATE) * 1000;
          this.upstream.send(
            JSON.stringify({ type: "input_audio_buffer.append", audio: overlapBuffer.toString("base64") })
          );
        }
        console.log(
          `[ASR OVERLAP] previousWindow=${new Date(previousWindow.start).toISOString()}..${new Date(previousWindow.end).toISOString()} ` +
            `overlapMs=${overlapMs.toFixed(0)} newWindow=${new Date(overlapStart).toISOString()}..${new Date(now).toISOString()}`
        );

        // The new buffer already contains overlapMs of (re-sent) audio, so
        // the next chunk's "how much has accumulated" clock has to start
        // from there, not from now - otherwise MAX_CHUNK_MS would measure
        // only NEW capture time and each chunk would end up overlapMs
        // longer than intended.
        this.hasUncommittedAudio = overlapChunks.length > 0;
        this.sinceLastCommitAt = overlapStart;
        this.quietSinceMs = null;
      }, 200);

      // Safety net, two conditions: (1) the buffer has a dangling fragment
      // and nothing new has arrived in a while — speaker went quiet, stream
      // ended, etc.; (2) deltas KEEP arriving but a sentence boundary never
      // shows up — confirmed in testing: differences in audio quality
      // between capture methods made this common enough on one client that
      // it ran on indefinitely, mashing fragments from separate chunks
      // together with no translation ever firing. Either way, flush rather
      // than hold out for punctuation that isn't coming.
      const MAX_BUFFER_AGE_MS = 8000;
      this.idleFlushTimer = setInterval(() => {
        if (!this.textBuffer) return;
        const idleFor = Date.now() - this.lastDeltaAt;
        const bufferAge = Date.now() - this.textBufferStartedAt;
        if (idleFor > 4000 || bufferAge > MAX_BUFFER_AGE_MS) {
          this.emitSentence(this.textBuffer);
          this.textBuffer = "";
          this.textBufferStartedAt = null;
          this.textBufferContributions = [];
        }
      }, 2000);

      // Flushes elapsed listening time into today's usage tally periodically
      // (not just once at the end) so a single long-running session can't
      // blow straight through the daily cap before anything notices — this
      // check is what actually enforces the limit mid-session, not just at
      // connection time.
      this.usageCheckTimer = setInterval(() => {
        const now = Date.now();
        const deltaMs = now - this.lastUsageFlushAt;
        this.lastUsageFlushAt = now;
        const { userMinutes, globalMinutes } = addUsageMs(this.userId, deltaMs);
        const userDailyLimit = dailyLimitForUser(this.userId);
        if (userMinutes >= userDailyLimit) {
          sendJson(this.clientWs, {
            type: "error",
            code: "daily_limit_reached",
            message: `Osiagnieto dzienny limit nasluchu (${userDailyLimit} min). Wroc jutro - plan Pro z wyzszym limitem pojawi sie wkrotce.`,
          });
          this.stop();
          this.clientWs.close();
        } else if (globalMinutes >= MAX_GLOBAL_MINUTES_PER_DAY) {
          sendJson(this.clientWs, {
            type: "error",
            message: "Dzienny limit calej aplikacji zostal wyczerpany. Sprobuj jutro.",
          });
          this.stop();
          this.clientWs.close();
        }
      }, 30000);
    });

    upstream.on("message", (raw) => {
      console.log("[openai] event:", raw.toString());
      this.handleUpstreamEvent(raw);
    });

    upstream.on("error", (err) => {
      console.error("[openai] ws error:", err.message);
      sendJson(this.clientWs, { type: "error", message: `Blad ASR: ${err.message}` });
    });

    upstream.on("close", (code, reason) => {
      console.log(`[openai] transcription session closed (${code}) ${reason}`);
    });
  }

  handleUpstreamEvent(raw) {
    let event;
    try {
      event = JSON.parse(raw.toString());
    } catch {
      return;
    }

    // TEMPORARY: OpenAI includes a `usage` object on some events once a
    // transcription item completes — surfacing it here (whatever shape it
    // turns out to have) means a single real test session gives us the
    // actual token counts to price against, instead of the estimate in the
    // cost audit. Grep server logs for "[USAGE]" after a test run.
    if (event.usage) {
      console.log(`[USAGE][${event.type}]`, JSON.stringify(event.usage));
      this.usage.asrAudioInputTokens += event.usage.input_token_details?.audio_tokens || 0;
      this.usage.asrOutputTokens += event.usage.output_tokens || 0;
    }

    switch (event.type) {
      case "conversation.item.input_audio_transcription.delta": {
        sendJson(this.clientWs, { type: "transcript_delta", text: event.delta || "" });
        this.lastDeltaAt = Date.now();

        // Audio overlap (see forceCommitTimer/OVERLAP_MS) means a NEW
        // item's first words are a near-duplicate of the previous item's
        // last words - resolve (and strip) that duplicate once, right at
        // the seam, before anything from this item reaches textBuffer.
        if (event.item_id && event.item_id !== this.currentDeltaItemId) {
          this.currentDeltaItemId = event.item_id;
          this.dedupResolved = false;
          this.pendingDedupRaw = "";
        }

        if (!this.dedupResolved) {
          this.pendingDedupRaw += event.delta || "";
          const result = tryResolveOverlap(this.pendingDedupRaw, this.lastItemTranscript, OVERLAP_MAX_WORDS);
          if (result.resolved) {
            this.dedupResolved = true;
            if (result.removedText) {
              console.log(
                `[ASR DEDUP] previous="${tailWords(this.lastItemTranscript, OVERLAP_MAX_WORDS)}" ` +
                  `current="${this.pendingDedupRaw}" removed="${result.removedText}"`
              );
            }
            this.feedSentenceText(result.remainder, event.item_id);
          }
          // Not resolved yet: wait for more deltas before emitting anything
          // from this item - see completed handler for the force-resolve
          // fallback on a very short item that never accumulates enough
          // words to resolve here.
          break;
        }

        this.feedSentenceText(event.delta || "", event.item_id);
        break;
      }

      case "conversation.item.input_audio_transcription.completed": {
        // TEMPORARY diagnostic: pinpoint whether a phrase missing from the
        // transcript corresponds to a real quiet/silent stretch inside this
        // item's audio window, or to genuine speech the model just didn't
        // transcribe. The Realtime transcription API gives no word-level
        // timestamps (completed only has the full transcript + usage), so
        // this reconstructs the closest available substitute: a per-500ms
        // RMS amplitude profile of the audio we actually sent, from the
        // same audioRing/itemAudioWindows bookkeeping clip capture uses.
        const debugWindow = this.itemAudioWindows.get(event.item_id);
        if (debugWindow) {
          const chunksInWindow = this.audioRing.filter((c) => c.ts >= debugWindow.start && c.ts <= debugWindow.end);
          const BUCKET_MS = 500;
          const buckets = [];
          for (const chunk of chunksInWindow) {
            const bucketIndex = Math.floor((chunk.ts - debugWindow.start) / BUCKET_MS);
            if (!buckets[bucketIndex]) buckets[bucketIndex] = { sumSquares: 0, samples: 0 };
            const samples = chunk.buf.length / 2;
            for (let i = 0; i < samples; i++) {
              const sample = chunk.buf.readInt16LE(i * 2);
              buckets[bucketIndex].sumSquares += sample * sample;
            }
            buckets[bucketIndex].samples += samples;
          }
          const profile = buckets
            .map((b, i) => `${((i * BUCKET_MS) / 1000).toFixed(1)}s:${b ? Math.round(Math.sqrt(b.sumSquares / b.samples)) : "-"}`)
            .join(" ");
          const audioSentMs = chunksInWindow.reduce((sum, c) => sum + (c.buf.length / 2 / TARGET_SAMPLE_RATE) * 1000, 0);
          console.log(
            `[ASR WINDOW DEBUG] item=${event.item_id} start=${new Date(debugWindow.start).toISOString()} ` +
              `end=${new Date(debugWindow.end).toISOString()} durationMs=${(debugWindow.end - debugWindow.start).toFixed(0)} ` +
              `audioSentToASR=${audioSentMs.toFixed(0)} transcript="${event.transcript || ""}"`
          );
          console.log(`[ASR AMPLITUDE PROFILE] item=${event.item_id} (500ms buckets, RMS, amplitude<150=silence-would-drop) ${profile}`);
        }

        if (event.item_id === this.currentDeltaItemId) {
          // Edge case: a very short item whose total word count never
          // reached OVERLAP_MAX_WORDS, so the delta handler never got to
          // resolve dedup for it - force-resolve now (no more deltas for
          // this item are coming), against the PREVIOUS item's transcript,
          // before that gets overwritten below.
          if (!this.dedupResolved) {
            const result = tryResolveOverlap(this.pendingDedupRaw, this.lastItemTranscript, OVERLAP_MAX_WORDS, true);
            this.dedupResolved = true;
            if (result.removedText) {
              console.log(
                `[ASR DEDUP] previous="${tailWords(this.lastItemTranscript, OVERLAP_MAX_WORDS)}" ` +
                  `current="${this.pendingDedupRaw}" removed="${result.removedText}" (forced at completion)`
              );
            }
            this.feedSentenceText(result.remainder, event.item_id);
          }
          // The authoritative full text for this item - used as the overlap
          // source for the NEXT item's dedup (more reliable than re-summing
          // our own delta accumulation, which this mostly should match).
          this.lastItemTranscript = event.transcript || this.pendingDedupRaw || this.lastItemTranscript;
        }
        // No per-item flush here otherwise — a completed turn (natural VAD
        // end OR a forced periodic commit) doesn't mean the current
        // sentence is actually finished. The idle-flush timer is what
        // eventually sends a trailing fragment if nothing follows it.
        break;
      }

      case "input_audio_buffer.committed": {
        // hasUncommittedAudio/sinceLastCommitAt are NOT reset here anymore -
        // forceCommitTimer (the only thing that ever sends a commit now
        // that server_vad is disabled) already sets both correctly,
        // including the overlap backdating. Resetting them again here, a
        // moment later when this ack arrives, used to silently undo that.
        // Commits are acknowledged in the same order we sent them, so the
        // oldest queued window is always the one this event_id belongs to.
        const window = this.pendingCommitWindows.shift();
        if (window && event.item_id) {
          this.itemAudioWindows.set(event.item_id, window);
          const MAX_TRACKED_ITEMS = 100;
          if (this.itemAudioWindows.size > MAX_TRACKED_ITEMS) {
            this.itemAudioWindows.delete(this.itemAudioWindows.keys().next().value);
          }
        }
        break;
      }

      case "error":
        if (event.error?.code === "input_audio_buffer_commit_empty") {
          // Benign race: our forced-commit timer and OpenAI's own VAD both
          // decided to commit around the same moment, and VAD's commit won
          // — the buffer genuinely has nothing left. Not a real problem,
          // just means our tracking thought there was still audio pending;
          // clear it so the timer doesn't immediately retry the same thing.
          this.hasUncommittedAudio = false;
          break;
        }
        console.error("[openai] error event:", JSON.stringify(event));
        sendJson(this.clientWs, {
          type: "error",
          message: event.error?.message || "Nieznany blad OpenAI Realtime API",
        });
        break;

      default:
        // Inne typy eventow (np. sygnaly VAD) na razie ignorujemy.
        break;
    }
  }

  /** Feeds (already dedup-resolved) text into the cross-item sentence
   * buffer and splits off any complete sentences - exactly the body the
   * delta handler used to run directly on every delta, now shared between
   * that normal path and the dedup-resolution path (which hands over a
   * bigger first bite once the overlap boundary is found, then reverts to
   * per-delta calls for the rest of the item). Logic itself is unchanged
   * from before the overlap work. */
  feedSentenceText(text, itemId) {
    if (!text) return;
    let toAppend = text;
    if (!this.textBuffer) {
      this.textBufferStartedAt = Date.now();
    } else if (itemId !== this.lastFedItemId && !/\s$/.test(this.textBuffer) && !/^\s/.test(text)) {
      // Crossing into a new item's text while textBuffer still holds an
      // unfinished sentence from the previous one - OpenAI's first delta
      // of a new item never carries a leading space (confirmed in every
      // item in a real test log: "The", "This", "where", "No", "work",
      // "What's"...), so without this the two items' text fuses into one
      // unreadable run ("...extremely powerful.where you had..."). Scoped
      // to exactly this item-boundary crossing - never between two deltas
      // of the SAME item, where a missing space is often intentional
      // (e.g. "Open" + "AI" -> "OpenAI").
      toAppend = " " + text;
    }
    this.lastFedItemId = itemId;
    this.textBuffer += toAppend;
    this.textBufferContributions.push({ itemId, text: toAppend });

    const { sentences, remainder } = splitCompleteSentences(this.textBuffer);
    const completeLen = this.textBuffer.length - remainder.length;
    let searchFrom = 0;
    for (const sentence of sentences) {
      // Sentences lose their exact offsets once splitCompleteSentences
      // re-splits/trims them - indexOf recovers each one's true starting
      // position in textBuffer so it can be mapped back to the item that
      // actually contributed that point, instead of all sentences from
      // this call sharing one guess (the bug this replaces).
      const idx = this.textBuffer.indexOf(sentence, searchFrom);
      const startOffset = idx >= 0 ? idx : searchFrom;
      const startItemId = itemIdAtOffset(this.textBufferContributions, startOffset);
      this.emitSentence(sentence, itemId, startItemId);
      searchFrom = startOffset + sentence.length;
    }
    this.textBuffer = remainder;
    this.textBufferContributions = consumeContributions(this.textBufferContributions, completeLen);
    if (!this.textBuffer) {
      this.textBufferStartedAt = null;
    }
  }

  /** Filters and forwards one sentence-sized chunk of transcript, same checks as before, just now called once per sentence instead of once per whole VAD turn. */
  emitSentence(text, endItemId, startItemId) {
    const trimmed = text.trim();
    // Single-character transcripts are almost always ASR noise from a
    // spurious VAD-triggered segment (silence, breath, background hum).
    if (trimmed.length > 1 && !this.isScriptOutlier(trimmed)) {
      const segmentId = ++this.segmentCounter;
      sendJson(this.clientWs, {
        type: "transcript_final",
        text: trimmed,
        segmentId,
        // Elapsed listening time when this sentence completed - shown as a
        // timestamp per row in the transcript, so a long session reads like
        // Spotify's own podcast transcript (time markers you can scan to
        // find roughly where you heard something) instead of one wall of text.
        elapsedMs: Date.now() - this.startedAt,
      });
      // Short/pronoun-only sentences ("Yo.", "Si.") are unintelligible in
      // isolation - give the translator the couple of sentences right
      // before this one as disambiguating context (see translate()), same
      // idea as checkSentenceConfidence's own lookback window below.
      this.translate(trimmed, segmentId, this.recentSourceSentences.slice(-2));
      this.recentSourceSentences.push(trimmed);
      if (this.recentSourceSentences.length > 5) this.recentSourceSentences.shift();
      this.captureClip(segmentId, trimmed, startItemId, endItemId);
      // Fire-and-forget, same pattern as abTestBatchTranscribe above - never
      // blocks the live transcript/translation. See checkSentenceConfidence.
      this.checkSentenceConfidence(segmentId, trimmed).catch((err) => {
        console.error(`[CONFIDENCE] segment=${segmentId} failed: ${err.message}`);
      });
    }
  }

  /**
   * Slices the rolling audio ring down to the window this sentence was
   * actually heard in, instead of grabbing whatever's in the ring at this
   * instant — approximated from when its text started arriving
   * (textBufferStartedAt, set right before this batch's delta loop) to now,
   * padded with a margin on each side. The margin is asymmetric: delta
   * timing lags true speech onset more than it lags the end (our custom
   * commit timer can batch up to 6s of audio before OpenAI even starts
   * transcribing it), so the "before" side needs more slack or early words
   * get clipped off. This is a real approximation, not a sample-accurate
   * cut — the [CLIP CAPTURE] log below exists specifically so we can look
   * at real sessions and see whether it's actually landing on the right
   * audio before trusting it further.
   */
  captureClip(segmentId, text, startItemId, endItemId) {
    const MAX_CLIP_SEGMENTS = 80;
    const now = Date.now();

    // Prefer REAL audio windows on both ends (see pendingCommitWindows/
    // itemAudioWindows) — we control commit timing ourselves, so these are
    // actual timestamps, not guesses:
    //   - start: the window of the commit whose audio produced the character
    //     THIS sentence actually starts at (startItemId, resolved per-sentence
    //     in feedSentenceText via textBufferContributions - not a single
    //     session-wide scalar, which previously let a later sentence reuse an
    //     earlier one's start item; see the constructor comment).
    //   - end: the window of the commit whose audio produced the delta that
    //     completed the sentence (endItemId, passed in from emitSentence).
    // Small safety margins only, since these are accurate now - our commits
    // land on natural pauses (QUIET_HOLD_MS), so speech genuinely starts/
    // ends right around each window's recorded edge. Previously the end
    // side used `now + 2000ms` (a flat guess from processing time), which
    // reliably overshot into the next sentence once the start side got
    // precise enough to expose it - confirmed in testing: clips starting
    // correctly but running a few seconds past where the saved sentence
    // actually ends.
    const startWindow = startItemId ? this.itemAudioWindows.get(startItemId) : null;
    const endWindow = endItemId ? this.itemAudioWindows.get(endItemId) : null;
    const usingRealWindow = Boolean(startWindow && endWindow);

    // Fail closed: startItemId says exactly which item this sentence should
    // start at, but if that item's window already fell out of
    // itemAudioWindows (long session, MAX_TRACKED_ITEMS eviction) we can no
    // longer verify where the audio actually starts - attaching a clip built
    // from a guess is exactly the wrong-sentence-audio failure this is
    // fixing, so skip the clip entirely rather than silently mis-attaching
    // one. The time-based fallback below stays only for startItemId itself
    // being null/undefined - the one legitimate case (the idle-flush safety
    // net in start() calls emitSentence with no item at all for a stuck
    // fragment that never got a sentence boundary).
    if (startItemId && !startWindow) {
      console.log(
        `[CLIP CAPTURE] segment=${segmentId} text="${text}" skipped: startItemId=${startItemId} has no known window (evicted or unresolved)`
      );
      return;
    }
    const windowStart = startWindow ? startWindow.start - 300 : (this.textBufferStartedAt || now) - 4000;
    const windowEnd = endWindow ? endWindow.end + 300 : now + 2000;

    const chunksInWindow = this.audioRing.filter((c) => c.ts >= windowStart && c.ts <= windowEnd);
    const oldestInRing = this.audioRing[0]?.ts ?? null;
    // "Available" means the ring actually reached back far enough to cover
    // the window's start, not just that we found SOME audio — a partial
    // clip that's silently missing its first two seconds is exactly the
    // bad-sync failure mode we're trying to catch, not paper over.
    const bufferAvailable = oldestInRing !== null && oldestInRing <= windowStart + 500;
    const clipBuffer = chunksInWindow.length ? Buffer.concat(chunksInWindow.map((c) => c.buf)) : null;
    const clipDurationMs = clipBuffer ? (clipBuffer.length / 2 / TARGET_SAMPLE_RATE) * 1000 : 0;

    console.log(
      `[CLIP CAPTURE] segment=${segmentId} text="${text}" usingRealWindow=${usingRealWindow} ` +
        `windowStart=${new Date(windowStart).toISOString()} windowEnd=${new Date(windowEnd).toISOString()} ` +
        `bufferAvailable=${bufferAvailable} clipDurationMs=${clipDurationMs.toFixed(0)} chunks=${chunksInWindow.length}`
    );

    if (!clipBuffer) return;
    this.segmentClips.set(segmentId, { buffer: clipBuffer, windowStart, windowEnd, bufferAvailable, clipDurationMs });
    if (this.segmentClips.size > MAX_CLIP_SEGMENTS) {
      this.segmentClips.delete(this.segmentClips.keys().next().value);
    }

    // Fire-and-forget: see AB_TEST_BATCH_TRANSCRIBE above. Not awaited -
    // this function returns immediately either way, so the realtime
    // pipeline's timing is identical whether this is on or off.
    if (AB_TEST_BATCH_TRANSCRIBE) {
      this.abTestBatchTranscribe(segmentId, text, clipBuffer).catch((err) => {
        console.error(`[AB TEST BATCH] segment=${segmentId} failed: ${err.message}`);
      });
    }
  }

  /**
   * TEMPORARY diagnostic (see AB_TEST_BATCH_TRANSCRIBE): sends the exact
   * same audio clipBuffer captureClip() just built - the same bytes the
   * Realtime pipeline heard for this sentence - as ONE single-shot request
   * to OpenAI's standard (non-Realtime) /v1/audio/transcriptions endpoint,
   * with no chunking/overlap/dedup of ours involved at all. Logs the result
   * next to what the live Realtime pipeline produced for the same audio, so
   * the two can be compared directly for the same spoken content.
   */
  async abTestBatchTranscribe(segmentId, realtimeText, clipBuffer) {
    const wav = pcm16ToWav(clipBuffer, TARGET_SAMPLE_RATE);
    const form = new FormData();
    form.append("file", new Blob([wav], { type: "audio/wav" }), `segment-${segmentId}.wav`);
    form.append("model", TRANSCRIBE_MODEL);
    if (this.sourceLang) form.append("language", this.sourceLang);

    const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${OPENAI_API_KEY}` },
      body: form,
    });
    const body = await res.json();
    if (!res.ok) {
      console.error(`[AB TEST BATCH] segment=${segmentId} httpStatus=${res.status} error=${JSON.stringify(body)}`);
      return;
    }
    console.log(
      `[AB TEST BATCH] segment=${segmentId} clipDurationMs=${((clipBuffer.length / 2 / TARGET_SAMPLE_RATE) * 1000).toFixed(0)} ` +
        `realtimeText="${realtimeText}" batchText="${body.text || ""}"`
    );
  }

  /**
   * True if `text` is a short burst in a writing system this session hasn't
   * actually been using — almost always the transcribe model hallucinating
   * over silence/noise/music rather than real speech. Longer stretches in a
   * different script are let through (a genuine switch to another language
   * doesn't look like a two-word hallucination), and nothing is flagged
   * until a dominant script has clearly established itself from real
   * segments, so this never hardcodes an expected source language.
   */
  isScriptOutlier(text) {
    const script = detectScript(text);
    const total = Object.values(this.scriptCounts).reduce((sum, n) => sum + n, 0);

    if (total >= 3) {
      const [dominantScript, dominantCount] = Object.entries(this.scriptCounts).sort((a, b) => b[1] - a[1])[0];
      if (dominantCount / total >= 0.7 && script !== dominantScript && text.length < 20) {
        console.log(`[filter] dropped script-outlier segment (${script} vs dominant ${dominantScript}): "${text}"`);
        return true;
      }
    }

    this.scriptCounts[script] = (this.scriptCounts[script] || 0) + 1;
    return false;
  }

  sendAudioChunk(base64Audio) {
    this.recentAmplitude = pcm16RmsAmplitude(base64Audio);

    // True silence (paused video, muted tab, nothing playing) is never
    // forwarded to the transcribe model at all. ASR models are well known
    // to hallucinate text over pure silence — with OpenAI's own server_vad
    // disabled (see start(), above), nothing else recognizes "this isn't
    // speech" anymore, so this is now the only thing standing between a
    // quiet tab and a stream of garbage transcripts. Comfortably below
    // QUIET_AMPLITUDE (which only needs to catch a brief pause between
    // words), so real speech — including quiet speech — still goes through.
    const SILENCE_THRESHOLD = 150;
    if (this.recentAmplitude < SILENCE_THRESHOLD) {
      // TEMPORARY diagnostic: confirms/refutes whether genuine (quiet) speech
      // is being dropped here before it ever reaches audioRing/OpenAI - a
      // chunk lost this way cannot be recovered by the overlap mechanism,
      // since overlap only resends audio already in audioRing.
      console.log(
        `[ASR SILENCE-DROP] ts=${new Date().toISOString()} amplitude=${this.recentAmplitude.toFixed(0)} threshold=${SILENCE_THRESHOLD}`
      );
      return;
    }

    const rawBuffer = Buffer.from(base64Audio, "base64");

    // TEMPORARY: total real speech audio actually forwarded to the ASR
    // model (silence already excluded above) — the other half of the
    // [USAGE] measurement, since OpenAI's own usage counters are priced per
    // audio token, not per second, and we want the $/minute conversion.
    const chunkMs = (rawBuffer.length / 2 / TARGET_SAMPLE_RATE) * 1000;
    this.sentAudioMs += chunkMs;

    // Rolling window for clip extraction (see emitSentence) — timestamped
    // per chunk so a clip can be sliced to the actual window a sentence was
    // heard in, not just "whatever's in the buffer right now". Only real
    // speech needs to go in here, which the silence check above already
    // guarantees, so clips don't end up mostly dead air.
    const MAX_RING_MS = 20000;
    this.audioRing.push({ ts: Date.now(), buf: rawBuffer });
    this.audioRingMs += chunkMs;
    while (this.audioRingMs > MAX_RING_MS && this.audioRing.length > 1) {
      const dropped = this.audioRing.shift();
      this.audioRingMs -= (dropped.buf.length / 2 / TARGET_SAMPLE_RATE) * 1000;
    }

    if (this.upstreamReady && this.upstream?.readyState === WebSocket.OPEN) {
      this.upstream.send(
        JSON.stringify({ type: "input_audio_buffer.append", audio: base64Audio })
      );
      this.hasUncommittedAudio = true;
    } else if (!this.closed && this.pendingAudio.length < 300) {
      // Capped so a stuck/never-opening upstream connection can't grow this
      // unbounded; 300 chunks is roughly a minute of buffered audio.
      this.pendingAudio.push(base64Audio);
    }
  }

  async translate(sourceText, segmentId, contextSentences = [], attempt = 1) {
    const MAX_ATTEMPTS = 3;
    const RETRY_DELAY_MS = [500, 1500]; // before attempt 2 and attempt 3

    // Short/pronoun-only sentences ("Yo.", "Si.") read as nonsense without
    // whatever came right before them - fold in the last couple of source
    // sentences as context, but make it unmistakable that only the LAST
    // one gets translated, so the model doesn't start translating the
    // context too or echoing it back.
    const userContent = contextSentences.length
      ? `Poprzednie zdania (tylko kontekst, NIE tlumacz ich):\n${contextSentences
          .map((s) => `"${s}"`)
          .join("\n")}\n\nNowe zdanie do przetlumaczenia:\n"${sourceText}"`
      : sourceText;

    try {
      const response = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${OPENAI_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: TRANSLATION_MODEL,
          stream: true,
          // TEMPORARY: streaming responses omit token usage unless asked for
          // explicitly — this is the other half of the [USAGE] cost
          // measurement (text side; audio side is logged in
          // handleUpstreamEvent/sendAudioChunk above).
          stream_options: { include_usage: true },
          temperature: 0.2,
          messages: [
            {
              role: "system",
              content: `Jestes tlumaczem napisow na zywo. Przetlumacz NOWE zdanie${
                this.sourceLang ? ` z jezyka ${this.sourceLang}` : ""
              } na jezyk docelowy: ${this.targetLang}. Jesli dostaniesz tez poprzednie zdania jako kontekst, ` +
                `uzyj ich WYLACZNIE zeby poprawnie zrozumiec zaimki/odniesienia w nowym zdaniu - nie tlumacz ` +
                `ich ani nie wlaczaj do odpowiedzi. Odpowiedz WYLACZNIE tlumaczeniem nowego zdania, bez ` +
                `cudzyslowow i komentarzy.`,
            },
            { role: "user", content: userContent },
          ],
        }),
      });

      if (!response.ok || !response.body) {
        const errText = await response.text().catch(() => "");
        const err = new Error(`HTTP ${response.status}: ${errText}`);
        err.retryable = response.status === 429 || response.status >= 500;
        throw err;
      }

      let translated = "";
      for await (const chunk of sseLines(response.body)) {
        if (chunk === "[DONE]") break;
        try {
          const parsed = JSON.parse(chunk);
          const token = parsed.choices?.[0]?.delta?.content;
          if (token) {
            translated += token;
            sendJson(this.clientWs, { type: "translation_delta", text: token, segmentId });
          }
          if (parsed.usage) {
            console.log(`[USAGE][translation]`, JSON.stringify(parsed.usage));
            this.usage.translationInputTokens += parsed.usage.prompt_tokens || 0;
            this.usage.translationOutputTokens += parsed.usage.completion_tokens || 0;
          }
        } catch {
          // pomijamy niepelne/nieparsowalne fragmenty SSE
        }
      }

      this.translationRequests++;
      sendJson(this.clientWs, { type: "translation_final", text: translated, segmentId });
    } catch (err) {
      // Network-level failures (fetch throwing outright, e.g. a dropped
      // connection) and rate-limit/server errors are almost always transient
      // — a blind retry fixes most of them. A real client-side problem
      // (bad API key, malformed request) is marked non-retryable above and
      // fails immediately instead of retrying something that can't succeed.
      const retryable = err.retryable !== false;
      if (retryable && attempt < MAX_ATTEMPTS) {
        console.warn(`[translate] attempt ${attempt} failed (${err.message}), retrying...`);
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS[attempt - 1]));
        return this.translate(sourceText, segmentId, contextSentences, attempt + 1);
      }

      console.error("[translate] error:", err.message);
      // Scoped to this segment (not a generic status-bar message) so the
      // client can mark exactly the one row that failed, instead of
      // leaving that row's translation blank forever while an unrelated
      // banner flashes somewhere else on screen.
      sendJson(this.clientWs, { type: "translation_error", segmentId, message: err.message });
    }
  }

  /**
   * Classifies whether a completed sentence reads like real, coherent
   * speech or like ASR noise/hallucination (e.g. "Uyghurs in the world
   * right now." or "The queer forefying prediction" - both confirmed
   * live tonight: neither came from our own overlap/dedup, both were the
   * model's raw output). A dictionary/spellcheck can't catch most of
   * these - they're real English words, just contextually meaningless -
   * so this asks the same translation model to judge coherence instead.
   * Fire-and-forget from emitSentence: never blocks or delays the live
   * transcript/translation either way. Result is both pushed to the
   * client (so an already-rendered line can be flagged after the fact)
   * and cached in segmentConfidence so a later "Zapamietaj" save can
   * carry the flag into the saved phrase - DIUBI would otherwise explain
   * and translate nonsense with the same calm confidence as real speech.
   */
  async checkSentenceConfidence(segmentId, text) {
    const MAX_TRACKED = 80;
    try {
      const response = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${OPENAI_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: TRANSLATION_MODEL,
          temperature: 0,
          max_tokens: 1,
          messages: [
            {
              role: "system",
              content:
                "Oceniasz jedno zdanie z automatycznej transkrypcji mowy na żywo. " +
                "Czy brzmi jak spójna, naturalna wypowiedź, czy jak błąd/halucynacja " +
                'rozpoznawania mowy (przypadkowe, bezsensowne w kontekście słowa)? ' +
                'Odpowiedz WYŁĄCZNIE jednym słowem: "OK" albo "SUSPECT".',
            },
            { role: "user", content: text },
          ],
        }),
      });
      if (!response.ok) return;
      const body = await response.json();
      const verdict = (body.choices?.[0]?.message?.content || "").trim().toUpperCase();
      const lowConfidence = verdict.startsWith("SUSPECT");

      this.segmentConfidence.set(segmentId, lowConfidence);
      if (this.segmentConfidence.size > MAX_TRACKED) {
        this.segmentConfidence.delete(this.segmentConfidence.keys().next().value);
      }
      if (lowConfidence) {
        console.log(`[CONFIDENCE] segment=${segmentId} flagged as SUSPECT: "${text}"`);
      }
      sendJson(this.clientWs, { type: "transcript_confidence", segmentId, lowConfidence });
    } catch (err) {
      console.error(`[CONFIDENCE] segment=${segmentId} request failed: ${err.message}`);
    }
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.forceCommitTimer);
    clearInterval(this.idleFlushTimer);
    clearInterval(this.usageCheckTimer);
    if (this.upstream && this.upstream.readyState === WebSocket.OPEN) {
      this.upstream.close();
    }

    // Delayed, not immediate - the user can still be reading the last few
    // lines and clicking "Zapamietaj" on them for a bit after Stop, and
    // that save needs this session's segmentClips to still be reachable.
    setTimeout(() => activeSessionsById.delete(this.sessionId), 3 * 60 * 1000);

    // Final flush so a manually-stopped session's last partial minute still
    // counts — the 30s periodic flush above only catches whole intervals.
    addUsageMs(this.userId, Date.now() - this.lastUsageFlushAt);

    // TEMPORARY: wall-clock session length next to actual audio forwarded
    // and translation request count — paired with the [USAGE] token counts
    // logged above, this is everything needed to compute a real $/minute
    // figure from one test session.
    const sessionSec = (Date.now() - this.startedAt) / 1000;
    const costUSD =
      (this.usage.asrAudioInputTokens / 1e6) * PRICING_USD_PER_1M.asrAudioIn +
      (this.usage.asrOutputTokens / 1e6) * PRICING_USD_PER_1M.asrTextOut +
      (this.usage.translationInputTokens / 1e6) * PRICING_USD_PER_1M.translateIn +
      (this.usage.translationOutputTokens / 1e6) * PRICING_USD_PER_1M.translateOut;
    const costPerMinuteUSD = sessionSec > 0 ? costUSD / (sessionSec / 60) : 0;
    console.log(
      `[USAGE SUMMARY] session=${sessionSec.toFixed(1)}s audioSentToASR=${(this.sentAudioMs / 1000).toFixed(
        1
      )}s translationRequests=${this.translationRequests} segments=${this.segmentCounter} ` +
        `tokens(asrAudioIn=${this.usage.asrAudioInputTokens},asrOut=${this.usage.asrOutputTokens},` +
        `translateIn=${this.usage.translationInputTokens},translateOut=${this.usage.translationOutputTokens}) ` +
        `estimatedCostUSD=${costUSD.toFixed(5)} costPerMinuteUSD=${costPerMinuteUSD.toFixed(5)}`
    );
  }
}

/** RMS amplitude of a base64-encoded PCM16 chunk, used to find micro-pauses between words. */
function pcm16RmsAmplitude(base64Audio) {
  const buffer = Buffer.from(base64Audio, "base64");
  const samples = buffer.length / 2;
  if (samples === 0) return 0;

  let sumSquares = 0;
  for (let i = 0; i < samples; i++) {
    const sample = buffer.readInt16LE(i * 2);
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / samples);
}

/**
 * Splits off every complete sentence from `text`, keeping only a trailing
 * fragment (not yet followed by punctuation+space, so possibly still
 * mid-word) as the remainder to keep accumulating. Punctuation right at the
 * very end of the buffer is deliberately NOT treated as a split point —
 * more of the same sentence could still be streaming in.
 */
function splitCompleteSentences(text) {
  const boundary = /[.!?]+\s/g;
  let lastEnd = -1;
  let match;
  while ((match = boundary.exec(text))) {
    lastEnd = match.index + match[0].length;
  }
  if (lastEnd === -1) return { sentences: [], remainder: text };

  const complete = text.slice(0, lastEnd);
  const remainder = text.slice(lastEnd);
  const sentences = complete
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return { sentences, remainder };
}

/** Finds which item_id contributed the character at `offset` within the
 * textBuffer that `contributions` ({itemId, text}[]) represents - used to
 * find a sentence's true start item instead of assuming the whole buffer
 * has one owner. Offset at/past the end falls back to the last
 * contribution, which only matters for an edge case (offset === full
 * length) that normal sentence-start lookups never hit. */
function itemIdAtOffset(contributions, offset) {
  let pos = 0;
  for (const c of contributions) {
    pos += c.text.length;
    if (offset < pos) return c.itemId;
  }
  return contributions.length ? contributions[contributions.length - 1].itemId : null;
}

/** Drops/trims `contributions` entries fully covered by the first
 * `consumedLen` characters (the part just split off into complete
 * sentences), keeping only what's still unconsumed in textBuffer's
 * remainder - the per-item equivalent of `textBuffer = remainder`. */
function consumeContributions(contributions, consumedLen) {
  let pos = 0;
  const kept = [];
  for (const c of contributions) {
    const end = pos + c.text.length;
    if (end > consumedLen) {
      const sliceStart = Math.max(0, consumedLen - pos);
      kept.push(sliceStart > 0 ? { itemId: c.itemId, text: c.text.slice(sliceStart) } : c);
    }
    pos = end;
  }
  return kept;
}

/** Splits `text` into `{ word, start, end }` tokens on whitespace, keeping
 * each word's character offsets - needed so a dedup match can be stripped
 * from the ORIGINAL text (preserving its exact casing/punctuation/spacing)
 * rather than reconstructed from a normalized copy. */
function tokenizeWithPositions(text) {
  const tokens = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(text))) {
    tokens.push({ word: m[0], start: m.index, end: m.index + m[0].length });
  }
  return tokens;
}

/** Lowercases and strips punctuation for comparison only - "OpenAI's," and
 * "openai s" should count as the same word when deciding whether the start
 * of a new ASR chunk is a re-transcription of the overlap audio, not when
 * deciding what text to actually keep. */
function normalizeWordForCompare(word) {
  return word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** True if two already-normalized words should count as "the same word" at
 * a dedup boundary. Exact match always counts; additionally, one being a
 * short prefix of the other counts too - confirmed necessary in testing:
 * re-transcribing the SAME overlapped audio twice isn't perfectly
 * deterministic, and produced "work" the second time where the first had
 * produced "worked". Guarded narrowly (shorter word >=3 chars, length gap
 * <=3) so this doesn't start treating short, common, genuinely different
 * words (e.g. "a"/"an", "is"/"in") as matches. */
function wordsRoughlyMatch(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  return shorter.length >= 3 && longer.length - shorter.length <= 3 && longer.startsWith(shorter);
}

/** Returns the last `maxWords` words of `text`, for the [ASR DEDUP] log line. */
function tailWords(text, maxWords) {
  const words = (text || "").trim().split(/\s+/).filter(Boolean);
  return words.slice(-maxWords).join(" ");
}

/**
 * Finds and strips a duplicate overlap at the START of `pendingRaw` that
 * matches the END of `previousTranscript` - the text-side half of the
 * audio-overlap fix (see OVERLAP_MS in TranscriptionSession.start()):
 * resending the tail of each committed chunk's audio as the start of the
 * next one gives the model acoustic context for a word straddling the cut,
 * but it also means the new chunk's first words are a re-transcription of
 * words we already emitted from the previous chunk. This finds the longest
 * prefix of the new (complete, whitespace-terminated) words that exactly
 * matches a suffix of the previous transcript's last `maxOverlapWords`
 * words, case/punctuation-insensitively, and reports that prefix as
 * `removedText` - the remainder is everything after it, verbatim.
 *
 * Waits for more deltas (`resolved: false`) until either a match is found,
 * enough words have arrived to rule one out, or `final` says no more
 * deltas are coming for this item (end-of-item fallback).
 */
function tryResolveOverlap(pendingRaw, previousTranscript, maxOverlapWords, final = false) {
  if (!previousTranscript || !previousTranscript.trim()) {
    return { resolved: true, removedText: "", remainder: pendingRaw };
  }

  const tokens = tokenizeWithPositions(pendingRaw);
  const endsWithBoundary = final || /\s$/.test(pendingRaw);
  const completeCount = endsWithBoundary ? tokens.length : Math.max(0, tokens.length - 1);
  if (completeCount <= 0) {
    return final ? { resolved: true, removedText: "", remainder: pendingRaw } : { resolved: false };
  }

  const normPending = tokens.slice(0, completeCount).map((t) => normalizeWordForCompare(t.word));
  const prevWords = previousTranscript.trim().split(/\s+/).filter(Boolean);
  const tailNorm = prevWords.slice(-maxOverlapWords).map(normalizeWordForCompare);

  let bestK = 0;
  const maxK = Math.min(normPending.length, tailNorm.length);
  for (let k = maxK; k >= 1; k--) {
    const candidateWords = tailNorm.slice(tailNorm.length - k);
    const pendingWords = normPending.slice(0, k);
    if (candidateWords.length && candidateWords.every((w, i) => wordsRoughlyMatch(w, pendingWords[i]))) {
      bestK = k;
      break;
    }
  }

  if (bestK > 0) {
    const cutEnd = tokens[bestK - 1].end;
    return { resolved: true, removedText: pendingRaw.slice(0, cutEnd), remainder: pendingRaw.slice(cutEnd) };
  }
  if (final || completeCount >= maxOverlapWords) {
    return { resolved: true, removedText: "", remainder: pendingRaw };
  }
  return { resolved: false };
}

const SCRIPT_RANGES = [
  ["cyrillic", /[Ѐ-ӿ]/],
  ["arabic", /[؀-ۿ]/],
  ["hebrew", /[֐-׿]/],
  ["greek", /[Ͱ-Ͽ]/],
  ["devanagari", /[ऀ-ॿ]/],
  ["thai", /[฀-๿]/],
  ["hangul", /[가-힯ᄀ-ᇿ]/],
  ["hiragana_katakana", /[぀-ヿ]/],
  ["cjk", /[㐀-鿿豈-﫿]/],
];

/** Labels the dominant writing system in `text`; defaults to "latin" (covers
 * Spanish/English/German/etc., including accented characters). */
function detectScript(text) {
  for (const [script, pattern] of SCRIPT_RANGES) {
    if (pattern.test(text)) return script;
  }
  return "latin";
}

/** Iterates an SSE (text/event-stream) body, yielding each `data:` payload. */
async function* sseLines(body) {
  let buffer = "";
  for await (const chunk of body) {
    // fetch's response.body yields Uint8Array, not Node Buffer — Uint8Array's
    // own .toString() ignores the "utf8" arg and prints comma-joined byte
    // numbers instead, so every chunk decoded as garbage until wrapped here.
    buffer += Buffer.from(chunk).toString("utf8");
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line.startsWith("data:")) {
        yield line.slice(5).trim();
      }
    }
  }
}

function sendJson(ws, obj) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

server.listen(PORT, () => {
  console.log(`DIUBI realtime prototype listening on http://localhost:${PORT}`);
  if (!OPENAI_API_KEY) {
    console.warn("UWAGA: OPENAI_API_KEY nie jest ustawiony (patrz .env.example).");
  }
});
