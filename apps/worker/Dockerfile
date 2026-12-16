# syntax=docker/dockerfile:1
#
# The Autopilot worker: one container per run. It holds the runner (root), Claude Code and
# Codex, and two unprivileged users to run those two as. It also holds what the agent needs
# to run each repository's own checks: Node for the web and the mobile app, Go and Postgres for
# the backend; Python for its own small scripts; and a headless Chromium, to see the web pages
# it changes.
#
# It is built for linux/amd64 and linux/arm64. Every tool downloaded below has a download of its
# own for each, picked by the platform being built (TARGETARCH): see "The security scanners".
#
# Build from the repository root, after `pnpm --filter @autopilot/worker build`:
#   docker build -f apps/worker/Dockerfile -t autopilot-worker .
# (add --platform linux/amd64 or linux/arm64 for the other one). Docker Compose and the release
# (.github/workflows/release.yml) build the bundles inside the build instead (WORKER_DIST=source).
# Docker Compose takes the base images from Docker Hub (IMAGES=docker.io/library); the release,
# from the mirror below.

# The backend's go.mod asks for Go 1.26.1 or newer. Pinned like the tools below.
ARG GO_VERSION=1.26.11
# Base layers from AWS's mirror of Docker's official images (ECR Public), not Docker Hub: the
# same images, with no Docker Hub pull limits on the build (2026-12-10). The worker image
# itself is built from them and lives in Autopilot's own ECR repository.
ARG IMAGES=public.ecr.aws/docker/library
# The worker's two bundles: "prebuilt", from apps/worker/dist (CI builds them first), or
# "source", built here from the repository.
ARG WORKER_DIST=prebuilt
FROM ${IMAGES}/golang:${GO_VERSION}-bookworm AS go

FROM scratch AS dist-prebuilt
COPY apps/worker/dist/worker.js apps/worker/dist/autopilot-browser.cjs /out/

# The bundles are JavaScript, the same on every platform: built on the builder's own platform.
FROM --platform=$BUILDPLATFORM ${IMAGES}/node:22-bookworm-slim AS source-build
WORKDIR /src
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm --filter @autopilot/worker build \
 && mkdir /out \
 && cp apps/worker/dist/worker.js apps/worker/dist/autopilot-browser.cjs /out/

FROM scratch AS dist-source
COPY --from=source-build /out/ /out/

FROM dist-${WORKER_DIST} AS dist

# The security scanners' downloads (src/security/scan-tree.ts), one stage for each platform: the
# build fetches only the stage of the platform it builds for. Each scanner is one release, pinned
# by its version (the ARGs in the image below) and, for each platform, by the SHA-256 its project
# publishes for that download, written beside it with where it was read: ADD refuses a download
# that is not that file. The versions are the ones src/security/scanners.ts names;
# test/security-image.test.ts checks that every scanner in packages/core/src/security/sources.ts
# is pinned here, once for each platform, at the same version.
#
# Gitleaks 8.30.1. Checksums from gitleaks_8.30.1_checksums.txt,
# https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1
# Trivy 0.77.0, its newest release (1 December 2026), an immutable release. History: on 19 and
# 20 March 2026 Trivy's release of v0.69.4 and two of its GitHub Actions were malicious, and so
# were the v0.69.5 and v0.69.6 images; v0.69.3 and earlier were safe. Trivy's own advisory:
# https://github.com/aquasecurity/trivy/security/advisories/GHSA-69fq-xp46-6x23
# Checksums from trivy_0.77.0_checksums.txt, https://github.com/aquasecurity/trivy/releases/tag/v0.77.0
# Opengrep 2.1.0 (not Semgrep: the rules' licence). The release publishes no checksums file, only
# cosign signatures: these are the SHA-256s GitHub's release page gives for opengrep_linux_x86 and
# opengrep_linux_aarch64, https://github.com/opengrep/opengrep/releases/tag/v2.1.0
# zizmor 1.33.1. No checksums file is published: these are the SHA-256s GitHub's release page
# gives for zizmor-x86_64-unknown-linux-gnu.tar.gz and zizmor-aarch64-unknown-linux-gnu.tar.gz,
# https://github.com/zizmorcore/zizmor/releases/tag/v1.33.1
FROM scratch AS scanners-amd64
ADD --checksum=sha256:551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb \
    https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz /scanners/gitleaks.tar.gz
ADD --checksum=sha256:c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6 \
    https://github.com/aquasecurity/trivy/releases/download/v0.77.0/trivy_0.77.0_Linux-64bit.tar.gz /scanners/trivy.tar.gz
ADD --checksum=sha256:d6a68a84c01a3d8ee933f60847decf1b4d0fd7791a26833b32b95922baf28974 \
    https://github.com/opengrep/opengrep/releases/download/v2.1.0/opengrep_linux_x86 /scanners/opengrep
ADD --checksum=sha256:3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43 \
    https://github.com/zizmorcore/zizmor/releases/download/v1.33.1/zizmor-x86_64-unknown-linux-gnu.tar.gz /scanners/zizmor.tar.gz

FROM scratch AS scanners-arm64
ADD --checksum=sha256:e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080 \
    https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_arm64.tar.gz /scanners/gitleaks.tar.gz
ADD --checksum=sha256:fd74c0251b136a68532f1cdbe38c3a52c2da1b4f11b0b81f643babfbc36ca595 \
    https://github.com/aquasecurity/trivy/releases/download/v0.77.0/trivy_0.77.0_Linux-ARM64.tar.gz /scanners/trivy.tar.gz
ADD --checksum=sha256:3abfc87d66f208efd143a1b408d489af934cea7d9968ab1f37dca001f9886092 \
    https://github.com/opengrep/opengrep/releases/download/v2.1.0/opengrep_linux_aarch64 /scanners/opengrep
ADD --checksum=sha256:aa487c792a7cbbe86e4f8dccd3b66de33b3b51813c090aaa0842d7ea08a3fc35 \
    https://github.com/zizmorcore/zizmor/releases/download/v1.33.1/zizmor-aarch64-unknown-linux-gnu.tar.gz /scanners/zizmor.tar.gz

# The platform's own: TARGETARCH is amd64 or arm64. Another platform has no stage, and its build stops here.
FROM scanners-${TARGETARCH} AS scanners

FROM ${IMAGES}/node:22-bookworm-slim

# git: clone and push. tini: a proper first process, so finished programs are cleaned up.
# procps: pkill, to end everything the agent started. ripgrep: fast search for the agent.
# gcc and libc6-dev: some backend packages are built with cgo.
# No bubblewrap: a container on Fargate may not create the namespaces it needs.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git tini procps ripgrep gcc libc6-dev \
 && rm -rf /var/lib/apt/lists/*

# Python, for the agent's own small jobs (a script that edits a file, a look at some JSON): the
# distribution's own python3, with venv and pip, and nothing else. Pinned to bookworm's 3.11.
ARG PYTHON_MINOR=3.11
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv python3-pip \
 && rm -rf /var/lib/apt/lists/* \
 && python3 --version | grep -F "Python ${PYTHON_MINOR}." \
 && python3 -m pip --version

# Go, taken from its official image. The links put it on the fixed PATH the runner gives the
# agent. The agent's module and build caches go to its own home folder.
COPY --from=go /usr/local/go /usr/local/go
RUN ln -s /usr/local/go/bin/go /usr/local/bin/go \
 && ln -s /usr/local/go/bin/gofmt /usr/local/bin/gofmt \
 && go version

# The agent's browser: Playwright's own build of Chromium, its headless shell only, with the
# system libraries and fonts Playwright lists for it, and the Playwright library of the same
# version, which any script of the agent's can load (the runner sets NODE_PATH). Pinned like
# the tools below, and declared here so that a new Claude Code does not download it again.
# It runs as the agent, with --no-sandbox: Chromium's sandbox needs user namespaces, and Fargate
# refuses them, as it does for bubblewrap. Tried here: "No usable sandbox!". See src/browser/cli.ts.
ARG PLAYWRIGHT_VERSION=1.65.2
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/autopilot/browser/browsers
RUN npm install --prefix /opt/autopilot/browser --no-save --no-package-lock --no-fund --no-audit \
      "playwright@${PLAYWRIGHT_VERSION}" \
 && /opt/autopilot/browser/node_modules/.bin/playwright install --with-deps --only-shell chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm \
 && test "$(/opt/autopilot/browser/node_modules/.bin/playwright --version)" = "Version ${PLAYWRIGHT_VERSION}"

# PostgreSQL for the backend's database tests: the major version production runs (RDS, 16),
# from the PostgreSQL project's own apt repository (PGDG). The major version is pinned, and the
# key that signs the repository is pinned by its checksum. A backend run starts a throwaway
# cluster of it in the run's own folder (src/postgres.ts): the packages' own cluster is not
# created, and nothing starts a server here. It runs as its own user, postgres, which is
# neither the agent nor the reviewer, so the agent can reach it only as a client.
ARG POSTGRES_MAJOR=16
ADD --checksum=sha256:0144068502a1eddd2a0280ede10ef607d1ec592ce819940991203941564e8e76 \
    https://www.postgresql.org/media/keys/ACCC4CF8.asc /etc/apt/keyrings/postgresql.asc
RUN groupadd --gid 1003 postgres \
 && useradd --uid 1003 --gid 1003 --home-dir /var/lib/postgresql --no-create-home --shell /usr/sbin/nologin postgres \
 && chmod 0644 /etc/apt/keyrings/postgresql.asc \
 && . /etc/os-release \
 && echo "deb [signed-by=/etc/apt/keyrings/postgresql.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      systemd-standalone-sysusers systemd-standalone-tmpfiles postgresql-common \
 && sed -ri 's/^#?\s*create_main_cluster\s*=.*/create_main_cluster = false/' /etc/postgresql-common/createcluster.conf \
 && apt-get install -y --no-install-recommends "postgresql-${POSTGRES_MAJOR}" \
 && rm -rf /var/lib/apt/lists/* \
 && test -z "$(ls -A /etc/postgresql)" \
 && "/usr/lib/postgresql/${POSTGRES_MAJOR}/bin/postgres" --version
ENV AUTOPILOT_POSTGRES_BIN=/usr/lib/postgresql/${POSTGRES_MAJOR}/bin \
    AUTOPILOT_POSTGRES_UID=1003 \
    AUTOPILOT_POSTGRES_GID=1003

# Each tool is pinned. A new version arrives through a pull request that changes these lines,
# never by itself. Bare mode is planned to become the default for `claude -p`, and bare mode
# cannot use the subscription token: see docs/claude-code-headless.md.
ARG CLAUDE_CODE_VERSION=2.1.346
ARG CODEX_VERSION=0.174.0
RUN npm install --global --no-fund --no-audit \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
      "@openai/codex@${CODEX_VERSION}" \
 && npm cache clean --force \
 && test "$(claude --version | cut -d' ' -f1)" = "${CLAUDE_CODE_VERSION}" \
 && codex --version

# agent runs Claude Code. reviewer runs Codex. Neither can read the other's files, and
# neither can read the runner's.
RUN groupadd --gid 1001 agent \
 && useradd --uid 1001 --gid 1001 --create-home --shell /bin/bash agent \
 && groupadd --gid 1002 reviewer \
 && useradd --uid 1002 --gid 1002 --create-home --shell /bin/bash reviewer \
 && chmod 0750 /home/agent /home/reviewer \
 && mkdir -p /work /opt/autopilot /etc/claude-code \
 && chmod 0755 /work

# The security scanners, from the stage of this platform above, each checked to start at its
# version. Opengrep's rules: Opengrep's fork of the Semgrep rules from before their licence changed
# (LGPL 2.1 with the Commons Clause), at one commit, which names its content exactly. Be aware:
# that repository is archived (last push 28 November 2025), its README says the rules are for
# research, testing and benchmarking, and it gets no new rules. Which rule set to use is
# still an open decision.
# https://github.com/opengrep/opengrep-rules/commit/f1d2b562b414783763fd02a6ed2736eaed622efa
# Only the rule files of the languages kept below are used, and none of the rules' own tests.
ARG GITLEAKS_VERSION=8.30.1
ARG TRIVY_VERSION=0.77.0
ARG OPENGREP_VERSION=2.1.0
ARG ZIZMOR_VERSION=1.33.1
COPY --from=scanners /scanners/ /tmp/scanners/
ADD --keep-git-dir=false https://github.com/opengrep/opengrep-rules.git#f1d2b562b414783763fd02a6ed2736eaed622efa /tmp/scanners/opengrep-rules
RUN set -e; cd /tmp/scanners \
 && mkdir gitleaks trivy zizmor \
 && tar -xzf gitleaks.tar.gz -C gitleaks && install -m 0755 gitleaks/gitleaks /usr/local/bin/gitleaks \
 && tar -xzf trivy.tar.gz -C trivy && install -m 0755 trivy/trivy /usr/local/bin/trivy \
 && tar -xzf zizmor.tar.gz -C zizmor && install -m 0755 "$(find zizmor -type f -name zizmor | head -n 1)" /usr/local/bin/zizmor \
 && install -m 0755 opengrep /usr/local/bin/opengrep \
 && mkdir -p /opt/autopilot/scanners/opengrep-rules \
 && cd opengrep-rules \
 && cp LICENSE /opt/autopilot/scanners/opengrep-rules/LICENSE \
 && find c csharp go java javascript kotlin php python ruby rust scala swift typescript \
      -type f \( -name '*.yaml' -o -name '*.yml' \) ! -name '*.test.*' ! -name '*.fixed.*' \
      -exec cp --parents {} /opt/autopilot/scanners/opengrep-rules/ \; \
 && cd / && rm -rf /tmp/scanners \
 && gitleaks version | grep -F "${GITLEAKS_VERSION}" \
 && trivy --version | grep -F "Version: ${TRIVY_VERSION}" \
 && opengrep --version | grep -F "${OPENGREP_VERSION}" \
 && zizmor --version | grep -F "${ZIZMOR_VERSION}" \
 && test -n "$(find /opt/autopilot/scanners/opengrep-rules -name '*.yaml' | head -n 1)" \
 && chmod -R a+rX,go-w /opt/autopilot/scanners

# scanner runs the security scanners, which read code nobody has vetted (src/security/scanner.ts).
# It is not the agent, the reviewer or postgres, reads none of their files, and is given an
# environment with no token in it. The scanners themselves are added above this line: each
# pinned, a download by its checksum (ADD --checksum), and each checked to start.
RUN groupadd --gid 1004 scanner \
 && useradd --uid 1004 --gid 1004 --create-home --shell /usr/sbin/nologin scanner \
 && chmod 0750 /home/scanner

# no-network, which the runner starts every scanner through: a seccomp filter that refuses every
# socket but a Unix one, so a scanner taken over by a file it reads cannot send anything out
# (apps/worker/no-network.c). Built here, with every warning an error. Running it with nothing to
# run (exit 64) proves it starts; whether a machine takes its filter is asked at each scan, and
# proven inside this image in CI (apps/worker/test/security-real.test.ts).
COPY apps/worker/no-network.c /tmp/no-network.c
RUN mkdir -p /opt/autopilot/bin \
 && gcc -O2 -Wall -Wextra -Werror -o /opt/autopilot/bin/no-network /tmp/no-network.c \
 && rm /tmp/no-network.c \
 && chmod 0755 /opt/autopilot/bin/no-network \
 && { /opt/autopilot/bin/no-network 2>/dev/null; test $? -eq 64; }

# Rules for Claude Code that nothing in a repository can change: only these permission
# rules, no hooks, no bypass mode, and MCP servers only at the worker's own gate on
# 127.0.0.1, which holds their tokens (src/mcp.ts).
COPY apps/worker/managed-settings.json /etc/claude-code/managed-settings.json
COPY --from=dist /out/worker.js /opt/autopilot/worker.js
RUN chmod 0644 /etc/claude-code/managed-settings.json /opt/autopilot/worker.js

# Autopilot's own skills, the library in the repository's skills/ folder (src/library.ts). The
# runner reads them and places them beside the repository's skills in the agent's home, never in
# the repository (src/skills.ts). Nobody writes here at run time.
COPY skills/ /opt/autopilot/skills/
RUN chmod -R a+rX,go-w /opt/autopilot/skills \
 && test -f /opt/autopilot/skills/ap-feature/autopilot.json

# autopilot-browser, the agent's command for a look at a page (src/browser/cli.ts). The build
# fails here if Chromium cannot start as the agent.
COPY --from=dist /out/autopilot-browser.cjs /opt/autopilot/browser/autopilot-browser.cjs
RUN chmod 0755 /opt/autopilot/browser/autopilot-browser.cjs \
 && ln -s /opt/autopilot/browser/autopilot-browser.cjs /usr/local/bin/autopilot-browser \
 && su agent --shell /bin/sh --command "cd /tmp && NODE_PATH=/opt/autopilot/browser/node_modules node -e \
      'require(\"playwright\").chromium.launch({ args: [\"--disable-dev-shm-usage\"] }).then((b) => { console.log(\"Chromium\", b.version()); return b.close(); })'"

ENV DISABLE_AUTOUPDATER=1 \
    DISABLE_UPDATES=1 \
    AUTOPILOT_AGENT_UID=1001 \
    AUTOPILOT_AGENT_GID=1001 \
    AUTOPILOT_AGENT_HOME=/home/agent \
    AUTOPILOT_REVIEWER_UID=1002 \
    AUTOPILOT_REVIEWER_GID=1002 \
    AUTOPILOT_REVIEWER_HOME=/home/reviewer \
    AUTOPILOT_SCANNER_UID=1004 \
    AUTOPILOT_SCANNER_GID=1004 \
    AUTOPILOT_SCANNER_HOME=/home/scanner \
    AUTOPILOT_SCANNER_NO_NETWORK=/opt/autopilot/bin/no-network \
    AUTOPILOT_WORK_DIR=/work \
    AUTOPILOT_BROWSER=/opt/autopilot/browser

WORKDIR /work
USER root

# No time limit: a run goes on until its work is done, Claude needs the person, or the person
# stops it (docs/sessions.md). What stops a stuck one is the runner: Claude Code that prints
# nothing for 30 minutes is stopped with its work kept (src/claude.ts, QUIET_MS), and a session
# that waits on the person for 2 hours leaves its question open and ends (src/session.ts).
ENTRYPOINT ["/usr/bin/tini", "--", "node", "/opt/autopilot/worker.js"]
