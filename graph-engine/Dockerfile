# AegisGraph graph-engine (FastAPI + SQLite graph store).
FROM python:3.12-slim AS builder
ENV PIP_NO_CACHE_DIR=1
WORKDIR /app
RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"
COPY requirements.txt ./
RUN pip install --upgrade pip && pip install -r requirements.txt

FROM python:3.12-slim AS runtime
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:$PATH" \
    POLICIES_DIR=/policies \
    AEGIS_DB_PATH=/data/aegisgraph.db \
    DATABASE_PATH=/data/aegisgraph.db \
    DB_PATH=/data/aegisgraph.db
WORKDIR /app
RUN useradd --uid 10001 --create-home aegis \
    && mkdir -p /data /policies \
    && chown -R aegis:aegis /data /policies /app
COPY --from=builder /opt/venv /opt/venv
COPY --chown=aegis:aegis . .
USER aegis
VOLUME ["/data"]
EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=6 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=2)" || exit 1
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]
