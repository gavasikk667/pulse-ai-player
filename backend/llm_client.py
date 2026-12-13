from __future__ import annotations

import json
import threading
from typing import Any

import httpx

from backend import database as db


class LLMError(Exception):
    """Ошибка взаимодействия с локальной Ollama или внешним OpenAI-совместимым API."""


_PULL_LOCK = threading.Lock()
_PULL_STATUS: dict[str, Any] = {
    "active": False,
    "model": "",
    "status": "",
    "percent": 0,
    "error": "",
}


def _set_pull_status(**kwargs: Any) -> None:
    with _PULL_LOCK:
        _PULL_STATUS.update(kwargs)


def get_pull_status() -> dict[str, Any]:
    with _PULL_LOCK:
        return dict(_PULL_STATUS)


def start_ollama_pull(ollama_url: str, model_name: str) -> dict[str, Any]:
    clean_model = model_name.strip()
    if not clean_model:
        raise LLMError("Укажите имя модели для скачивания (например, qwen3:8b или llama3.2).")

    with _PULL_LOCK:
        if _PULL_STATUS.get("active"):
            return dict(_PULL_STATUS)

    def worker() -> None:
        _set_pull_status(
            active=True,
            model=clean_model,
            status=f"Запуск загрузки {clean_model}...",
            percent=2,
            error="",
        )
        endpoint = f"{ollama_url.rstrip('/')}/api/pull"
        try:
            with httpx.Client(timeout=None, trust_env=False) as client:
                with client.stream("POST", endpoint, json={"name": clean_model, "stream": True}) as resp:
                    if resp.status_code != 200:
                        raise RuntimeError(f"HTTP {resp.status_code}")
                    for line in resp.iter_lines():
                        if not line:
                            continue
                        try:
                            chunk = json.loads(line)
                        except json.JSONDecodeError:
                            continue
                        if chunk.get("error"):
                            raise RuntimeError(str(chunk["error"]))
                        st = str(chunk.get("status") or "")
                        total = int(chunk.get("total") or 0)
                        completed = int(chunk.get("completed") or 0)
                        pct = int((completed / total) * 100) if total > 0 else _PULL_STATUS.get("percent", 5)
                        _set_pull_status(status=st or "Загрузка...", percent=max(2, min(100, pct)))
            _set_pull_status(active=False, status=f"Модель {clean_model} готова!", percent=100, error="")
        except Exception as exc:
            _set_pull_status(active=False, status="Ошибка загрузки", error=str(exc))

    threading.Thread(target=worker, daemon=True).start()
    return {"started": True, "model": clean_model}


async def list_ollama_models(ollama_url: str) -> list[str]:
    url = ollama_url.rstrip("/")
    try:
        async with httpx.AsyncClient(timeout=3.0, trust_env=False) as client:
            resp = await client.get(f"{url}/api/tags")
            resp.raise_for_status()
            data = resp.json()
            return [str(m.get("name") or "") for m in data.get("models", []) if m.get("name")]
    except Exception:
        return []


def get_active_ai_info() -> dict[str, Any]:
    settings = db.get_settings()
    provider = (settings.get("ai_provider") or "ollama").strip().lower()
    if provider == "openai_compat":
        return {
            "provider": "openai_compat",
            "model": (settings.get("api_model") or "llama-3.3-70b-versatile").strip(),
            "base_url": (settings.get("api_base_url") or "").strip(),
            "configured": bool((settings.get("api_key") or "").strip() and (settings.get("api_base_url") or "").strip()),
        }
    return {
        "provider": "ollama",
        "model": (settings.get("ollama_model") or "qwen3-vl:8b-instruct").strip(),
        "base_url": (settings.get("ollama_url") or "http://localhost:11434").strip(),
        "configured": True,
    }


async def chat_json(
    system_prompt: str,
    user_prompt: str,
    *,
    temperature: float = 0.35,
    model_override: str | None = None,
    timeout: float = 110.0,
) -> tuple[str, str]:
    """Универсальный запрос к активному ИИ (локальная Ollama ИЛИ любой OpenAI-совместимый API).
    Возвращает (raw_text_content, model_label)."""
    settings = db.get_settings()
    provider = (settings.get("ai_provider") or "ollama").strip().lower()

    if provider == "openai_compat":
        base_url = (settings.get("api_base_url") or "").strip().rstrip("/")
        api_key = (settings.get("api_key") or "").strip()
        model = (model_override or settings.get("api_model") or "llama-3.3-70b-versatile").strip()
        proxy = (settings.get("proxy") or "").strip() or None

        if not base_url or not api_key:
            raise LLMError("Укажите API Base URL и API Key в Настройках (или переключитесь на локальную Ollama).")

        endpoint = base_url if base_url.endswith("/chat/completions") else f"{base_url}/chat/completions"
        headers = {
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        }
        payload: dict[str, Any] = {
            "model": model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "temperature": temperature,
            "response_format": {"type": "json_object"},
        }

        try:
            async with httpx.AsyncClient(timeout=timeout, proxy=proxy) as client:
                resp = await client.post(endpoint, headers=headers, json=payload)
                if resp.status_code == 400 and "response_format" in resp.text.lower():
                    payload.pop("response_format", None)
                    resp = await client.post(endpoint, headers=headers, json=payload)
                if resp.status_code == 401:
                    raise LLMError("Неверный API Key (HTTP 401). Проверьте ключ в Настройках.")
                resp.raise_for_status()
                data = resp.json()
        except LLMError:
            raise
        except httpx.TimeoutException as exc:
            raise LLMError("Превышено время ожидания ответа от облачного API.") from exc
        except httpx.HTTPError as exc:
            raise LLMError(f"Ошибка HTTP при обращении к API: {exc}") from exc

        choices = data.get("choices") or []
        content = ""
        if choices and isinstance(choices[0], dict):
            content = str((choices[0].get("message") or {}).get("content") or "")
        return content, f"API · {model}"

    # Локальная Ollama (любая установленная модель)
    ollama_url = (settings.get("ollama_url") or "http://localhost:11434").strip().rstrip("/")
    model = (model_override or settings.get("ollama_model") or "qwen3-vl:8b-instruct").strip()
    endpoint = f"{ollama_url}/api/chat"
    payload = {
        "model": model,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "stream": False,
        "format": "json",
        "options": {"temperature": temperature},
    }

    try:
        async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
            resp = await client.post(endpoint, json=payload)
            if resp.status_code == 404:
                raise LLMError(
                    f"Модель «{model}» не найдена в Ollama. Скачайте её в Настройках или выполните: ollama pull {model}"
                )
            resp.raise_for_status()
            data = resp.json()
    except LLMError:
        raise
    except httpx.ConnectError as exc:
        raise LLMError(
            f"Ollama не запущена ({ollama_url}). Запустите Ollama или переключитесь на Облачный API в Настройках."
        ) from exc
    except httpx.TimeoutException as exc:
        raise LLMError("Превышено время ожидания ответа от Ollama. Попробуйте более лёгкую модель.") from exc
    except httpx.HTTPError as exc:
        raise LLMError(f"Ошибка HTTP при обращении к Ollama: {exc}") from exc

    content = str((data.get("message") or {}).get("content") or "")
    return content, model
