# One image for both Railway services (web/API and import worker); the start command differs.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY packages/importer/package.json packages/importer/
COPY packages/analytics/package.json packages/analytics/
RUN npm ci --ignore-scripts && npm rebuild esbuild
COPY . .
RUN npm run build

FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY packages/importer/package.json packages/importer/
COPY packages/analytics/package.json packages/analytics/
RUN npm ci --omit=dev --ignore-scripts && npm rebuild esbuild && npm cache clean --force
COPY --from=build /app/apps/web/dist apps/web/dist
COPY apps/api apps/api
COPY packages packages
COPY tsconfig.base.json tsconfig.json ./
EXPOSE 4000
# Default: web + API (runs migrations first). The worker service overrides this with `npm run worker`.
CMD ["npm", "start"]
