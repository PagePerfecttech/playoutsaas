#!/bin/bash
# ==========================================
# PLayout VPS Deployment Script
# For Ubuntu 22.04 Server
# ==========================================

set -e

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

echo -e "${GREEN}=========================================="
echo "PLayout VPS Deployment Script"
echo -e "==========================================${NC}"

# ==========================================
# Step 1: Update System
# ==========================================
echo -e "\n${YELLOW}[1/6] Updating system packages...${NC}"
apt-get update -y
apt-get upgrade -y

# ==========================================
# Step 2: Install Docker if not present
# ==========================================
echo -e "\n${YELLOW}[2/6] Checking Docker installation...${NC}"
if ! command -v docker &> /dev/null; then
    echo "Docker not found. Installing Docker..."
    apt-get install -y ca-certificates curl gnupg
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
    chmod a+r /etc/apt/keyrings/docker.gpg
    echo \
      "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu \
      $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | \
      tee /etc/apt/sources.list.d/docker.list > /dev/null
    apt-get update -y
    apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
    systemctl enable docker
    systemctl start docker
    echo -e "${GREEN}Docker installed successfully!${NC}"
else
    echo -e "${GREEN}Docker is already installed.${NC}"
fi

# ==========================================
# Step 3: Install Docker Compose (standalone)
# ==========================================
echo -e "\n${YELLOW}[3/6] Checking Docker Compose...${NC}"
if ! command -v docker-compose &> /dev/null; then
    echo "Installing Docker Compose standalone..."
    curl -SL https://github.com/docker/compose/releases/latest/download/docker-compose-linux-x86_64 -o /usr/local/bin/docker-compose
    chmod +x /usr/local/bin/docker-compose
    ln -sf /usr/local/bin/docker-compose /usr/bin/docker-compose
    echo -e "${GREEN}Docker Compose installed successfully!${NC}"
else
    echo -e "${GREEN}Docker Compose is already installed.${NC}"
fi

# ==========================================
# Step 4: Clean up old files
# ==========================================
echo -e "\n${YELLOW}[4/6] Cleaning up old files...${NC}"
PROJECT_DIR="/var/www/playout"

# Stop and remove any running containers
cd "$PROJECT_DIR" 2>/dev/null && docker-compose down --volumes 2>/dev/null || true
docker system prune -f 2>/dev/null || true

# Remove old project files
if [ -d "$PROJECT_DIR" ]; then
    rm -rf "$PROJECT_DIR"
    echo "Old project files removed."
fi

# Create fresh directory
mkdir -p "$PROJECT_DIR"
echo -e "${GREEN}Clean directory created at $PROJECT_DIR${NC}"

# ==========================================
# Step 5: Setup Nginx directory
# ==========================================
echo -e "\n${YELLOW}[5/6] Setting up Nginx configuration directory...${NC}"
mkdir -p "$PROJECT_DIR/docker/nginx"

# Create nginx.conf
cat > "$PROJECT_DIR/docker/nginx/nginx.conf" << 'NGINX_EOF'
worker_processes auto;
error_log /var/log/nginx/error.log warn;
pid /var/run/nginx.pid;

events {
    worker_connections 1024;
}

http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;

    log_format main '$remote_addr - $remote_user [$time_local] "$request" '
                    '$status $body_bytes_sent "$http_referer" '
                    '"$http_user_agent" "$http_x_forwarded_for"';

    access_log /var/log/nginx/access.log main;

    sendfile on;
    tcp_nopush on;
    tcp_nodelay on;
    keepalive_timeout 65;
    types_hash_max_size 2048;
    client_max_body_size 500M;

    gzip on;
    gzip_disable "msie6";
    gzip_vary on;
    gzip_proxied any;
    gzip_comp_level 6;
    gzip_types text/plain text/css text/xml application/json application/javascript application/rss+xml application/atom+xml image/svg+xml;

    # Rate limiting
    limit_req_zone $binary_remote_addr zone=api:10m rate=10r/s;

    upstream web {
        server web:3000;
    }

    upstream api {
        server api:4000;
    }

    server {
        listen 80;
        server_name _;

        # Frontend
        location / {
            proxy_pass http://web;
            proxy_http_version 1.1;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection 'upgrade';
            proxy_set_header Host $host;
            proxy_set_header X-Real-IP $remote_addr;
            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
            proxy_set_header X-Forwarded-Proto $scheme;
            proxy_cache_bypass $http_upgrade;
            proxy_read_timeout 86400;
        }

        # API
        location /api/ {
            limit_req zone=api burst=20 nodelay;
            proxy_pass http://api/;
            proxy_http_version 1.1;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection 'upgrade';
            proxy_set_header Host $host;
            proxy_set_header X-Real-IP $remote_addr;
            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
            proxy_set_header X-Forwarded-Proto $scheme;
            proxy_cache_bypass $http_upgrade;
            proxy_read_timeout 86400;
        }

        # WebSocket support for HLS/DASH streams
        location /ws/ {
            proxy_pass http://api/ws/;
            proxy_http_version 1.1;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection "upgrade";
            proxy_set_header Host $host;
            proxy_read_timeout 86400;
        }

        # Health check
        location /health {
            access_log off;
            return 200 "healthy\n";
            add_header Content-Type text/plain;
        }
    }
}
NGINX_EOF

# Create empty SSL directory
mkdir -p "$PROJECT_DIR/docker/nginx/ssl"
echo -e "${GREEN}Nginx configuration created!${NC}"

# ==========================================
# Step 6: Display upload instructions
# ==========================================
echo -e "\n${YELLOW}[6/6] Server is ready!${NC}"
echo ""
echo -e "${GREEN}=========================================="
echo "Server preparation complete!"
echo "=========================================="
echo ""
echo "Now upload your project files using:"
echo ""
echo "From Windows PowerShell:"
echo "  scp -r C:\\Users\\kndka\\OneDrive\\Desktop\\playoutsaas\\* root@109.199.120.192:/var/www/playout/"
echo ""
echo "After upload, run:"
echo "  cd /var/www/playout"
echo "  docker-compose up -d --build"
echo -e "==========================================${NC}"
