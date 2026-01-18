// Webhook System
// Sends events when broadcast events occur

import { FastifyPluginAsync } from 'fastify';
import prisma from '../lib/prisma.js';
import crypto from 'crypto';

interface WebhookConfig {
    id: string;
    organizationId: string;
    url: string;
    secret: string;
    events: string[];
    active: boolean;
}

interface WebhookPayload {
    event: string;
    timestamp: string;
    data: Record<string, unknown>;
}

// Supported events
const WEBHOOK_EVENTS = [
    'channel.started',
    'channel.stopped',
    'channel.error',
    'stream.live',
    'stream.ended',
    'stream.fallback',
    'asset.uploaded',
    'asset.validated',
    'asset.quarantined',
    'schedule.updated',
    'schedule.gap_detected',
] as const;

type WebhookEvent = typeof WEBHOOK_EVENTS[number];

/**
 * Send webhook to a URL
 */
async function sendWebhook(config: WebhookConfig, payload: WebhookPayload): Promise<boolean> {
    try {
        const body = JSON.stringify(payload);

        // Generate signature
        const signature = crypto
            .createHmac('sha256', config.secret)
            .update(body)
            .digest('hex');

        const response = await fetch(config.url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-PLayout-Signature': `sha256=${signature}`,
                'X-PLayout-Event': payload.event,
                'X-PLayout-Timestamp': payload.timestamp,
            },
            body,
            signal: AbortSignal.timeout(10000), // 10 second timeout
        });

        const success = response.ok;

        // Log the delivery
        await prisma.webhookDelivery.create({
            data: {
                webhookId: config.id,
                event: payload.event,
                payload: payload as any,
                statusCode: response.status,
                success,
                deliveredAt: new Date(),
            },
        });

        return success;
    } catch (error: any) {
        // Log failed delivery
        await prisma.webhookDelivery.create({
            data: {
                webhookId: config.id,
                event: payload.event,
                payload: payload as any,
                statusCode: 0,
                success: false,
                error: error.message,
                deliveredAt: new Date(),
            },
        });

        return false;
    }
}

/**
 * Trigger webhooks for an event
 */
async function triggerWebhooks(
    organizationId: string,
    event: WebhookEvent,
    data: Record<string, unknown>
) {
    // Find active webhooks for this org that subscribe to this event
    const webhooks = await prisma.webhook.findMany({
        where: {
            organizationId,
            active: true,
            events: { has: event },
        },
    });

    if (webhooks.length === 0) return;

    const payload: WebhookPayload = {
        event,
        timestamp: new Date().toISOString(),
        data,
    };

    // Send to all webhooks in parallel
    await Promise.allSettled(
        webhooks.map(wh => sendWebhook(wh as unknown as WebhookConfig, payload))
    );
}

// Webhook management routes
const webhookRoutes: FastifyPluginAsync = async (app) => {
    // List webhooks for organization
    app.get('/', async (request, reply) => {
        const user = request.user as any;

        const webhooks = await prisma.webhook.findMany({
            where: { organizationId: user.organizationId },
            select: {
                id: true,
                url: true,
                events: true,
                active: true,
                createdAt: true,
                _count: {
                    select: { deliveries: true },
                },
            },
        });

        return reply.send({ webhooks });
    });

    // Create a webhook
    app.post('/', async (request, reply) => {
        const user = request.user as any;
        const { url, events } = request.body as { url: string; events: string[] };

        // Validate events
        const validEvents = events.filter(e => WEBHOOK_EVENTS.includes(e as WebhookEvent));
        if (validEvents.length === 0) {
            return reply.status(400).send({ error: 'No valid events specified' });
        }

        // Generate secret
        const secret = crypto.randomBytes(32).toString('hex');

        const webhook = await prisma.webhook.create({
            data: {
                organizationId: user.organizationId,
                url,
                secret,
                events: validEvents,
                active: true,
            },
        });

        return reply.status(201).send({
            id: webhook.id,
            url: webhook.url,
            secret, // Only shown once!
            events: webhook.events,
            message: 'Save the secret - it will not be shown again',
        });
    });

    // Update a webhook
    app.patch('/:id', async (request, reply) => {
        const { id } = request.params as { id: string };
        const { url, events, active } = request.body as Partial<{
            url: string;
            events: string[];
            active: boolean;
        }>;

        const webhook = await prisma.webhook.update({
            where: { id },
            data: {
                ...(url && { url }),
                ...(events && { events }),
                ...(active !== undefined && { active }),
            },
        });

        return reply.send({ webhook });
    });

    // Delete a webhook
    app.delete('/:id', async (request, reply) => {
        const { id } = request.params as { id: string };

        await prisma.webhook.delete({ where: { id } });

        return reply.send({ message: 'Webhook deleted' });
    });

    // Get webhook deliveries (for debugging)
    app.get('/:id/deliveries', async (request, reply) => {
        const { id } = request.params as { id: string };
        const { limit = 50 } = request.query as { limit?: number };

        const deliveries = await prisma.webhookDelivery.findMany({
            where: { webhookId: id },
            orderBy: { deliveredAt: 'desc' },
            take: limit,
        });

        return reply.send({ deliveries });
    });

    // Test a webhook
    app.post('/:id/test', async (request, reply) => {
        const { id } = request.params as { id: string };

        const webhook = await prisma.webhook.findUnique({ where: { id } });
        if (!webhook) {
            return reply.status(404).send({ error: 'Webhook not found' });
        }

        const success = await sendWebhook(webhook as unknown as WebhookConfig, {
            event: 'webhook.test',
            timestamp: new Date().toISOString(),
            data: { message: 'This is a test webhook from PLayout' },
        });

        return reply.send({
            success,
            message: success ? 'Test webhook sent successfully' : 'Test webhook failed',
        });
    });

    // Get available events
    app.get('/events', async (request, reply) => {
        const events = WEBHOOK_EVENTS.map(event => ({
            name: event,
            description: getEventDescription(event),
        }));

        return reply.send({ events });
    });
};

function getEventDescription(event: string): string {
    const descriptions: Record<string, string> = {
        'channel.started': 'When a channel begins streaming',
        'channel.stopped': 'When a channel stops streaming',
        'channel.error': 'When a channel encounters an error',
        'stream.live': 'When stream goes live successfully',
        'stream.ended': 'When stream ends',
        'stream.fallback': 'When stream falls back to slate',
        'asset.uploaded': 'When a new asset is uploaded',
        'asset.validated': 'When an asset passes validation',
        'asset.quarantined': 'When an asset is quarantined',
        'schedule.updated': 'When schedule is modified',
        'schedule.gap_detected': 'When a gap is detected in schedule',
    };
    return descriptions[event] || event;
}

export default webhookRoutes;
export { triggerWebhooks, WEBHOOK_EVENTS };
