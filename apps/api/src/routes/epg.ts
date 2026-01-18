// EPG (Electronic Program Guide) API
// Generates XMLTV format EPG and provides EPG data for channels

import { FastifyPluginAsync } from 'fastify';
import prisma from '../lib/prisma.js';

const epgRoutes: FastifyPluginAsync = async (app) => {
    // Auth middleware
    app.addHook('preHandler', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch (error) {
            return reply.status(401).send({ error: 'Unauthorized' });
        }
    });

    // ==========================================
    // EPG DATA
    // ==========================================

    // Get EPG data for a channel
    app.get<{ Params: { channelId: string }; Querystring: { days?: string } }>(
        '/channel/:channelId',
        async (request, reply) => {
            const { channelId } = request.params;
            const days = parseInt(request.query.days || '7', 10);
            const { userId } = request.user as { userId: string };

            const user = await prisma.user.findUnique({
                where: { id: userId },
                select: { organizationId: true },
            });

            const channel = await prisma.channel.findFirst({
                where: { id: channelId, organizationId: user?.organizationId || '' },
            });

            if (!channel) {
                return reply.status(404).send({ error: 'Channel not found' });
            }

            const now = new Date();
            const endDate = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

            // Get schedule items for EPG
            const scheduleItems = await prisma.scheduleItem.findMany({
                where: {
                    channelId,
                    startTime: { gte: now },
                    endTime: { lte: endDate },
                },
                include: {
                    asset: {
                        select: {
                            id: true,
                            name: true,
                            type: true,
                            duration: true,
                            metadata: true,
                            thumbnailUrl: true,
                        },
                    },
                },
                orderBy: { startTime: 'asc' },
            });

            // Transform to EPG format
            const programs = scheduleItems.map((item) => ({
                id: item.id,
                title: item.title || item.asset.name,
                description: (item.asset.metadata as Record<string, string>)?.description || '',
                startTime: item.startTime.toISOString(),
                endTime: item.endTime.toISOString(),
                duration: Math.round((item.endTime.getTime() - item.startTime.getTime()) / 1000),
                category: item.asset.type,
                thumbnail: item.asset.thumbnailUrl,
                assetId: item.assetId,
            }));

            return {
                channelId,
                channelName: channel.name,
                generatedAt: new Date().toISOString(),
                days,
                programs,
            };
        }
    );

    // ==========================================
    // XMLTV EXPORT
    // ==========================================

    // Export EPG as XMLTV format
    app.get<{ Params: { channelId: string }; Querystring: { days?: string } }>(
        '/channel/:channelId/xmltv',
        async (request, reply) => {
            const { channelId } = request.params;
            const days = parseInt(request.query.days || '7', 10);
            const { userId } = request.user as { userId: string };

            const user = await prisma.user.findUnique({
                where: { id: userId },
                select: { organizationId: true },
            });

            const channel = await prisma.channel.findFirst({
                where: { id: channelId, organizationId: user?.organizationId || '' },
            });

            if (!channel) {
                return reply.status(404).send({ error: 'Channel not found' });
            }

            const now = new Date();
            const endDate = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

            const scheduleItems = await prisma.scheduleItem.findMany({
                where: {
                    channelId,
                    startTime: { gte: now },
                    endTime: { lte: endDate },
                },
                include: { asset: true },
                orderBy: { startTime: 'asc' },
            });

            // Generate XMLTV
            const xmltv = generateXMLTV(channel, scheduleItems);

            reply.header('Content-Type', 'application/xml');
            reply.header('Content-Disposition', `attachment; filename="epg-${channel.slug}.xml"`);
            return xmltv;
        }
    );

    // ==========================================
    // MULTI-CHANNEL EPG
    // ==========================================

    // Get EPG for all channels in organization
    app.get<{ Querystring: { days?: string } }>('/', async (request, reply) => {
        const days = parseInt(request.query.days || '7', 10);
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        if (!user?.organizationId) {
            return reply.status(400).send({ error: 'No organization' });
        }

        const channels = await prisma.channel.findMany({
            where: { organizationId: user.organizationId },
            select: { id: true, name: true, slug: true },
        });

        const now = new Date();
        const endDate = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

        const epgData = await Promise.all(
            channels.map(async (channel) => {
                const scheduleItems = await prisma.scheduleItem.findMany({
                    where: {
                        channelId: channel.id,
                        startTime: { gte: now },
                        endTime: { lte: endDate },
                    },
                    include: { asset: { select: { name: true, type: true, duration: true } } },
                    orderBy: { startTime: 'asc' },
                });

                return {
                    channelId: channel.id,
                    channelName: channel.name,
                    programCount: scheduleItems.length,
                    programs: scheduleItems.map((item) => ({
                        id: item.id,
                        title: item.title || item.asset.name,
                        startTime: item.startTime.toISOString(),
                        endTime: item.endTime.toISOString(),
                    })),
                };
            })
        );

        return {
            organizationId: user.organizationId,
            generatedAt: new Date().toISOString(),
            days,
            channels: epgData,
        };
    });

    // Export all channels as XMLTV
    app.get<{ Querystring: { days?: string } }>('/xmltv', async (request, reply) => {
        const days = parseInt(request.query.days || '7', 10);
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        if (!user?.organizationId) {
            return reply.status(400).send({ error: 'No organization' });
        }

        const channels = await prisma.channel.findMany({
            where: { organizationId: user.organizationId },
        });

        const now = new Date();
        const endDate = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

        const allPrograms: Array<{ channel: typeof channels[0]; items: any[] }> = [];

        for (const channel of channels) {
            const scheduleItems = await prisma.scheduleItem.findMany({
                where: {
                    channelId: channel.id,
                    startTime: { gte: now },
                    endTime: { lte: endDate },
                },
                include: { asset: true },
                orderBy: { startTime: 'asc' },
            });
            allPrograms.push({ channel, items: scheduleItems });
        }

        const xmltv = generateMultiChannelXMLTV(allPrograms);

        reply.header('Content-Type', 'application/xml');
        reply.header('Content-Disposition', 'attachment; filename="epg-all-channels.xml"');
        return xmltv;
    });
};

// ==========================================
// XMLTV GENERATOR
// ==========================================

function formatXMLTVDate(date: Date): string {
    return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '').replace('T', '').replace('Z', ' +0000');
}

function escapeXML(str: string): string {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function generateXMLTV(channel: { id: string; name: string; slug: string }, items: any[]): string {
    let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
    xml += '<!DOCTYPE tv SYSTEM "xmltv.dtd">\n';
    xml += '<tv generator-info-name="PlayoutSaaS" generator-info-url="https://playout.in">\n';

    // Channel
    xml += `  <channel id="${escapeXML(channel.id)}">\n`;
    xml += `    <display-name>${escapeXML(channel.name)}</display-name>\n`;
    xml += `  </channel>\n`;

    // Programs
    for (const item of items) {
        const start = formatXMLTVDate(new Date(item.startTime));
        const stop = formatXMLTVDate(new Date(item.endTime));
        const title = item.title || item.asset?.name || 'Unknown';
        const desc = (item.asset?.metadata as Record<string, string>)?.description || '';

        xml += `  <programme start="${start}" stop="${stop}" channel="${escapeXML(channel.id)}">\n`;
        xml += `    <title lang="en">${escapeXML(title)}</title>\n`;
        if (desc) {
            xml += `    <desc lang="en">${escapeXML(desc)}</desc>\n`;
        }
        xml += `    <category lang="en">${escapeXML(item.asset?.type || 'show')}</category>\n`;
        xml += `  </programme>\n`;
    }

    xml += '</tv>\n';
    return xml;
}

function generateMultiChannelXMLTV(channelData: Array<{ channel: any; items: any[] }>): string {
    let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
    xml += '<!DOCTYPE tv SYSTEM "xmltv.dtd">\n';
    xml += '<tv generator-info-name="PlayoutSaaS" generator-info-url="https://playout.in">\n';

    // All channels
    for (const { channel } of channelData) {
        xml += `  <channel id="${escapeXML(channel.id)}">\n`;
        xml += `    <display-name>${escapeXML(channel.name)}</display-name>\n`;
        xml += `  </channel>\n`;
    }

    // All programs
    for (const { channel, items } of channelData) {
        for (const item of items) {
            const start = formatXMLTVDate(new Date(item.startTime));
            const stop = formatXMLTVDate(new Date(item.endTime));
            const title = item.title || item.asset?.name || 'Unknown';

            xml += `  <programme start="${start}" stop="${stop}" channel="${escapeXML(channel.id)}">\n`;
            xml += `    <title lang="en">${escapeXML(title)}</title>\n`;
            xml += `  </programme>\n`;
        }
    }

    xml += '</tv>\n';
    return xml;
}

export default epgRoutes;
