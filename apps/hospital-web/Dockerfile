# Hospital/workforce-facing web app (static SPA served by nginx). Build from
# the monorepo root so npm workspace hoisting and the
# @med-workforce/canonical-model workspace dependency resolve correctly (see
# docker-compose.yml / .github/workflows, which pass `.` as the build context).
FROM node:20-alpine AS build
WORKDIR /repo
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/canonical-model/package.json packages/canonical-model/package.json
COPY apps/hospital-web/package.json apps/hospital-web/package.json
RUN npm ci
COPY packages/canonical-model packages/canonical-model
COPY apps/hospital-web apps/hospital-web
# VITE_API_BASE_URL is only a build-time fallback; the runtime value comes
# from the API_BASE_URL environment variable via /config.js (see docker/).
ARG VITE_API_BASE_URL=""
ENV VITE_API_BASE_URL=$VITE_API_BASE_URL
RUN npm run build --workspace apps/hospital-web

FROM nginx:1.27-alpine
# Served config is a template so the Content-Security-Policy's connect-src
# can name the API host from the same API_BASE_URL the runtime config uses.
# The base image's entrypoint renders /etc/nginx/templates/*.template with
# envsubst into /etc/nginx/conf.d/ before nginx starts.
COPY apps/hospital-web/docker/default.conf.template /etc/nginx/templates/default.conf.template
COPY apps/hospital-web/docker/security-headers.inc.template /etc/nginx/templates/security-headers.inc.template
# API_BASE_URL is set per deployment; empty here so a local `docker run`
# without it still renders a valid (if API-less) policy.
ENV API_BASE_URL=""
ENV NGINX_ENVSUBST_FILTER="^API_BASE_URL$"
COPY apps/hospital-web/docker/40-runtime-config.sh /docker-entrypoint.d/40-runtime-config.sh
RUN chmod +x /docker-entrypoint.d/40-runtime-config.sh
COPY --from=build /repo/apps/hospital-web/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1/healthz || exit 1
