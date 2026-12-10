# AI Pictionary in one container. With no API key it plays recorded matches.
#
#   make up
#
# The first stage installs everything and builds. The second keeps only what
# the server runs: Next.js's standalone output and the files the app reads
# from disk.

FROM node:22-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
# .npmrc turns off dependency install scripts (see the comment in it).
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund
COPY . .
# Standalone output: a server.js plus only the node_modules files it loads.
RUN NEXT_OUTPUT=standalone npm run build

FROM node:22-slim
WORKDIR /app
# Docker sets HOSTNAME to the container id, and the standalone server listens
# on HOSTNAME. 0.0.0.0 makes it answer on every interface of the container.
# docker-compose.yml publishes no port for it. Only the gateway, on the same
# compose network, can reach it.
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/data
# Owned by root, like everything else here: the server runs as `node` and can
# read its own code but not rewrite it.
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
# The server reads these from its working directory at runtime: the recorded
# matches, the fonts for drawing PNGs, and the PNG renderer's child process.
COPY --from=build /app/replays ./replays
COPY --from=build /app/assets/fonts ./assets/fonts
COPY --from=build /app/src/server/svg/raster-worker.cjs ./src/server/svg/raster-worker.cjs
# The license travels with the image. The fonts' own license is in assets/fonts.
COPY --from=build /app/LICENSE ./LICENSE
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000
CMD ["node", "server.js"]
