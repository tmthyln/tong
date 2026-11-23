FROM python:3.12-slim
WORKDIR /app
# Portable numba cache: numba keys its on-disk cache by host CPU model, so a
# cache compiled at image-build time is only reused at runtime if both sides
# target the same CPU name. "generic" makes build and runtime agree anywhere.
ENV NUMBA_CPU_NAME=generic
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py topics.py workers_ai.py warmup.py .
# Warm the JIT so compiled code is baked into the image layer.
RUN python warmup.py
EXPOSE 8080
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8080"]
