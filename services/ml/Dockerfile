# fa-ml: trains, backtests and forecasts on a schedule, then exits (Railway cron service).
FROM python:3.13-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY fa_ml fa_ml
CMD ["python", "-m", "fa_ml.run"]