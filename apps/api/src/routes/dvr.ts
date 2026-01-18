// DVR (Digital Video Recorder) / Catchup API
// Provides time-shift viewing and VOD access to past broadcasts

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';

const dvrConfigSchema = z.object({
    enabled: z.boolean(),
    retentionDays: z.number().min(1).max(30).default(7),
    maxRewindHours: z.number().min(1).max(24).default(4),
});

const dvrRoutes: FastifyPluginAsync = async (app) => {
    // Auth middleware
    app.addHook('preHandler', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch (error) {
            return reply.status(401).send({ error: 'Unauthorized' });
        }
    });

    // ==========================================
    // DVR CONFIGURATION
    // ==========================================

    // Get DVR settings for a channel
    app.get<{ Params: { channelId: string } }>('/channel/:channelId', async (request, reply) => {
        const { channelId } = request.params;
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

        return {
            channelId,
            channelName: channel.name,
            dvr: {
                enabled: true, // Default enabled
                retentionDays: 7,
                maxRewindHours: 4,
                storageUsedGB: 0,
                status: 'active',
            },
            catchup: {
                enabled: true,
                availableFrom: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(),
            },
        };
    });

    // Update DVR settings
    app.patch<{ Params: { channelId: string } }>('/channel/:channelId', async (request, reply) => {
        const { channelId } = request.params;
        const config = dvrConfigSchema.partial().parse(request.body);

        // In production, would update channel DVR settings in DB
        return {
            channelId,
            config,
            message: 'DVR settings updated',
        };
    });

    // ==========================================
    // CATCHUP / VOD ACCESS
    // ==========================================

    // Get available catchup content for a channel
    app.get<{ Params: { channelId: string }; Querystring: { date?: string } }>(
        '/channel/:channelId/catchup',
        async (request, reply) => {
            const { channelId } = request.params;
            const { date } = request.query;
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

            const targetDate = date ? new Date(date) : new Date();
            targetDate.setHours(0, 0, 0, 0);
            const nextDay = new Date(targetDate);
            nextDay.setDate(nextDay.getDate() + 1);

            // Get past schedule items as catchup content
            const scheduleItems = await prisma.scheduleItem.findMany({
                where: {
                    channelId,
                    endTime: { lte: new Date() }, // Already aired
                    startTime: { gte: targetDate, lt: nextDay },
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
                orderBy: { startTime: 'asc' },
            });

            // Transform to catchup VOD items
            const catchupItems = scheduleItems.map((item) => ({
                id: item.id,
                title: item.title || item.asset.name,
                thumbnail: item.asset.thumbnailUrl,
                duration: item.asset.duration || 0,
                airedAt: item.startTime.toISOString(),
                endedAt: item.endTime.toISOString(),
                assetId: item.assetId,
                playbackUrl: `/api/dvr/play/${item.id}`, // VOD playback URL
                expiresAt: new Date(item.endTime.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(),
            }));

            return {
                channelId,
                channelName: channel.name,
                date: targetDate.toISOString().split('T')[0],
                totalItems: catchupItems.length,
                items: catchupItems,
            };
        }
    );

    // ==========================================
    // TIME-SHIFT PLAYBACK
    // ==========================================

    // Get time-shifted stream URL
    app.get<{ Params: { channelId: string }; Querystring: { rewindMinutes?: string } }>(
        '/channel/:channelId/rewind',
        async (request, reply) => {
            const { channelId } = request.params;
            const rewindMinutes = parseInt(request.query.rewindMinutes || '0', 10);

            if (rewindMinutes > 240) { // Max 4 hours
                return reply.status(400).send({ error: 'Maximum rewind is 4 hours' });
            }

            const rewindTime = new Date(Date.now() - rewindMinutes * 60 * 1000);

            // Find what was playing at that time
            const scheduleItem = await prisma.scheduleItem.findFirst({
                where: {
                    channelId,
                    startTime: { lte: rewindTime },
                    endTime: { gt: rewindTime },
                },
                include: { asset: true },
            });

            if (!scheduleItem) {
                return reply.status(404).send({ error: 'No content available for this time' });
            }

            // Calculate position within the asset
            const positionSeconds = Math.floor((rewindTime.getTime() - scheduleItem.startTime.getTime()) / 1000);

            return {
                channelId,
                rewindTime: rewindTime.toISOString(),
                rewindMinutes,
                playing: {
                    title: scheduleItem.title || scheduleItem.asset.name,
                    assetId: scheduleItem.assetId,
                    positionSeconds,
                    totalDuration: scheduleItem.asset.duration || 0,
                    streamUrl: `/api/dvr/stream/${channelId}?start=${rewindTime.toISOString()}`,
                },
            };
        }
    );

    // ==========================================
    // VOD PLAYBACK
    // ==========================================

    // Get playback URL for specific catchup item
    app.get<{ Params: { itemId: string } }>('/play/:itemId', async (request, reply) => {
        const { itemId } = request.params;

        const scheduleItem = await prisma.scheduleItem.findUnique({
            where: { id: itemId },
            include: { asset: true, channel: true },
        });

        if (!scheduleItem) {
            return reply.status(404).send({ error: 'Content not found' });
        }

        // Check if still within retention period
        const retentionEnd = new Date(scheduleItem.endTime.getTime() + 7 * 24 * 60 * 60 * 1000);
        if (new Date() > retentionEnd) {
            return reply.status(410).send({ error: 'Content expired' });
        }

        return {
            id: scheduleItem.id,
            title: scheduleItem.title || scheduleItem.asset.name,
            channel: scheduleItem.channel.name,
            airedAt: scheduleItem.startTime.toISOString(),
            duration: scheduleItem.asset.duration || 0,
            playback: {
                hlsUrl: scheduleItem.asset.storageKey, // Direct asset path
                dashUrl: null, // Could add DASH if needed
                expiresAt: retentionEnd.toISOString(),
            },
        };
    });

    // ==========================================
    // RECORDING MANAGEMENT
    // ==========================================

    // Get DVR storage usage
    app.get<{ Params: { channelId: string } }>('/channel/:channelId/storage', async (request, reply) => {
        const { channelId } = request.params;

        const channel = await prisma.channel.findUnique({
            where: { id: channelId },
            select: { id: true, name: true },
        });

        if (!channel) {
            return reply.status(404).send({ error: 'Channel not found' });
        }

        // Calculate storage from aired schedule items in retention period
        const retentionStart = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

        const itemsCount = await prisma.scheduleItem.count({
            where: {
                channelId,
                endTime: { gte: retentionStart, lte: new Date() },
            },
        });

        return {
            channelId,
            storage: {
                totalGB: 100, // Placeholder quota
                usedGB: itemsCount * 0.5, // Estimate 500MB per hour
                availableGB: 100 - (itemsCount * 0.5),
                recordingsCount: itemsCount,
                retentionDays: 7,
                oldestRecording: retentionStart.toISOString(),
            },
        };
    });
};

export default dvrRoutes;
