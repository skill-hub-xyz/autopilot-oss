# syntax=docker/dockerfile:1
#
# Autopilot's API as a server, for an install without AWS (docker-compose.yml): the same
# handler the Lambda function runs, behind a small Node HTTP server on port 8080
# (src/server.ts). It keeps its files and secrets on the volume at /data, and starts each run's
# worker through the Docker socket it is given.
#
# Build from the repository root:
#   docker build -f apps/api/Dockerfile -t autopilot-api .

# Official Docker images. AUTOPILOT_BUILD names the build on /health and in the web app.
ARG IMAGES=docker.io/library
# What is built here (server.js, one bundle) is the same on every platform: built on the builder's own, and
# copied into the image of each platform the release builds (linux/amd64, linux/arm64).
FROM --platform=$BUILDPLATFORM ${IMAGES}/node:22-bookworm-slim AS build
WORKDIR /src
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile
ARG AUTOPILOT_BUILD=dev
RUN AUTOPILOT_BUILD="${AUTOPILOT_BUILD}" pnpm --filter @autopilot/api build

FROM ${IMAGES}/node:22-bookworm-slim
ENV NODE_ENV=production \
    AUTOPILOT_RUNTIME=docker \
    AUTOPILOT_DATA_DIR=/data \
    PORT=8080
WORKDIR /app
COPY --from=build /src/apps/api/dist/server.js /app/server.js
# Root: the Docker socket it starts workers through is root's on most machines.
USER root
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "/app/server.js"]
