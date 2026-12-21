FROM node:24-trixie-slim@sha256:af02d57b57719b9657a45199a79264a9437940cd55b3c7b3fc99615654f124a0 AS build
# checkov:skip=CKV_DOCKER_2
WORKDIR /app
# pnpm prune asks before removing node_modules without this
ENV CI=true
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
COPY public ./public
# Git LFS pointers are ~130-byte text files. Fail the image if git lfs pull was skipped.
RUN node -e 'const fs=require("fs");const dir="public/media";for (const name of fs.readdirSync(dir)){const head=fs.readFileSync(dir+"/"+name).subarray(0,42).toString();if(head.startsWith("version https://git-lfs.github.com/spec/v1")){console.error(name+" is a Git LFS pointer. Run git lfs pull before docker build.");process.exit(1);}}'
RUN pnpm run build && pnpm prune --prod

FROM gcr.io/distroless/nodejs24-debian13:nonroot@sha256:6abfcb367ebc291572c774c1592a986be2ab26a2486f73093401327495a5962a
WORKDIR /app
ENV NODE_ENV=production \
    MCP_TRANSPORT=http \
    HOST=0.0.0.0 \
    PORT=3000
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY skills ./skills
COPY public ./public
COPY --from=build /app/dist ./dist
USER 10001:10001
EXPOSE 3000
CMD ["--permission", "--allow-fs-read=/app/", "--import", "./dist/telemetry.js", "dist/index.js"]
