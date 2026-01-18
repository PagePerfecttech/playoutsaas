// Overlay Management API Routes
// Handles logos, tickers, lower-thirds, breaking news, and on-air graphics

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';

// Validation schemas
const createOverlaySchema = z.object({
    channelId: z.string(),
    name: z.string().min(1),
    type: z.enum(['LOGO', 'TEXT', 'TICKER', 'LOWER_THIRD', 'CLOCK', 'CUSTOM', 'BREAKING_NEWS', 'L_BAND', 'NOW_NEXT']),
    content: z.object({
        text: z.string().optional(),
        imageUrl: z.string().optional(),
        scrollSpeed: z.number().optional(),
        backgroundColor: z.string().optional(),
        textColor: z.string().optional(),
        fontFamily: z.string().optional(),
        fontSize: z.number().optional(),
        format: z.string().optional(), // for clock
        template: z.string().optional(), // for lower-third templates
        nowTitle: z.string().optional(), // for now/next
        nextTitle: z.string().optional(),
    }),
    position: z.object({
        x: z.number().default(0),
        y: z.number().default(0),
        anchor: z.enum(['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center']).optional(),
    }).optional(),
    size: z.object({
        width: z.number(),
        height: z.number(),
    }).optional(),
    style: z.object({
        animation: z.enum(['none', 'fade', 'slide-left', 'slide-right', 'slide-up', 'slide-down']).optional(),
        animationDuration: z.number().optional(),
        borderRadius: z.number().optional(),
        shadow: z.boolean().optional(),
    }).optional(),
    opacity: z.number().min(0).max(1).default(1),
    zIndex: z.number().default(0),
    isActive: z.boolean().default(false),
});

const updateOverlaySchema = createOverlaySchema.partial().omit({ channelId: true });

const overlayRoutes: FastifyPluginAsync = async (app) => {
    // List overlays for a channel
    app.get<{ Params: { channelId: string } }>('/channel/:channelId', {
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const { channelId } = request.params;

        const overlays = await prisma.overlay.findMany({
            where: { channelId },
            orderBy: [{ zIndex: 'asc' }, { createdAt: 'desc' }],
        });

        return { overlays };
    });

    // Get single overlay
    app.get<{ Params: { id: string } }>('/:id', {
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const { id } = request.params;

        const overlay = await prisma.overlay.findUnique({
            where: { id },
            include: { channel: true },
        });

        if (!overlay) {
            return reply.status(404).send({ error: 'Overlay not found' });
        }

        return overlay;
    });

    // Create overlay
    app.post('/', {
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const data = createOverlaySchema.parse(request.body);

        // Verify channel exists
        const channel = await prisma.channel.findUnique({
            where: { id: data.channelId },
        });

        if (!channel) {
            return reply.status(404).send({ error: 'Channel not found' });
        }

        const overlay = await prisma.overlay.create({
            data: {
                channelId: data.channelId,
                name: data.name,
                type: data.type as any,
                content: data.content,
                position: data.position || { x: 0, y: 0 },
                size: data.size || { width: 100, height: 100 },
                style: data.style || {},
                opacity: data.opacity,
                zIndex: data.zIndex,
                isActive: data.isActive,
            },
        });

        // Emit overlay change event for real-time update
        await prisma.streamLog.create({
            data: {
                channelId: data.channelId,
                eventType: 'OVERLAY_CHANGE',
                data: { action: 'create', overlayId: overlay.id },
            },
        });

        return reply.status(201).send(overlay);
    });

    // Update overlay
    app.patch<{ Params: { id: string } }>('/:id', {
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const { id } = request.params;
        const data = updateOverlaySchema.parse(request.body);

        const overlay = await prisma.overlay.update({
            where: { id },
            data: {
                ...(data.name && { name: data.name }),
                ...(data.type && { type: data.type as any }),
                ...(data.content && { content: data.content }),
                ...(data.position && { position: data.position }),
                ...(data.size && { size: data.size }),
                ...(data.style && { style: data.style }),
                ...(data.opacity !== undefined && { opacity: data.opacity }),
                ...(data.zIndex !== undefined && { zIndex: data.zIndex }),
                ...(data.isActive !== undefined && { isActive: data.isActive }),
            },
        });

        // Emit overlay change event
        await prisma.streamLog.create({
            data: {
                channelId: overlay.channelId,
                eventType: 'OVERLAY_CHANGE',
                data: { action: 'update', overlayId: overlay.id },
            },
        });

        return overlay;
    });

    // Toggle overlay active state
    app.post<{ Params: { id: string } }>('/:id/toggle', {
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const { id } = request.params;

        const existing = await prisma.overlay.findUnique({ where: { id } });
        if (!existing) {
            return reply.status(404).send({ error: 'Overlay not found' });
        }

        const overlay = await prisma.overlay.update({
            where: { id },
            data: { isActive: !existing.isActive },
        });

        // Emit event for real-time update
        await prisma.streamLog.create({
            data: {
                channelId: overlay.channelId,
                eventType: 'OVERLAY_CHANGE',
                data: { action: 'toggle', overlayId: overlay.id, isActive: overlay.isActive },
            },
        });

        return overlay;
    });

    // Delete overlay
    app.delete<{ Params: { id: string } }>('/:id', {
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const { id } = request.params;

        const overlay = await prisma.overlay.findUnique({ where: { id } });
        if (!overlay) {
            return reply.status(404).send({ error: 'Overlay not found' });
        }

        await prisma.overlay.delete({ where: { id } });

        // Emit event
        await prisma.streamLog.create({
            data: {
                channelId: overlay.channelId,
                eventType: 'OVERLAY_CHANGE',
                data: { action: 'delete', overlayId: id },
            },
        });

        return { success: true };
    });

    // ==========================================
    // BREAKING NEWS - Special endpoint for quick toggle
    // ==========================================

    app.post<{ Params: { channelId: string } }>('/channel/:channelId/breaking-news', {
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const { channelId } = request.params;
        const { text, action } = request.body as { text?: string; action: 'show' | 'hide' };

        // Find or create breaking news overlay
        let breakingNews = await prisma.overlay.findFirst({
            where: { channelId, type: 'LOWER_THIRD', name: 'Breaking News' },
        });

        if (action === 'show') {
            if (breakingNews) {
                // Update existing
                breakingNews = await prisma.overlay.update({
                    where: { id: breakingNews.id },
                    data: {
                        isActive: true,
                        content: { text: text || 'BREAKING NEWS', backgroundColor: '#dc2626', textColor: '#ffffff' },
                    },
                });
            } else {
                // Create new
                breakingNews = await prisma.overlay.create({
                    data: {
                        channelId,
                        name: 'Breaking News',
                        type: 'LOWER_THIRD',
                        content: { text: text || 'BREAKING NEWS', backgroundColor: '#dc2626', textColor: '#ffffff' },
                        position: { x: 0, y: 80, anchor: 'bottom-left' },
                        size: { width: 100, height: 10 },
                        isActive: true,
                        zIndex: 100,
                        opacity: 1,
                    },
                });
            }
        } else if (action === 'hide' && breakingNews) {
            breakingNews = await prisma.overlay.update({
                where: { id: breakingNews.id },
                data: { isActive: false },
            });
        }

        // Emit event
        await prisma.streamLog.create({
            data: {
                channelId,
                eventType: 'OVERLAY_CHANGE',
                data: { action: 'breaking-news', isActive: action === 'show', text },
            },
        });

        return { breakingNews, action };
    });

    // ==========================================
    // TICKER - Update scrolling ticker content
    // ==========================================

    app.post<{ Params: { channelId: string } }>('/channel/:channelId/ticker', {
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const { channelId } = request.params;
        const { text, scrollSpeed = 50 } = request.body as { text: string; scrollSpeed?: number };

        let ticker = await prisma.overlay.findFirst({
            where: { channelId, type: 'TICKER' },
        });

        if (ticker) {
            ticker = await prisma.overlay.update({
                where: { id: ticker.id },
                data: {
                    isActive: true,
                    content: { text, scrollSpeed },
                },
            });
        } else {
            ticker = await prisma.overlay.create({
                data: {
                    channelId,
                    name: 'News Ticker',
                    type: 'TICKER',
                    content: { text, scrollSpeed },
                    position: { x: 0, y: 90, anchor: 'bottom-left' },
                    size: { width: 100, height: 5 },
                    isActive: true,
                    zIndex: 50,
                    opacity: 1,
                },
            });
        }

        return { ticker };
    });

    // ==========================================
    // TEMPLATES - Pre-built overlay templates
    // ==========================================

    app.get('/templates', async (request, reply) => {
        const templates = [
            {
                id: 'news-lower-third',
                name: 'News Lower Third',
                type: 'LOWER_THIRD',
                preview: '/templates/news-lower-third.png',
                content: { template: 'news', textColor: '#ffffff', backgroundColor: '#1e40af' },
                position: { x: 5, y: 75 },
                size: { width: 50, height: 15 },
            },
            {
                id: 'logo-corner',
                name: 'Logo Corner',
                type: 'LOGO',
                preview: '/templates/logo-corner.png',
                content: { imageUrl: '' },
                position: { x: 90, y: 5, anchor: 'top-right' },
                size: { width: 8, height: 8 },
            },
            {
                id: 'news-ticker',
                name: 'News Ticker',
                type: 'TICKER',
                preview: '/templates/ticker.png',
                content: { text: '', scrollSpeed: 50, backgroundColor: '#1e3a8a', textColor: '#ffffff' },
                position: { x: 0, y: 92 },
                size: { width: 100, height: 6 },
            },
            {
                id: 'breaking-news-banner',
                name: 'Breaking News Banner',
                type: 'LOWER_THIRD',
                preview: '/templates/breaking.png',
                content: { template: 'breaking', textColor: '#ffffff', backgroundColor: '#dc2626' },
                position: { x: 0, y: 80 },
                size: { width: 100, height: 10 },
            },
            {
                id: 'on-screen-clock',
                name: 'On-Screen Clock',
                type: 'CLOCK',
                preview: '/templates/clock.png',
                content: { format: 'HH:mm:ss', timezone: 'Asia/Kolkata' },
                position: { x: 5, y: 5, anchor: 'top-left' },
                size: { width: 10, height: 5 },
            },
            {
                id: 'l-band-squeeze',
                name: 'L-Band Squeeze',
                type: 'L_BAND',
                preview: '/templates/lband.png',
                content: { backgroundColor: '#1e293b', logoUrl: '' },
                position: { x: 0, y: 70 },
                size: { width: 100, height: 30 },
            },
            {
                id: 'now-next-display',
                name: 'Now/Next Display',
                type: 'NOW_NEXT',
                preview: '/templates/nownext.png',
                content: { nowTitle: '', nextTitle: '', showTime: true },
                position: { x: 5, y: 85 },
                size: { width: 40, height: 12 },
            },
        ];

        return { templates };
    });

    // Apply template to channel
    app.post<{ Params: { channelId: string } }>('/channel/:channelId/apply-template', {
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const { channelId } = request.params;
        const { templateId, customizations } = request.body as { templateId: string; customizations?: any };

        // Get template (in real app, fetch from DB)
        const templates = [
            { id: 'news-lower-third', name: 'News Lower Third', type: 'LOWER_THIRD', content: {}, position: { x: 5, y: 75 }, size: { width: 50, height: 15 } },
            { id: 'logo-corner', name: 'Logo Corner', type: 'LOGO', content: {}, position: { x: 90, y: 5 }, size: { width: 8, height: 8 } },
        ];

        const template = templates.find(t => t.id === templateId);
        if (!template) {
            return reply.status(404).send({ error: 'Template not found' });
        }

        const overlay = await prisma.overlay.create({
            data: {
                channelId,
                name: template.name,
                type: template.type as any,
                content: { ...template.content, ...customizations },
                position: template.position,
                size: template.size,
                isActive: false,
                opacity: 1,
                zIndex: 10,
            },
        });

        return { overlay };
    });
};

export default overlayRoutes;
