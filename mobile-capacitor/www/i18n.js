/**
 * Pulse i18n — автоопределение системного языка (Windows / Android) и мгновенное переключение RU / EN / Auto.
 */
(() => {
  const STORAGE_KEY = "pulse_lang";

  const RU_TO_EN = {
    // Навигация (ПК)
    "Моя волна": "My Wave",
    "Поиск": "Search",
    "ИИ-Диджей": "AI DJ",
    "Очередь": "Queue",
    "Плейлисты": "Playlists",
    "Итоги": "Recap",
    "Настройки": "Settings",
    "Библиотека": "Library",
    "Создать плейлист": "Create playlist",
    "Проверка Ollama...": "Checking Ollama...",
    "Ollama подключена": "Ollama connected",
    "Ollama не запущена": "Ollama offline",
    "Облачный API": "Cloud API",
    "Любимое": "Favorites",

    // Моя волна (ПК и Android)
    "Персональный поток": "Personal radio",
    "Подбирает бесконечный поток по вашим лайкам, плейлистам и прослушиваниям":
      "Generates an endless stream based on your likes, playlists, and listening history",
    "Любое": "Any",
    "Качающее": "Energetic",
    "Спокойное": "Chill",
    "Ночной вайб": "Night vibe",
    "Ремиксы / Фонк": "Remixes / Phonk",
    "Фонк": "Phonk",
    "Офлайн-пул для прогулки синхронизируется на Android как «My Wave Offline»":
      "Offline walk pool syncs to Android as \"My Wave Offline\"",
    "Заготовить Волну для прогулки (20 треков)": "Prepare Offline Wave (20 tracks)",
    "Генерация пула...": "Generating pool...",
    "Нажмите «Моя волна», чтобы запустить бесконечный поток под ваши вкусы.":
      "Click \"My Wave\" to start an endless stream tailored to your taste.",
    "Моя волна (офлайн)": "My Wave (offline)",
    "Синхронизируйте «My Wave Offline» с ПК для прогулок без сети":
      "Sync \"My Wave Offline\" from PC for offline listening",

    // Поиск
    "Исполнитель, трек или альбом": "Artist, track or album",
    "Все": "All",
    "Найти": "Search",
    "Поиск треков...": "Searching tracks...",
    "Введите запрос для поиска треков.": "Enter a query to search tracks.",
    "Загрузить ещё": "Load more",

    // ИИ-Диджей
    "Качество · 8B": "Quality · 8B",
    "Быстрый · 4B": "Fast · 4B",
    "Жанр, настроение или исполнитель и трек": "Genre, mood, or artist & track",
    "10 треков агрессивного фонка для игры": "10 aggressive phonk tracks for gaming",
    "Спокойный lo-fi для работы": "Chill lo-fi for work",
    "Synthwave 80-х": "80s Synthwave",
    "Тёмный техно-сет": "Dark techno set",
    "Источник": "Source",
    "Автозапуск": "Autoplay",
    "Подобрать треки": "Generate tracks",
    "Подбор треков...": "Generating tracks...",
    "Сохранить подборку как плейлист для офлайн-синхронизации":
      "Save mix as a playlist for offline sync",
    "Сохранить плейлист": "Save playlist",

    // Очередь и плейлисты
    "Очистить": "Clear",
    "Воспроизвести": "Play",
    "Удалить": "Delete",
    "Название нового плейлиста": "New playlist name",
    "Создать": "Create",
    "Ссылка на плейлист YouTube или SoundCloud": "YouTube or SoundCloud playlist URL",
    "Импорт по ссылке": "Import URL",
    "Добавить в плейлист": "Add to playlist",
    "Добавить": "Add",
    "Удалить из плейлиста": "Remove from playlist",
    "Загрузка плейлистов...": "Loading playlists...",

    // Таблица треков
    "НАЗВАНИЕ": "TITLE",
    "ИСПОЛНИТЕЛЬ": "ARTIST",
    "ВРЕМЯ": "TIME",
    "Название": "Title",
    "Исполнитель": "Artist",
    "Время": "Time",

    // Android / Wi-Fi (ПК)
    "Обновить": "Refresh",
    "Подключение Android по Wi-Fi": "Connect Android over Wi-Fi",
    "Копировать": "Copy",
    "Отсканируйте QR-код на Android или откройте адрес в Chrome (в одной Wi-Fi сети) → меню → «Добавить на главный экран».":
      "Scan the QR code on Android or open the URL in Chrome (same Wi-Fi) → menu → \"Add to Home Screen\".",
    "Подготовка треков...": "Preparing tracks...",

    // Итоги
    "Твой вайб · Итоги": "Your Vibe · Recap",
    "Собрать плейлист из моих хитов": "Create playlist from top hits",
    "Минут прослушано": "Minutes listened",
    "Прослушиваний": "Plays",
    "Лайков": "Likes",
    "Треков в библиотеке": "Library tracks",
    "Топ исполнителей": "Top artists",
    "Твои главные хиты": "Your top hits",

    // Настройки (Язык)
    "Язык интерфейса": "Interface language",
    "Язык / Language": "Language",
    "Авто (Система)": "Auto (System)",
    "Авто": "Auto",

    // Настройки (ПК)
    "ИИ-модель (Локальная Ollama или Облачный API)": "AI Model (Local Ollama or Cloud API)",
    "Ollama (ПК)": "Ollama (PC)",
    "URL сервера Ollama": "Ollama server URL",
    "Установленная модель Ollama": "Installed Ollama model",
    "Обновить список": "Refresh list",
    "qwen3-vl:8b-instruct (по умолчанию)": "qwen3-vl:8b-instruct (default)",
    "qwen3-vl:4b-instruct (быстрый режим)": "qwen3-vl:4b-instruct (fast mode)",
    "Другая модель...": "Custom model...",
    "Имя модели вручную": "Custom model name",
    "Скачать любую модель прямо в Ollama": "Pull any model directly into Ollama",
    "Например: qwen3:8b, llama3.2, mistral": "e.g. qwen3:8b, llama3.2, mistral",
    "Скачать": "Download",
    "Подготовка...": "Preparing...",
    "Groq (бесплатно)": "Groq (free)",
    "API Base URL (OpenAI-совместимый)": "API Base URL (OpenAI-compatible)",
    "Имя модели API": "API model name",
    "Сеть и прокси": "Network & Proxy",
    "Найти локальный прокси": "Detect local proxy",
    "HTTP / SOCKS5 прокси": "HTTP / SOCKS5 proxy",
    "Звук и воспроизведение": "Audio & Playback",
    "Плавное сведение треков (Crossfade)": "Crossfade",
    "0 с — выключено. При 1–8 с следующий трек плавно накладывается без пауз.":
      "0s — off. At 1–8s the next track blends in smoothly without gaps.",
    "Автовыравнивание громкости (Loudness Normalization)": "Loudness Normalization",
    "Автовыравнивание громкости": "Loudness Normalization",
    "Стиль переходов в караоке": "Karaoke transition style",
    "Плавный (по умолчанию)": "Smooth (default)",
    "Кинематографичный (размытие неактивных)": "Cinematic (blur inactive)",
    "Сдвиг с полоской-акцентом": "Slide with accent bar",
    "Мгновенный (без анимации)": "Instant (no animation)",
    "Приглушать музыку, когда говорят в Discord / играх":
      "Duck music when people speak in Discord / games",
    "Процессы для отслеживания голоса (через запятую)": "Voice apps to monitor (comma-separated)",
    "Показывать текущий трек в Discord Rich Presence": "Show current track in Discord Rich Presence",
    "Discord Application Client ID (создайте «Pulse» на discord.com/developers)":
      "Discord Application Client ID (create \"Pulse\" at discord.com/developers)",
    "Например: 1234567890123456789": "e.g. 1234567890123456789",
    "Глобальные горячие клавиши Windows (работают в играх)":
      "Global Windows hotkeys (work in games)",
    "Пауза / Воспроизведение": "Play / Pause",
    "Следующий трек": "Next track",
    "Предыдущий трек": "Previous track",
    "Лайкнуть текущий трек": "Like current track",
    "Genius и Community Lyrics Hub": "Genius & Community Lyrics Hub",
    "Обновить текст": "Refresh lyrics",
    "Genius API Token (опционально)": "Genius API Token (optional)",
    "Публичный поиск, если не указан": "Public search if empty",
    "Pulse Community Lyrics Hub URL (общая база караоке)":
      "Pulse Community Lyrics Hub URL (shared karaoke DB)",
    "Например: http://127.0.0.1:8790 или https://hub.example.com":
      "e.g. http://127.0.0.1:8790 or https://hub.example.com",
    "Автоматически делиться моим ИИ-караоке с сообществом (только JSON таймкодов)":
      "Automatically share my AI karaoke with the community (timestamps JSON only)",
    "Локальное ИИ-караоке на ПК (PyTorch CUDA ~2.5 ГБ + Whisper ~500 МБ)":
      "Local AI Karaoke on PC (PyTorch CUDA ~2.5 GB + Whisper ~500 MB)",
    "Проверка...": "Checking...",
    "Установлено": "Installed",
    "Не установлено": "Not installed",
    "Нужно, если вы хотите сами генерировать точные таймкоды караоке для редких ремиксов, sped up и андеграунд-треков, которых нет в общей базе, и делиться ими с другими пользователями.":
      "Needed if you want to generate accurate karaoke timestamps locally for rare remixes, sped up, and underground tracks not in the community DB, and share them with others.",
    "Установить PyTorch CUDA + Whisper": "Install PyTorch CUDA + Whisper",
    "Сохранить": "Save",
    "Проверить Ollama": "Check Ollama",

    // Панель текста / караоке
    "Текст песни": "Lyrics",
    "Трек не выбран": "No track selected",
    "Сохранить карточку цитаты (PNG)": "Save quote card (PNG)",
    "Перевести текст на русский (Ollama)": "Translate lyrics (AI)",
    "Закрыть": "Close",
    "Исполнитель - Трек": "Artist - Track",
    "Тайминг (ПКМ по строке)": "Timing (Right-click line)",
    "Кликните правой кнопкой мыши по текущей строчке, чтобы мгновенно подстроить караоке":
      "Right-click the current line to instantly align karaoke timing",
    "Сбросить сдвиг": "Reset offset",
    "Пересчитать ИИ": "Re-sync AI",
    "Пересчитать таймкоды через ИИ заново": "Re-calculate timestamps with AI",
    "Тайминг точный (подтвердить в Hub)": "Timing accurate (upvote in Hub)",
    "Тайминг сбит (сообщить в Hub)": "Timing off (downvote in Hub)",
    "Поиск текста...": "Searching lyrics...",
    "Включите трек для отображения текста.": "Play a track to view lyrics.",
    "ИИ-синхронизация (Караоке)": "AI Sync (Karaoke)",
    "Обычный текст (таймкоды не найдены)": "Plain lyrics (no timestamps found)",
    "ИИ-караоке (синхронизировать)": "AI Karaoke (sync)",
    "К текущей строке": "Jump to current line",

    // Нижняя панель и модалки
    "Нет активного трека": "No active track",
    "Нравится": "Like",
    "Не рекомендовать": "Dislike",
    "В плейлист": "Add to playlist",
    "Скачать MP3": "Download MP3",
    "Перемешивание": "Shuffle",
    "Воспроизвести / Пауза": "Play / Pause",
    "Повтор: выкл": "Repeat: off",
    "Auto-Radio: продолжать похожими треками": "Auto-Radio: continue with similar tracks",
    "Полноэкранный Zen / Караоке (F)": "Fullscreen Zen / Karaoke (F)",
    "Мини-плеер поверх окон": "Always-on-top Mini Player",
    "Таймер сна (15 / 30 / 60 мин)": "Sleep timer (15 / 30 / 60 min)",
    "Эквалайзер": "Equalizer",
    "Без звука": "Mute",
    "Скорость (Slowed / Speed Up)": "Speed (Slowed / Speed Up)",
    "Reverb / Эхо": "Reverb / Echo",
    "Режим «Минус / Караоке» (убрать вокал)": "Vocal Remover (Karaoke mode)",
    "Закрыть (Esc)": "Close (Esc)",
    "Поиск треков, плейлистов или команд (Ctrl+K)...":
      "Search tracks, playlists or commands (Ctrl+K)...",

    // Мобильное приложение (Android)
    "Офлайн": "Offline",
    "Онлайн": "Online",
    "Караоке": "Karaoke",
    "Звук / EQ": "Sound / EQ",
    "Синк": "Sync",
    "Нет трека": "No track",
    "Выберите трек в плейлисте": "Select a track from a playlist",
    "Перевод (API)": "Translate (API)",
    "ИИ-караоке (API)": "AI Karaoke (API)",
    "5-полосный эквалайзер": "5-Band Equalizer",
    "Скорость": "Speed",
    "Кроссфейд": "Crossfade",
    "Таймер сна": "Sleep Timer",
    "Выкл": "Off",
    "15 мин": "15 min",
    "30 мин": "30 min",
    "60 мин": "60 min",
    "Память офлайн-кэша": "Offline Cache Storage",
    "Подсчёт...": "Calculating...",
    "Очистить лишнее": "Clean unused",
    "Синхронизация с ПК по Wi-Fi": "Sync with PC over Wi-Fi",
    "Адрес ПК (IP и порт)": "PC Address (IP & port)",
    "Синхронизация с ПК": "Sync with PC",
    "Сохранить IP": "Save IP",
    "Облачный ИИ (API) и Community Hub": "Cloud AI (API) & Community Hub",
    "API Key (для перевода и Groq Whisper караоке)":
      "API Key (for translation & Groq Whisper karaoke)",
    "Модель перевода": "Translation model",
    "Pulse Community Lyrics Hub URL (опционально)":
      "Pulse Community Lyrics Hub URL (optional)",
    "Сохранить настройки API": "Save API settings",
    "Перемешать": "Shuffle",
    "Назад": "Previous",
    "Старт/Пауза": "Play/Pause",
    "Вперёд": "Next",
    "Повтор": "Repeat",
  };

  function detectSystemLang() {
    const candidates = Array.isArray(navigator.languages) && navigator.languages.length
      ? navigator.languages
      : [navigator.language || navigator.userLanguage || "en"];
    const first = String(candidates[0] || "en").toLowerCase();
    return first.startsWith("ru") ? "ru" : "en";
  }

  function getLangMode() {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "ru" || saved === "en" || saved === "auto") return saved;
    return "auto";
  }

  function getLang() {
    const mode = getLangMode();
    return mode === "auto" ? detectSystemLang() : mode;
  }

  function translateText(ruStr) {
    if (!ruStr) return ruStr;
    if (getLang() === "ru") return ruStr;
    const trimmed = ruStr.trim();
    if (RU_TO_EN[trimmed]) {
      return ruStr.replace(trimmed, RU_TO_EN[trimmed]);
    }
    return ruStr;
  }

  function translateElement(el) {
    if (!el || el.nodeType !== 1) return;
    if (el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "CODE") return;
    if (el.closest && el.closest("#lyrics-lines, #lyrics-text, #zen-lyrics, #k-lines")) return;

    const lang = getLang();

    // 1. placeholder
    if (el.hasAttribute("placeholder")) {
      if (!el.dataset.i18nOrigPh) {
        el.dataset.i18nOrigPh = el.getAttribute("placeholder") || "";
      }
      const origPh = el.dataset.i18nOrigPh;
      const nextPh = lang === "en" ? (RU_TO_EN[origPh.trim()] || origPh) : origPh;
      if (el.getAttribute("placeholder") !== nextPh) {
        el.setAttribute("placeholder", nextPh);
      }
    }

    // 2. title
    if (el.hasAttribute("title")) {
      if (!el.dataset.i18nOrigTitle) {
        el.dataset.i18nOrigTitle = el.getAttribute("title") || "";
      }
      const origTitle = el.dataset.i18nOrigTitle;
      const nextTitle = lang === "en" ? (RU_TO_EN[origTitle.trim()] || origTitle) : origTitle;
      if (el.getAttribute("title") !== nextTitle) {
        el.setAttribute("title", nextTitle);
      }
    }

    // 3. Leaf text nodes (только если внутри нет дочерних элементов, либо это option)
    const isLeaf = el.children.length === 0;
    if (isLeaf && el.textContent && el.textContent.trim()) {
      const cur = el.textContent.trim();
      if (!el.dataset.i18nOrig) {
        if (RU_TO_EN[cur]) {
          el.dataset.i18nOrig = cur;
        }
      }
      const orig = el.dataset.i18nOrig;
      if (orig && RU_TO_EN[orig]) {
        // Если приложение динамически подставило новое значение (например, название трека), не затираем его!
        if (cur !== orig && cur !== RU_TO_EN[orig]) {
          delete el.dataset.i18nOrig;
          return;
        }
        const nextTxt = lang === "en" ? RU_TO_EN[orig] : orig;
        if (cur !== nextTxt) {
          el.textContent = nextTxt;
        }
      }
    }
  }

  function applyI18n(root = document.body) {
    const lang = getLang();
    document.documentElement.lang = lang;
    if (!root) return;
    const nodes = root.querySelectorAll("*");
    for (let i = 0; i < nodes.length; i++) {
      translateElement(nodes[i]);
    }
    updateLangControls();
  }

  function updateLangControls() {
    const mode = getLangMode();
    const sys = detectSystemLang();
    const lang = getLang();

    document.querySelectorAll("[data-lang-mode]").forEach((btn) => {
      const active = btn.dataset.langMode === mode;
      btn.classList.toggle("is-active", active);
      btn.classList.toggle("active", active);
    });

    const sysHint = document.getElementById("lang-system-hint");
    if (sysHint) {
      sysHint.textContent =
        lang === "en"
          ? `System language detected: ${sys.toUpperCase()}`
          : `Системный язык: ${sys.toUpperCase()}`;
    }
    const mSysHint = document.getElementById("m-lang-system-hint");
    if (mSysHint) {
      mSysHint.textContent =
        lang === "en"
          ? `System language: ${sys.toUpperCase()}`
          : `Системный язык: ${sys.toUpperCase()}`;
    }
  }

  function setLang(mode) {
    const clean = mode === "ru" || mode === "en" ? mode : "auto";
    localStorage.setItem(STORAGE_KEY, clean);
    applyI18n(document.body);
    window.dispatchEvent(new CustomEvent("pulse:langchange", { detail: { mode: clean, lang: getLang() } }));
  }

  function bindLangButtons() {
    document.querySelectorAll("[data-lang-mode]").forEach((btn) => {
      if (btn.dataset.i18nBound) return;
      btn.dataset.i18nBound = "1";
      btn.addEventListener("click", () => {
        setLang(btn.dataset.langMode);
      });
    });
  }

  let observerTimer = null;
  function startObserver() {
    if (!document.body || typeof MutationObserver === "undefined") return;
    const obs = new MutationObserver(() => {
      if (getLang() !== "en") return;
      if (observerTimer) return;
      observerTimer = setTimeout(() => {
        observerTimer = null;
        applyI18n(document.body);
      }, 80);
    });
    obs.observe(document.body, { childList: true, subtree: true });
  }

  window.PulseI18n = {
    getLang,
    getLangMode,
    detectSystemLang,
    setLang,
    t: translateText,
    apply: applyI18n,
  };
  window.t = translateText;

  function boot() {
    bindLangButtons();
    applyI18n(document.body);
    startObserver();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
