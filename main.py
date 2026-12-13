from __future__ import annotations

import argparse
import ctypes
import os
import socket
import sys
import threading
import time
import webbrowser
from pathlib import Path

import httpx
import uvicorn

from backend.app import app
from backend.system_integration import (
    GlobalHotkeyManager,
    SystemTrayController,
    register_window_mode_handler,
)


def _get_icon_path() -> Path:
    if getattr(sys, "frozen", False):
        base = Path(getattr(sys, "_MEIPASS", Path(sys.executable).resolve().parent))
    else:
        base = Path(__file__).resolve().parent
    return base / "pulse.ico"


def _set_windows_app_id() -> None:
    if sys.platform == "win32":
        try:
            ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("Pulse.AI.Player")
        except Exception:
            pass


def find_free_port(preferred: int = 8765) -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        if s.connect_ex(("127.0.0.1", preferred)) != 0:
            return preferred
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def start_server(host: str, port: int) -> uvicorn.Server:
    config = uvicorn.Config(app, host=host, port=port, log_level="warning", log_config=None)
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    return server


def wait_for_server(url: str, timeout: float = 10.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            resp = httpx.get(f"{url}/api/health", timeout=1.0)
            if resp.status_code == 200:
                return
        except Exception:
            pass
        time.sleep(0.2)


def main() -> None:
    parser = argparse.ArgumentParser(description="Pulse AI Player — музыкальный плеер с ИИ-диджеем")
    parser.add_argument("--browser", action="store_true", help="Открыть интерфейс в браузере вместо pywebview")
    args = parser.parse_args()

    bind_host = "0.0.0.0"
    port = find_free_port(8765)
    os.environ["PULSE_PORT"] = str(port)
    url = f"http://127.0.0.1:{port}"

    server = start_server(bind_host, port)
    wait_for_server(url)

    if args.browser:
        print(f"Pulse AI Player запущен: {url} (нажмите Ctrl+C для выхода)")
        webbrowser.open(url)
        try:
            while True:
                time.sleep(1)
        except KeyboardInterrupt:
            server.should_exit = True
        return

    try:
        _set_windows_app_id()
        import webview

        icon_path = _get_icon_path()
        window = webview.create_window(
            title="Pulse",
            url=url,
            width=1280,
            height=820,
            min_size=(960, 640),
            background_color="#0b0b0b",
        )

        quit_state = {"allow_close": False}
        hotkeys = GlobalHotkeyManager()
        hotkeys.start()

        def restore_window() -> None:
            try:
                window.show()
                window.restore()
            except Exception:
                pass

        tray_holder: dict[str, SystemTrayController | None] = {"tray": None}

        def full_quit() -> None:
            quit_state["allow_close"] = True
            hotkeys.stop()
            if tray_holder["tray"] is not None:
                tray_holder["tray"].stop()
            server.should_exit = True
            try:
                window.destroy()
            except Exception:
                os._exit(0)

        tray = SystemTrayController(
            icon_path=icon_path,
            on_show=restore_window,
            on_quit=full_quit,
        )
        tray_started = tray.start()
        if tray_started:
            tray_holder["tray"] = tray

        def on_closing() -> bool:
            if tray_started and not quit_state["allow_close"]:
                try:
                    window.hide()
                except Exception:
                    pass
                return False
            return True

        window.events.closing += on_closing

        def handle_window_mode(mini: bool) -> bool:
            try:
                if mini:
                    window.on_top = True
                    window.resize(440, 148)
                else:
                    window.on_top = False
                    window.resize(1280, 820)
                return mini
            except Exception:
                return False

        register_window_mode_handler(handle_window_mode)

        start_kwargs = {}
        if icon_path.is_file():
            start_kwargs["icon"] = str(icon_path)
        webview.start(**start_kwargs)

        hotkeys.stop()
        if tray_holder["tray"] is not None:
            tray_holder["tray"].stop()
        server.should_exit = True
    except Exception as exc:
        print(f"Не удалось открыть окно pywebview ({exc}). Открываю в браузере: {url}")
        webbrowser.open(url)
        try:
            while True:
                time.sleep(1)
        except KeyboardInterrupt:
            server.should_exit = True


if __name__ == "__main__":
    main()
