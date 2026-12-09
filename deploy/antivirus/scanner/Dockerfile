FROM scratch AS node-archive
ADD --checksum=sha256:d1925d6e631a2182b4982b0fd694e4e8a5aedee3dae26c82d5f47b13acc616b6 https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64-musl.tar.gz /node.tar.gz

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS node
RUN --mount=from=node-archive,target=/dist \
    tar -xzf /dist/node.tar.gz --strip-components=1 -C /usr/local node-v24.24.0-linux-x64-musl/bin/node

FROM clamav/clamav:1.4.6@sha256:cbc30de94b6e9b33ac14136ff45306cee02a1f9ae522394a3cc5b9215d1affe9
# CI supplies a unique value per run attempt to refresh packages and signatures.
ARG SIGNATURE_REFRESH
RUN test -n "$SIGNATURE_REFRESH" \
    && apk upgrade --no-cache \
    && apk add --no-cache 'zlib>=1.4-r0' libatomic libstdc++
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY clamd.mjs server.mjs start.mjs verify-signatures.mjs clamd.conf freshclam.conf ./
ENV TZ=UTC PORT=8080 NODE_ENV=production
RUN freshclam --config-file=/app/freshclam.conf --stdout --foreground \
    && node /app/verify-signatures.mjs
USER 100:101
EXPOSE 8080
HEALTHCHECK NONE
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "/app/start.mjs"]
