// Live Override and Return-to-Schedule API
// Handles manual live feed injection and schedule control

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';

// Validation schemas
const liveOverrideSchema = z.object({
    channelId: z.string(),
    type: z.enum(['LIVE_FEED', 'EMERGENCY_SLATE', 'MANUAL_ASSET']),
    sourceUrl: z.string().optional(),
    slateAssetId: z.string().optional(),
    reason: z.string().optional(),
    scheduledReturn: z.string().datetime().optional(),
});

const emergencySlateSchema = z.object({
    channelId: z.string(),
    slateAssetId: z.string().optional(),
    message: z.string().optional(),
    duration: z.number().optional(),
});

const liveControlRoutes: FastifyPluginAsync = async (app) => {
    // ==========================================
    // LIVE OVERRIDE (Manual feed injection)
    // ==========================================

    // Start live override
    app.post('/override/start', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const data = liveOverrideSchema.parse(request.body);
        const userId = (request as any).user.id;

        const channel = await prisma.channel.findUnique({
            where: { id: data.channelId },
        });

        if (!channel) {
            return reply.status(404).send({ error: 'Channel not found' });
        }

        if (channel.status !== 'LIVE') {
            return reply.status(400).send({ error: 'Channel must be live to override' });
        }

        // Check if already overriding
        const existing = await prisma.liveOverride.findUnique({
            where: { channelId: data.channelId },
        });

        if (existing?.isActive) {
            return reply.status(400).send({ error: 'Live override already active' });
        }

        // Create or update live override
        const override = await prisma.liveOverride.upsert({
            where: { channelId: data.channelId },
            create: {
                channelId: data.channelId,
                isActive: true,
                type: data.type,
                sourceUrl: data.sourceUrl,
                slateAssetId: data.slateAssetId,
                reason: data.reason,
                startedAt: new Date(),
                scheduledReturn: data.scheduledReturn ? new Date(data.scheduledReturn) : null,
                operatorId: userId,
            },
            update: {
                isActive: true,
                type: data.type,
                sourceUrl: data.sourceUrl,
                slateAssetId: data.slateAssetId,
                reason: data.reason,
                startedAt: new Date(),
                scheduledReturn: data.scheduledReturn ? new Date(data.scheduledReturn) : null,
                operatorId: userId,
                isPaused: false,
            },
        });

        // Log event
        await prisma.streamLog.create({
            data: {
                channelId: data.channelId,
                eventType: 'SCHEDULE_CHANGE',
                data: {
                    action: 'live_override_started',
                    type: data.type,
                    sourceUrl: data.sourceUrl,
                    reason: data.reason,
                    operatorId: userId,
                },
            },
        });

        return {
            success: true,
            message: `Live override started for ${channel.name}`,
            override,
        };
    });

    // Stop live override (return to schedule)
    app.post<{ Params: { channelId: string } }>('/override/:channelId/stop', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;

        const override = await prisma.liveOverride.findUnique({
            where: { channelId },
        });

        if (!override?.isActive) {
            return reply.status(400).send({ error: 'No active live override' });
        }

        const duration = override.startedAt
            ? Math.round((Date.now() - override.startedAt.getTime()) / 1000)
            : 0;

        // Deactivate override
        await prisma.liveOverride.update({
            where: { channelId },
            data: {
                isActive: false,
            },
        });

        // Log return to schedule
        await prisma.streamLog.create({
            data: {
                channelId,
                eventType: 'SCHEDULE_CHANGE',
                data: {
                    action: 'live_override_ended',
                    duration,
                    returnedTo: 'scheduled_content',
                },
            },
        });

        return {
            success: true,
            message: 'Returned to scheduled content',
            overrideDuration: duration,
        };
    });

    // Get current override status
    app.get<{ Params: { channelId: string } }>('/override/:channelId/status', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;

        const override = await prisma.liveOverride.findUnique({
            where: { channelId },
        });

        return {
            channelId,
            isOverrideActive: override?.isActive || false,
            override: override?.isActive ? override : null,
        };
    });

    // Pause/resume override output
    app.post<{ Params: { channelId: string } }>('/override/:channelId/pause', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;
        const { pause = true } = request.body as { pause?: boolean };

        const override = await prisma.liveOverride.findUnique({
            where: { channelId },
        });

        if (!override?.isActive) {
            return reply.status(400).send({ error: 'No active live override' });
        }

        await prisma.liveOverride.update({
            where: { channelId },
            data: { isPaused: pause },
        });

        return {
            success: true,
            message: pause ? 'Override paused' : 'Override resumed',
        };
    });

    // ==========================================
    // EMERGENCY SLATE
    // ==========================================

    // Trigger emergency slate
    app.post('/emergency-slate', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const data = emergencySlateSchema.parse(request.body);
        const userId = (request as any).user.id;

        const channel = await prisma.channel.findUnique({
            where: { id: data.channelId },
            include: { fallbackAsset: true },
        });

        if (!channel) {
            return reply.status(404).send({ error: 'Channel not found' });
        }

        // Use provided slate or fallback asset
        let slateAssetId = data.slateAssetId || channel.fallbackAssetId;

        // Create override for emergency slate
        const override = await prisma.liveOverride.upsert({
            where: { channelId: data.channelId },
            create: {
                channelId: data.channelId,
                isActive: true,
                type: 'EMERGENCY_SLATE',
                slateAssetId,
                reason: data.message || 'Emergency slate triggered',
                startedAt: new Date(),
                scheduledReturn: data.duration ? new Date(Date.now() + data.duration * 1000) : null,
                operatorId: userId,
            },
            update: {
                isActive: true,
                type: 'EMERGENCY_SLATE',
                slateAssetId,
                reason: data.message || 'Emergency slate triggered',
                startedAt: new Date(),
                scheduledReturn: data.duration ? new Date(Date.now() + data.duration * 1000) : null,
                operatorId: userId,
                isPaused: false,
            },
        });

        // Log event
        await prisma.streamLog.create({
            data: {
                channelId: data.channelId,
                eventType: 'FALLBACK_TRIGGERED',
                data: {
                    action: 'emergency_slate_triggered',
                    slateAssetId,
                    message: data.message,
                    autoReturnAfter: data.duration,
                },
            },
        });

        return {
            success: true,
            message: 'Emergency slate activated',
            override,
        };
    });

    // ==========================================
    // QUICK CONTROLS (Operator hotkeys in UI)
    // ==========================================

    // Skip current content
    app.post<{ Params: { channelId: string } }>('/control/:channelId/skip', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;

        const current = await prisma.scheduleItem.findFirst({
            where: { channelId, status: 'PLAYING' },
        });

        if (current) {
            await prisma.scheduleItem.update({
                where: { id: current.id },
                data: { status: 'SKIPPED' },
            });
        }

        await prisma.streamLog.create({
            data: {
                channelId,
                eventType: 'SCHEDULE_CHANGE',
                data: { action: 'content_skipped', skippedItemId: current?.id },
            },
        });

        return { success: true, skippedItem: current?.id };
    });

    // Restart current content
    app.post<{ Params: { channelId: string } }>('/control/:channelId/restart', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;

        await prisma.streamLog.create({
            data: {
                channelId,
                eventType: 'SCHEDULE_CHANGE',
                data: { action: 'content_restarted' },
            },
        });

        return { success: true, message: 'Content restarted' };
    });

    // Extend current content
    app.post<{ Params: { channelId: string } }>('/control/:channelId/extend', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;
        const { minutes = 5 } = request.body as { minutes?: number };

        const current = await prisma.scheduleItem.findFirst({
            where: { channelId, status: 'PLAYING' },
        });

        if (current) {
            const newEndTime = new Date(current.endTime.getTime() + minutes * 60000);
            await prisma.scheduleItem.update({
                where: { id: current.id },
                data: { endTime: newEndTime },
            });
        }

        await prisma.streamLog.create({
            data: {
                channelId,
                eventType: 'SCHEDULE_CHANGE',
                data: { action: 'content_extended', minutes },
            },
        });

        return { success: true, extendedBy: minutes };
    });

    // ==========================================
    // CHANNEL STATE
    // ==========================================

    // Get full channel state (desired + actual)
    app.get<{ Params: { channelId: string } }>('/state/:channelId', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;

        const channel = await prisma.channel.findUnique({
            where: { id: channelId },
            include: {
                overlays: { where: { isActive: true } },
                workers: true,
            },
        });

        if (!channel) {
            return reply.status(404).send({ error: 'Channel not found' });
        }

        const currentSchedule = await prisma.scheduleItem.findFirst({
            where: { channelId, status: 'PLAYING' },
            include: { asset: true },
        });

        const nextSchedule = await prisma.scheduleItem.findFirst({
            where: {
                channelId,
                status: 'SCHEDULED',
                startTime: { gte: new Date() },
            },
            orderBy: { startTime: 'asc' },
            include: { asset: true },
        });

        const override = await prisma.liveOverride.findUnique({
            where: { channelId },
        });

        return {
            channel: {
                id: channel.id,
                name: channel.name,
                status: channel.status,
                isPublic: channel.isPublic,
            },
            desired: {
                content: currentSchedule?.asset?.name || 'None scheduled',
                assetId: currentSchedule?.assetId,
                startTime: currentSchedule?.startTime,
                endTime: currentSchedule?.endTime,
            },
            actual: {
                isOverrideActive: override?.isActive || false,
                content: override?.isActive
                    ? (override.type === 'EMERGENCY_SLATE' ? 'Emergency Slate' : 'Live Override')
                    : currentSchedule?.asset?.name || 'Unknown',
                source: override?.isActive
                    ? { type: override.type, url: override.sourceUrl }
                    : { type: 'scheduled' },
            },
            next: nextSchedule ? {
                content: nextSchedule.asset?.name,
                assetId: nextSchedule.assetId,
                startTime: nextSchedule.startTime,
            } : null,
            overlays: channel.overlays,
            worker: channel.workers[0] || null,
            override: override?.isActive ? override : null,
        };
    });
};

export default liveControlRoutes;
