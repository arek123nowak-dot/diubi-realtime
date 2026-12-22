(function () {
  const HOST_ID = "diubi-overlay-host";
  let host = document.getElementById(HOST_ID);
  if (!host) {
    host = document.createElement("div");
    host.id = HOST_ID;
    document.documentElement.appendChild(host);
  }
  const shadow = host.shadowRoot || host.attachShadow({ mode: "open" });

  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      .wrap {
        position: fixed;
        right: 16px;
        bottom: 16px;
        width: 420px;
        max-width: calc(100vw - 32px);
        background: #171a21;
        color: #e8eaed;
        border: 1px solid #2a2f3a;
        border-radius: 12px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
        z-index: 2147483647;
        overflow: hidden;
        display: none;
        flex-direction: column;
        height: 320px;
        min-width: 300px;
        min-height: 180px;
      }
      .wrap.visible { display: flex; }
      .resizeHandle {
        position: absolute;
        right: 2px;
        bottom: 2px;
        width: 16px;
        height: 16px;
        cursor: nwse-resize;
        background: linear-gradient(135deg, transparent 50%, #4d6bff 50%);
        border-bottom-right-radius: 12px;
        opacity: 0.55;
      }
      .resizeHandle:hover { opacity: 1; }
      .header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 8px 12px;
        border-bottom: 1px solid #2a2f3a;
        font-size: 12px;
        color: #8a92a3;
        cursor: move;
        user-select: none;
      }
      .closeBtn { background: none; border: none; color: #8a92a3; cursor: pointer; font-size: 16px; line-height: 1; }
      .brand { display: flex; align-items: center; gap: 6px; color: #e8eaed; font-weight: 600; }
      .brand img { width: 16px; height: 16px; border-radius: 4px; }
      .reel { flex: 1; min-height: 0; overflow-y: auto; scroll-behavior: smooth; }
      .row { display: grid; grid-template-columns: 1fr 1fr; border-bottom: 1px solid #2a2f3a; }
      .cell { padding: 10px 12px; font-size: 0.9rem; line-height: 1.4; transition: background-color 0.3s ease; }
      .cell.original { border-right: 1px solid #2a2f3a; background: rgba(255, 107, 107, 0.07); }
      .cell.original.active { background: rgba(255, 107, 107, 0.22); }
      .cell.translation { background: rgba(76, 175, 80, 0.07); font-weight: 500; }
      .cell.translation.active { background: rgba(76, 175, 80, 0.22); }
      .cell.translation.failed { background: rgba(255, 107, 107, 0.15); font-style: italic; font-weight: 400; color: #8a92a3; }
      .status { padding: 6px 12px; font-size: 11px; color: #8a92a3; min-height: 1.3em; }
      .headerBtns { display: flex; gap: 10px; align-items: center; }
      .notebookBtn { background: none; border: none; color: #8a92a3; cursor: pointer; font-size: 14px; line-height: 1; }

      /* Word/phrase lookup — selecting text in the original column shows
         this, same idea and markup as the web app's version (public/app.js),
         just scoped into this shadow tree so it can't leak host-page styles
         in or its own styles out. */
      .word {
        cursor: pointer;
        border-radius: 3px;
        padding: 0 1px;
        transition: background-color 0.15s ease;
      }
      .word:hover { background: rgba(79, 140, 255, 0.35); }
      .word-badge {
        position: fixed;
        transform: translate(-50%, -100%);
        background: #4f8cff;
        color: white;
        border-radius: 999px;
        padding: 3px 10px;
        font-size: 0.7rem;
        font-weight: 600;
        pointer-events: none;
        z-index: 2147483647;
        white-space: nowrap;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      .modal-overlay {
        position: fixed;
        inset: 0;
        background: rgba(0, 0, 0, 0.55);
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 2147483647;
        padding: 16px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      .modal-card {
        background: #171a21;
        color: #e8eaed;
        border: 1px solid #2a2f3a;
        border-radius: 14px;
        padding: 20px 22px;
        max-width: 420px;
        width: 100%;
        max-height: 80vh;
        overflow-y: auto;
      }
      .modal-card h2 { font-size: 1.05rem; margin: 0 0 4px; }
      .modal-card .phrase-src { color: #8a92a3; font-size: 0.8rem; margin: 0 0 14px; font-style: italic; }
      .modal-card .field-label { color: #8a92a3; font-size: 0.7rem; text-transform: uppercase; letter-spacing: 0.06em; margin: 14px 0 3px; }
      .modal-card .field-value { font-size: 0.95rem; line-height: 1.45; }
      .modal-card .field-value-sub { color: #8a92a3; font-size: 0.85rem; margin-top: 2px; }
      .related-expr { margin-top: 8px; }
      .related-expr:first-of-type { margin-top: 0; }
      .related-expr-main { font-weight: 600; }
      .related-expr-translation { color: #8a92a3; }
      .clip-player { width: 100%; height: 34px; margin-top: 4px; }
      .modal-card .modal-actions { display: flex; gap: 10px; margin-top: 20px; }
      .modal-card .modal-actions button { flex: 1; padding: 10px 14px; border: none; border-radius: 8px; font-size: 0.9rem; font-weight: 600; cursor: pointer; }
      .btn-remember { background: #4f8cff; color: white; }
      .btn-remember[disabled] { background: #2a2f3a; color: #8a92a3; cursor: default; }
      .btn-close, .btn-secondary { background: #2a2f3a; color: #e8eaed; }
      .pairing-code-input {
        width: 100%; box-sizing: border-box; margin-top: 12px; padding: 10px 12px;
        border-radius: 8px; border: 1px solid #2a2f3a; background: #10131a; color: #e8eaed;
        font-size: 1.1rem; letter-spacing: 0.12em; text-align: center; font-family: monospace;
      }
      .modal-card .loading, .modal-card .error-text { color: #8a92a3; font-size: 0.88rem; }
      .modal-card .error-text { color: #ff5a5a; }
      .notebook-list { display: flex; flex-direction: column; gap: 12px; margin-top: 12px; }
      .notebook-item { border: 1px solid #2a2f3a; border-radius: 10px; padding: 12px 14px; position: relative; cursor: pointer; transition: border-color 0.15s ease; }
      .notebook-item:hover { border-color: #4f8cff; }
      .notebook-item .np-phrase { font-weight: 700; font-size: 0.95rem; }
      .notebook-item .np-translation { color: #4f8cff; margin-top: 2px; }
      .notebook-item .np-context { color: #8a92a3; font-size: 0.8rem; margin-top: 6px; font-style: italic; }
      .notebook-item .np-meta { color: #8a92a3; font-size: 0.7rem; margin-top: 8px; }
      .notebook-item .np-delete { position: absolute; top: 10px; right: 10px; background: none; border: none; color: #8a92a3; font-size: 1rem; padding: 2px 6px; cursor: pointer; }
      .notebook-empty { color: #8a92a3; font-size: 0.88rem; text-align: center; padding: 20px 0; }
    </style>
    <div class="wrap" id="wrap">
      <div class="header" id="dragHandle">
        <span class="brand"><img src="${chrome.runtime.getURL("icons/icon48.png")}" alt="" />DIUBI</span>
        <div class="headerBtns">
          <button class="notebookBtn" id="notebookBtn" title="Moj pamietnik">📖</button>
          <button class="closeBtn" id="closeBtn" title="Zatrzymaj i ukryj">×</button>
        </div>
      </div>
      <div class="status" id="status"></div>
      <div class="reel" id="reel"></div>
      <div class="resizeHandle" id="resizeHandle" title="Przeciagnij, aby zmienic rozmiar"></div>
    </div>
  `;

  const wrapEl = shadow.getElementById("wrap");
  const reelEl = shadow.getElementById("reel");
  const statusEl = shadow.getElementById("status");

  shadow.getElementById("closeBtn").addEventListener("click", () => {
    wrapEl.classList.remove("visible");
    chrome.runtime.sendMessage({ type: "popup-stop" });
  });

  makeDraggable(shadow.getElementById("dragHandle"), wrapEl);
  makeResizable(shadow.getElementById("resizeHandle"), wrapEl);

  const rows = new Map();

  function getOrCreateRow(id) {
    let row = rows.get(id);
    if (!row) {
      const el = document.createElement("div");
      el.className = "row";
      const originalCell = document.createElement("div");
      originalCell.className = "cell original";
      const translationCell = document.createElement("div");
      translationCell.className = "cell translation";
      el.append(originalCell, translationCell);
      reelEl.appendChild(el);
      row = { el, originalCell, translationCell };
      rows.set(id, row);
    }
    return row;
  }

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
    while (rows.size > 30) {
      const oldestId = rows.keys().next().value;
      rows.get(oldestId).el.remove();
      rows.delete(oldestId);
    }
  }

  function scrollToBottom() {
    reelEl.scrollTop = reelEl.scrollHeight;
  }

  let currentTargetLang = "pl";
  // From the server's "ready" message - lets a saved phrase point back to
  // the audio clip captured for its segmentId (see saveToNotebook below).
  // Without this, POST /api/phrases has no session to look the clip up in,
  // so hasClip is always false and no clip ever shows up on a saved phrase.
  let currentSessionId = null;

  function handleEvent(msg) {
    switch (msg.type) {
      case "ready":
        currentSessionId = msg.sessionId || null;
        break;
      case "status":
      case "error":
        statusEl.textContent = msg.message;
        break;
      case "transcript_delta": {
        const row = getOrCreateRow("pending");
        row.originalCell.textContent += msg.text;
        row.originalCell.classList.add("active");
        scrollToBottom();
        break;
      }
      case "transcript_final": {
        const row = claimRow(msg.segmentId);
        renderClickableWords(row.originalCell, msg.text);
        row.originalCell.classList.remove("active");
        // Lets a click on any word in this row find its way back to the
        // audio clip the server captured for this exact sentence.
        row.originalCell.dataset.segmentId = msg.segmentId;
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
        pruneOldRows();
        scrollToBottom();
        break;
      }
      case "translation_error": {
        const row = getOrCreateRow(msg.segmentId);
        row.translationCell.textContent = "Nie udalo sie przetlumaczyc tej linii.";
        row.translationCell.classList.remove("active");
        row.translationCell.classList.add("failed");
        scrollToBottom();
        break;
      }
    }
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === "show-overlay") {
      rows.clear();
      reelEl.innerHTML = "";
      statusEl.textContent = "";
      wrapEl.classList.add("visible");
      currentSessionId = null;
      if (message.targetLang) currentTargetLang = message.targetLang;
    } else if (message.type === "hide-overlay") {
      wrapEl.classList.remove("visible");
    } else if (message.type === "caption-event") {
      handleEvent(message.payload);
    }
  });

  function makeDraggable(handle, target) {
    let dragging = false;
    let offsetX = 0;
    let offsetY = 0;

    handle.addEventListener("mousedown", (e) => {
      dragging = true;
      const rect = target.getBoundingClientRect();
      offsetX = e.clientX - rect.left;
      offsetY = e.clientY - rect.top;
      e.preventDefault();
    });

    document.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      target.style.right = "auto";
      target.style.bottom = "auto";
      target.style.left = `${e.clientX - offsetX}px`;
      target.style.top = `${e.clientY - offsetY}px`;
    });

    document.addEventListener("mouseup", () => {
      dragging = false;
    });
  }

  // The reel's height comes from flex (see .reel { flex: 1 }), so growing
  // .wrap's own height via this handle is all that's needed for the
  // transcript area to actually get taller - no separate reel-height math.
  function makeResizable(handle, target) {
    let resizing = false;
    let startX = 0;
    let startY = 0;
    let startW = 0;
    let startH = 0;

    handle.addEventListener("mousedown", (e) => {
      resizing = true;
      startX = e.clientX;
      startY = e.clientY;
      const rect = target.getBoundingClientRect();
      startW = rect.width;
      startH = rect.height;
      e.preventDefault();
      e.stopPropagation(); // don't also start a drag via the header below the cursor
    });

    document.addEventListener("mousemove", (e) => {
      if (!resizing) return;
      target.style.width = `${Math.max(300, startW + (e.clientX - startX))}px`;
      target.style.height = `${Math.max(180, startH + (e.clientY - startY))}px`;
    });

    document.addEventListener("mouseup", () => {
      resizing = false;
    });
  }

  // -------------------------------------------------------------------------
  // Word/phrase lookup + Moj pamietnik — same feature and backend endpoints
  // as public/app.js, just living inside this overlay's shadow tree instead
  // of the host page's document, and reading real page context (document
  // title + URL) instead of the web app's loaded-source metadata, since the
  // extension runs directly on the real page rather than an embedded player.
  // -------------------------------------------------------------------------
  const BACKEND_HTTP_URL = "https://diubi.app"; // only used for the <audio src> below - the REST calls go through apiFetch (background.js), which is CSP-exempt

  // Routes through background.js instead of calling fetch() here directly -
  // a content script's own fetch runs under the HOST PAGE's CSP (YouTube's,
  // Spotify's...), which blocks a cross-origin request to our backend no
  // matter what host_permissions this extension declares. Only the
  // background service worker's fetch is exempt from that.
  function apiFetch(path, init) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: "api-fetch", path, init }, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else if (!response) {
          reject(new Error("Brak odpowiedzi od rozszerzenia."));
        } else {
          resolve(response);
        }
      });
    });
  }

  function getUserId() {
    return new Promise((resolve) => {
      chrome.storage.local.get("diubiUserId", ({ diubiUserId }) => {
        if (diubiUserId) {
          resolve(diubiUserId);
        } else {
          const id = crypto.randomUUID();
          chrome.storage.local.set({ diubiUserId: id }, () => resolve(id));
        }
      });
    });
  }

  function currentSourceMeta() {
    return { sourceLabel: (document.title || location.hostname).slice(0, 120), sourceUrl: location.href };
  }

  /** Same tokenizer as public/app.js — see the comment there for why this
   * replaced a text-selection based picker: host pages like YouTube
   * commonly suppress selection globally (so dragging the seek bar etc.
   * doesn't accidentally select page text), which silently broke the
   * selection approach here specifically, even though it worked fine on
   * DIUBI's own web app page. Hover+click never touches the Selection API,
   * so it isn't exposed to that at all. */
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
    shadow.appendChild(badge);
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
    openExplainCard(phrase, cell.textContent, segmentId);
  });

  function openModal(innerHtml) {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `<div class="modal-card">${innerHtml}</div>`;
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) overlay.remove();
    });
    shadow.appendChild(overlay);
    return overlay;
  }

  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str ?? "";
    return div.innerHTML;
  }

  function formatDate(ms) {
    if (!ms) return "";
    return new Date(ms).toLocaleDateString("pl-PL", { day: "numeric", month: "short" });
  }

  async function openExplainCard(phrase, contextSentence, segmentId) {
    const overlay = openModal(`
      <h2>${escapeHtml(phrase)}</h2>
      <p class="phrase-src">${escapeHtml(contextSentence)}</p>
      <p class="loading">Szukam wyjasnienia...</p>
    `);

    let data;
    try {
      const res = await apiFetch("/api/explain", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phrase, contextSentence, targetLang: currentTargetLang }),
      });
      if (!res.ok) {
        let parsedError;
        try {
          parsedError = JSON.parse(res.text).error;
        } catch {
          // body wasn't JSON (e.g. an HTML error page) - fall through to the generic message below
        }
        throw new Error(res.error || parsedError || `HTTP ${res.status}`);
      }
      data = JSON.parse(res.text);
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
        await saveToNotebook(phrase, contextSentence, data, segmentId);
        rememberBtn.textContent = "⭐ Zapisano";
      } catch {
        rememberBtn.disabled = false;
        rememberBtn.textContent = "⭐ Zapamietaj (sprobuj znowu)";
      }
    });
  }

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

  /** Same rendering as public/app.js's relatedExpressionsHtml - see there. */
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

  // tabCapture hears everything the tab plays, including our own clip
  // <audio> - without telling the live capture pipeline to pause sending
  // while it plays, replaying a saved clip gets picked up as new incoming
  // speech and re-transcribed/re-translated (same issue as public/app.js's
  // activeClipPlaybacks, just relayed across contexts here: content.js ->
  // background.js -> offscreen.js, since capture actually happens there).
  function wireClipAudio(audioEl) {
    audioEl.addEventListener("play", () => chrome.runtime.sendMessage({ type: "clip-playback", delta: 1 }));
    const release = () => chrome.runtime.sendMessage({ type: "clip-playback", delta: -1 });
    audioEl.addEventListener("pause", release);
    audioEl.addEventListener("ended", release);
  }

  function clipPlayerHtml(p) {
    if (!p.hasClip) return "";
    return `<div class="field-label">Oryginalny fragment</div><audio class="clip-player" controls preload="none" src="${BACKEND_HTTP_URL}/clips/${p.id}.wav"></audio>`;
  }

  function showSavedPhraseCard(p) {
    const overlay = openModal(`
      <h2>${escapeHtml(p.phrase)}</h2>
      <p class="phrase-src">${escapeHtml(p.contextSentence)}</p>
      ${clipPlayerHtml(p)}
      ${explainFieldsHtml(p)}
      <div class="modal-actions"><button class="btn-close">Zamknij</button></div>
    `);
    overlay.querySelector(".btn-close").addEventListener("click", () => overlay.remove());
    overlay.querySelectorAll("audio").forEach(wireClipAudio);
  }

  async function saveToNotebook(phrase, contextSentence, explainData, segmentId) {
    const userId = await getUserId();
    const { sourceLabel, sourceUrl } = currentSourceMeta();
    const res = await apiFetch("/api/phrases", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        userId,
        phrase,
        translation: explainData.translation,
        targetLang: currentTargetLang,
        contextSentence,
        meaning: explainData.meaning,
        example: explainData.example,
        exampleTranslation: explainData.exampleTranslation,
        pronunciation: explainData.pronunciation,
        sourceLabel,
        sourceUrl,
        // Lets the server find the clip it already captured for this exact
        // sentence (see server.js's POST /api/phrases) - without these two,
        // hasClip is always false and no clip ever shows up on a saved phrase.
        sessionId: currentSessionId,
        segmentId,
      }),
    });
    if (!res.ok) throw new Error(res.error || `HTTP ${res.status}`);
  }

  shadow.getElementById("notebookBtn").addEventListener("click", openNotebook);

  async function openNotebook() {
    const overlay = openModal(`<h2>📖 Moj pamietnik</h2><p class="loading">Wczytuje...</p>`);
    const card = overlay.querySelector(".modal-card");

    let phrases;
    try {
      const userId = await getUserId();
      const res = await apiFetch(`/api/phrases?userId=${encodeURIComponent(userId)}`);
      if (!res.ok) throw new Error(res.error || `HTTP ${res.status}`);
      phrases = JSON.parse(res.text);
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
        <div class="modal-actions"><button class="btn-secondary btn-pair-device">🔗 Polacz z aplikacja</button></div>
        <div class="modal-actions"><button class="btn-close">Zamknij</button></div>
      `;
      card.querySelector(".btn-close").addEventListener("click", () => card.closest(".modal-overlay").remove());
      card.querySelector(".btn-pair-device").addEventListener("click", openPairingEntryModal);
      return;
    }

    const itemsHtml = phrases
      .map(
        (p) => `
        <div class="notebook-item" data-id="${p.id}">
          <button class="np-delete" title="Usun">✕</button>
          <div class="np-phrase">${escapeHtml(p.phrase)}</div>
          <div class="np-translation">${escapeHtml(p.translation)}</div>
          ${p.contextSentence ? `<div class="np-context">"${escapeHtml(p.contextSentence)}"</div>` : ""}
          <div class="np-meta">${[p.hasClip ? "🎧" : null, p.sourceLabel, formatDate(p.capturedAt)].filter(Boolean).join(" · ")}</div>
        </div>`
      )
      .join("");

    card.innerHTML = `
      <h2>📖 Moj pamietnik</h2>
      <div class="notebook-list">${itemsHtml}</div>
      <div class="modal-actions"><button class="btn-secondary btn-pair-device">🔗 Polacz z aplikacja</button></div>
      <div class="modal-actions"><button class="btn-close">Zamknij</button></div>
    `;
    card.querySelector(".btn-close").addEventListener("click", () => card.closest(".modal-overlay").remove());
    card.querySelector(".btn-pair-device").addEventListener("click", openPairingEntryModal);
    card.querySelectorAll(".np-delete").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const item = btn.closest(".notebook-item");
        const id = item.dataset.id;
        btn.disabled = true;
        try {
          const userId = await getUserId();
          const res = await apiFetch(`/api/phrases/${id}?userId=${encodeURIComponent(userId)}`, {
            method: "DELETE",
          });
          if (!res.ok && res.status !== 204) throw new Error(res.error || `HTTP ${res.status}`);
          item.remove();
        } catch {
          btn.disabled = false;
        }
      });
    });
    card.querySelectorAll(".notebook-item").forEach((item) => {
      item.addEventListener("click", (e) => {
        if (e.target.closest(".np-delete")) return;
        const p = phrases.find((ph) => ph.id === item.dataset.id);
        if (p) showSavedPhraseCard(p);
      });
    });
  }

  // Enters a code shown by the web/Android app (see public/app.js
  // openPairingModal()) to merge this extension's phrases into that
  // device's userId - see server.js POST /api/pair/connect. Once merged,
  // diubiUserId is overwritten with the app's id, so every save from here
  // on lands in the same pamietnik instead of a second, separate one.
  function openPairingEntryModal() {
    const overlay = openModal(`
      <h2>🔗 Polacz z aplikacja</h2>
      <p class="ob-text">Otworz Pamietnik w aplikacji/web DIUBI, kliknij "Polacz z rozszerzeniem" i przepisz tu pokazany kod.</p>
      <input class="pairing-code-input" type="text" inputmode="numeric" maxlength="6" placeholder="123456" autocomplete="off" />
      <div class="modal-actions">
        <button class="btn-remember btn-pair-submit">Polacz</button>
        <button class="btn-close">Anuluj</button>
      </div>
    `);
    const card = overlay.querySelector(".modal-card");
    card.querySelector(".btn-close").addEventListener("click", () => overlay.remove());
    const input = card.querySelector(".pairing-code-input");
    input.focus();

    const submit = async () => {
      const code = input.value.trim();
      if (!/^\d{6}$/.test(code)) return;
      const submitBtn = card.querySelector(".btn-pair-submit");
      submitBtn.disabled = true;
      submitBtn.textContent = "Lacze...";
      try {
        const extensionUserId = await getUserId();
        const res = await apiFetch("/api/pair/connect", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, userId: extensionUserId }),
        });
        const data = JSON.parse(res.text);
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        await new Promise((resolve) =>
          chrome.storage.local.set({ diubiUserId: data.mergedUserId, diubiAuthToken: data.token }, resolve)
        );
        card.innerHTML = `
          <h2>🔗 Polaczono</h2>
          <p class="ob-text">Twoj pamietnik z rozszerzenia jest teraz polaczony z aplikacja${data.movedPhrases > 0 ? ` - przeniesiono ${data.movedPhrases} fraz.` : "."}</p>
          <div class="modal-actions"><button class="btn-close">Zamknij</button></div>
        `;
        card.querySelector(".btn-close").addEventListener("click", () => overlay.remove());
      } catch (err) {
        submitBtn.disabled = false;
        submitBtn.textContent = "Polacz";
        let errorText = card.querySelector(".pairing-error");
        if (!errorText) {
          errorText = document.createElement("p");
          errorText.className = "error-text pairing-error";
          input.insertAdjacentElement("afterend", errorText);
        }
        errorText.textContent = err.message;
      }
    };
    card.querySelector(".btn-pair-submit").addEventListener("click", submit);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submit();
    });
  }
})();
