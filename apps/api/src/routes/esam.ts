// ESAM (Event Signaling and Management) API
// Handles signal acquisition, conditioning, and real-time decisioning

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';

// ESAM Signal Types
const ESAM_SIGNAL_TYPES = ['signal_acquisition', 'signal_conditioning', 'manifest_conditioning'] as const;

// Validation schemas
const esamSignalSchema = z.object({
    channelId: z.string(),
    signalType: z.enum(ESAM_SIGNAL_TYPES),
    acquisitionPointIdentity: z.string(),
    utcPoint: z.string().optional(), // ISO 8601 UTC time
    duration: z.number().optional(),
    scte35Signal: z.string().optional(), // Base64 SCTE-35
    upid: z.string().optional(), // Unique Program ID
    upidType: z.number().optional(),
});

const esamConfigSchema = z.object({
    channelId: z.string(),
    enabled: z.boolean(),
    poiServerUrl: z.string().url().optional(),
    mccServerUrl: z.string().url().optional(),
    acquisitionPointId: z.string().optional(),
    signalTimeout: z.number().default(5000),
});

const esamRoutes: FastifyPluginAsync = async (app) => {
    // Auth middleware
    app.addHook('preHandler', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch (error) {
            return reply.status(401).send({ error: 'Unauthorized' });
        }
    });

    // ==========================================
    // ESAM CONFIGURATION
    // ==========================================

    // Get ESAM configuration
    app.get<{ Params: { channelId: string } }>('/config/:channelId', async (request, reply) => {
        const { channelId } = request.params;

        const channel = await prisma.channel.findUnique({
            where: { id: channelId },
            select: { id: true, name: true },
        });

        if (!channel) {
            return reply.status(404).send({ error: 'Channel not found' });
        }

        return {
            channelId,
            channelName: channel.name,
            config: {
                enabled: false,
                poiServerUrl: null,
                mccServerUrl: null,
                acquisitionPointId: `ap_${channelId}`,
                signalTimeout: 5000,
            },
            supportedSignals: ESAM_SIGNAL_TYPES,
        };
    });

    // Update ESAM configuration
    app.put<{ Params: { channelId: string } }>('/config/:channelId', async (request, reply) => {
        const { channelId } = request.params;
        const config = esamConfigSchema.parse(request.body);

        await prisma.streamLog.create({
            data: {
                channelId,
                eventType: 'SCHEDULE_CHANGE',
                data: { action: 'esam_config_updated', config },
            },
        });

        return { message: 'ESAM configuration updated', config };
    });

    // ==========================================
    // SIGNAL ACQUISITION (POI)
    // ==========================================

    // Submit signal acquisition request
    app.post('/signal/acquire', async (request, reply) => {
        const data = esamSignalSchema.parse(request.body);

        const channel = await prisma.channel.findUnique({
            where: { id: data.channelId },
        });

        if (!channel || channel.status !== 'LIVE') {
            return reply.status(400).send({ error: 'Channel not live' });
        }

        // In production, this would call the POI server
        const signalId = `sig_${Date.now()}`;

        await prisma.streamLog.create({
            data: {
                channelId: data.channelId,
                eventType: 'SCHEDULE_CHANGE',
                data: {
                    action: 'esam_signal_acquired',
                    signalId,
                    signalType: data.signalType,
                    acquisitionPoint: data.acquisitionPointIdentity,
                },
            },
        });

        return {
            success: true,
            signalId,
            acquisitionPointIdentity: data.acquisitionPointIdentity,
            signalType: data.signalType,
            status: 'acquired',
            responseTime: new Date().toISOString(),
        };
    });

    // ==========================================
    // SIGNAL CONDITIONING (MCC)
    // ==========================================

    // Submit signal conditioning request (for ad decisioning)
    app.post('/signal/condition', async (request, reply) => {
        const data = esamSignalSchema.parse(request.body);

        // In production, would call MCC server for ad decision
        const conditioningId = `cond_${Date.now()}`;

        // Simulate ad decision response
        const adDecision = {
            action: 'replace', // replace, passthrough, delete
            ads: [
                {
                    id: `ad_${Date.now()}`,
                    duration: data.duration || 30,
                    creativeUrl: 'https://ads.example.com/creative.mp4',
                    trackingUrls: {
                        impression: 'https://tracking.example.com/impression',
                        complete: 'https://tracking.example.com/complete',
                    },
                },
            ],
        };

        await prisma.streamLog.create({
            data: {
                channelId: data.channelId,
                eventType: 'SCHEDULE_CHANGE',
                data: {
                    action: 'esam_signal_conditioned',
                    conditioningId,
                    decision: adDecision.action,
                },
            },
        });

        return {
            success: true,
            conditioningId,
            signalType: data.signalType,
            decision: adDecision,
            responseTime: new Date().toISOString(),
        };
    });

    // ==========================================
    // MANIFEST CONDITIONING
    // ==========================================

    // Get conditioned manifest URL
    app.get<{ Params: { channelId: string } }>('/manifest/:channelId', async (request, reply) => {
        const { channelId } = request.params;

        const channel = await prisma.channel.findUnique({
            where: { id: channelId },
            select: { id: true, hlsUrl: true },
        });

        if (!channel) {
            return reply.status(404).send({ error: 'Channel not found' });
        }

        return {
            channelId,
            originalManifest: channel.hlsUrl,
            conditionedManifest: channel.hlsUrl ? `${channel.hlsUrl}?esam=true` : null,
            status: 'active',
        };
    });
};

export default esamRoutes;
