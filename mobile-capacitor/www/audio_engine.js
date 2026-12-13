(() => {
  const STORAGE_KEY = "pulse_audio_engine_v1";

  const EQ_BANDS = [
    { freq: 60, type: "lowshelf", label: "60 Гц" },
    { freq: 230, type: "peaking", label: "230 Гц", q: 1.0 },
    { freq: 910, type: "peaking", label: "910 Гц", q: 1.0 },
    { freq: 3600, type: "peaking", label: "3.6 кГц", q: 1.0 },
    { freq: 14000, type: "highshelf", label: "14 кГц" },
  ];

  const EQ_PRESETS = {
    flat: { label: "Flat", gains: [0, 0, 0, 0, 0] },
    bass: { label: "Bass Boost", gains: [6.5, 4.0, -1.0, 1.5, 3.0] },
    vocal: { label: "Vocal", gains: [-2.0, 1.5, 4.5, 3.5, 1.0] },
  };

  function loadSettings() {
    const defaults = {
      crossfadeSec: 3,
      normalize: true,
      eqPreset: "flat",
      eqGains: [0, 0, 0, 0, 0],
      playbackRate: 1.0,
      reverbPercent: 0,
      vocalRemover: false,
    };
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (!parsed || typeof parsed !== "object") return defaults;
      return {
        crossfadeSec: Math.max(0, Math.min(8, Number(parsed.crossfadeSec ?? defaults.crossfadeSec))),
        normalize: parsed.normalize !== false,
        eqPreset: typeof parsed.eqPreset === "string" ? parsed.eqPreset : "flat",
        eqGains:
          Array.isArray(parsed.eqGains) && parsed.eqGains.length === 5
            ? parsed.eqGains.map((v) => Math.max(-12, Math.min(12, Number(v) || 0)))
            : defaults.eqGains,
        playbackRate: Math.max(0.8, Math.min(1.25, Number(parsed.playbackRate ?? 1.0) || 1.0)),
        reverbPercent: Math.max(0, Math.min(100, Number(parsed.reverbPercent ?? 0) || 0)),
        vocalRemover: Boolean(parsed.vocalRemover),
      };
    } catch {
      return defaults;
    }
  }

  function createWarmReverbImpulse(ctx, durationSec = 2.6, decay = 2.7) {
    const rate = ctx.sampleRate;
    const length = Math.max(1, Math.floor(rate * durationSec));
    const impulse = ctx.createBuffer(2, length, rate);
    for (let ch = 0; ch < 2; ch++) {
      const data = impulse.getChannelData(ch);
      let prev = 0;
      for (let i = 0; i < length; i++) {
        const t = i / length;
        const env = Math.pow(1 - t, decay);
        const white = Math.random() * 2 - 1;
        // Мягкое сглаживание высоких частот для тёплого атмосферного Slowed+Reverb
        prev = prev * 0.62 + white * 0.38;
        data[i] = prev * env;
      }
    }
    return impulse;
  }

  function applyDeckPitchAndRate(deck, rate) {
    try {
      deck.preservesPitch = false;
      deck.mozPreservesPitch = false;
      deck.webkitPreservesPitch = false;
      deck.defaultPlaybackRate = rate;
      deck.playbackRate = rate;
    } catch {}
  }

  class PulseAudioEngine {
    constructor() {
      this.settings = loadSettings();
      this.volumeValue = 0.8;
      this.mutedValue = false;
      this.ducked = false;

      this.decks = [this._createDeck(), this._createDeck()];
      this.activeIdx = 0;
      this.fadeTimer = null;
      this.crossfadeFired = false;

      this.ctx = null;
      this.sources = [null, null];
      this.deckGains = [null, null];
      this.masterGain = null;
      this.duckGain = null;
      this.normalPassGain = null;
      this.vrPassGain = null;
      this.eqNodes = [];
      this.dryGain = null;
      this.wetGain = null;
      this.convolver = null;
      this.reverbMix = null;
      this.compressor = null;
      this.analyser = null;
      this.freqBuffer = null;
      this.graphReady = false;

      this.listeners = {
        playing: [],
        waiting: [],
        pause: [],
        ended: [],
        error: [],
        timeupdate: [],
        crossfade: [],
      };

      this._bindDeckEvents(0);
      this._bindDeckEvents(1);
    }

    _createDeck() {
      const a = document.createElement("audio");
      a.preload = "auto";
      a.crossOrigin = "anonymous";
      a.volume = 1;
      applyDeckPitchAndRate(a, this.settings.playbackRate);
      return a;
    }

    _saveSettings() {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.settings));
      } catch {}
    }

    _ensureGraph() {
      if (this.graphReady) {
        if (this.ctx && this.ctx.state === "suspended") {
          this.ctx.resume().catch(() => {});
        }
        return;
      }
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;

      try {
        const ctx = new AudioCtx();
        this.ctx = ctx;

        this.masterGain = ctx.createGain();
        this.masterGain.gain.value = this.mutedValue ? 0 : this.volumeValue;

        // Узел геймерского Audio Ducking (плавно приглушает до 20% при речи в Discord)
        this.duckGain = ctx.createGain();
        this.duckGain.gain.value = this.ducked ? 0.2 : 1.0;

        // 5-полосный эквалайзер
        this.eqNodes = EQ_BANDS.map((band, i) => {
          const filter = ctx.createBiquadFilter();
          filter.type = band.type;
          filter.frequency.value = band.freq;
          if (band.q) filter.Q.value = band.q;
          filter.gain.value = this.settings.eqGains[i] || 0;
          return filter;
        });

        // Reverb (ConvolverNode + Dry/Wet баланс)
        this.convolver = ctx.createConvolver();
        this.convolver.buffer = createWarmReverbImpulse(ctx);
        this.dryGain = ctx.createGain();
        this.wetGain = ctx.createGain();
        this.reverbMix = ctx.createGain();
        this._applyReverbGains(true);

        // Автовыравнивание громкости (мягкий лимитер)
        this.compressor = ctx.createDynamicsCompressor();
        this.compressor.threshold.value = -18;
        this.compressor.knee.value = 12;
        this.compressor.ratio.value = 4;
        this.compressor.attack.value = 0.005;
        this.compressor.release.value = 0.25;

        // Анализатор спектра для минималистичного монохромного визуализатора
        this.analyser = ctx.createAnalyser();
        this.analyser.fftSize = 128;
        this.analyser.smoothingTimeConstant = 0.82;
        this.freqBuffer = new Uint8Array(this.analyser.frequencyBinCount);

        // Каналы A и B -> masterGain -> duckGain -> EQ[0..4]
        for (let i = 0; i < 2; i++) {
          const src = ctx.createMediaElementSource(this.decks[i]);
          const gain = ctx.createGain();
          gain.gain.value = i === this.activeIdx ? 1 : 0;
          src.connect(gain);
          gain.connect(this.masterGain);
          this.sources[i] = src;
          this.deckGains[i] = gain;
        }

        this.masterGain.connect(this.duckGain);

        // Режим «Минус / Караоке» (вычитание центрального канала L-R + сохранение баса <150 Гц)
        this.normalPassGain = ctx.createGain();
        this.vrPassGain = ctx.createGain();
        this.normalPassGain.gain.value = this.settings.vocalRemover ? 0 : 1;
        this.vrPassGain.gain.value = this.settings.vocalRemover ? 1 : 0;

        this.duckGain.connect(this.normalPassGain);
        this.normalPassGain.connect(this.eqNodes[0]);

        const splitter = ctx.createChannelSplitter(2);
        const leftGain = ctx.createGain();
        const rightInvGain = ctx.createGain();
        leftGain.gain.value = 0.85;
        rightInvGain.gain.value = -0.85;

        const bassKeep = ctx.createBiquadFilter();
        bassKeep.type = "lowpass";
        bassKeep.frequency.value = 150;
        const bassGain = ctx.createGain();
        bassGain.gain.value = 0.72;

        this.duckGain.connect(splitter);
        splitter.connect(leftGain, 0);
        splitter.connect(rightInvGain, 1);
        leftGain.connect(this.vrPassGain);
        rightInvGain.connect(this.vrPassGain);

        this.duckGain.connect(bassKeep);
        bassKeep.connect(bassGain);
        bassGain.connect(this.vrPassGain);

        this.vrPassGain.connect(this.eqNodes[0]);

        for (let i = 0; i < this.eqNodes.length - 1; i++) {
          this.eqNodes[i].connect(this.eqNodes[i + 1]);
        }

        const lastEq = this.eqNodes[this.eqNodes.length - 1];
        lastEq.connect(this.dryGain);
        lastEq.connect(this.convolver);
        this.convolver.connect(this.wetGain);
        this.dryGain.connect(this.reverbMix);
        this.wetGain.connect(this.reverbMix);

        this.graphReady = true;
        this._rewireNormalizer();
      } catch {
        this.graphReady = false;
      }
    }

    _applyReverbGains(immediate = false) {
      if (!this.dryGain || !this.wetGain || !this.ctx) return;
      const wet = Math.max(0, Math.min(1, (this.settings.reverbPercent || 0) / 100));
      const dryVal = 1.0 - wet * 0.45;
      const wetVal = wet * 0.85;
      if (immediate) {
        this.dryGain.gain.value = dryVal;
        this.wetGain.gain.value = wetVal;
      } else {
        const now = this.ctx.currentTime;
        this.dryGain.gain.setTargetAtTime(dryVal, now, 0.03);
        this.wetGain.gain.setTargetAtTime(wetVal, now, 0.03);
      }
    }

    _rewireNormalizer() {
      if (!this.graphReady || !this.reverbMix) return;
      try {
        this.reverbMix.disconnect();
        this.compressor.disconnect();
        if (this.analyser) this.analyser.disconnect();
      } catch {}

      const sink = this.analyser || this.ctx.destination;
      if (this.settings.normalize) {
        this.reverbMix.connect(this.compressor);
        this.compressor.connect(sink);
      } else {
        this.reverbMix.connect(sink);
      }
      if (this.analyser) {
        this.analyser.connect(this.ctx.destination);
      }
    }

    getFrequencyData() {
      if (!this.graphReady || !this.analyser || !this.freqBuffer) return null;
      this.analyser.getByteFrequencyData(this.freqBuffer);
      return this.freqBuffer;
    }

    _bindDeckEvents(idx) {
      const deck = this.decks[idx];
      const forward = (evName) => () => {
        if (idx !== this.activeIdx) return;
        this._emit(evName);
      };

      deck.addEventListener("loadedmetadata", () => {
        applyDeckPitchAndRate(deck, this.settings.playbackRate);
      });
      deck.addEventListener("playing", () => {
        applyDeckPitchAndRate(deck, this.settings.playbackRate);
        if (idx === this.activeIdx) this._emit("playing");
      });
      deck.addEventListener("waiting", forward("waiting"));
      deck.addEventListener("pause", forward("pause"));
      deck.addEventListener("ended", forward("ended"));
      deck.addEventListener("error", forward("error"));
      deck.addEventListener("timeupdate", () => {
        if (idx !== this.activeIdx) return;
        this._emit("timeupdate");

        const fadeSec = this.settings.crossfadeSec;
        const dur = deck.duration;
        const rate = this.settings.playbackRate || 1.0;
        if (
          fadeSec > 0 &&
          !this.crossfadeFired &&
          !deck.paused &&
          Number.isFinite(dur) &&
          dur > fadeSec * rate + 4
        ) {
          const remainingRealSec = (dur - deck.currentTime) / rate;
          if (remainingRealSec > 0.1 && remainingRealSec <= fadeSec) {
            this.crossfadeFired = true;
            this._emit("crossfade");
          }
        }
      });
    }

    _emit(eventName, payload) {
      const list = this.listeners[eventName] || [];
      for (const fn of list) {
        try {
          fn(payload);
        } catch {}
      }
    }

    addEventListener(eventName, fn) {
      if (this.listeners[eventName]) {
        this.listeners[eventName].push(fn);
      }
    }

    get activeDeck() {
      return this.decks[this.activeIdx];
    }

    get currentTime() {
      return this.activeDeck.currentTime || 0;
    }

    set currentTime(val) {
      this.activeDeck.currentTime = val;
      this.crossfadeFired = false;
    }

    get duration() {
      return this.activeDeck.duration;
    }

    get paused() {
      return this.activeDeck.paused;
    }

    get error() {
      return this.activeDeck.error;
    }

    get playbackRate() {
      return this.settings.playbackRate;
    }

    get volume() {
      return this.volumeValue;
    }

    set volume(val) {
      this.volumeValue = Math.max(0, Math.min(1, Number(val) || 0));
      if (this.graphReady && this.masterGain) {
        const target = this.mutedValue ? 0 : this.volumeValue;
        this.masterGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.015);
      } else {
        const factor = this.ducked ? 0.2 : 1.0;
        this.decks.forEach((d) => {
          d.volume = this.mutedValue ? 0 : this.volumeValue * factor;
        });
      }
    }

    get muted() {
      return this.mutedValue;
    }

    set muted(flag) {
      this.mutedValue = Boolean(flag);
      if (this.graphReady && this.masterGain) {
        const target = this.mutedValue ? 0 : this.volumeValue;
        this.masterGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.015);
      } else {
        this.decks.forEach((d) => {
          d.muted = this.mutedValue;
        });
      }
    }

    setCrossfade(sec) {
      this.settings.crossfadeSec = Math.max(0, Math.min(8, Number(sec) || 0));
      this._saveSettings();
    }

    setNormalization(enabled) {
      this.settings.normalize = Boolean(enabled);
      this._saveSettings();
      this._rewireNormalizer();
    }

    setPlaybackRate(rate) {
      const clamped = Math.max(0.8, Math.min(1.25, Math.round(Number(rate) * 100) / 100));
      this.settings.playbackRate = clamped;
      this._saveSettings();
      this.decks.forEach((d) => applyDeckPitchAndRate(d, clamped));
    }

    setReverb(percent) {
      const clamped = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
      this.settings.reverbPercent = clamped;
      this._saveSettings();
      if (this.graphReady) {
        this._applyReverbGains(false);
      }
    }

    setVocalRemover(enabled) {
      this.settings.vocalRemover = Boolean(enabled);
      this._saveSettings();
      if (this.graphReady && this.normalPassGain && this.vrPassGain && this.ctx) {
        const now = this.ctx.currentTime;
        this.normalPassGain.gain.setTargetAtTime(this.settings.vocalRemover ? 0 : 1, now, 0.03);
        this.vrPassGain.gain.setTargetAtTime(this.settings.vocalRemover ? 1 : 0, now, 0.03);
      }
    }

    setDucking(active) {
      const isDucked = Boolean(active);
      if (this.ducked === isDucked) return;
      this.ducked = isDucked;
      if (this.graphReady && this.duckGain && this.ctx) {
        const now = this.ctx.currentTime;
        const target = isDucked ? 0.2 : 1.0;
        const ramp = isDucked ? 0.18 : 0.45;
        this.duckGain.gain.cancelScheduledValues(now);
        this.duckGain.gain.setValueAtTime(this.duckGain.gain.value, now);
        this.duckGain.gain.linearRampToValueAtTime(target, now + ramp);
      } else {
        const factor = isDucked ? 0.2 : 1.0;
        this.decks.forEach((d) => {
          d.volume = this.mutedValue ? 0 : this.volumeValue * factor;
        });
      }
    }

    setBandGain(index, db) {
      if (index < 0 || index >= 5) return;
      const clamped = Math.max(-12, Math.min(12, Math.round(Number(db) * 10) / 10));
      this.settings.eqGains[index] = clamped;
      this.settings.eqPreset = "custom";
      this._saveSettings();
      if (this.graphReady && this.eqNodes[index]) {
        this.eqNodes[index].gain.setTargetAtTime(clamped, this.ctx.currentTime, 0.02);
      }
    }

    applyPreset(presetName) {
      const preset = EQ_PRESETS[presetName];
      if (!preset) return;
      this.settings.eqPreset = presetName;
      this.settings.eqGains = [...preset.gains];
      this._saveSettings();
      if (this.graphReady) {
        preset.gains.forEach((db, i) => {
          if (this.eqNodes[i]) {
            this.eqNodes[i].gain.setTargetAtTime(db, this.ctx.currentTime, 0.02);
          }
        });
      }
    }

    playUrl(url, { crossfade = false } = {}) {
      this._ensureGraph();
      if (this.fadeTimer) {
        clearTimeout(this.fadeTimer);
        this.fadeTimer = null;
      }

      const prevIdx = this.activeIdx;
      const prevDeck = this.decks[prevIdx];
      const fadeSec = crossfade ? this.settings.crossfadeSec : 0;
      const canCrossfade = fadeSec > 0 && !prevDeck.paused && prevDeck.src;

      if (canCrossfade) {
        const nextIdx = 1 - prevIdx;
        const nextDeck = this.decks[nextIdx];
        this.activeIdx = nextIdx;
        this.crossfadeFired = false;

        nextDeck.src = url;
        nextDeck.load();
        applyDeckPitchAndRate(nextDeck, this.settings.playbackRate);

        if (this.graphReady && this.ctx) {
          const now = this.ctx.currentTime;
          const prevGain = this.deckGains[prevIdx].gain;
          const nextGain = this.deckGains[nextIdx].gain;

          prevGain.cancelScheduledValues(now);
          prevGain.setValueAtTime(Math.max(0.0001, prevGain.value), now);
          prevGain.linearRampToValueAtTime(0.0001, now + fadeSec);

          nextGain.cancelScheduledValues(now);
          nextGain.setValueAtTime(0.0001, now);
          nextGain.linearRampToValueAtTime(1.0, now + fadeSec);
        } else {
          nextDeck.volume = this.mutedValue ? 0 : this.volumeValue * (this.ducked ? 0.2 : 1.0);
        }

        this.fadeTimer = setTimeout(() => {
          prevDeck.pause();
          prevDeck.removeAttribute("src");
          prevDeck.load();
          this.fadeTimer = null;
        }, Math.round(fadeSec * 1000) + 150);

        return nextDeck.play();
      }

      const otherIdx = 1 - this.activeIdx;
      const otherDeck = this.decks[otherIdx];
      otherDeck.pause();
      otherDeck.removeAttribute("src");
      otherDeck.load();

      this.crossfadeFired = false;
      const curDeck = this.activeDeck;
      if (this.graphReady && this.ctx) {
        const now = this.ctx.currentTime;
        this.deckGains[otherIdx].gain.cancelScheduledValues(now);
        this.deckGains[otherIdx].gain.setValueAtTime(0, now);
        this.deckGains[this.activeIdx].gain.cancelScheduledValues(now);
        this.deckGains[this.activeIdx].gain.setValueAtTime(1, now);
      } else {
        curDeck.volume = this.mutedValue ? 0 : this.volumeValue * (this.ducked ? 0.2 : 1.0);
      }

      curDeck.src = url;
      curDeck.load();
      applyDeckPitchAndRate(curDeck, this.settings.playbackRate);
      return curDeck.play();
    }

    play() {
      this._ensureGraph();
      applyDeckPitchAndRate(this.activeDeck, this.settings.playbackRate);
      return this.activeDeck.play();
    }

    pause() {
      this.decks.forEach((d) => d.pause());
    }
  }

  window.PulseAudioEngine = PulseAudioEngine;
  window.PULSE_EQ_BANDS = EQ_BANDS;
  window.PULSE_EQ_PRESETS = EQ_PRESETS;
})();
