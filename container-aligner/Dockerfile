# Word aligner service (README.md). `npm run build:aligner-service` bundles server.ts into build/ first (npm run dev, build
# and deploy do it themselves). The model is not in the image: the service fetches it at startup (MODEL_URL).
FROM node:24-slim AS deps
WORKDIR /app
# --ignore-scripts: the install script would download the CUDA libraries
RUN npm init -y > /dev/null \
 && npm install --ignore-scripts --no-audit --no-fund onnxruntime-node@1.31.1 \
 && cd node_modules/onnxruntime-node/bin/napi-v* \
 && find . -mindepth 1 -maxdepth 1 ! -name linux -exec rm -r {} + \
 && find linux -mindepth 1 -maxdepth 1 ! -name x64 -exec rm -r {} +

FROM node:24-slim
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY build/server.mjs .
# onnxruntime reports usage to Microsoft by default
ENV ORT_DISABLE_TELEMETRY=1
EXPOSE 8080
CMD ["node", "server.mjs"]
