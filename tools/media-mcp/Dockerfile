# syntax=docker/dockerfile:1

FROM golang:1.27.3-alpine@sha256:d530cf60723abf1ffae0cd16bb546b379ec0550d2f3815e5b16ed69dbc00fba4 AS build
WORKDIR /src
COPY go.mod ./
COPY *.go ./
ARG REVISION=unknown
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w -X main.revision=${REVISION}" -o /out/media-mcp . \
 && mkdir /out/data

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/media-mcp /media-mcp
COPY --from=build --chown=65532:65532 /out/data /data
ENV MEDIA_MCP_ADDR=:8760 MEDIA_MCP_DATA_DIR=/data
USER 65532:65532
EXPOSE 8760
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["/media-mcp", "healthcheck"]
ENTRYPOINT ["/media-mcp"]
