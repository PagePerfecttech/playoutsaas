// SCTE-35 Ad Marker and FAST Monetization API
// Handles ad breaks, SCTE triggers, and as-run logs

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';
import workerClient from '../lib/worker-client.js';

// Validation schemas
const scheduleAdBreakSchema = z.object({
    channelId: z.string(),
    name: z.string().optional(),
    startTime: z.string().datetime(),
    duration: z.number().min(5).max(300),
    type: z.enum(['SCHEDULED', 'MANUAL', 'SSAI']),
    autoReturn: z.boolean().default(true),
    preRoll: z.number().default(5),
    spliceEventId: z.string().optional(),
});

const triggerScteSchema = z.object({
    channelId: z.string(),
    type: z.enum(['splice_insert', 'splice_null', 'time_signal']),
    duration: z.number().optional(),
    autoReturn: z.boolean().default(true),
    breakNum: z.number().optional(),
    breaksExpected: z.number().optional(),
    spliceEventId: z.string().optional(),
});

const scteRoutes: FastifyPluginAsync = async (app) => {
    // ==========================================
    // AD BREAK SCHEDULING
    // ==========================================

    // Schedule an ad break
    app.post('/ad-breaks', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const data = scheduleAdBreakSchema.parse(request.body);

        // Verify channel exists
        const channel = await prisma.channel.findUnique({
            where: { id: data.channelId },
        });

        if (!channel) {
            return reply.status(404).send({ error: 'Channel not found' });
        }

        // Generate SCTE-35 splice event ID
        const spliceEventId = data.spliceEventId || `splice_${Date.now()}`;

        const adBreak = await prisma.adBreak.create({
            data: {
                channelId: data.channelId,
                name: data.name,
                scheduledAt: new Date(data.startTime),
                duration: data.duration,
                type: data.type,
                status: 'SCHEDULED',
                autoReturn: data.autoReturn,
                preRoll: data.preRoll,
                spliceEventId,
            },
        });

        // Log event
        await prisma.streamLog.create({
            data: {
                channelId: data.channelId,
                eventType: 'SCHEDULE_CHANGE',
                data: {
                    action: 'ad_break_scheduled',
                    adBreakId: adBreak.id,
                    scheduledAt: adBreak.scheduledAt,
                    duration: adBreak.duration,
                    spliceEventId,
                },
            },
        });

        return reply.status(201).send({ adBreak });
    });

    // List scheduled ad breaks
    app.get<{ Params: { channelId: string } }>('/channel/:channelId/ad-breaks', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;

        const adBreaks = await prisma.adBreak.findMany({
            where: { channelId },
            orderBy: { scheduledAt: 'asc' },
        });

        return { adBreaks };
    });

    // Get single ad break
    app.get<{ Params: { id: string } }>('/ad-breaks/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        const adBreak = await prisma.adBreak.findUnique({
            where: { id },
        });

        if (!adBreak) {
            return reply.status(404).send({ error: 'Ad break not found' });
        }

        return { adBreak };
    });

    // Update ad break
    app.patch<{ Params: { id: string } }>('/ad-breaks/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        const data = scheduleAdBreakSchema.partial().parse(request.body);

        const existing = await prisma.adBreak.findUnique({ where: { id } });
        if (!existing) {
            return reply.status(404).send({ error: 'Ad break not found' });
        }

        if (existing.status === 'ACTIVE') {
            return reply.status(400).send({ error: 'Cannot update an active ad break' });
        }

        const adBreak = await prisma.adBreak.update({
            where: { id },
            data: {
                ...(data.name !== undefined && { name: data.name }),
                ...(data.startTime && { scheduledAt: new Date(data.startTime) }),
                ...(data.duration && { duration: data.duration }),
                ...(data.type && { type: data.type }),
                ...(data.autoReturn !== undefined && { autoReturn: data.autoReturn }),
                ...(data.preRoll !== undefined && { preRoll: data.preRoll }),
            },
        });

        return { adBreak };
    });

    // Cancel ad break
    app.delete<{ Params: { id: string } }>('/ad-breaks/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        const adBreak = await prisma.adBreak.findUnique({ where: { id } });
        if (!adBreak) {
            return reply.status(404).send({ error: 'Ad break not found' });
        }

        if (adBreak.status === 'ACTIVE') {
            return reply.status(400).send({ error: 'Cannot cancel an active ad break' });
        }

        await prisma.adBreak.update({
            where: { id },
            data: { status: 'CANCELLED' },
        });

        return { success: true };
    });

    // ==========================================
    // SCTE-35 TRIGGERS
    // ==========================================

    // Trigger SCTE-35 marker NOW (manual)
    app.post('/trigger', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const data = triggerScteSchema.parse(request.body);

        const channel = await prisma.channel.findUnique({
            where: { id: data.channelId },
        });

        if (!channel) {
            return reply.status(404).send({ error: 'Channel not found' });
        }

        if (channel.status !== 'LIVE') {
            return reply.status(400).send({ error: 'Channel is not live' });
        }

        const spliceEventId = data.spliceEventId || `splice_${Date.now()}`;

        // Create ad break record for manual trigger
        const adBreak = await prisma.adBreak.create({
            data: {
                channelId: data.channelId,
                name: `Manual SCTE-35 (${data.type})`,
                scheduledAt: new Date(),
                duration: data.duration || 30,
                type: 'MANUAL',
                status: 'ACTIVE',
                autoReturn: data.autoReturn,
                spliceEventId,
                triggeredAt: new Date(),
            },
        });

        // Find active worker for this channel
        const worker = await prisma.channel.findUnique({
            where: { id: data.channelId },
            select: {
                workers: {
                    take: 1,
                    orderBy: { lastHeartbeat: 'desc' }
                }
            }
        });

        // Queue command for worker
        if (worker?.workers[0]) {
            await prisma.workerCommand.create({
                data: {
                    workerId: worker.workers[0].id,
                    channelId: data.channelId,
                    type: 'SCTE',
                    payload: {
                        spliceEventId,
                        type: data.type,
                        duration: data.duration,
                        autoReturn: data.autoReturn,
                    },
                },
            });
        }

        const scteMessage = {
            type: data.type,
            spliceEventId,
            duration: data.duration,
            autoReturn: data.autoReturn,
            breakNum: data.breakNum,
            breaksExpected: data.breaksExpected,
            triggeredAt: new Date().toISOString(),
            base64: generateScte35Base64(data.type, spliceEventId, data.duration),
        };

        // Log SCTE trigger
        await prisma.streamLog.create({
            data: {
                channelId: data.channelId,
                eventType: 'SCHEDULE_CHANGE',
                data: {
                    action: 'scte_triggered',
                    adBreakId: adBreak.id,
                    scte: scteMessage,
                },
            },
        });

        return {
            success: true,
            adBreak,
            scte: scteMessage,
            message: `SCTE-35 ${data.type} triggered for channel ${channel.name}`,
        };
    });

    // Get SCTE-35 configuration for channel
    app.get<{ Params: { channelId: string } }>('/channel/:channelId/config', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;

        // Check for SSAI config
        const ssaiConfig = await prisma.sSAIConfig.findUnique({
            where: { channelId },
        });

        const config = {
            channelId,
            enabled: true,
            defaultDuration: 30,
            autoReturn: true,
            insertType: 'splice_insert',
            ssai: ssaiConfig ? {
                enabled: ssaiConfig.enabled,
                provider: ssaiConfig.provider,
                adDecisionServerUrl: ssaiConfig.adDecisionServerUrl,
            } : {
                enabled: false,
                serverUrl: '',
                adDecisionServer: '',
            },
            adPod: {
                minDuration: 15,
                maxDuration: 120,
                maxAdsPerPod: 4,
            },
        };

        return { config };
    });

    // ==========================================
    // AS-RUN LOGS (Proof of Play)
    // ==========================================

    // Get as-run log for a channel
    app.get<{ Params: { channelId: string }; Querystring: { date?: string; format?: string } }>('/channel/:channelId/as-run', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;
        const { date, format = 'json' } = request.query;

        const targetDate = date ? new Date(date) : new Date();
        const startOfDay = new Date(targetDate);
        startOfDay.setHours(0, 0, 0, 0);
        const endOfDay = new Date(targetDate);
        endOfDay.setHours(23, 59, 59, 999);

        // Get all stream logs for the day
        const logs = await prisma.streamLog.findMany({
            where: {
                channelId,
                createdAt: {
                    gte: startOfDay,
                    lte: endOfDay,
                },
            },
            orderBy: { createdAt: 'asc' },
        });

        // Get completed ad breaks for the day
        const adBreaks = await prisma.adBreak.findMany({
            where: {
                channelId,
                scheduledAt: {
                    gte: startOfDay,
                    lte: endOfDay,
                },
            },
            orderBy: { scheduledAt: 'asc' },
        });

        // Get channel info
        const channel = await prisma.channel.findUnique({
            where: { id: channelId },
            select: { name: true, slug: true },
        });

        const asRunLog = {
            channelId,
            channelName: channel?.name,
            date: startOfDay.toISOString().split('T')[0],
            generatedAt: new Date().toISOString(),
            summary: {
                totalEvents: logs.length,
                totalAdBreaks: adBreaks.length,
                completedAdBreaks: adBreaks.filter(b => b.status === 'COMPLETED').length,
                totalAdTime: adBreaks.reduce((sum, b) => sum + b.duration, 0),
            },
            adBreaks: adBreaks.map(b => ({
                id: b.id,
                name: b.name,
                scheduledAt: b.scheduledAt,
                triggeredAt: b.triggeredAt,
                completedAt: b.completedAt,
                duration: b.duration,
                status: b.status,
                spliceEventId: b.spliceEventId,
            })),
            events: logs.map(log => ({
                timestamp: log.createdAt,
                eventType: log.eventType,
                data: log.data,
            })),
        };

        if (format === 'csv') {
            const csvHeader = 'Timestamp,Type,Name,Duration,Status,Splice Event ID\n';
            const csvRows = adBreaks.map(b => {
                return `${b.scheduledAt.toISOString()},AD_BREAK,${b.name || ''},${b.duration},${b.status},${b.spliceEventId || ''}`;
            }).join('\n');

            reply.header('Content-Type', 'text/csv');
            reply.header('Content-Disposition', `attachment; filename="as-run-${channelId}-${asRunLog.date}.csv"`);
            return csvHeader + csvRows;
        }

        return asRunLog;
    });

    // Export ad report for advertisers
    app.get<{ Params: { channelId: string }; Querystring: { startDate: string; endDate: string } }>('/channel/:channelId/ad-report', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;
        const { startDate, endDate } = request.query;

        const adBreaks = await prisma.adBreak.findMany({
            where: {
                channelId,
                status: 'COMPLETED',
                scheduledAt: {
                    gte: new Date(startDate),
                    lte: new Date(endDate),
                },
            },
            orderBy: { scheduledAt: 'asc' },
        });

        const channel = await prisma.channel.findUnique({
            where: { id: channelId },
            select: { name: true },
        });

        const report = {
            channelId,
            channelName: channel?.name,
            reportPeriod: { startDate, endDate },
            generatedAt: new Date().toISOString(),
            summary: {
                totalAdBreaks: adBreaks.length,
                totalDuration: adBreaks.reduce((sum, b) => sum + b.duration, 0),
                averageDuration: adBreaks.length > 0 ? Math.round(adBreaks.reduce((sum, b) => sum + b.duration, 0) / adBreaks.length) : 0,
            },
            breaks: adBreaks.map(b => ({
                id: b.id,
                name: b.name,
                scheduledAt: b.scheduledAt,
                triggeredAt: b.triggeredAt,
                completedAt: b.completedAt,
                duration: b.duration,
                spliceEventId: b.spliceEventId,
            })),
        };

        return report;
    });
};

// ==========================================
// SCTE-35 HELPER FUNCTIONS
// ==========================================

function generateScte35Base64(type: string, spliceEventId: string, duration?: number) {
    const data = {
        type,
        spliceEventId,
        duration,
        timestamp: Date.now(),
    };
    return Buffer.from(JSON.stringify(data)).toString('base64');
}

export default scteRoutes;
