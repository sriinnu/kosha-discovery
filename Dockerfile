# syntax=docker/dockerfile:1

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS builder
WORKDIR /app

COPY package.json pnpm-lock.yaml tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY server.json logo.svg README.md LICENSE ./

RUN corepack enable \
 && corepack prepare pnpm@10.33.0 --activate \
 && pnpm install --frozen-lockfile --ignore-scripts \
 && pnpm run build \
 && pnpm prune --prod --ignore-scripts

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS runtime
WORKDIR /app

LABEL org.opencontainers.image.source="https://github.com/sriinnu/kosha-discovery" \
      org.opencontainers.image.description="AI model registry, OpenAI-compatible proxy, and MCP server" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production \
    HOME=/home/node

COPY --from=builder --chown=node:node /app/package.json ./
COPY --from=builder --chown=node:node /app/server.json ./
COPY --from=builder --chown=node:node /app/LICENSE ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist

USER node
EXPOSE 4141

# Fails closed if KOSHA_PROXY_TOKEN is unset (unless KOSHA_ALLOW_UNAUTHENTICATED=1).
# Example: docker run -p 4141:4141 -e KOSHA_PROXY_TOKEN=<secret> ghcr.io/sriinnu/kosha
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4141/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "dist/cli.js"]
CMD ["serve", "--host", "0.0.0.0", "--port", "4141"]
