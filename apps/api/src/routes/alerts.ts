// Alerts and Notifications API
// Handles Slack, PagerDuty, email, and webhook alerts

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';

// Validation schemas
const alertRuleSchema = z.object({
    name: z.string(),
    description: z.string().optional(),
    type: z.enum(['channel_down', 'worker_crash', 'high_cpu', 'gap_detected', 'schedule_empty', 'bitrate_drop', 'custom']),
    condition: z.object({
        threshold: z.number().optional(),
        duration: z.number().optional(),
        comparison: z.enum(['gt', 'lt', 'eq', 'ne']).optional(),
    }).optional(),
    channels: z.array(z.string()).optional(),
    severity: z.enum(['CRITICAL', 'WARNING', 'INFO']),
    enabled: z.boolean().default(true),
});

const alertDestinationSchema = z.object({
    name: z.string(),
    type: z.enum(['slack', 'pagerduty', 'email', 'webhook', 'sms']),
    config: z.object({
        webhookUrl: z.string().optional(),
        channel: z.string().optional(),
        routingKey: z.string().optional(),
        addresses: z.array(z.string().email()).optional(),
        url: z.string().optional(),
        headers: z.record(z.string()).optional(),
        phoneNumbers: z.array(z.string()).optional(),
    }),
    enabled: z.boolean().default(true),
    minSeverity: z.enum(['CRITICAL', 'WARNING', 'INFO']).default('WARNING'),
});

const alertRoutes: FastifyPluginAsync = async (app) => {
    const getUserOrg = async (userId: string) => {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });
        return user?.organizationId || 'default';
    };

    // ==========================================
    // ALERT RULES
    // ==========================================

    // List alert rules
    app.get('/rules', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const orgId = await getUserOrg((request as any).user.id);

        const rules = await prisma.alertRule.findMany({
            where: { organizationId: orgId },
            orderBy: { createdAt: 'desc' },
        });

        return { rules };
    });

    // Create alert rule
    app.post('/rules', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const data = alertRuleSchema.parse(request.body);
        const orgId = await getUserOrg((request as any).user.id);

        const rule = await prisma.alertRule.create({
            data: {
                organizationId: orgId,
                name: data.name,
                description: data.description,
                type: data.type,
                condition: data.condition || {},
                channels: data.channels || [],
                severity: data.severity,
                enabled: data.enabled,
            },
        });

        return reply.status(201).send({ rule });
    });

    // Update alert rule
    app.patch<{ Params: { id: string } }>('/rules/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        const data = alertRuleSchema.partial().parse(request.body);

        const rule = await prisma.alertRule.update({
            where: { id },
            data: {
                ...(data.name && { name: data.name }),
                ...(data.description !== undefined && { description: data.description }),
                ...(data.type && { type: data.type }),
                ...(data.condition && { condition: data.condition }),
                ...(data.channels && { channels: data.channels }),
                ...(data.severity && { severity: data.severity }),
                ...(data.enabled !== undefined && { enabled: data.enabled }),
            },
        });

        return { rule };
    });

    // Delete alert rule
    app.delete<{ Params: { id: string } }>('/rules/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        await prisma.alertRule.delete({ where: { id } });
        return { success: true };
    });

    // ==========================================
    // ALERT DESTINATIONS
    // ==========================================

    // List destinations
    app.get('/destinations', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const orgId = await getUserOrg((request as any).user.id);

        const destinations = await prisma.alertDestination.findMany({
            where: { organizationId: orgId },
            orderBy: { createdAt: 'desc' },
        });

        return { destinations };
    });

    // Add destination
    app.post('/destinations', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const data = alertDestinationSchema.parse(request.body);
        const orgId = await getUserOrg((request as any).user.id);

        const destination = await prisma.alertDestination.create({
            data: {
                organizationId: orgId,
                name: data.name,
                type: data.type,
                config: data.config,
                enabled: data.enabled,
                minSeverity: data.minSeverity,
            },
        });

        return reply.status(201).send({ destination });
    });

    // Test destination
    app.post<{ Params: { id: string } }>('/destinations/:id/test', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        const destination = await prisma.alertDestination.findUnique({
            where: { id },
        });

        if (!destination) {
            return reply.status(404).send({ error: 'Destination not found' });
        }

        const testAlert = {
            title: 'Test Alert from PLayout',
            message: 'This is a test alert to verify your notification settings.',
            severity: 'INFO',
            timestamp: new Date().toISOString(),
        };

        try {
            await sendAlert(destination, testAlert);
            return { success: true, message: 'Test alert sent successfully' };
        } catch (error: any) {
            return reply.status(500).send({ error: error.message });
        }
    });

    // Delete destination
    app.delete<{ Params: { id: string } }>('/destinations/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        await prisma.alertDestination.delete({ where: { id } });
        return { success: true };
    });

    // ==========================================
    // ACTIVE ALERTS
    // ==========================================

    // List active alerts
    app.get('/active', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const orgId = await getUserOrg((request as any).user.id);

        const channels = await prisma.channel.findMany({
            where: { organizationId: orgId },
            select: { id: true },
        });
        const channelIds = channels.map(c => c.id);

        const activeAlerts = await prisma.alert.findMany({
            where: {
                status: 'FIRING',
                OR: [
                    { channelId: null },
                    { channelId: { in: channelIds } },
                ],
            },
            include: { rule: true },
            orderBy: { firedAt: 'desc' },
        });

        return { alerts: activeAlerts };
    });

    // Get alert history
    app.get('/history', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { limit = 50 } = request.query as { limit?: number };
        const orgId = await getUserOrg((request as any).user.id);

        const channels = await prisma.channel.findMany({
            where: { organizationId: orgId },
            select: { id: true },
        });
        const channelIds = channels.map(c => c.id);

        const history = await prisma.alert.findMany({
            where: {
                OR: [
                    { channelId: null },
                    { channelId: { in: channelIds } },
                ],
            },
            include: { rule: true },
            orderBy: { firedAt: 'desc' },
            take: Number(limit),
        });

        return { alerts: history };
    });

    // Acknowledge alert
    app.post<{ Params: { id: string } }>('/:id/acknowledge', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        const alert = await prisma.alert.update({
            where: { id },
            data: {
                status: 'ACKNOWLEDGED',
                acknowledgedAt: new Date(),
                acknowledgedBy: (request as any).user.id,
            },
        });

        return { alert };
    });

    // Resolve alert
    app.post<{ Params: { id: string } }>('/:id/resolve', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        const alert = await prisma.alert.update({
            where: { id },
            data: {
                status: 'RESOLVED',
                resolvedAt: new Date(),
            },
        });

        return { alert };
    });

    // ==========================================
    // FIRE ALERT (Internal API for workers)
    // ==========================================

    app.post('/fire', async (request, reply) => {
        const { ruleId, channelId, title, message, severity = 'WARNING' } = request.body as any;

        // Create alert in database
        const alert = await prisma.alert.create({
            data: {
                ruleId,
                channelId,
                severity: severity.toUpperCase(),
                title,
                message,
                status: 'FIRING',
            },
        });

        // Get rule to find organization
        const rule = await prisma.alertRule.findUnique({
            where: { id: ruleId },
        });

        if (rule) {
            // Send to all matching destinations
            const destinations = await prisma.alertDestination.findMany({
                where: {
                    organizationId: rule.organizationId,
                    enabled: true,
                },
            });

            const severityOrder = ['INFO', 'WARNING', 'CRITICAL'];
            for (const dest of destinations) {
                if (severityOrder.indexOf(severity.toUpperCase()) >= severityOrder.indexOf(dest.minSeverity)) {
                    await sendAlert(dest, { title, message, severity, channelId });
                }
            }
        }

        return { alert };
    });

    // ==========================================
    // PRESET RULES
    // ==========================================

    app.get('/presets', async () => {
        return {
            presets: [
                {
                    id: 'channel-down',
                    name: 'Channel Down',
                    type: 'channel_down',
                    severity: 'CRITICAL',
                    condition: { duration: 60 },
                },
                {
                    id: 'worker-crash',
                    name: 'Worker Crash Loop',
                    type: 'worker_crash',
                    severity: 'CRITICAL',
                    condition: { threshold: 3, duration: 300 },
                },
                {
                    id: 'high-cpu',
                    name: 'High CPU Usage',
                    type: 'high_cpu',
                    severity: 'WARNING',
                    condition: { threshold: 90, comparison: 'gt' },
                },
                {
                    id: 'schedule-gap',
                    name: 'Schedule Gap Detected',
                    type: 'gap_detected',
                    severity: 'WARNING',
                    condition: { threshold: 60 },
                },
                {
                    id: 'empty-schedule',
                    name: 'Empty Schedule (24h)',
                    type: 'schedule_empty',
                    severity: 'WARNING',
                    condition: { duration: 86400 },
                },
            ],
        };
    });
};

// Helper function to send alerts
async function sendAlert(destination: any, alert: any): Promise<void> {
    const config = destination.config as any;

    switch (destination.type) {
        case 'slack':
            await sendSlackAlert(config, alert);
            break;
        case 'pagerduty':
            await sendPagerDutyAlert(config, alert);
            break;
        case 'email':
            await sendEmailAlert(config, alert);
            break;
        case 'webhook':
            await sendWebhookAlert(config, alert);
            break;
    }
}

async function sendSlackAlert(config: any, alert: any): Promise<void> {
    if (!config.webhookUrl) return;

    const color = alert.severity === 'CRITICAL' ? '#dc2626' : alert.severity === 'WARNING' ? '#f59e0b' : '#3b82f6';

    await fetch(config.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            channel: config.channel,
            attachments: [{
                color,
                title: alert.title,
                text: alert.message,
                fields: [
                    { title: 'Severity', value: alert.severity, short: true },
                    { title: 'Time', value: new Date().toISOString(), short: true },
                ],
            }],
        }),
    });
}

async function sendPagerDutyAlert(config: any, alert: any): Promise<void> {
    if (!config.routingKey) return;

    await fetch('https://events.pagerduty.com/v2/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            routing_key: config.routingKey,
            event_action: 'trigger',
            payload: {
                summary: alert.title,
                severity: alert.severity.toLowerCase(),
                source: 'PLayout',
            },
        }),
    });
}

async function sendEmailAlert(config: any, alert: any): Promise<void> {
    console.log(`[EMAIL] Would send to ${config.addresses?.join(', ')}: ${alert.title}`);
}

async function sendWebhookAlert(config: any, alert: any): Promise<void> {
    if (!config.url) return;

    await fetch(config.url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(config.headers || {}),
        },
        body: JSON.stringify(alert),
    });
}

export default alertRoutes;
