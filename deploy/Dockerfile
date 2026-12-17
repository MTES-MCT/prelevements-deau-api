FROM scratch AS node-archive
ADD --checksum=sha256:d1925d6e631a2182b4982b0fd694e4e8a5aedee3dae26c82d5f47b13acc616b6 https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64-musl.tar.gz /node.tar.gz

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS base
ENV NODE_VERSION=24.24.0
RUN --mount=from=node-archive,target=/dist \
    apk add --no-cache libatomic libstdc++ \
    && tar -xzf /dist/node.tar.gz --strip-components=1 -C /usr/local \
    && test "$(node --version)" = "v$NODE_VERSION"
# Keep patched zlib and OpenSSL packages when the base image or build cache predates them.
RUN apk upgrade --no-cache && apk add --no-cache 'busybox>=1.37.0-r34' 'zlib>=1.4-r0' 'openssl>=3.5.10-r0'
WORKDIR /app
COPY package.json ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')" --ignore-scripts --no-audit --no-fund

FROM base AS builder
WORKDIR /app

ENV NODE_ENV=development

COPY package.json package-lock.json .npmrc ./
COPY prisma ./prisma

RUN npm ci --no-audit --no-fund
RUN npx prisma generate --schema=./prisma/schema

ENV NODE_ENV=production
RUN npm prune --omit=dev

FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production

RUN apk add --no-cache ca-certificates

# API, worker and private migrations run directly with Node; package managers are build-only.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg

COPY --from=builder /app/node_modules ./node_modules
COPY package.json package-lock.json prisma.config.ts ./
COPY api.js instrument.js worker.js ./
COPY db ./db
COPY lib ./lib
COPY prisma ./prisma
COPY scripts ./scripts
COPY data ./data

ARG ENV_NAME=testing
ENV PE_DEPLOY_ENV=${ENV_NAME}

COPY deploy/certs/${ENV_NAME} ./deploy/certs/${ENV_NAME}
COPY deploy/certs/${ENV_NAME}/redis-ca.pem /usr/local/share/ca-certificates/scw-redis-ca.crt
COPY deploy/certs/${ENV_NAME}/postgres-ca.pem /usr/local/share/ca-certificates/scw-postgres-ca.crt

RUN update-ca-certificates

ENV NODE_OPTIONS=--use-openssl-ca
ENV PORT=8080

EXPOSE 8080
CMD ["node", "api.js"]
