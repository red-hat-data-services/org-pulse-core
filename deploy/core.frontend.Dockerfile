# Org Pulse Core — Frontend (complete)
#
# Builds and serves the core platform with all core modules.
# Use this if you don't need to add extra modules. If you do, use
# core.frontend-builder.Dockerfile + core.frontend-runtime.Dockerfile instead.

# Stage 1: Build the Vue SPA
FROM registry.access.redhat.com/ubi9/nodejs-22-minimal AS build

USER 0

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY index.html vite.config.mjs tailwind.config.mjs postcss.config.mjs ./
COPY build/ ./build/
COPY src/ ./src/
COPY public/ ./public/
COPY shared/client/ ./shared/client/

# Copy all core modules
COPY modules/ ./modules/

RUN npm run build && \
    VITE_FEDERATION_BUILD=true npm run build -- --outDir dist-federation

# Stage 2: Serve with Red Hat Hardened nginx (distroless)
FROM registry.access.redhat.com/hi/nginx:latest

COPY deploy/nginx-default.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
COPY --from=build /app/dist-federation /usr/share/nginx/federation

EXPOSE 8080 8081
