# syntax=docker/dockerfile:1

FROM node:24-alpine AS base
# Prisma detects the OpenSSL version to pick its schema-engine build (used by `migrate deploy`).
RUN apk add --no-cache openssl
WORKDIR /app

FROM base AS build
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
# postinstall runs `prisma generate`, so the schema is copied first.
RUN --mount=type=cache,target=/root/.npm npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM base
ENV NODE_ENV=production PORT=5000
# Files stay root-owned: the app user can read them but not change them.
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json prisma.config.ts ./
COPY prisma ./prisma
USER node
EXPOSE 5000
CMD ["node", "--enable-source-maps", "dist/server.js"]
