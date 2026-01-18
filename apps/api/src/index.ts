import Fastify from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import dotenv from 'dotenv';

// Load environment variables
dotenv.config();

// Import routes
import authRoutes from './routes/auth.js';
import channelRoutes from './routes/channels.js';
import mediaRoutes from './routes/media.js';
import scheduleRoutes from './routes/schedule.js';
import playlistRoutes from './routes/playlists.js';
import userRoutes from './routes/users.js';
import healthRoutes from './routes/health.js';
import workerRoutes from './routes/worker.js';
import validationRoutes from './routes/validation.js';
import simulationRoutes from './routes/simulation.js';
import webhookRoutes from './routes/webhooks.js';
import auditRoutes from './routes/audit.js';
import adminAssetRoutes from './routes/admin-assets.js';
import adminUsersRoutes from './routes/admin-users.js';
import starterPackRoutes from './routes/starter-packs.js';
// Feature routes - Phase 1
import overlayRoutes from './routes/overlays.js';
import scteRoutes from './routes/scte.js';
import liveControlRoutes from './routes/live-control.js';
import outputRoutes from './routes/outputs.js';
import alertRoutes from './routes/alerts.js';
// Feature routes - Phase 2 (Enterprise)
import recurringScheduleRoutes from './routes/recurring-schedules.js';
import captionRoutes from './routes/captions.js';
import audioTrackRoutes from './routes/audio-tracks.js';
import storageRoutes from './routes/storage.js';
import ssaiRoutes from './routes/ssai.js';
import manifestRoutes from './routes/manifest.js';
import scheduleImportRoutes from './routes/schedule-import.js';
import analyticsRoutes from './routes/analytics.js';
import epgRoutes from './routes/epg.js';
import dvrRoutes from './routes/dvr.js';
// Feature routes - Phase 3 (Enterprise+)
import ssoRoutes from './routes/sso.js';
import drRoutes from './routes/disaster-recovery.js';
import robotViewerRoutes from './routes/robot-viewer.js';
import html5OverlayRoutes from './routes/html5-overlays.js';
// Industry Standards
import scte104Routes from './routes/scte104.js';
import esamRoutes from './routes/esam.js';
import easRoutes from './routes/eas.js';

// Create Fastify instance
const app = Fastify({
    logger: {
        level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
        transport:
            process.env.NODE_ENV !== 'production'
                ? {
                    target: 'pino-pretty',
                    options: {
                        colorize: true,
                    },
                }
                : undefined,
    },
});

// Register plugins
async function registerPlugins() {
    // CORS
    await app.register(cors, {
        origin: process.env.FRONTEND_URL || 'http://localhost:3000',
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    });

    // JWT
    await app.register(jwt, {
        secret: process.env.JWT_SECRET || 'super-secret-key-change-in-production',
        sign: {
            expiresIn: '15m', // Access token expires in 15 minutes
        },
    });

    // Cookies
    await app.register(cookie, {
        secret: process.env.COOKIE_SECRET || 'cookie-secret-change-in-production',
        parseOptions: {},
    });

    // Multipart (file uploads)
    await app.register(multipart, {
        limits: {
            fileSize: 10 * 1024 * 1024 * 1024, // 10GB max file size
        },
    });

    // Add authenticate decorator for routes that need it
    app.decorate('authenticate', async (request: any, reply: any) => {
        try {
            await request.jwtVerify();
        } catch (error) {
            return reply.status(401).send({ error: 'Unauthorized' });
        }
    });
}

// Register routes
async function registerRoutes() {
    // Core routes
    await app.register(healthRoutes, { prefix: '/api' });
    await app.register(authRoutes, { prefix: '/api/auth' });
    await app.register(userRoutes, { prefix: '/api/users' });
    await app.register(channelRoutes, { prefix: '/api/channels' });
    await app.register(mediaRoutes, { prefix: '/api/media' });
    await app.register(scheduleRoutes, { prefix: '/api/schedule' });
    await app.register(playlistRoutes, { prefix: '/api/playlists' });
    await app.register(workerRoutes, { prefix: '/api/worker' });
    await app.register(validationRoutes, { prefix: '/api/validation' });
    await app.register(simulationRoutes, { prefix: '/api/simulation' });
    await app.register(webhookRoutes, { prefix: '/api/webhooks' });
    await app.register(auditRoutes, { prefix: '/api/audit' });
    await app.register(adminAssetRoutes, { prefix: '/api/admin-assets' });
    await app.register(adminUsersRoutes, { prefix: '/api/admin/users' });
    await app.register(starterPackRoutes, { prefix: '/api/starter-packs' });
    await app.register(analyticsRoutes, { prefix: '/api/analytics' });

    // Feature routes - Phase 1
    await app.register(overlayRoutes, { prefix: '/api/overlays' });
    await app.register(scteRoutes, { prefix: '/api/scte' });
    await app.register(liveControlRoutes, { prefix: '/api/live-control' });
    await app.register(outputRoutes, { prefix: '/api/outputs' });
    await app.register(alertRoutes, { prefix: '/api/alerts' });

    // Feature routes - Phase 2 (Enterprise)
    await app.register(recurringScheduleRoutes, { prefix: '/api/recurring-schedules' });
    await app.register(captionRoutes, { prefix: '/api/captions' });
    await app.register(audioTrackRoutes, { prefix: '/api/audio-tracks' });
    await app.register(storageRoutes, { prefix: '/api/storage' });
    await app.register(ssaiRoutes, { prefix: '/api/ssai' });
    await app.register(manifestRoutes, { prefix: '/api' });
    await app.register(scheduleImportRoutes, { prefix: '/api/schedule-import' });
    await app.register(epgRoutes, { prefix: '/api/epg' });
    await app.register(dvrRoutes, { prefix: '/api/dvr' });

    // Feature routes - Phase 3 (Enterprise+)
    await app.register(ssoRoutes, { prefix: '/api/sso' });
    await app.register(drRoutes, { prefix: '/api/dr' });
    await app.register(robotViewerRoutes, { prefix: '/api/robot-viewer' });
    await app.register(html5OverlayRoutes, { prefix: '/api/html5-overlays' });

    // Industry Standards
    await app.register(scte104Routes, { prefix: '/api/scte104' });
    await app.register(esamRoutes, { prefix: '/api/esam' });
    await app.register(easRoutes, { prefix: '/api/eas' });
}

// Start server
async function start() {
    try {
        await registerPlugins();
        await registerRoutes();

        const port = parseInt(process.env.PORT || '4000', 10);
        const host = process.env.HOST || '0.0.0.0';

        await app.listen({ port, host });

        console.log(`
🚀 PLayout API Server is running!
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📍 Local:    http://localhost:${port}
📍 Network:  http://${host}:${port}
📝 API Docs: http://localhost:${port}/api/docs
🏥 Health:   http://localhost:${port}/api/health
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    `);
    } catch (error) {
        app.log.error(error);
        process.exit(1);
    }
}

start();

export default app;
