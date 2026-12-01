FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS frontend
WORKDIR /src
COPY web/package.json web/package-lock.json web/
RUN npm --prefix web ci
COPY web/ web/
RUN npm --prefix web run build:embedded

FROM rust:bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock build.rs ./
COPY migrations migrations
COPY src src
COPY --from=frontend /src/web/dist web/dist
RUN cargo build --features embedded-ui --release --locked

FROM debian:bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/* && useradd --system relay
USER relay
ENV RELAY_LISTEN=0.0.0.0:8080
EXPOSE 8080
ENTRYPOINT ["light-relay"]

FROM runtime AS prebuilt
ARG TARGETARCH
COPY release-binaries/${TARGETARCH}/light-relay /usr/local/bin/light-relay

FROM runtime AS source
COPY --from=build /src/target/release/light-relay /usr/local/bin/light-relay
