FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY hub_server.py .
EXPOSE 8790
CMD ["uvicorn", "hub_server:app", "--host", "0.0.0.0", "--port", "8790"]
