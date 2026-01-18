// Worker API Routes
// Handles communication between Node.js API and Go workers

import { FastifyPluginAsync } from 'fastify';
import prisma from '../lib/prisma.js';

interface StreamEvent {
    type: 'STREAM_STARTED' | 'STREAM_STOPPED' | 'STREAM_ERROR' | 'PROGRESS_UPDATE' | 'CONTENT_SWITCH';
    channel_id: string;
    stream_id?: string;
    timestamp: string;
    data?: Record<string, unknown>;
}

interface WorkerHeartbeat {
    worker_id: string;
    status: 'running' | 'idle' | 'error';
    active_streams: number;
    cpu_usage?: number;
    memory_usage?: number;
}

const workerRoutes: FastifyPluginAsync = async (app) => {
    // Receive events from Go workers
    app.post('/events', async (request, reply) => {
        const event = request.body as StreamEvent;

        app.log.info({ event }, 'Received worker event');

        try {
            // Update channel status based on event
            if (event.channel_id) {
                switch (event.type) {
                    case 'STREAM_STARTED':
                        await prisma.channel.update({
                            where: { id: event.channel_id },
                            data: {
                                status: 'LIVE',
                                lastLiveAt: new Date(),
                            },
                        });

                        // Log event
                        await prisma.streamLog.create({
                            data: {
                                channelId: event.channel_id,
                                eventType: 'STREAM_STARTED',
                                data: event.data || {},
                            },
                        });
                        break;

                    case 'STREAM_STOPPED':
                        await prisma.channel.update({
                            where: { id: event.channel_id },
                            data: { status: 'IDLE' },
                        });

                        await prisma.streamLog.create({
                            data: {
                                channelId: event.channel_id,
                                eventType: 'STREAM_STOPPED',
                                data: event.data || {},
                            },
                        });
                        break;

                    case 'STREAM_ERROR':
                        await prisma.channel.update({
                            where: { id: event.channel_id },
                            data: { status: 'ERROR' },
                        });

                        await prisma.streamLog.create({
                            data: {
                                channelId: event.channel_id,
                                eventType: 'ERROR',
                                severity: 'ERROR',
                                data: event.data || {},
                            },
                        });
                        break;

                    case 'PROGRESS_UPDATE':
                        // Update analytics (throttle these)
                        // Could be stored in Redis for real-time updates
                        break;
                }
            }

            // TODO: Broadcast to WebSocket clients

            return reply.send({ received: true });
        } catch (error) {
            app.log.error(error, 'Failed to process worker event');
            return reply.status(500).send({ error: 'Failed to process event' });
        }
    });

    // Receive heartbeat from workers
    app.post('/heartbeat', async (request, reply) => {
        const heartbeat = request.body as WorkerHeartbeat;

        try {
            await prisma.worker.upsert({
                where: { id: heartbeat.worker_id },
                create: {
                    id: heartbeat.worker_id,
                    status: heartbeat.status === 'running' ? 'RUNNING' : 'IDLE',
                    lastHeartbeat: new Date(),
                    activeChannels: heartbeat.active_streams,
                    cpuUsage: heartbeat.cpu_usage,
                    memoryUsage: heartbeat.memory_usage,
                },
                update: {
                    status: heartbeat.status === 'running' ? 'RUNNING' : 'IDLE',
                    lastHeartbeat: new Date(),
                    activeChannels: heartbeat.active_streams,
                    cpuUsage: heartbeat.cpu_usage,
                    memoryUsage: heartbeat.memory_usage,
                },
            });

            return reply.send({ ok: true });
        } catch (error) {
            app.log.error(error, 'Failed to process heartbeat');
            return reply.status(500).send({ error: 'Failed to process heartbeat' });
        }
    });

    // Get available workers for load balancing
    app.get('/available', async (request, reply) => {
        const workers = await prisma.worker.findMany({
            where: {
                status: { in: ['RUNNING', 'IDLE'] },
                lastHeartbeat: {
                    gte: new Date(Date.now() - 60000), // Active in last 60s
                },
            },
            orderBy: { activeChannels: 'asc' },
        });

        return reply.send({ workers });
    });

    // Assign channel to worker
    app.post('/assign', async (request, reply) => {
        const { channelId, workerId } = request.body as { channelId: string; workerId: string };

        try {
            await prisma.channel.update({
                where: { id: channelId },
                data: { workerId },
            });

            await prisma.worker.update({
                where: { id: workerId },
                data: {
                    activeChannels: { increment: 1 },
                },
            });

            return reply.send({ assigned: true });
        } catch (error) {
            app.log.error(error);
            return reply.status(500).send({ error: 'Failed to assign' });
        }
    });

    // Get assigned channels for worker
    app.get('/assignments/:workerId', async (request, reply) => {
        const { workerId } = request.params as { workerId: string };

        const channels = await prisma.channel.findMany({
            where: { workerId },
            select: { id: true, slug: true, status: true },
        });

        return reply.send({ channels });
    });

    // Get upcoming schedule for channel (Worker facing)
    app.get('/schedule/:channelId', async (request, reply) => {
        const { channelId } = request.params as { channelId: string };

        const now = new Date();
        const next24h = new Date(now.getTime() + 24 * 60 * 60 * 1000);

        const items = await prisma.scheduleItem.findMany({
            where: {
                channelId,
                startTime: { gte: now, lte: next24h },
            },
            include: {
                asset: {
                    select: {
                        storageKey: true,
                        duration: true,
                    },
                },
            },
            orderBy: { startTime: 'asc' },
        });

        const activeOverride = await prisma.liveOverride.findUnique({
            where: { channelId },
        });

        // Get channel for fallback asset
        const channel = await prisma.channel.findUnique({
            where: { id: channelId },
            include: {
                fallbackAsset: {
                    select: { storageKey: true }
                }
            }
        });

        // Get active outputs
        const outputs = await prisma.channelOutput.findMany({
            where: {
                channelId,
                enabled: true,
            },
            select: { url: true, streamKey: true, type: true }
        });

        // Construct output URLs (append stream key if RTMP)
        const outputUrls = outputs.map(o => {
            if (o.type === 'RTMP' && o.streamKey) {
                return `${o.url}/${o.streamKey}`;
            }
            return o.url;
        });

        return reply.send({
            items: items.map(i => ({
                id: i.id,
                startTime: i.startTime,
                endTime: i.endTime,
                assetPath: i.asset.storageKey,
                loop: i.loop,
                title: i.title,
            })),
            fallbackPath: channel?.fallbackAsset?.storageKey || "",
            loop: channel?.loop || false,
            override: activeOverride?.isActive ? activeOverride : null,
            outputs: outputUrls,
        });
    });

    // ==========================================
    // COMMAND INFRASTRUCTURE
    // ==========================================

    // Get pending commands for worker
    app.get('/commands/:workerId', async (request, reply) => {
        const { workerId } = request.params as { workerId: string };

        const commands = await prisma.workerCommand.findMany({
            where: {
                workerId,
                status: 'PENDING',
            },
            orderBy: { createdAt: 'asc' },
        });

        return reply.send({ commands });
    });

    // Acknowledge command
    app.post('/commands/:id/ack', async (request, reply) => {
        const { id } = request.params as { id: string };
        const { result, status = 'PROCESSED' } = request.body as { result?: any; status?: string };

        try {
            await prisma.workerCommand.update({
                where: { id },
                data: {
                    status,
                    result: result || {},
                    processedAt: new Date(),
                },
            });
            return reply.send({ success: true });
        } catch (error) {
            return reply.status(404).send({ error: 'Command not found' });
        }
    });
};

export default workerRoutes;
