# syntax=docker/dockerfile:1
# Backlink engine image with Chromium for login and session checks.
# Build context: marketing-engine/   e.g.
#   docker build -f deploy/docker/Dockerfile -t tenderhub-backlinks:1.0.0 marketing-engine

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
# Chromium from Alpine packages (no browser download at runtime), fonts for
# posters and screenshots, tini as PID 1 so Chromium children are reaped.
RUN apk add --no-cache chromium nss freetype harfbuzz ca-certificates fontconfig ttf-dejavu ttf-freefont tini \
 && addgroup -S -g 10001 engine && adduser -S -D -H -u 10001 -G engine engine
WORKDIR /app
# The root filesystem is read-only in Kubernetes: every cache goes to /tmp.
ENV NODE_ENV=production \
    PORT=4000 \
    HOME=/tmp \
    XDG_CACHE_HOME=/tmp/.cache \
    XDG_CONFIG_HOME=/tmp/.config \
    BACKLINK_BROWSER_PATH=/usr/bin/chromium
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY public ./public
COPY data ./data
COPY mcp ./mcp
RUN mkdir -p storage && chown 10001:10001 storage
USER 10001:10001
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/index.js"]
