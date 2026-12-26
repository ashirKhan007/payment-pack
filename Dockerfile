FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY web web
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine
# Only the gate uses nftables. The three services share one image and start with different commands.
RUN apk add --no-cache nftables
WORKDIR /app
ENV NODE_ENV=production WEB_ROOT=/app/web/dist
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/web/dist web/dist
COPY package.json ./
COPY src src
USER node
CMD ["node", "src/wallet/main.ts"]
