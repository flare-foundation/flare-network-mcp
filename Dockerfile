# Flare Network MCP: Streamable HTTP server image.
FROM node:22-alpine AS build
WORKDIR /app
# pnpm prune asks before removing node_modules without this
ENV CI=true
# pnpm at the version package.json pins (packageManager)
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
RUN pnpm run build && pnpm prune --prod

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production \
    MCP_TRANSPORT=http \
    HOST=0.0.0.0 \
    PORT=3000 \
    NETWORK=flare
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD ["sh", "-c", "wget -qO- http://127.0.0.1:${PORT}/health || exit 1"]
CMD ["node", "dist/index.js"]
