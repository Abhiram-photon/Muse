# AegisGraph contracts image: Anvil chain + one-shot Deploy/Seed, then Anvil
# keeps running as PID 1's child (see docker-entrypoint.sh).
# solc is pinned to 0.8.39 by foundry.toml in this directory (contracts layer).
FROM ghcr.io/foundry-rs/foundry:latest AS builder
WORKDIR /app
COPY . .
# Build once at image-build time so a broken contract fails the image build,
# not container start. `forge build` downloads the pinned solc 0.8.39.
RUN forge install foundry-rs/forge-std@v1.18.0 --no-git && forge build

FROM ghcr.io/foundry-rs/foundry:latest AS runtime
WORKDIR /app
# Non-root runtime user; works on both Alpine- and Debian-based foundry images.
RUN (adduser -D -u 10001 aegis 2>/dev/null || useradd --uid 10001 --create-home aegis) \
    && mkdir -p /deployments /app/deployments \
    && chown -R aegis:aegis /deployments /app
COPY --from=builder --chown=aegis:aegis /app /app
COPY --chown=aegis:aegis docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh
USER aegis
ENV CHAIN_ID=31337 \
    RPC_URL=http://127.0.0.1:8545 \
    DEPLOYMENTS_DIR=/deployments
EXPOSE 8545
HEALTHCHECK --interval=5s --timeout=3s --start-period=20s --retries=12 \
    CMD cast block-number --rpc-url http://127.0.0.1:8545 >/dev/null 2>&1 || exit 1
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
