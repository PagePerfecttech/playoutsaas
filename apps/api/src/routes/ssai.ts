// SSAI (Server-Side Ad Insertion) Workflow API
// Handles integration with ad servers and SSAI providers

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';

// Validation schemas
const ssaiConfigSchema = z.object({
    channelId: z.string(),
    enabled: z.boolean().default(false),
    provider: z.enum(['CUSTOM', 'AWS_MEDIATAILOR', 'GOOGLE_DAI', 'HARMONIC', 'EDGECAST']),
    adDecisionServerUrl: z.string().url().optional(),
    adInsertionUrl: z.string().url().optional(),
    slateUrl: z.string().url().optional(),
    contentSourceId: z.string().optional(),
    vastVersion: z.string().default('4.0'),
    customParams: z.record(z.string()).optional(),
});

const ssaiRoutes: FastifyPluginAsync = async (app) => {
    // ==========================================
    // SSAI CONFIGURATION
    // ==========================================

    // Get SSAI config for channel
    app.get<{ Params: { channelId: string } }>('/channel/:channelId/config', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;

        const config = await prisma.sSAIConfig.findUnique({
            where: { channelId },
        });

        if (!config) {
            return {
                config: {
                    channelId,
                    enabled: false,
                    provider: 'CUSTOM',
                    vastVersion: '4.0',
                },
            };
        }

        return { config };
    });

    // Update/Create SSAI config
    app.put<{ Params: { channelId: string } }>('/channel/:channelId/config', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;
        const data = ssaiConfigSchema.parse({ channelId, ...request.body });

        const config = await prisma.sSAIConfig.upsert({
            where: { channelId },
            create: {
                channelId: data.channelId,
                enabled: data.enabled,
                provider: data.provider,
                adDecisionServerUrl: data.adDecisionServerUrl,
                adInsertionUrl: data.adInsertionUrl,
                slateUrl: data.slateUrl,
                contentSourceId: data.contentSourceId,
                customParams: data.customParams || {},
            },
            update: {
                enabled: data.enabled,
                provider: data.provider,
                adDecisionServerUrl: data.adDecisionServerUrl,
                adInsertionUrl: data.adInsertionUrl,
                slateUrl: data.slateUrl,
                contentSourceId: data.contentSourceId,
                customParams: data.customParams || {},
            },
        });

        // Log configuration change
        await prisma.streamLog.create({
            data: {
                channelId,
                eventType: 'SCHEDULE_CHANGE',
                data: { action: 'ssai_config_updated', provider: data.provider },
            },
        });

        return { config };
    });

    // Toggle SSAI on/off
    app.post<{ Params: { channelId: string } }>('/channel/:channelId/toggle', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;

        const existing = await prisma.sSAIConfig.findUnique({ where: { channelId } });
        if (!existing) {
            return reply.status(400).send({ error: 'SSAI not configured for this channel' });
        }

        const config = await prisma.sSAIConfig.update({
            where: { channelId },
            data: { enabled: !existing.enabled },
        });

        return { enabled: config.enabled };
    });

    // ==========================================
    // AD MANIFEST GENERATION
    // ==========================================

    // Get SSAI manifest URL for a channel
    app.get<{ Params: { channelId: string } }>('/channel/:channelId/manifest', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;
        const { deviceId, targeting } = request.query as { deviceId?: string; targeting?: string };

        const config = await prisma.sSAIConfig.findUnique({ where: { channelId } });
        const channel = await prisma.channel.findUnique({
            where: { id: channelId },
            select: { hlsUrl: true, streamKey: true },
        });

        if (!channel) {
            return reply.status(404).send({ error: 'Channel not found' });
        }

        const baseManifestUrl = channel.hlsUrl || `https://stream.playout.in/${channel.streamKey}/index.m3u8`;

        const ssaiManifestUrl = config?.enabled
            ? `${config.adInsertionUrl || baseManifestUrl}?device=${deviceId || 'unknown'}&${targeting || ''}`
            : baseManifestUrl;

        return {
            channelId,
            manifestUrl: ssaiManifestUrl,
            ssaiEnabled: config?.enabled || false,
            provider: config?.provider,
        };
    });

    // ==========================================
    // AD REQUEST / VAST
    // ==========================================

    // Generate VAST request URL
    app.get<{ Params: { channelId: string } }>('/channel/:channelId/vast', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;
        const config = await prisma.sSAIConfig.findUnique({ where: { channelId } });

        if (!config?.adDecisionServerUrl) {
            return reply.status(400).send({ error: 'Ad decision server not configured' });
        }

        const settings = config.settings as any || {};
        const vastUrl = buildVastUrl(config.adDecisionServerUrl, settings.customParams || {}, request.query as Record<string, string>);

        return {
            vastUrl,
            vastVersion: settings.vastVersion || '4.0',
        };
    });

    // Request ad from ADS (proxy for debugging)
    app.post('/request-ad', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { adsUrl, params } = request.body as { adsUrl: string; params?: Record<string, string> };

        try {
            const url = new URL(adsUrl);
            if (params) {
                Object.entries(params).forEach(([key, value]) => {
                    url.searchParams.append(key, value);
                });
            }

            const response = await fetch(url.toString());
            const vastXml = await response.text();

            return {
                success: true,
                vastXml,
                responseStatus: response.status,
            };
        } catch (error: any) {
            return reply.status(500).send({ error: error.message });
        }
    });

    // ==========================================
    // AD INSERTION LOGS
    // ==========================================

    // Get ad insertion logs
    app.get<{ Params: { channelId: string } }>('/channel/:channelId/logs', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;
        const { limit = 50 } = request.query as { limit?: number };

        // First get the SSAI config for this channel
        const config = await prisma.sSAIConfig.findUnique({ where: { channelId } });
        if (!config) {
            return { logs: [] };
        }

        const logs = await prisma.adInsertionLog.findMany({
            where: { configId: config.id },
            orderBy: { timestamp: 'desc' },
            take: Number(limit),
        });

        return { logs };
    });

    // Log ad insertion event (called by worker)
    app.post('/log', async (request, reply) => {
        const { channelId, event, adId, sessionId, data } = request.body as {
            channelId: string;
            event: string;
            adId?: string;
            sessionId?: string;
            data: any;
        };

        // Get the SSAI config for this channel
        const config = await prisma.sSAIConfig.findUnique({ where: { channelId } });
        if (!config) {
            return reply.status(400).send({ error: 'SSAI not configured for channel' });
        }

        const log = await prisma.adInsertionLog.create({
            data: {
                configId: config.id,
                event,
                adId,
                sessionId,
                data,
            },
        });

        return { logged: true, logId: log.id };
    });

    // ==========================================
    // AD METRICS / REPORTING
    // ==========================================

    // Get ad performance metrics
    app.get<{ Params: { channelId: string } }>('/channel/:channelId/metrics', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;
        const { startDate, endDate } = request.query as { startDate?: string; endDate?: string };

        // Get SSAI config for channel
        const config = await prisma.sSAIConfig.findUnique({ where: { channelId } });
        if (!config) {
            return {
                channelId,
                period: { startDate, endDate },
                metrics: { totalAdRequests: 0, totalAdStarts: 0, totalAdCompletes: 0, totalAdErrors: 0, fillRate: 0, completionRate: 0, errorRate: 0 },
            };
        }

        const where: any = { configId: config.id };
        if (startDate || endDate) {
            where.timestamp = {};
            if (startDate) where.timestamp.gte = new Date(startDate);
            if (endDate) where.timestamp.lte = new Date(endDate);
        }

        const logs = await prisma.adInsertionLog.findMany({ where });

        const adRequests = logs.filter(l => l.event === 'ad_request').length;
        const adStarts = logs.filter(l => l.event === 'ad_start').length;
        const adCompletes = logs.filter(l => l.event === 'ad_complete').length;
        const adErrors = logs.filter(l => l.event === 'ad_error').length;

        return {
            channelId,
            period: { startDate, endDate },
            metrics: {
                totalAdRequests: adRequests,
                totalAdStarts: adStarts,
                totalAdCompletes: adCompletes,
                totalAdErrors: adErrors,
                fillRate: adRequests > 0 ? Math.round((adStarts / adRequests) * 100) : 0,
                completionRate: adStarts > 0 ? Math.round((adCompletes / adStarts) * 100) : 0,
                errorRate: adRequests > 0 ? Math.round((adErrors / adRequests) * 100) : 0,
            },
        };
    });

    // ==========================================
    // PROVIDER PRESETS
    // ==========================================

    app.get('/providers', async () => {
        return {
            providers: [
                { id: 'CUSTOM', name: 'Custom SSAI', description: 'Configure your own SSAI workflow', fields: ['adDecisionServerUrl', 'manifestUrl'] },
                { id: 'AWS_MEDIATAILOR', name: 'AWS MediaTailor', description: 'Amazon Elemental MediaTailor', fields: ['adDecisionServerUrl', 'contentSourceId'], docsUrl: 'https://docs.aws.amazon.com/mediatailor/' },
                { id: 'GOOGLE_DAI', name: 'Google DAI', description: 'Google Dynamic Ad Insertion', fields: ['adDecisionServerUrl', 'contentSourceId'], docsUrl: 'https://developers.google.com/ad-manager/dynamic-ad-insertion' },
                { id: 'HARMONIC', name: 'Harmonic VOS', description: 'Harmonic Video OS ad insertion', fields: ['adDecisionServerUrl', 'manifestUrl'] },
                { id: 'EDGECAST', name: 'Edgecast SSAI', description: 'Verizon Edgecast SSAI', fields: ['adDecisionServerUrl', 'manifestUrl'] },
            ],
        };
    });
};

// Helper functions
function buildVastUrl(baseUrl: string, customParams: Record<string, string>, queryParams: Record<string, string>): string {
    const url = new URL(baseUrl);

    // Add standard macros
    const macros: Record<string, string> = {
        '[TIMESTAMP]': Date.now().toString(),
        '[CACHEBUSTER]': Math.random().toString(36).substring(2),
        '[PLAYBACKPOSITION]': queryParams.position || '0',
        '[DURATION]': queryParams.duration || '30',
        ...queryParams,
    };

    let vastUrl = url.toString();
    Object.entries(macros).forEach(([macro, value]) => {
        vastUrl = vastUrl.replace(macro, encodeURIComponent(value));
    });

    if (customParams) {
        Object.entries(customParams).forEach(([key, value]) => {
            url.searchParams.append(key, value);
        });
    }

    return vastUrl;
}

export default ssaiRoutes;
