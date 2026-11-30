// Spaced-repetition scheduling, kept entirely separate from trainingStats
// (see server.js POST /api/training/:id/attempt) - that field stays as-is
// for backward compatibility, this module adds a parallel `srs` field that
// actually drives when a phrase is due again. Dates are plain epoch-ms
// (UTC) throughout: comparing two absolute instants with <= is immune to
// DST and timezone shifts, so there's no local-midnight boundary to get
// wrong.
const DAY = 24 * 60 * 60 * 1000;

// Index = stage (1-5), value = days until due once that stage is reached.
// Index 0 is unused - stage 0 means "due now", there's no interval yet.
// Stage 5 is the ceiling - once there, further "good" ratings just
// re-confirm at the same 60-day interval rather than growing it further.
const STAGE_INTERVAL_DAYS = [null, 1, 4, 10, 30, 60];

/** Derives a default `srs` object for a phrase that doesn't have one yet -
 * read-time only, not persisted here (the caller persists it via
 * updatePhrase() the first time the phrase is actually rated, so a plain
 * GET never writes to disk and nothing is recomputed on server restart). */
function ensureSrs(phrase) {
  if (phrase.srs) return phrase.srs;
  const now = Date.now();
  const ts = phrase.trainingStats;
  if (ts?.mastered) {
    // Provisional: trust the old signal enough to start near the top, but
    // schedule a sooner-than-normal check-in rather than the full 60 days.
    return {
      status: "mastered",
      stage: 5,
      nextReviewAt: now + 30 * DAY,
      lastReviewedAt: ts.lastAttemptAt || now,
      reviewCount: ts.attempts || 0,
      lapseCount: 0,
      lastRating: "good",
    };
  }
  if (ts?.attempts > 0) {
    return {
      status: "learning",
      stage: 0,
      nextReviewAt: now,
      lastReviewedAt: ts.lastAttemptAt || now,
      reviewCount: ts.attempts,
      lapseCount: 0,
      lastRating: ts.lastResult === "correct" ? "good" : "forgot",
    };
  }
  return {
    status: "new",
    stage: 0,
    nextReviewAt: now,
    lastReviewedAt: null,
    reviewCount: 0,
    lapseCount: 0,
    lastRating: null,
  };
}

/** Pure state transition - same three ratings regardless of whether they
 * came from Powtorka's self-assessment or were derived from a Trening
 * quiz answer (see server.js POST /api/training/:id/attempt). */
function applySrsRating(srs, rating) {
  const now = Date.now();
  const prev = srs || ensureSrs({});

  if (rating === "good") {
    const stage = Math.min(prev.stage + 1, 5);
    return {
      status: stage >= 5 ? "mastered" : "learning",
      stage,
      nextReviewAt: now + STAGE_INTERVAL_DAYS[stage] * DAY,
      lastReviewedAt: now,
      reviewCount: prev.reviewCount + 1,
      lapseCount: prev.lapseCount,
      lastRating: "good",
    };
  }

  if (rating === "hard") {
    return {
      status: "learning",
      stage: prev.stage,
      nextReviewAt: now + 1 * DAY,
      lastReviewedAt: now,
      reviewCount: prev.reviewCount + 1,
      lapseCount: prev.lapseCount,
      lastRating: "hard",
    };
  }

  // "forgot"
  return {
    status: "learning",
    stage: 0,
    nextReviewAt: now + 1 * DAY,
    lastReviewedAt: now,
    reviewCount: prev.reviewCount + 1,
    lapseCount: prev.lapseCount + 1,
    lastRating: "forgot",
  };
}

/** A phrase is worth showing in Powtorka/Trening today if it's brand new
 * or its scheduled date has arrived - phrases scheduled for the future are
 * left out entirely rather than just deprioritized. */
function isDueOrNew(srs, now = Date.now()) {
  if (!srs || srs.status === "new") return true;
  return srs.nextReviewAt <= now;
}

module.exports = { DAY, ensureSrs, applySrsRating, isDueOrNew };
