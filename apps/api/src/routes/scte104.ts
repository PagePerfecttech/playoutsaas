// SCTE-104 Serial/IP Trigger Interface API
// Handles automation system triggers for ad insertion

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';
import workerClient from '../lib/worker-client.js';

// SCTE-104 Message Types
const SCTE104_MESSAGE_TYPES = {
    SPLICE_REQUEST_DATA: 0x0101,
    SPLICE_NULL: 0x0100,
    TIME_SIGNAL_REQUEST: 0x0102,
    INSERT_DESCRIPTOR: 0x0200,
    INSERT_DTMF: 0x0201,
    INSERT_AVAIL_DESCRIPTOR: 0x0202,
} as const;

// Validation schemas
const scte104TriggerSchema = z.object({
    channelId: z.string(),
    messageType: z.enum(['SPLICE_REQUEST', 'SPLICE_NULL', 'TIME_SIGNAL', 'INSERT_AVAIL']),
    spliceEventId: z.number().optional(),
    duration: z.number().optional(),
    autoReturn: z.boolean().default(true),
    preRoll: z.number().default(4000), // milliseconds
    breakDuration: z.number().optional(), // milliseconds
    uniqueProgramId: z.number().optional(),
    availNum: z.number().optional(),
    availsExpected: z.number().optional(),
});

const scte104ConfigSchema = z.object({
    channelId: z.string(),
    enabled: z.boolean(),
    listenPort: z.number().min(1024).max(65535).optional(),
    protocol: z.enum(['TCP', 'UDP', 'SERIAL']).default('TCP'),
    serialPort: z.string().optional(),
    baudRate: z.number().optional(),
    defaultPreRoll: z.number().default(4000),
    defaultAutoReturn: z.boolean().default(true),
});

const scte104Routes: FastifyPluginAsync = async (app) => {
    // Auth middleware
    app.addHook('preHandler', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch (error) {
            return reply.status(401).send({ error: 'Unauthorized' });
        }
    });

    // ==========================================
    // SCTE-104 CONFIGURATION
    // ==========================================

    // Get SCTE-104 configuration for channel
    app.get<{ Params: { channelId: string } }>('/config/:channelId', async (request, reply) => {
        const { channelId } = request.params;

        const channel = await prisma.channel.findUnique({
            where: { id: channelId },
            select: { id: true, name: true },
        });

        if (!channel) {
            return reply.status(404).send({ error: 'Channel not found' });
        }

        // Default configuration (would be stored in DB in production)
        return {
            channelId,
            channelName: channel.name,
            config: {
                enabled: false,
                protocol: 'TCP',
                listenPort: 5104,
                defaultPreRoll: 4000,
                defaultAutoReturn: true,
                serialPort: null,
                baudRate: 9600,
            },
            supportedMessages: Object.keys(SCTE104_MESSAGE_TYPES),
        };
    });

    // Update SCTE-104 configuration
    app.put<{ Params: { channelId: string } }>('/config/:channelId', async (request, reply) => {
        const { channelId } = request.params;
        const config = scte104ConfigSchema.parse(request.body);

        // In production, would save to DB
        await prisma.streamLog.create({
            data: {
                channelId,
                eventType: 'SCHEDULE_CHANGE',
                data: { action: 'scte104_config_updated', config },
            },
        });

        return {
            message: 'SCTE-104 configuration updated',
            config,
        };
    });

    // ==========================================
    // SCTE-104 TRIGGERS
    // ==========================================

    // Process SCTE-104 trigger message
    app.post('/trigger', async (request, reply) => {
        const data = scte104TriggerSchema.parse(request.body);

        const channel = await prisma.channel.findUnique({
            where: { id: data.channelId },
        });

        if (!channel) {
            return reply.status(404).send({ error: 'Channel not found' });
        }

        if (channel.status !== 'LIVE') {
            return reply.status(400).send({ error: 'Channel is not live' });
        }

        // Generate splice event ID if not provided
        const spliceEventId = data.spliceEventId || Math.floor(Math.random() * 65535);

        // Map SCTE-104 to SCTE-35
        let scte35Type: 'splice_insert' | 'splice_null' | 'time_signal';
        switch (data.messageType) {
            case 'SPLICE_REQUEST':
                scte35Type = 'splice_insert';
                break;
            case 'SPLICE_NULL':
                scte35Type = 'splice_null';
                break;
            case 'TIME_SIGNAL':
            case 'INSERT_AVAIL':
                scte35Type = 'time_signal';
                break;
            default:
                scte35Type = 'splice_insert';
        }

        // Forward to worker
        try {
            await workerClient.triggerScte({
                channelId: data.channelId,
                type: scte35Type,
                spliceEventId: `scte104_${spliceEventId}`,
                duration: data.duration ? data.duration / 1000 : 30, // Convert ms to seconds
                autoReturn: data.autoReturn,
            });
        } catch (error) {
            app.log.error('Failed to send SCTE-104 trigger to worker:', error);
        }

        // Log SCTE-104 event
        await prisma.streamLog.create({
            data: {
                channelId: data.channelId,
                eventType: 'SCHEDULE_CHANGE',
                data: {
                    action: 'scte104_trigger',
                    messageType: data.messageType,
                    spliceEventId,
                    duration: data.duration,
                    preRoll: data.preRoll,
                    autoReturn: data.autoReturn,
                },
            },
        });

        // Create ad break record
        const adBreak = await prisma.adBreak.create({
            data: {
                channelId: data.channelId,
                name: `SCTE-104 ${data.messageType}`,
                scheduledAt: new Date(Date.now() + data.preRoll),
                duration: data.duration ? data.duration / 1000 : 30,
                type: 'MANUAL',
                status: 'ACTIVE',
                autoReturn: data.autoReturn,
                preRoll: data.preRoll / 1000,
                spliceEventId: `scte104_${spliceEventId}`,
                triggeredAt: new Date(),
            },
        });

        return {
            success: true,
            message: `SCTE-104 ${data.messageType} processed`,
            scte104: {
                messageType: data.messageType,
                spliceEventId,
                preRoll: data.preRoll,
            },
            scte35: {
                type: scte35Type,
                spliceEventId: `scte104_${spliceEventId}`,
                duration: data.duration ? data.duration / 1000 : 30,
            },
            adBreakId: adBreak.id,
        };
    });

    // ==========================================
    // SCTE-104 LISTENER STATUS
    // ==========================================

    // Get SCTE-104 listener status
    app.get<{ Params: { channelId: string } }>('/status/:channelId', async (request, reply) => {
        const { channelId } = request.params;

        // In production, would check actual listener status
        return {
            channelId,
            listener: {
                enabled: false,
                protocol: 'TCP',
                port: 5104,
                connected: false,
                lastMessage: null,
                messagesReceived: 0,
            },
        };
    });

    // ==========================================
    // SCTE-104 MESSAGE HISTORY
    // ==========================================

    // Get SCTE-104 message history
    app.get<{ Params: { channelId: string }; Querystring: { limit?: string } }>(
        '/history/:channelId',
        async (request, reply) => {
            const { channelId } = request.params;
            const limit = parseInt(request.query.limit || '50', 10);

            const logs = await prisma.streamLog.findMany({
                where: {
                    channelId,
                    data: {
                        path: ['action'],
                        equals: 'scte104_trigger',
                    },
                },
                orderBy: { createdAt: 'desc' },
                take: limit,
            });

            return {
                channelId,
                count: logs.length,
                messages: logs.map((log) => ({
                    id: log.id,
                    timestamp: log.createdAt,
                    data: log.data,
                })),
            };
        }
    );
};

export default scte104Routes;
