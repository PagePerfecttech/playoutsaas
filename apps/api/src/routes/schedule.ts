import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';
import workerClient from '../lib/worker-client.js';

// Validation schemas
const createScheduleItemSchema = z.object({
    channelId: z.string(),
    assetId: z.string(),
    startTime: z.string().datetime(),
    endTime: z.string().datetime(),
    title: z.string().optional(),
    loop: z.boolean().optional().default(false),
});

const updateScheduleItemSchema = z.object({
    startTime: z.string().datetime().optional(),
    endTime: z.string().datetime().optional(),
    title: z.string().optional(),
    loop: z.boolean().optional(),
    order: z.number().optional(),
});

const scheduleRoutes: FastifyPluginAsync = async (app) => {
    // Helper: Sync schedule to worker when channel is live
    async function syncScheduleToWorker(channelId: string) {
        const channel = await prisma.channel.findUnique({
            where: { id: channelId },
            include: { fallbackAsset: true },
        });

        // Only sync if channel is live
        if (!channel || channel.status !== 'LIVE') {
            return;
        }

        // Get today's schedule
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const tomorrow = new Date(today);
        tomorrow.setDate(tomorrow.getDate() + 1);

        const scheduleItems = await prisma.scheduleItem.findMany({
            where: {
                channelId,
                startTime: { gte: today },
                endTime: { lte: tomorrow },
            },
            include: { asset: true },
            orderBy: [{ startTime: 'asc' }, { order: 'asc' }],
        });

        // Push to worker
        try {
            await workerClient.setSchedule({
                channelId,
                items: scheduleItems.map((item) => ({
                    assetId: item.assetId,
                    startTime: item.startTime.toISOString(),
                    endTime: item.endTime.toISOString(),
                    inputPath: item.asset.storageKey,
                    title: item.title || item.asset.name,
                })),
                loop: channel.loop,
                fallbackPath: channel.fallbackAsset?.storageKey,
            });
            app.log.info(`Schedule synced to worker for channel ${channelId}`);
        } catch (error) {
            app.log.warn(`Failed to sync schedule to worker: ${error}`);
        }
    }

    // Auth middleware
    app.addHook('preHandler', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch (error) {
            return reply.status(401).send({ error: 'Unauthorized' });
        }
    });

    // Get schedule for channel
    app.get('/channel/:channelId', async (request, reply) => {
        const { channelId } = request.params as { channelId: string };
        const query = request.query as { date?: string };
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        // Verify channel access
        const channel = await prisma.channel.findFirst({
            where: { id: channelId, organizationId: user?.organizationId || '' },
        });

        if (!channel) {
            return reply.status(404).send({ error: 'Channel not found' });
        }

        // Parse date range
        let startDate = new Date();
        startDate.setHours(0, 0, 0, 0);
        if (query.date) {
            startDate = new Date(query.date);
            startDate.setHours(0, 0, 0, 0);
        }
        const endDate = new Date(startDate);
        endDate.setDate(endDate.getDate() + 1);

        const scheduleItems = await prisma.scheduleItem.findMany({
            where: {
                channelId,
                startTime: { gte: startDate },
                endTime: { lte: endDate },
            },
            include: {
                asset: {
                    select: {
                        id: true,
                        name: true,
                        type: true,
                        duration: true,
                        thumbnailUrl: true,
                    },
                },
            },
            orderBy: [{ startTime: 'asc' }, { order: 'asc' }],
        });

        return reply.send({ scheduleItems });
    });

    // Get schedule for date range
    app.get('/channel/:channelId/range', async (request, reply) => {
        const { channelId } = request.params as { channelId: string };
        const query = request.query as { start: string; end: string };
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

        const startDate = new Date(query.start);
        const endDate = new Date(query.end);

        const scheduleItems = await prisma.scheduleItem.findMany({
            where: {
                channelId,
                startTime: { gte: startDate },
                endTime: { lte: endDate },
            },
            include: {
                asset: {
                    select: {
                        id: true,
                        name: true,
                        type: true,
                        duration: true,
                        thumbnailUrl: true,
                    },
                },
            },
            orderBy: [{ startTime: 'asc' }, { order: 'asc' }],
        });

        return reply.send({ scheduleItems });
    });

    // Create schedule item
    app.post('/', async (request, reply) => {
        try {
            const body = createScheduleItemSchema.parse(request.body);
            const { userId } = request.user as { userId: string };

            const user = await prisma.user.findUnique({
                where: { id: userId },
                select: { organizationId: true },
            });

            // Verify channel access
            const channel = await prisma.channel.findFirst({
                where: { id: body.channelId, organizationId: user?.organizationId || '' },
            });

            if (!channel) {
                return reply.status(404).send({ error: 'Channel not found' });
            }

            // Verify asset exists
            const asset = await prisma.mediaAsset.findFirst({
                where: { id: body.assetId, organizationId: user?.organizationId || '' },
            });

            if (!asset) {
                return reply.status(404).send({ error: 'Asset not found' });
            }

            const scheduleItem = await prisma.scheduleItem.create({
                data: {
                    channelId: body.channelId,
                    assetId: body.assetId,
                    startTime: new Date(body.startTime),
                    endTime: new Date(body.endTime),
                    title: body.title || asset.name,
                    loop: body.loop,
                },
                include: {
                    asset: {
                        select: {
                            id: true,
                            name: true,
                            type: true,
                            duration: true,
                            thumbnailUrl: true,
                        },
                    },
                },
            });

            // Log schedule change
            await prisma.streamLog.create({
                data: {
                    channelId: body.channelId,
                    eventType: 'SCHEDULE_CHANGE',
                    data: { action: 'CREATE', scheduleItemId: scheduleItem.id },
                },
            });

            // Sync to worker if channel is live
            await syncScheduleToWorker(body.channelId);

            return reply.status(201).send({ scheduleItem });
        } catch (error) {
            if (error instanceof z.ZodError) {
                return reply.status(400).send({ error: 'Validation error', details: error.errors });
            }
            app.log.error(error);
            return reply.status(500).send({ error: 'Internal server error' });
        }
    });

    // Update schedule item
    app.patch('/:id', async (request, reply) => {
        try {
            const { id } = request.params as { id: string };
            const body = updateScheduleItemSchema.parse(request.body);
            const { userId } = request.user as { userId: string };

            const user = await prisma.user.findUnique({
                where: { id: userId },
                select: { organizationId: true },
            });

            const existingItem = await prisma.scheduleItem.findUnique({
                where: { id },
                include: { channel: true },
            });

            if (!existingItem || existingItem.channel.organizationId !== user?.organizationId) {
                return reply.status(404).send({ error: 'Schedule item not found' });
            }

            const scheduleItem = await prisma.scheduleItem.update({
                where: { id },
                data: {
                    startTime: body.startTime ? new Date(body.startTime) : undefined,
                    endTime: body.endTime ? new Date(body.endTime) : undefined,
                    title: body.title,
                    loop: body.loop,
                    order: body.order,
                },
                include: {
                    asset: {
                        select: {
                            id: true,
                            name: true,
                            type: true,
                            duration: true,
                            thumbnailUrl: true,
                        },
                    },
                },
            });

            // Sync to worker if channel is live
            await syncScheduleToWorker(existingItem.channelId);

            return reply.send({ scheduleItem });
        } catch (error) {
            if (error instanceof z.ZodError) {
                return reply.status(400).send({ error: 'Validation error', details: error.errors });
            }
            app.log.error(error);
            return reply.status(500).send({ error: 'Internal server error' });
        }
    });

    // Delete schedule item
    app.delete('/:id', async (request, reply) => {
        const { id } = request.params as { id: string };
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        const item = await prisma.scheduleItem.findUnique({
            where: { id },
            include: { channel: true },
        });

        if (!item || item.channel.organizationId !== user?.organizationId) {
            return reply.status(404).send({ error: 'Schedule item not found' });
        }

        const channelId = item.channelId;
        await prisma.scheduleItem.delete({ where: { id } });

        // Sync to worker if channel is live
        await syncScheduleToWorker(channelId);

        return reply.send({ message: 'Schedule item deleted' });
    });

    // Bulk create schedule items
    app.post('/bulk', async (request, reply) => {
        try {
            const body = z.array(createScheduleItemSchema).parse(request.body);
            const { userId } = request.user as { userId: string };

            const user = await prisma.user.findUnique({
                where: { id: userId },
                select: { organizationId: true },
            });

            if (!user?.organizationId) {
                return reply.status(400).send({ error: 'No organization' });
            }

            const items = await prisma.scheduleItem.createManyAndReturn({
                data: body.map((item) => ({
                    channelId: item.channelId,
                    assetId: item.assetId,
                    startTime: new Date(item.startTime),
                    endTime: new Date(item.endTime),
                    title: item.title,
                    loop: item.loop,
                })),
            });

            return reply.status(201).send({ count: items.length });
        } catch (error) {
            if (error instanceof z.ZodError) {
                return reply.status(400).send({ error: 'Validation error', details: error.errors });
            }
            app.log.error(error);
            return reply.status(500).send({ error: 'Internal server error' });
        }
    });
};

export default scheduleRoutes;
