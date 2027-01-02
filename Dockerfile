# syntax=docker/dockerfile:1

FROM rust:1-slim-trixie AS builder

WORKDIR /build

# Cache dependency compilation separately from crate source
COPY Cargo.toml Cargo.lock ./
RUN mkdir -p src && \
    printf 'pub fn _docker_dep_cache() {}\n' > src/lib.rs && \
    printf 'fn main() {}\n' > src/main.rs && \
    cargo build --release --locked && \
    rm -rf src

# Build release binary
COPY src ./src
RUN touch src/lib.rs src/main.rs && \
    cargo build --release --locked --bin kryeit_mapper && \
    strip target/release/kryeit_mapper

FROM debian:trixie-slim AS runtime

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=builder /build/target/release/kryeit_mapper /usr/local/bin/kryeit_mapper
COPY web /app/web

EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/kryeit_mapper"]
