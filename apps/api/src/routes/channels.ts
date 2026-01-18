import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';
import workerClient from '../lib/worker-client.js';
import crypto from 'crypto';

// Validation schemas
const createChannelSchema = z.object({
    name: z.string().min(2, 'Channel name must be at least 2 characters'),
    description: z.string().optional(),
    isPublic: z.boolean().optional().default(false),
});

const updateChannelSchema = z.object({
    name: z.string().min(2).optional(),
    description: z.string().optional(),
    isPublic: z.boolean().optional(),
    settings: z.record(z.any()).optional(),
    fallbackAssetId: z.string().optional(),
});

// Generate slug from name
function generateSlug(name: string): string {
    return name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
}

// Generate stream key
function generateStreamKey(): string {
    return `sk_${crypto.randomBytes(24).toString('hex')}`;
}

const channelRoutes: FastifyPluginAsync = async (app) => {
    // Auth middleware for all routes
    app.addHook('preHandler', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch (error) {
            return reply.status(401).send({
                error: 'Unauthorized',
                message: 'Please login to continue',
            });
        }
    });

    // List all channels
    app.get('/', async (request, reply) => {
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        if (!user?.organizationId) {
            return reply.status(400).send({
                error: 'No organization',
                message: 'Please create or join an organization first',
            });
        }

        const channels = await prisma.channel.findMany({
            where: { organizationId: user.organizationId },
            include: {
                _count: {
                    select: {
                        scheduleItems: true,
                        overlays: true,
                    },
                },
                workers: {
                    select: {
                        status: true,
                        lastHeartbeat: true,
                    },
                },
            },
            orderBy: { createdAt: 'desc' },
        });

        return reply.send({ channels });
    });

    // Get single channel
    app.get('/:id', async (request, reply) => {
        const { id } = request.params as { id: string };
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        const channel = await prisma.channel.findFirst({
            where: {
                id,
                organizationId: user?.organizationId || '',
            },
            include: {
                overlays: true,
                workers: true,
                _count: {
                    select: {
                        scheduleItems: true,
                        streamLogs: true,
                    },
                },
            },
        });

        if (!channel) {
            return reply.status(404).send({
                error: 'Channel not found',
            });
        }

        return reply.send({ channel });
    });

    // Create channel
    app.post('/', async (request, reply) => {
        try {
            const body = createChannelSchema.parse(request.body);
            const { userId } = request.user as { userId: string };

            const user = await prisma.user.findUnique({
                where: { id: userId },
                include: {
                    organization: {
                        include: {
                            _count: {
                                select: { channels: true },
                            },
                        },
                    },
                },
            });

            if (!user?.organizationId || !user.organization) {
                return reply.status(400).send({
                    error: 'No organization',
                    message: 'Please create an organization first',
                });
            }

            // Check channel limit
            if (user.organization._count.channels >= user.organization.maxChannels) {
                return reply.status(403).send({
                    error: 'Channel limit reached',
                    message: `Your plan allows maximum ${user.organization.maxChannels} channels. Please upgrade to add more.`,
                });
            }

            const slug = generateSlug(body.name);
            const streamKey = generateStreamKey();

            const channel = await prisma.channel.create({
                data: {
                    name: body.name,
                    slug: `${slug}-${Date.now()}`,
                    description: body.description,
                    isPublic: body.isPublic,
                    streamKey,
                    organizationId: user.organizationId,
                    settings: {},
                },
                include: {
                    workers: true,
                },
            });

            // Log activity
            await prisma.activityLog.create({
                data: {
                    userId,
                    action: 'CHANNEL_CREATED',
                    entityType: 'channel',
                    entityId: channel.id,
                    metadata: { channelName: channel.name },
                    ipAddress: request.ip,
                    userAgent: request.headers['user-agent'] || null,
                },
            });

            return reply.status(201).send({
                message: 'Channel created successfully',
                channel,
            });
        } catch (error) {
            if (error instanceof z.ZodError) {
                return reply.status(400).send({
                    error: 'Validation error',
                    details: error.errors,
                });
            }
            app.log.error(error);
            return reply.status(500).send({
                error: 'Internal server error',
                message: 'Failed to create channel',
            });
        }
    });

    // Update channel
    app.patch('/:id', async (request, reply) => {
        try {
            const { id } = request.params as { id: string };
            const body = updateChannelSchema.parse(request.body);
            const { userId } = request.user as { userId: string };

            const user = await prisma.user.findUnique({
                where: { id: userId },
                select: { organizationId: true },
            });

            const existingChannel = await prisma.channel.findFirst({
                where: { id, organizationId: user?.organizationId || '' },
            });

            if (!existingChannel) {
                return reply.status(404).send({
                    error: 'Channel not found',
                });
            }

            const channel = await prisma.channel.update({
                where: { id },
                data: {
                    name: body.name,
                    description: body.description,
                    isPublic: body.isPublic,
                    settings: body.settings,
                    fallbackAssetId: body.fallbackAssetId,
                },
            });

            return reply.send({
                message: 'Channel updated successfully',
                channel,
            });
        } catch (error) {
            if (error instanceof z.ZodError) {
                return reply.status(400).send({
                    error: 'Validation error',
                    details: error.errors,
                });
            }
            app.log.error(error);
            return reply.status(500).send({
                error: 'Internal server error',
                message: 'Failed to update channel',
            });
        }
    });

    // Delete channel
    app.delete('/:id', async (request, reply) => {
        const { id } = request.params as { id: string };
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true, role: true },
        });

        // Only owners and admins can delete channels
        if (!['OWNER', 'ADMIN'].includes(user?.role || '')) {
            return reply.status(403).send({
                error: 'Permission denied',
                message: 'Only owners and admins can delete channels',
            });
        }

        const channel = await prisma.channel.findFirst({
            where: { id, organizationId: user?.organizationId || '' },
        });

        if (!channel) {
            return reply.status(404).send({
                error: 'Channel not found',
            });
        }

        // Check if channel is live
        if (channel.status === 'LIVE') {
            return reply.status(400).send({
                error: 'Channel is live',
                message: 'Please stop the channel before deleting',
            });
        }

        await prisma.channel.delete({ where: { id } });

        return reply.send({
            message: 'Channel deleted successfully',
        });
    });

    // Start channel
    app.post('/:id/start', async (request, reply) => {
        const { id } = request.params as { id: string };
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        const channel = await prisma.channel.findFirst({
            where: { id, organizationId: user?.organizationId || '' },
            include: {
                fallbackAsset: true,
            },
        });

        if (!channel) {
            return reply.status(404).send({
                error: 'Channel not found',
            });
        }

        if (channel.status === 'LIVE') {
            return reply.status(400).send({
                error: 'Channel already running',
            });
        }

        // Update channel status to STARTING
        await prisma.channel.update({
            where: { id },
            data: { status: 'STARTING' },
        });

        // Create or update worker record
        await prisma.worker.upsert({
            where: { channelId: id },
            create: {
                channelId: id,
                status: 'STARTING',
            },
            update: {
                status: 'STARTING',
                lastHeartbeat: new Date(),
            },
        });

        // Call worker to actually start the stream
        const fallbackPath = channel.fallbackAsset?.storageKey || '';
        const workerResult = await workerClient.startStream({
            channelId: id,
            inputPath: fallbackPath || '/dev/null', // Will use schedule when available
            loop: channel.loop,
            fallbackUrl: fallbackPath,
        });

        if (workerResult.error) {
            // Revert status on error
            await prisma.channel.update({
                where: { id },
                data: { status: 'ERROR' },
            });
            app.log.error(`Worker start failed: ${workerResult.error}`);
            return reply.status(500).send({
                error: 'Failed to start stream',
                details: workerResult.error,
            });
        }

        // Update channel with HLS URL and LIVE status
        const hlsUrl = workerResult.hlsPath || `/hls/${id}/index.m3u8`;
        await prisma.channel.update({
            where: { id },
            data: {
                status: 'LIVE',
                hlsUrl,
                lastLiveAt: new Date(),
            },
        });

        // Update worker status
        await prisma.worker.updateMany({
            where: { channelId: id },
            data: { status: 'RUNNING' },
        });

        // Log stream start
        await prisma.streamLog.create({
            data: {
                channelId: id,
                eventType: 'START',
                data: { triggeredBy: userId, hlsUrl },
            },
        });

        return reply.send({
            message: 'Channel started successfully',
            status: 'LIVE',
            hlsUrl,
        });
    });

    // Stop channel
    app.post('/:id/stop', async (request, reply) => {
        const { id } = request.params as { id: string };
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        const channel = await prisma.channel.findFirst({
            where: { id, organizationId: user?.organizationId || '' },
        });

        if (!channel) {
            return reply.status(404).send({
                error: 'Channel not found',
            });
        }

        if (channel.status === 'IDLE') {
            return reply.status(400).send({
                error: 'Channel not running',
            });
        }

        // Update channel status to STOPPING
        await prisma.channel.update({
            where: { id },
            data: { status: 'STOPPING' },
        });

        // Call worker to stop the stream
        const workerResult = await workerClient.stopStream({ channelId: id });

        if (workerResult.error) {
            app.log.warn(`Worker stop warning: ${workerResult.error}`);
            // Continue anyway - worker might already be stopped
        }

        // Update channel status to IDLE
        await prisma.channel.update({
            where: { id },
            data: { status: 'IDLE' },
        });

        // Update worker
        await prisma.worker.updateMany({
            where: { channelId: id },
            data: { status: 'STOPPED' },
        });

        // Log stream stop
        await prisma.streamLog.create({
            data: {
                channelId: id,
                eventType: 'STOP',
                data: { triggeredBy: userId },
            },
        });

        return reply.send({
            message: 'Channel stopped successfully',
            status: 'IDLE',
        });
    });

    // Regenerate stream key
    app.post('/:id/regenerate-key', async (request, reply) => {
        const { id } = request.params as { id: string };
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true, role: true },
        });

        if (!['OWNER', 'ADMIN', 'MANAGER'].includes(user?.role || '')) {
            return reply.status(403).send({
                error: 'Permission denied',
            });
        }

        const channel = await prisma.channel.findFirst({
            where: { id, organizationId: user?.organizationId || '' },
        });

        if (!channel) {
            return reply.status(404).send({
                error: 'Channel not found',
            });
        }

        const newStreamKey = generateStreamKey();

        await prisma.channel.update({
            where: { id },
            data: { streamKey: newStreamKey },
        });

        return reply.send({
            message: 'Stream key regenerated',
            streamKey: newStreamKey,
        });
    });
};

export default channelRoutes;
