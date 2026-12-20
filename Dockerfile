# Multi-stage Dockerfile for NovaFlixZone
# 1. Build the React frontend
FROM node:20-alpine AS frontend-builder
WORKDIR /app/web
COPY web/package*.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# 2. Build the Rust backend
FROM rust:alpine AS backend-builder
RUN apk add --no-cache musl-dev gcc build-base
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY src/ ./src/
COPY config/ ./config/
RUN cargo build --release

# 3. Final minimal runner image
FROM alpine:3.20
# ffmpeg remuxes adaptive streams; yt-dlp resolves HLS/DASH manifests for
# server-queue downloads (the download engine falls back to ffmpeg if needed).
RUN apk add --no-cache ca-certificates ffmpeg yt-dlp
WORKDIR /app

# Copy built backend binary and web dist assets
COPY --from=backend-builder /app/target/release/novaflix /app/novaflix
COPY --from=backend-builder /app/config /app/config
COPY --from=frontend-builder /app/web/dist /app/web/dist

RUN mkdir -p /app/data/downloads && chmod -R 777 /app

# Keep history, favourites, settings and server-downloaded files on the
# declared volume so they survive restarts and redeploys.
ENV PORT=7860
ENV HOST=0.0.0.0
ENV MOVIEBOX_DATA_DIR=/app/data
ENV MOVIEBOX_DOWNLOAD_DIR=/app/data/downloads
VOLUME ["/app/data"]
EXPOSE 7860

CMD ["/app/novaflix", "--web-root", "/app/web/dist"]
