// HTML5 Overlay Engine API
// Dynamic overlay rendering with HTML/CSS/JS support

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';

// Validation schemas
const html5OverlaySchema = z.object({
    channelId: z.string(),
    name: z.string(),
    description: z.string().optional(),
    contentType: z.enum(['INLINE', 'URL', 'TEMPLATE']),
    html: z.string().optional(),
    css: z.string().optional(),
    js: z.string().optional(),
    url: z.string().url().optional(),
    templateId: z.string().optional(),
    rendering: z.object({
        width: z.number().default(1920),
        height: z.number().default(1080),
        transparent: z.boolean().default(true),
        framerate: z.number().default(30),
    }).optional(),
    layout: z.object({
        x: z.number().min(0).max(100).default(0),
        y: z.number().min(0).max(100).default(0),
        width: z.number().min(0).max(100).default(100),
        height: z.number().min(0).max(100).default(100),
        zIndex: z.number().default(100),
    }).optional(),
    dataBinding: z.object({
        enabled: z.boolean().default(false),
        refreshInterval: z.number().default(5),
    }).optional(),
    isActive: z.boolean().default(false),
});

const html5OverlayRoutes: FastifyPluginAsync = async (app) => {
    // ==========================================
    // OVERLAY MANAGEMENT
    // ==========================================

    // List HTML5 overlays for channel
    app.get<{ Params: { channelId: string } }>('/channel/:channelId', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;

        const overlays = await prisma.hTML5Overlay.findMany({
            where: { channelId },
            orderBy: { createdAt: 'desc' },
        });

        return { overlays };
    });

    // Get single overlay
    app.get<{ Params: { id: string } }>('/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        const overlay = await prisma.hTML5Overlay.findUnique({
            where: { id },
        });

        if (!overlay) {
            return reply.status(404).send({ error: 'Overlay not found' });
        }

        return { overlay };
    });

    // Create HTML5 overlay
    app.post('/', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const data = html5OverlaySchema.parse(request.body);

        const overlay = await prisma.hTML5Overlay.create({
            data: {
                channelId: data.channelId,
                name: data.name,
                description: data.description,
                contentType: data.contentType,
                html: data.html,
                css: data.css,
                js: data.js,
                url: data.url,
                templateId: data.templateId,
                rendering: data.rendering || { width: 1920, height: 1080, transparent: true, framerate: 30 },
                layout: data.layout || { x: 0, y: 0, width: 100, height: 100, zIndex: 100 },
                dataBinding: data.dataBinding || { enabled: false, refreshInterval: 5 },
                isActive: data.isActive,
            },
        });

        return reply.status(201).send({ overlay });
    });

    // Update overlay
    app.patch<{ Params: { id: string } }>('/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        const data = html5OverlaySchema.partial().parse(request.body);

        const overlay = await prisma.hTML5Overlay.update({
            where: { id },
            data: {
                ...(data.name && { name: data.name }),
                ...(data.description !== undefined && { description: data.description }),
                ...(data.contentType && { contentType: data.contentType }),
                ...(data.html !== undefined && { html: data.html }),
                ...(data.css !== undefined && { css: data.css }),
                ...(data.js !== undefined && { js: data.js }),
                ...(data.url !== undefined && { url: data.url }),
                ...(data.templateId !== undefined && { templateId: data.templateId }),
                ...(data.rendering && { rendering: data.rendering }),
                ...(data.layout && { layout: data.layout }),
                ...(data.dataBinding && { dataBinding: data.dataBinding }),
                ...(data.isActive !== undefined && { isActive: data.isActive }),
            },
        });

        return { overlay };
    });

    // Delete overlay
    app.delete<{ Params: { id: string } }>('/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        await prisma.hTML5Overlay.delete({ where: { id } });
        return { success: true };
    });

    // Toggle overlay
    app.post<{ Params: { id: string } }>('/:id/toggle', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        const existing = await prisma.hTML5Overlay.findUnique({ where: { id } });
        if (!existing) {
            return reply.status(404).send({ error: 'Overlay not found' });
        }

        const overlay = await prisma.hTML5Overlay.update({
            where: { id },
            data: { isActive: !existing.isActive },
        });

        return { overlay };
    });

    // ==========================================
    // LIVE DATA BINDING
    // ==========================================

    // Update overlay data (stores in dataBinding.data)
    app.post<{ Params: { id: string } }>('/:id/data', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        const { data } = request.body as { data: any };

        const existing = await prisma.hTML5Overlay.findUnique({
            where: { id },
            select: { dataBinding: true },
        });

        const currentBinding = existing?.dataBinding as any || {};

        const overlay = await prisma.hTML5Overlay.update({
            where: { id },
            data: {
                dataBinding: {
                    ...currentBinding,
                    data: {
                        ...data,
                        _updatedAt: new Date().toISOString(),
                    },
                },
            },
        });

        return { success: true, data: (overlay.dataBinding as any)?.data || {} };
    });

    // Get overlay data
    app.get<{ Params: { id: string } }>('/:id/data', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        const overlay = await prisma.hTML5Overlay.findUnique({
            where: { id },
            select: { dataBinding: true },
        });

        return { data: (overlay?.dataBinding as any)?.data || {} };
    });

    // ==========================================
    // RENDERING
    // ==========================================

    // Get rendered HTML (for preview)
    app.get<{ Params: { id: string } }>('/:id/render', async (request, reply) => {
        const { id } = request.params;

        const overlay = await prisma.hTML5Overlay.findUnique({
            where: { id },
        });

        if (!overlay) {
            return reply.status(404).send({ error: 'Overlay not found' });
        }

        const rendering = overlay.rendering as any || { width: 1920, height: 1080 };
        const dataBinding = overlay.dataBinding as any || {};
        const data = dataBinding.data || {};

        const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { 
      background: transparent; 
      overflow: hidden;
      width: ${rendering.width}px;
      height: ${rendering.height}px;
    }
    ${overlay.css || ''}
  </style>
</head>
<body>
  ${overlay.html || ''}
  <script>
    window.overlayData = ${JSON.stringify(data)};
    ${overlay.js || ''}
  </script>
</body>
</html>`;

        reply.header('Content-Type', 'text/html');
        return html;
    });

    // ==========================================
    // TEMPLATES
    // ==========================================

    app.get('/templates', async () => {
        return {
            templates: [
                { id: 'lower-third-animated', name: 'Animated Lower Third', category: 'lower-third', preview: '/templates/lower-third-animated.gif' },
                { id: 'score-ticker', name: 'Sports Score Ticker', category: 'ticker', preview: '/templates/score-ticker.gif' },
                { id: 'countdown-timer', name: 'Countdown Timer', category: 'utility', preview: '/templates/countdown.gif' },
                { id: 'social-feed', name: 'Social Media Feed', category: 'social', preview: '/templates/social-feed.gif' },
                { id: 'weather-widget', name: 'Weather Widget', category: 'utility', preview: '/templates/weather.gif' },
                { id: 'stock-ticker', name: 'Stock Ticker', category: 'ticker', preview: '/templates/stocks.gif' },
                { id: 'election-results', name: 'Election Results', category: 'news', preview: '/templates/election.gif' },
                { id: 'breaking-news-banner', name: 'Breaking News Banner', category: 'news', preview: '/templates/breaking.gif' },
            ],
        };
    });

    app.get<{ Params: { id: string } }>('/templates/:id', async (request, reply) => {
        const { id } = request.params;

        return {
            id,
            name: 'Template Name',
            content: {
                type: 'INLINE',
                html: '<div class="template">Template Content</div>',
                css: '.template { color: white; }',
                js: '// Template JS',
            },
        };
    });

    // ==========================================
    // PREVIEW / TESTING
    // ==========================================

    app.get<{ Params: { id: string } }>('/:id/preview-url', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        const baseUrl = process.env.API_URL || 'https://api.playout.in';

        return {
            previewUrl: `${baseUrl}/api/html5-overlays/${id}/render`,
            embedCode: `<iframe src="${baseUrl}/api/html5-overlays/${id}/render" frameborder="0"></iframe>`,
        };
    });

    // ==========================================
    // ANIMATIONS
    // ==========================================

    app.post<{ Params: { id: string } }>('/:id/animate', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        const { animation, duration = 500 } = request.body as { animation: string; duration?: number };

        return {
            success: true,
            animation,
            duration,
            message: `Animation "${animation}" triggered`,
        };
    });

    app.get('/animations', async () => {
        return {
            animations: [
                { id: 'fadeIn', name: 'Fade In', duration: 500 },
                { id: 'fadeOut', name: 'Fade Out', duration: 500 },
                { id: 'slideInLeft', name: 'Slide In Left', duration: 500 },
                { id: 'slideInRight', name: 'Slide In Right', duration: 500 },
                { id: 'slideInUp', name: 'Slide In Up', duration: 500 },
                { id: 'slideInDown', name: 'Slide In Down', duration: 500 },
                { id: 'zoomIn', name: 'Zoom In', duration: 300 },
                { id: 'zoomOut', name: 'Zoom Out', duration: 300 },
                { id: 'bounce', name: 'Bounce', duration: 1000 },
                { id: 'pulse', name: 'Pulse', duration: 1000, loop: true },
            ],
        };
    });
};

export default html5OverlayRoutes;
