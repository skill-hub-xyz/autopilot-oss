# syntax=docker/dockerfile:1
#
# Autopilot's web app for an install without AWS (docker-compose.yml): the built pages, served by
# nginx on port 8080, which hands the API's paths to the API at AUTOPILOT_API (read when the
# container starts: nginx/default.conf.template). The pages call the API on their own address,
# so the build names no API (VITE_API_BASE is empty). Amplify's build is unchanged.
#
# Build from the repository root:
#   docker build -f apps/web/Dockerfile -t autopilot-web .

ARG IMAGES=docker.io/library
# What is built here (the pages) is the same on every platform: built on the builder's own, and
# copied into the image of each platform the release builds (linux/amd64, linux/arm64).
FROM --platform=$BUILDPLATFORM ${IMAGES}/node:22-bookworm-slim AS build
WORKDIR /src
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile
ARG AUTOPILOT_BUILD=dev
RUN GITHUB_SHA="${AUTOPILOT_BUILD}" VITE_API_BASE= pnpm --filter @autopilot/web build

FROM ${IMAGES}/nginx:stable-alpine
# The official image writes each template into /etc/nginx/conf.d at start, with the environment's values.
COPY apps/web/nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /src/apps/web/dist /usr/share/nginx/html
ENV AUTOPILOT_API=http://api:8080
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/"]
