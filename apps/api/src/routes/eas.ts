// EAS/CAP (Emergency Alert System / Common Alerting Protocol) API
// Handles FCC-required emergency alerts for US broadcast

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';

// EAS Event Codes (subset of official codes)
const EAS_EVENT_CODES = {
    EAN: 'Emergency Action Notification',
    EAT: 'Emergency Action Termination',
    NIC: 'National Information Center',
    NPT: 'National Periodic Test',
    RMT: 'Required Monthly Test',
    RWT: 'Required Weekly Test',
    TOR: 'Tornado Warning',
    SVR: 'Severe Thunderstorm Warning',
    FFW: 'Flash Flood Warning',
    TSW: 'Tsunami Warning',
    HUW: 'Hurricane Warning',
    EQW: 'Earthquake Warning',
    VOW: 'Volcano Warning',
    LAE: 'Local Area Emergency',
    CDW: 'Civil Danger Warning',
    NUW: 'Nuclear Power Plant Warning',
    HMW: 'Hazardous Materials Warning',
    SPW: 'Shelter in Place Warning',
    BZW: 'Blizzard Warning',
    FRW: 'Fire Warning',
    LEW: 'Law Enforcement Warning',
    AVW: 'Avalanche Warning',
    CEM: 'Civil Emergency Message',
} as const;

// CAP Alert Severity
const CAP_SEVERITY = ['Extreme', 'Severe', 'Moderate', 'Minor', 'Unknown'] as const;

// Validation schemas
const easAlertSchema = z.object({
    identifier: z.string(),
    eventCode: z.string(),
    originator: z.string().default('PEP'), // Primary Entry Point
    expires: z.string(), // ISO 8601
    headline: z.string(),
    description: z.string().optional(),
    instruction: z.string().optional(),
    severity: z.enum(CAP_SEVERITY).default('Unknown'),
    urgency: z.enum(['Immediate', 'Expected', 'Future', 'Past', 'Unknown']).default('Unknown'),
    certainty: z.enum(['Observed', 'Likely', 'Possible', 'Unlikely', 'Unknown']).default('Unknown'),
    areas: z.array(z.object({
        areaDesc: z.string(),
        geocode: z.string().optional(), // FIPS code
    })).optional(),
    audioUrl: z.string().url().optional(),
});

const easConfigSchema = z.object({
    enabled: z.boolean(),
    autoInterrupt: z.boolean().default(true), // Auto-interrupt programming
    audioOverlay: z.boolean().default(true), // Play EAS audio
    crawlOverlay: z.boolean().default(true), // Show text crawl
    testAlerts: z.boolean().default(false), // Include test alerts
    filterArea: z.array(z.string()).optional(), // FIPS codes to filter
});

const easRoutes: FastifyPluginAsync = async (app) => {
    // Auth middleware
    app.addHook('preHandler', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch (error) {
            return reply.status(401).send({ error: 'Unauthorized' });
        }
    });

    // ==========================================
    // EAS CONFIGURATION
    // ==========================================

    // Get EAS configuration
    app.get('/config', async (request, reply) => {
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        return {
            organizationId: user?.organizationId,
            config: {
                enabled: true,
                autoInterrupt: true,
                audioOverlay: true,
                crawlOverlay: true,
                testAlerts: false,
                filterArea: [],
            },
            eventCodes: EAS_EVENT_CODES,
            severityLevels: CAP_SEVERITY,
        };
    });

    // Update EAS configuration
    app.put('/config', async (request, reply) => {
        const config = easConfigSchema.parse(request.body);
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        // Log config change
        await prisma.activityLog.create({
            data: {
                userId,
                action: 'eas_config_updated',
                entityType: 'organization',
                entityId: user?.organizationId || '',
                metadata: { config },
            },
        });

        return { message: 'EAS configuration updated', config };
    });

    // ==========================================
    // ALERT INGESTION
    // ==========================================

    // Receive EAS/CAP alert (from IPAWS or EAS encoder)
    app.post('/alert', async (request, reply) => {
        const alert = easAlertSchema.parse(request.body);
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        // Get all live channels for this org
        const liveChannels = await prisma.channel.findMany({
            where: {
                organizationId: user?.organizationId || '',
                status: 'LIVE',
            },
            select: { id: true, name: true },
        });

        // Log alert for each channel
        for (const channel of liveChannels) {
            await prisma.streamLog.create({
                data: {
                    channelId: channel.id,
                    eventType: 'SCHEDULE_CHANGE',
                    data: {
                        action: 'eas_alert_received',
                        alertId: alert.identifier,
                        eventCode: alert.eventCode,
                        eventName: EAS_EVENT_CODES[alert.eventCode as keyof typeof EAS_EVENT_CODES] || alert.eventCode,
                        severity: alert.severity,
                        headline: alert.headline,
                    },
                },
            });
        }

        return {
            success: true,
            alertId: alert.identifier,
            eventCode: alert.eventCode,
            eventName: EAS_EVENT_CODES[alert.eventCode as keyof typeof EAS_EVENT_CODES] || alert.eventCode,
            affectedChannels: liveChannels.map((c) => ({ id: c.id, name: c.name })),
            action: 'broadcast_initiated',
        };
    });

    // ==========================================
    // ACTIVE ALERTS
    // ==========================================

    // Get active alerts
    app.get('/active', async (request, reply) => {
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        // Get recent EAS alerts from logs
        const recentAlerts = await prisma.streamLog.findMany({
            where: {
                channel: {
                    organizationId: user?.organizationId || '',
                },
                data: {
                    path: ['action'],
                    equals: 'eas_alert_received',
                },
                createdAt: {
                    gte: new Date(Date.now() - 24 * 60 * 60 * 1000), // Last 24 hours
                },
            },
            orderBy: { createdAt: 'desc' },
            take: 50,
            include: {
                channel: { select: { id: true, name: true } },
            },
        });

        return {
            activeAlerts: recentAlerts.map((log) => ({
                id: log.id,
                channelId: log.channelId,
                channelName: log.channel.name,
                timestamp: log.createdAt,
                data: log.data,
            })),
        };
    });

    // ==========================================
    // MANUAL ALERT TRIGGER
    // ==========================================

    // Trigger manual EAS alert on channel
    app.post<{ Params: { channelId: string } }>('/trigger/:channelId', async (request, reply) => {
        const { channelId } = request.params;
        const alert = easAlertSchema.parse(request.body);

        const channel = await prisma.channel.findUnique({
            where: { id: channelId },
        });

        if (!channel) {
            return reply.status(404).send({ error: 'Channel not found' });
        }

        await prisma.streamLog.create({
            data: {
                channelId,
                eventType: 'SCHEDULE_CHANGE',
                data: {
                    action: 'eas_manual_trigger',
                    alertId: alert.identifier,
                    eventCode: alert.eventCode,
                    headline: alert.headline,
                    severity: alert.severity,
                },
            },
        });

        return {
            success: true,
            message: `EAS alert triggered on ${channel.name}`,
            alertId: alert.identifier,
            eventCode: alert.eventCode,
        };
    });

    // ==========================================
    // COMPLIANCE LOG
    // ==========================================

    // Get EAS compliance log (for FCC reporting)
    app.get<{ Querystring: { startDate?: string; endDate?: string } }>('/compliance', async (request, reply) => {
        const { startDate, endDate } = request.query;
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        const start = startDate ? new Date(startDate) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        const end = endDate ? new Date(endDate) : new Date();

        const logs = await prisma.streamLog.findMany({
            where: {
                channel: {
                    organizationId: user?.organizationId || '',
                },
                data: {
                    path: ['action'],
                    string_starts_with: 'eas_',
                },
                createdAt: {
                    gte: start,
                    lte: end,
                },
            },
            orderBy: { createdAt: 'desc' },
            include: {
                channel: { select: { name: true } },
            },
        });

        return {
            period: { start: start.toISOString(), end: end.toISOString() },
            totalAlerts: logs.length,
            logs: logs.map((log) => ({
                timestamp: log.createdAt,
                channel: log.channel.name,
                event: log.data,
            })),
        };
    });
};

export default easRoutes;
