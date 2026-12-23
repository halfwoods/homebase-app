# Homebase as a headless server, for a computer that's always on. See docs/self-hosting.md.
#   docker build -t homebase .
#   docker run -d -p 127.0.0.1:3100:3100 -v homebase-data:/data \
#     -e HOMEBASE_EMAIL=you@example.com -e HOMEBASE_PASSWORD='a long passphrase' homebase

FROM node:24-bookworm-slim AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH ELECTRON_SKIP_BINARY_DOWNLOAD=1 CI=1
RUN corepack enable
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter ./apps/server --filter ./apps/web
COPY LICENSE homebase.config.json tsconfig.base.json ./
COPY scripts scripts
COPY apps/server apps/server
COPY apps/web apps/web
RUN pnpm build
RUN pnpm --filter @homebase/server deploy --prod --legacy /out/server \
  && cp -r apps/server/dist/. /out/server/dist/ \
  && cp -r apps/web/dist /out/web

FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    HOMEBASE_DATA=/data \
    HOMEBASE_HOST=0.0.0.0 \
    HOMEBASE_PORT=3100 \
    HOMEBASE_WEB=/app/web
WORKDIR /app
COPY --from=build /out/server /app/server
COPY --from=build /out/web /app/web
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3100
HEALTHCHECK --interval=1m --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:' + process.env.HOMEBASE_PORT + '/hb/api/app').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
# Docker asks the process to stop with SIGTERM; Homebase saves everything waiting before it exits.
STOPSIGNAL SIGTERM
CMD ["node", "server/dist/serve.js"]
