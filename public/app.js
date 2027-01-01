const startBtn = document.getElementById("startBtn");
const stopBtn = document.getElementById("stopBtn");
const statusEl = document.getElementById("status");
const reelEl = document.getElementById("reel");
const reelWrapEl = reelEl.closest(".reel-wrap");
const expandTranscriptBtn = document.getElementById("expandTranscriptBtn");
const shareSourceBtn = document.getElementById("shareSourceBtn");
const targetLangInput = document.getElementById("targetLang");
const sourceBtns = document.querySelectorAll(".source-btn:not(:disabled)");
const sourceInputRow = document.getElementById("sourceInputRow");
const sourceUrlInput = document.getElementById("sourceUrlInput");
const loadSourceBtn = document.getElementById("loadSourceBtn");
const playerWrap = document.getElementById("playerWrap");
const notebookBtn = document.getElementById("notebookBtn");
const accountNavBtn = document.getElementById("accountNavBtn");
const powtorkaBtn = document.getElementById("powtorkaBtn");
const treningBtn = document.getElementById("treningBtn");
const trainingBanner = document.getElementById("trainingBanner");
const mojaNaukaBtn = document.getElementById("mojaNaukaBtn");
const backToStartBtn = document.getElementById("backToStartBtn");
const returnCard = document.getElementById("returnCard");
const assistantBtn = document.getElementById("assistantBtn");
const assistantStatus = document.getElementById("assistantStatus");
const newTabHint = document.getElementById("newTabHint");
const sourceSearchRow = document.getElementById("sourceSearchRow");
const sourceSearchInput = document.getElementById("sourceSearchInput");
const sourceSearchBtn = document.getElementById("sourceSearchBtn");
const sourceSearchResults = document.getElementById("sourceSearchResults");
const sourceSearchStatus = document.getElementById("sourceSearchStatus");
const tabPanels = document.querySelectorAll(".tab-panel");
const navBtns = document.querySelectorAll(".nav-btn[data-tab]");
const homeTrainingCard = document.getElementById("homeTrainingCard");
const homeStats = document.getElementById("homeStats");
const progressContent = document.getElementById("progressContent");

const TARGET_SAMPLE_RATE = 24000; // GA Realtime API requires >= 24000 Hz
// A full listening session (even a multi-hour video) should stay fully
// scrollable in Transkrypcja - raised well past any realistic session length.
// Still capped, not removed outright, so a session left running unattended
// for days can't grow the DOM without bound.
const MAX_ROWS_KEPT = 3000;

let ws = null;
let audioContext = null;
let processorNode = null;
let sourceNode = null;
let displayStream = null;
let currentSessionId = null; // from the server's "ready" message — lets a saved phrase point back to its audio clip
let sessionSavedCount = 0; // reset in openSocket(), shown in stop()'s end-of-session summary
let transcriptionCompletedTracked = false; // reset in openSocket(), fires transcription_completed once per session
// Sent right before the server closes the socket (daily limit hit, missing
// API key, etc). ws.onclose fires moments later and used to unconditionally
// overwrite the status bar with a generic "connection closed" - burying the
// one message that actually explained what happened.
let lastErrorMessage = null;

// Counts currently-playing saved clips. While capture is live (Start still
// active), getDisplayMedia is capturing THIS tab's audio output - including
// our own clip <audio> elements - so replaying a saved clip would otherwise
// get picked up as new incoming speech and re-transcribed/re-translated by
// the same session that's still listening (confirmed in testing: the exact
// saved sentence looping through the transcript several times in a row,
// once per playback). A counter, not a boolean, so overlapping playback
// (unlikely in this UI, but cheap to get right) can't under-count back to
// zero while another clip is still going.
let activeClipPlaybacks = 0;

function wireClipAudio(audioEl) {
  audioEl.addEventListener("play", () => {
    activeClipPlaybacks++;
  });
  const release = () => {
    activeClipPlaybacks = Math.max(0, activeClipPlaybacks - 1);
  };
  audioEl.addEventListener("pause", release);
  audioEl.addEventListener("ended", release);
}

// Rows are keyed by the server's segmentId so a translation always lands in
// the same row as its original sentence (and both share one scrollbar, so
// they can never drift out of sync). The in-progress sentence (before its
// segmentId is known) lives under the "pending" key and gets re-keyed once
// it finalizes.
const rows = new Map();

// segmentId -> true once the server's async coherence check (see
// checkSentenceConfidence in server.js) flags that sentence as likely ASR
// noise/hallucination rather than real speech. Kept client-side so it can
// still mark the row after transcript_final already rendered it, and so
// openExplainCard/saveToNotebook can warn about a phrase even though the
// check resolves after the word was already clickable.
const lowConfidenceSegments = new Set();

let selectedPlatform = null;
// The currently loaded source's identity, for auto-recording "Moja nauka"
// history on the next saved phrase - never a user-facing action, just
// metadata riding along with whatever gets saved anyway (see saveToNotebook).
let currentContent = null;

// YouTube captions-sync mode: when the video has official/auto captions,
// we switch over to them and shut down live ASR (no more transcription
// lag/mishearing) and instead reveal pre-translated segments as ytPlayer's
// own playback clock reaches each one's start time. Live listening always
// starts first regardless (see loadSource) - switching away from it is
// strictly a bonus once we know captions exist, not a precondition.
let captionsActive = false;
let captionSegments = [];
let captionRevealIndex = 0;
let captionsPollTimer = null;

// Lets clicking an earlier transcript row's timestamp (YouTube only - see
// wireRowTimestampSeek) jump the video back there without re-recording
// content that's already been transcribed. transcriptCoverageEndMs is the
// furthest point (in video time) any saved row reaches so far; seeking to
// or past it resumes capture immediately, seeking before it plays silently
// (no capture running at all, so nothing duplicates) until playback
// catches back up to that point, see beginReplayCatchup().
let transcriptCoverageEndMs = 0;
let replayCatchupTimer = null;
let replayHighlightedRow = null; // the row currently marked "now replaying" - see applyReplayHighlight()
// A fixed, ordered snapshot of the transcript taken when a catch-up starts,
// and a pointer into it that only ever advances - see seekToTranscriptPoint.
let replaySequence = [];
let replaySequenceIndex = -1;

// Persists newly-heard+translated YouTube lines to the server as they
// complete (see queueTranscriptPersist/flushTranscriptPersist below) so
// "Kontynuuj" in Moja nauka can restore them later instead of re-listening
// (and re-paying OpenAI for) the same video from 0:00 - see
// applyPendingResume/restoreSavedTranscript. Scoped to YouTube only, same
// as the rest of the seek/replay machinery above: elapsedMs only means
// "position in the video" there.
let pendingPersistRows = [];
let persistFlushTimer = null;
// Set by continueContent() when resuming a video with a saved transcript -
// a Promise (not the resolved value) so loadSource()'s synchronous start()
// call isn't delayed past the click that has to trigger it (getDisplayMedia
// needs a real user gesture - see loadSource()'s own note on this).
let pendingResumeFetch = null;
let resumeApplied = false;

// Plain "Start" (no source loaded through the picker above) is the manual
// two-tab flow: the user already has the audio playing in some other tab,
// so the normal picker — not a preference for this tab — is what they need.
// Optional chaining on every top-level binding in this file, not just these
// three: a single missing element (stale cached HTML served alongside fresh
// JS, a future markup rename...) used to throw here and silently kill every
// addEventListener call still to come in the file - including unrelated
// features like the bottom nav - since a top-level exception halts the rest
// of the script. One broken button should never be able to take down
// navigation. Confirmed as the real cause of a "nothing happens when I tap
// any nav button" report.
startBtn?.addEventListener("click", () => start({ preferCurrentTab: false }));
stopBtn?.addEventListener("click", stop);
loadSourceBtn?.addEventListener("click", loadSource);
sourceUrlInput?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") loadSource();
});
// Only two platforms exist in the picker: "youtube" (real in-app search,
// see runYouTubeSearch) and "other" (paste any link - Spotify, Facebook,
// a podcast page, anything). DIUBI doesn't have real search/browse
// integrations for Spotify or Facebook, so it doesn't pretend to with a
// dedicated button for each - that used to promise more than it could
// deliver. "Other" always goes through openExternally() below rather than
// an in-page embed: see loadSource().
const SOURCE_PLACEHOLDERS = {
  other: "Wklej dowolny link do materialu...",
};

/** Opens a URL in whatever external surface makes sense for this host -
 * the real native app on Android (no tab/window concept in the WebView),
 * a new browser tab elsewhere. Used by loadSource()'s "other" path. */
// Facebook's own "Udostepnij" share text (and plenty of manual copy-paste)
// often carries a caption around the link, not a bare URL - e.g. "Zobacz
// ten film! https://www.facebook.com/watch/?v=123 koniecznie obejrzyj".
// Passed straight to Android's Uri.parse() or window.open(), that whole
// string isn't a valid destination and fails - confirmed as a real failure
// mode, not just theoretical. Pulling out just the URL fixes it regardless
// of platform.
function extractUrl(text) {
  const match = String(text || "").match(/https?:\/\/\S+/);
  return match ? match[0] : text;
}

function openExternally(url) {
  if (window.DiubiNative && typeof window.DiubiNative.openExternalUrl === "function") {
    // openExternalUrl now returns whether Android actually managed to open
    // something - it used to swallow a failure (e.g. no app registered for
    // this exact link) silently, which left the "Otworzylem material..."
    // status message claiming success when nothing had actually opened.
    return Boolean(window.DiubiNative.openExternalUrl(url));
  }
  const opened = window.open(url, "_blank", "noopener");
  return Boolean(opened);
}

sourceBtns.forEach((btn) => {
  btn.addEventListener("click", () => {
    selectedPlatform = btn.dataset.platform;
    sourceBtns.forEach((b) => b.classList.toggle("selected", b === btn));
    sourceInputRow.classList.add("visible");
    sourceUrlInput.placeholder = SOURCE_PLACEHOLDERS[selectedPlatform] || "Wklej link do filmu YouTube...";
    sourceUrlInput.focus();
    // "Other" never gets an inline embed (see loadSource) - it just opens
    // the link externally and relies on the same two-tab/system-audio
    // capture flow that already exists for plain Start with no picked
    // source.
    newTabHint.classList.toggle("visible", selectedPlatform === "other");
    // Search-inside-DIUBI only exists for YouTube (see /api/youtube-search)
    // - "other" keeps the plain paste-a-link flow.
    const showSearch = selectedPlatform === "youtube";
    sourceSearchRow.classList.toggle("visible", showSearch);
    sourceSearchResults.innerHTML = "";
    sourceSearchStatus.textContent = "";
    if (showSearch) sourceSearchInput.focus();
  });
});

sourceSearchInput?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") runYouTubeSearch();
});
sourceSearchBtn?.addEventListener("click", runYouTubeSearch);

async function runYouTubeSearch() {
  const q = sourceSearchInput.value.trim();
  if (!q) return;
  sourceSearchResults.innerHTML = "";
  sourceSearchStatus.textContent = "Szukam...";
  try {
    const res = await fetch(`/api/youtube-search?q=${encodeURIComponent(q)}`);
    const data = await res.json();
    if (!data.available) {
      sourceSearchStatus.textContent = "Wyszukiwanie niedostepne - wklej link ponizej.";
      return;
    }
    if (!data.results || data.results.length === 0) {
      sourceSearchStatus.textContent = "Brak wynikow.";
      return;
    }
    sourceSearchStatus.textContent = "";
    renderYouTubeSearchResults(data.results);
  } catch {
    sourceSearchStatus.textContent = "Wyszukiwanie nie powiodlo sie - wklej link ponizej.";
  }
}

// The YouTube Data API returns titles/channel names HTML-entity-encoded
// (e.g. "They&#39;re", "Fury &amp; Joshua") - meant for embedding directly
// in HTML, not for textContent, which displays entities literally instead
// of decoding them. A <textarea> is the standard safe way to decode: its
// content is parsed as plain text per the HTML spec (never as markup or
// script), so this can't be used to inject anything, only to unescape it.
function decodeHtmlEntities(str) {
  const el = document.createElement("textarea");
  el.innerHTML = str;
  return el.value;
}

function renderYouTubeSearchResults(results) {
  sourceSearchResults.innerHTML = "";
  for (const r of results) {
    const row = document.createElement("div");
    row.className = "source-search-result";
    row.innerHTML = `
      <img src="${escapeHtml(r.thumbnail)}" alt="" />
      <div class="ssr-text">
        <div class="ssr-title"></div>
        <div class="ssr-channel"></div>
      </div>
    `;
    row.querySelector(".ssr-title").textContent = decodeHtmlEntities(r.title);
    row.querySelector(".ssr-channel").textContent = decodeHtmlEntities(r.channelTitle);
    row.addEventListener("click", () => {
      sourceUrlInput.value = `https://www.youtube.com/watch?v=${r.videoId}`;
      sourceSearchResults.innerHTML = "";
      sourceSearchStatus.textContent = "";
      sourceSearchInput.value = "";
      loadSource();
    });
    sourceSearchResults.appendChild(row);
  }
}

let playerPlatform = null;
let ytPlayer = null; // YT.Player instance, once the YouTube API has loaded
let ytApiPromise = null;
let captureReady = false; // true once the server confirms OpenAI is connected
// Carries start()'s freshSession flag across the native capture bridge's
// async gap (requestAudioCapture() -> ... -> diubiCaptureStarted()) through
// to the openSocket() call that actually needs it - see start().
let pendingFreshSession = false;
// True once Android's CaptureService is actually running - see start()'s
// native branch and stop()/resetToStart() below. Mirrors the desktop
// displayStream staying alive across Stop: the capture session itself only
// ends when the user actually leaves this source, not on every pause.
let nativeCaptureActive = false;

function loadSource(resumeFetchPromise) {
  const url = sourceUrlInput.value.trim();
  if (!url || !selectedPlatform) return;

  track("content_started", { platform: selectedPlatform });

  // Set as a parameter (not left to whatever continueContent() happened to
  // leave behind) so there's no ordering dependency between the two, and a
  // plain picker pick always starts clean even if an earlier "Kontynuuj"
  // never got the chance to apply its own pending resume.
  pendingResumeFetch = resumeFetchPromise || null;
  resumeApplied = false;
  pendingPersistRows = [];
  clearTimeout(persistFlushTimer);
  persistFlushTimer = null;

  // Guards against a stale captions poll timer (from a previously loaded
  // video) running against whatever gets loaded next - reachable via
  // Moja nauka's Kontynuuj while a source is already active, not just via
  // the empty picker.
  stopCaptionsPlayback();
  collapseSourcePicker();

  // "Other" covers everything that isn't YouTube - Spotify, Facebook,
  // podcast pages, anything - and never gets an inline embed. DIUBI has no
  // real search/browse integration for any of these, and even a plain
  // embed (Spotify's 30-second-preview-without-Premium widget, Facebook's
  // public plugin refusing Relki outright) would misrepresent what DIUBI
  // actually does. The honest, reliable path is the same one plain Start
  // already uses for "I already have audio playing in some other tab":
  // open the real link, let the user play it, then they click Start
  // themselves and pick that tab/grant capture - see openExternally().
  // Not calling start() automatically here - that picker needs a fresh
  // user gesture, and window.open() shifting focus to the new tab is
  // exactly the kind of thing that can break it.
  if (selectedPlatform === "other") {
    // Share text (Facebook's "Udostepnij" especially) often wraps the link
    // in a caption - pulling out just the URL is what actually makes that
    // link openable, see extractUrl().
    const cleanUrl = extractUrl(url);
    let label = "Material";
    try {
      label = new URL(cleanUrl).hostname.replace(/^www\./, "");
    } catch {
      // Not a valid absolute URL - keep the generic label, still let them open it.
    }
    playerWrap.innerHTML = "";
    playerWrap.className = "player-wrap";
    playerPlatform = "other";
    currentContent = { contentId: cleanUrl, source: "other", url: cleanUrl, title: label, thumbnail: "" };
    // Android's WebView has no multi-window/tab concept (window.open() is a
    // no-op there without native support DIUBI doesn't set up) and native
    // capture there listens to system audio output anyway, not a specific
    // tab - so the native shell gets an explicit "open this in whatever app
    // handles it" call instead of a browser tab, see MainActivity.kt
    // JsBridge.openExternalUrl. On desktop/mobile web, window.open() is the
    // right call since getDisplayMedia's picker works at the tab level.
    const nativeExternalOpen = !!(window.DiubiNative && typeof window.DiubiNative.openExternalUrl === "function");
    const opened = openExternally(cleanUrl);
    // Reflects what actually happened, not just whether the bridge exists -
    // a confirmed real failure mode (e.g. no app registered for this exact
    // link) used to show the success message anyway, leaving "nothing
    // happened" with no explanation. See openExternally()/openExternalUrl().
    if (!opened) {
      setStatus(
        `Nie udalo sie otworzyc tego linku automatycznie (${label}). Skopiuj go i otworz recznie w przegladarce lub ` +
          `aplikacji, a potem wroc tutaj, kliknij Start i zezwol na przechwytywanie dzwieku.`,
        true
      );
    } else {
      setStatus(
        nativeExternalOpen
          ? `Otworzylem material (${label}) w innej aplikacji. Odtworz go tam, wroc do DIUBI, kliknij Start i zezwol na przechwytywanie dzwieku.`
          : `Otworzylem material (${label}) w nowej karcie. Przelacz sie tam, odtworz go, a potem wroc tutaj, kliknij Start i wybierz te karte do nasluchu.`
      );
    }
    return;
  }

  if (selectedPlatform === "youtube") {
    const videoId = extractYouTubeId(url);
    if (!videoId) {
      setStatus("Nie rozpoznaje tego linku jako YouTube.", true);
      return;
    }
    playerWrap.innerHTML = '<div id="ytTarget"></div>';
    playerWrap.className = "player-wrap visible ratio-video";
    playerPlatform = "youtube";
    showAssistantBtn();
    // Title fills in once the player reports it (setupYouTubePlayer's
    // onReady) - not available yet at this point.
    currentContent = {
      contentId: videoId,
      source: "youtube",
      url,
      title: "",
      thumbnail: `https://img.youtube.com/vi/${videoId}/mqdefault.jpg`,
    };
    // Fire-and-forget: loading the YouTube API script is async, and must not
    // be awaited here — same reasoning as the captions check below.
    fetchYouTubeTitle(videoId);
    setupYouTubePlayer(videoId, url);
    // Also fire-and-forget: whether this video has official captions decides
    // which path we end up on, but that check takes a moment (a network
    // round trip), and getDisplayMedia below needs THIS click's gesture
    // right now - it won't still count as "triggered by a click" once an
    // await has happened. So live listening always starts immediately, the
    // same as before captions-sync mode existed; beginYouTubeCaptionsCheck
    // silently cancels it and switches over if captions turn out to be
    // available a moment later. See startCaptionsPlayback.
    beginYouTubeCaptionsCheck(videoId);
  } else {
    // Only "youtube" and "other" exist as selectable platforms, and
    // "other" already returned above - nothing else should reach here.
    setStatus("Nieznane zrodlo.", true);
    return;
  }

  // Still synchronous within this click handler (see note above).
  start({ freshSession: true });
}

function collapseSourcePicker() {
  // Free up vertical space now that the player is up — the picker/input row,
  // title subtitle, and later the hint text no longer need to be on screen.
  document.querySelector(".source-bar").style.display = "none";
  sourceInputRow.style.display = "none";
  newTabHint.style.display = "none";
  returnCard.classList.remove("visible");
  document.body.classList.add("compact");
}

backToStartBtn?.addEventListener("click", resetToStart);

/** Undoes collapseSourcePicker() and everything loadSource()/start() set up
 * — the only way out of a loaded source before this (short of refreshing
 * the page), which became a real problem once "Kontynuuj" in Moja nauka
 * gave people a reason to land on a source they then want to back out of. */
function resetToStart() {
  // The actual "session ended" moment - Stop itself is just a pause (see
  // stop()), so the summary belongs here, not there.
  if (sessionSavedCount > 0) showSessionSummary();
  stop();
  pendingResumeFetch = null;
  resumeApplied = false;
  stopCaptionsPlayback();
  stopAllTracks();
  if (window.DiubiNative && typeof window.DiubiNative.stopAudioCapture === "function") {
    window.DiubiNative.stopAudioCapture();
  }
  nativeCaptureActive = false;
  if (ytPlayer && typeof ytPlayer.destroy === "function") ytPlayer.destroy();
  ytPlayer = null;
  playerPlatform = null;
  hideAssistantBtn();
  captureReady = false;
  transcriptCoverageEndMs = 0;
  currentSessionId = null;
  currentContent = null;
  selectedPlatform = null;

  playerWrap.innerHTML = "";
  playerWrap.className = "player-wrap";
  sourceUrlInput.value = "";
  sourceBtns.forEach((b) => b.classList.remove("selected"));
  sourceInputRow.classList.remove("visible");
  newTabHint.classList.remove("visible");
  sourceSearchRow.classList.remove("visible");
  sourceSearchResults.innerHTML = "";
  sourceSearchStatus.textContent = "";
  sourceSearchInput.value = "";

  document.querySelector(".source-bar").style.display = "";
  sourceInputRow.style.display = "";
  newTabHint.style.display = "";
  document.body.classList.remove("compact");

  rows.clear();
  reelEl.innerHTML = "";
  setStatus("");
  initReturnCard();
}

function extractYouTubeId(url) {
  const match = url.match(/(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
  return match ? match[1] : null;
}

/** Fetches the real video title via YouTube's public oEmbed endpoint - a
 * single lightweight request, available far sooner than setupYouTubePlayer's
 * onReady (which needs the whole iframe API loaded and initialized first).
 * Closes a real race: saving a phrase (or just idly leaving) soon after
 * loading a video used to leave its Moj swiat entry with no title at all,
 * since nothing else sets currentContent.title before onReady fires. */
async function fetchYouTubeTitle(videoId) {
  try {
    const res = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`
    );
    if (!res.ok) return;
    const data = await res.json();
    if (data?.title && currentContent?.contentId === videoId && !currentContent.title) {
      currentContent.title = data.title;
    }
  } catch {
    // Best-effort - onReady's ytPlayer.getVideoData() fallback still covers this.
  }
}

function loadYouTubeApi() {
  if (window.YT && window.YT.Player) return Promise.resolve();
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise((resolve) => {
    const previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (previous) previous();
      resolve();
    };
    const script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    document.head.appendChild(script);
  });
  return ytApiPromise;
}

async function setupYouTubePlayer(videoId, originalUrl) {
  await loadYouTubeApi();
  ytPlayer = new YT.Player("ytTarget", {
    videoId,
    playerVars: { autoplay: 0, playsinline: 1 },
    events: {
      // If capture was already confirmed ready before the player finished
      // loading, start it now instead of waiting on a "ready" message that
      // already came and went.
      onReady: async () => {
        const data = ytPlayer.getVideoData?.();
        if (data?.title && currentContent?.contentId === videoId) currentContent.title = data.title;
        if (captureReady) {
          await applyPendingResume();
          ytPlayer.playVideo();
        }
      },
      onError: (e) => handleYouTubeError(e.data, originalUrl),
    },
  });
}

/**
 * Error 101/150 both mean "the owner disabled embedding for this video" —
 * the one failure mode we can actually recover from automatically, by
 * sending the user to a real YouTube tab and capturing that instead. No
 * explaining required: one button, one click, done.
 */
function handleYouTubeError(code, originalUrl) {
  // An embed that can't play here can't report a playback clock either, so
  // captions-sync mode (which reveals segments by polling that clock) has
  // nothing to sync to - same live-ASR-via-external-tab fallback as before,
  // regardless of whether this video happened to have captions.
  stopCaptionsPlayback();
  if (code === 101 || code === 150) {
    showEmbedBlockedFallback(originalUrl);
  } else if (code === 100) {
    setStatus("Ten film nie istnieje albo jest prywatny.", true);
  } else {
    setStatus("Nie udalo sie zaladowac filmu z YouTube.", true);
  }
}

// ---------------------------------------------------------------------------
// YouTube captions-sync mode: when captionsActive, live ASR has been shut
// down (see startCaptionsPlayback) - the whole video's captions were
// fetched and translated up front (see beginYouTubeCaptionsCheck), and this
// just reveals them in step with ytPlayer's own playback position. Entirely
// automatic either way: live listening starts the instant a YouTube source
// loads (same as before captions-sync mode existed), and silently gets
// swapped for captions-sync a moment later if this check finds any -
// nothing for the user to click in either case.
// ---------------------------------------------------------------------------

async function beginYouTubeCaptionsCheck(videoId) {
  const target = targetLangInput.value.trim() || "pl";

  let data;
  try {
    const res = await fetch(
      `/api/youtube-captions?videoId=${encodeURIComponent(videoId)}&targetLang=${encodeURIComponent(target)}`
    );
    data = await res.json();
  } catch {
    data = { available: false };
  }

  // Stale guard: the user may have backed out (resetToStart) or loaded a
  // different source while this was in flight.
  if (currentContent?.contentId !== videoId) return;

  if (data.available && Array.isArray(data.segments) && data.segments.length > 0) {
    startCaptionsPlayback(data.segments);
  } else if (!lastErrorMessage) {
    // Informational, not an error - most videos don't have captions, this
    // is the expected path, not something broken. Live listening is
    // already running (started synchronously back in loadSource) - nothing
    // left to do here but explain why. Skipped if live listening itself
    // already reported a real problem (daily limit, missing API key etc.)
    // - that message matters more and shouldn't get overwritten by this one.
    setStatus("Ten film nie ma napisow YouTube - korzystamy z nasluchu na zywo. Reakcja moze byc lekko opozniona.");
  }
}

function startCaptionsPlayback(segments) {
  // Live listening started automatically the instant this source loaded
  // (preserving the click's gesture for getDisplayMedia, in case captions
  // turned out to be unavailable) - now that captions ARE available, shut
  // it down rather than run both at once.
  stop();
  captionsActive = true;
  captionSegments = segments;
  captionRevealIndex = 0;
  rows.clear();
  reelEl.innerHTML = "";
  // Live ASR and captions-sync are mutually exclusive for one loaded source
  // - disabled rather than left clickable to avoid both running at once.
  startBtn.disabled = true;
  setStatus("Napisy YouTube znalezione - tekst zsynchronizowany z filmem, bez nasluchu audio.");

  waitForYtPlayerThenPlay();
  captionsPollTimer = setInterval(pollCaptionPlayback, 250);
}

function waitForYtPlayerThenPlay() {
  if (!captionsActive) return;
  if (ytPlayer && typeof ytPlayer.playVideo === "function") {
    ytPlayer.playVideo();
    return;
  }
  setTimeout(waitForYtPlayerThenPlay, 150);
}

function pollCaptionPlayback() {
  if (!captionsActive || !ytPlayer || typeof ytPlayer.getCurrentTime !== "function") return;
  const t = ytPlayer.getCurrentTime();
  while (captionRevealIndex < captionSegments.length && captionSegments[captionRevealIndex].start <= t) {
    revealCaptionSegment(captionSegments[captionRevealIndex], captionRevealIndex);
    captionRevealIndex++;
  }
}

function revealCaptionSegment(segment, index) {
  // Plain numeric id, same as the live-ASR path's segmentId - the reel
  // click handler does Number(cell.dataset.segmentId), so this has to stay
  // a number too, not a prefixed string.
  const row = getOrCreateRow(index);
  renderClickableWords(row.originalCell, segment.text);
  row.originalCell.dataset.segmentId = index;
  row.translationCell.textContent = segment.translation;
  scrollToBottom();
  pruneOldRows();
}

function stopCaptionsPlayback() {
  captionsActive = false;
  captionSegments = [];
  captionRevealIndex = 0;
  if (captionsPollTimer) {
    clearInterval(captionsPollTimer);
    captionsPollTimer = null;
  }
}

function showEmbedBlockedFallback(originalUrl) {
  // Whatever capture already started was listening to this (silent) tab —
  // throw it away, the fallback button below starts a correct one.
  stop();

  playerWrap.innerHTML = `
    <div class="embed-blocked">
      <p>Ten film nie pozwala na odtwarzanie tutaj — to ograniczenie ustawione przez autora filmu.</p>
      <button type="button" id="embedFallbackBtn">Otworz w nowej karcie i kontynuuj</button>
    </div>`;
  playerWrap.className = "player-wrap visible ratio-fallback";
  document.getElementById("embedFallbackBtn").addEventListener("click", () => {
    window.open(originalUrl, "_blank");
    start({ preferCurrentTab: false });
  });
}

/** Starts playback once the capture pipeline is confirmed ready, so no audio is missed. */
async function playEmbeddedSource() {
  captureReady = true;
  if (playerPlatform === "youtube" && ytPlayer && ytPlayer.playVideo) {
    await applyPendingResume();
    ytPlayer.playVideo();
  }
  // Spotify's embed needs its own SDK to control playback remotely, so for
  // now it keeps its default behavior (user presses play in the widget).
}

async function start(options = {}) {
  const { preferCurrentTab = true, freshSession = false } = options;
  captureReady = false;
  startBtn.disabled = true;
  pendingFreshSession = freshSession;

  // Running inside the native Android host (see android-app/) - it has no
  // tab/screen to getDisplayMedia() from, so audio comes from its own
  // MediaProjection capture instead, fed in via diubiFeedAudioChunk().
  if (window.DiubiNative && typeof window.DiubiNative.requestAudioCapture === "function") {
    // CaptureService keeps running across Stop (see stop() - it no longer
    // tears this down) so a plain resume reconnects straight away, same as
    // desktop's reused getDisplayMedia track - without this, Android's
    // MediaProjection consent dialog would reappear on every single Start,
    // not just the first one for a given source.
    if (nativeCaptureActive) {
      setStatus("Wznawiam nasluch (bez ponownego okna zgody)...");
      openSocket(freshSession);
      return;
    }
    console.log("[DIUBI native] start(): requesting native audio capture");
    setStatus("Proszę o zgode na przechwytywanie dzwieku...");
    window.DiubiNative.requestAudioCapture();
    return;
  }

  // Most mobile browsers don't implement getDisplayMedia at all - it's
  // desktop-only - but confirmed in testing that Android Chrome can be the
  // worse case: the API DOES exist there and DOES show a real screen-
  // recording consent dialog, yet the audio track it hands back is too
  // degraded for the ASR model to use (real video audio was audibly
  // playing the whole time, permission was granted, and the model still
  // produced nonsense multi-script hallucinations - not a "no audio"
  // failure, a "garbage audio" one). Feature-detecting the function alone
  // isn't enough to catch that, so this also blocks by platform: any
  // Android/iOS browser is sent to the same message as a browser that
  // lacks the API outright, regardless of what getDisplayMedia reports.
  const isMobileBrowser = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  if (isMobileBrowser || !navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== "function") {
    setStatus(
      "Przegladarka na telefonie nie obsluguje wiarygodnego przechwytywania dzwieku karty. " +
        "Na telefonie uzyj aplikacji DIUBI (Android) - na komputerze (Chrome/Edge) ta strona dziala normalnie.",
      true
    );
    startBtn.disabled = false;
    return;
  }

  // getDisplayMedia's own permission is still live (Stop no longer releases
  // it, see stop() below) — reuse it instead of re-prompting. Chrome has no
  // "remember this" option for tab/screen capture (unlike mic/camera) by
  // design, so the ONLY way to avoid re-prompting on every Start is to never
  // let the grant lapse in the first place.
  const liveTrack = displayStream?.getAudioTracks()[0];
  if (liveTrack && liveTrack.readyState === "live") {
    setStatus("Wznawiam nasluch (bez ponownego okna wyboru karty)...");
    openSocket(freshSession);
    return;
  }

  setStatus(
    preferCurrentTab
      ? 'To okno przegladarki prosi o zgode, nie nasza apka — wybierz "Ta karta" i zaznacz dzwiek.'
      : "Wybierz w oknie przegladarki karte z filmem, ktora wlasnie sie otworzyla, i zaznacz dzwiek."
  );

  try {
    displayStream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: true,
      // Chrome-only: without this, the calling tab itself is excluded from
      // the share picker. Good when we want OUR tab (the embedded player);
      // wrong for the "open in a new tab" fallback below, where the tab we
      // actually want is the one that just opened, not this one.
      preferCurrentTab,
    });
  } catch (err) {
    setStatus(`Nie udalo sie uzyskac dostepu do audio: ${err.message}`, true);
    startBtn.disabled = false;
    return;
  }

  const audioTracks = displayStream.getAudioTracks();
  if (audioTracks.length === 0) {
    setStatus("Wybrane zrodlo nie ma sciezki dzwiekowej. Zaznacz 'Udostepnij dzwiek karty'.", true);
    stopAllTracks();
    startBtn.disabled = false;
    return;
  }
  displayStream.getVideoTracks().forEach((t) => t.stop());
  // If the user revokes sharing from Chrome's own UI (the "Stop sharing"
  // bar) rather than DIUBI's Stop button, the grant is really gone — forget
  // the stream so the next Start correctly re-prompts instead of trying to
  // reuse a dead track.
  audioTracks[0].addEventListener("ended", () => {
    if (displayStream && displayStream.getAudioTracks()[0] === audioTracks[0]) displayStream = null;
  });

  openSocket(freshSession);
}

function openSocket(freshSession) {
  // Only a genuinely new source (see loadSource()) clears the transcript
  // and the saved-this-session count - a plain Start after Stop is a
  // resume, not a new session, and should pick up right where it left off.
  if (freshSession) {
    rows.clear();
    reelEl.innerHTML = "";
    sessionSavedCount = 0;
    transcriptionCompletedTracked = false;
  }
  lastErrorMessage = null;

  // Source language is always auto-detected server-side — the user only
  // ever picks the target language they want to read.
  const target = encodeURIComponent(targetLangInput.value.trim() || "pl");
  const user = encodeURIComponent(getUserId());
  const proto = location.protocol === "https:" ? "wss" : "ws";
  // WebSocket can't carry a header, so the token (when one exists) rides
  // along as a query param instead - same non-enforcing posture as the
  // HTTP side for now (see server.js's wss.on("connection")).
  const authToken = localStorage.getItem("diubi_auth_token");
  const tokenParam = authToken ? `&token=${encodeURIComponent(authToken)}` : "";
  const wsUrl = `${proto}://${location.host}/stream?target=${target}&user=${user}${tokenParam}`;
  console.log("[DIUBI native] openSocket(): connecting to", wsUrl);
  ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    console.log("[DIUBI native] ws.onopen");
    setStatus("Polaczono. Uruchamiam przechwytywanie audio...");
    // Native host already has its own MediaProjection capture running by
    // the time this fires (see diubiCaptureStarted) - no getDisplayMedia
    // audio graph to wire up here, audio arrives via diubiFeedAudioChunk.
    if (!(window.DiubiNative && typeof window.DiubiNative.requestAudioCapture === "function")) {
      startCapture();
    }
    stopBtn.disabled = false;
  };

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    handleServerMessage(msg);
  };

  ws.onerror = (event) => {
    console.error("[DIUBI native] ws.onerror", event);
    setStatus("Blad polaczenia WebSocket.", true);
  };

  ws.onclose = (event) => {
    console.log("[DIUBI native] ws.onclose code=", event.code, "reason=", event.reason);
    // Don't bury a just-shown reason (daily limit hit, missing API key...)
    // under a generic "connection closed" the moment the server closes the
    // socket right after sending it.
    if (!lastErrorMessage) setStatus("Polaczenie zamkniete.");
    stopBtn.disabled = true;
    startBtn.disabled = false;
  };
}

function handleServerMessage(msg) {
  switch (msg.type) {
    case "status":
      setStatus(msg.message);
      break;
    case "ready":
      currentSessionId = msg.sessionId || null;
      playEmbeddedSource();
      break;
    case "error":
      lastErrorMessage = msg.message;
      setStatus(msg.message, true);
      break;
    case "transcript_delta": {
      const row = getOrCreateRow("pending");
      // The FIRST delta of a new sentence arrives soon after the person
      // actually starts speaking it - much closer to the true moment than
      // transcript_final below, which only fires once the whole sentence
      // AND its translation are done. Stamping the video position here
      // (once, before any text has accumulated) and preferring it in
      // transcript_final is what actually fixed the "highlight lags behind
      // the video by several seconds" complaint - using the final-arrival
      // timestamp made every row's position systematically late by however
      // long that sentence took to finish transcribing/translating.
      if (!row.originalCell.textContent && playerPlatform === "youtube" && ytPlayer && typeof ytPlayer.getCurrentTime === "function") {
        row.startElapsedMs = Math.round(ytPlayer.getCurrentTime() * 1000);
      }
      row.originalCell.textContent += msg.text;
      row.originalCell.classList.add("active");
      scrollToBottom();
      break;
    }
    case "transcript_final": {
      const row = claimRow(msg.segmentId);
      // The server's elapsedMs is wall-clock time since this WebSocket
      // connected - accurate for one continuous session, but it restarts
      // at 0 on every resume after Stop, which looked like the whole
      // transcript's timeline resetting. For YouTube, the video's own
      // playback position is the real source of truth regardless of how
      // many times capture has paused/resumed - and it's also exactly
      // what seekToTranscriptRow() below needs to line up with.
      // Prefer the position stamped on the row's first transcript_delta
      // (see above) over the current position now - "now" is only reached
      // once the whole sentence has finished transcribing AND translating,
      // which runs the replay highlight systematically behind the video by
      // however long that took.
      const elapsedMs =
        typeof row.startElapsedMs === "number"
          ? row.startElapsedMs
          : playerPlatform === "youtube" && ytPlayer && typeof ytPlayer.getCurrentTime === "function"
            ? Math.round(ytPlayer.getCurrentTime() * 1000)
            : msg.elapsedMs;
      if (typeof elapsedMs === "number") {
        row.tsEl.textContent = formatElapsed(elapsedMs);
        row.elapsedMs = elapsedMs;
        transcriptCoverageEndMs = Math.max(transcriptCoverageEndMs, elapsedMs);
        wireRowTimestampSeek(row);
      }
      renderClickableWords(row.originalCell, msg.text);
      row.originalCell.classList.remove("active");
      // Lets a click on any word in this row find its way back to the
      // audio clip the server captured for this exact sentence.
      row.originalCell.dataset.segmentId = msg.segmentId;
      if (transcriptSearchQuery) {
        filterRow(row);
        updateTranscriptSearchCount();
      }
      scrollToBottom();
      break;
    }
    case "translation_delta": {
      const row = getOrCreateRow(msg.segmentId);
      row.translationCell.textContent += msg.text;
      row.translationCell.classList.add("active");
      scrollToBottom();
      break;
    }
    case "translation_final": {
      const row = getOrCreateRow(msg.segmentId);
      row.translationCell.textContent = msg.text;
      row.translationCell.classList.remove("active");
      if (!transcriptionCompletedTracked) {
        transcriptionCompletedTracked = true;
        track("transcription_completed");
      }
      if (transcriptSearchQuery) {
        filterRow(row);
        updateTranscriptSearchCount();
      }
      queueTranscriptPersist(row);
      pruneOldRows();
      scrollToBottom();
      break;
    }
    case "transcript_confidence": {
      // Arrives after transcript_final (it's a separate, slower async check
      // on the server - see checkSentenceConfidence) so the row already
      // exists; just flag it in place rather than waiting to render it.
      if (msg.lowConfidence) {
        lowConfidenceSegments.add(msg.segmentId);
        const row = rows.get(msg.segmentId);
        if (row) row.el.classList.add("low-confidence");
      }
      break;
    }
    case "translation_error": {
      // Marked on the specific row that failed (after the server already
      // retried) rather than only a generic status-bar message, so it's
      // obvious which line is missing its translation instead of that row
      // just sitting blank with no explanation.
      const row = getOrCreateRow(msg.segmentId);
      row.translationCell.textContent = "Nie udalo sie przetlumaczyc tej linii.";
      row.translationCell.classList.remove("active");
      row.translationCell.classList.add("failed");
      scrollToBottom();
      break;
    }
    case "training_ready": {
      showTrainingBanner(msg.count);
      break;
    }
  }
}

/** Returns the row for `id`, creating (and appending) it if it doesn't exist yet. */
function getOrCreateRow(id) {
  let row = rows.get(id);
  if (!row) {
    const el = document.createElement("div");
    el.className = "row";
    // Elapsed-time label, set once the server assigns elapsedMs at
    // transcript_final (see formatElapsed below) - empty (and collapsed via
    // CSS :empty) for the still-streaming "pending" row.
    const tsEl = document.createElement("div");
    tsEl.className = "row-ts";
    const cellsEl = document.createElement("div");
    cellsEl.className = "row-cells";
    const originalCell = document.createElement("div");
    originalCell.className = "cell original";
    const translationCell = document.createElement("div");
    translationCell.className = "cell translation";
    cellsEl.append(originalCell, translationCell);
    el.append(tsEl, cellsEl);
    reelEl.appendChild(el);
    row = { el, tsEl, originalCell, translationCell };
    rows.set(id, row);
  }
  return row;
}

/** 125000 -> "02:05"; past an hour -> "1:02:05". */
function formatElapsed(ms) {
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const mm = String(m).padStart(h > 0 ? 2 : 1, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
}

/** Makes a transcript row's timestamp clickable to seek the video there -
 * YouTube only, since that's the only source DIUBI has a controllable
 * player for (see loadSource()/playerPlatform). Wired once per row, right
 * after it gets a real elapsedMs. */
function wireRowTimestampSeek(row) {
  if (row.seekWired || playerPlatform !== "youtube") return;
  row.seekWired = true;
  row.tsEl.classList.add("seekable");
  row.tsEl.title = "Kliknij, by przewinac film do tego miejsca";
  row.tsEl.addEventListener("click", () => seekToTranscriptPoint(row));
}

/** Seeks the video to `clickedRow`'s position and plays from there. Seeking
 * into territory the transcript already covers doesn't restart capture -
 * nothing would be recorded until playback catches back up to
 * transcriptCoverageEndMs anyway, so capture just stays off until then,
 * which also means nothing can end up transcribed twice. Seeking at or
 * past the covered range resumes capture right away since there's nothing
 * there yet to duplicate. */
function seekToTranscriptPoint(clickedRow) {
  if (playerPlatform !== "youtube" || !ytPlayer || typeof ytPlayer.seekTo !== "function") return;
  const ms = clickedRow?.elapsedMs;
  if (typeof ms !== "number") return;
  stop(); // clean slate - also cancels any catch-up already in progress
  ytPlayer.seekTo(ms / 1000, true);
  ytPlayer.playVideo();
  if (ms >= transcriptCoverageEndMs) {
    start({ freshSession: false });
    return;
  }
  setStatus(
    `Odtwarzam od ${formatElapsed(ms)}. Nasluch wlaczy sie sam, gdy film dogoni zapisana juz tresc (${formatElapsed(transcriptCoverageEndMs)}).`
  );
  // A snapshot of the transcript explicitly sorted by elapsedMs (NOT
  // display/insertion order - see below) - walking this fixed list with a
  // pointer that only ever moves forward (see the poll below) can't flip
  // back and forth the way picking "whichever row has the closest
  // elapsedMs" could. Display order alone used to be close enough, since
  // within one live session elapsedMs (the moment a segment's
  // transcription *arrives*) tracks true speech order apart from small
  // per-segment processing-latency jitter - but a restored saved
  // transcript (see restoreSavedTranscript) can genuinely be out of order
  // if an earlier session re-listened to part of the video, appending
  // rows for an already-covered timestamp after later ones - confirmed as
  // the cause of the highlight "wandering"/going dark on a resumed video.
  replaySequence = Array.from(rows.values())
    .filter((r) => typeof r.elapsedMs === "number")
    .sort((a, b) => a.elapsedMs - b.elapsedMs);
  replaySequenceIndex = replaySequence.indexOf(clickedRow);
  applyReplayHighlight();
  replayCatchupTimer = setInterval(() => {
    if (!ytPlayer || typeof ytPlayer.getCurrentTime !== "function") return;
    const nowMs = ytPlayer.getCurrentTime() * 1000;
    while (replaySequenceIndex + 1 < replaySequence.length && replaySequence[replaySequenceIndex + 1].elapsedMs <= nowMs) {
      replaySequenceIndex++;
    }
    applyReplayHighlight();
    if (nowMs >= transcriptCoverageEndMs) {
      clearInterval(replayCatchupTimer);
      replayCatchupTimer = null;
      clearReplayHighlight();
      start({ freshSession: false });
    }
  }, 300);
}

/** Marks replaySequence[replaySequenceIndex] as the row currently being
 * re-watched, so the already-saved transcript visibly follows along as
 * it's re-spoken - the same idea as captions-sync mode highlighting
 * segments in step with playback (see pollCaptionPlayback). Only
 * moves/scrolls when the row actually changes, so it doesn't fight the
 * user scrolling the transcript by hand. */
function applyReplayHighlight() {
  const match = replaySequenceIndex >= 0 ? replaySequence[replaySequenceIndex] : null;
  if (match === replayHighlightedRow) return;
  if (replayHighlightedRow) replayHighlightedRow.el.classList.remove("row-replaying");
  replayHighlightedRow = match;
  if (match) {
    match.el.classList.add("row-replaying");
    match.el.scrollIntoView({ block: "center", behavior: "smooth" });
  }
}

function clearReplayHighlight() {
  if (replayHighlightedRow) replayHighlightedRow.el.classList.remove("row-replaying");
  replayHighlightedRow = null;
  replaySequence = [];
  replaySequenceIndex = -1;
}

/** Moves the in-progress "pending" row (if any) to its real segmentId once the server assigns one. */
function claimRow(segmentId) {
  const pending = rows.get("pending");
  if (pending) {
    rows.delete("pending");
    rows.set(segmentId, pending);
    return pending;
  }
  return getOrCreateRow(segmentId);
}

function pruneOldRows() {
  while (rows.size > MAX_ROWS_KEPT) {
    const oldestId = rows.keys().next().value;
    rows.get(oldestId).el.remove();
    rows.delete(oldestId);
  }
}

/** Queues one finished (text+translation known) row for persistence - see
 * pendingPersistRows above. No-op for anything that isn't a real,
 * position-anchored YouTube line (captions-sync mode already has the whole
 * video translated up front, nothing to resume there). */
function queueTranscriptPersist(row) {
  if (playerPlatform !== "youtube" || captionsActive || !currentContent?.contentId) return;
  if (typeof row.elapsedMs !== "number") return;
  pendingPersistRows.push({
    text: row.originalCell.textContent,
    translation: row.translationCell.textContent,
    elapsedMs: row.elapsedMs,
  });
  if (pendingPersistRows.length >= 5) flushTranscriptPersist();
  else if (!persistFlushTimer) persistFlushTimer = setTimeout(flushTranscriptPersist, 10000);
}

/** Best-effort - a failed/lost flush just means the next "Kontynuuj" for
 * this video re-transcribes a few extra lines instead of none, not a user-
 * visible error worth surfacing. */
function flushTranscriptPersist() {
  clearTimeout(persistFlushTimer);
  persistFlushTimer = null;
  if (!pendingPersistRows.length || !currentContent?.contentId) return;
  const rowsToSend = pendingPersistRows;
  pendingPersistRows = [];
  const { contentId, source, url, title, thumbnail } = currentContent;
  fetch(`/api/content/${encodeURIComponent(contentId)}/transcript`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ userId: getUserId(), source, url, title, thumbnail, rows: rowsToSend }),
  }).catch(() => {});
}

/** Repopulates the reel from a previously saved transcript (see
 * flushTranscriptPersist) - same look/behaviour as live rows, including the
 * seekable timestamp, just arriving all at once instead of one by one.
 * Keyed "saved-N" rather than a real segmentId, which only this session's
 * own live rows get. */
function restoreSavedTranscript(savedRows) {
  savedRows.forEach((r, i) => {
    if (typeof r.elapsedMs !== "number" || !r.text) return;
    const row = getOrCreateRow(`saved-${i}`);
    renderClickableWords(row.originalCell, r.text);
    row.translationCell.textContent = r.translation || "";
    row.tsEl.textContent = formatElapsed(r.elapsedMs);
    row.elapsedMs = r.elapsedMs;
    transcriptCoverageEndMs = Math.max(transcriptCoverageEndMs, r.elapsedMs);
    wireRowTimestampSeek(row);
  });
  scrollToBottom();
}

/** Applies continueContent()'s pending resume (if any) exactly once, right
 * before the video actually starts playing - called from both places that
 * can be the one to kick off playback (playEmbeddedSource and the YT
 * player's own onReady), whichever fires last. Safe to call from either/
 * both: resumeApplied makes it a no-op the second time. */
async function applyPendingResume() {
  if (!pendingResumeFetch || resumeApplied) return;
  resumeApplied = true;
  const data = await pendingResumeFetch.catch(() => null);
  pendingResumeFetch = null;
  if (data?.rows?.length && ytPlayer && typeof ytPlayer.seekTo === "function") {
    restoreSavedTranscript(data.rows);
    ytPlayer.seekTo(transcriptCoverageEndMs / 1000, true);
    setStatus(`Wracasz do miejsca, w ktorym skonczyles (${formatElapsed(transcriptCoverageEndMs)}).`);
  }
}

function scrollToBottom() {
  reelEl.scrollTop = reelEl.scrollHeight;
}

// Full-screen "Transkrypcja" view, for tracing back through everything
// heard so far on a bigger screen instead of just the small window under
// the player. Deliberately moves the *same* .reel-wrap node into the
// overlay rather than building a second transcript display: it already
// holds the complete history (see MAX_ROWS_KEPT above) with live rows and
// working word-click-to-explain, so there's nothing else to wire up and no
// second copy of the transcript that could drift out of sync.
let transcriptHome = null; // {parent, nextSibling} to put reelWrapEl back on close

// Free-text filter over the full transcript, live while listening - rows
// (both columns) that don't match are hidden and matching words in the
// original get highlighted, so a long session reads like a search result
// instead of one wall of text. State lives at module level (not scoped to
// the overlay) because rows themselves carry the display:none/highlight -
// closing the overlay must reset it, or the small under-player view would
// stay filtered too.
let transcriptSearchQuery = "";
let transcriptSearchMatchIndex = -1;

function filterRow(row) {
  const q = transcriptSearchQuery;
  row.originalCell.querySelectorAll(".word.search-hit").forEach((w) => w.classList.remove("search-hit"));
  if (!q) {
    row.el.style.display = "";
    return;
  }
  const matches =
    row.originalCell.textContent.toLocaleLowerCase().includes(q) ||
    row.translationCell.textContent.toLocaleLowerCase().includes(q);
  row.el.style.display = matches ? "" : "none";
  if (matches) {
    row.originalCell
      .querySelectorAll(".word")
      .forEach((w) => w.classList.toggle("search-hit", w.textContent.toLocaleLowerCase().includes(q)));
  }
}

function applyTranscriptFilter(query) {
  transcriptSearchQuery = (query || "").trim().toLocaleLowerCase();
  transcriptSearchMatchIndex = -1;
  for (const row of rows.values()) filterRow(row);
  updateTranscriptSearchCount();
}

function getVisibleTranscriptRows() {
  return [...rows.values()].filter((r) => r.el.style.display !== "none");
}

function updateTranscriptSearchCount() {
  const countEl = document.querySelector(".transcript-search-count");
  if (!countEl) return;
  if (!transcriptSearchQuery) {
    countEl.textContent = "";
    return;
  }
  const count = getVisibleTranscriptRows().length;
  countEl.textContent = count > 0 ? `${count} ${polishMatchWord(count)}` : "brak wynikow";
}

/** Polish plural: 1 dopasowanie, 2-4 dopasowania, 5+ / 12-14 dopasowan. */
function polishMatchWord(n) {
  if (n === 1) return "dopasowanie";
  const lastTwo = n % 100;
  const last = n % 10;
  if (last >= 2 && last <= 4 && !(lastTwo >= 12 && lastTwo <= 14)) return "dopasowania";
  return "dopasowan";
}

/** Enter/Shift+Enter in the search box - scrolls to the next/previous matching row, cycling. */
function jumpToTranscriptMatch(reverse) {
  const matches = getVisibleTranscriptRows();
  if (matches.length === 0) return;
  transcriptSearchMatchIndex =
    (transcriptSearchMatchIndex + (reverse ? -1 : 1) + matches.length) % matches.length;
  const target = matches[transcriptSearchMatchIndex].el;
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  target.classList.add("row-jumped");
  setTimeout(() => target.classList.remove("row-jumped"), 900);
}

function openFullTranscript() {
  if (document.querySelector(".transcript-overlay")) return;
  transcriptHome = { parent: reelWrapEl.parentElement, nextSibling: reelWrapEl.nextSibling };

  const overlay = document.createElement("div");
  overlay.className = "transcript-overlay";
  overlay.innerHTML = `
    <div class="transcript-overlay-header">
      <h2>🎞 Transkrypcja</h2>
      <div class="transcript-search-box">
        <input type="search" class="transcript-search-input" placeholder="Szukaj w transkrypcji..." />
        <span class="transcript-search-count"></span>
      </div>
      <button class="btn-close transcript-close-btn">Zamknij</button>
    </div>
  `;
  overlay.appendChild(reelWrapEl);
  reelWrapEl.classList.add("fullscreen");
  document.body.appendChild(overlay);
  overlay.querySelector(".transcript-close-btn").addEventListener("click", closeFullTranscript);
  const searchInput = overlay.querySelector(".transcript-search-input");
  searchInput.addEventListener("input", () => applyTranscriptFilter(searchInput.value));
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      jumpToTranscriptMatch(e.shiftKey);
    }
  });
  scrollToBottom();
}

function closeFullTranscript() {
  const overlay = document.querySelector(".transcript-overlay");
  if (!overlay || !transcriptHome) return;
  applyTranscriptFilter(""); // un-hide/un-highlight rows before they go back under the player
  reelWrapEl.classList.remove("fullscreen");
  transcriptHome.parent.insertBefore(reelWrapEl, transcriptHome.nextSibling);
  overlay.remove();
  transcriptHome = null;
}

expandTranscriptBtn?.addEventListener("click", openFullTranscript);

function startCapture() {
  audioContext = new (window.AudioContext || window.webkitAudioContext)();
  sourceNode = audioContext.createMediaStreamSource(displayStream);

  const inputChannels = sourceNode.channelCount || 1;
  processorNode = audioContext.createScriptProcessor(4096, inputChannels, 1);

  const ratio = audioContext.sampleRate / TARGET_SAMPLE_RATE;

  processorNode.onaudioprocess = (event) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    // Confirmed in testing: pausing the video (e.g. to browse Mój pamietnik)
    // doesn't mean true silence on the captured tab - faint background
    // noise occasionally crept just above the amplitude threshold below and
    // got hallucinated into short, unrelated foreign-script fragments. The
    // amplitude check alone is porous; the player's own play state is a
    // much harder signal - ASR should only ever hear the video, not "the
    // tab isn't quiet enough". Only gates the YouTube path (the only player
    // whose state we can actually query); Spotify's plain iframe and the
    // no-source flow fall through to the amplitude filter alone, same as
    // before.
    if (playerPlatform === "youtube" && ytPlayer && typeof ytPlayer.getPlayerState === "function") {
      const YT_PLAYING = 1;
      if (ytPlayer.getPlayerState() !== YT_PLAYING) return;
    }

    const input = event.inputBuffer;
    const channelCount = input.numberOfChannels;
    const length = input.length;

    // Downmix do mono - stays all-zero (silence) while a saved clip plays
    // back (activeClipPlaybacks > 0). Sending continuous silence instead of
    // skipping ws.send() entirely keeps the stream to OpenAI gapless - a
    // real discontinuity (stop, then resume) risks its VAD reading the
    // stop/resume as an utterance boundary and transcribing a short
    // hallucinated fragment right as sending resumes, which plain silence
    // (an ordinary pause in speech) doesn't trigger.
    const mono = new Float32Array(length);
    if (activeClipPlaybacks === 0) {
      for (let ch = 0; ch < channelCount; ch++) {
        const data = input.getChannelData(ch);
        for (let i = 0; i < length; i++) mono[i] += data[i] / channelCount;
      }
    }

    // Prosty downsampling (nearest-neighbor) do 16kHz.
    const outLength = Math.floor(mono.length / ratio);
    const pcm16 = new Int16Array(outLength);
    for (let i = 0; i < outLength; i++) {
      const sample = mono[Math.floor(i * ratio)] || 0;
      const clamped = Math.max(-1, Math.min(1, sample));
      pcm16[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    }

    ws.send(JSON.stringify({ type: "audio_chunk", audio: arrayBufferToBase64(pcm16.buffer) }));
  };

  sourceNode.connect(processorNode);
  processorNode.connect(audioContext.destination);
}

// Entry points called from android-app/'s native capture service via
// WebView.evaluateJavascript() - the native-host equivalent of the
// getDisplayMedia()/ScriptProcessor path above. Sends the exact same
// {type:"audio_chunk"} message over the exact same `ws`, so the server
// (and every downstream feature - Pamietnik, Powtorka, confidence
// warnings...) sees no difference between a browser tab and a phone.
let loggedFirstNativeChunk = false;
let loggedDroppedNativeChunk = false;

function diubiFeedAudioChunk(base64) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    if (!loggedFirstNativeChunk) {
      loggedFirstNativeChunk = true;
      console.log("[DIUBI native] first diubiFeedAudioChunk sent, length=", base64.length);
    }
    ws.send(JSON.stringify({ type: "audio_chunk", audio: base64 }));
  } else if (!loggedDroppedNativeChunk) {
    loggedDroppedNativeChunk = true;
    console.warn("[DIUBI native] diubiFeedAudioChunk called but ws not open, readyState=", ws && ws.readyState);
  }
}

function diubiCaptureStarted() {
  console.log("[DIUBI native] diubiCaptureStarted() called");
  nativeCaptureActive = true;
  loggedFirstNativeChunk = false;
  loggedDroppedNativeChunk = false;
  openSocket(pendingFreshSession);
}

function diubiCaptureError(message) {
  console.error("[DIUBI native] diubiCaptureError:", message);
  setStatus(message, true);
  startBtn.disabled = false;
}

// Called from android-app/'s MainActivity when the user shares a link
// ("Udostepnij"/"Otworz za pomoca") from another app straight into DIUBI,
// instead of copy-pasting it into sourceUrlInput by hand. `text` is the raw
// shared text - often has extra words around the link for a SEND share,
// clean for a VIEW open - which is fine, extractYouTubeId() already
// searches anywhere in the string, not just at the start.
function detectSharedPlatform(text) {
  if (/(?:youtube\.com|youtu\.be)/i.test(text)) return "youtube";
  return "other";
}

function diubiSetSourceUrl(text) {
  const platform = detectSharedPlatform(text);
  const btn = Array.from(sourceBtns).find((b) => b.dataset.platform === platform);
  if (btn) btn.click(); // reuses the existing handler: selects platform, shows the input row, sets the placeholder
  sourceUrlInput.value = text.trim();
  loadSource();
}

function arrayBufferToBase64(buffer) {
  let binary = "";
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function stop() {
  flushTranscriptPersist();
  if (replayCatchupTimer) {
    clearInterval(replayCatchupTimer);
    replayCatchupTimer = null;
  }
  clearReplayHighlight();
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "stop" }));
    ws.close();
  }
  // Deliberately NOT tearing down the actual capture here (stopAllTracks()
  // for the browser path, DiubiNative.stopAudioCapture() for the native
  // one) - that would force a fresh permission prompt (getDisplayMedia's
  // picker, or Android's MediaProjection consent dialog) on the very next
  // Start. Only disconnecting the audio processing graph / letting native
  // chunks fall on the floor (see diubiFeedAudioChunk) keeps the grant
  // alive so Start can resume instantly, without asking again. Chrome's own
  // "sharing this tab" indicator (and Android's "DIUBI nasluchuje"
  // notification) stays visible while stopped as a result — expected and
  // correct, same as any other capture tool while paused, not stopped. The
  // actual teardown happens in resetToStart(), the real "leaving this
  // source" moment.
  if (processorNode) processorNode.disconnect();
  if (sourceNode) sourceNode.disconnect();
  if (audioContext) audioContext.close();
  // Keep the video and the transcription in lockstep - Stop used to pause
  // capture but leave a YouTube video playing in the background, so by the
  // time Start resumed capture, whatever played in between had already
  // gone by untranscribed. (Spotify's plain embed has no JS play/pause API
  // without integrating its own SDK, so it's unaffected here.)
  if (playerPlatform === "youtube" && ytPlayer && typeof ytPlayer.pauseVideo === "function") {
    ytPlayer.pauseVideo();
  }
  startBtn.disabled = false;
  stopBtn.disabled = true;
  setStatus("Zatrzymano. Kliknij Start, by wznowic bez ponownego wyboru karty.");
}

/** Point E from the product brief: ending a session shouldn't just go
 * quiet - the user should know what they got out of it, and whether a
 * training session is already waiting, instead of having to guess. Only
 * shown when something was actually saved this session - an empty
 * summary after a session with nothing saved would just be noise. */
async function showSessionSummary() {
  const savedCount = sessionSavedCount;
  const overlay = openModal(`
    <h2>Sesja zakonczona</h2>
    <p class="review-prompt">Zapisales w tej sesji: <strong>${savedCount} ${savedCount === 1 ? "fraze" : "frazy"}</strong></p>
    <p class="loading">Sprawdzam trening...</p>
  `);
  const card = overlay.querySelector(".modal-card");

  let progress = null;
  try {
    const res = await fetch(`/api/training/progress?userId=${encodeURIComponent(getUserId())}`);
    if (res.ok) progress = await res.json();
  } catch {
    // Falls through to the no-pending-data rendering below.
  }

  const pending = progress ? progress.fresh + progress.needsReview : 0;
  card.innerHTML = `
    <h2>Sesja zakonczona</h2>
    <p class="review-prompt">Zapisales w tej sesji: <strong>${savedCount} ${savedCount === 1 ? "fraze" : "frazy"}</strong></p>
    ${
      pending > 0
        ? `<p>Masz ${pending} ${pending === 1 ? "fraze" : "frazy"} gotowe do treningu.</p>
           <div class="modal-actions">
             <button class="btn-remember btn-summary-train">🎯 Zacznij trening</button>
             <button class="btn-close">Zamknij</button>
           </div>`
        : `<div class="modal-actions"><button class="btn-close">Zamknij</button></div>`
    }
  `;
  card.querySelector(".btn-close").addEventListener("click", () => overlay.remove());
  card.querySelector(".btn-summary-train")?.addEventListener("click", () => {
    overlay.remove();
    openTrening();
  });
}

function stopAllTracks() {
  if (displayStream) {
    displayStream.getTracks().forEach((t) => t.stop());
    displayStream = null;
  }
}

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle("error", isError);
}

// ---------------------------------------------------------------------------
// Word/phrase lookup: select text in the original-language column -> a
// floating "Wyjasnij" button appears -> opens a card with the phrase's
// meaning IN THAT CONTEXT (not a generic dictionary definition), an example,
// and pronunciation, with a button to save it into the user's notebook.
// This is the first slice of turning DIUBI from "a translator" into
// something that helps you actually learn from what you listened to.
// ---------------------------------------------------------------------------

function getUserId() {
  let id = localStorage.getItem("diubi_user_id");
  if (!id) {
    id = generateUuid();
    localStorage.setItem("diubi_user_id", id);
  }
  return id;
}

// Single chokepoint for attaching the session token to every API call this
// page makes, instead of editing each of the ~30 existing fetch() call
// sites individually - lower risk of missing one, and Android gets this for
// free since its WebView runs this exact same script. No server route
// requires the token yet (see server.js's resolveSession middleware) - this
// only means a token is SENT once one exists; enforcement is a separate,
// later flip. Scoped to same-origin /api/ calls only, so this never
// attaches our own session token to an unrelated request (youtube embeds,
// the iframe API, etc.) this page also happens to fetch().
(function installAuthFetch() {
  const nativeFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : input?.url || "";
    const token = localStorage.getItem("diubi_auth_token");
    if (token && url.startsWith("/api/")) {
      const headers = new Headers(init?.headers || (typeof input !== "string" ? input.headers : undefined));
      headers.set("Authorization", `Bearer ${token}`);
      init = { ...init, headers };
    }
    return nativeFetch(input, init);
  };
})();

// Same /api/analytics/event endpoint and shape landing.html's track() posts
// to - duplicated rather than shared since the two pages load independently.
function track(event, props) {
  fetch("/api/analytics/event", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ event, userId: getUserId(), props: props || {} }),
  }).catch(() => {});
}

// crypto.randomUUID() is only exposed in secure contexts (https:// or
// localhost) - throws on the native Android host, which loads the page
// over plain http://<lan-ip> during local dev (see android-app/). Good
// enough for an anonymous per-device id; not used for anything
// security-sensitive.
function generateUuid() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// Pre-fills the target-language select with the one answer onboarding
// actually asks for (see public/landing.html's "target-lang" step) - the
// only onboarding preference the app currently reads back. Best-effort:
// if the request fails, or the saved code isn't one of our options, the
// select just keeps its own default.
fetch(`/api/preferences?userId=${encodeURIComponent(getUserId())}`)
  .then((res) => (res.ok ? res.json() : null))
  .then((prefs) => {
    if (!prefs?.targetLang) return;
    const hasOption = [...targetLangInput.options].some((opt) => opt.value === prefs.targetLang);
    if (hasOption) targetLangInput.value = prefs.targetLang;
  })
  .catch(() => {});

function currentSourceMeta() {
  return {
    sourceLabel: selectedPlatform === "youtube" ? "YouTube" : currentContent?.title || "",
    sourceUrl: sourceUrlInput.value.trim(),
  };
}

// Pierwszy, najprostszy kawalek "mechanizmu polecania tresci" z planu: zero
// umow/afiliacji, czysta petla wirusowa - uzytkownik wysyla znajomemu link
// do materialu, ktory akurat przetwarza przez DIUBI, razem z zaproszeniem do
// samej apki. Imie pytane raz (Prompt, nie osobny ekran ustawien) i trzymane
// w localStorage, zeby kolejne udostepnienia nic juz nie pytaly.
function getDisplayName() {
  let name = localStorage.getItem("diubi_display_name");
  if (name === null) {
    name = (prompt("Jak mamy Cie podpisac w wiadomosci do znajomego? (mozna zostawic puste)") || "").trim();
    localStorage.setItem("diubi_display_name", name);
  }
  return name;
}

async function shareCurrentSource() {
  const { sourceLabel, sourceUrl } = currentSourceMeta();
  if (!sourceUrl) {
    setStatus("Najpierw wczytaj jakis material, zeby go udostepnic.", true);
    return;
  }
  const name = getDisplayName();
  const intro = name ? `${name} poleca Ci` : "Polecam Ci";
  const text =
    `🎧 ${intro} ${sourceLabel ? "ten material z " + sourceLabel : "ten material"} i nauke jezyka na bieząco przez DIUBI (tlumaczenie na zywo + zapamietywanie slowek):\n\n` +
    `${sourceUrl}\n\n` +
    `Sprobuj sam/a: ${location.origin}`;

  if (navigator.share) {
    try {
      await navigator.share({ text });
      return;
    } catch (err) {
      if (err && err.name === "AbortError") return; // user cancelled the native share sheet
      // falls through to clipboard fallback below
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    setStatus("Skopiowano! Wklej w wiadomosci do znajomego.");
  } catch {
    setStatus("Nie udalo sie skopiowac - skopiuj link recznie: " + sourceUrl, true);
  }
}

shareSourceBtn?.addEventListener("click", shareCurrentSource);

/** Splits `text` into individual clickable word spans (whitespace kept as
 * plain text nodes between them), replacing `cell`'s content. Used instead
 * of a plain textContent assignment so each word can show a hover highlight
 * + "Wyjasnij" hint and respond to a click on its own — a text-selection
 * based picker turned out to not be obvious ("you have to drag-select the
 * EXACT text"), and on top of that didn't work at all inside the extension's
 * overlay (host pages like YouTube commonly suppress text selection
 * globally so dragging the video seek bar etc. doesn't accidentally select
 * page text, which blocked ours too since the event is page-wide). Hover +
 * click sidesteps both problems entirely — it never touches the Selection
 * API. */
function renderClickableWords(cell, text) {
  cell.innerHTML = "";
  const frag = document.createDocumentFragment();
  for (const token of text.split(/(\s+)/)) {
    if (token === "") continue;
    if (/^\s+$/.test(token)) {
      frag.appendChild(document.createTextNode(token));
    } else {
      const span = document.createElement("span");
      span.className = "word";
      span.textContent = token;
      frag.appendChild(span);
    }
  }
  cell.appendChild(frag);
}

let wordBadge = null;

function showWordBadge(wordEl) {
  removeWordBadge();
  const rect = wordEl.getBoundingClientRect();
  const badge = document.createElement("div");
  badge.className = "word-badge";
  badge.textContent = "Wyjasnij ⭐";
  badge.style.left = `${rect.left + rect.width / 2}px`;
  badge.style.top = `${rect.top - 6}px`;
  document.body.appendChild(badge);
  wordBadge = badge;
}

function removeWordBadge() {
  if (wordBadge) {
    wordBadge.remove();
    wordBadge = null;
  }
}

reelEl.addEventListener("mouseover", (e) => {
  const wordEl = e.target.closest(".word");
  if (wordEl) showWordBadge(wordEl);
});
reelEl.addEventListener("mouseout", (e) => {
  if (e.target.closest(".word")) removeWordBadge();
});
reelEl.addEventListener("click", (e) => {
  const wordEl = e.target.closest(".word");
  if (!wordEl) return;
  const cell = wordEl.closest(".cell.original");
  if (!cell) return;
  const phrase = wordEl.textContent.replace(/^[.,!?;:"'()]+|[.,!?;:"'()]+$/g, "");
  if (!phrase) return;
  removeWordBadge();
  const segmentId = cell.dataset.segmentId ? Number(cell.dataset.segmentId) : null;
  // Already sitting right there in the row's other column — the live
  // translation pipeline already produced it, no reason to ask the AI to
  // translate the sentence a second time just for this card.
  const sentenceTranslation = cell.parentElement.querySelector(".cell.translation")?.textContent || "";
  // Captions-sync mode has no live audio to clip - the segment's own known
  // start time becomes the fallback "jump to this moment" link instead.
  const sourceTimestampSec =
    captionsActive && captionSegments[segmentId] ? captionSegments[segmentId].start : null;
  openExplainCard(phrase, cell.textContent, segmentId, sentenceTranslation, sourceTimestampSec);
});

function openModal(innerHtml) {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `<div class="modal-card">${innerHtml}</div>`;
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) overlay.remove();
  });
  document.body.appendChild(overlay);
  return overlay;
}

async function openExplainCard(phrase, contextSentence, segmentId, sentenceTranslation, sourceTimestampSec) {
  const lowConfidence = lowConfidenceSegments.has(segmentId);
  const overlay = openModal(`
    <h2>${escapeHtml(phrase)}</h2>
    <p class="phrase-src">${escapeHtml(contextSentence)}</p>
    ${phraseSrcTranslationHtml(sentenceTranslation)}
    ${confidenceWarningHtml(lowConfidence)}
    <p class="loading">Szukam wyjasnienia...</p>
  `);

  let data;
  try {
    const res = await fetch("/api/explain", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        phrase,
        contextSentence,
        targetLang: targetLangInput.value.trim() || "pl",
      }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({})))?.error || `HTTP ${res.status}`);
    data = await res.json();
    track("translation_viewed", { phrase });
    if (data.meaning) track("meaning_explanation_viewed", { phrase });
  } catch (err) {
    overlay.querySelector(".modal-card").innerHTML = `
      <h2>${escapeHtml(phrase)}</h2>
      <p class="error-text">Nie udalo sie pobrac wyjasnienia: ${escapeHtml(err.message)}</p>
      <div class="modal-actions"><button class="btn-close">Zamknij</button></div>
    `;
    overlay.querySelector(".btn-close").addEventListener("click", () => overlay.remove());
    return;
  }

  const card = overlay.querySelector(".modal-card");
  card.innerHTML = `
    <h2>${escapeHtml(phrase)}</h2>
    <p class="phrase-src">${escapeHtml(contextSentence)}</p>
    ${phraseSrcTranslationHtml(sentenceTranslation)}
    ${confidenceWarningHtml(lowConfidence)}
    ${explainFieldsHtml(data)}
    <div class="modal-actions">
      <button class="btn-remember">⭐ Zapamietaj</button>
      <button class="btn-close">Zamknij</button>
    </div>
  `;
  card.querySelector(".btn-close").addEventListener("click", () => overlay.remove());
  const rememberBtn = card.querySelector(".btn-remember");
  rememberBtn.addEventListener("click", async () => {
    rememberBtn.disabled = true;
    rememberBtn.textContent = "Zapisywanie...";
    try {
      await saveToNotebook(phrase, contextSentence, data, segmentId, sentenceTranslation, sourceTimestampSec, lowConfidence);
      rememberBtn.textContent = "⭐ Zapisano";
    } catch {
      rememberBtn.disabled = false;
      rememberBtn.textContent = "⭐ Zapamietaj (sprobuj znowu)";
    }
  });
}

/** Shared translation/meaning/example/pronunciation block markup, used both
 * for a freshly fetched explanation and for reopening one already saved in
 * the notebook (same look either way, no reason for the saved version to
 * look like a lesser summary of the original card). */
function explainFieldsHtml(data) {
  return `
    <div class="field-label">Tlumaczenie</div>
    <div class="field-value">${escapeHtml(data.translation)}</div>
    ${data.meaning ? `<div class="field-label">Znaczenie w tym zdaniu</div><div class="field-value">${escapeHtml(data.meaning)}</div>` : ""}
    ${data.whyItMatters ? `<div class="field-label">Dlaczego to wazne</div><div class="field-value">${escapeHtml(data.whyItMatters)}</div>` : ""}
    ${relatedExpressionsHtml(data.relatedExpressions)}
    ${data.example ? `<div class="field-label">Przyklad</div><div class="field-value">${escapeHtml(data.example)}</div>` : ""}
    ${data.example && data.exampleTranslation ? `<div class="field-value-sub">${escapeHtml(data.exampleTranslation)}</div>` : ""}
    ${data.pronunciation ? `<div class="field-label">Wymowa</div><div class="field-value">${escapeHtml(data.pronunciation)}</div>` : ""}
  `;
}

/** Up to 3 {expression, translation, example} items from explainPhrase's
 * "relatedExpressions" - absent/empty on older saved phrases (field didn't
 * exist yet), so this renders nothing rather than an empty heading. */
function relatedExpressionsHtml(items) {
  if (!Array.isArray(items) || items.length === 0) return "";
  const rows = items
    .map(
      (it) => `
        <div class="related-expr">
          <span class="related-expr-main">${escapeHtml(it.expression)}</span>${
            it.translation ? ` <span class="related-expr-translation">— ${escapeHtml(it.translation)}</span>` : ""
          }
          ${it.example ? `<div class="field-value-sub">${escapeHtml(it.example)}</div>` : ""}
        </div>`
    )
    .join("");
  return `<div class="field-label">Podobne wyrazenia</div>${rows}`;
}

/** Translation of the WHOLE sentence the phrase came from - distinct from
 * explainFieldsHtml's "Tlumaczenie" (just the clicked word/phrase). Grabbed
 * client-side from the live translation that's already on screen, so this
 * never costs an extra AI call. */
function phraseSrcTranslationHtml(sentenceTranslation) {
  if (!sentenceTranslation) return "";
  return `<p class="phrase-src-translation">${escapeHtml(sentenceTranslation)}</p>`;
}

/** Shown whenever the server's coherence check (checkSentenceConfidence)
 * flagged the source sentence as likely ASR noise/hallucination rather than
 * real speech - a confirmed, real failure mode (e.g. "Uyghurs in the world
 * right now.", "The queer forefying prediction"), not a hypothetical. Never
 * hides the sentence/translation/example - DIUBI still shows what it has,
 * it just stops presenting it with the same unearned confidence as real
 * speech. */
function confidenceWarningHtml(lowConfidence) {
  if (!lowConfidence) return "";
  return `<p class="confidence-warning">⚠️ Ta transkrypcja może być niedokladna (bledne rozpoznanie mowy) - tlumaczenie i wyjasnienie ponizej moga nie byc wiarygodne.</p>`;
}

function clipPlayerHtml(p) {
  if (p.hasClip) {
    return `<div class="field-label">Oryginalny fragment</div><audio class="clip-player" controls preload="none" src="/clips/${p.id}.wav"></audio>`;
  }
  // Captions-sync mode has no live audio to snip a clip from - the exact
  // moment in the source video (known from the caption's own timestamp) is
  // the next best thing: full context, real audio, just one click away
  // instead of none at all.
  if (typeof p.sourceTimestampSec === "number" && p.sourceUrl) {
    const sec = Math.max(0, Math.floor(p.sourceTimestampSec));
    const sep = p.sourceUrl.includes("?") ? "&" : "?";
    const href = `${p.sourceUrl}${sep}t=${sec}s`;
    const mm = Math.floor(sec / 60);
    const ss = String(sec % 60).padStart(2, "0");
    return (
      `<div class="field-label">Moment w filmie</div>` +
      `<a class="clip-timestamp-link" href="${escapeHtml(href)}" target="_blank" rel="noopener">▶ Otworz w filmie (${mm}:${ss})</a>`
    );
  }
  return "";
}

/** Any <audio> this card renders needs to stop the live capture pipeline
 * from picking its playback back up as new incoming speech - otherwise
 * replaying a saved clip gets re-transcribed and re-translated by the same
 * session that's still listening (confirmed in testing: the exact saved
 * sentence looping through the transcript several times in a row, once per
 * playback). See activeClipPlaybacks / startCapture(). */
function wireClipAudioElements(container) {
  container.querySelectorAll("audio").forEach(wireClipAudio);
}

function showSavedPhraseCard(p) {
  const overlay = openModal(`
    <h2>${escapeHtml(p.phrase)}</h2>
    <p class="phrase-src">${escapeHtml(p.contextSentence)}</p>
    ${phraseSrcTranslationHtml(p.sentenceTranslation)}
    ${confidenceWarningHtml(p.lowConfidence)}
    ${clipPlayerHtml(p)}
    ${explainFieldsHtml(p)}
    <div class="modal-actions"><button class="btn-close">Zamknij</button></div>
  `);
  overlay.querySelector(".btn-close").addEventListener("click", () => overlay.remove());
  wireClipAudioElements(overlay);
}

async function saveToNotebook(phrase, contextSentence, explainData, segmentId, sentenceTranslation, sourceTimestampSec, lowConfidence) {
  const { sourceLabel, sourceUrl } = currentSourceMeta();
  const res = await fetch("/api/phrases", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      userId: getUserId(),
      phrase,
      translation: explainData.translation,
      targetLang: targetLangInput.value.trim() || "pl",
      contextSentence,
      sentenceTranslation: sentenceTranslation || "",
      meaning: explainData.meaning,
      example: explainData.example,
      exampleTranslation: explainData.exampleTranslation,
      pronunciation: explainData.pronunciation,
      sourceLabel,
      sourceUrl,
      sessionId: currentSessionId,
      segmentId,
      contentId: currentContent?.contentId || "",
      contentSource: currentContent?.source || "",
      contentUrl: currentContent?.url || "",
      contentTitle: currentContent?.title || "",
      contentThumbnail: currentContent?.thumbnail || "",
      sourceTimestampSec: typeof sourceTimestampSec === "number" ? sourceTimestampSec : null,
      // Authoritative source is the server's own segmentConfidence (see
      // POST /api/phrases) - this is only a fallback for when that record
      // already aged out or the async check hadn't resolved yet.
      lowConfidence: Boolean(lowConfidence),
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  sessionSavedCount++;
  track("phrase_saved", { phrase });
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str ?? "";
  return div.innerHTML;
}

// ---------------------------------------------------------------------------
// Moj pamietnik: everything saved via "Zapamietaj", newest first.
// ---------------------------------------------------------------------------

// "Mój świat" (bottom nav) shows what you've explored - the content
// library, not the word notebook; see the swap note by mojaNaukaBtn below.
notebookBtn?.addEventListener("click", openMojaNauka);

/** Audit finding: a saved phrase gave no sign of where it stood in learning
 * it - same plain card whether brand new or long mastered. srs.status
 * (srs.js) already tracks exactly this ("new"/"learning"/"mastered"), just
 * wasn't shown anywhere. "new" renders nothing - every phrase starts there,
 * so a badge on every single card would be noise, not signal. */
function learningStatusBadge(status) {
  if (status === "mastered") return '<span class="np-status np-status-mastered">Opanowana</span>';
  if (status === "learning") return '<span class="np-status np-status-learning">W nauce</span>';
  return "";
}

async function openNotebook() {
  const overlay = openModal(`<h2>📖 Moj pamietnik</h2><p class="loading">Wczytuje...</p>`);
  const card = overlay.querySelector(".modal-card");

  let phrases;
  try {
    const res = await fetch(`/api/phrases?userId=${encodeURIComponent(getUserId())}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    phrases = await res.json();
  } catch (err) {
    card.innerHTML = `<h2>📖 Moj pamietnik</h2><p class="error-text">Nie udalo sie wczytac: ${escapeHtml(err.message)}</p><div class="modal-actions"><button class="btn-close">Zamknij</button></div>`;
    card.querySelector(".btn-close").addEventListener("click", () => overlay.remove());
    return;
  }

  renderNotebook(card, phrases);
}

function renderNotebook(card, phrases) {
  if (phrases.length === 0) {
    card.innerHTML = `
      <h2>📖 Moj pamietnik</h2>
      <p class="notebook-empty">Jeszcze nic tu nie masz. Zaznacz slowo lub fraze w transkrypcji i kliknij ⭐ Zapamietaj.</p>
      <div class="modal-actions"><button class="btn-close">Zamknij</button></div>
    `;
    card.querySelector(".btn-close").addEventListener("click", () => card.closest(".modal-overlay").remove());
    return;
  }

  const itemsHtml = phrases
    .map(
      (p) => `
      <div class="notebook-item" data-id="${p.id}" tabindex="0">
        <button class="np-delete" title="Usun">✕</button>
        <div class="np-phrase">${escapeHtml(p.phrase)} ${p.lowConfidence ? '<span class="np-warning" title="Transkrypcja tego fragmentu moze byc niedokladna">⚠️</span>' : ""} ${learningStatusBadge(p.srs?.status)}</div>
        <div class="np-translation">${escapeHtml(p.translation)}</div>
        ${p.contextSentence ? `<div class="np-context">"${escapeHtml(p.contextSentence)}"</div>` : ""}
        ${
          p.contentTitle
            ? `<div class="np-source" title="${escapeHtml(p.contentTitle)}">
                ${p.contentThumbnail ? `<img class="np-source-thumb" src="${escapeHtml(p.contentThumbnail)}" alt="" />` : "📺"}
                <span class="np-source-title">${escapeHtml(p.contentTitle)}</span>
              </div>`
            : ""
        }
        <div class="np-meta">${[p.hasClip ? "🎧" : null, !p.contentTitle ? p.sourceLabel : null, formatDate(p.capturedAt)].filter(Boolean).join(" · ")}</div>
      </div>`
    )
    .join("");

  card.innerHTML = `
    <h2>📖 Moj pamietnik</h2>
    <div class="notebook-list">${itemsHtml}</div>
    <div class="modal-actions"><button class="btn-close">Zamknij</button></div>
  `;
  card.querySelector(".btn-close").addEventListener("click", () => card.closest(".modal-overlay").remove());
  card.querySelectorAll(".np-delete").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const item = btn.closest(".notebook-item");
      const id = item.dataset.id;
      const phrase = phrases.find((p) => p.id === id);
      if (!confirm(`Usunac "${phrase?.phrase || "te fraze"}" z pamietnika?`)) return;
      btn.disabled = true;
      try {
        const res = await fetch(`/api/phrases/${id}?userId=${encodeURIComponent(getUserId())}`, { method: "DELETE" });
        if (!res.ok && res.status !== 204) throw new Error(`HTTP ${res.status}`);
        item.remove();
      } catch {
        btn.disabled = false;
      }
    });
  });
  card.querySelectorAll(".notebook-item").forEach((item) => {
    item.addEventListener("click", () => {
      const p = phrases.find((ph) => ph.id === item.dataset.id);
      if (p) showSavedPhraseCard(p);
    });
  });
}

// Entry point for Konto/parowanie - reachable from the header icon, not
// buried inside Moj pamietnik (confirmed confusing in testing: neither
// belongs under a notebook-specific feature). Reuses openAccountModal()/
// openPairingModal() unchanged below - this is just a dedicated place to
// reach them from, not a rewrite of either.
function openAccountSettingsMenu() {
  const overlay = openModal(`
    <h2>⚙️ Konto i urzadzenia</h2>
    <div class="modal-actions"><button class="btn-secondary btn-open-account">👤 Konto</button></div>
    <div class="modal-actions"><button class="btn-secondary btn-open-pairing">🔗 Polacz z rozszerzeniem</button></div>
    <div class="modal-actions"><button class="btn-close">Zamknij</button></div>
  `);
  const card = overlay.querySelector(".modal-card");
  card.querySelector(".btn-close").addEventListener("click", () => overlay.remove());
  card.querySelector(".btn-open-account").addEventListener("click", () => {
    overlay.remove();
    openAccountModal();
  });
  card.querySelector(".btn-open-pairing").addEventListener("click", () => {
    overlay.remove();
    openPairingModal();
  });
}
accountNavBtn?.addEventListener("click", openAccountSettingsMenu);

// Shows a short-lived pairing code tied to this device's userId, for the
// browser extension to enter (see server.js POST /api/pair/*) - the
// lightweight way to bring an extension-only phrase list and this one
// together under a single id without any registration/password.
async function openPairingModal() {
  const overlay = openModal(`<h2>🔗 Polacz z rozszerzeniem</h2><p class="loading">Generuje kod...</p>`);
  const card = overlay.querySelector(".modal-card");

  let data;
  try {
    const res = await fetch("/api/pair/code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: getUserId() }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
  } catch (err) {
    card.innerHTML = `<h2>🔗 Polacz z rozszerzeniem</h2><p class="error-text">Nie udalo sie wygenerowac kodu: ${escapeHtml(err.message)}</p><div class="modal-actions"><button class="btn-close">Zamknij</button></div>`;
    card.querySelector(".btn-close").addEventListener("click", () => overlay.remove());
    return;
  }

  const formatted = `${data.code.slice(0, 3)} ${data.code.slice(3)}`;
  card.innerHTML = `
    <h2>🔗 Polacz z rozszerzeniem</h2>
    <p class="ob-text">Otworz DIUBI w rozszerzeniu Chrome, wejdz w Pamietnik → Polacz z aplikacja i wpisz ten kod. Twoje frazy zapisane w rozszerzeniu trafia wtedy do tego samego pamietnika co tutaj.</p>
    <div class="pairing-code">${formatted}</div>
    <p class="pairing-expiry">Kod jest wazny przez 10 minut.</p>
    <div class="modal-actions"><button class="btn-close">Zamknij</button></div>
  `;
  card.querySelector(".btn-close").addEventListener("click", () => overlay.remove());
}

// ---------------------------------------------------------------------------
// Konto: email+password accounts, built on top of the same anonymous userId
// every other feature already keys its data by (see accounts.js). Logging in
// on a new device adopts that account's own userId going forward - whatever
// this device had saved anonymously up to that point merges in server-side
// (same mechanism as pairing's reassignUserId), nothing is lost.
// ---------------------------------------------------------------------------

async function openAccountModal() {
  const overlay = openModal(`<h2>👤 Konto</h2><p class="loading">Wczytuje...</p>`);
  const card = overlay.querySelector(".modal-card");

  let me;
  try {
    const res = await fetch(`/api/auth/me?userId=${encodeURIComponent(getUserId())}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    me = await res.json();
  } catch (err) {
    card.innerHTML = `<h2>👤 Konto</h2><p class="error-text">Nie udalo sie wczytac: ${escapeHtml(err.message)}</p><div class="modal-actions"><button class="btn-close">Zamknij</button></div>`;
    card.querySelector(".btn-close").addEventListener("click", () => overlay.remove());
    return;
  }

  if (me.email) {
    renderAccountLoggedIn(card, me.email);
  } else {
    renderAccountForm(card);
  }
}

function renderAccountLoggedIn(card, email) {
  card.innerHTML = `
    <h2>👤 Konto</h2>
    <p class="ob-text">Zalogowano jako <b>${escapeHtml(email)}</b>.</p>
    <div class="modal-actions"><button class="btn-secondary btn-logout">Wyloguj</button></div>
    <div class="modal-actions"><button class="btn-close">Zamknij</button></div>
  `;
  card.querySelector(".btn-close").addEventListener("click", () => card.closest(".modal-overlay").remove());
  card.querySelector(".btn-logout").addEventListener("click", async () => {
    const token = localStorage.getItem("diubi_auth_token");
    try {
      await fetch("/api/auth/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
    } catch {
      // Best-effort - the token just stops being useful either way once
      // it's removed locally below.
    }
    localStorage.removeItem("diubi_auth_token");
    card.closest(".modal-overlay").remove();
  });
}

function renderAccountForm(card, errorMessage) {
  card.innerHTML = `
    <h2>👤 Konto</h2>
    <p class="ob-text">Zaloz konto, zeby miec swoj pamietnik i historie na kazdym urzadzeniu.</p>
    ${errorMessage ? `<p class="error-text">${escapeHtml(errorMessage)}</p>` : ""}
    <input class="account-input" id="accEmail" type="email" placeholder="Email" autocomplete="email" />
    <input class="account-input" id="accPassword" type="password" placeholder="Haslo (min. 8 znakow)" autocomplete="current-password" />
    <div class="modal-actions">
      <button class="btn-secondary btn-login">Zaloguj sie</button>
      <button class="btn-remember btn-signup">Zaloz konto</button>
    </div>
    <div class="modal-actions"><button class="btn-close">Zamknij</button></div>
  `;
  card.querySelector(".btn-close").addEventListener("click", () => card.closest(".modal-overlay").remove());
  card.querySelector(".btn-login").addEventListener("click", () => submitAccountForm(card, "/api/auth/login"));
  card.querySelector(".btn-signup").addEventListener("click", () => submitAccountForm(card, "/api/auth/signup"));
}

async function submitAccountForm(card, endpoint) {
  const email = card.querySelector("#accEmail").value.trim();
  const password = card.querySelector("#accPassword").value;
  if (!email || !password) {
    renderAccountForm(card, "Podaj email i haslo.");
    return;
  }
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, userId: getUserId() }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    localStorage.setItem("diubi_auth_token", data.token);
    // The account's own userId - on signup, the same one this device
    // already had; on login from a different device, the account's
    // original id, with whatever this device had anonymously just merged
    // into it server-side (see /api/auth/login) - becomes this device's id
    // going forward, so every other feature picks up the account's data
    // with zero extra plumbing.
    localStorage.setItem("diubi_user_id", data.userId);
    renderAccountLoggedIn(card, data.email);
  } catch (err) {
    renderAccountForm(card, err.message);
  }
}

function formatDate(ms) {
  if (!ms) return "";
  return new Date(ms).toLocaleDateString("pl-PL", { day: "numeric", month: "short" });
}

/** "dzisiaj" / "wczoraj" / "X dni temu" instead of a bare date - this view is
 * about picking up where you left off, so how recently matters more than
 * the exact calendar date. */
function formatRelativeDate(ms) {
  if (!ms) return "";
  const days = Math.floor((Date.now() - ms) / 86400000);
  if (days <= 0) return "dzisiaj";
  if (days === 1) return "wczoraj";
  if (days < 7) return `${days} dni temu`;
  return formatDate(ms);
}

// ---------------------------------------------------------------------------
// Moja nauka: automatic "recently learned from" history - one entry per
// source, auto-recorded whenever a phrase gets saved from it (see
// saveToNotebook/currentContent), never a dedicated "add to history" action.
// Just a way back in, not a tracker: no watch progress, no streaks.
// ---------------------------------------------------------------------------

// Swapped from their obvious-looking pairing on purpose: "Mój świat" reads
// as "the world I've explored" (the content library below), and "Moja
// nauka" ("my learning") reads as the words actually being learned (the
// notebook) - the opposite of how the two buttons/handlers were first
// wired, confirmed confusing in testing (see notebookBtn above).
mojaNaukaBtn?.addEventListener("click", openNotebook);

async function openMojaNauka() {
  const overlay = openModal(`<h2>🌍 Mój świat</h2><p class="loading">Wczytuje...</p>`);
  const card = overlay.querySelector(".modal-card");

  // Audit finding: the bottom nav kept highlighting "Dla Ciebie" while this
  // modal sat on top of it, looking like a navigation bug rather than the
  // deliberate "modal over whatever tab was active" design it actually is
  // (notebookBtn has no data-tab, so switchTab()'s active-toggle never
  // touches it - see navBtns above). Not a real tab, so not wired through
  // switchTab, but still worth a visual cue that it's the thing open right
  // now. Patching remove() (not a 'click' listener) catches every way this
  // overlay can close - the close button, Kontynuuj, and openModal's own
  // backdrop-click handler all ultimately call overlay.remove().
  notebookBtn.classList.add("active");
  const originalRemove = overlay.remove.bind(overlay);
  overlay.remove = () => {
    notebookBtn.classList.remove("active");
    originalRemove();
  };

  let items;
  try {
    const res = await fetch(`/api/content?userId=${encodeURIComponent(getUserId())}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    items = await res.json();
  } catch (err) {
    card.innerHTML = `<h2>🌍 Mój świat</h2><p class="error-text">Nie udalo sie wczytac: ${escapeHtml(err.message)}</p><div class="modal-actions"><button class="btn-close">Zamknij</button></div>`;
    card.querySelector(".btn-close").addEventListener("click", () => overlay.remove());
    return;
  }

  renderMojaNauka(card, items);
}

/** "Rozpoczety" instead of "0 zapisanych zwrotow" - the latter reads as a
 * failed/wasted session rather than an invitation to come back to
 * something you only started. Shared by Moj swiat's card list and the
 * home-tab return-card, which otherwise showed the same count two
 * different ways. */
function contentStatusText(savedPhrasesCount) {
  return savedPhrasesCount === 0
    ? "Rozpoczety"
    : `${savedPhrasesCount} zapisanych ${savedPhrasesCount === 1 ? "zwrotu" : "zwrotow"}`;
}

function renderMojaNauka(card, items) {
  if (items.length === 0) {
    card.innerHTML = `
      <h2>🌍 Mój świat</h2>
      <p class="notebook-empty">Jeszcze nic tu nie masz. Wroc tutaj, gdy zapiszesz pierwsza fraze z jakiegos zrodla.</p>
      <div class="modal-actions"><button class="btn-close">Zamknij</button></div>
    `;
    card.querySelector(".btn-close").addEventListener("click", () => card.closest(".modal-overlay").remove());
    return;
  }

  const itemsHtml = items
    .map(
      (it, i) => `
      <div class="content-item" data-index="${i}">
        <button class="ci-delete" title="Usun">✕</button>
        ${it.thumbnail ? `<img class="ci-thumb" src="${escapeHtml(it.thumbnail)}" alt="" />` : `<div class="ci-thumb"></div>`}
        <div class="ci-info">
          <div class="ci-title">${escapeHtml(it.title || (it.source === "youtube" ? "YouTube" : "Material"))}</div>
          <div class="ci-meta">Ostatnio: ${formatRelativeDate(it.lastOpenedAt)} · ${contentStatusText(it.savedPhrasesCount)}</div>
        </div>
        <button class="ci-continue">▶ Kontynuuj</button>
      </div>`
    )
    .join("");

  card.innerHTML = `
    <h2>🌍 Mój świat</h2>
    <div class="content-list">${itemsHtml}</div>
    <div class="modal-actions"><button class="btn-close">Zamknij</button></div>
  `;
  card.querySelector(".btn-close").addEventListener("click", () => card.closest(".modal-overlay").remove());
  card.querySelectorAll(".ci-continue").forEach((btn) => {
    btn.addEventListener("click", () => {
      const item = items[Number(btn.closest(".content-item").dataset.index)];
      card.closest(".modal-overlay").remove();
      continueContent(item);
    });
  });
  card.querySelectorAll(".ci-delete").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const el = btn.closest(".content-item");
      const item = items[Number(el.dataset.index)];
      const itemLabel = item.title || (item.source === "youtube" ? "ten material z YouTube" : "ten material");
      if (!confirm(`Usunac "${itemLabel}" z Moj swiat? Zapisane frazy z niego zostana, usuwasz tylko wpis historii.`)) return;
      btn.disabled = true;
      try {
        const res = await fetch(`/api/content/${encodeURIComponent(item.contentId)}?userId=${encodeURIComponent(getUserId())}`, {
          method: "DELETE",
        });
        if (!res.ok && res.status !== 204) throw new Error(`HTTP ${res.status}`);
        el.remove();
        if (!card.querySelector(".content-item")) renderMojaNauka(card, []);
      } catch {
        btn.disabled = false;
      }
    });
  });
}

/** Resumes a past source through the same loadSource() path a fresh link
 * paste would take - not a separate "resume" code path that could drift out
 * of sync with the real one. For YouTube, also kicks off the saved-
 * transcript fetch (not awaited - loadSource()'s start() call has to run
 * synchronously within this same click for getDisplayMedia's user-gesture
 * requirement, see loadSource()) and hands the Promise through so playback
 * can pick up where it left off instead of re-transcribing from 0:00 - see
 * applyPendingResume. */
function continueContent(item) {
  if (!item.url) return;
  switchTab("listen");
  selectedPlatform = item.source;
  sourceUrlInput.value = item.url;
  let resumeFetchPromise = null;
  if (item.source === "youtube") {
    const videoId = extractYouTubeId(item.url);
    if (videoId) {
      resumeFetchPromise = fetch(`/api/content/${encodeURIComponent(videoId)}/transcript?userId=${encodeURIComponent(getUserId())}`).then(
        (res) => (res.ok ? res.json() : { rows: [] })
      );
    }
  }
  loadSource(resumeFetchPromise);
}

// ---------------------------------------------------------------------------
// "Wroc do nauki": the landing state, not a button you have to think to
// click. If there's history, the most recent source is the first thing
// shown - before the empty source picker - with a one-click way back in AND
// a one-click way to test what actually stuck. This is the proactive half
// of Moja nauka; the modal (above) is the full list for anything older than
// "yesterday".
// ---------------------------------------------------------------------------

async function initReturnCard() {
  let items;
  try {
    const res = await fetch(`/api/content?userId=${encodeURIComponent(getUserId())}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    items = await res.json();
  } catch {
    return; // Silent - this is a convenience shortcut, not critical path; the normal picker is still right there.
  }
  if (!items || items.length === 0) return;

  const item = items[0];
  returnCard.innerHTML = `
    ${item.thumbnail ? `<img class="rc-thumb" src="${escapeHtml(item.thumbnail)}" alt="" />` : `<div class="rc-thumb"></div>`}
    <div class="rc-info">
      <div class="rc-label">Wroc do nauki</div>
      <div class="rc-title">${escapeHtml(item.title || (item.source === "youtube" ? "YouTube" : "Material"))}</div>
      <div class="rc-meta">Ostatnio: ${formatRelativeDate(item.lastOpenedAt)} · ${contentStatusText(item.savedPhrasesCount)}</div>
    </div>
    <div class="rc-actions">
      <button class="rc-continue">▶ Kontynuuj</button>
    </div>
  `;
  returnCard.classList.add("visible");
  returnCard.querySelector(".rc-continue").addEventListener("click", () => continueContent(item));
}

initReturnCard();

// ---------------------------------------------------------------------------
// Etap 01 - Fundament UX: bottom tab navigation. Switching tabs is pure CSS
// visibility (see .tab-panel.active) - it never touches the WebSocket or
// the native audio capture, so listening keeps running if the user taps
// over to check Trening/Postepy mid-session. That's the whole point: the
// product brief wants training to surface during listening, not after it,
// without ever interrupting playback.
// ---------------------------------------------------------------------------

function switchTab(tabName) {
  tabPanels.forEach((p) => p.classList.toggle("active", p.dataset.tab === tabName));
  navBtns.forEach((b) => b.classList.toggle("active", b.dataset.tab === tabName));
  if (tabName === "home") renderHomeExtras();
  if (tabName === "progress") renderProgressTab();
}

navBtns.forEach((btn) => btn.addEventListener("click", () => switchTab(btn.dataset.tab)));

/** "Twoj dzisiejszy trening" card + the Zapisane/Opanowane stat tiles on
 * the home screen - both read data that already exists (GET
 * /api/training/progress), no new backend endpoint needed for this. Empty
 * state for a brand new account points at Sluchaj instead of showing
 * zeros nobody asked for yet. */
async function renderHomeExtras() {
  let progress;
  try {
    const res = await fetch(`/api/training/progress?userId=${encodeURIComponent(getUserId())}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    progress = await res.json();
  } catch {
    homeTrainingCard.innerHTML = "";
    homeStats.innerHTML = "";
    return;
  }

  if (progress.total === 0) {
    homeTrainingCard.innerHTML = `
      <div class="home-empty">
        <p>Jeszcze nic tu nie masz. Zacznij sluchac czegos ciekawego, a DIUBI zbierze z tego frazy do nauki.</p>
        <button id="homeFindBtn">Znajdz material, ktory Cie interesuje</button>
      </div>
    `;
    document.getElementById("homeFindBtn").addEventListener("click", () => switchTab("listen"));
    homeStats.innerHTML = "";
    return;
  }

  const pending = progress.fresh + progress.needsReview;
  if (pending > 0) {
    const minutesEst = Math.max(1, Math.round(pending * 0.4));
    homeTrainingCard.innerHTML = `
      <div class="home-card">
        <h3>Twoj dzisiejszy trening</h3>
        <div class="hc-count">${pending} ${pending === 1 ? "fraza" : "frazy"}</div>
        <p>Czeka na utrwalenie · Okolo ${minutesEst} min</p>
        <button id="homeTrainBtn">Rozpocznij trening</button>
      </div>
    `;
    document.getElementById("homeTrainBtn").addEventListener("click", () => openTrening());
  } else {
    homeTrainingCard.innerHTML = "";
  }

  homeStats.innerHTML = `
    <div class="home-stats">
      <div class="hs-item"><div class="hs-value">${progress.total}</div><div class="hs-label">Zapisane frazy</div></div>
      <div class="hs-item"><div class="hs-value success">${progress.mastered}</div><div class="hs-label">Opanowane</div></div>
    </div>
  `;
}

renderHomeExtras();

/** Postepy tab: the same /api/training/progress data as the home card,
 * just laid out as a small dashboard instead of a single nudge. */
async function renderProgressTab() {
  progressContent.innerHTML = `<p class="loading">Wczytuje...</p>`;
  let progress;
  try {
    const res = await fetch(`/api/training/progress?userId=${encodeURIComponent(getUserId())}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    progress = await res.json();
  } catch (err) {
    progressContent.innerHTML = `<p class="error-text">Nie udalo sie wczytac: ${escapeHtml(err.message)}</p>`;
    return;
  }

  if (progress.total === 0) {
    progressContent.innerHTML = `<p class="home-empty">Jeszcze nie masz zadnych fraz do sledzenia. Zacznij sluchac i zapisuj to, czego nie rozumiesz.</p>`;
    return;
  }

  progressContent.innerHTML = `
    <div class="progress-grid">
      <div class="pg-item"><div class="pg-value amber">${progress.today.correct}/${progress.today.attempts}</div><div class="pg-label">Dzisiaj</div></div>
      <div class="pg-item"><div class="pg-value success">${progress.mastered}</div><div class="pg-label">Opanowane</div></div>
      <div class="pg-item"><div class="pg-value">${progress.needsReview}</div><div class="pg-label">Do powtorki</div></div>
      <div class="pg-item"><div class="pg-value">${progress.fresh}</div><div class="pg-label">Nowe</div></div>
      ${
        progress.pronunciationPracticed > 0
          ? `<div class="pg-item"><div class="pg-value success">${progress.pronunciationAvgBest}%</div><div class="pg-label">Wymowa (${progress.pronunciationPracticed})</div></div>`
          : ""
      }
    </div>
    ${progressReviewCtaHtml(progress)}
  `;
  document.getElementById("progressReviewCta")?.addEventListener("click", () => openReview());
}

/** Audit finding: Postepy showed accurate numbers (after the earlier
 * counting-bug fix) but nothing telling the user what to actually do with
 * them - a purely passive readout. Surfaces the one action the numbers
 * already imply: something is due, or there's something new to start
 * learning. Needs-review takes priority - it's time-sensitive (the whole
 * point of spaced repetition is reviewing close to the scheduled moment),
 * unseen-but-ready phrases aren't going anywhere. */
function progressReviewCtaHtml(progress) {
  if (progress.needsReview > 0) {
    return `<button class="btn-progress-cta" id="progressReviewCta">🔁 Zacznij Powtorke (${progress.needsReview})</button>`;
  }
  if (progress.fresh > 0) {
    return `<button class="btn-progress-cta" id="progressReviewCta">🔁 Poznaj nowe frazy (${progress.fresh})</button>`;
  }
  return "";
}

// ---------------------------------------------------------------------------
// Powtorka: active recall, not a passive list. The phrase comes up first,
// alone - you try to recall it yourself, THEN (optionally) hear the real
// audio it came from, THEN see the answer. Recall-before-reveal is the
// whole point; showing the translation immediately would just be re-reading
// the notebook with extra steps.
// ---------------------------------------------------------------------------

let reviewQueue = [];
let reviewIndex = 0;

powtorkaBtn?.addEventListener("click", openReview);

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function openReview(options = {}) {
  const { contentId } = options;
  const overlay = openModal(`<h2>🔁 Powtórka</h2><p class="loading">Wczytuje...</p>`);
  const card = overlay.querySelector(".modal-card");

  let phrases;
  try {
    const res = await fetch(`/api/phrases?userId=${encodeURIComponent(getUserId())}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    phrases = await res.json();
  } catch (err) {
    card.innerHTML = `<h2>🔁 Powtórka</h2><p class="error-text">Nie udalo sie wczytac: ${escapeHtml(err.message)}</p><div class="modal-actions"><button class="btn-close">Zamknij</button></div>`;
    card.querySelector(".btn-close").addEventListener("click", () => overlay.remove());
    return;
  }

  // Scoped to one source (from the "Wroc do nauki" card) when asked - but
  // fall back to the full set rather than show an empty review if nothing
  // in that scope has a contentId yet (phrases saved before this field
  // existed).
  if (contentId) {
    const scoped = phrases.filter((p) => p.contentId === contentId);
    if (scoped.length > 0) phrases = scoped;
  }

  if (phrases.length === 0) {
    card.innerHTML = `
      <h2>🔁 Powtórka</h2>
      <p class="notebook-empty">Jeszcze nic nie masz w pamietniku. Zaznacz slowo w transkrypcji i kliknij ⭐ Zapamietaj.</p>
      <div class="modal-actions"><button class="btn-close">Zamknij</button></div>
    `;
    card.querySelector(".btn-close").addEventListener("click", () => overlay.remove());
    return;
  }

  // Due phrases (new or whose scheduled date has arrived) come first;
  // ones scheduled for the future are left out entirely - unless that
  // would leave an empty queue, in which case fall back to the full set
  // rather than show nothing when the user explicitly opened Powtorka.
  const due = phrases.filter((p) => isSrsDueOrNew(p.srs));
  reviewQueue = due.length > 0 ? shuffle(due) : shuffle(phrases);
  reviewIndex = 0;
  renderReviewPrompt(card);
}

/** Mirrors srs.js isDueOrNew() - kept in sync by hand since the client has
 * no import mechanism for the server's srs.js module. */
function isSrsDueOrNew(srs) {
  if (!srs || srs.status === "new") return true;
  return srs.nextReviewAt <= Date.now();
}

/** Backward navigation across the whole saved set — without this, Powtorka
 * was one-way (forward-only via "Nastepna"), no way back to a phrase you
 * just saw. Forward movement already exists per-screen (Nastepna on the
 * answer side, skip-ahead below on the question side) with its own label/
 * meaning there, so this only adds Prev to avoid two differently-wired
 * "Nastepna" buttons stacked on the same card. Always lands back on the
 * question side, not mid-answer. */
function reviewNavHtml() {
  return `
    <div class="review-nav">
      <button class="btn-secondary btn-review-prev" ${reviewIndex === 0 ? "disabled" : ""}>← Poprzednia</button>
    </div>
  `;
}

function wireReviewNav(card) {
  card.querySelector(".btn-review-prev")?.addEventListener("click", () => {
    if (reviewIndex > 0) {
      reviewIndex--;
      renderReviewPrompt(card);
    }
  });
}

/** Loads the "what does this mean" quiz for the current card (see
 * GET /api/phrases/:id/meaning-options) - works on any saved phrase, not
 * just the Trening-ready subset with a pre-built exercise. Blind
 * self-assessment used to be the only option here; a real multiple-choice
 * question is both a better memory test and lets the server grade it
 * objectively, same as Trening already does. */
function renderReviewPrompt(card) {
  const p = reviewQueue[reviewIndex];
  card.innerHTML = `
    <h2>🔁 Powtórka <span class="review-progress">${reviewIndex + 1} / ${reviewQueue.length}</span></h2>
    ${reviewNavHtml()}
    <p class="review-prompt">Co znaczy:</p>
    <p class="review-phrase">${escapeHtml(p.phrase)}</p>
    <p class="loading">Przygotowuje pytanie...</p>
  `;
  wireReviewNav(card);
  loadReviewQuiz(card, p);
}

async function loadReviewQuiz(card, p) {
  let data;
  try {
    const res = await fetch(`/api/phrases/${p.id}/meaning-options?userId=${encodeURIComponent(getUserId())}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
  } catch (err) {
    // Stale guard - the user may have navigated to a different card (Prev/
    // Skip) while this was in flight.
    if (reviewQueue[reviewIndex] !== p) return;
    card.insertAdjacentHTML(
      "beforeend",
      `<p class="error-text">Nie udalo sie przygotowac pytania: ${escapeHtml(err.message)}</p>
       <div class="modal-actions">
         <button class="btn-secondary btn-review-retry">Sprobuj ponownie</button>
         ${reviewIndex + 1 < reviewQueue.length ? `<button class="btn-secondary btn-review-skip">Pomin →</button>` : ""}
         <button class="btn-close">Zamknij</button>
       </div>`
    );
    card.querySelector(".loading")?.remove();
    card.querySelector(".btn-close").addEventListener("click", () => card.closest(".modal-overlay").remove());
    card.querySelector(".btn-review-retry")?.addEventListener("click", () => renderReviewPrompt(card));
    card.querySelector(".btn-review-skip")?.addEventListener("click", () => {
      reviewIndex++;
      renderReviewPrompt(card);
    });
    return;
  }
  if (reviewQueue[reviewIndex] !== p) return; // stale guard, see above
  renderReviewQuiz(card, p, data.options, data.correctIndex);
}

function renderReviewQuiz(card, p, options, correctIndex) {
  card.innerHTML = `
    <h2>🔁 Powtórka <span class="review-progress">${reviewIndex + 1} / ${reviewQueue.length}</span></h2>
    ${reviewNavHtml()}
    <p class="review-prompt">Co znaczy:</p>
    <p class="review-phrase">${escapeHtml(p.phrase)}</p>
    <div class="training-options">
      ${options.map((opt, i) => `<button class="training-option" data-index="${i}">${escapeHtml(opt)}</button>`).join("")}
    </div>
    <div class="modal-actions">
      ${p.hasClip ? `<button class="btn-secondary btn-play-clip">▶ Posluchaj fragmentu</button>` : ""}
      ${reviewIndex + 1 < reviewQueue.length ? `<button class="btn-secondary btn-review-skip">Pomin →</button>` : ""}
      <button class="btn-close">Zamknij</button>
    </div>
  `;
  wireReviewNav(card);
  card.querySelector(".btn-close").addEventListener("click", () => card.closest(".modal-overlay").remove());
  card.querySelector(".btn-review-skip")?.addEventListener("click", () => {
    reviewIndex++;
    renderReviewPrompt(card);
  });
  card.querySelectorAll(".training-option").forEach((btn) => {
    btn.addEventListener("click", () => handleReviewAnswer(card, p, Number(btn.dataset.index), correctIndex, options));
  });
  if (p.hasClip) {
    card.querySelector(".btn-play-clip").addEventListener("click", (e) => {
      let audio = card.querySelector("audio.review-audio");
      if (!audio) {
        audio = document.createElement("audio");
        audio.className = "review-audio clip-player";
        audio.controls = true;
        audio.src = `/clips/${p.id}.wav`;
        wireClipAudio(audio);
        e.currentTarget.insertAdjacentElement("afterend", audio);
      }
      audio.play();
    });
  }
}

/** Grades the quiz answer via the same endpoint Trening's multiple-choice
 * questions already use (POST /api/training/:id/attempt, {correct}) - SRS
 * doesn't need to know which screen an attempt came from, only whether it
 * was right. Then re-renders as a full answer-reveal screen (same fields
 * Powtorka always showed after "Pokaz odpowiedz"), so this is still a
 * real review, not just a quiz with no context. */
function handleReviewAnswer(card, p, chosenIndex, correctIndex, options) {
  const isCorrect = chosenIndex === correctIndex;
  fetch(`/api/training/${p.id}/attempt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ userId: getUserId(), correct: isCorrect }),
  }).catch(() => {});

  const hasNext = reviewIndex + 1 < reviewQueue.length;
  card.innerHTML = `
    <h2>🔁 Powtórka <span class="review-progress">${reviewIndex + 1} / ${reviewQueue.length}</span></h2>
    ${reviewNavHtml()}
    <p class="review-prompt">Co znaczy:</p>
    <p class="review-phrase">${escapeHtml(p.phrase)}</p>
    <div class="training-options">
      ${options
        .map((opt, i) => {
          const cls = i === correctIndex ? "correct" : i === chosenIndex ? "incorrect" : "";
          return `<button class="training-option ${cls}" disabled>${escapeHtml(opt)}</button>`;
        })
        .join("")}
    </div>
    ${p.contextSentence ? `<p class="phrase-src">${escapeHtml(p.contextSentence)}</p>` : ""}
    ${phraseSrcTranslationHtml(p.sentenceTranslation)}
    ${confidenceWarningHtml(p.lowConfidence)}
    ${clipPlayerHtml(p)}
    ${explainFieldsHtml(p)}
    <div class="modal-actions">
      <button class="btn-secondary btn-review-pronounce">🎤 Cwicz wymowe</button>
    </div>
    <div class="modal-actions">
      <button class="btn-remember btn-review-next">${hasNext ? "Nastepna →" : "Zakoncz powtorke"}</button>
      <button class="btn-close">Zamknij</button>
    </div>
  `;
  wireReviewNav(card);
  card.querySelector(".btn-close").addEventListener("click", () => card.closest(".modal-overlay").remove());
  card.querySelector(".btn-review-pronounce").addEventListener("click", () => openPronunciationPractice(p));
  card.querySelector(".btn-review-next").addEventListener("click", () => {
    if (hasNext) {
      reviewIndex++;
      renderReviewPrompt(card);
    } else {
      track("review_completed", { count: reviewQueue.length });
      card.closest(".modal-overlay").remove();
    }
  });
  wireClipAudioElements(card);
}

// ---------------------------------------------------------------------------
// Cwicz wymowe: read a saved phrase's own sentence aloud, Whisper
// transcribes it, the server compares word-by-word against the target text
// (see server.js scorePronunciation()) for a % score and a per-word
// correct/incorrect breakdown. This measures whether the model understood
// what was said, not true phonetic pronunciation - a reasonable proxy, but
// never presented as more than that.
// ---------------------------------------------------------------------------

let pronunciationRecorder = null;
let pronunciationChunks = [];
let pronunciationStream = null;

function micAvailable() {
  return Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === "function");
}

async function startPronunciationRecording(onStop) {
  pronunciationStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  pronunciationChunks = [];
  const mimeType = MediaRecorder.isTypeSupported("audio/webm") ? "audio/webm" : "";
  pronunciationRecorder = mimeType ? new MediaRecorder(pronunciationStream, { mimeType }) : new MediaRecorder(pronunciationStream);
  pronunciationRecorder.ondataavailable = (e) => {
    if (e.data.size > 0) pronunciationChunks.push(e.data);
  };
  pronunciationRecorder.onstop = () => {
    pronunciationStream.getTracks().forEach((t) => t.stop());
    pronunciationStream = null;
    const blob = new Blob(pronunciationChunks, { type: pronunciationRecorder.mimeType || "audio/webm" });
    onStop(blob);
  };
  pronunciationRecorder.start();
}

function stopPronunciationRecording() {
  if (pronunciationRecorder && pronunciationRecorder.state !== "inactive") pronunciationRecorder.stop();
}

// Closing the modal mid-recording (Zamknij, or clicking outside the card)
// doesn't go through stopPronunciationRecording() above - without this,
// the mic stream would keep capturing silently in the background forever,
// since the track-stop cleanup normally only runs inside onstop. Detaches
// onstop first so an abandoned recording's blob is never processed against
// a modal that's already gone.
function releasePronunciationMic() {
  if (pronunciationRecorder && pronunciationRecorder.state !== "inactive") {
    pronunciationRecorder.onstop = null;
    pronunciationRecorder.stop();
  }
  if (pronunciationStream) {
    pronunciationStream.getTracks().forEach((t) => t.stop());
    pronunciationStream = null;
  }
}

async function blobToBase64(blob) {
  const buffer = await blob.arrayBuffer();
  return arrayBufferToBase64(buffer);
}

// ---------------------------------------------------------------------------
// "D" voice assistant - the half-measure version of the "Hej DIUBI" idea:
// no always-on wake-word listening (nothing to train, nothing that can
// false-positive on a word in the podcast itself), just a floating button
// that's reachable from every tab. Tap it, it pauses whatever's playing and
// records a few seconds of you asking about something you just heard
// ("co znaczy X", optionally "... i zapisz to"), sends that up to
// /api/assistant/command alongside the lines DIUBI already transcribed,
// and speaks the answer back - built for the original "driving and can't
// safely dig through a transcript" problem. Scoped to DIUBI's own YouTube
// playback for now (see showAssistantBtn) - pausing/resuming an external
// app (Spotify etc.) needs Android's generic media-session control, not
// built yet.
// ---------------------------------------------------------------------------

let assistantState = "idle"; // "idle" | "recording" | "processing"
let assistantStream = null;
let assistantRecorder = null;
let assistantChunks = [];
let assistantAutoStopTimer = null;
let assistantAudioEl = null;
const ASSISTANT_MAX_RECORDING_MS = 6000;

function showAssistantBtn() {
  assistantBtn?.classList.add("visible");
}

function hideAssistantBtn() {
  assistantBtn?.classList.remove("visible");
  releaseAssistantMic();
  setAssistantState("idle");
  hideAssistantStatus();
}

function setAssistantState(state) {
  assistantState = state;
  if (!assistantBtn) return;
  assistantBtn.classList.remove("recording", "processing");
  if (state === "recording") assistantBtn.classList.add("recording");
  if (state === "processing") assistantBtn.classList.add("processing");
  assistantBtn.disabled = state === "processing";
}

function showAssistantStatus(text) {
  if (!assistantStatus) return;
  assistantStatus.textContent = text;
  assistantStatus.classList.add("visible");
}

function hideAssistantStatus() {
  assistantStatus?.classList.remove("visible");
}

function releaseAssistantMic() {
  clearTimeout(assistantAutoStopTimer);
  assistantAutoStopTimer = null;
  if (assistantRecorder && assistantRecorder.state !== "inactive") {
    assistantRecorder.onstop = null;
    assistantRecorder.stop();
  }
  if (assistantStream) {
    assistantStream.getTracks().forEach((t) => t.stop());
    assistantStream = null;
  }
}

/** Pauses whatever DIUBI itself is currently playing - YouTube only for
 * now, same scope as the rest of the player-control code (ytPlayer). On
 * the native Android app, also releases CaptureService's own system-audio
 * AudioRecord for the recording's duration - confirmed on a real device
 * that leaving it running makes getUserMedia fail outright (NotReadableError,
 * "Could not start audio source"), since some phones won't open the mic
 * while another capture session already holds one. See
 * resumePlaybackAfterAssistant/CaptureService.pauseForMic. */
function pausePlaybackForAssistant() {
  if (playerPlatform === "youtube" && ytPlayer && typeof ytPlayer.pauseVideo === "function") {
    ytPlayer.pauseVideo();
  }
  if (window.DiubiNative && typeof window.DiubiNative.pauseAudioCaptureForMic === "function") {
    window.DiubiNative.pauseAudioCaptureForMic();
  }
}

function resumePlaybackAfterAssistant() {
  if (playerPlatform === "youtube" && ytPlayer && typeof ytPlayer.playVideo === "function") {
    ytPlayer.playVideo();
  }
  if (window.DiubiNative && typeof window.DiubiNative.resumeAudioCaptureAfterMic === "function") {
    window.DiubiNative.resumeAudioCaptureAfterMic();
  }
}

/** Last ~15 heard lines, in the order DIUBI revealed them - works the same
 * for live ASR rows (elapsedMs set) and captions-sync rows (no elapsedMs,
 * see pollCaptionPlayback) since this never looks at elapsedMs at all, just
 * text/translation/segmentId (the last of which saveToNotebook needs for
 * clip linkage, same as the tap-a-word path already provides). */
function recentTranscriptForAssistant() {
  return Array.from(rows.entries())
    .filter(([key, row]) => key !== "pending" && row.originalCell.textContent.trim())
    .slice(-15)
    .map(([, row]) => ({
      segmentId: row.originalCell.dataset.segmentId ? Number(row.originalCell.dataset.segmentId) : null,
      text: row.originalCell.textContent,
      translation: row.translationCell.textContent,
    }));
}

assistantBtn?.addEventListener("click", () => {
  if (assistantState === "idle") startAssistantListening();
  else if (assistantState === "recording") stopAssistantRecording();
  // "processing" - button is disabled, nothing to do.
});

async function startAssistantListening() {
  if (!micAvailable()) {
    showAssistantStatus("Mikrofon niedostepny w tej przegladarce.");
    return;
  }
  pausePlaybackForAssistant();
  try {
    assistantStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    // TEMPORARY: showing the real error name/message instead of a single
    // generic string - "permission denied" is only one of several reasons
    // this can reject (no mic device, WebView/platform not supporting it,
    // an exception inside the native onPermissionRequest bridge...), and
    // guessing a fix blind without knowing which one actually happened
    // would just burn another build-and-test cycle.
    console.error("[assistant] getUserMedia failed:", err);
    showAssistantStatus(`Blad mikrofonu: ${err.name || "?"} - ${err.message || "brak szczegolow"}`);
    resumePlaybackAfterAssistant();
    return;
  }
  setAssistantState("recording");
  showAssistantStatus("Sluchame... (powiedz np. 'co znaczy ...')");
  assistantChunks = [];
  const mimeType = MediaRecorder.isTypeSupported("audio/webm") ? "audio/webm" : "";
  assistantRecorder = mimeType ? new MediaRecorder(assistantStream, { mimeType }) : new MediaRecorder(assistantStream);
  assistantRecorder.ondataavailable = (e) => {
    if (e.data.size > 0) assistantChunks.push(e.data);
  };
  assistantRecorder.onstop = () => {
    assistantStream?.getTracks().forEach((t) => t.stop());
    assistantStream = null;
    const blob = new Blob(assistantChunks, { type: assistantRecorder.mimeType || "audio/webm" });
    handleAssistantRecordingDone(blob);
  };
  assistantRecorder.start();
  assistantAutoStopTimer = setTimeout(stopAssistantRecording, ASSISTANT_MAX_RECORDING_MS);
}

function stopAssistantRecording() {
  clearTimeout(assistantAutoStopTimer);
  assistantAutoStopTimer = null;
  if (assistantRecorder && assistantRecorder.state !== "inactive") assistantRecorder.stop();
}

async function handleAssistantRecordingDone(blob) {
  setAssistantState("processing");
  showAssistantStatus("Przetwarzam...");
  let data;
  try {
    const audioBase64 = await blobToBase64(blob);
    const res = await fetch("/api/assistant/command", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        userId: getUserId(),
        audioBase64,
        mimeType: blob.type,
        targetLang: targetLangInput.value.trim() || "pl",
        recentTranscript: recentTranscriptForAssistant(),
      }),
    });
    data = await res.json();
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  } catch (err) {
    showAssistantStatus(`Blad: ${err.message}`);
    setAssistantState("idle");
    resumePlaybackAfterAssistant();
    return;
  }

  showAssistantStatus(data.replyText || "...");

  if (data.understood && data.explainData) {
    // Always saves - asking "czy zapisac?" every time and waiting for a
    // second recording was more friction than it was worth (confirmed in
    // testing): asking the assistant what something means is itself a
    // clear enough signal the phrase is worth keeping.
    try {
      await saveToNotebook(data.phrase, data.contextSentence, data.explainData, data.segmentId, data.sentenceTranslation, null, false);
      showAssistantStatus(`${data.replyText} ⭐ Zapisano.`);
    } catch {
      // Not fatal - the spoken explanation still happened, just the save didn't.
    }
  }

  finishAssistantTurn(data.replyAudioBase64);
}

/** Speaks the reply (if TTS succeeded) and only resumes playback once that
 * finishes - so the answer doesn't get talked over by the podcast starting
 * back up. Falls back to resuming right away (after a short pause to read
 * the status text) if there's no audio to play. */
function finishAssistantTurn(replyAudioBase64) {
  setAssistantState("idle");
  const afterReply = () => {
    resumePlaybackAfterAssistant();
    hideAssistantStatus();
  };
  if (!replyAudioBase64) {
    setTimeout(afterReply, 2500);
    return;
  }
  assistantAudioEl = new Audio(`data:audio/mp3;base64,${replyAudioBase64}`);
  assistantAudioEl.addEventListener("ended", afterReply, { once: true });
  assistantAudioEl.addEventListener("error", afterReply, { once: true });
  assistantAudioEl.play().catch(afterReply);
}

function openPronunciationPractice(p) {
  releasePronunciationMic(); // safety net against a stale stream from a previous unclosed session
  const overlay = openModal("");
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) releasePronunciationMic();
  });
  const card = overlay.querySelector(".modal-card");
  renderPronunciationPractice(card, p);
}

function pronunciationTargetText(p) {
  return p.contextSentence || p.example || p.phrase;
}

function renderPronunciationPractice(card, p) {
  const targetText = pronunciationTargetText(p);
  card.innerHTML = `
    <h2>🎤 Cwicz wymowe</h2>
    <p class="review-prompt">Przeczytaj na glos:</p>
    <p class="pronunciation-target">${escapeHtml(targetText)}</p>
    <div class="pronunciation-record-wrap">
      <button class="pronunciation-record-btn" id="pronunciationRecordBtn">🎤</button>
      <p class="pronunciation-status" id="pronunciationStatus">Kliknij, by zaczac nagrywanie</p>
    </div>
    <div class="modal-actions">
      <button class="btn-close">Zamknij</button>
    </div>
  `;
  card.querySelector(".btn-close").addEventListener("click", () => {
    releasePronunciationMic();
    card.closest(".modal-overlay").remove();
  });

  const recordBtn = card.querySelector("#pronunciationRecordBtn");
  const statusEl = card.querySelector("#pronunciationStatus");

  if (!micAvailable()) {
    recordBtn.disabled = true;
    statusEl.textContent = "Nagrywanie glosu wymaga bezpiecznego polaczenia (https) - niedostepne na tym adresie.";
    return;
  }

  let recording = false;
  recordBtn.addEventListener("click", async () => {
    if (!recording) {
      try {
        await startPronunciationRecording((blob) => handlePronunciationRecording(card, p, blob));
      } catch {
        statusEl.textContent = "Nie udalo sie uzyskac dostepu do mikrofonu.";
        return;
      }
      recording = true;
      recordBtn.classList.add("recording");
      statusEl.textContent = "Nagrywam... kliknij, by zakonczyc";
    } else {
      recording = false;
      recordBtn.disabled = true;
      recordBtn.classList.remove("recording");
      statusEl.textContent = "Przetwarzam...";
      stopPronunciationRecording();
    }
  });
}

async function handlePronunciationRecording(card, p, blob) {
  const audioBase64 = await blobToBase64(blob);
  let result;
  try {
    const res = await fetch(`/api/pronunciation/${p.id}/attempt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: getUserId(), audioBase64, mimeType: blob.type }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    result = await res.json();
  } catch {
    const statusEl = card.querySelector("#pronunciationStatus");
    if (statusEl) statusEl.textContent = "Nie udalo sie przetworzyc nagrania. Sprobuj ponownie.";
    const recordBtn = card.querySelector("#pronunciationRecordBtn");
    if (recordBtn) recordBtn.disabled = false;
    return;
  }
  renderPronunciationResult(card, p, result);
}

function renderPronunciationResult(card, p, result) {
  const wordsHtml = result.words
    .map((w) => `<span class="pw ${w.correct ? "pw-correct" : "pw-incorrect"}">${escapeHtml(w.text)}</span>`)
    .join(" ");
  const headline =
    result.score === 100
      ? "Swietnie! Wykonales zadanie w 100% poprawnie."
      : result.score >= 80
        ? "Bardzo dobrze!"
        : result.score >= 50
          ? "Niezle, ale jest co poprawic."
          : "Sprobuj jeszcze raz, wyrazniej.";
  card.innerHTML = `
    <h2>🎤 Cwicz wymowe</h2>
    <p class="pronunciation-score">${result.score}%</p>
    <p class="pronunciation-headline">${escapeHtml(headline)}</p>
    <p class="pronunciation-target pronunciation-highlighted">${wordsHtml}</p>
    <div class="modal-actions">
      <button class="btn-remember btn-pronunciation-retry">🎤 Sprobuj ponownie</button>
      <button class="btn-close">Zamknij</button>
    </div>
  `;
  card.querySelector(".btn-close").addEventListener("click", () => card.closest(".modal-overlay").remove());
  card.querySelector(".btn-pronunciation-retry").addEventListener("click", () => renderPronunciationPractice(card, p));
}

// ---------------------------------------------------------------------------
// Trening: turns saved Pamietnik phrases into fill-in-the-blank questions -
// multiple choice, immediate feedback, then a short progress summary. The
// exercise itself is generated server-side right after "Zapamietaj" (see
// server.js generateExercise()); this just presents what's already there
// and records each answer. A soft "Trening gotowy" banner (never a modal,
// never pauses listening) nudges the user in once enough pile up - see
// showTrainingBanner() / server.js notifyTrainingReadyIfDue().
// ---------------------------------------------------------------------------

let trainingQueue = [];
let trainingIndex = 0;
let trainingSessionCorrect = 0;

treningBtn?.addEventListener("click", () => openTrening());

function showTrainingBanner(count) {
  trainingBanner.innerHTML = `
    <span class="tb-text">🎯 Twoj trening jest gotowy (${count} ${count === 1 ? "fraza" : "frazy"})</span>
    <div class="tb-actions">
      <button class="tb-start">Zacznij</button>
      <button class="tb-dismiss">Pozniej</button>
    </div>
  `;
  trainingBanner.classList.add("visible");
  trainingBanner.querySelector(".tb-start").addEventListener("click", () => {
    hideTrainingBanner();
    openTrening();
  });
  trainingBanner.querySelector(".tb-dismiss").addEventListener("click", hideTrainingBanner);
}

function hideTrainingBanner() {
  trainingBanner.classList.remove("visible");
  trainingBanner.innerHTML = "";
}

async function openTrening() {
  const overlay = openModal(`<h2>🎯 Trening</h2><p class="loading">Wczytuje...</p>`);
  const card = overlay.querySelector(".modal-card");

  let phrases;
  try {
    const res = await fetch(`/api/training?userId=${encodeURIComponent(getUserId())}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    phrases = await res.json();
  } catch (err) {
    card.innerHTML = `<h2>🎯 Trening</h2><p class="error-text">Nie udalo sie wczytac: ${escapeHtml(err.message)}</p><div class="modal-actions"><button class="btn-close">Zamknij</button></div>`;
    card.querySelector(".btn-close").addEventListener("click", () => overlay.remove());
    return;
  }

  if (phrases.length === 0) {
    card.innerHTML = `
      <h2>🎯 Trening</h2>
      <p class="notebook-empty">Jeszcze nie ma gotowych cwiczen. Zapisz kilka fraz z transkrypcji (⭐ Zapamietaj), a DIUBI przygotuje z nich trening.</p>
      <div class="modal-actions"><button class="btn-close">Zamknij</button></div>
    `;
    card.querySelector(".btn-close").addEventListener("click", () => overlay.remove());
    return;
  }

  // Due phrases (new, or whose scheduled SRS date has arrived) come
  // first - comfortably-mastered or future-scheduled ones are what
  // Powtorka already keeps on its own schedule; Trening's job is closing
  // gaps, not re-testing what's not due yet. Falls back to the full set
  // if nothing is due, same as before, so an explicit Trening session
  // never comes up empty.
  const due = phrases.filter((p) => isSrsDueOrNew(p.srs));
  trainingQueue = shuffle(due.length > 0 ? due : phrases);
  trainingIndex = 0;
  trainingSessionCorrect = 0;
  renderTrainingQuestion(card);
}

// A phrase one correct recall away from mastery (see POST
// /api/training/:id/attempt - mastery needs two in a row) gets a
// production check instead of another multiple-choice question: a
// brand-new sentence, typed freely, no options. Recognizing a phrase
// among three options is a much lower bar than recalling and typing it
// unprompted - this is what actually earns "mastered".
function renderTrainingQuestion(card) {
  const p = trainingQueue[trainingIndex];
  if (p.trainingStats?.correctStreak === 1) {
    renderProductionQuestion(card, p);
  } else {
    renderChoiceQuestion(card, p);
  }
}

function renderChoiceQuestion(card, p) {
  const ex = p.exercise;
  card.innerHTML = `
    <h2>🎯 Trening <span class="review-progress">${trainingIndex + 1} / ${trainingQueue.length}</span></h2>
    <p class="review-prompt">Uzupelnij zdanie:</p>
    <p class="training-blank-sentence">${escapeHtml(ex.blankedSentence)}</p>
    ${phraseSrcTranslationHtml(p.sentenceTranslation)}
    <div class="training-options">
      ${ex.options.map((opt, i) => `<button class="training-option" data-index="${i}">${escapeHtml(opt)}</button>`).join("")}
    </div>
    <div class="modal-actions">
      <button class="btn-close">Zamknij</button>
    </div>
  `;
  card.querySelector(".btn-close").addEventListener("click", () => card.closest(".modal-overlay").remove());
  card.querySelectorAll(".training-option").forEach((btn) => {
    btn.addEventListener("click", () => handleTrainingAnswer(card, Number(btn.dataset.index)));
  });
}

async function renderProductionQuestion(card, p) {
  card.innerHTML = `<h2>🎯 Trening <span class="review-progress">${trainingIndex + 1} / ${trainingQueue.length}</span></h2><p class="loading">Przygotowuje pytanie...</p>`;

  let data;
  try {
    const res = await fetch(`/api/training/${p.id}/production?userId=${encodeURIComponent(getUserId())}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
  } catch {
    // Never block the session on this - fall back to a regular question.
    renderChoiceQuestion(card, p);
    return;
  }

  card.innerHTML = `
    <h2>🎯 Trening <span class="review-progress">${trainingIndex + 1} / ${trainingQueue.length}</span></h2>
    <p class="review-prompt">Ostatni krok - wpisz brakujaca fraze:</p>
    <p class="training-blank-sentence">${escapeHtml(data.blankedSentence)}</p>
    ${phraseSrcTranslationHtml(data.sentenceTranslation)}
    <input class="training-type-input" type="text" placeholder="Wpisz fraze..." autocomplete="off" />
    <div class="modal-actions">
      <button class="btn-remember btn-training-submit">Sprawdz</button>
      <button class="btn-close">Zamknij</button>
    </div>
  `;
  card.querySelector(".btn-close").addEventListener("click", () => card.closest(".modal-overlay").remove());
  const input = card.querySelector(".training-type-input");
  input.focus();
  const submit = () => handleProductionAnswer(card, p, input.value);
  card.querySelector(".btn-training-submit").addEventListener("click", submit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") submit();
  });
}

async function handleProductionAnswer(card, p, answerText) {
  const input = card.querySelector(".training-type-input");
  input.disabled = true;
  card.querySelector(".btn-training-submit").disabled = true;

  let result;
  try {
    const res = await fetch(`/api/training/${p.id}/attempt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: getUserId(), answerText }),
    });
    result = await res.json();
  } catch {
    result = { correct: false };
  }
  if (result.correct) trainingSessionCorrect++;

  const feedback = result.correct
    ? `✓ Poprawnie! Poprawna fraza: <strong>${escapeHtml(p.phrase)}</strong>`
    : `Prawie. Poprawna fraza: <strong>${escapeHtml(p.phrase)}</strong>`;
  input.insertAdjacentHTML("afterend", `<p class="training-explanation">${feedback}</p>`);

  const hasNext = trainingIndex + 1 < trainingQueue.length;
  card.querySelector(".modal-actions").innerHTML = `
    <button class="btn-remember btn-training-next">${hasNext ? "Dalej →" : "Zakoncz trening"}</button>
    <button class="btn-close">Zamknij</button>
  `;
  card.querySelector(".btn-close").addEventListener("click", () => card.closest(".modal-overlay").remove());
  card.querySelector(".btn-training-next").addEventListener("click", () => {
    if (hasNext) {
      trainingIndex++;
      renderTrainingQuestion(card);
    } else {
      renderTrainingSummary(card);
    }
  });
}

function handleTrainingAnswer(card, chosenIndex) {
  const p = trainingQueue[trainingIndex];
  const ex = p.exercise;
  const correct = chosenIndex === ex.correctIndex;
  if (correct) trainingSessionCorrect++;

  card.querySelectorAll(".training-option").forEach((btn, i) => {
    btn.disabled = true;
    if (i === ex.correctIndex) btn.classList.add("correct");
    else if (i === chosenIndex) btn.classList.add("incorrect");
  });

  if (ex.explanation) {
    card
      .querySelector(".training-options")
      .insertAdjacentHTML("afterend", `<p class="training-explanation">${escapeHtml(ex.explanation)}</p>`);
  }

  const hasNext = trainingIndex + 1 < trainingQueue.length;
  card.querySelector(".modal-actions").innerHTML = `
    <button class="btn-remember btn-training-next">${hasNext ? "Dalej →" : "Zakoncz trening"}</button>
    <button class="btn-close">Zamknij</button>
  `;
  card.querySelector(".btn-close").addEventListener("click", () => card.closest(".modal-overlay").remove());
  card.querySelector(".btn-training-next").addEventListener("click", () => {
    if (hasNext) {
      trainingIndex++;
      renderTrainingQuestion(card);
    } else {
      renderTrainingSummary(card);
    }
  });

  // Fire-and-forget - the next question doesn't wait on this.
  fetch(`/api/training/${p.id}/attempt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ userId: getUserId(), correct }),
  }).catch(() => {});
}

async function renderTrainingSummary(card) {
  card.innerHTML = `<h2>🎯 Trening</h2><p class="loading">Podliczam...</p>`;
  let progress = null;
  try {
    const res = await fetch(`/api/training/progress?userId=${encodeURIComponent(getUserId())}`);
    if (res.ok) progress = await res.json();
  } catch {
    // Session total below still renders even if the server-side tally fails.
  }

  card.innerHTML = `
    <h2>🎯 Trening - podsumowanie</h2>
    <p class="review-prompt">Ta sesja: ${trainingSessionCorrect} / ${trainingQueue.length} poprawnych</p>
    ${
      progress
        ? `
      <div class="training-stats">
        <div class="training-stat"><div class="ts-value">${progress.today.correct}/${progress.today.attempts}</div><div class="ts-label">Dzisiaj</div></div>
        <div class="training-stat"><div class="ts-value">${progress.mastered}</div><div class="ts-label">Opanowane</div></div>
        <div class="training-stat"><div class="ts-value">${progress.needsReview}</div><div class="ts-label">Do powtorki</div></div>
      </div>
    `
        : ""
    }
    <div class="modal-actions"><button class="btn-close">Zamknij</button></div>
  `;
  card.querySelector(".btn-close").addEventListener("click", () => card.closest(".modal-overlay").remove());
}
