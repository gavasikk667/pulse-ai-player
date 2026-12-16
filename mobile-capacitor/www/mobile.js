(() => {
  const DB_NAME = "PulseOfflineDB";
  const DB_VERSION = 1;
  const STORE_PLAYLISTS = "playlists";
  const STORE_TRACKS = "tracks";
  const MEDIA_CACHE = "pulse-offline-media-v2";
  const PC_URL_KEY = "pulse_pc_server_url";
  const REACTIONS_KEY = "pulse_offline_reactions";
  const PENDING_FEEDBACK_KEY = "pulse_pending_feedback";
  const PLAYED_WAVE_KEY = "pulse_played_wave_ids";
  const WAVE_PLAYLIST_NAME = "My Wave Offline";

  const ICON_PLAY = `<svg class="icon icon-fill" viewBox="0 0 24 24" style="margin-left:2px;"><polygon points="6 4 20 12 6 20 6 4"/></svg>`;
  const ICON_PAUSE = `<svg class="icon icon-fill" viewBox="0 0 24 24"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>`;
  const ICON_CLOSE = `<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>`;
  const ICON_MUSIC = `<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`;
  const ICON_REPEAT = `<svg class="icon" viewBox="0 0 24 24"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>`;
  const ICON_REPEAT_ONE = `<svg class="icon" viewBox="0 0 24 24"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/><path d="M11 10h1v4"/></svg>`;

  const coverBlobCache = new Map();

  const audio = new window.PulseAudioEngine();
  audio.volume = 1.0;
  const defaultOrigin =
    window.location.hostname === "localhost" && window.location.port === ""
      ? ""
      : window.location.origin;

  const state = {
    pcUrl: (localStorage.getItem(PC_URL_KEY) || defaultOrigin).replace(/\/+$/, ""),
    playlists: [],
    tracksById: {},
    activePlaylistId: null,
    queue: [],
    currentIndex: -1,
    shuffle: false,
    repeat: "off",
    offsetSec: 0,
    activeLineIdx: -1,
    isSeeking: false,
    currentAudioBlobUrl: null,
    currentCoverBlobUrl: null,
    waveMood: "any",
    inWaveMode: false,
    reactions: JSON.parse(localStorage.getItem(REACTIONS_KEY) || "{}"),
    playedReportedId: null,
  };

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/service-worker.js").catch(() => {});
  }

  // --- IndexedDB ---
  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_PLAYLISTS)) {
          db.createObjectStore(STORE_PLAYLISTS, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(STORE_TRACKS)) {
          db.createObjectStore(STORE_TRACKS, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbGetAll(storeName) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbPut(storeName, value) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function idbDelete(storeName, key) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function loadFromIndexedDB() {
    const [pls, trs] = await Promise.all([idbGetAll(STORE_PLAYLISTS), idbGetAll(STORE_TRACKS)]);
    state.playlists = pls;
    state.tracksById = {};
    trs.forEach((t) => { state.tracksById[t.id] = t; });
  }

  function fmt(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return "0:00";
    const s = Math.floor(sec);
    return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, "0")}`;
  }

  let toastTimer = null;
  function toast(msg) {
    const el = document.getElementById("m-toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3200);
  }

  // Навигация
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(`tab-${btn.dataset.tab}`).classList.add("active");
    });
  });

  async function pcRequestJson(method, path, bodyObj = null) {
    if (!state.pcUrl) throw new Error("Адрес ПК не указан");
    const fullUrl = `${state.pcUrl}${path}`;
    const tok = (localStorage.getItem(PC_TOKEN_KEY) || "").trim();
    if (window.PulseLanBridge && typeof window.PulseLanBridge.requestJson === "function" && fullUrl.startsWith("https://")) {
      applyNativeTlsPin();
      const raw = window.PulseLanBridge.requestJson(method, fullUrl, tok, bodyObj ? JSON.stringify(bodyObj) : "");
      const res = JSON.parse(raw);
      if (!res.ok) {
        throw new Error(res.error || `HTTP ${res.status || 0}`);
      }
      return res.body ? JSON.parse(res.body) : {};
    }
    const headers = { ...getPcAuthHeaders() };
    const opts = { method, cache: "no-store", headers };
    if (bodyObj !== null) {
      headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(bodyObj);
    }
    const r = await fetch(fullUrl, opts);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  }

  async function pcDownloadAsResponse(path) {
    if (!state.pcUrl) throw new Error("Адрес ПК не указан");
    const fullUrl = `${state.pcUrl}${path}`;
    const tok = (localStorage.getItem(PC_TOKEN_KEY) || "").trim();
    if (window.PulseLanBridge && typeof window.PulseLanBridge.downloadBase64 === "function" && fullUrl.startsWith("https://")) {
      applyNativeTlsPin();
      const res = JSON.parse(window.PulseLanBridge.downloadBase64(fullUrl, tok));
      if (!res.ok || !res.b64) throw new Error(res.error || "Ошибка загрузки с ПК");
      const mime = res.mime || "audio/mpeg";
      const blob = b64ToBlob(res.b64, mime);
      return new Response(blob, { status: 200, headers: { "Content-Type": mime } });
    }
    const r = await fetch(fullUrl, { headers: getPcAuthHeaders() });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r;
  }

  async function checkPcConnection() {
    const dot = document.getElementById("net-dot");
    const txt = document.getElementById("net-text");
    if (!state.pcUrl) {
      dot.classList.remove("on");
      txt.textContent = "Офлайн";
      return false;
    }
    try {
      const data = await pcRequestJson("GET", "/api/health");
      if (data && data.status === "ok") {
        dot.classList.add("on");
        txt.textContent = "ПК по Wi-Fi";
        return true;
      }
    } catch {}
    dot.classList.remove("on");
    txt.textContent = "Офлайн";
    return false;
  }

  // --- Офлайн-плейлисты ---
  function renderOffline() {
    const listWrap = document.getElementById("offline-playlists");
    const tracksWrap = document.getElementById("offline-tracks");
    listWrap.innerHTML = "";

    if (!state.playlists.length) {
      listWrap.innerHTML = `<div class="card"><div class="title">Нет синхронизированных плейлистов</div><div class="sub">Откройте вкладку «Синхронизация» и нажмите «Синхронизация с ПК».</div></div>`;
      tracksWrap.innerHTML = "";
      return;
    }

    if (!state.activePlaylistId || !state.playlists.some((p) => p.id === state.activePlaylistId)) {
      state.activePlaylistId = state.playlists[0].id;
    }

    state.playlists.forEach((pl) => {
      const div = document.createElement("div");
      div.className = "card";
      if (pl.id === state.activePlaylistId) div.style.borderColor = "var(--accent)";
      const readyTracks = (pl.track_ids || []).map((id) => state.tracksById[id]).filter(Boolean);
      div.innerHTML = `
        <div class="row">
          <div style="min-width:0;flex:1;cursor:pointer" class="open-pl">
            <div class="title">${pl.name}</div>
            <div class="sub">Треков офлайн: ${readyTracks.length}</div>
          </div>
          <button class="btn primary play-pl">Играть</button>
          <button class="react-btn del-pl" title="Удалить плейлист">${ICON_CLOSE}</button>
        </div>
      `;
      div.querySelector(".open-pl").addEventListener("click", () => {
        state.activePlaylistId = pl.id;
        renderOffline();
      });
      div.querySelector(".play-pl").addEventListener("click", () => {
        state.activePlaylistId = pl.id;
        if (!readyTracks.length) return;
        state.queue = readyTracks;
        playAt(0);
        renderOffline();
      });
      div.querySelector(".del-pl").addEventListener("click", async () => {
        await idbDelete(STORE_PLAYLISTS, pl.id);
        await loadFromIndexedDB();
        await cleanupUnusedCachedTracks();
        state.activePlaylistId = null;
        renderOffline();
        toast("Плейлист и кэш удалены с телефона");
      });
      listWrap.appendChild(div);
    });

    const activePl = state.playlists.find((p) => p.id === state.activePlaylistId);
    tracksWrap.innerHTML = "";
    if (!activePl) return;

    const plTracks = (activePl.track_ids || []).map((id) => state.tracksById[id]).filter(Boolean);
    const current = state.queue[state.currentIndex];
    plTracks.forEach((t, idx) => {
      const row = document.createElement("div");
      row.className = `track ${current && current.id === t.id ? "playing" : ""}`;
      const isSynced = t.lyrics_type === "ai_synced" || t.lyrics_type === "lrc_synced";
      row.innerHTML = `
        <div class="cover-wrap">
          <img class="cover hidden" alt="" />
          ${ICON_MUSIC}
        </div>
        <div style="min-width:0;flex:1">
          <div class="title">${t.title}</div>
          <div class="sub">${t.artist} · ${fmt(t.duration)}${isSynced ? " · Караоке" : ""}</div>
        </div>
        <button class="react-btn del-tr" title="Удалить трек с телефона">${ICON_CLOSE}</button>
      `;
      if (t.cover_url) {
        const imgEl = row.querySelector("img.cover");
        const phEl = row.querySelector(".cover-wrap svg");
        resolveCachedCoverUrl(t.cover_url).then((src) => {
          if (!src || !imgEl.isConnected) return;
          imgEl.src = src;
          imgEl.onload = () => {
            imgEl.classList.remove("hidden");
            if (phEl) phEl.classList.add("hidden");
          };
        });
      }
      row.querySelector(".del-tr").addEventListener("click", async (e) => {
        e.stopPropagation();
        await deleteOfflineTrackFromPlaylist(activePl, t);
      });
      row.addEventListener("click", () => {
        state.inWaveMode = false;
        state.queue = plTracks;
        playAt(idx);
        renderOffline();
      });
      tracksWrap.appendChild(row);
    });
  }

  async function cleanupUnusedCachedTracks() {
    const usedIds = new Set();
    state.playlists.forEach((p) => {
      (p.track_ids || []).forEach((id) => usedIds.add(id));
    });
    const mediaCache = await caches.open(MEDIA_CACHE);
    for (const [id, tr] of Object.entries(state.tracksById)) {
      if (!usedIds.has(id)) {
        await idbDelete(STORE_TRACKS, id);
        if (tr.audio_url) {
          try { await mediaCache.delete(tr.audio_url); } catch {}
        }
        if (tr.cover_url) {
          try { await mediaCache.delete(tr.cover_url); } catch {}
        }
      }
    }
    await loadFromIndexedDB();
  }

  async function deleteOfflineTrackFromPlaylist(pl, track) {
    const updatedPl = {
      ...pl,
      track_ids: (pl.track_ids || []).filter((id) => id !== track.id),
    };
    await idbPut(STORE_PLAYLISTS, updatedPl);
    await loadFromIndexedDB();
    await cleanupUnusedCachedTracks();

    // Убираем из текущей очереди и при необходимости переключаем
    const qIdx = state.queue.findIndex((t) => t.id === track.id);
    if (qIdx !== -1) {
      const wasCurrent = qIdx === state.currentIndex;
      state.queue.splice(qIdx, 1);
      if (wasCurrent) {
        if (state.queue.length > 0) {
          playAt(Math.min(qIdx, state.queue.length - 1));
        } else {
          state.currentIndex = -1;
          audio.pause();
          document.getElementById("m-title").textContent = "Нет активного трека";
          document.getElementById("m-artist").textContent = "";
        }
      } else if (qIdx < state.currentIndex) {
        state.currentIndex -= 1;
      }
    }

    renderOffline();
    toast(`Удалено с телефона: ${track.title}`);
  }

  // --- Плеер + MediaSession ---
  function updateMediaSession(track, coverSrc = "") {
    if (!("mediaSession" in navigator) || !track) return;
    try {
      const art = coverSrc || track.cover_url || "";
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: state.inWaveMode ? "Моя волна (Офлайн)" : "Pulse Offline",
        artwork: art ? [{ src: art, sizes: "512x512", type: "image/jpeg" }] : [],
      });
      navigator.mediaSession.setActionHandler("play", () => audio.play().catch(() => {}));
      navigator.mediaSession.setActionHandler("pause", () => audio.pause());
      navigator.mediaSession.setActionHandler("previoustrack", () => playPrev());
      navigator.mediaSession.setActionHandler("nexttrack", () => playNext(false));
      navigator.mediaSession.setActionHandler("seekto", (details) => {
        if (details && Number.isFinite(details.seekTime)) {
          audio.currentTime = Math.max(0, details.seekTime);
          updateMobilePositionState();
        }
      });
    } catch {}
  }

  function updateMobilePositionState() {
    if (!("mediaSession" in navigator) || typeof navigator.mediaSession.setPositionState !== "function") return;
    const tr = state.queue[state.currentIndex];
    const dur = Number.isFinite(audio.duration) ? audio.duration : (tr?.duration || 0);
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

  async function resolveCachedCoverUrl(urlPath) {
    if (!urlPath) return "";
    if (coverBlobCache.has(urlPath)) return coverBlobCache.get(urlPath);
    const resolved = await resolveOfflineBlobUrl(urlPath);
    if (resolved) coverBlobCache.set(urlPath, resolved);
    return resolved || "";
  }

  async function resolveOfflineBlobUrl(urlPath) {
    if (!urlPath) return null;
    try {
      const cache = await caches.open(MEDIA_CACHE);
      const cached = await cache.match(urlPath);
      if (cached) {
        const blob = await cached.blob();
        return URL.createObjectURL(blob);
      }
    } catch {}
    return `${state.pcUrl}${urlPath}`;
  }

  async function playAt(index, { crossfade = false } = {}) {
    if (index < 0 || index >= state.queue.length) return;
    state.currentIndex = index;
    state.offsetSec = 0;
    const track = state.queue[index];

    document.getElementById("m-title").textContent = track.title;
    document.getElementById("m-artist").textContent = track.artist;

    const cov = document.getElementById("m-cover");
    const covPh = document.getElementById("m-cover-placeholder");
    let resolvedCover = "";
    if (track.cover_url) {
      resolvedCover = await resolveCachedCoverUrl(track.cover_url);
      if (resolvedCover) {
        cov.src = resolvedCover;
        cov.classList.remove("hidden");
        if (covPh) covPh.classList.add("hidden");
      } else {
        cov.classList.add("hidden");
        if (covPh) covPh.classList.remove("hidden");
      }
    } else {
      cov.classList.add("hidden");
      if (covPh) covPh.classList.remove("hidden");
    }

    renderKaraoke(track);
    updateMediaSession(track, resolvedCover);
    updateMobileReactionButtons();
    renderOffline();
    state.playedReportedId = null;

    if (state.currentAudioBlobUrl && state.currentAudioBlobUrl.startsWith("blob:")) {
      const oldBlob = state.currentAudioBlobUrl;
      setTimeout(() => URL.revokeObjectURL(oldBlob), Math.round((audio.settings.crossfadeSec + 1) * 1000));
      state.currentAudioBlobUrl = null;
    }
    const audioSrc = await resolveOfflineBlobUrl(track.audio_url);
    state.currentAudioBlobUrl = audioSrc;
    audio.playUrl(audioSrc, { crossfade }).catch(() => toast("Нажмите Play"));
  }

  function playNext(auto = false, { crossfade = false } = {}) {
    if (!state.queue.length) return;
    if (auto && state.repeat === "one") { audio.currentTime = 0; audio.play().catch(() => {}); return; }
    if (state.shuffle && state.queue.length > 1) {
      let n = state.currentIndex;
      while (n === state.currentIndex) n = Math.floor(Math.random() * state.queue.length);
      playAt(n, { crossfade });
      return;
    }
    if (state.currentIndex + 1 < state.queue.length) playAt(state.currentIndex + 1, { crossfade });
    else if (state.repeat === "all") playAt(0, { crossfade });
  }

  function playPrev() {
    if (!state.queue.length) return;
    if (audio.currentTime > 3) { audio.currentTime = 0; return; }
    if (state.currentIndex > 0) playAt(state.currentIndex - 1);
    else if (state.repeat === "all") playAt(state.queue.length - 1);
  }

  audio.addEventListener("playing", () => {
    document.getElementById("m-play").innerHTML = ICON_PAUSE;
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
    updateMobilePositionState();
  });
  audio.addEventListener("pause", () => {
    document.getElementById("m-play").innerHTML = ICON_PLAY;
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
    updateMobilePositionState();
  });
  audio.addEventListener("crossfade", () => {
    const tr = state.queue[state.currentIndex];
    if (tr) markMobileTrackPlayed(tr);
    if (state.repeat !== "one" && (state.currentIndex + 1 < state.queue.length || state.repeat === "all" || state.shuffle)) {
      playNext(true, { crossfade: true });
    }
  });
  audio.addEventListener("ended", () => {
    const tr = state.queue[state.currentIndex];
    if (tr) markMobileTrackPlayed(tr);
    playNext(true);
  });
  audio.addEventListener("timeupdate", () => {
    const tr = state.queue[state.currentIndex];
    if (tr && audio.currentTime >= 15 && state.playedReportedId !== tr.id) {
      state.playedReportedId = tr.id;
      markMobileTrackPlayed(tr);
    }
    if (!state.isSeeking) {
      const dur = Number.isFinite(audio.duration) ? audio.duration : (state.queue[state.currentIndex]?.duration || 0);
      document.getElementById("m-cur").textContent = fmt(audio.currentTime);
      document.getElementById("m-tot").textContent = fmt(dur);
      if (dur > 0) document.getElementById("m-seek").value = ((audio.currentTime / dur) * 100).toFixed(2);
    }
    syncKaraoke(audio.currentTime);
  });

  document.getElementById("m-play").addEventListener("click", () => {
    if (!state.queue.length) return;
    if (audio.paused) audio.play().catch(() => {});
    else audio.pause();
  });
  document.getElementById("m-next").addEventListener("click", () => playNext(false));
  document.getElementById("m-prev").addEventListener("click", () => playPrev());
  document.getElementById("m-shuffle").addEventListener("click", (e) => {
    state.shuffle = !state.shuffle;
    e.currentTarget.classList.toggle("on", state.shuffle);
  });
  document.getElementById("m-repeat").addEventListener("click", (e) => {
    const m = ["off", "all", "one"];
    state.repeat = m[(m.indexOf(state.repeat) + 1) % m.length];
    e.currentTarget.classList.toggle("on", state.repeat !== "off");
    e.currentTarget.innerHTML = state.repeat === "one" ? ICON_REPEAT_ONE : ICON_REPEAT;
  });

  const seek = document.getElementById("m-seek");
  seek.addEventListener("input", () => { state.isSeeking = true; });
  seek.addEventListener("change", () => {
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      audio.currentTime = (parseFloat(seek.value) / 100) * audio.duration;
    }
    state.isSeeking = false;
  });

  // --- Караоке ---
  function renderKaraoke(track) {
    document.getElementById("k-title").textContent = track.title;
    document.getElementById("k-artist").textContent = track.artist;
    const box = document.getElementById("k-lines");
    box.innerHTML = "";
    state.activeLineIdx = -1;

    const isSynced = (track.lyrics_type === "ai_synced" || track.lyrics_type === "lrc_synced") && Array.isArray(track.lyrics_data);
    if (isSynced && track.lyrics_data.length) {
      let lastSinger = "";
      track.lyrics_data.forEach((ln) => {
        const singer = (ln.singer || "").trim();
        if (singer && singer !== lastSinger) {
          const tag = document.createElement("div");
          tag.className = "lyric-singer";
          tag.textContent = singer;
          box.appendChild(tag);
        }
        lastSinger = singer;

        const b = document.createElement("button");
        b.className = "lyric-line";
        b.textContent = ln.text;
        if (ln.tr) {
          const sp = document.createElement("span");
          sp.className = "lyric-tr";
          sp.textContent = ln.tr;
          b.appendChild(sp);
        }
        b.addEventListener("click", () => {
          audio.currentTime = Math.max(0, ln.time - state.offsetSec);
          if (audio.paused) audio.play().catch(() => {});
        });
        // Долгое нажатие (long-press) на строчку на телефоне — мгновенная подстройка тайминга
        let lpTimer = null;
        b.addEventListener("touchstart", () => {
          lpTimer = setTimeout(() => {
            state.offsetSec = Math.round((ln.time - audio.currentTime) * 10) / 10;
            toast(`Тайминг привязан к строке (${state.offsetSec >= 0 ? "+" : ""}${state.offsetSec}с)`);
            syncKaraoke(audio.currentTime);
          }, 550);
        }, { passive: true });
        b.addEventListener("touchend", () => { if (lpTimer) clearTimeout(lpTimer); }, { passive: true });
        b.addEventListener("touchmove", () => { if (lpTimer) clearTimeout(lpTimer); }, { passive: true });
        box.appendChild(b);
      });
    } else if (track.lyrics_type === "genius_plain" && track.lyrics_data) {
      box.innerHTML = `<pre style="white-space:pre-wrap;font-family:inherit;font-size:14px;line-height:1.7;color:var(--text);">${track.lyrics_data}</pre>`;
    } else {
      box.innerHTML = `<div class="sub" style="text-align:center;padding:28px 0;">Текст отсутствует.</div>`;
    }
  }

  function syncKaraoke(curTime) {
    const track = state.queue[state.currentIndex];
    if (!track || !(track.lyrics_type === "ai_synced" || track.lyrics_type === "lrc_synced") || !Array.isArray(track.lyrics_data)) return;
    const lines = track.lyrics_data;
    const target = curTime + 0.15 * (audio.playbackRate || 1.0) + state.offsetSec;
    let idx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].time <= target) idx = i;
      else break;
    }
    if (idx === state.activeLineIdx) return;
    state.activeLineIdx = idx;

    const nodes = document.querySelectorAll("#k-lines .lyric-line");
    nodes.forEach((n, i) => {
      n.className = i === idx ? "lyric-line active" : i < idx ? "lyric-line past" : "lyric-line";
    });
    if (idx >= 0 && nodes[idx]) {
      nodes[idx].scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }

  document.getElementById("m-off-minus").addEventListener("click", () => {
    state.offsetSec = Math.round((state.offsetSec - 0.5) * 10) / 10;
    toast(`Сдвиг: ${state.offsetSec}с`);
    syncKaraoke(audio.currentTime);
  });
  document.getElementById("m-off-plus").addEventListener("click", () => {
    state.offsetSec = Math.round((state.offsetSec + 0.5) * 10) / 10;
    toast(`Сдвиг: +${state.offsetSec}с`);
    syncKaraoke(audio.currentTime);
  });

  // --- Офлайн «Моя волна» + Лайк/Дизлайк на Android ---
  function readJsonLS(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key) || "null") ?? fallback; } catch { return fallback; }
  }

  function queueOfflineFeedback(kind, payload) {
    const fb = readJsonLS(PENDING_FEEDBACK_KEY, { reactions: [], events: [] });
    if (kind === "reaction") fb.reactions.push(payload);
    else if (kind === "event") fb.events.push(payload);
    localStorage.setItem(PENDING_FEEDBACK_KEY, JSON.stringify(fb));
  }

  function markMobileTrackPlayed(track) {
    if (!track || !track.id) return;
    queueOfflineFeedback("event", { id: track.id, title: track.title, artist: track.artist, event: "play" });
    if (state.inWaveMode) {
      const played = new Set(readJsonLS(PLAYED_WAVE_KEY, []));
      played.add(track.id);
      localStorage.setItem(PLAYED_WAVE_KEY, JSON.stringify([...played]));
    }
  }

  function updateMobileReactionButtons() {
    const tr = state.queue[state.currentIndex];
    const likeBtn = document.getElementById("m-like");
    const disBtn = document.getElementById("m-dislike");
    if (!likeBtn || !disBtn) return;
    const r = tr ? (state.reactions[tr.id] || 0) : 0;
    likeBtn.classList.toggle("active", r === 1);
    disBtn.classList.toggle("active", r === -1);
  }

  function setMobileReaction(reaction) {
    const tr = state.queue[state.currentIndex];
    if (!tr) return;
    const next = state.reactions[tr.id] === reaction ? 0 : reaction;
    state.reactions[tr.id] = next;
    localStorage.setItem(REACTIONS_KEY, JSON.stringify(state.reactions));
    queueOfflineFeedback("reaction", {
      id: tr.id,
      title: tr.title,
      artist: tr.artist,
      reaction: next,
    });
    updateMobileReactionButtons();
    if (next === 1) {
      toast(`Лайк: ${tr.title}`);
    } else if (next === -1) {
      toast(`Не рекомендовать: ${tr.title}`);
      const idx = state.currentIndex;
      state.queue.splice(idx, 1);
      if (state.queue.length) {
        playAt(Math.min(idx, state.queue.length - 1));
      } else {
        audio.pause();
      }
    }
  }

  document.getElementById("m-like").addEventListener("click", () => setMobileReaction(1));
  document.getElementById("m-dislike").addEventListener("click", () => setMobileReaction(-1));

  function startMobileOfflineWave() {
    const wavePl = state.playlists.find((p) => p.name === WAVE_PLAYLIST_NAME);
    const infoEl = document.getElementById("m-wave-info");
    const ids = wavePl ? (wavePl.track_ids || []) : [];
    if (!wavePl || !ids.length) {
      toast("Сначала заготовьте «Волну для прогулки» на ПК и нажмите Синхронизация.");
      return;
    }
    const allPool = ids
      .map((id) => state.tracksById[id])
      .filter((t) => t && t.audio_url && (state.reactions[t.id] || 0) !== -1);

    let filtered = state.waveMood === "any"
      ? allPool
      : allPool.filter((t) => (t.mood_tag || "any") === state.waveMood);
    if (!filtered.length) filtered = allPool;
    if (!filtered.length) {
      toast("В офлайн-волне нет доступных треков. Выполните синхронизацию с ПК.");
      return;
    }

    // Перемешиваем (Fisher-Yates)
    const shuffled = [...filtered];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }

    state.inWaveMode = true;
    state.queue = shuffled;
    infoEl.textContent = `Офлайн-волна: ${shuffled.length} треков (${state.waveMood})`;
    playAt(0);
  }

  document.getElementById("m-wave-start").addEventListener("click", startMobileOfflineWave);
  document.querySelectorAll("#m-wave-moods .mood-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      state.waveMood = chip.dataset.mood || "any";
      document.querySelectorAll("#m-wave-moods .mood-chip").forEach((c) => {
        c.classList.toggle("active", c.dataset.mood === state.waveMood);
      });
      if (state.inWaveMode) startMobileOfflineWave();
    });
  });

  // --- Эквалайзер и настройки звука на Android ---
  (function initMobileEqUI() {
    const bandsWrap = document.getElementById("m-eq-bands");
    const cfRange = document.getElementById("m-cf-range");
    const cfVal = document.getElementById("m-cf-val");
    const normCheck = document.getElementById("m-norm-check");
    if (!bandsWrap || !window.PULSE_EQ_BANDS) return;

    function syncMobileEq() {
      document.querySelectorAll("#m-eq-presets .mood-chip").forEach((b) => {
        b.classList.toggle("active", b.dataset.preset === audio.settings.eqPreset);
      });
      bandsWrap.querySelectorAll("input[type='range']").forEach((sl, idx) => {
        const v = audio.settings.eqGains[idx] || 0;
        sl.value = String(v);
        const lbl = sl.parentElement.querySelector(".m-eq-db");
        if (lbl) lbl.textContent = `${v > 0 ? "+" : ""}${v.toFixed(0)}`;
      });
    }

    bandsWrap.innerHTML = "";
    window.PULSE_EQ_BANDS.forEach((band, idx) => {
      const v = audio.settings.eqGains[idx] || 0;
      const col = document.createElement("div");
      col.style.cssText = "display:flex;flex-direction:column;align-items:center;gap:6px;";
      col.innerHTML = `
        <span class="m-eq-db" style="font-size:11px;font-family:monospace;color:var(--text);">${v > 0 ? "+" : ""}${v.toFixed(0)}</span>
        <input type="range" min="-12" max="12" step="0.5" value="${v}" style="writing-mode:vertical-lr;direction:rtl;height:104px;width:24px;accent-color:var(--accent);" />
        <span style="font-size:10px;color:var(--text-muted);">${band.label}</span>
      `;
      col.querySelector("input").addEventListener("input", (e) => {
        const db = parseFloat(e.target.value) || 0;
        audio.setBandGain(idx, db);
        col.querySelector(".m-eq-db").textContent = `${db > 0 ? "+" : ""}${db.toFixed(0)}`;
        document.querySelectorAll("#m-eq-presets .mood-chip").forEach((b) => b.classList.remove("active"));
      });
      bandsWrap.appendChild(col);
    });

    document.querySelectorAll("#m-eq-presets .mood-chip").forEach((b) => {
      b.addEventListener("click", () => {
        audio.applyPreset(b.dataset.preset);
        syncMobileEq();
      });
    });
    syncMobileEq();

    if (cfRange && cfVal) {
      cfRange.value = String(audio.settings.crossfadeSec);
      cfVal.textContent = `${audio.settings.crossfadeSec.toFixed(1)} с`;
      cfRange.addEventListener("input", () => {
        const sec = parseFloat(cfRange.value) || 0;
        cfVal.textContent = `${sec.toFixed(1)} с`;
        audio.setCrossfade(sec);
      });
    }
    if (normCheck) {
      normCheck.checked = Boolean(audio.settings.normalize);
      normCheck.addEventListener("change", () => audio.setNormalization(normCheck.checked));
    }
    const vrCheck = document.getElementById("m-vr-check");
    if (vrCheck) {
      vrCheck.checked = Boolean(audio.settings.vocalRemover);
      vrCheck.addEventListener("change", () => {
        audio.setVocalRemover(vrCheck.checked);
        toast(vrCheck.checked ? "Режим «Минус» включён" : "Режим «Минус» выключен");
      });
    }

    const spRange = document.getElementById("m-speed-range");
    const spVal = document.getElementById("m-speed-val");
    const spReset = document.getElementById("m-speed-reset");
    const rvRange = document.getElementById("m-reverb-range");
    const rvVal = document.getElementById("m-reverb-val");

    function syncMobileSpeedReverb() {
      if (spRange && spVal) {
        spRange.value = audio.settings.playbackRate.toFixed(2);
        spVal.textContent = `${audio.settings.playbackRate.toFixed(2)}x`;
      }
      if (rvRange && rvVal) {
        rvRange.value = String(audio.settings.reverbPercent);
        rvVal.textContent = `${audio.settings.reverbPercent}%`;
      }
    }
    syncMobileSpeedReverb();

    if (spRange) {
      spRange.addEventListener("input", () => {
        audio.setPlaybackRate(parseFloat(spRange.value) || 1.0);
        syncMobileSpeedReverb();
        updateMobilePositionState();
      });
    }
    if (spReset) {
      spReset.addEventListener("click", () => {
        audio.setPlaybackRate(1.0);
        syncMobileSpeedReverb();
        updateMobilePositionState();
      });
    }
    if (rvRange) {
      rvRange.addEventListener("input", () => {
        audio.setReverb(parseInt(rvRange.value, 10) || 0);
        syncMobileSpeedReverb();
      });
    }

    // Таймер сна на Android (15 / 30 / 60 мин + плавное затухание за 5с)
    let mSleepEndAt = 0;
    let mSleepTick = null;
    const mSleepStatus = document.getElementById("m-sleep-status");
    document.querySelectorAll("#m-sleep-chips .mood-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        const mins = parseInt(chip.dataset.mins || "0", 10);
        document.querySelectorAll("#m-sleep-chips .mood-chip").forEach((c) => {
          c.classList.toggle("active", c === chip);
        });
        if (mSleepTick) { clearInterval(mSleepTick); mSleepTick = null; }
        if (!mins) {
          mSleepEndAt = 0;
          if (mSleepStatus) mSleepStatus.textContent = "Выкл";
          toast("Таймер сна выключен");
          return;
        }
        mSleepEndAt = Date.now() + mins * 60 * 1000;
        if (mSleepStatus) mSleepStatus.textContent = `Осталось ${mins} мин`;
        toast(`Таймер сна: ${mins} мин`);
        mSleepTick = setInterval(() => {
          const rem = mSleepEndAt - Date.now();
          if (rem <= 0) {
            audio.pause();
            audio.volume = 1.0;
            clearInterval(mSleepTick);
            mSleepTick = null;
            if (mSleepStatus) mSleepStatus.textContent = "Выкл";
            document.querySelectorAll("#m-sleep-chips .mood-chip").forEach((c) => {
              c.classList.toggle("active", c.dataset.mins === "0");
            });
            toast("Таймер сна: воспроизведение остановлено");
            return;
          }
          if (rem <= 5000) {
            audio.volume = Math.max(0.05, rem / 5000);
          }
          if (mSleepStatus) mSleepStatus.textContent = `Осталось ${Math.ceil(rem / 60000)} мин`;
        }, 1000);
      });
    });

    // Индикатор памяти офлайн-кэша + очистка лишнего
    async function refreshMobileStorageInfo() {
      const infoEl = document.getElementById("m-storage-info");
      if (!infoEl) return;
      try {
        const cache = await caches.open(MEDIA_CACHE);
        const keys = await cache.keys();
        let mbText = "";
        if (navigator.storage && navigator.storage.estimate) {
          const est = await navigator.storage.estimate();
          if (est && Number.isFinite(est.usage)) {
            mbText = `${(est.usage / (1024 * 1024)).toFixed(1)} МБ · `;
          }
        }
        infoEl.textContent = `${mbText}файлов в кэше: ${keys.length}`;
      } catch {
        infoEl.textContent = "Офлайн-кэш активен";
      }
    }
    refreshMobileStorageInfo();

    const cleanBtn = document.getElementById("m-btn-clean-cache");
    if (cleanBtn) {
      cleanBtn.addEventListener("click", async () => {
        await cleanupUnusedCachedTracks();
        await refreshMobileStorageInfo();
        toast("Лишний кэш очищен");
      });
    }
    document.querySelectorAll('.tab-btn[data-tab="sync"]').forEach((b) => {
      b.addEventListener("click", refreshMobileStorageInfo);
    });

    // --- Облачный ИИ (API) на Android: перевод караоке + Groq Whisper караоке + Pulse Hub ---
    const API_CFG_KEY = "pulse_mobile_api_cfg";
    const DEFAULT_HUB_URL = "https://pulse-lyrics-hub.lyrics-hub-cloudflare.workers.dev";
    function loadMobileApiCfg() {
      const def = {
        apiUrl: "https://api.groq.com/openai/v1",
        apiKey: "",
        apiModel: "llama-3.3-70b-versatile",
        hubUrl: DEFAULT_HUB_URL,
      };
      const merged = { ...def, ...readJsonLS(API_CFG_KEY, {}) };
      if (!merged.hubUrl || !String(merged.hubUrl).trim()) {
        merged.hubUrl = DEFAULT_HUB_URL;
      }
      return merged;
    }
    function syncMobileApiInputs() {
      const cfg = loadMobileApiCfg();
      const u = document.getElementById("m-api-url");
      const k = document.getElementById("m-api-key");
      const m = document.getElementById("m-api-model");
      const h = document.getElementById("m-hub-url");
      if (u) u.value = cfg.apiUrl;
      if (k) k.value = cfg.apiKey;
      if (m) m.value = cfg.apiModel;
      if (h) h.value = cfg.hubUrl;
    }
    syncMobileApiInputs();

    document.querySelectorAll("#m-api-presets .mood-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        document.getElementById("m-api-url").value = chip.dataset.url || "";
        document.getElementById("m-api-model").value = chip.dataset.model || "";
        toast(`Выбран пресет: ${chip.textContent}`);
      });
    });

    document.getElementById("m-btn-save-api")?.addEventListener("click", () => {
      const cfg = {
        apiUrl: (document.getElementById("m-api-url").value || "").trim().replace(/\/+$/, ""),
        apiKey: (document.getElementById("m-api-key").value || "").trim(),
        apiModel: (document.getElementById("m-api-model").value || "").trim() || "llama-3.3-70b-versatile",
        hubUrl: (document.getElementById("m-hub-url").value || "").trim().replace(/\/+$/, ""),
      };
      localStorage.setItem(API_CFG_KEY, JSON.stringify(cfg));
      toast("Настройки API сохранены");
    });

    // Перевод караоке прямо на Android через облачный API (с сохранением в IndexedDB для офлайна)
    document.getElementById("m-btn-translate")?.addEventListener("click", async () => {
      const tr = state.queue[state.currentIndex];
      if (!tr || !Array.isArray(tr.lyrics_data) || !tr.lyrics_data.length) {
        toast("Сначала откройте синхронизированное караоке.");
        return;
      }
      const cfg = loadMobileApiCfg();
      if (!cfg.apiKey || !cfg.apiUrl) {
        toast("Укажите API Key во вкладке «Синк» (например, бесплатный Groq).");
        return;
      }
      const btn = document.getElementById("m-btn-translate");
      btn.disabled = true;
      btn.textContent = "Перевод...";
      try {
        const texts = tr.lyrics_data.map((l) => l.text);
        const endpoint = cfg.apiUrl.endsWith("/chat/completions") ? cfg.apiUrl : `${cfg.apiUrl}/chat/completions`;
        const resp = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${cfg.apiKey}`,
          },
          body: JSON.stringify({
            model: cfg.apiModel,
            temperature: 0.25,
            response_format: { type: "json_object" },
            messages: [
              {
                role: "system",
                content:
                  'Ты переводчик песен на естественный русский язык. Верни ТОЛЬКО JSON вида {"translations": ["...", "..."]} с тем же числом строк. Если строка уже на русском — верни "".',
              },
              { role: "user", content: JSON.stringify(texts) },
            ],
          }),
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        const raw = ((data.choices && data.choices[0]?.message?.content) || "").trim();
        const parsed = JSON.parse(raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
        const arr = Array.isArray(parsed.translations) ? parsed.translations : [];
        tr.lyrics_data = tr.lyrics_data.map((ln, i) => ({
          ...ln,
          tr: (arr[i] || "").trim() || ln.tr || "",
        }));
        await idbPut(STORE_TRACKS, tr);
        state.tracksById[tr.id] = tr;
        renderKaraoke(tr);
        toast("Перевод сохранён для офлайна!");
      } catch (err) {
        toast(`Ошибка перевода: ${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = "Перевод (API)";
      }
    });

    // Генерация караоке на Android: сначала Pulse Community Hub (0.1с), затем Groq Whisper API (1–2с)
    document.getElementById("m-btn-ai-karaoke")?.addEventListener("click", async () => {
      const tr = state.queue[state.currentIndex];
      if (!tr) {
        toast("Сначала выберите трек.");
        return;
      }
      const cfg = loadMobileApiCfg();
      const btn = document.getElementById("m-btn-ai-karaoke");
      btn.disabled = true;
      btn.textContent = "Синхронизация...";

      try {
        // 1. Проверяем Pulse Community Lyrics Hub (мгновенно и бесплатно)
        if (cfg.hubUrl) {
          try {
            const hr = await fetch(`${cfg.hubUrl}/api/hub/lyrics/${encodeURIComponent(tr.id)}`);
            if (hr.ok) {
              const hdata = await hr.json();
              if (Array.isArray(hdata.lines) && hdata.lines.length) {
                tr.lyrics_type = "ai_synced";
                tr.lyrics_data = hdata.lines;
                await idbPut(STORE_TRACKS, tr);
                state.tracksById[tr.id] = tr;
                renderKaraoke(tr);
                toast("Караоке загружено из Pulse Community Hub!");
                return;
              }
            }
          } catch {}
        }

        // 2. Генерируем напрямую через Groq / OpenAI Whisper API из локального MP3-кэша
        if (!cfg.apiKey || !cfg.apiUrl) {
          toast("Укажите Groq API Key во вкладке «Синк» для генерации караоке.");
          return;
        }
        const cache = await caches.open(MEDIA_CACHE);
        const cachedResp = tr.audio_url ? await cache.match(tr.audio_url) : null;
        if (!cachedResp) {
          toast("Аудиофайл трека не найден в локальном кэше телефона.");
          return;
        }
        const audioBlob = await cachedResp.blob();
        const form = new FormData();
        form.append("file", audioBlob, "track.mp3");
        form.append("model", cfg.apiUrl.includes("groq.com") ? "whisper-large-v3-turbo" : "whisper-1");
        form.append("response_format", "verbose_json");

        const sttUrl = `${cfg.apiUrl.replace(/\/chat\/completions$/, "")}/audio/transcriptions`;
        const resp = await fetch(sttUrl, {
          method: "POST",
          headers: { Authorization: `Bearer ${cfg.apiKey}` },
          body: form,
        });
        if (!resp.ok) throw new Error(`Whisper API HTTP ${resp.status}`);
        const wdata = await resp.json();
        const segments = Array.isArray(wdata.segments) ? wdata.segments : [];
        const lines = segments
          .map((s) => ({ time: Math.round(Number(s.start || 0) * 100) / 100, text: String(s.text || "").trim() }))
          .filter((x) => x.text.length > 0);
        if (!lines.length) throw new Error("Вокал не распознан.");

        tr.lyrics_type = "ai_synced";
        tr.lyrics_data = lines;
        await idbPut(STORE_TRACKS, tr);
        state.tracksById[tr.id] = tr;
        renderKaraoke(tr);
        toast(`ИИ-караоке готово (${lines.length} строк)!`);

        // Делимся результатом с Pulse Community Hub, если он указан
        if (cfg.hubUrl) {
          fetch(`${cfg.hubUrl}/api/hub/lyrics`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              track_id: tr.id,
              artist: tr.artist,
              title: tr.title,
              duration: tr.duration || 0,
              lyrics_type: "ai_synced",
              source: "android_whisper_api",
              lines,
            }),
          }).catch(() => {});
        }
      } catch (err) {
        toast(`Ошибка ИИ-караоке: ${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = "ИИ-караоке (API)";
      }
    });
  })();

  // --- Инкрементальная синхронизация с ПК (/api/sync/manifest) ---
  const PC_TOKEN_KEY = "pulse_pc_token";
  const PC_PIN_KEY = "pulse_pc_tls_pin";

  function parsePairingHash() {
    if (!window.location.hash || window.location.hash.length < 2) return;
    const params = new URLSearchParams(window.location.hash.slice(1));
    const tok = (params.get("token") || "").trim();
    const pin = (params.get("pin") || "").trim().toUpperCase();
    if (tok) localStorage.setItem(PC_TOKEN_KEY, tok);
    if (pin && /^[0-9A-F]{64}$/.test(pin)) localStorage.setItem(PC_PIN_KEY, pin);
    if (tok || pin) {
      try {
        history.replaceState(null, "", window.location.pathname + window.location.search);
      } catch {}
    }
  }
  parsePairingHash();

  function getPcAuthHeaders() {
    const tok = (localStorage.getItem(PC_TOKEN_KEY) || "").trim();
    return tok ? { Authorization: `Bearer ${tok}` } : {};
  }

  function applyNativeTlsPin() {
    const pin = (localStorage.getItem(PC_PIN_KEY) || "").trim().toUpperCase();
    if (pin && window.PulseTlsBridge && typeof window.PulseTlsBridge.setPinnedSha256 === "function") {
      try {
        window.PulseTlsBridge.setPinnedSha256(pin);
      } catch {}
    }
  }
  applyNativeTlsPin();

  document.getElementById("pc-url-input").value = state.pcUrl;
  const pcTokInput = document.getElementById("pc-token-input");
  const pcPinInput = document.getElementById("pc-pin-input");
  if (pcTokInput) pcTokInput.value = localStorage.getItem(PC_TOKEN_KEY) || "";
  if (pcPinInput) pcPinInput.value = localStorage.getItem(PC_PIN_KEY) || "";

  async function applyPairingFromInput(rawUrl, tok, pin, autoSync = false) {
    let cleanUrl = (rawUrl || "").trim();
    let cleanTok = (tok || "").trim();
    let cleanPin = (pin || "").trim().toUpperCase();

    // Умный разбор полной ссылки сопряжения (https://IP:8766/mobile#token=...&pin=...)
    if (cleanUrl) {
      try {
        const parsed = new URL(cleanUrl);
        if (parsed.hash && parsed.hash.length > 1) {
          const hp = new URLSearchParams(parsed.hash.slice(1));
          const hTok = (hp.get("token") || "").trim();
          const hPin = (hp.get("pin") || "").trim().toUpperCase();
          if (hTok) cleanTok = hTok;
          if (hPin && /^[0-9A-F]{64}$/.test(hPin)) cleanPin = hPin;
        }
        cleanUrl = parsed.origin;
      } catch {}
    }

    const v = cleanUrl.replace(/\/+$/, "");
    if (v) {
      state.pcUrl = v;
      localStorage.setItem(PC_URL_KEY, v);
      document.getElementById("pc-url-input").value = v;
    }
    if (cleanTok) {
      localStorage.setItem(PC_TOKEN_KEY, cleanTok);
      if (pcTokInput) pcTokInput.value = cleanTok;
    }
    if (cleanPin) {
      localStorage.setItem(PC_PIN_KEY, cleanPin);
      if (pcPinInput) pcPinInput.value = cleanPin;
      applyNativeTlsPin();
    }
    const ok = await checkPcConnection();
    if (ok) {
      toast(autoSync ? "QR считан! ПК подключён — запускаю синхронизацию..." : "ПК подключён по защищённому Wi-Fi!");
      if (autoSync) {
        document.getElementById("btn-sync-all")?.click();
      }
    } else {
      toast("Настройки сохранены (ПК пока недоступен — убедитесь, что телефон и ПК в одном Wi-Fi и на ПК включена синхронизация)");
    }
  }

  document.getElementById("btn-save-pc-url").addEventListener("click", async () => {
    await applyPairingFromInput(
      document.getElementById("pc-url-input").value,
      pcTokInput?.value || "",
      pcPinInput?.value || "",
      false
    );
  });

  document.getElementById("btn-scan-qr")?.addEventListener("click", () => {
    if (window.PulseQrBridge && typeof window.PulseQrBridge.scanQr === "function") {
      window.PulseQrBridge.scanQr();
    } else {
      toast("Сканер QR доступен в приложении Pulse.apk");
    }
  });

  window.__onPulseQrScanned = async (rawText) => {
    const s = String(rawText || "").trim();
    if (!s || !/^https?:\/\//i.test(s)) {
      toast("QR-код не является ссылкой сопряжения Pulse");
      return;
    }
    await applyPairingFromInput(s, "", "", true);
  };

  document.getElementById("btn-sync-all").addEventListener("click", async () => {
    const btn = document.getElementById("btn-sync-all");
    const prog = document.getElementById("sync-progress");
    const progText = document.getElementById("sync-progress-text");
    const progBar = document.getElementById("sync-progress-bar");
    const summary = document.getElementById("sync-summary");

    if (!state.pcUrl) {
      toast("Укажите адрес ПК (например, https://192.168.1.50:8766) и нажмите «Сохранить».");
      return;
    }

    btn.disabled = true;
    prog.classList.remove("hidden");
    progBar.style.width = "5%";
    progText.textContent = "Запрос манифеста с ПК...";

    try {
      // 1. Отправляем офлайн-лайки/дизлайки и прослушанные треки Волны на ПК (ПК сразу заменит их на новые)
      const pendingFb = readJsonLS(PENDING_FEEDBACK_KEY, { reactions: [], events: [] });
      const playedWave = readJsonLS(PLAYED_WAVE_KEY, []);
      if (pendingFb.reactions.length || pendingFb.events.length || playedWave.length) {
        progText.textContent = "Отправка лайков и обновление «Моей волны» на ПК...";
        try {
          await pcRequestJson("POST", "/api/sync/feedback", {
            reactions: pendingFb.reactions,
            events: pendingFb.events,
            played_wave_ids: playedWave,
          });
          localStorage.removeItem(PENDING_FEEDBACK_KEY);
          localStorage.removeItem(PLAYED_WAVE_KEY);
        } catch {}
      }

      progText.textContent = "Запрос манифеста с ПК...";
      const manifest = await pcRequestJson("GET", "/api/sync/manifest");
      if (manifest.reactions && typeof manifest.reactions === "object") {
        state.reactions = { ...state.reactions, ...manifest.reactions };
        localStorage.setItem(REACTIONS_KEY, JSON.stringify(state.reactions));
      }

      const uniqueTracks = new Map();
      for (const pl of manifest.playlists || []) {
        for (const tr of pl.tracks || []) {
          if (tr.prepared && tr.audio_url) {
            uniqueTracks.set(tr.id, tr);
          }
        }
      }

      const allReady = Array.from(uniqueTracks.values());
      const total = allReady.length;
      if (!total) {
        toast("На ПК нет подготовленных треков. Нажмите «Подготовить» на ПК.");
        return;
      }

      const mediaCache = await caches.open(MEDIA_CACHE);
      let syncedCount = 0;
      let downloadedFiles = 0;

      for (const tr of allReady) {
        const localTr = state.tracksById[tr.id];
        const hasAudioInCache = Boolean(await mediaCache.match(tr.audio_url));
        const hasCoverInCache = !tr.cover_url || Boolean(await mediaCache.match(tr.cover_url));
        const isUpdated = !localTr || localTr.updated_at !== tr.updated_at;

        if (!hasAudioInCache) {
          const audioResp = await pcDownloadAsResponse(tr.audio_url);
          await mediaCache.put(tr.audio_url, audioResp);
          downloadedFiles += 1;
        }
        if (tr.cover_url && !hasCoverInCache) {
          try {
            const covResp = await pcDownloadAsResponse(tr.cover_url);
            await mediaCache.put(tr.cover_url, covResp);
          } catch {}
        }
        if (isUpdated || !localTr) {
          await idbPut(STORE_TRACKS, tr);
        }

        syncedCount += 1;
        const pct = Math.round((syncedCount / total) * 100);
        progBar.style.width = `${pct}%`;
        progText.textContent = `Синхронизировано ${syncedCount} из ${total} треков...`;
      }

      for (const pl of manifest.playlists || []) {
        const readyIds = (pl.tracks || []).filter((t) => t.prepared && t.audio_url).map((t) => t.id);
        if (readyIds.length) {
          await idbPut(STORE_PLAYLISTS, { id: pl.id, name: pl.name, track_ids: readyIds });
        }
      }

      await loadFromIndexedDB();
      renderOffline();
      summary.innerHTML = `<div class="card"><div class="title">Синхронизация завершена</div><div class="sub">Всего треков: ${total} · Скачано новых аудио: ${downloadedFiles} · Плейлистов: ${state.playlists.length}</div></div>`;
      toast(`Синхронизировано ${total} треков`);
    } catch (err) {
      toast(`Ошибка связи с ПК: ${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });

  // Каталог готового ИИ-караоке сообщества (Community Hub) с поиском по названию и автору
  const DEFAULT_COMMUNITY_HUB_URL = "https://pulse-lyrics-hub.lyrics-hub-cloudflare.workers.dev";
  function getEffectiveHubUrl() {
    try {
      const saved = JSON.parse(localStorage.getItem("pulse_mobile_api_cfg") || "{}");
      const raw = String(saved.hubUrl || "").trim().replace(/\/+$/, "");
      if (raw) return raw;
    } catch {}
    return DEFAULT_COMMUNITY_HUB_URL;
  }

  function openMobileTab(tabName) {
    document.querySelector(`.tab-btn[data-tab="${tabName}"]`)?.click();
  }

  async function hubFetchJson(pathAndQuery) {
    const hub = getEffectiveHubUrl();
    // 1. Прямой запрос к Cloudflare Hub (таймаут 3.5с)
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 3500);
      const resp = await fetch(`${hub}${pathAndQuery}`, { signal: ctrl.signal });
      clearTimeout(t);
      if (resp.ok) return await resp.json();
    } catch {}
    // 2. Fallback через прокси ПК по Wi-Fi (работает даже без VPN на телефоне!)
    if (state.pcUrl) {
      return await pcRequestJson("GET", pathAndQuery);
    }
    throw new Error("Нет связи с Hub (включите VPN или подключите ПК по Wi-Fi)");
  }

  function buildTrackWebUrl(trackId) {
    if (trackId && trackId.startsWith("youtube:")) {
      return `https://www.youtube.com/watch?v=${trackId.slice(8)}`;
    }
    return "";
  }

  function buildTrackThumbUrl(trackId) {
    if (trackId && trackId.startsWith("youtube:")) {
      return `https://i.ytimg.com/vi/${trackId.slice(8)}/hqdefault.jpg`;
    }
    return "";
  }

  function b64ToBlob(b64, mime = "audio/mp4") {
    const bin = atob(b64);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  function extractYtId(trackId) {
    if (trackId && trackId.startsWith("youtube:")) {
      const id = trackId.slice(8).trim();
      if (/^[A-Za-z0-9_-]{11}$/.test(id)) return id;
    }
    return "";
  }

  async function playHubTrack(tr, ldata) {
    const localTr = state.tracksById[tr.track_id];
    if (localTr) {
      localTr.lyrics_type = "ai_synced";
      localTr.lyrics_data = ldata.lines || [];
      await idbPut(STORE_TRACKS, localTr);
      state.tracksById[localTr.id] = localTr;
      state.queue = [localTr];
      await playAt(0);
      openMobileTab("karaoke");
      toast("Играет офлайн с караоке из Hub");
      return;
    }

    const ytId = extractYtId(tr.track_id);
    // 1. Прямое прослушивание на Android БЕЗ ПК (через нативный PulseMediaBridge)
    if (ytId && window.PulseMediaBridge && typeof window.PulseMediaBridge.downloadYouTubeAudioBase64 === "function") {
      toast(`Загружаю «${tr.title}»...`);
      const streamTr = {
        id: tr.track_id,
        title: tr.title || tr.track_id,
        artist: tr.artist || "",
        duration: tr.duration || 0,
        lyrics_type: "ai_synced",
        lyrics_data: ldata.lines || [],
      };
      state.queue = [streamTr];
      state.currentIndex = 0;
      document.getElementById("m-title").textContent = streamTr.title;
      document.getElementById("m-artist").textContent = streamTr.artist;
      renderKaraoke(streamTr);
      openMobileTab("karaoke");
      await new Promise((r) => setTimeout(r, 30));
      try {
        const res = JSON.parse(window.PulseMediaBridge.downloadYouTubeAudioBase64(ytId));
        if (!res.ok || !res.b64) throw new Error(res.error || "Не удалось получить аудио");
        const blob = b64ToBlob(res.b64, res.mime || "audio/mp4");
        if (state.currentAudioBlobUrl) URL.revokeObjectURL(state.currentAudioBlobUrl);
        state.currentAudioBlobUrl = URL.createObjectURL(blob);
        await audio.playUrl(state.currentAudioBlobUrl, { crossfade: false });
        document.getElementById("m-play").innerHTML = ICON_PAUSE;
        toast("Играет с караоке из Hub!");
        return;
      } catch (e) {
        toast(`Ошибка загрузки трека: ${e.message}`);
        return;
      }
    }

    // 2. Fallback: стрим с ПК по Wi-Fi (если открыто в обычном браузере без APK)
    const webUrl = buildTrackWebUrl(tr.track_id);
    const pcTok = (localStorage.getItem(PC_TOKEN_KEY) || "").trim();
    if (state.pcUrl && webUrl) {
      const streamTr = {
        id: tr.track_id,
        title: tr.title || tr.track_id,
        artist: tr.artist || "",
        duration: tr.duration || 0,
        lyrics_type: "ai_synced",
        lyrics_data: ldata.lines || [],
      };
      state.queue = [streamTr];
      state.currentIndex = 0;
      document.getElementById("m-title").textContent = streamTr.title;
      document.getElementById("m-artist").textContent = streamTr.artist;
      renderKaraoke(streamTr);
      openMobileTab("karaoke");
      const streamUrl = `${state.pcUrl}/api/stream?url=${encodeURIComponent(webUrl)}&token=${encodeURIComponent(pcTok)}`;
      try {
        await audio.playUrl(streamUrl, { crossfade: false });
        document.getElementById("m-play").innerHTML = ICON_PAUSE;
        toast("Стрим с ПК + караоке из Hub");
      } catch (e) {
        toast(`Ошибка воспроизведения: ${e.message}`);
      }
      return;
    }

    const previewTr = {
      id: tr.track_id,
      title: tr.title,
      artist: tr.artist,
      lyrics_type: "ai_synced",
      lyrics_data: ldata.lines || [],
    };
    renderKaraoke(previewTr);
    openMobileTab("karaoke");
    toast("Караоке загружено. Для прослушивания нужен Android APK или ПК по Wi-Fi.");
  }

  async function saveHubTrackOffline(tr, btnEl) {
    const ytId = extractYtId(tr.track_id);
    const hasNative = ytId && window.PulseMediaBridge && typeof window.PulseMediaBridge.downloadYouTubeAudioBase64 === "function";

    if (!hasNative && !state.pcUrl) {
      toast("Для сохранения в офлайн используйте приложение Pulse.apk или подключите ПК");
      return;
    }
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = "...";
    }
    toast(`Скачиваю «${tr.title}» в офлайн...`);
    try {
      const ldata = await hubFetchJson(`/api/hub/lyrics/${encodeURIComponent(tr.track_id)}`);
      const mediaCache = await caches.open(MEDIA_CACHE);
      let audioCacheKey = `/api/sync/file/audio/${tr.track_id.replace(/[^A-Za-z0-9_-]/g, "_")}.m4a`;
      let coverCacheKey = null;

      if (hasNative) {
        // Прямое скачивание на телефоне БЕЗ ПК!
        await new Promise((r) => setTimeout(r, 30));
        const res = JSON.parse(window.PulseMediaBridge.downloadYouTubeAudioBase64(ytId));
        if (!res.ok || !res.b64) throw new Error(res.error || "Ошибка скачивания аудио");
        const audioBlob = b64ToBlob(res.b64, res.mime || "audio/mp4");
        await mediaCache.put(
          audioCacheKey,
          new Response(audioBlob, { headers: { "Content-Type": res.mime || "audio/mp4" } })
        );
        try {
          const covRes = JSON.parse(window.PulseMediaBridge.downloadYouTubeCoverBase64(ytId));
          if (covRes.ok && covRes.b64) {
            coverCacheKey = `/api/sync/file/covers/${ytId}.jpg`;
            const covBlob = b64ToBlob(covRes.b64, "image/jpeg");
            await mediaCache.put(
              coverCacheKey,
              new Response(covBlob, { headers: { "Content-Type": "image/jpeg" } })
            );
          }
        } catch {}
      } else {
        const webUrl = buildTrackWebUrl(tr.track_id);
        if (!webUrl) throw new Error("Не удалось определить ссылку на трек");
        const prep = await pcRequestJson("POST", "/api/sync/prepare-track", {
          id: tr.track_id,
          title: tr.title || tr.track_id,
          artist: tr.artist || "",
          duration: tr.duration || 0,
          webpage_url: webUrl,
          thumbnail: buildTrackThumbUrl(tr.track_id),
        });
        audioCacheKey = prep.audio_url;
        const audioResp = await pcDownloadAsResponse(prep.audio_url);
        await mediaCache.put(audioCacheKey, audioResp);
        if (prep.cover_url) {
          coverCacheKey = prep.cover_url;
          try {
            const covResp = await pcDownloadAsResponse(prep.cover_url);
            await mediaCache.put(coverCacheKey, covResp);
          } catch {}
        }
      }

      const savedTr = {
        id: tr.track_id,
        title: tr.title || tr.track_id,
        artist: tr.artist || "",
        duration: tr.duration || 0,
        audio_url: audioCacheKey,
        cover_url: coverCacheKey,
        prepared: true,
        lyrics_type: "ai_synced",
        lyrics_data: ldata.lines || [],
        updated_at: new Date().toISOString(),
      };
      await idbPut(STORE_TRACKS, savedTr);

      const hubPlId = "hub_saved_offline";
      let hubPl = state.playlists.find((p) => p.id === hubPlId);
      if (!hubPl) {
        hubPl = { id: hubPlId, name: "Сохранено из Hub", track_ids: [] };
      }
      if (!hubPl.track_ids.includes(savedTr.id)) {
        hubPl.track_ids.unshift(savedTr.id);
      }
      await idbPut(STORE_PLAYLISTS, hubPl);
      await loadFromIndexedDB();
      renderOffline();
      if (btnEl) btnEl.textContent = "Офлайн";
      toast(`«${savedTr.title}» сохранён для офлайн-прослушивания!`);
    } catch (err) {
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = "⬇";
      }
      toast(`Ошибка сохранения: ${err.message}`);
    }
  }

  async function loadMobileHubCatalog(query = "") {
    const box = document.getElementById("m-hub-list");
    const searchRow = document.getElementById("m-hub-search-row");
    const btn = document.getElementById("m-btn-hub-catalog");
    if (!box) return;
    if (btn) btn.disabled = true;
    if (searchRow) searchRow.classList.remove("hidden");
    box.classList.remove("hidden");
    box.textContent = "";
    const loadingEl = document.createElement("div");
    loadingEl.className = "sub";
    loadingEl.textContent = "Загрузка каталога Hub...";
    box.appendChild(loadingEl);
    try {
      const pathAndQuery = `/api/hub/list?limit=50` + (query ? `&q=${encodeURIComponent(query)}` : "");
      const data = await hubFetchJson(pathAndQuery);
      const tracks = data.tracks || [];
      box.textContent = "";
      if (!tracks.length) {
        const emptyEl = document.createElement("div");
        emptyEl.className = "sub";
        emptyEl.textContent = query ? "Ничего не найдено по запросу." : "В базе ИИ-караоке пока нет треков.";
        box.appendChild(emptyEl);
      } else {
        tracks.forEach((tr) => {
          const row = document.createElement("div");
          row.className = "track";
          row.style.height = "52px";
          const localTr = state.tracksById[tr.track_id];

          const info = document.createElement("div");
          info.style.minWidth = "0";
          info.style.flex = "1";
          const tEl = document.createElement("div");
          tEl.className = "title";
          tEl.textContent = tr.title || tr.track_id;
          const aEl = document.createElement("div");
          aEl.className = "sub";
          aEl.textContent = tr.artist || "";
          info.appendChild(tEl);
          info.appendChild(aEl);

          const actions = document.createElement("div");
          actions.style.display = "flex";
          actions.style.gap = "6px";
          actions.style.flexShrink = "0";

          const playBtn = document.createElement("button");
          playBtn.className = "btn";
          playBtn.style.padding = "5px 9px";
          playBtn.textContent = "▶";
          playBtn.title = "Послушать";

          const saveBtn = document.createElement("button");
          saveBtn.className = "btn";
          saveBtn.style.padding = "5px 9px";
          saveBtn.textContent = localTr ? "Офлайн" : "⬇";
          saveBtn.disabled = Boolean(localTr);
          saveBtn.title = "Сохранить для офлайн-прослушивания";

          const doPlay = async (ev) => {
            ev.stopPropagation();
            try {
              const ldata = await hubFetchJson(`/api/hub/lyrics/${encodeURIComponent(tr.track_id)}`);
              await playHubTrack(tr, ldata);
            } catch (e) {
              toast(`Ошибка: ${e.message}`);
            }
          };

          info.addEventListener("click", doPlay);
          playBtn.addEventListener("click", doPlay);
          saveBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            saveHubTrackOffline(tr, saveBtn);
          });

          actions.appendChild(playBtn);
          actions.appendChild(saveBtn);
          row.appendChild(info);
          row.appendChild(actions);
          box.appendChild(row);
        });
      }
      if (btn) btn.textContent = "Скрыть";
    } catch (err) {
      box.textContent = "";
      const errEl = document.createElement("div");
      errEl.className = "sub";
      errEl.textContent = `Нет связи с Hub (${err.message})`;
      box.appendChild(errEl);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  document.getElementById("m-btn-hub-catalog")?.addEventListener("click", () => {
    const box = document.getElementById("m-hub-list");
    const searchRow = document.getElementById("m-hub-search-row");
    const btn = document.getElementById("m-btn-hub-catalog");
    if (box && !box.classList.contains("hidden") && box.childElementCount > 0) {
      box.classList.add("hidden");
      if (searchRow) searchRow.classList.add("hidden");
      if (btn) btn.textContent = "Показать";
      return;
    }
    const q = (document.getElementById("m-hub-search")?.value || "").trim();
    loadMobileHubCatalog(q);
  });

  document.getElementById("m-btn-hub-search")?.addEventListener("click", () => {
    const q = (document.getElementById("m-hub-search")?.value || "").trim();
    loadMobileHubCatalog(q);
  });

  document.getElementById("m-hub-search")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      loadMobileHubCatalog((e.target.value || "").trim());
    }
  });

  // Старт
  loadFromIndexedDB().then(() => {
    renderOffline();
    checkPcConnection();
  });
})();
