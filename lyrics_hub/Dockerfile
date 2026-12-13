FROM python:3.12-slim

RUN useradd --create-home --shell /usr/sbin/nologin pulsehub \
    && mkdir -p /app /data \
    && chown -R pulsehub:pulsehub /app /data

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY --chown=pulsehub:pulsehub hub_server.py .

ENV HUB_DB_PATH=/data/hub_lyrics.db \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

USER pulsehub
EXPOSE 8790
CMD ["uvicorn", "hub_server:app", "--host", "0.0.0.0", "--port", "8790"]
