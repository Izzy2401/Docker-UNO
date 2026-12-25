# Docker-UNO — self-hosted multiplayer UNO
FROM node:22-alpine AS base
WORKDIR /app

# install production deps only
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY server ./server
COPY public ./public

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    MAX_ROOMS=200

# persistent stats store dir (docker-compose bind-mounts ./data here;
# the host dir must be writable by the node user — chown it if needed)
RUN mkdir -p /app/data && chown node:node /app/data

EXPOSE 3000
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" || exit 1

CMD ["node", "server/index.js"]
