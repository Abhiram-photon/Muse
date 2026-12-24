# AegisGraph dashboard (React + Vite build, served by nginx on 5173).
FROM node:24-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# Browser-side URLs: these are baked into the bundle at build time and must
# point at host-published ports, not compose service names.
ARG VITE_GATEWAY_URL=http://localhost:4021
ARG VITE_GRAPH_URL=http://localhost:8000
ARG VITE_TELEMETRY_TOKEN=aegis-dev-telemetry-token
ARG VITE_ADMIN_TOKEN=aegis-dev-admin-token
ENV VITE_GATEWAY_URL=$VITE_GATEWAY_URL \
    VITE_GRAPH_URL=$VITE_GRAPH_URL \
    VITE_TELEMETRY_TOKEN=$VITE_TELEMETRY_TOKEN \
    VITE_ADMIN_TOKEN=$VITE_ADMIN_TOKEN
RUN npm run build

FROM nginx:alpine AS runtime
COPY nginx.conf /etc/nginx/nginx.conf
COPY --from=builder /app/dist /usr/share/nginx/html
# nginx.conf runs workers as the nginx user with pid/temp paths under /tmp,
# so the master can run unprivileged on the unprivileged port 5173.
RUN mkdir -p /tmp/nginx-client-body /tmp/nginx-proxy /tmp/nginx-fastcgi \
        /tmp/nginx-uwsgi /tmp/nginx-scgi \
    && chown -R nginx:nginx /tmp/nginx-* /usr/share/nginx/html
USER nginx
EXPOSE 5173
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=6 \
    CMD wget -q -O /dev/null http://127.0.0.1:5173/health || exit 1
CMD ["nginx", "-g", "daemon off;"]
