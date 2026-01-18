// Multi-Audio Tracks API
// Handles multiple audio tracks, language audio, and audio description

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';

// Validation schemas
const createAudioTrackSchema = z.object({
    assetId: z.string(),
    language: z.string(),
    label: z.string(),
    type: z.enum(['MAIN', 'DUB', 'COMMENTARY', 'DESCRIPTION', 'MUSIC', 'EFFECTS']),
    isDefault: z.boolean().default(false),
    storageKey: z.string().optional(),
    channels: z.number().default(2),
    sampleRate: z.number().optional(),
    bitrate: z.number().optional(),
    codec: z.string().optional(),
});

const audioTracksRoutes: FastifyPluginAsync = async (app) => {
    // ==========================================
    // AUDIO TRACKS
    // ==========================================

    // List audio tracks for an asset
    app.get<{ Params: { assetId: string } }>('/asset/:assetId', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { assetId } = request.params;

        const tracks = await prisma.audioTrack.findMany({
            where: { assetId },
            orderBy: { createdAt: 'desc' },
        });

        return { tracks };
    });

    // Get single audio track
    app.get<{ Params: { id: string } }>('/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        const track = await prisma.audioTrack.findUnique({
            where: { id },
        });

        if (!track) {
            return reply.status(404).send({ error: 'Audio track not found' });
        }

        return { track };
    });

    // Create/upload audio track
    app.post('/', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const data = createAudioTrackSchema.parse(request.body);

        // If default, unset other defaults for same asset
        if (data.isDefault) {
            await prisma.audioTrack.updateMany({
                where: { assetId: data.assetId, isDefault: true },
                data: { isDefault: false },
            });
        }

        const track = await prisma.audioTrack.create({
            data: {
                assetId: data.assetId,
                language: data.language,
                label: data.label,
                type: data.type,
                isDefault: data.isDefault,
                storageKey: data.storageKey,
                channels: data.channels,
                sampleRate: data.sampleRate,
                bitrate: data.bitrate,
                codec: data.codec,
            },
        });

        return reply.status(201).send({ track });
    });

    // Update audio track
    app.patch<{ Params: { id: string } }>('/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        const data = createAudioTrackSchema.partial().parse(request.body);

        const track = await prisma.audioTrack.update({
            where: { id },
            data: {
                ...(data.language && { language: data.language }),
                ...(data.label && { label: data.label }),
                ...(data.type && { type: data.type }),
                ...(data.isDefault !== undefined && { isDefault: data.isDefault }),
                ...(data.storageKey !== undefined && { storageKey: data.storageKey }),
                ...(data.channels && { channels: data.channels }),
                ...(data.sampleRate !== undefined && { sampleRate: data.sampleRate }),
                ...(data.bitrate !== undefined && { bitrate: data.bitrate }),
                ...(data.codec !== undefined && { codec: data.codec }),
            },
        });

        return { track };
    });

    // Delete audio track
    app.delete<{ Params: { id: string } }>('/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        await prisma.audioTrack.delete({ where: { id } });
        return { success: true };
    });

    // Set default audio track
    app.post<{ Params: { id: string } }>('/:id/set-default', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        const track = await prisma.audioTrack.findUnique({ where: { id } });
        if (!track) {
            return reply.status(404).send({ error: 'Audio track not found' });
        }

        // Unset other defaults
        await prisma.audioTrack.updateMany({
            where: { assetId: track.assetId, isDefault: true },
            data: { isDefault: false },
        });

        // Set this as default
        const updated = await prisma.audioTrack.update({
            where: { id },
            data: { isDefault: true },
        });

        return { track: updated };
    });

    // ==========================================
    // CHANNEL AUDIO SETTINGS (stored in Channel.settings)
    // ==========================================

    // Get channel audio settings
    app.get<{ Params: { channelId: string } }>('/channel/:channelId/settings', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;

        const channel = await prisma.channel.findUnique({
            where: { id: channelId },
            select: { settings: true },
        });

        const settings = (channel?.settings as any)?.audio || {
            defaultLanguage: 'en',
            audioMixMode: 'replace',
            duckingLevel: 0.3,
            outputChannels: 2,
            audioNormalization: true,
            targetLoudness: -23,
        };

        return { channelId, settings };
    });

    // Update channel audio settings
    app.put<{ Params: { channelId: string } }>('/channel/:channelId/settings', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;
        const audioSettings = request.body;

        const channel = await prisma.channel.findUnique({
            where: { id: channelId },
        });

        if (!channel) {
            return reply.status(404).send({ error: 'Channel not found' });
        }

        const currentSettings = (channel.settings || {}) as Record<string, any>;
        await prisma.channel.update({
            where: { id: channelId },
            data: {
                settings: {
                    ...currentSettings,
                    audio: audioSettings,
                },
            },
        });

        return { channelId, settings: audioSettings };
    });

    // ==========================================
    // AUDIO LANGUAGES
    // ==========================================

    app.get('/languages', async () => {
        return {
            languages: [
                { code: 'en', label: 'English', native: 'English' },
                { code: 'hi', label: 'Hindi', native: 'हिन्दी' },
                { code: 'ta', label: 'Tamil', native: 'தமிழ்' },
                { code: 'te', label: 'Telugu', native: 'తెలుగు' },
                { code: 'bn', label: 'Bengali', native: 'বাংলা' },
                { code: 'mr', label: 'Marathi', native: 'मराठी' },
                { code: 'gu', label: 'Gujarati', native: 'ગુજરાતી' },
                { code: 'kn', label: 'Kannada', native: 'ಕನ್ನಡ' },
                { code: 'ml', label: 'Malayalam', native: 'മലയാളം' },
                { code: 'pa', label: 'Punjabi', native: 'ਪੰਜਾਬੀ' },
            ],
        };
    });

    // ==========================================
    // AUDIO PRESETS
    // ==========================================

    app.get('/presets', async () => {
        return {
            presets: [
                { id: 'stereo-standard', name: 'Stereo Standard', channels: 2, sampleRate: 48000, bitrate: 192000, codec: 'aac' },
                { id: 'surround-5.1', name: '5.1 Surround', channels: 6, sampleRate: 48000, bitrate: 384000, codec: 'aac' },
                { id: 'mono-voice', name: 'Mono Voice', channels: 1, sampleRate: 48000, bitrate: 64000, codec: 'aac' },
                { id: 'high-quality', name: 'High Quality', channels: 2, sampleRate: 48000, bitrate: 320000, codec: 'aac' },
            ],
        };
    });

    // ==========================================
    // AUDIO DESCRIPTION (Accessibility)
    // ==========================================

    app.post<{ Params: { assetId: string } }>('/asset/:assetId/add-description', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { assetId } = request.params;
        const { descriptionUrl, language = 'en' } = request.body as { descriptionUrl: string; language?: string };

        const track = await prisma.audioTrack.create({
            data: {
                assetId,
                language,
                label: 'Audio Description',
                type: 'DESCRIPTION',
                isDefault: false,
                storageKey: descriptionUrl,
                channels: 1,
            },
        });

        return reply.status(201).send({ track });
    });
};

export default audioTracksRoutes;
