(() => {
  const MODEL_QUALITY = "qwen3-vl:8b-instruct";
  const MODEL_FAST = "qwen3-vl:4b-instruct";

  const ICON_PLAY = `<svg class="icon icon-fill" viewBox="0 0 24 24" style="margin-left:2px;"><polygon points="6 4 20 12 6 20 6 4"/></svg>`;
  const ICON_PAUSE = `<svg class="icon icon-fill" viewBox="0 0 24 24"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>`;
  const ICON_LOADING = `<svg class="icon spin-icon" viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>`;
  const ICON_VOL_ON = `<svg class="icon" viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`;
  const ICON_VOL_MUTE = `<svg class="icon" viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" x2="16" y1="9" y2="15"/><line x1="16" x2="22" y1="9" y2="15"/></svg>`;

  const state = {
    searchSource: "youtube",
    queue: [],
    currentIndex: -1,
    shuffle: false,
    repeat: "off",
    playlists: [],
    activePlaylistId: null,
    settings: {
      ollama_url: "http://localhost:11434",
      ollama_model: MODEL_QUALITY,
      proxy: "",
      genius_token: "",
    },
    lyricsOpen: false,
    lyricsLoadedTrackId: null,
    lyricsSynced: false,
    lyricsLines: [],
    lyricsOffsetSec: 0,
    activeLyricIndex: -1,
    lyricsManualScrollUntil: 0,
    lyricsResumeTimer: null,
    isSeeking: false,
    consecutiveErrors: 0,
    playAttemptId: 0,
    lastFailedAttemptId: -1,
    lastAiTracks: [],
    lastAiPrompt: "",
    pendingPlaylistTrack: null,
    lastToastText: "",
    lastToastAt: 0,
    reactions: {},
    waveActive: false,
    waveMood: "any",
    waveLoading: false,
    waveTracks: [],
    playReportedAttemptId: -1,
    skipReportedAttemptId: -1,
  };

  const audio = new window.PulseAudioEngine();
  audio.volume = 0.8;

  function formatTime(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return "0:00";
    const s = Math.floor(sec);
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r.toString().padStart(2, "0")}`;
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function safeImageUrl(url) {
    const s = String(url || "").trim();
    if (!s) return "";
    if (/^(https?:\/\/|\/|blob:)/i.test(s)) return s;
    return "";
  }

  function setSliderFill(inputEl, fillEl) {
    const min = parseFloat(inputEl.min || "0");
    const max = parseFloat(inputEl.max || "100");
    const val = parseFloat(inputEl.value || "0");
    const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
    fillEl.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  }

  function showToast(message) {
    const now = Date.now();
    if (message === state.lastToastText && now - state.lastToastAt < 1800) {
      return;
    }
    state.lastToastText = message;
    state.lastToastAt = now;

    const container = document.getElementById("toast-container");
    while (container.children.length >= 3) {
      container.firstChild.remove();
    }

    const el = document.createElement("div");
    el.className = "toast-item";
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.classList.add("is-fading");
      setTimeout(() => el.remove(), 260);
    }, 4000);
  }

  let PULSE_TOKEN = document.querySelector('meta[name="pulse-token"]')?.content || "";

  async function apiFetch(url, options = {}) {
    const authHeaders = PULSE_TOKEN ? { Authorization: `Bearer ${PULSE_TOKEN}` } : {};
    const res = await fetch(url, {
      ...options,
      headers: { "Content-Type": "application/json", ...authHeaders, ...(options.headers || {}) },
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      throw new Error((data && data.detail) || `Ошибка сервера (HTTP ${res.status})`);
    }
    return data;
  }

  // --- Навигация ---
  function switchTab(tabName) {
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.add("hidden"));
    document.getElementById(`tab-${tabName}`).classList.remove("hidden");

    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.tab === tabName);
    });
    if (tabName === "stats" && typeof window.__pulseLoadStats === "function") {
      window.__pulseLoadStats();
    }
  }

  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      switchTab(btn.dataset.tab);
      if (btn.dataset.tab === "android" || btn.dataset.tab === "settings") loadAndroidSyncInfo();
    });
  });

  // --- Таблица треков ---
  function createTrackTableHeader() {
    const head = document.createElement("div");
    head.className = "track-table-head";
    head.innerHTML = `
      <span></span>
      <span>Название</span>
      <span>Исполнитель</span>
      <span style="text-align:right;">Время</span>
      <span></span>
    `;
    return head;
  }

  function createTrackRow(track, options = {}) {
    const { onPlay, onRemove, isCurrent = false } = options;
    const row = document.createElement("div");
    row.className = `track-row${isCurrent ? " is-current" : ""}`;
    const badgeLabel = track.source === "soundcloud" ? "SC" : "YT";

    row.innerHTML = `
      <div class="track-thumb play-trigger">
        ${
          safeImageUrl(track.thumbnail)
            ? `<img src="${escapeHtml(safeImageUrl(track.thumbnail))}" loading="lazy" />`
            : `<svg class="icon" viewBox="0 0 24 24"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`
        }
        <div class="track-thumb-overlay">
          <svg class="icon icon-sm icon-fill" viewBox="0 0 24 24"><polygon points="6 4 20 12 6 20 6 4"/></svg>
        </div>
      </div>

      <div class="track-main play-trigger">
        <span class="source-tag">${badgeLabel}</span>
        <span class="track-title">${escapeHtml(track.title)}</span>
      </div>

      <div class="track-artist play-trigger">${escapeHtml(track.artist)}</div>
      <div class="track-duration">${formatTime(track.duration)}</div>

      <div class="track-actions">
        <button class="btn-like icon-btn${state.reactions[track.id] === 1 ? " is-liked" : ""}" title="Нравится">
          <svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/></svg>
        </button>
        <button class="btn-dislike icon-btn${state.reactions[track.id] === -1 ? " is-disliked" : ""}" title="Не рекомендовать">
          <svg class="icon icon-sm" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/></svg>
        </button>
        <button class="btn-add-queue icon-btn" title="В очередь">
          <svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>
        </button>
        <button class="btn-add-pl icon-btn" title="В плейлист">
          <svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M21 15V6"/><circle cx="18.5" cy="15.5" r="2.5"/><path d="M12 12H3"/><path d="M16 6H3"/><path d="M12 18H3"/></svg>
        </button>
        <button class="btn-dl icon-btn" title="Скачать MP3">
          <svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>
        </button>
        ${
          onRemove
            ? `<button class="btn-remove icon-btn" title="Удалить">
                 <svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>
               </button>`
            : ""
        }
      </div>
    `;

    row.querySelectorAll(".play-trigger").forEach((el) => {
      el.addEventListener("click", () => {
        if (onPlay) onPlay(track);
        else playTrackNow(track);
      });
    });

    row.querySelector(".btn-like").addEventListener("click", () => {
      const next = state.reactions[track.id] === 1 ? 0 : 1;
      setTrackReaction(track, next, row);
    });
    row.querySelector(".btn-dislike").addEventListener("click", () => {
      const next = state.reactions[track.id] === -1 ? 0 : -1;
      setTrackReaction(track, next, row);
    });

    row.querySelector(".btn-add-queue").addEventListener("click", () => {
      state.queue.push(track);
      renderQueue();
      showToast(`Добавлено в очередь: ${track.title}`);
    });

    row.querySelector(".btn-add-pl").addEventListener("click", () => openPlaylistModal(track));
    row.querySelector(".btn-dl").addEventListener("click", () => downloadTrackMp3(track));
    if (onRemove) {
      row.querySelector(".btn-remove").addEventListener("click", () => onRemove(track));
    }

    return row;
  }

  // --- Плеер ---
  function getCurrentTrack() {
    if (state.currentIndex < 0 || state.currentIndex >= state.queue.length) return null;
    return state.queue[state.currentIndex];
  }

  function setPlayButtonState(mode) {
    const btn = document.getElementById("btn-play-pause");
    if (mode === "loading") btn.innerHTML = ICON_LOADING;
    else if (mode === "playing") btn.innerHTML = ICON_PAUSE;
    else btn.innerHTML = ICON_PLAY;
  }

  function updatePlayerBarUI() {
    const track = getCurrentTrack();
    const cover = document.getElementById("player-cover");
    const placeholder = document.getElementById("player-cover-placeholder");
    const titleEl = document.getElementById("player-title");
    const artistEl = document.getElementById("player-artist");
    const likeBtn = document.getElementById("btn-player-like");
    const dislikeBtn = document.getElementById("btn-player-dislike");
    const saveBtn = document.getElementById("btn-player-save");
    const dlBtn = document.getElementById("btn-player-download");

    if (!track) {
      cover.classList.add("hidden");
      placeholder.classList.remove("hidden");
      titleEl.textContent = "Нет активного трека";
      artistEl.textContent = "";
      likeBtn.disabled = true;
      dislikeBtn.disabled = true;
      likeBtn.classList.remove("is-liked");
      dislikeBtn.classList.remove("is-disliked");
      saveBtn.disabled = true;
      dlBtn.disabled = true;
      setPlayButtonState("paused");
      return;
    }

    titleEl.textContent = track.title;
    artistEl.textContent = track.artist;
    likeBtn.disabled = false;
    dislikeBtn.disabled = false;
    const react = state.reactions[track.id] || 0;
    likeBtn.classList.toggle("is-liked", react === 1);
    dislikeBtn.classList.toggle("is-disliked", react === -1);
    saveBtn.disabled = false;
    dlBtn.disabled = false;

    if (track.thumbnail) {
      cover.src = track.thumbnail;
      cover.classList.remove("hidden");
      placeholder.classList.add("hidden");
    } else {
      cover.classList.add("hidden");
      placeholder.classList.remove("hidden");
    }
  }

  const seekBar = document.getElementById("seek-bar");
  const seekFill = document.getElementById("seek-fill");
  const volumeBar = document.getElementById("volume-bar");
  const volumeFill = document.getElementById("volume-fill");

  function checkSkipBeforeSwitch() {
    const prevTrack = getCurrentTrack();
    if (
      prevTrack &&
      state.playAttemptId > 0 &&
      state.playReportedAttemptId !== state.playAttemptId &&
      state.skipReportedAttemptId !== state.playAttemptId &&
      audio.currentTime > 1.2 &&
      audio.currentTime < 15
    ) {
      state.skipReportedAttemptId = state.playAttemptId;
      reportTrackEvent(prevTrack, "skip");
    }
  }

  function playAtIndex(index, { crossfade = false } = {}) {
    if (index < 0 || index >= state.queue.length) return;
    checkSkipBeforeSwitch();
    state.currentIndex = index;
    state.playAttemptId += 1;
    const attemptId = state.playAttemptId;

    const track = state.queue[index];
    updatePlayerBarUI();
    updateDesktopMediaSession(track);
    renderQueue();
    if (state.waveActive) {
      renderWaveList();
      maybeRefillWaveQueue();
    }
    setPlayButtonState("loading");
    if (state.lyricsOpen) {
      fetchLyricsForCurrentTrack({ refresh: false });
    }

    document.getElementById("time-current").textContent = "0:00";
    document.getElementById("time-total").textContent = formatTime(track.duration);
    seekBar.value = "0";
    setSliderFill(seekBar, seekFill);

    const streamUrl = `/api/stream?url=${encodeURIComponent(track.webpage_url)}&token=${encodeURIComponent(PULSE_TOKEN)}&_t=${attemptId}`;
    audio.playUrl(streamUrl, { crossfade }).catch((err) => {
      if (attemptId !== state.playAttemptId) return;
      if (err && err.name === "AbortError") return;
      if (err && err.name === "NotAllowedError") {
        setPlayButtonState("paused");
        showToast("Нажмите Play для запуска воспроизведения.");
        return;
      }
      handlePlaybackError(attemptId, err ? err.message : "");
    });
  }

  function playTrackNow(track) {
    const existingIdx = state.queue.findIndex((t) => t.id === track.id);
    if (existingIdx !== -1) {
      playAtIndex(existingIdx);
    } else {
      state.queue.push(track);
      playAtIndex(state.queue.length - 1);
    }
  }

  function playNext(auto = false, { crossfade = false } = {}) {
    if (state.queue.length === 0) return;
    if (auto && state.repeat === "one") {
      audio.currentTime = 0;
      audio.play().catch(() => {});
      return;
    }
    if (state.shuffle && state.queue.length > 1) {
      let nextIdx = state.currentIndex;
      while (nextIdx === state.currentIndex) {
        nextIdx = Math.floor(Math.random() * state.queue.length);
      }
      playAtIndex(nextIdx, { crossfade });
      return;
    }
    if (state.currentIndex + 1 < state.queue.length) {
      playAtIndex(state.currentIndex + 1, { crossfade });
    } else if (state.repeat === "all") {
      playAtIndex(0, { crossfade });
    } else if (!state.waveActive && typeof window.__pulseAutoRadioNext === "function") {
      window.__pulseAutoRadioNext(crossfade);
    } else {
      setPlayButtonState("paused");
    }
  }

  function playPrev() {
    if (state.queue.length === 0) return;
    if (audio.currentTime > 3) {
      audio.currentTime = 0;
      return;
    }
    if (state.currentIndex > 0) {
      playAtIndex(state.currentIndex - 1);
    } else if (state.repeat === "all") {
      playAtIndex(state.queue.length - 1);
    }
  }

  function handlePlaybackError(attemptId, detail = "") {
    if (attemptId === state.lastFailedAttemptId) return;
    state.lastFailedAttemptId = attemptId;

    const track = getCurrentTrack();
    state.consecutiveErrors += 1;
    const name = track ? track.title : "Трек";

    if (state.consecutiveErrors >= Math.min(3, Math.max(1, state.queue.length))) {
      showToast(`Не удалось воспроизвести «${name}».${detail ? ` (${detail})` : ""}`);
      state.consecutiveErrors = 0;
      setPlayButtonState("paused");
      return;
    }

    showToast(`Трек «${name}» недоступен — пропуск.`);
    playNext(false);
  }

  audio.addEventListener("playing", () => {
    state.consecutiveErrors = 0;
    setPlayButtonState("playing");
  });

  audio.addEventListener("waiting", () => {
    if (!audio.paused) setPlayButtonState("loading");
  });

  audio.addEventListener("pause", () => {
    setPlayButtonState("paused");
  });

  audio.addEventListener("crossfade", () => {
    const tr = getCurrentTrack();
    if (tr && state.playReportedAttemptId !== state.playAttemptId) {
      state.playReportedAttemptId = state.playAttemptId;
      reportTrackEvent(tr, "play");
    }
    if (state.repeat === "one") return;
    if (state.currentIndex + 1 < state.queue.length || state.repeat === "all" || state.shuffle) {
      playNext(true, { crossfade: true });
    }
  });

  audio.addEventListener("ended", () => {
    const tr = getCurrentTrack();
    if (tr && state.playReportedAttemptId !== state.playAttemptId) {
      state.playReportedAttemptId = state.playAttemptId;
      reportTrackEvent(tr, "play");
    }
    playNext(true);
  });

  audio.addEventListener("error", () => {
    if (!getCurrentTrack()) return;
    const code = audio.error ? audio.error.code : 0;
    const reasons = {
      1: "прервано",
      2: "ошибка сети",
      3: "ошибка декодирования",
      4: "поток недоступен",
    };
    handlePlaybackError(state.playAttemptId, reasons[code] || "");
  });

  audio.addEventListener("timeupdate", () => {
    const tr = getCurrentTrack();
    if (
      tr &&
      audio.currentTime >= 15 &&
      state.playReportedAttemptId !== state.playAttemptId
    ) {
      state.playReportedAttemptId = state.playAttemptId;
      reportTrackEvent(tr, "play");
    }
    if (!state.isSeeking) {
      const duration = Number.isFinite(audio.duration) ? audio.duration : (getCurrentTrack()?.duration || 0);
      document.getElementById("time-current").textContent = formatTime(audio.currentTime);
      document.getElementById("time-total").textContent = formatTime(duration);
      if (duration > 0) {
        seekBar.value = ((audio.currentTime / duration) * 100).toFixed(2);
        setSliderFill(seekBar, seekFill);
      }
    }
    if (state.lyricsOpen && state.lyricsSynced) {
      syncActiveLyricLine(audio.currentTime, false);
    }
  });

  document.getElementById("btn-play-pause").addEventListener("click", () => {
    if (!getCurrentTrack()) {
      if (state.queue.length > 0) playAtIndex(0);
      return;
    }
    if (audio.paused) {
      if (!audio.src) {
        playAtIndex(state.currentIndex);
      } else {
        audio.play().catch((err) => {
          if (err.name !== "AbortError") handlePlaybackError(state.playAttemptId, err.message);
        });
      }
    } else {
      audio.pause();
    }
  });

  document.getElementById("btn-next").addEventListener("click", () => playNext(false));
  document.getElementById("btn-prev").addEventListener("click", () => playPrev());

  setSliderFill(seekBar, seekFill);
  seekBar.addEventListener("input", () => {
    state.isSeeking = true;
    setSliderFill(seekBar, seekFill);
  });
  seekBar.addEventListener("change", () => {
    const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    if (duration > 0) {
      audio.currentTime = (parseFloat(seekBar.value) / 100) * duration;
    }
    state.isSeeking = false;
  });

  setSliderFill(volumeBar, volumeFill);
  volumeBar.addEventListener("input", () => {
    audio.volume = parseFloat(volumeBar.value);
    audio.muted = audio.volume === 0;
    setSliderFill(volumeBar, volumeFill);
    document.getElementById("btn-mute").innerHTML = audio.muted ? ICON_VOL_MUTE : ICON_VOL_ON;
  });

  document.getElementById("btn-mute").addEventListener("click", () => {
    audio.muted = !audio.muted;
    document.getElementById("btn-mute").innerHTML = audio.muted ? ICON_VOL_MUTE : ICON_VOL_ON;
  });

  document.getElementById("btn-shuffle").addEventListener("click", (e) => {
    state.shuffle = !state.shuffle;
    e.currentTarget.classList.toggle("is-active", state.shuffle);
  });

  document.getElementById("btn-repeat").addEventListener("click", (e) => {
    const modes = ["off", "all", "one"];
    state.repeat = modes[(modes.indexOf(state.repeat) + 1) % modes.length];
    const btn = e.currentTarget;
    const badge = document.getElementById("repeat-one-badge");
    badge.classList.toggle("hidden", state.repeat !== "one");
    btn.classList.toggle("is-active", state.repeat !== "off");
    btn.title =
      state.repeat === "off"
        ? "Повтор: выкл"
        : state.repeat === "all"
        ? "Повтор: вся очередь"
        : "Повтор: один трек";
  });

  document.getElementById("btn-player-save").addEventListener("click", () => {
    const track = getCurrentTrack();
    if (track) openPlaylistModal(track);
  });

  document.getElementById("btn-player-download").addEventListener("click", () => {
    const track = getCurrentTrack();
    if (track) downloadTrackMp3(track);
  });

  function renderQueue() {
    document.getElementById("sidebar-queue-count").textContent = String(state.queue.length);
    const list = document.getElementById("queue-list");
    list.innerHTML = "";
    if (state.queue.length === 0) {
      list.innerHTML = `<div class="empty-state">Очередь пуста.</div>`;
      return;
    }
    list.appendChild(createTrackTableHeader());
    state.queue.forEach((track, idx) => {
      list.appendChild(
        createTrackRow(track, {
          isCurrent: idx === state.currentIndex,
          onPlay: () => playAtIndex(idx),
          onRemove: () => {
            state.queue.splice(idx, 1);
            if (idx < state.currentIndex) state.currentIndex -= 1;
            else if (idx === state.currentIndex) {
              if (state.queue.length > 0) playAtIndex(Math.min(idx, state.queue.length - 1));
              else {
                state.currentIndex = -1;
                audio.pause();
                audio.src = "";
                updatePlayerBarUI();
              }
            }
            renderQueue();
          },
        })
      );
    });
  }

  document.getElementById("btn-clear-queue").addEventListener("click", () => {
    state.queue = [];
    state.currentIndex = -1;
    audio.pause();
    audio.src = "";
    updatePlayerBarUI();
    renderQueue();
  });

  // --- Поиск ---
  function syncSourceButtons() {
    document.querySelectorAll(".source-btn").forEach((b) => {
      b.classList.toggle("is-active", b.dataset.source === state.searchSource);
    });
  }

  document.querySelectorAll(".source-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.searchSource = btn.dataset.source;
      syncSourceButtons();
    });
  });

  let lastSearchQuery = "";
  let lastSearchLimit = 10;
  let lastSearchIds = new Set();

  async function runSearch(loadMore = false) {
    const query = loadMore ? lastSearchQuery : document.getElementById("search-input").value.trim();
    if (!query) return;
    const loading = document.getElementById("search-loading");
    const results = document.getElementById("search-results");
    const moreWrap = document.getElementById("search-load-more-wrap");
    const moreBtn = document.getElementById("btn-search-load-more");

    if (!loadMore) {
      lastSearchQuery = query;
      lastSearchLimit = 10;
      lastSearchIds = new Set();
      loading.classList.remove("hidden");
      results.innerHTML = "";
      moreWrap.classList.add("hidden");
    } else {
      lastSearchLimit = Math.min(40, lastSearchLimit + 10);
      moreBtn.disabled = true;
      moreBtn.textContent = "Загрузка...";
    }

    try {
      const data = await apiFetch(
        `/api/search?q=${encodeURIComponent(query)}&source=${encodeURIComponent(state.searchSource)}&limit=${lastSearchLimit}`
      );
      const fresh = (data.tracks || []).filter((t) => !lastSearchIds.has(t.id));
      if (!loadMore && !fresh.length) {
        results.innerHTML = `<div class="empty-state">Ничего не найдено.</div>`;
        return;
      }
      if (!loadMore) {
        results.appendChild(createTrackTableHeader());
      }
      fresh.forEach((track) => {
        lastSearchIds.add(track.id);
        results.appendChild(createTrackRow(track));
      });
      if (loadMore && !fresh.length) {
        showToast("Новых треков больше нет.");
      }
      if (lastSearchLimit < 40 && (data.tracks || []).length >= 5) {
        moreWrap.classList.remove("hidden");
      } else {
        moreWrap.classList.add("hidden");
      }
    } catch (err) {
      showToast(err.message);
      if (!loadMore) {
        results.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
      }
    } finally {
      loading.classList.add("hidden");
      moreBtn.disabled = false;
      moreBtn.textContent = "Загрузить ещё";
    }
  }

  document.getElementById("btn-search").addEventListener("click", () => runSearch(false));
  document.getElementById("btn-hub-catalog")?.addEventListener("click", async () => {
    const q = document.getElementById("search-input").value.trim();
    const loading = document.getElementById("search-loading");
    const results = document.getElementById("search-results");
    const moreWrap = document.getElementById("search-load-more-wrap");
    if (moreWrap) moreWrap.classList.add("hidden");
    loading.classList.remove("hidden");
    results.innerHTML = "";
    try {
      const data = await apiFetch(`/api/hub/list?q=${encodeURIComponent(q)}&limit=50`);
      const playable = (data.tracks || []).filter((t) => t.webpage_url);
      if (!playable.length) {
        results.innerHTML = `<div class="empty-state">В базе ИИ-караоке пока нет треков по этому запросу.</div>`;
      } else {
        results.appendChild(createTrackTableHeader());
        playable.forEach((tr, idx) => {
          results.appendChild(
            createTrackRow(tr, {
              onPlay: () => {
                setQueueAndPlay(playable, idx);
                if (!state.lyricsOpen) setLyricsOpen(true);
              },
            })
          );
        });
      }
    } catch (err) {
      results.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
    } finally {
      loading.classList.add("hidden");
    }
  });
  document.getElementById("btn-search-load-more").addEventListener("click", () => runSearch(true));
  document.getElementById("search-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") runSearch(false);
  });

  // --- ИИ-Диджей ---
  function syncAiModeButtons() {
    const model = state.settings.ollama_model;
    document.getElementById("btn-mode-quality")?.classList.toggle("is-active", model === MODEL_QUALITY);
    document.getElementById("btn-mode-fast")?.classList.toggle("is-active", model === MODEL_FAST);
  }

  async function quickSwitchModel(newModel) {
    try {
      state.settings = await apiFetch("/api/settings", {
        method: "PUT",
        body: JSON.stringify({ ollama_model: newModel }),
      });
      syncSettingsUI();
      syncAiModeButtons();
      document.getElementById("ollama-active-model").textContent = newModel;
      showToast(`Модель ИИ: ${newModel}`);
    } catch (err) {
      showToast(err.message);
    }
  }

  document.getElementById("btn-mode-quality")?.addEventListener("click", () => quickSwitchModel(MODEL_QUALITY));
  document.getElementById("btn-mode-fast")?.addEventListener("click", () => quickSwitchModel(MODEL_FAST));

  document.querySelectorAll(".ai-preset").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById("ai-prompt").value = btn.textContent;
    });
  });

  async function runAiGenerate(loadMore = false) {
    const prompt = loadMore ? state.lastAiPrompt : document.getElementById("ai-prompt").value.trim();
    if (!prompt) {
      showToast("Введите запрос для ИИ-диджея.");
      return;
    }

    const loading = document.getElementById("ai-loading");
    const results = document.getElementById("ai-results");
    const warning = document.getElementById("ai-warning");
    const genBtn = document.getElementById("btn-ai-generate");
    const moreWrap = document.getElementById("ai-load-more-wrap");
    const moreBtn = document.getElementById("btn-ai-load-more");

    if (!loadMore) {
      loading.classList.remove("hidden");
      warning.classList.add("hidden");
      results.innerHTML = "";
      moreWrap.classList.add("hidden");
      genBtn.disabled = true;
    } else {
      moreBtn.disabled = true;
      moreBtn.textContent = "Загрузка...";
    }

    try {
      const excludeIds = loadMore ? state.lastAiTracks.map((t) => t.id) : [];
      const data = await apiFetch("/api/ai/recommend", {
        method: "POST",
        body: JSON.stringify({
          prompt,
          model: state.settings.ollama_model,
          source: document.getElementById("ai-source").value,
          exclude_ids: excludeIds,
        }),
      });

      if (!loadMore && data.not_found && data.not_found.length > 0) {
        warning.textContent = `Не найдено (${data.not_found.length}): ${data.not_found.join(", ")}`;
        warning.classList.remove("hidden");
      }

      const existingIds = new Set(loadMore ? state.lastAiTracks.map((t) => t.id) : []);
      const fresh = (data.tracks || []).filter((t) => !existingIds.has(t.id));

      if (!fresh.length) {
        showToast(loadMore ? "Новых треков по этому запросу больше не нашлось." : "Треки не найдены.");
        return;
      }

      const startIndex = state.queue.length;
      state.queue.push(...fresh);
      if (loadMore) {
        state.lastAiTracks.push(...fresh);
      } else {
        state.lastAiTracks = [...fresh];
        state.lastAiPrompt = prompt;
        results.appendChild(createTrackTableHeader());
      }
      document.getElementById("ai-save-bar").classList.remove("hidden");
      moreWrap.classList.remove("hidden");
      renderQueue();

      fresh.forEach((track) => results.appendChild(createTrackRow(track)));
      showToast(`Добавлено ещё ${fresh.length} треков (${data.model_used})`);

      if (!loadMore && document.getElementById("ai-autoplay").checked) {
        playAtIndex(startIndex);
      }
    } catch (err) {
      showToast(err.message);
    } finally {
      loading.classList.add("hidden");
      genBtn.disabled = false;
      moreBtn.disabled = false;
      moreBtn.textContent = "Загрузить ещё";
    }
  }

  document.getElementById("btn-ai-generate").addEventListener("click", () => runAiGenerate(false));
  document.getElementById("btn-ai-load-more").addEventListener("click", () => runAiGenerate(true));
  document.getElementById("ai-prompt").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      runAiGenerate(false);
    }
  });

  // --- Скачивание MP3 ---
  async function downloadTrackMp3(track) {
    showToast(`Скачивание MP3: ${track.title}`);
    try {
      const data = await apiFetch("/api/download", {
        method: "POST",
        body: JSON.stringify({
          webpage_url: track.webpage_url,
          title: track.title,
          artist: track.artist,
        }),
      });
      showToast(`Сохранено: downloads/${data.filename}`);
    } catch (err) {
      showToast(err.message);
    }
  }

  // --- Плейлисты ---
  async function loadPlaylists() {
    const data = await apiFetch("/api/playlists");
    state.playlists = data.playlists;
    renderSidebarPlaylists();
    if (state.activePlaylistId) {
      const exists = state.playlists.some((p) => p.id === state.activePlaylistId);
      if (exists) await openPlaylist(state.activePlaylistId);
      else state.activePlaylistId = null;
    } else if (state.playlists.length > 0) {
      await openPlaylist(state.playlists[0].id);
    }
  }

  function renderSidebarPlaylists() {
    const container = document.getElementById("sidebar-playlists");
    container.innerHTML = "";
    state.playlists.forEach((pl) => {
      const btn = document.createElement("button");
      const active = pl.id === state.activePlaylistId;
      btn.className = `sidebar-pl-btn${active ? " is-active" : ""}`;
      btn.innerHTML = `
        <span class="nav-label">${escapeHtml(pl.name)}</span>
        <span class="nav-count">${pl.track_count}</span>
      `;
      btn.addEventListener("click", () => {
        switchTab("playlists");
        openPlaylist(pl.id);
      });
      container.appendChild(btn);
    });
  }

  async function openPlaylist(playlistId) {
    state.activePlaylistId = playlistId;
    renderSidebarPlaylists();
    const pl = state.playlists.find((p) => p.id === playlistId);
    const titleEl = document.getElementById("playlist-view-title");
    const subEl = document.getElementById("playlist-view-subtitle");
    const playAllBtn = document.getElementById("btn-play-playlist");
    const delBtn = document.getElementById("btn-delete-playlist");
    const tracksWrap = document.getElementById("playlist-tracks");

    if (!pl) return;
    titleEl.textContent = pl.name;
    playAllBtn.classList.remove("hidden");
    delBtn.classList.toggle("hidden", pl.name === "Любимое");

    const data = await apiFetch(`/api/playlists/${playlistId}/tracks`);
    subEl.textContent = `Треков: ${data.tracks.length}`;
    tracksWrap.innerHTML = "";

    if (!data.tracks.length) {
      tracksWrap.innerHTML = `<div class="empty-state">Плейлист пуст.</div>`;
    } else {
      tracksWrap.appendChild(createTrackTableHeader());
      data.tracks.forEach((track) => {
        tracksWrap.appendChild(
          createTrackRow(track, {
            onRemove: async () => {
              await apiFetch(`/api/playlists/${playlistId}/tracks/${encodeURIComponent(track.id)}`, {
                method: "DELETE",
              });
              await loadPlaylists();
              showToast("Трек удалён из плейлиста.");
            },
          })
        );
      });
    }

    playAllBtn.onclick = () => {
      if (!data.tracks.length) return;
      state.queue = [...data.tracks];
      playAtIndex(0);
      showToast(`Плейлист «${pl.name}»`);
    };
  }

  async function createNewPlaylist(name) {
    try {
      const pl = await apiFetch("/api/playlists", {
        method: "POST",
        body: JSON.stringify({ name }),
      });
      await loadPlaylists();
      await openPlaylist(pl.id);
      showToast(`Создан плейлист «${pl.name}»`);
    } catch (err) {
      showToast(err.message);
    }
  }

  document.getElementById("btn-create-playlist").addEventListener("click", () => {
    const input = document.getElementById("new-playlist-name");
    if (!input.value.trim()) return;
    createNewPlaylist(input.value.trim());
    input.value = "";
  });

  document.getElementById("btn-quick-new-playlist").addEventListener("click", () => {
    switchTab("playlists");
    document.getElementById("new-playlist-name").focus();
  });

  document.getElementById("btn-delete-playlist").addEventListener("click", async () => {
    if (!state.activePlaylistId) return;
    await apiFetch(`/api/playlists/${state.activePlaylistId}`, { method: "DELETE" });
    state.activePlaylistId = null;
    await loadPlaylists();
    showToast("Плейлист удалён.");
  });

  async function openPlaylistModal(track) {
    state.pendingPlaylistTrack = track;
    const modal = document.getElementById("playlist-modal");
    const list = document.getElementById("modal-playlist-list");
    list.innerHTML = `<div class="muted" style="padding:8px 0;">Загрузка плейлистов...</div>`;
    modal.classList.remove("hidden");

    let memberIds = new Set();
    try {
      const res = await apiFetch(`/api/tracks/${encodeURIComponent(track.id)}/playlists`);
      memberIds = new Set(res.playlist_ids || []);
    } catch {
      memberIds = new Set();
    }

    list.innerHTML = "";
    state.playlists.forEach((pl) => {
      const inPl = memberIds.has(pl.id);
      const btn = document.createElement("button");
      btn.className = "modal-item";
      btn.style.display = "flex";
      btn.style.alignItems = "center";
      btn.style.justifyContent = "space-between";
      btn.style.gap = "12px";

      const nameSpan = document.createElement("span");
      nameSpan.textContent = pl.name;
      const actionSpan = document.createElement("span");
      actionSpan.style.fontSize = "11px";
      actionSpan.style.color = inPl ? "var(--text)" : "var(--text-muted)";
      actionSpan.textContent = inPl ? "Удалить из плейлиста" : "Добавить";

      btn.appendChild(nameSpan);
      btn.appendChild(actionSpan);

      btn.addEventListener("click", async () => {
        if (inPl) {
          await apiFetch(
            `/api/playlists/${pl.id}/tracks/${encodeURIComponent(state.pendingPlaylistTrack.id)}`,
            { method: "DELETE" }
          );
          modal.classList.add("hidden");
          await loadPlaylists();
          if (state.activePlaylistId === pl.id) {
            await openPlaylist(pl.id);
          }
          showToast(`Удалено из «${pl.name}»`);
        } else {
          await apiFetch(`/api/playlists/${pl.id}/tracks`, {
            method: "POST",
            body: JSON.stringify(state.pendingPlaylistTrack),
          });
          modal.classList.add("hidden");
          await loadPlaylists();
          if (state.activePlaylistId === pl.id) {
            await openPlaylist(pl.id);
          }
          showToast(`Добавлено в «${pl.name}»`);
        }
      });
      list.appendChild(btn);
    });
  }

  document.getElementById("btn-close-modal").addEventListener("click", () => {
    document.getElementById("playlist-modal").classList.add("hidden");
  });

  // --- Тексты песен (LRC-караоке + Genius) ---
  function toggleLyricsPanel(forceState = null) {
    const panel = document.getElementById("lyrics-panel");
    const btn = document.getElementById("btn-player-lyrics");
    state.lyricsOpen = forceState !== null ? forceState : !state.lyricsOpen;
    panel.classList.toggle("hidden", !state.lyricsOpen);
    btn.classList.toggle("is-active", state.lyricsOpen);

    if (state.lyricsOpen) {
      const track = getCurrentTrack();
      if (track && state.lyricsLoadedTrackId !== track.id) {
        fetchLyricsForCurrentTrack({ refresh: false });
      } else if (state.lyricsSynced) {
        syncActiveLyricLine(audio.currentTime, true);
      }
    }
  }

  function renderSyncedLines(lines) {
    const container = document.getElementById("lyrics-lines");
    container.innerHTML = "";
    state.activeLyricIndex = -1;

    let lastSinger = "";
    lines.forEach((line, idx) => {
      const singer = (line.singer || "").trim();
      if (singer && singer !== lastSinger) {
        const tag = document.createElement("div");
        tag.className = "lyric-singer";
        tag.textContent = singer;
        container.appendChild(tag);
      }
      lastSinger = singer;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.dataset.index = String(idx);
      btn.className = "lyric-line";
      btn.textContent = line.text;
      btn.title = "ЛКМ — перемотать | ПКМ — синхронизировать здесь";
      btn.addEventListener("click", () => {
        audio.currentTime = Math.max(0, line.time - state.lyricsOffsetSec);
        state.lyricsManualScrollUntil = 0;
        document.getElementById("btn-lyrics-sync-resume").classList.add("hidden");
        if (audio.paused && getCurrentTrack()) {
          audio.play().catch(() => {});
        }
        syncActiveLyricLine(audio.currentTime, true);
      });
      btn.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        state.lyricsOffsetSec = Math.round((line.time - audio.currentTime) * 10) / 10;
        state.lyricsManualScrollUntil = 0;
        document.getElementById("btn-lyrics-sync-resume").classList.add("hidden");
        updateLyricsOffsetUI();
        syncActiveLyricLine(audio.currentTime, true);
        showToast(`Сдвиг: ${state.lyricsOffsetSec >= 0 ? "+" : ""}${state.lyricsOffsetSec.toFixed(1)}с`);
      });
      container.appendChild(btn);
    });
  }

  const scrollRafMap = new WeakMap();
  const LRC_CREDIT_RE = /^(?:作词|作曲|编曲|制作人|混音|母带|录音|监制|出品|词|曲|lyrics?\s*by|composed\s*by|produced\s*by|arranged\s*by|written\s*by)\s*[:：]/i;

  function cleanLyricsLines(lines) {
    return (lines || []).filter((l) => l && l.text && !LRC_CREDIT_RE.test(String(l.text).trim()));
  }

  const KARAOKE_STYLE_KEY = "pulse_karaoke_style";
  function getKaraokeStyle() {
    return localStorage.getItem(KARAOKE_STYLE_KEY) || "smooth";
  }
  function applyKaraokeStyle(styleName) {
    const allowed = new Set(["smooth", "apple", "slide", "instant"]);
    const val = allowed.has(styleName) ? styleName : "smooth";
    localStorage.setItem(KARAOKE_STYLE_KEY, val);
    const linesEl = document.getElementById("lyrics-lines");
    if (linesEl) linesEl.dataset.style = val;
    const zenLinesEl = document.getElementById("zen-lyrics");
    if (zenLinesEl) zenLinesEl.dataset.style = val;
    const sel = document.getElementById("set-karaoke-style");
    if (sel) sel.value = val;
  }

  function smoothCenterScroll(container, targetEl, durationMs) {
    if (!container || !targetEl) return;
    const prevRaf = scrollRafMap.get(container);
    if (prevRaf) cancelAnimationFrame(prevRaf);
    const style = getKaraokeStyle();
    const resolvedDuration =
      durationMs ?? (style === "instant" ? 140 : style === "apple" ? 640 : style === "slide" ? 380 : 520);

    const startTop = container.scrollTop;
    const containerRect = container.getBoundingClientRect();
    const targetRect = targetEl.getBoundingClientRect();
    const desiredTop =
      startTop +
      (targetRect.top - containerRect.top) -
      container.clientHeight / 2 +
      targetRect.height / 2;
    const clampedTop = Math.max(0, Math.min(container.scrollHeight - container.clientHeight, desiredTop));
    const delta = clampedTop - startTop;
    if (Math.abs(delta) < 1) return;

    const startTime = performance.now();
    function step(now) {
      const elapsed = now - startTime;
      const t = Math.min(1, elapsed / resolvedDuration);
      const eased = 1 - Math.pow(1 - t, 3);
      container.scrollTop = startTop + delta * eased;
      if (t < 1) {
        scrollRafMap.set(container, requestAnimationFrame(step));
      } else {
        scrollRafMap.delete(container);
      }
    }
    scrollRafMap.set(container, requestAnimationFrame(step));
  }

  function syncActiveLyricLine(currentTime, forceScroll = false) {
    const lines = state.lyricsLines;
    if (!state.lyricsSynced || !lines.length) return;

    let newIndex = -1;
    const target = currentTime + 0.15 * (audio.playbackRate || 1.0) + state.lyricsOffsetSec;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].time <= target) newIndex = i;
      else break;
    }

    if (newIndex === state.activeLyricIndex && !forceScroll) return;
    state.activeLyricIndex = newIndex;

    const nodes = document.querySelectorAll("#lyrics-lines .lyric-line");
    nodes.forEach((node, idx) => {
      node.classList.toggle("is-active", idx === newIndex);
      node.classList.toggle("is-past", newIndex >= 0 && idx < newIndex);
    });
    if (typeof window.__pulseSyncZenLyric === "function") {
      window.__pulseSyncZenLyric(newIndex, forceScroll);
    }

    if (newIndex >= 0 && (forceScroll || Date.now() >= state.lyricsManualScrollUntil)) {
      const activeNode = nodes[newIndex];
      if (activeNode) {
        smoothCenterScroll(lyricsScrollArea, activeNode, 520);
      }
    }
  }

  function pauseLyricsAutoScroll() {
    if (!state.lyricsSynced) return;
    if (lyricsScrollRaf) {
      cancelAnimationFrame(lyricsScrollRaf);
      lyricsScrollRaf = null;
    }
    state.lyricsManualScrollUntil = Date.now() + 4000;
    const resumeBtn = document.getElementById("btn-lyrics-sync-resume");
    resumeBtn.classList.remove("hidden");
    if (state.lyricsResumeTimer) clearTimeout(state.lyricsResumeTimer);
    state.lyricsResumeTimer = setTimeout(() => {
      if (Date.now() >= state.lyricsManualScrollUntil) {
        resumeBtn.classList.add("hidden");
      }
    }, 4100);
  }

  const lyricsScrollArea = document.getElementById("lyrics-scroll-area");
  lyricsScrollArea.addEventListener("wheel", pauseLyricsAutoScroll, { passive: true });
  lyricsScrollArea.addEventListener("touchmove", pauseLyricsAutoScroll, { passive: true });

  function updateLyricsOffsetUI() {
    const bar = document.getElementById("lyrics-offset-bar");
    const val = document.getElementById("lyrics-offset-val");
    bar.classList.toggle("hidden", !state.lyricsSynced);
    const sign = state.lyricsOffsetSec > 0 ? "+" : "";
    val.textContent = `${sign}${state.lyricsOffsetSec.toFixed(1)}с`;
  }

  document.getElementById("btn-offset-minus").addEventListener("click", () => {
    state.lyricsOffsetSec = Math.round((state.lyricsOffsetSec - 0.5) * 10) / 10;
    updateLyricsOffsetUI();
    syncActiveLyricLine(audio.currentTime, true);
  });

  document.getElementById("btn-offset-plus").addEventListener("click", () => {
    state.lyricsOffsetSec = Math.round((state.lyricsOffsetSec + 0.5) * 10) / 10;
    updateLyricsOffsetUI();
    syncActiveLyricLine(audio.currentTime, true);
  });

  document.getElementById("btn-offset-reset").addEventListener("click", () => {
    state.lyricsOffsetSec = 0;
    updateLyricsOffsetUI();
    syncActiveLyricLine(audio.currentTime, true);
  });

  async function sendHubVote(voteVal) {
    const tr = getCurrentTrack();
    if (!tr) return;
    try {
      const res = await apiFetch("/api/lyrics/hub/vote", {
        method: "POST",
        body: JSON.stringify({
          track_id: tr.id,
          vote: voteVal,
          offset_sec: state.lyricsOffsetSec || 0,
        }),
      });
      showToast(
        voteVal > 0
          ? `Тайминг подтверждён в Pulse Hub (👍 ${res.votes_up})`
          : `Отмечено как сбитое в Pulse Hub (👎 ${res.votes_down})`
      );
    } catch (err) {
      showToast(err.message);
    }
  }

  document.getElementById("btn-hub-vote-up")?.addEventListener("click", () => sendHubVote(1));
  document.getElementById("btn-hub-vote-down")?.addEventListener("click", () => sendHubVote(-1));
  document.getElementById("btn-lyrics-resync-ai")?.addEventListener("click", () => {
    runAiSyncForCurrentTrack(true);
  });

  document.getElementById("btn-lyrics-paste-toggle")?.addEventListener("click", () => {
    const box = document.getElementById("lyrics-paste-box");
    const inp = document.getElementById("lyrics-paste-input");
    if (!box) return;
    box.classList.toggle("hidden");
    if (!box.classList.contains("hidden") && inp) inp.focus();
  });
  document.getElementById("btn-lyrics-paste-cancel")?.addEventListener("click", () => {
    document.getElementById("lyrics-paste-box")?.classList.add("hidden");
  });
  document.getElementById("btn-lyrics-paste-sync")?.addEventListener("click", () => {
    const inp = document.getElementById("lyrics-paste-input");
    const pasted = (inp?.value || "").trim();
    if (!pasted) {
      showToast("Вставьте текст песни в поле выше.");
      return;
    }
    document.getElementById("lyrics-paste-box")?.classList.add("hidden");
    runAiSyncForCurrentTrack(true, pasted);
  });

  document.getElementById("btn-lyrics-sync-resume").addEventListener("click", () => {
    state.lyricsManualScrollUntil = 0;
    document.getElementById("btn-lyrics-sync-resume").classList.add("hidden");
    syncActiveLyricLine(audio.currentTime, true);
  });

  async function fetchLyricsForCurrentTrack({ refresh = false, customQuery = "" } = {}) {
    const track = getCurrentTrack();
    const badgeEl = document.getElementById("lyrics-mode-badge");
    const titleEl = document.getElementById("lyrics-track-title");
    const artistEl = document.getElementById("lyrics-track-artist");
    const queryInput = document.getElementById("lyrics-query-input");
    const loadingEl = document.getElementById("lyrics-loading");
    const emptyEl = document.getElementById("lyrics-empty");
    const emptyTextEl = document.getElementById("lyrics-empty-text");
    const contentEl = document.getElementById("lyrics-content");
    const plainNoteEl = document.getElementById("lyrics-plain-note");
    const linesEl = document.getElementById("lyrics-lines");
    const textEl = document.getElementById("lyrics-text");
    const metaEl = document.getElementById("lyrics-meta");
    const resumeBtn = document.getElementById("btn-lyrics-sync-resume");

    state.lyricsSynced = false;
    state.lyricsLines = [];
    state.lyricsOffsetSec = 0;
    state.activeLyricIndex = -1;
    state.lyricsManualScrollUntil = 0;
    resumeBtn.classList.add("hidden");
    updateLyricsOffsetUI();

    if (!track && !customQuery.trim()) {
      badgeEl.textContent = "Текст песни";
      titleEl.textContent = "Трек не выбран";
      artistEl.textContent = "";
      loadingEl.classList.add("hidden");
      contentEl.classList.add("hidden");
      emptyEl.classList.remove("hidden");
      emptyTextEl.textContent = "Включите трек для отображения текста.";
      return;
    }

    titleEl.textContent = track ? track.title : customQuery.trim();
    artistEl.textContent = track ? track.artist : "Ручной поиск";
    if (!customQuery.trim() && track) {
      queryInput.value = `${track.artist} - ${track.title}`;
    }

    loadingEl.classList.remove("hidden");
    emptyEl.classList.add("hidden");
    contentEl.classList.add("hidden");

    const params = new URLSearchParams();
    if (customQuery.trim()) {
      params.set("query", customQuery.trim());
    } else if (track) {
      params.set("artist", track.artist || "");
      params.set("title", track.title || "");
      params.set("track_id", track.id || "");
      if (track.duration) params.set("duration", String(track.duration));
    }
    if (refresh) params.set("refresh", "true");
    document.getElementById("lyrics-loading-text").textContent = "Поиск текста...";
    document.getElementById("btn-lyrics-ai-sync-empty").classList.add("hidden");

    try {
      const data = await apiFetch(`/api/lyrics?${params.toString()}`);
      if (track) state.lyricsLoadedTrackId = track.id;
      titleEl.textContent = data.title || (track ? track.title : "");
      artistEl.textContent = data.artist || (track ? track.artist : "");

      if (data.synced && Array.isArray(data.lines) && data.lines.length > 0) {
        state.lyricsSynced = true;
        state.lyricsLines = cleanLyricsLines(data.lines);
        badgeEl.textContent = "Караоке · LRC";
        plainNoteEl.classList.add("hidden");
        textEl.classList.add("hidden");
        linesEl.classList.remove("hidden");
        updateLyricsOffsetUI();
        renderSyncedLines(state.lyricsLines);
        contentEl.classList.remove("hidden");
        syncActiveLyricLine(audio.currentTime, true);
      } else {
        state.lyricsSynced = false;
        state.lyricsLines = [];
        badgeEl.textContent = "Текст песни";
        plainNoteEl.classList.remove("hidden");
        linesEl.classList.add("hidden");
        textEl.textContent = data.lyrics;
        textEl.classList.remove("hidden");
        contentEl.classList.remove("hidden");
        lyricsScrollArea.scrollTop = 0;
      }

      metaEl.innerHTML = `
        <span>${data.cached ? "Кэш" : "Сеть"} (${escapeHtml(data.source)})</span>
        <span>${escapeHtml(data.cleaned_query)}</span>
      `;
    } catch (err) {
      badgeEl.textContent = "Текст песни";
      emptyTextEl.textContent = err.message || "Текст песни не найден.";
      if (track) {
        document.getElementById("btn-lyrics-ai-sync-empty").classList.remove("hidden");
      }
      emptyEl.classList.remove("hidden");
    } finally {
      loadingEl.classList.add("hidden");
    }
  }

  async function runAiSyncForCurrentTrack(forceRefresh = false, customPlainLyrics = "") {
    const track = getCurrentTrack();
    if (!track) {
      showToast("Сначала включите трек.");
      return;
    }

    const badgeEl = document.getElementById("lyrics-mode-badge");
    const loadingEl = document.getElementById("lyrics-loading");
    const loadingTextEl = document.getElementById("lyrics-loading-text");
    const progressWrap = document.getElementById("lyrics-progress-wrap");
    const progressBar = document.getElementById("lyrics-progress-bar");
    const progressDetail = document.getElementById("lyrics-progress-detail");
    const emptyEl = document.getElementById("lyrics-empty");
    const contentEl = document.getElementById("lyrics-content");
    const plainNoteEl = document.getElementById("lyrics-plain-note");
    const linesEl = document.getElementById("lyrics-lines");
    const textEl = document.getElementById("lyrics-text");
    const metaEl = document.getElementById("lyrics-meta");
    const plainLyrics = (customPlainLyrics || "").trim() || (textEl.textContent || "");

    loadingTextEl.textContent = "Запуск ИИ-синхронизации...";
    progressBar.style.width = "0%";
    progressDetail.textContent = "Подготовка...";
    progressWrap.classList.remove("hidden");
    loadingEl.classList.remove("hidden");
    emptyEl.classList.add("hidden");
    contentEl.classList.add("hidden");

    const pollTimer = setInterval(async () => {
      try {
        const st = await apiFetch("/api/lyrics/ai-sync/status");
        if (st && st.active) {
          if (st.message) loadingTextEl.textContent = st.message;
          const pct = Math.max(0, Math.min(100, st.percent || 0));
          progressBar.style.width = `${pct}%`;
          if (st.total_mb > 0) {
            progressDetail.textContent = `${st.downloaded_mb} / ${st.total_mb} МБ · ${pct}%`;
          } else {
            progressDetail.textContent = `${pct}%`;
          }
        }
      } catch {}
    }, 400);

    try {
      const data = await apiFetch("/api/lyrics/ai-sync", {
        method: "POST",
        body: JSON.stringify({
          track_id: track.id,
          webpage_url: track.webpage_url,
          artist: track.artist || "",
          title: track.title || "",
          plain_lyrics: plainLyrics,
          refresh: Boolean(forceRefresh),
        }),
      });

      state.lyricsLoadedTrackId = track.id;
      state.lyricsSynced = true;
      state.lyricsLines = data.lines || [];
      state.lyricsOffsetSec = 0;
      badgeEl.textContent = "Караоке · ИИ";
      plainNoteEl.classList.add("hidden");
      textEl.classList.add("hidden");
      linesEl.classList.remove("hidden");
      updateLyricsOffsetUI();
      renderSyncedLines(state.lyricsLines);
      contentEl.classList.remove("hidden");
      syncActiveLyricLine(audio.currentTime, true);

      metaEl.innerHTML = `
        <span>${data.cached ? "Кэш ИИ" : "Выровнено"} (${escapeHtml(data.source)})</span>
        <span>${state.lyricsLines.length} строк</span>
      `;
      showToast(`Синхронизировано ${state.lyricsLines.length} строк.`);
    } catch (err) {
      showToast(err.message);
      contentEl.classList.remove("hidden");
    } finally {
      clearInterval(pollTimer);
      progressWrap.classList.add("hidden");
      loadingEl.classList.add("hidden");
    }
  }

  document.getElementById("btn-lyrics-ai-sync").addEventListener("click", runAiSyncForCurrentTrack);
  document.getElementById("btn-lyrics-ai-sync-empty").addEventListener("click", runAiSyncForCurrentTrack);
  document.getElementById("btn-player-lyrics").addEventListener("click", () => toggleLyricsPanel());
  document.getElementById("btn-lyrics-close").addEventListener("click", () => toggleLyricsPanel(false));

  document.getElementById("btn-lyrics-refresh").addEventListener("click", () => {
    const custom = document.getElementById("lyrics-query-input").value.trim();
    const track = getCurrentTrack();
    const isDefault = track && custom === `${track.artist} - ${track.title}`;
    fetchLyricsForCurrentTrack({ refresh: true, customQuery: isDefault ? "" : custom });
  });

  document.getElementById("btn-lyrics-search").addEventListener("click", () => {
    const q = document.getElementById("lyrics-query-input").value.trim();
    if (!q) return;
    fetchLyricsForCurrentTrack({ refresh: true, customQuery: q });
  });

  document.getElementById("lyrics-query-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      const q = e.currentTarget.value.trim();
      if (q) fetchLyricsForCurrentTrack({ refresh: true, customQuery: q });
    }
  });

  document.getElementById("btn-settings-refresh-lyrics").addEventListener("click", () => {
    toggleLyricsPanel(true);
    fetchLyricsForCurrentTrack({ refresh: true });
  });

  // --- Настройки и прокси ---
  function syncSettingsUI() {
    document.getElementById("set-ollama-url").value = state.settings.ollama_url;
    document.getElementById("set-proxy").value = state.settings.proxy;
    const geniusEl = document.getElementById("set-genius-token");
    if (geniusEl) {
      geniusEl.value = "";
      geniusEl.placeholder = state.settings.genius_token_set
        ? `Сохранён (${state.settings.genius_token_masked || "****"})`
        : "Опционально (официальный Genius API)";
    }
    const duckChk = document.getElementById("set-ducking");
    const duckApps = document.getElementById("set-ducking-apps");
    const rpcChk = document.getElementById("set-discord-rpc");
    const rpcId = document.getElementById("set-discord-client-id");
    const hubUrl = document.getElementById("set-hub-url");
    const hubShare = document.getElementById("set-hub-share");
    if (duckChk) duckChk.checked = state.settings.audio_ducking === "1";
    if (duckApps) duckApps.value = state.settings.ducking_apps || "Discord.exe,TeamSpeak3.exe,ts3client_win64.exe,Telegram.exe";
    if (rpcChk) rpcChk.checked = (state.settings.discord_rpc ?? "1") === "1";
    if (rpcId) rpcId.value = state.settings.discord_client_id || "";
    if (hubUrl) hubUrl.value = state.settings.community_hub_url || "";
    if (hubShare) hubShare.checked = (state.settings.community_share ?? "0") === "1";

    const provider = state.settings.ai_provider || "ollama";
    document.querySelectorAll("#ai-provider-seg .seg-btn").forEach((b) => {
      b.classList.toggle("is-active", b.dataset.provider === provider);
    });
    document.getElementById("settings-ollama-box")?.classList.toggle("hidden", provider !== "ollama");
    document.getElementById("settings-api-box")?.classList.toggle("hidden", provider !== "openai_compat");
    const apiBase = document.getElementById("set-api-base-url");
    const apiKey = document.getElementById("set-api-key");
    const apiModel = document.getElementById("set-api-model");
    if (apiBase) apiBase.value = state.settings.api_base_url || "https://api.groq.com/openai/v1";
    if (apiKey) {
      apiKey.value = "";
      apiKey.placeholder = state.settings.api_key_set
        ? `Сохранён (${state.settings.api_key_masked || "****"})`
        : "gsk_... / sk-... / AIza...";
    }
    if (apiModel) apiModel.value = state.settings.api_model || "llama-3.3-70b-versatile";

    const select = document.getElementById("set-model-select");
    const customWrap = document.getElementById("custom-model-wrap");
    const customInput = document.getElementById("set-custom-model");

    const hasOption = Array.from(select.options).some((o) => o.value === state.settings.ollama_model);
    if (hasOption) {
      select.value = state.settings.ollama_model;
      customWrap.classList.add("hidden");
    } else {
      select.value = "__custom__";
      customInput.value = state.settings.ollama_model;
      customWrap.classList.remove("hidden");
    }
  }

  async function refreshInstalledOllamaModels() {
    try {
      const data = await apiFetch("/api/ollama/models");
      const select = document.getElementById("set-model-select");
      if (!select) return;
      const installed = data.models || [];
      const defaults = [MODEL_QUALITY, MODEL_FAST];
      const merged = Array.from(new Set([...installed, ...defaults]));
      select.innerHTML = "";
      merged.forEach((m) => {
        const opt = document.createElement("option");
        opt.value = m;
        opt.textContent = installed.includes(m) ? `${m} (установлена)` : m;
        select.appendChild(opt);
      });
      const customOpt = document.createElement("option");
      customOpt.value = "__custom__";
      customOpt.textContent = "Другая модель...";
      select.appendChild(customOpt);
      syncSettingsUI();
    } catch {}
  }

  document.querySelectorAll("#ai-provider-seg .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.settings.ai_provider = btn.dataset.provider || "ollama";
      syncSettingsUI();
    });
  });

  document.querySelectorAll("#api-provider-presets .preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById("set-api-base-url").value = btn.dataset.url || "";
      document.getElementById("set-api-model").value = btn.dataset.model || "";
      showToast(`Выбран пресет: ${btn.textContent}`);
    });
  });

  document.getElementById("btn-refresh-ollama-models")?.addEventListener("click", async () => {
    await refreshInstalledOllamaModels();
    showToast("Список моделей Ollama обновлён.");
  });

  let ollamaPullTimer = null;
  document.getElementById("btn-ollama-pull")?.addEventListener("click", async () => {
    const inp = document.getElementById("ollama-pull-input");
    const btn = document.getElementById("btn-ollama-pull");
    const box = document.getElementById("ollama-pull-progress");
    const txt = document.getElementById("ollama-pull-text");
    const bar = document.getElementById("ollama-pull-bar");
    const modelName = (inp.value || "").trim();
    if (!modelName) {
      showToast("Введите имя модели Ollama (например, qwen3:8b).");
      return;
    }
    btn.disabled = true;
    box.classList.remove("hidden");
    txt.textContent = `Запуск загрузки ${modelName}...`;
    bar.style.width = "4%";
    try {
      await apiFetch("/api/ollama/pull", {
        method: "POST",
        body: JSON.stringify({ model: modelName }),
      });
      if (ollamaPullTimer) clearInterval(ollamaPullTimer);
      ollamaPullTimer = setInterval(async () => {
        try {
          const st = await apiFetch("/api/ollama/pull/status");
          txt.textContent = st.error ? `Ошибка: ${st.error}` : `${st.status || "Загрузка"} (${st.percent || 0}%)`;
          bar.style.width = `${Math.max(4, Math.min(100, st.percent || 0))}%`;
          if (!st.active) {
            clearInterval(ollamaPullTimer);
            ollamaPullTimer = null;
            btn.disabled = false;
            if (!st.error) {
              showToast(`Модель ${modelName} скачана!`);
              await refreshInstalledOllamaModels();
            } else {
              showToast(`Ошибка загрузки: ${st.error}`);
            }
          }
        } catch {}
      }, 800);
    } catch (err) {
      btn.disabled = false;
      box.classList.add("hidden");
      showToast(err.message);
    }
  });

  document.getElementById("set-model-select").addEventListener("change", (e) => {
    const customWrap = document.getElementById("custom-model-wrap");
    customWrap.classList.toggle("hidden", e.target.value !== "__custom__");
  });

  document.getElementById("btn-detect-proxy").addEventListener("click", async () => {
    const wrap = document.getElementById("detected-proxies");
    wrap.innerHTML = "";
    try {
      const data = await apiFetch("/api/proxy/detect");
      if (!data.proxies.length) {
        wrap.classList.add("hidden");
        showToast("Локальные прокси-порты не обнаружены.");
        return;
      }
      wrap.classList.remove("hidden");
      data.proxies.forEach((p) => {
        const chip = document.createElement("button");
        chip.className = "preset-btn";
        chip.textContent = p.label;
        chip.addEventListener("click", () => {
          document.getElementById("set-proxy").value = p.url;
          showToast(`Выбран прокси: ${p.url}`);
        });
        wrap.appendChild(chip);
      });
      showToast(`Найдено прокси: ${data.proxies.length}`);
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById("btn-save-settings").addEventListener("click", async () => {
    const selectVal = document.getElementById("set-model-select").value;
    const model =
      selectVal === "__custom__"
        ? document.getElementById("set-custom-model").value.trim()
        : selectVal;

    if (!model) {
      showToast("Укажите имя модели Ollama.");
      return;
    }

    try {
      state.settings = await apiFetch("/api/settings", {
        method: "PUT",
        body: JSON.stringify({
          ollama_url: document.getElementById("set-ollama-url").value.trim(),
          ollama_model: model,
          proxy: document.getElementById("set-proxy").value.trim(),
          genius_token: document.getElementById("set-genius-token").value.trim(),
          audio_ducking: document.getElementById("set-ducking")?.checked ? "1" : "0",
          ducking_apps: (document.getElementById("set-ducking-apps")?.value || "").trim(),
          discord_rpc: document.getElementById("set-discord-rpc")?.checked ? "1" : "0",
          discord_client_id: (document.getElementById("set-discord-client-id")?.value || "").trim(),
          community_hub_url: (document.getElementById("set-hub-url")?.value || "").trim(),
          community_share: document.getElementById("set-hub-share")?.checked ? "1" : "0",
          ai_provider: state.settings.ai_provider || "ollama",
          api_base_url: (document.getElementById("set-api-base-url")?.value || "").trim(),
          api_key: (document.getElementById("set-api-key")?.value || "").trim(),
          api_model: (document.getElementById("set-api-model")?.value || "").trim(),
        }),
      });
      syncSettingsUI();
      syncAiModeButtons();
      await checkHealth();
      showToast("Настройки сохранены.");
    } catch (err) {
      showToast(err.message);
    }
  });

  async function checkHealth() {
    const dot = document.getElementById("ollama-dot");
    const text = document.getElementById("ollama-status-text");
    const modelText = document.getElementById("ollama-active-model");
    try {
      if ((state.settings.ai_provider || "ollama") === "openai_compat") {
        const hasKey = Boolean((state.settings.api_key || "").trim() && (state.settings.api_base_url || "").trim());
        dot.classList.toggle("is-online", hasKey);
        text.textContent = hasKey ? "Облачный API активен" : "API ключ не указан";
        modelText.textContent = state.settings.api_model || "API";
        return;
      }
      const data = await apiFetch("/api/ollama/status");
      modelText.textContent = data.active_model;
      dot.classList.toggle("is-online", Boolean(data.ollama.online));
      text.textContent = data.ollama.online ? "Ollama подключена" : "Ollama не запущена";
    } catch {
      dot.classList.remove("is-online");
      text.textContent = "Нет связи с сервером";
    }
  }

  document.getElementById("btn-check-ollama").addEventListener("click", async () => {
    if ((state.settings.ai_provider || "ollama") === "openai_compat") {
      try {
        const res = await apiFetch("/api/ai/test", { method: "POST" });
        await checkHealth();
        showToast(`Подключение OK: ${res.model}`);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }
    await checkHealth();
    await refreshInstalledOllamaModels();
    showToast("Статус и список моделей Ollama обновлены.");
  });

  // --- Сохранение плейлиста и Android Wi-Fi синхронизация ---
  async function saveTracksAsNewPlaylist(defaultName, tracks) {
    if (!tracks || !tracks.length) {
      showToast("Нет треков для сохранения.");
      return;
    }
    const name = window.prompt("Название нового плейлиста:", defaultName);
    if (!name || !name.trim()) return;
    try {
      const pl = await apiFetch("/api/playlists/from-tracks", {
        method: "POST",
        body: JSON.stringify({ name: name.trim(), tracks }),
      });
      await loadPlaylists();
      showToast(`Сохранён плейлист «${pl.name}» (${pl.track_count})`);
    } catch (err) {
      showToast(err.message);
    }
  }

  document.getElementById("btn-save-ai-playlist").addEventListener("click", () => {
    const shortName = (state.lastAiPrompt || "ИИ-подборка").slice(0, 42);
    saveTracksAsNewPlaylist(`ИИ: ${shortName}`, state.lastAiTracks);
  });

  document.getElementById("btn-save-queue-playlist").addEventListener("click", () => {
    saveTracksAsNewPlaylist("Моя очередь", state.queue);
  });

  let pcPrepPoll = null;
  async function loadAndroidSyncInfo() {
    try {
      const data = await apiFetch("/api/sync/info");
      if (data.sync_token) PULSE_TOKEN = data.sync_token;
      const lanToggle = document.getElementById("android-lan-toggle");
      if (lanToggle) lanToggle.checked = Boolean(data.lan_sync_enabled);
      const urlEl = document.getElementById("android-mobile-url");
      if (urlEl) {
        urlEl.textContent = data.lan_sync_enabled
          ? data.mobile_url
          : "Выключено (сервер слушает только 127.0.0.1)";
      }
      const tokEl = document.getElementById("android-sync-token");
      if (tokEl) tokEl.textContent = data.sync_token || "";
      const pinEl = document.getElementById("android-tls-pin");
      if (pinEl) {
        pinEl.textContent = data.tls_pin_sha256
          ? data.tls_pin_sha256
          : "SHA-256 появится после включения LAN";
      }
      const settingsPinEl = document.getElementById("settings-tls-pin");
      if (settingsPinEl) {
        settingsPinEl.textContent = data.tls_pin_sha256
          ? data.tls_pin_sha256
          : "Включите LAN-синхронизацию в разделе «Android / Wi-Fi»";
      }
      const qrImg = document.getElementById("android-qr-img");
      if (qrImg) {
        qrImg.src = `/api/sync/qr?token=${encodeURIComponent(PULSE_TOKEN)}&_t=${Date.now()}`;
      }

      const list = document.getElementById("android-playlists-list");
      list.innerHTML = "";
      data.playlists.forEach((pl) => {
        const card = document.createElement("div");
        card.className = "card card-compact row-between";
        const allReady = pl.track_count > 0 && pl.prepared_count >= pl.track_count;
        card.innerHTML = `
          <div style="min-width:0;flex:1;">
            <div class="track-title">${escapeHtml(pl.name)}</div>
            <div class="section-sub">Треков: ${pl.track_count} · MP3: ${pl.prepared_count}/${pl.track_count} · Караоке: ${pl.karaoke_count}</div>
          </div>
          <button class="btn-prep-pl btn btn-sm${allReady ? "" : " btn-primary"}" ${pl.track_count === 0 ? "disabled" : ""}>
            ${allReady ? "Обновить" : "Подготовить"}
          </button>
        `;
        card.querySelector(".btn-prep-pl").addEventListener("click", async () => {
          await apiFetch(`/api/sync/prepare/${pl.id}`, {
            method: "POST",
            body: JSON.stringify({ with_ai_karaoke: true }),
          });
          startPollingPcPrep();
        });
        list.appendChild(card);
      });

      if (data.prepare_status && data.prepare_status.active) {
        startPollingPcPrep();
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  function startPollingPcPrep() {
    const box = document.getElementById("pc-prep-progress");
    const txt = document.getElementById("pc-prep-text");
    const bar = document.getElementById("pc-prep-bar");
    box.classList.remove("hidden");

    if (pcPrepPoll) clearInterval(pcPrepPoll);
    pcPrepPoll = setInterval(async () => {
      try {
        const st = await apiFetch("/api/sync/prepare/status");
        if (st.message) txt.textContent = st.message;
        bar.style.width = `${Math.max(3, Math.min(100, st.percent || 0))}%`;
        if (!st.active) {
          clearInterval(pcPrepPoll);
          pcPrepPoll = null;
          await loadAndroidSyncInfo();
          showToast(st.message || "Плейлист готов.");
          setTimeout(() => box.classList.add("hidden"), 2500);
        }
      } catch {}
    }, 700);
  }

  document.getElementById("btn-refresh-sync").addEventListener("click", loadAndroidSyncInfo);
  document.getElementById("android-lan-toggle")?.addEventListener("change", async (e) => {
    try {
      const enabled = Boolean(e.target.checked);
      await apiFetch("/api/sync/toggle-lan", {
        method: "POST",
        body: JSON.stringify({ enabled }),
      });
      await loadAndroidSyncInfo();
      showToast(
        enabled
          ? "LAN-синхронизация (HTTPS) включена."
          : "LAN-синхронизация выключена (сервер слушает только 127.0.0.1)."
      );
    } catch (err) {
      showToast(err.message);
    }
  });
  document.getElementById("btn-copy-sync-token")?.addEventListener("click", () => {
    const tok = document.getElementById("android-sync-token")?.textContent || "";
    if (tok && navigator.clipboard) {
      navigator.clipboard.writeText(tok).then(() => showToast("Токен сопряжения скопирован."));
    }
  });
  const copyTlsPin = () => {
    const pin = (document.getElementById("android-tls-pin")?.textContent || "").trim();
    if (/^[0-9A-F]{64}$/i.test(pin) && navigator.clipboard) {
      navigator.clipboard.writeText(pin).then(() => showToast("SHA-256 отпечаток сертификата скопирован."));
    } else {
      showToast("Сначала включите LAN-синхронизацию в разделе «Android / Wi-Fi».");
    }
  };
  document.getElementById("btn-copy-tls-pin")?.addEventListener("click", copyTlsPin);
  document.getElementById("btn-settings-copy-tls-pin")?.addEventListener("click", copyTlsPin);
  document.getElementById("btn-rotate-sync-token")?.addEventListener("click", async () => {
    try {
      const data = await apiFetch("/api/sync/rotate-token", { method: "POST" });
      if (data.sync_token) PULSE_TOKEN = data.sync_token;
      await loadAndroidSyncInfo();
      showToast("Токен сопряжения обновлён. Повторно сопрягите телефон.");
    } catch (err) {
      showToast(err.message);
    }
  });
  document.getElementById("btn-copy-mobile-url").addEventListener("click", () => {
    const url = document.getElementById("android-mobile-url").textContent;
    if (navigator.clipboard) {
      navigator.clipboard.writeText(url).then(() => showToast(`Скопировано: ${url}`));
    } else {
      showToast(url);
    }
  });

  // --- Реакции (Лайк / Дизлайк) и история прослушиваний ---
  async function loadReactions() {
    try {
      const data = await apiFetch("/api/reactions");
      state.reactions = data.reactions || {};
    } catch {
      state.reactions = {};
    }
  }

  function reportTrackEvent(track, eventType) {
    if (!track || !track.id || !track.webpage_url) return;
    fetch("/api/tracks/event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ track, event: eventType }),
    }).catch(() => {});
  }

  async function setTrackReaction(track, reaction, rowEl = null) {
    if (!track || !track.id) return;
    state.reactions[track.id] = reaction;

    if (rowEl) {
      const likeBtn = rowEl.querySelector(".btn-like");
      const dislikeBtn = rowEl.querySelector(".btn-dislike");
      if (likeBtn) likeBtn.classList.toggle("is-liked", reaction === 1);
      if (dislikeBtn) dislikeBtn.classList.toggle("is-disliked", reaction === -1);
    }
    updatePlayerBarUI();

    try {
      await apiFetch("/api/tracks/reaction", {
        method: "POST",
        body: JSON.stringify({ track, reaction }),
      });
      if (reaction === 1) {
        showToast(`Лайк: ${track.title}`);
        loadPlaylists().catch(() => {});
      } else if (reaction === 0) {
        showToast(`Убрано из «Любимое»: ${track.title}`);
        loadPlaylists().catch(() => {});
      } else if (reaction === -1) {
        showToast(`Не рекомендовать: ${track.title}`);
        loadPlaylists().catch(() => {});
        // Если дизлайкнули текущий трек — плавно пропускаем на следующий
        const cur = getCurrentTrack();
        if (cur && cur.id === track.id) {
          const idx = state.currentIndex;
          state.queue.splice(idx, 1);
          if (state.waveActive) {
            state.waveTracks = state.waveTracks.filter((t) => t.id !== track.id);
            renderWaveList();
          }
          if (state.queue.length > 0) {
            const nextIdx = Math.min(idx, state.queue.length - 1);
            state.currentIndex = -1;
            playAtIndex(nextIdx);
          } else {
            state.currentIndex = -1;
            audio.pause();
            updatePlayerBarUI();
            if (state.waveActive) {
              maybeRefillWaveQueue();
            }
          }
        }
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  document.getElementById("btn-player-like").addEventListener("click", () => {
    const tr = getCurrentTrack();
    if (!tr) return;
    const next = state.reactions[tr.id] === 1 ? 0 : 1;
    setTrackReaction(tr, next);
  });

  document.getElementById("btn-player-dislike").addEventListener("click", () => {
    const tr = getCurrentTrack();
    if (!tr) return;
    setTrackReaction(tr, -1);
  });

  // --- Моя волна ---
  const WAVE_MOOD_LABELS = {
    any: "Любое настроение",
    energetic: "Качающее",
    chill: "Спокойное",
    night: "Ночной вайб",
    phonk_remix: "Ремиксы / Фонк",
  };

  function updateWaveHeroUI() {
    const ring = document.getElementById("wave-ring-wrap");
    const btn = document.getElementById("btn-wave-toggle");
    const icon = document.getElementById("wave-btn-icon");
    const label = document.getElementById("wave-btn-label");
    const status = document.getElementById("wave-status-text");

    const playing = state.waveActive && !audio.paused;
    ring.classList.toggle("is-active", playing || state.waveLoading);
    btn.disabled = state.waveLoading;

    if (state.waveLoading) {
      icon.outerHTML = `<svg id="wave-btn-icon" class="icon spin-icon" viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>`;
      label.textContent = "Подбор...";
    } else if (playing) {
      icon.outerHTML = `<svg id="wave-btn-icon" class="icon icon-fill" viewBox="0 0 24 24"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>`;
      label.textContent = "Пауза";
    } else {
      icon.outerHTML = `<svg id="wave-btn-icon" class="icon icon-fill" viewBox="0 0 24 24" style="margin-left:2px;"><polygon points="6 4 20 12 6 20 6 4"/></svg>`;
      label.textContent = "Моя волна";
    }
    status.textContent = state.waveActive
      ? `Активна · ${WAVE_MOOD_LABELS[state.waveMood] || "Любое"}`
      : `Персональный поток · ${WAVE_MOOD_LABELS[state.waveMood] || "Любое"}`;
  }

  function renderWaveList() {
    const container = document.getElementById("wave-results");
    if (!state.waveTracks.length) {
      container.innerHTML = `<div class="empty-state">Нажмите «Моя волна», чтобы запустить бесконечный поток под ваши вкусы.</div>`;
      return;
    }
    container.innerHTML = "";
    container.appendChild(createTrackTableHeader());
    const cur = getCurrentTrack();
    state.waveTracks.forEach((track) => {
      container.appendChild(
        createTrackRow(track, {
          isCurrent: Boolean(cur && cur.id === track.id),
          onPlay: () => {
            state.waveActive = true;
            const qIdx = state.queue.findIndex((t) => t.id === track.id);
            if (qIdx !== -1) playAtIndex(qIdx);
            else {
              state.queue.push(track);
              playAtIndex(state.queue.length - 1);
            }
          },
        })
      );
    });
  }

  async function fetchNextWaveBatch({ resetQueue = false } = {}) {
    if (state.waveLoading) return;
    state.waveLoading = true;
    updateWaveHeroUI();
    try {
      const excludeIds = state.queue.map((t) => t.id);
      const data = await apiFetch("/api/wave/next", {
        method: "POST",
        body: JSON.stringify({
          mood: state.waveMood,
          count: 6,
          exclude_ids: resetQueue ? [] : excludeIds,
        }),
      });
      const tracks = data.tracks || [];
      if (!tracks.length) {
        showToast("Не удалось подобрать новые треки для волны.");
        return;
      }
      if (resetQueue) {
        state.queue = [...tracks];
        state.waveTracks = [...tracks];
        state.waveActive = true;
        renderWaveList();
        playAtIndex(0);
      } else {
        const existing = new Set(state.queue.map((t) => t.id));
        const fresh = tracks.filter((t) => !existing.has(t.id));
        state.queue.push(...fresh);
        state.waveTracks.push(...fresh);
        renderQueue();
        renderWaveList();
      }
      if (data.taste_summary) {
        const ts = data.taste_summary;
        document.getElementById("wave-taste-hint").textContent =
          `Учтено вкусов: лайков ${ts.liked_count}, топ-прослушиваний ${ts.top_played_count}, исключено ${ts.disliked_count}`;
      }
    } catch (err) {
      showToast(err.message);
    } finally {
      state.waveLoading = false;
      updateWaveHeroUI();
    }
  }

  function maybeRefillWaveQueue() {
    if (!state.waveActive || state.waveLoading) return;
    const remaining = state.queue.length - 1 - state.currentIndex;
    if (remaining <= 2) {
      fetchNextWaveBatch({ resetQueue: false });
    }
  }

  document.getElementById("btn-wave-toggle").addEventListener("click", () => {
    if (state.waveActive && getCurrentTrack()) {
      if (audio.paused) audio.play().catch(() => {});
      else audio.pause();
      updateWaveHeroUI();
      return;
    }
    fetchNextWaveBatch({ resetQueue: true });
  });

  document.querySelectorAll(".wave-mood-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mood = btn.dataset.mood || "any";
      state.waveMood = mood;
      document.querySelectorAll(".wave-mood-btn").forEach((b) => {
        b.classList.toggle("is-active", b.dataset.mood === mood);
      });
      updateWaveHeroUI();
      if (state.waveActive) {
        fetchNextWaveBatch({ resetQueue: true });
      }
    });
  });

  audio.addEventListener("playing", updateWaveHeroUI);
  audio.addEventListener("pause", updateWaveHeroUI);

  let wavePrepPoll = null;
  document.getElementById("btn-wave-prepare-offline").addEventListener("click", async () => {
    const btn = document.getElementById("btn-wave-prepare-offline");
    const box = document.getElementById("wave-prep-box");
    const txt = document.getElementById("wave-prep-text");
    const bar = document.getElementById("wave-prep-bar");
    btn.disabled = true;
    box.classList.remove("hidden");
    txt.textContent = "ИИ подбирает 20 треков для прогулки...";
    bar.style.width = "8%";

    try {
      const res = await apiFetch("/api/wave/prepare-offline", {
        method: "POST",
        body: JSON.stringify({ mood: state.waveMood, count: 20, replace_all: false }),
      });
      await loadPlaylists();
      txt.textContent = `Пул «My Wave Offline» (${res.total_count} треков): скачивание аудио и текстов...`;

      if (wavePrepPoll) clearInterval(wavePrepPoll);
      wavePrepPoll = setInterval(async () => {
        try {
          const st = await apiFetch("/api/sync/prepare/status");
          if (st.message) txt.textContent = st.message;
          bar.style.width = `${Math.max(5, Math.min(100, st.percent || 0))}%`;
          if (!st.active) {
            clearInterval(wavePrepPoll);
            wavePrepPoll = null;
            btn.disabled = false;
            showToast("Офлайн-волна (20 треков) готова к синхронизации на Android.");
            setTimeout(() => box.classList.add("hidden"), 3000);
          }
        } catch {}
      }, 800);
    } catch (err) {
      btn.disabled = false;
      box.classList.add("hidden");
      showToast(err.message);
    }
  });

  // --- Media Session API (управление с медиа-клавиш, наушников, Windows SMTC) ---
  function updateDesktopMediaSession(track) {
    if (!("mediaSession" in navigator) || !track) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title || "Pulse",
        artist: track.artist || "",
        album: state.waveActive ? "Моя волна" : "Pulse",
        artwork: track.thumbnail
          ? [{ src: track.thumbnail, sizes: "512x512", type: "image/jpeg" }]
          : [],
      });
      navigator.mediaSession.setActionHandler("play", () => audio.play().catch(() => {}));
      navigator.mediaSession.setActionHandler("pause", () => audio.pause());
      navigator.mediaSession.setActionHandler("previoustrack", () => playPrev());
      navigator.mediaSession.setActionHandler("nexttrack", () => playNext(false));
      navigator.mediaSession.setActionHandler("seekto", (details) => {
        if (details && Number.isFinite(details.seekTime)) {
          audio.currentTime = Math.max(0, details.seekTime);
          updateMediaPositionState();
        }
      });
    } catch {}
  }

  function updateMediaPositionState() {
    if (!("mediaSession" in navigator) || typeof navigator.mediaSession.setPositionState !== "function") return;
    const dur = Number.isFinite(audio.duration) ? audio.duration : (getCurrentTrack()?.duration || 0);
    if (dur > 0 && audio.currentTime <= dur) {
      try {
        navigator.mediaSession.setPositionState({
          duration: dur,
          playbackRate: audio.playbackRate || 1.0,
          position: Math.max(0, audio.currentTime),
        });
      } catch {}
    }
  }

  audio.addEventListener("playing", () => {
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
    updateMediaPositionState();
  });
  audio.addEventListener("pause", () => {
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
    updateMediaPositionState();
  });
  audio.addEventListener("timeupdate", () => {
    if (Math.floor(audio.currentTime) % 2 === 0) updateMediaPositionState();
  });

  // --- Эквалайзер и настройки звука (Crossfade + Loudness Normalization) ---
  function initAudioEngineControls() {
    const cfInput = document.getElementById("set-crossfade");
    const cfVal = document.getElementById("set-crossfade-val");
    const normCheck = document.getElementById("set-normalize");
    const eqPop = document.getElementById("eq-popover");
    const eqBtn = document.getElementById("btn-player-eq");
    const eqBandsEl = document.getElementById("eq-bands");

    if (cfInput && cfVal) {
      cfInput.value = String(audio.settings.crossfadeSec);
      cfVal.textContent = `${audio.settings.crossfadeSec.toFixed(1)} с`;
      cfInput.addEventListener("input", () => {
        const sec = parseFloat(cfInput.value) || 0;
        cfVal.textContent = `${sec.toFixed(1)} с`;
        audio.setCrossfade(sec);
      });
    }
    if (normCheck) {
      normCheck.checked = Boolean(audio.settings.normalize);
      normCheck.addEventListener("change", () => {
        audio.setNormalization(normCheck.checked);
        showToast(normCheck.checked ? "Автовыравнивание громкости включено" : "Автовыравнивание громкости выключено");
      });
    }

    const karaokeSelect = document.getElementById("set-karaoke-style");
    applyKaraokeStyle(getKaraokeStyle());
    if (karaokeSelect) {
      karaokeSelect.addEventListener("change", () => {
        applyKaraokeStyle(karaokeSelect.value);
        showToast(`Стиль караоке: ${karaokeSelect.options[karaokeSelect.selectedIndex].text}`);
      });
    }

    const duckChk = document.getElementById("set-ducking");
    if (duckChk) {
      duckChk.addEventListener("change", async () => {
        try {
          state.settings = await apiFetch("/api/settings", {
            method: "PUT",
            body: JSON.stringify({
              audio_ducking: duckChk.checked ? "1" : "0",
              ducking_apps: (document.getElementById("set-ducking-apps")?.value || "").trim(),
            }),
          });
          showToast(duckChk.checked ? "Audio Ducking (Discord / игры) включён" : "Audio Ducking выключен");
        } catch (err) {
          showToast(err.message);
        }
      });
    }

    const speedInput = document.getElementById("eq-speed");
    const speedVal = document.getElementById("eq-speed-val");
    const speedReset = document.getElementById("btn-eq-speed-reset");
    const reverbInput = document.getElementById("eq-reverb");
    const reverbVal = document.getElementById("eq-reverb-val");

    function syncSpeedReverbUI() {
      if (speedInput && speedVal) {
        speedInput.value = audio.settings.playbackRate.toFixed(2);
        speedVal.textContent = `${audio.settings.playbackRate.toFixed(2)}x`;
      }
      if (reverbInput && reverbVal) {
        reverbInput.value = String(audio.settings.reverbPercent);
        reverbVal.textContent = `${audio.settings.reverbPercent}%`;
      }
    }
    syncSpeedReverbUI();

    if (speedInput) {
      speedInput.addEventListener("input", () => {
        const rate = parseFloat(speedInput.value) || 1.0;
        audio.setPlaybackRate(rate);
        syncSpeedReverbUI();
        updateMediaPositionState();
      });
    }
    if (speedReset) {
      speedReset.addEventListener("click", () => {
        audio.setPlaybackRate(1.0);
        syncSpeedReverbUI();
        updateMediaPositionState();
      });
    }
    if (reverbInput) {
      reverbInput.addEventListener("input", () => {
        audio.setReverb(parseInt(reverbInput.value, 10) || 0);
        syncSpeedReverbUI();
      });
    }

    function syncEqUI() {
      document.querySelectorAll("#eq-presets .eq-preset-btn").forEach((b) => {
        b.classList.toggle("is-active", b.dataset.preset === audio.settings.eqPreset);
      });
      eqBandsEl.querySelectorAll(".eq-slider").forEach((sl, idx) => {
        const val = audio.settings.eqGains[idx] || 0;
        sl.value = String(val);
        const lbl = sl.closest(".eq-band")?.querySelector(".eq-val");
        if (lbl) lbl.textContent = `${val > 0 ? "+" : ""}${val.toFixed(0)} дБ`;
      });
    }

    if (eqBandsEl && window.PULSE_EQ_BANDS) {
      eqBandsEl.innerHTML = "";
      window.PULSE_EQ_BANDS.forEach((band, idx) => {
        const val = audio.settings.eqGains[idx] || 0;
        const col = document.createElement("div");
        col.className = "eq-band";
        col.innerHTML = `
          <span class="eq-val">${val > 0 ? "+" : ""}${val.toFixed(0)} дБ</span>
          <div class="eq-slider-wrap">
            <input class="eq-slider" type="range" min="-12" max="12" step="0.5" value="${val}" orient="vertical" />
          </div>
          <span class="eq-freq">${band.label}</span>
        `;
        const slider = col.querySelector(".eq-slider");
        slider.addEventListener("input", () => {
          const db = parseFloat(slider.value) || 0;
          audio.setBandGain(idx, db);
          col.querySelector(".eq-val").textContent = `${db > 0 ? "+" : ""}${db.toFixed(0)} дБ`;
          document.querySelectorAll("#eq-presets .eq-preset-btn").forEach((b) => b.classList.remove("is-active"));
        });
        eqBandsEl.appendChild(col);
      });

      document.querySelectorAll("#eq-presets .eq-preset-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          audio.applyPreset(btn.dataset.preset);
          syncEqUI();
        });
      });
      syncEqUI();
    }

    if (eqBtn && eqPop) {
      eqBtn.addEventListener("click", () => {
        const open = eqPop.classList.toggle("hidden");
        eqBtn.classList.toggle("is-active", !open);
      });
      document.getElementById("btn-close-eq").addEventListener("click", () => {
        eqPop.classList.add("hidden");
        eqBtn.classList.remove("is-active");
      });
    }
  }

  // --- SSE-шина системных команд Windows (глобальные хоткеи и системный трей) ---
  function connectSystemCommandsSSE() {
    if (typeof EventSource === "undefined") return;
    try {
      const es = new EventSource(`/api/system/commands?token=${encodeURIComponent(PULSE_TOKEN)}`);
      es.onmessage = (ev) => {
        let payload = null;
        try { payload = JSON.parse(ev.data); } catch { return; }
        const cmd = payload && payload.cmd;
        if (cmd === "play_pause") {
          if (!getCurrentTrack()) {
            if (state.queue.length > 0) playAtIndex(0);
            else fetchNextWaveBatch({ resetQueue: true });
          } else if (audio.paused) {
            audio.play().catch(() => {});
          } else {
            audio.pause();
          }
        } else if (cmd === "next") {
          playNext(false);
        } else if (cmd === "prev") {
          playPrev();
        } else if (cmd === "like") {
          const tr = getCurrentTrack();
          if (tr) {
            const next = state.reactions[tr.id] === 1 ? 0 : 1;
            setTrackReaction(tr, next);
          }
        } else if (cmd === "duck_on") {
          audio.setDucking(true);
        } else if (cmd === "duck_off") {
          audio.setDucking(false);
        }
      };
    } catch {}
  }

  // --- Монохромный аудио-визуализатор (AnalyserNode), Таймер сна, Импорт, Перевод караоке, Discord RPC, Мини-окно ---
  function initExtraDesktopFeatures() {
    // 1. Визуализатор спектра на экране «Моя волна» (строгий монохром)
    const canvas = document.getElementById("wave-visualizer");
    if (canvas && canvas.getContext) {
      const ctx = canvas.getContext("2d");
      const barsCount = 40;
      const accentColor = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#e5e5e5";
      const mutedColor = getComputedStyle(document.documentElement).getPropertyValue("--border").trim() || "#2a2a2a";

      function drawVisualizer() {
        const w = canvas.width;
        const h = canvas.height;
        ctx.clearRect(0, 0, w, h);
        const data = !audio.paused ? audio.getFrequencyData() : null;
        const gap = 3;
        const barW = Math.max(2, Math.floor((w - gap * (barsCount - 1)) / barsCount));
        const totalW = barsCount * barW + (barsCount - 1) * gap;
        const startX = Math.floor((w - totalW) / 2);

        for (let i = 0; i < barsCount; i++) {
          const val = data ? (data[i] || 0) / 255 : 0;
          const barH = Math.max(2, Math.round(val * (h - 2)));
          const x = startX + i * (barW + gap);
          const y = Math.floor((h - barH) / 2);
          ctx.fillStyle = val > 0.08 ? accentColor : mutedColor;
          ctx.fillRect(x, y, barW, barH);
        }
        requestAnimationFrame(drawVisualizer);
      }
      requestAnimationFrame(drawVisualizer);
    }

    // 2. Статистика вкусов в «Моей волне»
    apiFetch("/api/stats/taste")
      .then((st) => {
        const el = document.getElementById("wave-taste-hint");
        if (!el || !st) return;
        const parts = [];
        if (st.playlist_tracks) parts.push(`треков в плейлистах: ${st.playlist_tracks}`);
        if (st.likes) parts.push(`лайков: ${st.likes}`);
        if (st.total_plays) parts.push(`прослушиваний: ${st.total_plays}`);
        if (st.top_artists && st.top_artists.length) {
          parts.push(`топ: ${st.top_artists.slice(0, 3).join(", ")}`);
        }
        if (parts.length) el.textContent = parts.join(" · ");
      })
      .catch(() => {});

    // 3. Импорт плейлиста по ссылке YouTube / SoundCloud
    const importBtn = document.getElementById("btn-import-playlist");
    const importInput = document.getElementById("import-playlist-url");
    if (importBtn && importInput) {
      importBtn.addEventListener("click", async () => {
        const url = importInput.value.trim();
        if (!url) {
          showToast("Вставьте ссылку на плейлист YouTube или SoundCloud.");
          return;
        }
        importBtn.disabled = true;
        importBtn.textContent = "Импорт...";
        try {
          const res = await apiFetch("/api/playlists/import", {
            method: "POST",
            body: JSON.stringify({ url }),
          });
          importInput.value = "";
          await loadPlaylists();
          if (res.playlist && res.playlist.id) {
            await openPlaylist(res.playlist.id);
          }
          showToast(`Импортировано ${res.added_count} треков в «${res.playlist.name}»`);
        } catch (err) {
          showToast(err.message);
        } finally {
          importBtn.disabled = false;
          importBtn.textContent = "Импорт по ссылке";
        }
      });
    }

    // 4. Перевод текста песни в караоке через локальную Ollama
    const trBtn = document.getElementById("btn-lyrics-translate");
    let trActive = false;
    if (trBtn) {
      trBtn.addEventListener("click", async () => {
        const lineNodes = Array.from(document.querySelectorAll("#lyrics-lines .lyric-line"));
        if (!lineNodes.length) {
          showToast("Перевод доступен для синхронизированного караоке.");
          return;
        }
        const existing = document.querySelectorAll("#lyrics-lines .lyric-tr");
        if (existing.length) {
          trActive = !trActive;
          existing.forEach((el) => el.classList.toggle("hidden", !trActive));
          trBtn.classList.toggle("is-active", trActive);
          return;
        }
        trBtn.disabled = true;
        showToast("Перевод текста через Ollama...");
        try {
          const texts = state.lyricsLines.map((l) => l.text);
          const res = await apiFetch("/api/lyrics/translate", {
            method: "POST",
            body: JSON.stringify({ lines: texts }),
          });
          const translations = res.translations || [];
          lineNodes.forEach((node, idx) => {
            const trText = (translations[idx] || "").trim();
            if (!trText) return;
            const span = document.createElement("span");
            span.className = "lyric-tr";
            span.textContent = trText;
            node.appendChild(span);
          });
          trActive = true;
          trBtn.classList.add("is-active");
          showToast("Перевод добавлен.");
        } catch (err) {
          showToast(err.message);
        } finally {
          trBtn.disabled = false;
        }
      });
    }

    // 5. Таймер сна (Выкл -> 15 -> 30 -> 60 мин + плавное затухание за 5с)
    const sleepBtn = document.getElementById("btn-sleep-timer");
    const sleepLbl = document.getElementById("sleep-timer-label");
    const SLEEP_STEPS = [0, 15, 30, 60];
    let sleepIdx = 0;
    let sleepEndAt = 0;
    let sleepTick = null;

    function clearSleepTimer() {
      if (sleepTick) { clearInterval(sleepTick); sleepTick = null; }
      sleepIdx = 0;
      sleepEndAt = 0;
      if (sleepLbl) { sleepLbl.textContent = ""; sleepLbl.classList.add("hidden"); }
      if (sleepBtn) sleepBtn.classList.remove("is-active");
    }

    if (sleepBtn) {
      sleepBtn.addEventListener("click", () => {
        sleepIdx = (sleepIdx + 1) % SLEEP_STEPS.length;
        const mins = SLEEP_STEPS[sleepIdx];
        if (sleepTick) { clearInterval(sleepTick); sleepTick = null; }
        if (!mins) {
          clearSleepTimer();
          showToast("Таймер сна выключен.");
          return;
        }
        sleepEndAt = Date.now() + mins * 60 * 1000;
        sleepBtn.classList.add("is-active");
        sleepLbl.classList.remove("hidden");
        sleepLbl.textContent = `${mins}м`;
        showToast(`Таймер сна: ${mins} мин`);

        sleepTick = setInterval(() => {
          const remMs = sleepEndAt - Date.now();
          if (remMs <= 0) {
            const origVol = audio.volume;
            audio.pause();
            audio.volume = origVol;
            clearSleepTimer();
            showToast("Таймер сна: воспроизведение остановлено.");
            return;
          }
          if (remMs <= 5000) {
            audio.volume = Math.max(0.05, (remMs / 5000) * parseFloat(volumeBar.value || "0.8"));
          }
          const remMin = Math.ceil(remMs / 60000);
          sleepLbl.textContent = `${remMin}м`;
        }, 1000);
      });
    }

    // 6. Мини-плеер поверх окон (Always on Top)
    const miniBtn = document.getElementById("btn-mini-mode");
    if (miniBtn) {
      miniBtn.addEventListener("click", async () => {
        try {
          const res = await apiFetch("/api/system/window-mode", {
            method: "POST",
            body: JSON.stringify({}),
          });
          document.body.classList.toggle("is-mini-mode", Boolean(res.mini));
          miniBtn.classList.toggle("is-active", Boolean(res.mini));
        } catch (err) {
          showToast(err.message);
        }
      });
    }

    // 7. Discord Rich Presence (отправка статуса при старте/паузе/смене трека)
    function pushDiscordPresence(playing) {
      const tr = getCurrentTrack();
      fetch("/api/system/now-playing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          tr
            ? {
                title: tr.title,
                artist: tr.artist,
                duration: Number.isFinite(audio.duration) ? Math.round(audio.duration) : (tr.duration || 0),
                position: audio.currentTime || 0,
                playing: Boolean(playing),
                thumbnail: tr.thumbnail || "",
              }
            : { title: "", artist: "", playing: false }
        ),
      }).catch(() => {});
    }
    audio.addEventListener("playing", () => pushDiscordPresence(true));
    audio.addEventListener("pause", () => pushDiscordPresence(false));

    const rpcChk = document.getElementById("set-discord-rpc");
    if (rpcChk) {
      rpcChk.addEventListener("change", async () => {
        try {
          state.settings = await apiFetch("/api/settings", {
            method: "PUT",
            body: JSON.stringify({ discord_rpc: rpcChk.checked ? "1" : "0" }),
          });
          showToast(rpcChk.checked ? "Discord Rich Presence включён" : "Discord Rich Presence выключен");
          if (rpcChk.checked && !audio.paused) pushDiscordPresence(true);
        } catch (err) {
          showToast(err.message);
        }
      });
    }

    // 8. Режим «Минус / Караоке» (Vocal Remover)
    const vrChk = document.getElementById("eq-vocal-remover");
    if (vrChk) {
      vrChk.checked = Boolean(audio.settings.vocalRemover);
      vrChk.addEventListener("change", () => {
        audio.setVocalRemover(vrChk.checked);
        showToast(vrChk.checked ? "Режим «Минус» включён (вокал приглушён)" : "Режим «Минус» выключен");
      });
    }

    // 9. Умное продолжение очереди (Auto-Radio)
    const AUTO_RADIO_KEY = "pulse_auto_radio";
    let autoRadioEnabled = localStorage.getItem(AUTO_RADIO_KEY) !== "0";
    let autoRadioBusy = false;
    const autoRadioBtn = document.getElementById("btn-auto-radio");
    if (autoRadioBtn) {
      autoRadioBtn.classList.toggle("is-active", autoRadioEnabled);
      autoRadioBtn.addEventListener("click", () => {
        autoRadioEnabled = !autoRadioEnabled;
        localStorage.setItem(AUTO_RADIO_KEY, autoRadioEnabled ? "1" : "0");
        autoRadioBtn.classList.toggle("is-active", autoRadioEnabled);
        showToast(autoRadioEnabled ? "Auto-Radio включено" : "Auto-Radio выключено");
      });
    }

    window.__pulseAutoRadioNext = async (crossfade = false) => {
      if (!autoRadioEnabled || autoRadioBusy) {
        setPlayButtonState("paused");
        return;
      }
      const cur = getCurrentTrack();
      if (!cur) {
        setPlayButtonState("paused");
        return;
      }
      autoRadioBusy = true;
      try {
        const res = await apiFetch("/api/radio/auto", {
          method: "POST",
          body: JSON.stringify({
            title: cur.title,
            artist: cur.artist,
            exclude_ids: state.queue.map((t) => t.id),
          }),
        });
        const fresh = res.tracks || [];
        if (fresh.length) {
          const nextIdx = state.queue.length;
          state.queue.push(...fresh);
          renderQueue();
          showToast(`Auto-Radio: добавлено ${fresh.length} похожих треков`);
          playAtIndex(nextIdx, { crossfade });
        } else {
          setPlayButtonState("paused");
        }
      } catch {
        setPlayButtonState("paused");
      } finally {
        autoRadioBusy = false;
      }
    };

    // 10. Вкладка «Итоги / Твой вайб»
    let lastStatsTopTracks = [];
    async function loadStatsTab() {
      try {
        const st = await apiFetch("/api/stats/taste");
        document.getElementById("stat-minutes").textContent = String(st.total_minutes || 0);
        document.getElementById("stat-plays").textContent = String(st.total_plays || 0);
        document.getElementById("stat-likes").textContent = String(st.likes || 0);
        document.getElementById("stat-pl-tracks").textContent = String(st.playlist_tracks || 0);

        const artWrap = document.getElementById("stat-top-artists");
        artWrap.innerHTML = "";
        const artists = st.top_artists_detail || [];
        if (!artists.length) {
          artWrap.innerHTML = `<span class="field-hint">Послушайте и лайкните несколько треков — здесь появится ваш топ.</span>`;
        } else {
          artists.forEach((a) => {
            const chip = document.createElement("button");
            chip.className = "preset-btn";
            chip.textContent = `${a.artist} (${a.plays || 0})`;
            chip.addEventListener("click", () => {
              document.getElementById("ai-prompt").value = `по типу ${a.artist}`;
              switchTab("ai");
              runAiGenerate(false);
            });
            artWrap.appendChild(chip);
          });
        }

        const trWrap = document.getElementById("stat-top-tracks");
        trWrap.innerHTML = "";
        lastStatsTopTracks = st.top_tracks || [];
        if (!lastStatsTopTracks.length) {
          trWrap.innerHTML = `<div class="empty-state">Пока нет истории прослушиваний.</div>`;
        } else {
          trWrap.appendChild(createTrackTableHeader());
          lastStatsTopTracks.forEach((tr) => trWrap.appendChild(createTrackRow(tr)));
        }
      } catch (err) {
        showToast(err.message);
      }
    }
    window.__pulseLoadStats = loadStatsTab;

    document.getElementById("btn-stats-refresh")?.addEventListener("click", loadStatsTab);
    document.getElementById("btn-stats-make-playlist")?.addEventListener("click", async () => {
      if (!lastStatsTopTracks.length) {
        showToast("Сначала накопите историю прослушиваний или лайков.");
        return;
      }
      try {
        const res = await apiFetch("/api/playlists/from-tracks", {
          method: "POST",
          body: JSON.stringify({ name: "Мои главные хиты", tracks: lastStatsTopTracks }),
        });
        await loadPlaylists();
        if (res.playlist && res.playlist.id) {
          switchTab("playlists");
          await openPlaylist(res.playlist.id);
        }
        showToast(`Создан плейлист «Мои главные хиты» (${lastStatsTopTracks.length} треков)`);
      } catch (err) {
        showToast(err.message);
      }
    });

    // 11. Полноэкранный Zen / Karaoke режим
    const zenOverlay = document.getElementById("zen-overlay");
    const zenLyricsBox = document.getElementById("zen-lyrics");
    const zenScroll = document.getElementById("zen-scroll");
    const zenCanvas = document.getElementById("zen-visualizer");
    let zenOpen = false;

    function getHighResCover(tr) {
      if (!tr) return "";
      const raw = tr.thumbnail || "";
      if (raw.includes("googleusercontent.com")) {
        return raw.replace(/=w\d+-h\d+/g, "=w1000-h1000");
      }
      if (raw.includes("sndcdn.com")) {
        return raw.replace(/-(?:large|t200x200|t300x300)\./g, "-t500x500.");
      }
      const ytMatch = (tr.id || "").match(/^youtube:([a-zA-Z0-9_-]{11})$/) || raw.match(/\/vi\/([a-zA-Z0-9_-]{11})\//);
      if (ytMatch) {
        return `https://i.ytimg.com/vi/${ytMatch[1]}/maxresdefault.jpg`;
      }
      return raw;
    }

    function syncZenContent() {
      const tr = getCurrentTrack();
      const cov = document.getElementById("zen-cover");
      document.getElementById("zen-title").textContent = tr ? tr.title : "Нет активного трека";
      document.getElementById("zen-artist").textContent = tr ? tr.artist : "";
      if (cov) {
        const hiRes = getHighResCover(tr);
        const fallback = (tr && tr.thumbnail) || "";
        if (hiRes) {
          cov.onload = () => {
            // YouTube возвращает заглушку 120x90, если у видео нет maxresdefault — откатываемся на sddefault / оригинал
            if (cov.naturalWidth <= 120 && cov.src.includes("maxresdefault.jpg")) {
              cov.src = cov.src.replace("maxresdefault.jpg", "sddefault.jpg");
            } else if (cov.naturalWidth <= 120 && fallback && cov.src !== fallback) {
              cov.src = fallback;
            }
          };
          cov.onerror = () => {
            if (cov.src.includes("maxresdefault.jpg")) {
              cov.src = cov.src.replace("maxresdefault.jpg", "sddefault.jpg");
            } else if (fallback && cov.src !== fallback) {
              cov.src = fallback;
            }
          };
          cov.src = hiRes;
          cov.classList.remove("hidden");
        } else {
          cov.classList.add("hidden");
        }
      }
      const playBtn = document.getElementById("zen-play");
      if (playBtn) playBtn.innerHTML = audio.paused ? ICON_PLAY : ICON_PAUSE;

      zenLyricsBox.dataset.style = getKaraokeStyle();
      zenLyricsBox.innerHTML = "";
      if (state.lyricsSynced && state.lyricsLines.length) {
        let lastS = "";
        state.lyricsLines.forEach((line, idx) => {
          const s = (line.singer || "").trim();
          if (s && s !== lastS) {
            const tag = document.createElement("div");
            tag.className = "lyric-singer";
            tag.textContent = s;
            zenLyricsBox.appendChild(tag);
          }
          lastS = s;
          const b = document.createElement("button");
          b.type = "button";
          b.className = `lyric-line${idx === state.activeLyricIndex ? " is-active" : idx < state.activeLyricIndex ? " is-past" : ""}`;
          b.textContent = line.text;
          b.addEventListener("click", () => {
            audio.currentTime = Math.max(0, line.time - state.lyricsOffsetSec);
            if (audio.paused) audio.play().catch(() => {});
          });
          zenLyricsBox.appendChild(b);
        });
      } else {
        zenLyricsBox.innerHTML = `<div class="empty-state">Откройте текст/караоке трека, чтобы видеть строки в Zen-режиме.</div>`;
      }
    }

    function setZenOpen(open) {
      zenOpen = Boolean(open);
      zenOverlay.classList.toggle("hidden", !zenOpen);
      document.getElementById("btn-zen-mode")?.classList.toggle("is-active", zenOpen);
      if (zenOpen) {
        if (!state.lyricsLines.length && getCurrentTrack()) {
          fetchLyricsForCurrentTrack({ refresh: false }).then(() => {
            syncZenContent();
            if (state.activeLyricIndex >= 0) window.__pulseSyncZenLyric(state.activeLyricIndex, true);
          }).catch(() => {});
        }
        syncZenContent();
        if (state.activeLyricIndex >= 0) {
          requestAnimationFrame(() => window.__pulseSyncZenLyric(state.activeLyricIndex, true));
        }
      }
    }

    window.__pulseSyncZenLyric = (newIndex, forceScroll) => {
      if (!zenOpen) return;
      const nodes = zenLyricsBox.querySelectorAll(".lyric-line");
      if (!nodes.length) {
        if (state.lyricsLines.length) syncZenContent();
        return;
      }
      nodes.forEach((n, i) => {
        n.classList.toggle("is-active", i === newIndex);
        n.classList.toggle("is-past", i < newIndex);
      });
      if (newIndex >= 0 && nodes[newIndex]) {
        smoothCenterScroll(zenScroll, nodes[newIndex]);
      }
    };

    document.getElementById("btn-zen-mode")?.addEventListener("click", () => setZenOpen(!zenOpen));
    document.getElementById("btn-zen-close")?.addEventListener("click", () => setZenOpen(false));
    document.getElementById("zen-prev")?.addEventListener("click", playPrev);
    document.getElementById("zen-next")?.addEventListener("click", () => playNext(false));
    document.getElementById("zen-play")?.addEventListener("click", () => {
      if (audio.paused) audio.play().catch(() => {});
      else audio.pause();
    });
    audio.addEventListener("playing", () => { if (zenOpen) syncZenContent(); });
    audio.addEventListener("pause", () => {
      const b = document.getElementById("zen-play");
      if (b) b.innerHTML = ICON_PLAY;
    });

    if (zenCanvas && zenCanvas.getContext) {
      const zCtx = zenCanvas.getContext("2d");
      const acc = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#e5e5e5";
      const mut = getComputedStyle(document.documentElement).getPropertyValue("--border").trim() || "#2a2a2a";
      function drawZenViz() {
        if (zenOpen) {
          const w = zenCanvas.width;
          const h = zenCanvas.height;
          zCtx.clearRect(0, 0, w, h);
          const data = !audio.paused ? audio.getFrequencyData() : null;
          const n = 36;
          const gap = 3;
          const bw = Math.max(2, Math.floor((w - gap * (n - 1)) / n));
          const sx = Math.floor((w - (n * bw + (n - 1) * gap)) / 2);
          for (let i = 0; i < n; i++) {
            const v = data ? (data[i] || 0) / 255 : 0;
            const bh = Math.max(2, Math.round(v * (h - 2)));
            zCtx.fillStyle = v > 0.08 ? acc : mut;
            zCtx.fillRect(sx + i * (bw + gap), Math.floor((h - bh) / 2), bw, bh);
          }
        }
        requestAnimationFrame(drawZenViz);
      }
      requestAnimationFrame(drawZenViz);
    }

    // 12. Карточка цитаты (PNG 1080x1080 для Discord / Telegram)
    document.getElementById("btn-lyrics-quote")?.addEventListener("click", async () => {
      const tr = getCurrentTrack();
      if (!tr) return;
      let quoteText = "";
      if (state.lyricsSynced && state.lyricsLines.length) {
        const idx = Math.max(0, state.activeLyricIndex);
        quoteText = state.lyricsLines
          .slice(idx, idx + 2)
          .map((l) => l.text)
          .join("\n");
      } else {
        const plain = document.getElementById("lyrics-text").textContent || "";
        quoteText = plain
          .split("\n")
          .map((s) => s.trim())
          .filter((s) => s && !s.startsWith("["))
          .slice(0, 2)
          .join("\n");
      }
      if (!quoteText) {
        showToast("Нет текста для карточки цитаты.");
        return;
      }

      const c = document.createElement("canvas");
      c.width = 1080;
      c.height = 1080;
      const g = c.getContext("2d");
      g.fillStyle = "#0b0b0b";
      g.fillRect(0, 0, 1080, 1080);
      g.strokeStyle = "#2a2a2a";
      g.lineWidth = 4;
      g.strokeRect(48, 48, 984, 984);

      // Заголовок трека
      g.fillStyle = "#ececec";
      g.font = "600 36px Manrope, Segoe UI, sans-serif";
      g.fillText(tr.title.slice(0, 42), 96, 150);
      g.fillStyle = "#8a8a8a";
      g.font = "400 28px Manrope, Segoe UI, sans-serif";
      g.fillText(tr.artist.slice(0, 48), 96, 198);

      // Цитата с переносом строк
      g.fillStyle = "#ececec";
      g.font = "600 54px Manrope, Segoe UI, sans-serif";
      const words = quoteText.replace(/\n/g, " / ").split(" ");
      let line = "";
      let y = 410;
      for (const w of words) {
        const test = line ? `${line} ${w}` : w;
        if (g.measureText(test).width > 888 && line) {
          g.fillText(line, 96, y);
          line = w;
          y += 74;
        } else {
          line = test;
        }
      }
      if (line) g.fillText(line, 96, y);

      // Футер Pulse
      g.fillStyle = "#2a2a2a";
      g.fillRect(96, 920, 888, 2);
      g.fillStyle = "#8a8a8a";
      g.font = "600 26px Manrope, Segoe UI, sans-serif";
      g.fillText("Pulse", 96, 976);

      c.toBlob(async (blob) => {
        if (!blob) return;
        let copied = false;
        try {
          if (navigator.clipboard && window.ClipboardItem) {
            await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
            copied = true;
          }
        } catch {}
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `pulse-quote-${Date.now()}.png`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        showToast(copied ? "Карточка скопирована в буфер и сохранена!" : "Карточка цитаты сохранена (PNG)!");
      }, "image/png");
    });

    // 13. Command Palette (Ctrl + K)
    const cmdOverlay = document.getElementById("cmd-overlay");
    const cmdInput = document.getElementById("cmd-input");
    const cmdList = document.getElementById("cmd-list");
    let cmdItems = [];
    let cmdSelected = 0;

    function buildCmdItems(q) {
      const query = (q || "").trim().toLowerCase();
      const base = [
        { label: "Запустить «Мою волну»", hint: "Поток", run: () => { switchTab("wave"); fetchNextWaveBatch({ resetQueue: true }); } },
        { label: "Открыть Zen-режим (Караоке на весь экран)", hint: "F", run: () => setZenOpen(true) },
        { label: "Открыть «Итоги / Твой вайб»", hint: "Статистика", run: () => switchTab("stats") },
        { label: "Переключить режим «Минус / Убрать вокал»", hint: "Звук", run: () => { audio.setVocalRemover(!audio.settings.vocalRemover); if (vrChk) vrChk.checked = audio.settings.vocalRemover; showToast(audio.settings.vocalRemover ? "Минус включён" : "Минус выключен"); } },
        { label: "Эквалайзер: Bass Boost", hint: "Пресет", run: () => { audio.applyPreset("bass"); showToast("EQ: Bass Boost"); } },
        { label: "Эквалайзер: Flat", hint: "Пресет", run: () => { audio.applyPreset("flat"); showToast("EQ: Flat"); } },
        { label: "Эквалайзер: Vocal", hint: "Пресет", run: () => { audio.applyPreset("vocal"); showToast("EQ: Vocal"); } },
        ...state.playlists.map((pl) => ({
          label: `Плейлист: ${pl.name}`,
          hint: `${pl.track_count} тр.`,
          run: () => { switchTab("playlists"); openPlaylist(pl.id); },
        })),
      ];
      let filtered = query ? base.filter((i) => i.label.toLowerCase().includes(query)) : base;
      if (query.length >= 2) {
        filtered.unshift({
          label: `Найти треки: «${q.trim()}»`,
          hint: "Поиск",
          run: () => {
            switchTab("search");
            document.getElementById("search-input").value = q.trim();
            runSearch(false);
          },
        });
      }
      return filtered.slice(0, 10);
    }

    function renderCmdList() {
      cmdList.innerHTML = "";
      cmdItems.forEach((it, idx) => {
        const b = document.createElement("button");
        b.className = `cmd-item${idx === cmdSelected ? " is-selected" : ""}`;
        b.innerHTML = `<span>${escapeHtml(it.label)}</span><span class="cmd-item-hint">${escapeHtml(it.hint)}</span>`;
        b.addEventListener("click", () => {
          closeCmd();
          it.run();
        });
        cmdList.appendChild(b);
      });
    }

    function openCmd() {
      cmdOverlay.classList.remove("hidden");
      cmdInput.value = "";
      cmdSelected = 0;
      cmdItems = buildCmdItems("");
      renderCmdList();
      cmdInput.focus();
    }

    function closeCmd() {
      cmdOverlay.classList.add("hidden");
    }

    cmdInput?.addEventListener("input", () => {
      cmdSelected = 0;
      cmdItems = buildCmdItems(cmdInput.value);
      renderCmdList();
    });
    cmdInput?.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        cmdSelected = Math.min(cmdItems.length - 1, cmdSelected + 1);
        renderCmdList();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        cmdSelected = Math.max(0, cmdSelected - 1);
        renderCmdList();
      } else if (e.key === "Enter" && cmdItems[cmdSelected]) {
        e.preventDefault();
        const item = cmdItems[cmdSelected];
        closeCmd();
        item.run();
      } else if (e.key === "Escape") {
        closeCmd();
      }
    });
    cmdOverlay?.addEventListener("click", (e) => {
      if (e.target === cmdOverlay) closeCmd();
    });

    document.getElementById("btn-install-gpu-karaoke")?.addEventListener("click", async () => {
      try {
        const res = await apiFetch("/api/system/install-gpu-karaoke", { method: "POST" });
        if (res && res.started) {
          showToast("Запущено окно установки PyTorch CUDA + Whisper.");
        } else if (res && res.message) {
          showToast(res.message);
        }
      } catch (err) {
        showToast(err.message);
      }
    });

    apiFetch("/api/system/gpu-karaoke-status")
      .then((st) => {
        const badge = document.getElementById("gpu-karaoke-badge");
        const btn = document.getElementById("btn-install-gpu-karaoke");
        const hint = document.getElementById("gpu-karaoke-hint");
        const frozenNote = document.getElementById("gpu-karaoke-frozen-note");
        const isEn = window.PulseI18n && window.PulseI18n.getLang() === "en";
        const gpuLabel = st.gpu_name && st.gpu_name !== "Unknown GPU" ? st.gpu_name : "";
        const releasesUrl = st.releases_url || "https://github.com/gavasikk667/pulse-ai-player/releases/latest";

        if (st.is_frozen) {
          if (btn) btn.classList.add("hidden");
          if (hint) hint.classList.add("hidden");
          if (frozenNote) {
            frozenNote.classList.remove("hidden");
            if (isEn) {
              frozenNote.innerHTML =
                `Local GPU AI karaoke is available in the full version (Pulse-Windows.zip). In this portable EXE, timestamps are loaded from Community Hub and LRCLIB. ` +
                `<a href="${escapeHtml(releasesUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--text);text-decoration:underline;">Releases page</a>`;
            }
          }
          if (badge) {
            badge.textContent = gpuLabel
              ? `${isEn ? "Portable EXE" : "Портативный EXE"} · ${gpuLabel}`
              : (isEn ? "Portable EXE" : "Портативный EXE");
          }
        } else if (badge) {
          if (st.installed && st.weights_ready) {
            badge.textContent = gpuLabel
              ? `${isEn ? "Installed" : "Установлено"} · ${gpuLabel}`
              : (isEn ? "Installed" : "Установлено");
            if (btn) btn.textContent = isEn ? "Reinstall / Update" : "Переустановить / обновить";
          } else {
            badge.textContent = gpuLabel
              ? `${isEn ? "Not installed" : "Не установлено"} · ${gpuLabel}`
              : (isEn ? "Not installed" : "Не установлено");
          }
        }

        // Первый запуск: если CUDA + Whisper ещё не установлены и пользователь не закрывал подсказку
        if (!st.prompt_seen && !(st.installed && st.weights_ready)) {
          const modal = document.getElementById("gpu-onboarding-modal");
          const titleEl = document.getElementById("gpu-modal-title");
          const nameEl = document.getElementById("gpu-modal-name");
          const vramEl = document.getElementById("gpu-modal-vram");
          const descEl = document.getElementById("gpu-modal-desc");
          const laterBtn = document.getElementById("btn-gpu-modal-later");
          const actionBtn = document.getElementById("btn-gpu-modal-action");
          const closeBtn = document.getElementById("btn-gpu-modal-close");

          if (modal && titleEl && nameEl && descEl && actionBtn) {
            const vramGb = st.vram_mb ? `${Math.round(st.vram_mb / 1024)} ${isEn ? "GB VRAM" : "ГБ VRAM"}` : "";
            nameEl.textContent = gpuLabel || (isEn ? "Graphics Adapter" : "Видеокарта");
            if (vramEl) {
              vramEl.textContent = vramGb || (st.cuda_recommended ? "CUDA" : "CPU / API");
              vramEl.style.display = "";
            }

            const dismiss = async () => {
              modal.classList.add("hidden");
              try {
                await apiFetch("/api/system/gpu-onboarding-dismiss", { method: "POST" });
              } catch {}
            };

            if (st.is_frozen) {
              titleEl.textContent = isEn ? "Portable EXE Mode" : "Портативная версия (.exe)";
              descEl.textContent = isEn
                ? "Local GPU AI karaoke is available in the full version (Pulse-Windows.zip). In this portable version, karaoke timestamps are loaded from Community Hub and LRCLIB."
                : "Локальное ИИ-караоке на GPU доступно в полной версии (Pulse-Windows.zip). В этой версии таймкоды берутся из Community Hub и LRCLIB.";
              laterBtn.textContent = isEn ? "Got it" : "Понятно";
              actionBtn.textContent = isEn ? "Open Releases" : "Страница релизов";
              actionBtn.onclick = async () => {
                await dismiss();
                window.open(releasesUrl, "_blank", "noopener,noreferrer");
              };
            } else if (st.cuda_recommended) {
              titleEl.textContent = isEn ? "NVIDIA GPU Detected" : "Обнаружена видеокарта NVIDIA";
              descEl.textContent = isEn
                ? "Your GPU supports CUDA acceleration. Would you like to download PyTorch CUDA (~2.5 GB) and Whisper weights (~500 MB) to generate accurate AI karaoke locally for rare remixes and sped-up tracks?"
                : "Ваша видеокарта поддерживает ускорение CUDA. Хотите скачать PyTorch CUDA (~2.5 ГБ) и веса Whisper (~500 МБ), чтобы быстро генерировать точное ИИ-караоке для редких ремиксов и sped up прямо на ПК?";
              laterBtn.textContent = isEn ? "Later (in Settings)" : "Позже (в Настройках)";
              actionBtn.textContent = isEn ? "Install CUDA + Whisper" : "Установить CUDA + Whisper";
              actionBtn.onclick = async () => {
                await dismiss();
                try {
                  await apiFetch("/api/system/install-gpu-karaoke", { method: "POST" });
                  showToast(
                    isEn
                      ? "PyTorch CUDA + Whisper installer started."
                      : "Запущено окно установки PyTorch CUDA + Whisper."
                  );
                } catch (err) {
                  showToast(err.message);
                }
              };
            } else {
              titleEl.textContent = isEn ? "GPU Check (First Run)" : "Проверка видеокарты";
              descEl.textContent = isEn
                ? "NVIDIA CUDA GPU was not detected. For karaoke you can use the shared Community Hub (instant, no GPU) or connect a free Cloud API (Groq) in Settings. Local CPU Whisper is also available in Settings."
                : "Видеокарта NVIDIA с поддержкой CUDA не обнаружена. Для караоке лучше использовать общую базу Community Hub (мгновенно, без нагрузки) или бесплатный облачный API (Groq) в Настройках. При желании локальный Whisper можно установить позже в Настройках.";
              laterBtn.textContent = isEn ? "Got it" : "Понятно";
              actionBtn.textContent = isEn ? "Open Settings" : "Открыть Настройки";
              actionBtn.onclick = async () => {
                await dismiss();
                switchTab("settings");
              };
            }

            laterBtn.onclick = dismiss;
            if (closeBtn) closeBtn.onclick = dismiss;
            modal.classList.remove("hidden");
          }
        }
      })
      .catch(() => {});

    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (cmdOverlay.classList.contains("hidden")) openCmd();
        else closeCmd();
      } else if (e.key === "Escape") {
        if (!cmdOverlay.classList.contains("hidden")) closeCmd();
        else if (zenOpen) setZenOpen(false);
      } else if (
        e.key.toLowerCase() === "f" &&
        !e.ctrlKey &&
        !e.altKey &&
        !["INPUT", "TEXTAREA", "SELECT"].includes((document.activeElement?.tagName || "").toUpperCase())
      ) {
        setZenOpen(!zenOpen);
      }
    });
  }

  // --- Старт ---
  async function init() {
    switchTab("wave");
    syncSourceButtons();
    initAudioEngineControls();
    initExtraDesktopFeatures();
    connectSystemCommandsSSE();
    try {
      state.settings = await apiFetch("/api/settings");
      await refreshInstalledOllamaModels();
      syncSettingsUI();
      syncAiModeButtons();
      await loadReactions();
      await loadPlaylists();
      await checkHealth();
      renderQueue();
      updateWaveHeroUI();
    } catch (err) {
      showToast(`Ошибка инициализации: ${err.message}`);
    }
  }

  init();
})();
