# Go Playout Worker Dockerfile
# FFmpeg-based streaming engine for PLayout

FROM golang:1.22-alpine AS builder

# Install build dependencies
RUN apk add --no-cache git

WORKDIR /app

# Copy go mod files
COPY go.mod go.sum ./
RUN go mod download

# Copy source code
COPY . .

# Build the binary
RUN CGO_ENABLED=0 GOOS=linux go build -o playout ./cmd/playout

# ==========================================
# Runtime image
# ==========================================
FROM alpine:3.19

# Install FFmpeg and runtime dependencies
RUN apk add --no-cache \
    ffmpeg \
    ca-certificates \
    tzdata

WORKDIR /app

# Copy binary from builder
COPY --from=builder /app/playout .

# Create HLS output directory
RUN mkdir -p /var/hls && chmod 755 /var/hls

# Create non-root user
RUN addgroup -S playout && adduser -S playout -G playout
RUN chown -R playout:playout /app /var/hls

USER playout

# Environment variables
ENV PORT=8080
ENV HLS_OUTPUT_DIR=/var/hls
ENV API_URL=http://api:4000

# Expose port
EXPOSE 8080

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD wget -qO- http://localhost:8080/health || exit 1

# Run the worker
CMD ["./playout"]
