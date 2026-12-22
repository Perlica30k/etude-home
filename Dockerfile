# 1. etude のブラウザ用の画面をビルドする
FROM node:26.14.0-bookworm AS build
# etude v3.9.7。タグの付け替えの影響を受けないよう、コミットで固定する
ARG ETUDE_COMMIT=6d06fb05559c4c9bdbd35149d4e936a7c0b99784
WORKDIR /src
RUN git init -q etude \
 && cd etude \
 && git remote add origin https://github.com/Zibhelina/etude.git \
 && git fetch -q --depth 1 origin "$ETUDE_COMMIT" \
 && git checkout -q FETCH_HEAD
COPY app /src/app
RUN node app/prepare.mjs etude
WORKDIR /src/etude
RUN npm ci --no-audit --no-fund
RUN VITE_APP_BASE=/app ETUDE_BROWSER_OUT=/out/app npm run build:browser \
 && test -s /out/app/index.html \
 && test -s /out/app/sw.js \
 && test -s /out/app/signin.js \
 && node /src/app/compress.mjs /out/app

# 2. 配信する側。Node の標準機能だけを使い、npm のパッケージは入れない
FROM node:26.14.0-alpine
LABEL org.opencontainers.image.source="https://github.com/Perlica30k/etude-home" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
COPY LICENSE /srv/LICENSE
COPY server /srv/server
COPY --from=build /out/app /srv/app
WORKDIR /srv/server
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "server.mjs", "health"]
CMD ["node", "server.mjs"]
