# Pulse AI Player

**English** | [Русский](README.ru.md)

A minimalist, monochrome, ad-free music player for **Windows** and **Android** powered by local/cloud AI DJ, synchronized karaoke, a studio Web Audio engine, and encrypted offline Wi-Fi sync.

- **Website:** https://gavasikk667.github.io/pulse-ai-player/
- **Downloads (Windows EXE & signed Android APK):** [GitHub Releases](https://github.com/gavasikk667/pulse-ai-player/releases/latest)

---

## Features

- **YouTube & SoundCloud Search** — ad-free playback, strict non-music content filtering (blocks reactions, livestreams, reviews, long compilations), infinite "Load more", and playlist URL import.
- **My Wave & AI DJ** — endless personalized radio based on your likes, playlists, plays, and skips, with mood filters (*Any*, *Energetic*, *Chill*, *Night vibe*, *Remixes / Phonk*). Works with **any local Ollama model** or **any OpenAI-compatible Cloud API** (Groq, OpenRouter, Gemini, OpenAI, DeepSeek).
- **Synchronized Karaoke & Community Lyrics Hub** — LRC timestamps (LRCLIB), official Genius API support (optional token), optional local GPU AI karaoke (`stable-ts` + `faster-whisper`) for rare remixes/sped-up tracks, feat artist labels, 4 animation styles, Fullscreen Zen Mode (`F`), AI translation, and 1080×1080 PNG Quote Card export.
- **Studio Web Audio Engine (PC + Android)** — 0–8s Crossfade (dual A/B decks), Loudness Normalization, 5-band Equalizer (*Flat*, *Bass Boost*, *Vocal*), real-time Slowed + Reverb / Speed Up (`0.80x–1.25x` with pitch shift), Vocal Remover (Karaoke minus mode), and Sleep Timer.
- **Full Offline Mode on Android** — sync playlists, covers, "My Wave Offline" (20 pre-fetched tracks), and karaoke timestamps from your PC over local Wi-Fi. Supports lock screen & Bluetooth headset controls (Media Session API).
- **Windows Gamer Integrations** — global in-game hotkeys (`Ctrl+Alt+Space/Right/Left/L`), Core Audio Ducking for Discord/voice apps, Discord Rich Presence, system tray minimization, and Always-on-Top Mini-Player.
- **Auto Language Detection** — automatically detects system language (EN / RU) on Windows & Android with an instant switcher in Settings.

---

## Screenshots

### Search & Synchronized AI Karaoke
![Search and Synchronized Karaoke](docs/screenshots/en/karaoke.png)

### Fullscreen Zen / Karaoke Mode
![Fullscreen Zen Mode](docs/screenshots/en/zen.png)

### My Wave (Personal Endless Stream)
![My Wave](docs/screenshots/en/wave.png)

### AI DJ & 5-Band Web Audio Equalizer (Slowed + Reverb / Vocal Remover)
![AI DJ and Equalizer](docs/screenshots/en/aidj-eq.png)

### Android Offline App
<img src="docs/screenshots/mobile.png" alt="Android Offline App" width="280" />

---

## Quick Start

### Windows — Which Version Should I Choose?

| Version | File | Best for | Local GPU Karaoke (CUDA + Whisper) |
|---|---|---|---|
| **Portable EXE** | `PulseAIPlayer.exe` (~48 MB) | Most users — zero setup, no Python required, download & run | Uses Community Hub & LRCLIB |
| **Full Edition (ZIP)** | `Pulse-Windows.zip` | Power users with NVIDIA GPU who want local AI karaoke generation | Supported (optional `install_gpu_karaoke.bat`) |

- **Portable EXE:** Download `PulseAIPlayer.exe` from [GitHub Releases](https://github.com/gavasikk667/pulse-ai-player/releases/latest) and run it directly.
- **Full Edition (ZIP):** Download `Pulse-Windows.zip` from [GitHub Releases](https://github.com/gavasikk667/pulse-ai-player/releases/latest), extract it, and run `install.bat` (requires Python 3.11+ from [python.org](https://www.python.org/downloads/)). To add optional local GPU AI karaoke (~3 GB), run `install_gpu_karaoke.bat`.

### Android
- Download the signed `Pulse.apk` from [GitHub Releases](https://github.com/gavasikk667/pulse-ai-player/releases/latest).
- Verify integrity using `SHA256SUMS.txt`:
  ```powershell
  Get-FileHash .\Pulse.apk -Algorithm SHA256
  ```

### Build Android APK from Source
Requires Node.js 18+, JDK 17, and Android SDK:
```bash
cd mobile-capacitor
npm ci
npx cap sync android
cd android
./gradlew assembleRelease
```
For signed release builds, set `PULSE_ANDROID_KEYSTORE_FILE`, `PULSE_ANDROID_KEYSTORE_PASSWORD`, `PULSE_ANDROID_KEY_ALIAS`, and `PULSE_ANDROID_KEY_PASSWORD` (see `.env.example`).

---

## LAN Sync Security

- By default, the PC backend binds **only to `127.0.0.1`** and is unreachable from the network.
- Enabling **"Sync with phone (LAN)"** starts a dedicated **HTTPS** listener with a locally generated self-signed ECDSA P-256 certificate and requires a 32-byte Bearer pairing token (verified with constant-time comparison + brute-force rate limiting).
- **Browser warning ("Your connection is not private"):** expected when opening the self-signed local certificate in a browser. Traffic is still encrypted; for maximum protection use the **Pulse Android app (`Pulse.apk`)**, which enforces **SHA-256 certificate pinning** (`cleartextTrafficPermitted="false"`).
- **Manual verification in Chrome:** copy the PC certificate's **SHA-256 fingerprint** in Pulse Settings → tap *"Not secure"* in Chrome → *"Certificate details"* → compare the SHA-256 fingerprint.
- **Public Wi-Fi warning:** keep LAN sync disabled on public Wi-Fi networks (cafes, hotels, airports).

---

## Privacy & Data

- **Local-first by default:** playlists, listening history, reactions, settings, and API keys are stored **strictly locally** (`data/pulse_player.db` on PC, `IndexedDB` / `localStorage` on Android).
- **Opt-in Community Hub sharing:** sharing AI-generated karaoke timestamps to Pulse Community Lyrics Hub is **disabled by default**. When explicitly enabled, only `track_id`, title, artist, and line timestamps JSON are uploaded — never audio files, playlists, history, or API keys.
- **No raw IPs stored:** the Hub server only uses salted SHA-256 hashes for rate limiting and anti-spam voting.

---

## Disclaimer

Pulse AI Player is provided strictly for **personal, non-commercial use** and educational purposes. This project does not host or distribute copyrighted audio files. Users are solely responsible for complying with the Terms of Service of third-party platforms (YouTube, SoundCloud, Genius, LRCLIB, etc.) and applicable copyright laws in their jurisdiction.

---

## DMCA / Content Removal

If you are a rights holder and believe an entry in a deployed **Pulse Community Lyrics Hub** instance infringes your rights, please open an issue tagged `[DMCA / Takedown]` with the `track_id` so the Hub administrator can immediately remove it via `DELETE /api/hub/admin/lyrics/{track_id}`.

---

## License

Licensed under the **MIT License** — see [LICENSE](LICENSE).
