# Site Mirror — full app with headless Chromium (for Railway / Docker hosts)
FROM node:22-bookworm-slim

WORKDIR /app

# Install app dependencies first (better layer caching)
COPY package.json package-lock.json ./
RUN npm ci

# Install headless Chromium + all system libraries it needs (runs as root in build)
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN npx playwright install --with-deps chromium

# App source
COPY . .

# Writable location for generated ZIP exports (deploy dir is read-only on Railway)
ENV EXPORTS_DIR=/tmp/exports-mirror
ENV HOST=0.0.0.0
VOLUME ["/tmp/exports-mirror"]

EXPOSE 4173
CMD ["node", "server.js"]
