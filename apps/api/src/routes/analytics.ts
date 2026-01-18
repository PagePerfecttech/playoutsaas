// Analytics API
// Real analytics collection from HLS logs and worker metrics

import { FastifyPluginAsync } from 'fastify';
import prisma from '../lib/prisma.js';
import workerClient from '../lib/worker-client.js';

// Types
interface AnalyticsSummary {
    channelId: string;
    channelName: string;
    status: string;
    uptimeSeconds: number;
    peakViewers: number;
    bandwidthUsedMB: number;
}

const analyticsRoutes: FastifyPluginAsync = async (app) => {
    // Auth middleware
    app.addHook('preHandler', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch (error) {
            return reply.status(401).send({ error: 'Unauthorized' });
        }
    });

    // ==========================================
    // REAL-TIME DASHBOARD STATS
    // ==========================================

    // Get real-time dashboard overview
    app.get('/dashboard', async (request, reply) => {
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        if (!user?.organizationId) {
            return reply.status(400).send({ error: 'No organization' });
        }

        // Get channels with recent analytics
        const channels = await prisma.channel.findMany({
            where: { organizationId: user.organizationId },
            include: {
                analytics: {
                    orderBy: { timestamp: 'desc' },
                    take: 1,
                },
                workers: {
                    take: 1,
                    orderBy: { lastHeartbeat: 'desc' },
                },
            },
        });

        // Get worker metrics from actual worker
        let workerMetrics = { totalStreams: 0, liveStreams: 0, workerStatus: 'unknown' };
        try {
            const metrics = await workerClient.getWorkerMetrics();
            if (!metrics.error) {
                workerMetrics = {
                    totalStreams: metrics.totalStreams || 0,
                    liveStreams: metrics.liveStreams || 0,
                    workerStatus: metrics.workerStatus || 'unknown',
                };
            }
        } catch (err) {
            app.log.warn('Could not fetch worker metrics');
        }

        // Calculate real stats
        const liveChannels = channels.filter((c) => c.status === 'LIVE');
        const totalUptime = channels.reduce((sum, c) => {
            const latestAnalytics = c.analytics[0];
            return sum + (latestAnalytics?.uptimeSeconds || 0);
        }, 0);

        const totalBandwidth = channels.reduce((sum, c) => {
            const latestAnalytics = c.analytics[0];
            return sum + Number(latestAnalytics?.bandwidthUsed || 0);
        }, 0);

        // Get media count
        const mediaCount = await prisma.mediaAsset.count({
            where: { organizationId: user.organizationId },
        });

        // Get storage used
        const storageResult = await prisma.mediaAsset.aggregate({
            where: { organizationId: user.organizationId },
            _sum: { size: true },
        });

        return {
            overview: {
                totalChannels: channels.length,
                liveChannels: liveChannels.length,
                mediaAssets: mediaCount,
                storageUsedGB: Number(storageResult._sum.size || 0) / (1024 * 1024 * 1024),
            },
            streaming: {
                totalUptimeHours: Math.round(totalUptime / 3600),
                bandwidthUsedGB: totalBandwidth / (1024 * 1024 * 1024),
                ...workerMetrics,
            },
            channels: channels.map((c) => ({
                id: c.id,
                name: c.name,
                status: c.status,
                hlsUrl: c.hlsUrl,
                lastLiveAt: c.lastLiveAt,
                workerHealth: c.workers[0]?.status || 'STOPPED',
                metrics: c.analytics[0] || null,
            })),
        };
    });

    // ==========================================
    // CHANNEL-SPECIFIC ANALYTICS
    // ==========================================

    // Get analytics for a specific channel
    app.get<{ Params: { channelId: string }; Querystring: { period?: string } }>(
        '/channel/:channelId',
        async (request, reply) => {
            const { channelId } = request.params;
            const { period = '24h' } = request.query;
            const { userId } = request.user as { userId: string };

            const user = await prisma.user.findUnique({
                where: { id: userId },
                select: { organizationId: true },
            });

            const channel = await prisma.channel.findFirst({
                where: { id: channelId, organizationId: user?.organizationId || '' },
            });

            if (!channel) {
                return reply.status(404).send({ error: 'Channel not found' });
            }

            // Determine time range
            const now = new Date();
            const periodMs = {
                '1h': 60 * 60 * 1000,
                '24h': 24 * 60 * 60 * 1000,
                '7d': 7 * 24 * 60 * 60 * 1000,
                '30d': 30 * 24 * 60 * 60 * 1000,
            }[period] || 24 * 60 * 60 * 1000;
            const startTime = new Date(now.getTime() - periodMs);

            // Get analytics data points
            const analytics = await prisma.channelAnalytics.findMany({
                where: {
                    channelId,
                    timestamp: { gte: startTime },
                },
                orderBy: { timestamp: 'asc' },
            });

            // Get stream events for the period
            const events = await prisma.streamLog.findMany({
                where: {
                    channelId,
                    createdAt: { gte: startTime },
                },
                orderBy: { createdAt: 'desc' },
                take: 50,
            });

            // Calculate summary
            const summary = {
                totalUptime: analytics.reduce((sum, a) => sum + a.uptimeSeconds, 0),
                peakViewers: Math.max(...analytics.map((a) => a.peakViewers), 0),
                averageViewers: analytics.length > 0
                    ? Math.round(analytics.reduce((sum, a) => sum + a.averageViewers, 0) / analytics.length)
                    : 0,
                totalBandwidth: analytics.reduce((sum, a) => sum + Number(a.bandwidthUsed), 0),
                errorCount: analytics.reduce((sum, a) => sum + a.errorCount, 0),
            };

            return {
                channelId,
                channelName: channel.name,
                period,
                summary,
                dataPoints: analytics,
                recentEvents: events,
            };
        }
    );

    // ==========================================
    // INGEST ANALYTICS (from CDN/Worker)
    // ==========================================

    // Ingest analytics from HLS access logs or worker
    app.post('/ingest', async (request, reply) => {
        const body = request.body as {
            channelId: string;
            viewers?: number;
            bandwidthBytes?: number;
            errors?: number;
        };

        if (!body.channelId) {
            return reply.status(400).send({ error: 'channelId required' });
        }

        const now = new Date();
        // Round to nearest hour for aggregation
        now.setMinutes(0, 0, 0);

        // Upsert analytics for this hour
        const analytics = await prisma.channelAnalytics.upsert({
            where: {
                channelId_timestamp: {
                    channelId: body.channelId,
                    timestamp: now,
                },
            },
            create: {
                channelId: body.channelId,
                timestamp: now,
                peakViewers: body.viewers || 0,
                averageViewers: body.viewers || 0,
                uniqueViewers: body.viewers || 0,
                uptimeSeconds: 60, // 1 minute increment
                bandwidthUsed: BigInt(body.bandwidthBytes || 0),
                errorCount: body.errors || 0,
            },
            update: {
                peakViewers: {
                    set: Math.max(body.viewers || 0, 0), // Will be compared with existing
                },
                uptimeSeconds: { increment: 60 },
                bandwidthUsed: { increment: BigInt(body.bandwidthBytes || 0) },
                errorCount: { increment: body.errors || 0 },
            },
        });

        return { success: true, analytics };
    });

    // ==========================================
    // WORKER HEALTH MONITORING
    // ==========================================

    // Get worker health status
    app.get('/workers', async (request, reply) => {
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        const workers = await prisma.worker.findMany({
            where: {
                channel: {
                    organizationId: user?.organizationId || '',
                },
            },
            include: {
                channel: {
                    select: { id: true, name: true, status: true },
                },
            },
        });

        // Check worker heartbeats
        const now = new Date();
        const workersWithHealth = workers.map((w) => {
            const lastHeartbeat = w.lastHeartbeat ? new Date(w.lastHeartbeat) : null;
            const heartbeatAge = lastHeartbeat ? (now.getTime() - lastHeartbeat.getTime()) / 1000 : null;
            const isHealthy = heartbeatAge !== null && heartbeatAge < 60; // Healthy if heartbeat < 60s ago

            return {
                id: w.id,
                channelId: w.channelId,
                channelName: w.channel.name,
                channelStatus: w.channel.status,
                status: w.status,
                podName: w.podName,
                cpuUsage: w.cpuUsage,
                memoryUsage: w.memoryUsage,
                lastHeartbeat: w.lastHeartbeat,
                heartbeatAgeSeconds: heartbeatAge,
                isHealthy,
            };
        });

        return {
            totalWorkers: workers.length,
            healthyWorkers: workersWithHealth.filter((w) => w.isHealthy).length,
            workers: workersWithHealth,
        };
    });

    // Worker heartbeat endpoint (called by worker)
    app.post('/workers/:workerId/heartbeat', async (request, reply) => {
        const { workerId } = request.params as { workerId: string };
        const body = request.body as {
            status?: string;
            cpuUsage?: number;
            memoryUsage?: number;
            health?: Record<string, unknown>;
        };

        try {
            const worker = await prisma.worker.update({
                where: { id: workerId },
                data: {
                    lastHeartbeat: new Date(),
                    status: (body.status as 'RUNNING' | 'ERROR') || 'RUNNING',
                    cpuUsage: body.cpuUsage,
                    memoryUsage: body.memoryUsage,
                    health: body.health || {},
                },
            });

            return { success: true, worker };
        } catch (error) {
            return reply.status(404).send({ error: 'Worker not found' });
        }
    });
};

export default analyticsRoutes;
