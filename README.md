# PLayout - Cloud TV Broadcasting Platform

> Run your 24/7 TV channel entirely from the cloud.

## 🚀 Quick Start

### Prerequisites
- Node.js 20+
- Docker & Docker Compose
- PostgreSQL 16 (or use Docker)
- Redis 7 (or use Docker)

### Development Setup

```bash
# Clone the repository
cd playoutsaas

# Install dependencies for the web app
cd apps/web
npm install

# Run the development server
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) to see the application.

## 📂 Project Structure

```
playoutsaas/
├── apps/
│   ├── web/          # Next.js Frontend
│   └── api/          # Node.js Backend (coming soon)
├── packages/
│   ├── shared/       # Shared types/utils
│   └── worker/       # Go playout engine (coming soon)
├── docker/           # Docker configurations
│   └── nginx/        # Nginx reverse proxy config
└── scripts/          # Deployment scripts
```

## 🎯 Features

- **24/7 Cloud Playout** - Your channel runs non-stop in the cloud
- **Visual Schedule Builder** - Drag-and-drop timeline editor
- **HLS Streaming** - Industry-standard adaptive streaming
- **Real-time Monitoring** - Watch stream health and viewer counts
- **Graphics & Overlays** - Add logos, lower thirds, and tickers
- **CDN Distribution** - Deliver to millions via global CDN

## 💰 Pricing

| Plan | Price | Channels | Storage | Viewers |
|------|-------|----------|---------|---------|
| Starter | ₹999/mo | 1 | 50 GB | 1,000 |
| Pro | ₹2,999/mo | 3 | 200 GB | 5,000 |
| Business | ₹9,999/mo | 10 | 1 TB | 25,000 |

## 🛠️ Tech Stack

- **Frontend**: Next.js 14, TypeScript, CSS Modules
- **Backend**: Node.js, Fastify, Prisma
- **Database**: PostgreSQL, Redis
- **Media**: FFmpeg, HLS
- **Payments**: PhonePe

## 📝 License

Proprietary - All rights reserved.

---

Made with ❤️ in India
