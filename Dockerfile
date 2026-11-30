# syntax=docker/dockerfile:1

# Node 26 strips TypeScript types natively, so the server needs no build: the
# image ships src/, web/ and node_modules, and generates web/shared (the
# browser's copy of src/shared) during the build.
FROM node:26-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:26-alpine
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data \
    WEB_ROOT=/app/web
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY web ./web
COPY scripts ./scripts
# web/shared is generated from src/shared and is not in git, so build it here:
# a copied web/ without it would leave the browser loading 404s. (The server
# also rebuilds it at startup if it is ever missing.)
RUN node --experimental-strip-types --no-warnings scripts/build-web.mjs
RUN mkdir -p /data && chown -R node:node /data /app
USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1
CMD ["node", "--experimental-strip-types", "--no-warnings", "src/server/index.ts"]