FROM cgr.dev/chainguard/go@sha256:baae5de489700d3d30c6fb3e681c55f5720cfa44696f02f32b6a70bdecc37b97 AS builder
USER 0
ENV CGO_ENABLED=0 GOTOOLCHAIN=local
WORKDIR /src
COPY go.mod go.sum ./
RUN test "$(go env GOVERSION)" = go1.27.5 && sha256sum go.mod go.sum >/tmp/locks \
    && go mod download && go mod verify && sha256sum -c /tmp/locks
RUN GOPROXY=off go build -p 2 -mod=readonly -trimpath -ldflags="-s -w" -o /out/caddy github.com/caddyserver/caddy/v2/cmd/caddy \
    && mkdir -p /volumes/data /volumes/config

# The private checker runs curl inside this container to reach its own gateway.
FROM cgr.dev/chainguard/curl@sha256:cb984b92c05ed154cead4d19746b94b39b24b085b0cfa989dffc60331376428f
COPY --from=builder /out/caddy /usr/bin/caddy
COPY --from=builder --chown=65532:65532 /volumes/ /
ENV XDG_DATA_HOME=/data XDG_CONFIG_HOME=/config
USER 65532:65532
ENTRYPOINT []
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
