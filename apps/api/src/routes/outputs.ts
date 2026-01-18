// Output Endpoints API (RTMP, SRT, UDP)
// Manages multiple output targets for a channel

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';

// Validation schemas
const createOutputSchema = z.object({
    channelId: z.string(),
    name: z.string(),
    type: z.enum(['HLS', 'RTMP', 'SRT', 'UDP', 'RIST']),
    url: z.string(),
    streamKey: z.string().optional(),
    settings: z.object({
        segmentDuration: z.number().optional(),
        playlistLength: z.number().optional(),
        srtMode: z.enum(['caller', 'listener']).optional(),
        srtLatency: z.number().optional(),
        srtPassphrase: z.string().optional(),
        bitrate: z.number().optional(),
        resolution: z.string().optional(),
        framerate: z.number().optional(),
        codec: z.string().optional(),
    }).optional(),
    enabled: z.boolean().default(true),
    abrEnabled: z.boolean().default(false),
    abrLadder: z.array(z.object({
        resolution: z.string(),
        bitrate: z.number(),
        framerate: z.number().optional(),
    })).optional(),
});

const outputRoutes: FastifyPluginAsync = async (app) => {
    // ==========================================
    // OUTPUT MANAGEMENT
    // ==========================================

    // List outputs for a channel
    app.get<{ Params: { channelId: string } }>('/channel/:channelId', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;

        const outputs = await prisma.channelOutput.findMany({
            where: { channelId },
            orderBy: { createdAt: 'asc' },
        });

        // Include default HLS output from channel
        const channel = await prisma.channel.findUnique({
            where: { id: channelId },
            select: { hlsUrl: true, outputUrl: true },
        });

        const allOutputs = [
            {
                id: 'default-hls',
                channelId,
                name: 'Primary HLS',
                type: 'HLS',
                url: channel?.hlsUrl || '',
                enabled: true,
                status: 'STREAMING',
                isDefault: true,
            },
            ...outputs,
        ];

        return { outputs: allOutputs };
    });

    // Add output target
    app.post('/', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        try {
            const data = createOutputSchema.parse(request.body);

            const channel = await prisma.channel.findUnique({
                where: { id: data.channelId },
            });

            if (!channel) {
                return reply.status(404).send({ error: 'Channel not found' });
            }

            const output = await prisma.channelOutput.create({
                data: {
                    channelId: data.channelId,
                    name: data.name,
                    type: data.type,
                    url: data.url,
                    streamKey: data.streamKey,
                    settings: data.settings || {},
                    enabled: data.enabled,
                    status: 'IDLE',
                    abrEnabled: data.abrEnabled,
                    abrLadder: data.abrLadder,
                },
            });

            // Log
            await prisma.streamLog.create({
                data: {
                    channelId: data.channelId,
                    eventType: 'SCHEDULE_CHANGE',
                    data: { action: 'output_added', outputId: output.id, type: data.type },
                },
            });

            return reply.status(201).send({ output });
        } catch (error) {
            if (error instanceof z.ZodError) {
                return reply.status(400).send({
                    error: 'Validation error',
                    details: error.errors,
                });
            }
            app.log.error(error);
            return reply.status(500).send({
                error: 'Internal server error',
                message: error instanceof Error ? error.message : 'Failed to create output',
            });
        }
    });

    // Get single output
    app.get<{ Params: { id: string } }>('/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        const output = await prisma.channelOutput.findUnique({
            where: { id },
        });

        if (!output) {
            return reply.status(404).send({ error: 'Output not found' });
        }

        return { output };
    });

    // Update output
    app.patch<{ Params: { id: string } }>('/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        const data = createOutputSchema.partial().parse(request.body);

        const output = await prisma.channelOutput.update({
            where: { id },
            data: {
                ...(data.name && { name: data.name }),
                ...(data.type && { type: data.type }),
                ...(data.url && { url: data.url }),
                ...(data.streamKey !== undefined && { streamKey: data.streamKey }),
                ...(data.settings && { settings: data.settings }),
                ...(data.enabled !== undefined && { enabled: data.enabled }),
                ...(data.abrEnabled !== undefined && { abrEnabled: data.abrEnabled }),
                ...(data.abrLadder && { abrLadder: data.abrLadder }),
            },
        });

        return { output };
    });

    // Delete output
    app.delete<{ Params: { id: string } }>('/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        await prisma.channelOutput.delete({ where: { id } });

        return { success: true };
    });

    // Toggle output
    app.post<{ Params: { id: string } }>('/:id/toggle', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        const existing = await prisma.channelOutput.findUnique({ where: { id } });
        if (!existing) {
            return reply.status(404).send({ error: 'Output not found' });
        }

        const output = await prisma.channelOutput.update({
            where: { id },
            data: { enabled: !existing.enabled },
        });

        return { output };
    });

    // Start/stop output
    app.post<{ Params: { id: string } }>('/:id/start', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        const output = await prisma.channelOutput.update({
            where: { id },
            data: { status: 'CONNECTING' },
        });

        // In production: Send command to worker to start output
        // await workerService.startOutput(output);

        return { output, message: 'Output starting...' };
    });

    app.post<{ Params: { id: string } }>('/:id/stop', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        const output = await prisma.channelOutput.update({
            where: { id },
            data: { status: 'IDLE' },
        });

        return { output, message: 'Output stopped' };
    });

    // ==========================================
    // ABR LADDER (Multi-bitrate)
    // ==========================================

    // Get ABR configuration for channel
    app.get<{ Params: { channelId: string } }>('/channel/:channelId/abr', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;

        // Find HLS output with ABR config
        const hlsOutput = await prisma.channelOutput.findFirst({
            where: { channelId, type: 'HLS', abrEnabled: true },
        });

        // Default ABR ladder if not configured
        const defaultLadder = [
            { name: '1080p', resolution: '1920x1080', bitrate: 4500000, framerate: 30 },
            { name: '720p', resolution: '1280x720', bitrate: 2500000, framerate: 30 },
            { name: '480p', resolution: '854x480', bitrate: 1200000, framerate: 30 },
            { name: '360p', resolution: '640x360', bitrate: 600000, framerate: 30 },
        ];

        return {
            channelId,
            enabled: hlsOutput?.abrEnabled || false,
            profiles: (hlsOutput?.abrLadder as any[]) || defaultLadder,
        };
    });

    // Configure ABR ladder
    app.post<{ Params: { channelId: string } }>('/channel/:channelId/abr', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;
        const { profiles, enabled = true } = request.body as { profiles: any[]; enabled?: boolean };

        // Find or create HLS output
        let hlsOutput = await prisma.channelOutput.findFirst({
            where: { channelId, type: 'HLS' },
        });

        if (hlsOutput) {
            hlsOutput = await prisma.channelOutput.update({
                where: { id: hlsOutput.id },
                data: { abrEnabled: enabled, abrLadder: profiles },
            });
        } else {
            const channel = await prisma.channel.findUnique({
                where: { id: channelId },
            });

            if (!channel) {
                return reply.status(404).send({ error: 'Channel not found' });
            }

            hlsOutput = await prisma.channelOutput.create({
                data: {
                    channelId,
                    name: 'HLS Output',
                    type: 'HLS',
                    url: channel.hlsUrl || '',
                    enabled: true,
                    abrEnabled: enabled,
                    abrLadder: profiles,
                },
            });
        }

        return { success: true, channelId, enabled, profiles };
    });

    // ==========================================
    // RTMP PRESETS (YouTube, Facebook, etc.)
    // ==========================================

    app.get('/rtmp-presets', async () => {
        return {
            presets: [
                {
                    id: 'youtube',
                    name: 'YouTube Live',
                    type: 'RTMP',
                    url: 'rtmp://a.rtmp.youtube.com/live2',
                    settings: { resolution: '1920x1080', bitrate: 4500000, framerate: 30, codec: 'h264' },
                },
                {
                    id: 'facebook',
                    name: 'Facebook Live',
                    type: 'RTMP',
                    url: 'rtmps://live-api-s.facebook.com:443/rtmp',
                    settings: { resolution: '1920x1080', bitrate: 4000000, framerate: 30, codec: 'h264' },
                },
                {
                    id: 'twitch',
                    name: 'Twitch',
                    type: 'RTMP',
                    url: 'rtmp://live.twitch.tv/live',
                    settings: { resolution: '1920x1080', bitrate: 6000000, framerate: 60, codec: 'h264' },
                },
                {
                    id: 'custom',
                    name: 'Custom RTMP',
                    type: 'RTMP',
                    url: '',
                    settings: {},
                },
            ],
        };
    });

    // ==========================================
    // SRT PRESETS
    // ==========================================

    app.get('/srt-presets', async () => {
        return {
            presets: [
                {
                    id: 'srt-caller',
                    name: 'SRT Caller (Push)',
                    type: 'SRT',
                    settings: { srtMode: 'caller', srtLatency: 200 },
                },
                {
                    id: 'srt-listener',
                    name: 'SRT Listener (Pull)',
                    type: 'SRT',
                    settings: { srtMode: 'listener', srtLatency: 200 },
                },
            ],
        };
    });
};

export default outputRoutes;
