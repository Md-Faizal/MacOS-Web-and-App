# ==========================================================
# STAGE 0: Build Rust UCA Portal Edge Gateway
# ==========================================================
FROM rust:1.83-slim-bookworm AS rust-builder
WORKDIR /build
COPY services/portal-gateway/Cargo.toml services/portal-gateway/Cargo.lock ./
COPY services/portal-gateway/src ./src
RUN cargo build --release --locked 2>/dev/null || cargo build --release

# ==========================================================
# STAGE 0b: Build Unified Customer Portal SPA (customer-portal/dist)
# ==========================================================
FROM node:22-bookworm-slim AS portal-builder
WORKDIR /portal
COPY customer-portal/package*.json ./
RUN npm ci --fetch-retries=5 --fetch-retry-mintimeout=20000 --fetch-retry-maxtimeout=120000
COPY customer-portal/ ./
RUN npm run build

# ==========================================================
# STAGE 1: Build Frontend Assets & Native Backend Dependencies
# ==========================================================
FROM node:22-bookworm-slim AS builder

WORKDIR /app

# Install native build tools required for better-sqlite3 compilation
RUN (grep -q "nameserver 8.8.8.8" /etc/resolv.conf 2>/dev/null || printf 'nameserver 8.8.8.8\nnameserver 1.1.1.1\nnameserver 1.0.0.1\n' >> /etc/resolv.conf || true) \
    && printf '%s\n' \
       'Acquire::Retries "3";' \
       'Acquire::http::Timeout "10";' \
       'Acquire::https::Timeout "10";' \
       'Acquire::ForceIPv4 "true";' \
       > /etc/apt/apt.conf.d/80-retries \
    && ( \
       apt-get update -o Acquire::http::Timeout=10 && apt-get install -y --no-install-recommends python3 make g++ \
       || echo "Warning: Native build tools installation skipped or timed out, continuing..." \
    ) \
    && rm -rf /var/lib/apt/lists/*

# Copy package manifests first for optimal Docker layer caching
COPY package*.json ./

# Skip Puppeteer browser binary download to keep image slim and avoid extraction errors
ENV PUPPETEER_SKIP_DOWNLOAD=true

# Install all dependencies (including devDependencies for Vite build)
RUN npm ci --fetch-retries=5 --fetch-retry-mintimeout=20000 --fetch-retry-maxtimeout=120000 \
    || (echo "Retrying npm ci..." && sleep 5 && npm ci --fetch-retries=5)

# Copy frontend & source code needed for Vite build
COPY vite.config.js ./
COPY frontend/ ./frontend/
COPY backend/ ./backend/

# Build static distribution bundles into dist/
RUN npm run build

# Prune devDependencies and remove heavyweight unnecessary test/coverage folders
RUN npm prune --omit=dev \
    && node -e "require.resolve('pdf-parse')" \
    && (rm -rf node_modules/fluent-ffmpeg/coverage node_modules/**/test node_modules/**/tests 2>/dev/null || true)


# ==========================================================
# STAGE 2: Lightweight Production Runtime
# ==========================================================
FROM node:22-bookworm-slim AS runner

WORKDIR /app

# Install dumb-init for proper PID 1 signal forwarding and zombie reaping,
# curl for health checks, and python3 + pip for invoice/credit-note PDF generation
RUN (grep -q "nameserver 8.8.8.8" /etc/resolv.conf 2>/dev/null || printf 'nameserver 8.8.8.8\nnameserver 1.1.1.1\nnameserver 1.0.0.1\n' >> /etc/resolv.conf || true) \
    && printf '%s\n' \
       'Acquire::Retries "3";' \
       'Acquire::http::Timeout "10";' \
       'Acquire::https::Timeout "10";' \
       'Acquire::ForceIPv4 "true";' \
       > /etc/apt/apt.conf.d/80-retries \
    && ( \
       apt-get update -o Acquire::http::Timeout=10 && apt-get install -y --no-install-recommends dumb-init curl python3 python3-pip \
       || echo "Warning: Optional runtime packages installation skipped or timed out, continuing..." \
    ) \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PORT=3001 \
    HOST=0.0.0.0 \
    NODE_OPTIONS="--max-old-space-size=512"

# Install Python dependencies required for PDF generation (invoice, payment/credit notes, etc.)
COPY tools/python/requirements.txt /tmp/requirements.txt
RUN (pip3 install --no-cache-dir --break-system-packages -r /tmp/requirements.txt 2>/dev/null || echo "Warning: pip install skipped or timed out, continuing...") \
    && rm -f /tmp/requirements.txt

# Create required mount point directories before copying app files
RUN mkdir -p database database/backups CloudStorage Wallpapers backend/uploads logs \
    storage/wallpapers/builtin storage/wallpapers/marketplace storage/wallpapers/custom storage/temp_uploads storage/android-updates/archive tools \
    && chown -R node:node /app \
    && chmod -R 777 storage logs backend/uploads CloudStorage Wallpapers 2>/dev/null || true

# Copy files directly with node:node ownership to prevent layer duplication and save disk space
COPY --chown=node:node --from=builder /app/node_modules ./node_modules
COPY --chown=node:node --from=builder /app/dist ./dist
COPY --chown=node:node --from=rust-builder /build/target/release/portal-gateway ./bin/portal-gateway
COPY --chown=node:node --from=portal-builder /portal/dist ./customer-portal/dist
COPY --chown=node:node scripts/start-container.sh ./scripts/start-container.sh
COPY --chown=node:node package.json ./
COPY --chown=node:node backend/ ./backend/
COPY --chown=node:node frontend/ ./frontend/
COPY --chown=node:node tools/ ./tools/

RUN chmod +x ./scripts/start-container.sh ./bin/portal-gateway 2>/dev/null || true

# Switch to non-root user for security
USER node

# Health check against unified /health endpoint (Node + Rust Portal Gateway)
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -f http://127.0.0.1:${PORT}/health && curl -f http://127.0.0.1:${PORTAL_PORT:-3005}/health || exit 1

EXPOSE 3001 3005

ENTRYPOINT ["sh", "-c", "if [ -x /usr/bin/dumb-init ]; then exec /usr/bin/dumb-init -- \"$@\"; else exec \"$@\"; fi", "--"]
CMD ["sh", "scripts/start-container.sh"]
