# AegisGraph gateway (Express, x402 v2 facilitator + paid APIs + MCP + WS).
FROM node:24-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /app/dist ./dist
# Any other runtime assets the build emits alongside dist/ are the gateway
# layer's responsibility; `npm start` is the contract entrypoint so this
# image does not assume a dist entry path.
USER node
EXPOSE 4021
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=6 \
    CMD wget -q -O /dev/null http://127.0.0.1:4021/health || exit 1
CMD ["npm", "start"]
