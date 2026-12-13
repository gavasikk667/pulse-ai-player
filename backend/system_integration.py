from __future__ import annotations

import asyncio
import json
import threading
import time
from pathlib import Path
from typing import Any, AsyncIterator, Callable

# --- Потокобезопасная шина команд для SSE (/api/system/commands) ---
_SUBSCRIBERS_LOCK = threading.Lock()
_SUBSCRIBERS: set[tuple[asyncio.AbstractEventLoop, asyncio.Queue[str]]] = set()


def broadcast_command(cmd: str) -> None:
    """Мгновенно рассылает команду (play_pause, next, prev, like) всем подключённым окнам плеера."""
    payload = json.dumps({"cmd": cmd, "ts": time.time()}, ensure_ascii=False)
    with _SUBSCRIBERS_LOCK:
        targets = list(_SUBSCRIBERS)
    for loop, queue in targets:
        try:
            loop.call_soon_threadsafe(queue.put_nowait, payload)
        except Exception:
            pass


async def subscribe_commands() -> AsyncIterator[str]:
    """Асинхронный генератор SSE-событий для фронтенда."""
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue[str] = asyncio.Queue(maxsize=64)
    entry = (loop, queue)
    with _SUBSCRIBERS_LOCK:
        _SUBSCRIBERS.add(entry)
    try:
        # Первое приветственное сообщение, чтобы EventSource сразу перешёл в OPEN
        yield ": connected\n\n"
        while True:
            try:
                data = await asyncio.wait_for(queue.get(), timeout=20.0)
                yield f"data: {data}\n\n"
            except asyncio.TimeoutError:
                yield ": keepalive\n\n"
    finally:
        with _SUBSCRIBERS_LOCK:
            _SUBSCRIBERS.discard(entry)


# --- Глобальные горячие клавиши Windows (работают поверх полноэкранных игр и в любой раскладке) ---
class GlobalHotkeyManager:
    """Слушает Ctrl+Alt+Space / Right / Left / L через pynput (с учётом VK-кодов для EN/RU раскладок)."""

    def __init__(self, on_command: Callable[[str], None] = broadcast_command) -> None:
        self._on_command = on_command
        self._listener: Any = None
        self._pressed_ctrl = False
        self._pressed_alt = False
        self._last_fire: dict[str, float] = {}

    def _fire(self, cmd: str) -> None:
        now = time.monotonic()
        if now - self._last_fire.get(cmd, 0.0) < 0.25:
            return
        self._last_fire[cmd] = now
        try:
            self._on_command(cmd)
        except Exception:
            pass

    def start(self) -> bool:
        try:
            from pynput import keyboard
        except Exception:
            return False

        ctrl_keys = {keyboard.Key.ctrl, keyboard.Key.ctrl_l, keyboard.Key.ctrl_r}
        alt_keys = {keyboard.Key.alt, keyboard.Key.alt_l, keyboard.Key.alt_r, keyboard.Key.alt_gr}

        def on_press(key: Any) -> None:
            if key in ctrl_keys:
                self._pressed_ctrl = True
                return
            if key in alt_keys:
                self._pressed_alt = True
                return
            if not (self._pressed_ctrl and self._pressed_alt):
                return

            if key == keyboard.Key.space:
                self._fire("play_pause")
            elif key == keyboard.Key.right:
                self._fire("next")
            elif key == keyboard.Key.left:
                self._fire("prev")
            else:
                vk = getattr(key, "vk", None)
                char = getattr(key, "char", None)
                # 0x4C — физическая клавиша L (работает и в русской раскладке «Д»)
                if vk == 0x4C or (isinstance(char, str) and char.lower() in ("l", "д", "\x0c")):
                    self._fire("like")

        def on_release(key: Any) -> None:
            if key in ctrl_keys:
                self._pressed_ctrl = False
            elif key in alt_keys:
                self._pressed_alt = False

        try:
            self._listener = keyboard.Listener(on_press=on_press, on_release=on_release)
            self._listener.daemon = True
            self._listener.start()
            return True
        except Exception:
            self._listener = None
            return False

    def stop(self) -> None:
        if self._listener is not None:
            try:
                self._listener.stop()
            except Exception:
                pass
            self._listener = None


# --- Системный трей Windows (pystray + Pillow) ---
class SystemTrayController:
    def __init__(
        self,
        icon_path: Path,
        on_show: Callable[[], None],
        on_quit: Callable[[], None],
        on_command: Callable[[str], None] = broadcast_command,
    ) -> None:
        self._icon_path = icon_path
        self._on_show = on_show
        self._on_quit = on_quit
        self._on_command = on_command
        self._tray: Any = None

    def _load_image(self) -> Any:
        from PIL import Image, ImageDraw

        if self._icon_path.is_file():
            try:
                return Image.open(self._icon_path)
            except Exception:
                pass
        # Резервная монохромная иконка 64x64, если pulse.ico не найден
        img = Image.new("RGBA", (64, 64), (11, 11, 11, 255))
        draw = ImageDraw.Draw(img)
        bars = [(12, 26, 18, 38), (22, 16, 28, 48), (32, 10, 38, 54), (42, 20, 48, 44), (52, 28, 58, 36)]
        for box in bars:
            draw.rectangle(box, fill=(236, 236, 236, 255))
        return img

    def start(self) -> bool:
        try:
            import pystray
        except Exception:
            return False

        image = self._load_image()
        menu = pystray.Menu(
            pystray.MenuItem("Открыть плеер", lambda icon, item: self._on_show(), default=True),
            pystray.MenuItem("Пауза / Играть", lambda icon, item: self._on_command("play_pause")),
            pystray.MenuItem("Следующий трек", lambda icon, item: self._on_command("next")),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Выход", lambda icon, item: self._on_quit()),
        )
        self._tray = pystray.Icon("PulseAIPlayer", image, "Pulse", menu)
        try:
            self._tray.run_detached()
            return True
        except Exception:
            self._tray = None
            return False

    def stop(self) -> None:
        if self._tray is not None:
            try:
                self._tray.stop()
            except Exception:
                pass
            self._tray = None


# --- Геймерский Audio Ducking (Windows Core Audio API через pycaw + comtypes) ---
class AudioDuckingMonitor:
    """Отслеживает активность звука в Discord / голосовых приложениях и плавно приглушает плеер до 20%."""

    def __init__(self, on_command: Callable[[str], None] = broadcast_command) -> None:
        self._on_command = on_command
        self._lock = threading.Lock()
        self._enabled = False
        self._target_apps: set[str] = {"discord.exe"}
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._is_ducked = False
        self._last_active_ts = 0.0
        self._peak_threshold = 0.025
        self._release_delay_sec = 1.5

    def configure(self, enabled: bool, apps_csv: str = "") -> None:
        apps = {a.strip().lower() for a in (apps_csv or "").split(",") if a.strip()}
        if not apps:
            apps = {"discord.exe"}
        with self._lock:
            was_ducked = self._is_ducked
            self._enabled = bool(enabled)
            self._target_apps = apps
            if not self._enabled and was_ducked:
                self._is_ducked = False
                self._on_command("duck_off")
            if self._enabled and (self._thread is None or not self._thread.is_alive()):
                self._stop_event.clear()
                self._thread = threading.Thread(target=self._run_loop, daemon=True)
                self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        with self._lock:
            if self._is_ducked:
                self._is_ducked = False
                self._on_command("duck_off")

    def _run_loop(self) -> None:
        try:
            import comtypes
            from pycaw.pycaw import AudioUtilities, IAudioMeterInformation
        except Exception:
            return

        comtypes.CoInitialize()
        try:
            while not self._stop_event.is_set():
                with self._lock:
                    enabled = self._enabled
                    targets = set(self._target_apps)

                if not enabled:
                    time.sleep(0.5)
                    continue

                max_peak = 0.0
                try:
                    sessions = AudioUtilities.GetAllSessions()
                    for session in sessions:
                        proc = getattr(session, "Process", None)
                        if not proc:
                            continue
                        try:
                            pname = (proc.name() or "").lower()
                        except Exception:
                            continue
                        if pname not in targets:
                            continue
                        try:
                            meter = session._ctl.QueryInterface(IAudioMeterInformation)
                            peak = float(meter.GetPeakValue() or 0.0)
                            if peak > max_peak:
                                max_peak = peak
                        except Exception:
                            continue
                except Exception:
                    pass

                now = time.monotonic()
                if max_peak >= self._peak_threshold:
                    self._last_active_ts = now
                    with self._lock:
                        if not self._is_ducked:
                            self._is_ducked = True
                            self._on_command("duck_on")
                else:
                    with self._lock:
                        if self._is_ducked and (now - self._last_active_ts) >= self._release_delay_sec:
                            self._is_ducked = False
                            self._on_command("duck_off")

                time.sleep(0.15)
        finally:
            try:
                comtypes.CoUninitialize()
            except Exception:
                pass


_DUCKING_MONITOR = AudioDuckingMonitor()


def configure_audio_ducking(enabled: bool, apps_csv: str = "") -> None:
    _DUCKING_MONITOR.configure(enabled=enabled, apps_csv=apps_csv)


# --- Discord Rich Presence (pypresence в выделенном постоянном потоке с собственным event loop) ---
class DiscordRPCController:
    """Обновляет статус прослушивания в Discord (ActivityType.LISTENING, не падает если Discord закрыт)."""

    def __init__(self) -> None:
        import queue as _q

        self._lock = threading.Lock()
        self._enabled = True
        self._client_id = ""
        self._queue: _q.Queue[dict[str, Any]] = _q.Queue()
        self._thread: threading.Thread | None = None
        self._last_error = ""

    def _ensure_worker(self) -> None:
        if self._thread is None or not self._thread.is_alive():
            self._thread = threading.Thread(target=self._worker_loop, daemon=True)
            self._thread.start()

    def configure(self, enabled: bool, client_id: str = "") -> None:
        clean_id = (client_id or "").strip()
        with self._lock:
            self._enabled = bool(enabled)
            self._client_id = clean_id
        self._ensure_worker()
        self._queue.put({"type": "configure", "enabled": bool(enabled), "client_id": clean_id})

    def update_now_playing(
        self,
        title: str,
        artist: str,
        duration: int = 0,
        position: float = 0.0,
        playing: bool = True,
        thumbnail: str = "",
    ) -> None:
        with self._lock:
            if not self._enabled or not self._client_id:
                return
        self._ensure_worker()
        self._queue.put(
            {
                "type": "update",
                "title": title,
                "artist": artist,
                "duration": duration,
                "position": position,
                "playing": playing,
                "thumbnail": thumbnail,
            }
        )

    def _worker_loop(self) -> None:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)

        rpc: Any = None
        active_id = ""
        enabled = True
        last_connect_attempt = 0.0

        def close_rpc() -> None:
            nonlocal rpc
            if rpc is not None:
                try:
                    rpc.clear()
                    rpc.close()
                except Exception:
                    pass
                rpc = None

        while True:
            msg = self._queue.get()
            # Схлопываем очередь до самого свежего обновления
            while not self._queue.empty():
                nxt = self._queue.get_nowait()
                if nxt.get("type") == "configure":
                    msg = nxt
                    break
                msg = nxt

            if msg.get("type") == "configure":
                new_enabled = bool(msg.get("enabled"))
                new_id = str(msg.get("client_id") or "").strip()
                if not new_enabled or new_id != active_id:
                    close_rpc()
                    last_connect_attempt = 0.0
                enabled = new_enabled
                active_id = new_id
                continue

            if not enabled or not active_id:
                continue

            if rpc is None:
                now = time.monotonic()
                if now - last_connect_attempt < 8.0:
                    continue
                last_connect_attempt = now
                try:
                    from pypresence import Presence

                    inst = Presence(active_id)
                    inst.connect()
                    rpc = inst
                    self._last_error = ""
                except Exception as exc:
                    self._last_error = str(exc)
                    rpc = None
                    continue

            try:
                from pypresence.types import ActivityType

                title = str(msg.get("title") or "").strip()
                artist = str(msg.get("artist") or "").strip()
                duration = int(msg.get("duration") or 0)
                position = float(msg.get("position") or 0.0)
                playing = bool(msg.get("playing"))
                thumbnail = str(msg.get("thumbnail") or "").strip()

                if not title:
                    rpc.clear()
                    continue

                kwargs: dict[str, Any] = {
                    "activity_type": ActivityType.LISTENING,
                    "details": title[:120],
                    "state": (f"{artist} · Пауза" if not playing else artist)[:120] or "Pulse",
                }
                if thumbnail.startswith("http"):
                    kwargs["large_image"] = thumbnail
                    kwargs["large_text"] = "Pulse"
                if playing and duration > 0:
                    now_ts = int(time.time())
                    kwargs["start"] = now_ts - int(max(0, position))
                    kwargs["end"] = now_ts + int(max(1, duration - position))

                rpc.update(**kwargs)
                self._last_error = ""
            except Exception as exc:
                self._last_error = str(exc)
                close_rpc()


_DISCORD_RPC = DiscordRPCController()


def configure_discord_rpc(enabled: bool, client_id: str = "") -> None:
    _DISCORD_RPC.configure(enabled=enabled, client_id=client_id)


def update_discord_presence(
    title: str,
    artist: str,
    duration: int = 0,
    position: float = 0.0,
    playing: bool = True,
    thumbnail: str = "",
) -> None:
    _DISCORD_RPC.update_now_playing(
        title=title,
        artist=artist,
        duration=duration,
        position=position,
        playing=playing,
        thumbnail=thumbnail,
    )


# --- Управление мини-окном (Always on Top) ---
_WINDOW_MODE_HANDLER: Callable[[bool], bool] | None = None
_IS_MINI_MODE = False


def register_window_mode_handler(handler: Callable[[bool], bool]) -> None:
    global _WINDOW_MODE_HANDLER
    _WINDOW_MODE_HANDLER = handler


def set_window_mini_mode(mini: bool | None = None) -> bool:
    global _IS_MINI_MODE
    target = (not _IS_MINI_MODE) if mini is None else bool(mini)
    if _WINDOW_MODE_HANDLER is not None:
        try:
            _IS_MINI_MODE = bool(_WINDOW_MODE_HANDLER(target))
            return _IS_MINI_MODE
        except Exception:
            pass
    _IS_MINI_MODE = target
    return _IS_MINI_MODE


