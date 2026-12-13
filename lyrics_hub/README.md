# Pulse Community Lyrics Hub

Лёгкий краудсорсинг-сервер для обмена готовыми таймкодами ИИ-караоке (JSON ~3 КБ на трек, без хранения MP3).

- Пользователи на ПК с видеокартой генерируют точное караоке через `stable-ts` (включая нишевые ремиксы и подписи фитов) — JSON автоматически публикуется в Хаб.
- Пользователи на Android и слабых ПК мгновенно получают готовое караоке по `track_id` за ~50 мс без GPU.
- Сообщество голосует (`👍 Точно` / `👎 Сбит`), закрепляя эталонные таймкоды и скрывая сбитые.

## Запуск локально
```bash
pip install -r requirements.txt
python hub_server.py
```
Сервер откроется на `http://0.0.0.0:8790`.

## Деплой через Docker (VPS / Railway / Render / Fly.io)
```bash
docker build -t pulse-lyrics-hub .
docker run -d -p 8790:8790 -v pulse_hub_data:/app pulse-lyrics-hub
```
