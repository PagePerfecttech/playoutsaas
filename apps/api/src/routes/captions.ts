// Captions & Subtitles API
// Handles CEA-608, CEA-708, WebVTT, and SRT subtitle formats

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';

// Validation schemas
const createCaptionTrackSchema = z.object({
    assetId: z.string(),
    language: z.string(),
    label: z.string(),
    format: z.enum(['SRT', 'VTT', 'TTML', 'CEA608', 'CEA708']),
    isDefault: z.boolean().default(false),
    storageKey: z.string().optional(),
    captions: z.array(z.object({
        startTime: z.number(),
        endTime: z.number(),
        text: z.string(),
        position: z.object({
            x: z.number().optional(),
            y: z.number().optional(),
        }).optional(),
        style: z.object({
            color: z.string().optional(),
            backgroundColor: z.string().optional(),
            fontSize: z.string().optional(),
        }).optional(),
    })).optional(),
});

const captionsRoutes: FastifyPluginAsync = async (app) => {
    // ==========================================
    // CAPTION TRACKS
    // ==========================================

    // List caption tracks for an asset
    app.get<{ Params: { assetId: string } }>('/asset/:assetId', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { assetId } = request.params;

        const tracks = await prisma.captionTrack.findMany({
            where: { assetId },
            orderBy: { createdAt: 'desc' },
        });

        return { tracks };
    });

    // Get caption track with cues
    app.get<{ Params: { id: string } }>('/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        const track = await prisma.captionTrack.findUnique({
            where: { id },
            include: { cues: { orderBy: { startTime: 'asc' } } },
        });

        if (!track) {
            return reply.status(404).send({ error: 'Caption track not found' });
        }

        return { track, cues: track.cues };
    });

    // Create/upload caption track
    app.post('/', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const data = createCaptionTrackSchema.parse(request.body);

        // If default, unset other defaults for same asset
        if (data.isDefault) {
            await prisma.captionTrack.updateMany({
                where: { assetId: data.assetId, isDefault: true },
                data: { isDefault: false },
            });
        }

        const track = await prisma.captionTrack.create({
            data: {
                assetId: data.assetId,
                language: data.language,
                label: data.label,
                format: data.format,
                isDefault: data.isDefault,
                storageKey: data.storageKey,
                cues: data.captions ? {
                    create: data.captions.map((cue) => ({
                        startTime: cue.startTime / 1000, // Convert ms to seconds
                        endTime: cue.endTime / 1000,
                        text: cue.text,
                        position: cue.position,
                        style: cue.style,
                    })),
                } : undefined,
            },
            include: { cues: true },
        });

        return reply.status(201).send({ track });
    });

    // Update caption track
    app.patch<{ Params: { id: string } }>('/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        const data = createCaptionTrackSchema.partial().parse(request.body);

        const track = await prisma.captionTrack.update({
            where: { id },
            data: {
                ...(data.language && { language: data.language }),
                ...(data.label && { label: data.label }),
                ...(data.format && { format: data.format }),
                ...(data.isDefault !== undefined && { isDefault: data.isDefault }),
                ...(data.storageKey !== undefined && { storageKey: data.storageKey }),
            },
        });

        return { track };
    });

    // Delete caption track
    app.delete<{ Params: { id: string } }>('/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        await prisma.captionTrack.delete({ where: { id } });
        return { success: true };
    });

    // Export caption track in different format
    app.get<{ Params: { id: string }; Querystring: { format: string } }>('/:id/export', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        const { format = 'vtt' } = request.query;

        const track = await prisma.captionTrack.findUnique({
            where: { id },
            include: { cues: { orderBy: { startTime: 'asc' } } },
        });

        if (!track) {
            return reply.status(404).send({ error: 'Track not found' });
        }

        let output = '';

        switch (format.toLowerCase()) {
            case 'vtt':
                output = generateWebVTT(track.cues);
                reply.header('Content-Type', 'text/vtt');
                reply.header('Content-Disposition', `attachment; filename="${track.language}.vtt"`);
                break;
            case 'srt':
                output = generateSRT(track.cues);
                reply.header('Content-Type', 'application/x-subrip');
                reply.header('Content-Disposition', `attachment; filename="${track.language}.srt"`);
                break;
            default:
                return reply.status(400).send({ error: 'Unsupported format' });
        }

        return output;
    });

    // ==========================================
    // CHANNEL CAPTION SETTINGS (stored in Channel.settings)
    // ==========================================

    // Get channel caption settings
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

        const settings = (channel?.settings as any)?.captions || {
            enabled: true,
            defaultLanguage: 'en',
            outputFormat: 'WebVTT',
            position: 'bottom',
            style: {},
        };

        return { channelId, settings };
    });

    // Update channel caption settings
    app.put<{ Params: { channelId: string } }>('/channel/:channelId/settings', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;
        const captionSettings = request.body;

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
                    captions: captionSettings,
                },
            },
        });

        return { channelId, settings: captionSettings };
    });

    // ==========================================
    // SUPPORTED LANGUAGES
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
                { code: 'ur', label: 'Urdu', native: 'اردو' },
                { code: 'ar', label: 'Arabic', native: 'العربية' },
                { code: 'es', label: 'Spanish', native: 'Español' },
                { code: 'fr', label: 'French', native: 'Français' },
                { code: 'de', label: 'German', native: 'Deutsch' },
                { code: 'zh', label: 'Chinese', native: '中文' },
                { code: 'ja', label: 'Japanese', native: '日本語' },
                { code: 'ko', label: 'Korean', native: '한국어' },
            ],
        };
    });

    // ==========================================
    // AUTO-GENERATE CAPTIONS (Placeholder for AI)
    // ==========================================

    app.post<{ Params: { assetId: string } }>('/asset/:assetId/generate', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { assetId } = request.params;
        const { language = 'en' } = request.body as { language?: string };

        // In production, this would call speech-to-text API
        return {
            status: 'queued',
            message: 'Auto-caption generation has been queued',
            assetId,
            language,
            estimatedTime: '5-10 minutes',
        };
    });
};

// Helper functions
function generateWebVTT(cues: any[]): string {
    let vtt = 'WEBVTT\n\n';

    cues.forEach((cue, idx) => {
        const startTime = formatTimestamp(cue.startTime * 1000);
        const endTime = formatTimestamp(cue.endTime * 1000);
        vtt += `${idx + 1}\n${startTime} --> ${endTime}\n${cue.text}\n\n`;
    });

    return vtt;
}

function generateSRT(cues: any[]): string {
    let srt = '';

    cues.forEach((cue, idx) => {
        const startTime = formatTimestampSRT(cue.startTime * 1000);
        const endTime = formatTimestampSRT(cue.endTime * 1000);
        srt += `${idx + 1}\n${startTime} --> ${endTime}\n${cue.text}\n\n`;
    });

    return srt;
}

function formatTimestamp(ms: number): string {
    const totalSeconds = Math.floor(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const milliseconds = ms % 1000;
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(milliseconds).padStart(3, '0')}`;
}

function formatTimestampSRT(ms: number): string {
    const totalSeconds = Math.floor(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const milliseconds = ms % 1000;
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(milliseconds).padStart(3, '0')}`;
}

export default captionsRoutes;
