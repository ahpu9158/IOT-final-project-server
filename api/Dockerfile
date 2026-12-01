FROM python:3.12-slim
WORKDIR /srv
COPY requirements.txt .
# long timeout + retries: slow or flaky networks (phone hotspot, campus Wi-Fi) otherwise fail the build
RUN pip install --no-cache-dir --default-timeout=120 --retries 10 -r requirements.txt
COPY app ./app
COPY static ./static
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]
