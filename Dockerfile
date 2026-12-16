FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /app/bin \
    && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux -o /app/bin/yt-dlp \
    && chmod 755 /app/bin/yt-dlp
WORKDIR /app
COPY server.js ./
COPY public ./public
ENV TONADA_CLOUD=1 TONADA_DATA=/data NODE_ENV=production
CMD ["node", "server.js"]
