# One image, three roles: --role api | worker | all (§3).
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# Migrations are resolved relative to dist/ at runtime.
COPY migrations ./migrations
COPY config ./config
USER node
EXPOSE 8090
ENTRYPOINT ["node", "dist/main.js"]
CMD ["serve", "--config", "config/testnet.toml", "--role", "all"]
