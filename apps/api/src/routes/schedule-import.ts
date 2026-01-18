// Schedule Import/Export API
// Handles CSV, JSON, XML import/export for schedules

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';

const scheduleImportSchema = z.object({
    channelId: z.string(),
    format: z.enum(['csv', 'json', 'xml']),
    data: z.string(), // Raw import data
    options: z.object({
        overwrite: z.boolean().default(false),
        skipErrors: z.boolean().default(true),
        dryRun: z.boolean().default(true),
    }).optional(),
});

const scheduleImportRoutes: FastifyPluginAsync = async (app) => {
    // ==========================================
    // EXPORT
    // ==========================================

    // Export schedule for a channel
    app.get<{ Params: { channelId: string }; Querystring: { format?: string; startDate?: string; endDate?: string } }>(
        '/channel/:channelId/export',
        async (request, reply) => {
            const { channelId } = request.params;
            const { format = 'json', startDate, endDate } = request.query;

            const where: any = { channelId };
            if (startDate) where.startTime = { gte: new Date(startDate) };
            if (endDate) where.endTime = { ...(where.endTime || {}), lte: new Date(endDate) };

            const items = await prisma.scheduleItem.findMany({
                where,
                include: {
                    asset: {
                        select: {
                            id: true,
                            name: true,
                            duration: true,
                        },
                    },
                },
                orderBy: { startTime: 'asc' },
            });

            const channel = await prisma.channel.findUnique({
                where: { id: channelId },
                select: { name: true },
            });

            switch (format) {
                case 'csv':
                    const csv = generateCSV(items);
                    reply.header('Content-Type', 'text/csv');
                    reply.header('Content-Disposition', `attachment; filename="schedule-${channelId}.csv"`);
                    return csv;

                case 'xml':
                    const xml = generateXML(items, channel?.name || '');
                    reply.header('Content-Type', 'application/xml');
                    reply.header('Content-Disposition', `attachment; filename="schedule-${channelId}.xml"`);
                    return xml;

                case 'json':
                default:
                    return {
                        channel: { id: channelId, name: channel?.name },
                        exportedAt: new Date().toISOString(),
                        itemCount: items.length,
                        items: items.map(item => ({
                            id: item.id,
                            startTime: item.startTime.toISOString(),
                            endTime: item.endTime.toISOString(),
                            title: item.title,
                            assetId: item.assetId,
                            assetName: item.asset?.name,
                            loop: item.loop,
                            status: item.status,
                        })),
                    };
            }
        }
    );

    // ==========================================
    // IMPORT
    // ==========================================

    // Import schedule
    app.post('/import', async (request, reply) => {
        const data = scheduleImportSchema.parse(request.body);
        const options = data.options || { overwrite: false, skipErrors: true, dryRun: true };

        let parsedItems: any[] = [];
        let errors: string[] = [];

        // Parse input based on format
        try {
            switch (data.format) {
                case 'csv':
                    parsedItems = parseCSV(data.data);
                    break;
                case 'xml':
                    parsedItems = parseXML(data.data);
                    break;
                case 'json':
                    const jsonData = JSON.parse(data.data);
                    parsedItems = jsonData.items || jsonData;
                    break;
            }
        } catch (error: any) {
            return reply.status(400).send({ error: 'Failed to parse input', details: error.message });
        }

        // Validate items
        const validItems: any[] = [];
        for (let i = 0; i < parsedItems.length; i++) {
            const item = parsedItems[i];
            try {
                // Validate required fields
                if (!item.startTime || !item.endTime) {
                    throw new Error('Missing startTime or endTime');
                }
                if (!item.assetId && !item.assetName) {
                    throw new Error('Must provide assetId or assetName');
                }

                // Look up asset if only name provided
                let assetId = item.assetId;
                if (!assetId && item.assetName) {
                    const asset = await prisma.mediaAsset.findFirst({
                        where: { name: { contains: item.assetName } },
                        select: { id: true },
                    });
                    if (!asset) {
                        throw new Error(`Asset not found: ${item.assetName}`);
                    }
                    assetId = asset.id;
                }

                validItems.push({
                    channelId: data.channelId,
                    assetId,
                    startTime: new Date(item.startTime),
                    endTime: new Date(item.endTime),
                    title: item.title || null,
                    loop: item.loop || false,
                });
            } catch (error: any) {
                errors.push(`Row ${i + 1}: ${error.message}`);
                if (!options.skipErrors) {
                    return reply.status(400).send({ error: 'Validation failed', errors });
                }
            }
        }

        // Dry run - just return what would be imported
        if (options.dryRun) {
            return {
                dryRun: true,
                parsed: parsedItems.length,
                valid: validItems.length,
                errors: errors.length,
                errorDetails: errors,
                preview: validItems.slice(0, 10),
            };
        }

        // Actually import
        if (options.overwrite) {
            // Delete existing items in time range
            const minTime = new Date(Math.min(...validItems.map(i => i.startTime.getTime())));
            const maxTime = new Date(Math.max(...validItems.map(i => i.endTime.getTime())));

            await prisma.scheduleItem.deleteMany({
                where: {
                    channelId: data.channelId,
                    startTime: { gte: minTime },
                    endTime: { lte: maxTime },
                },
            });
        }

        // Create new items
        const created = await prisma.scheduleItem.createMany({
            data: validItems,
            skipDuplicates: true,
        });

        return {
            success: true,
            imported: created.count,
            errors: errors.length,
            errorDetails: errors,
        };
    });

    // ==========================================
    // TEMPLATES
    // ==========================================

    // Get import template
    app.get('/template', async (request, reply) => {
        const { format = 'csv' } = request.query as { format?: string };

        const sampleData = [
            {
                startTime: '2024-01-15T09:00:00Z',
                endTime: '2024-01-15T10:00:00Z',
                title: 'Morning Show',
                assetId: 'asset_123',
                assetName: 'Morning News.mp4',
                loop: false,
            },
            {
                startTime: '2024-01-15T10:00:00Z',
                endTime: '2024-01-15T12:00:00Z',
                title: 'Music Block',
                assetId: 'asset_456',
                assetName: 'Music Playlist',
                loop: true,
            },
        ];

        switch (format) {
            case 'csv':
                const csv = 'startTime,endTime,title,assetId,assetName,loop\n' +
                    sampleData.map(d => `${d.startTime},${d.endTime},${d.title},${d.assetId},${d.assetName},${d.loop}`).join('\n');
                reply.header('Content-Type', 'text/csv');
                reply.header('Content-Disposition', 'attachment; filename="schedule-template.csv"');
                return csv;

            case 'json':
                return {
                    format: 'PLayout Schedule Import',
                    version: '1.0',
                    items: sampleData,
                };

            default:
                return { sampleData };
        }
    });
};

// Helper functions
function generateCSV(items: any[]): string {
    const header = 'id,startTime,endTime,title,assetId,assetName,loop,status\n';
    const rows = items.map(item =>
        `${item.id},${item.startTime.toISOString()},${item.endTime.toISOString()},${item.title || ''},${item.assetId},${item.asset?.name || ''},${item.loop},${item.status}`
    ).join('\n');
    return header + rows;
}

function generateXML(items: any[], channelName: string): string {
    let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
    xml += `<schedule channel="${channelName}" exportedAt="${new Date().toISOString()}">\n`;

    for (const item of items) {
        xml += '  <item>\n';
        xml += `    <id>${item.id}</id>\n`;
        xml += `    <startTime>${item.startTime.toISOString()}</startTime>\n`;
        xml += `    <endTime>${item.endTime.toISOString()}</endTime>\n`;
        xml += `    <title>${item.title || ''}</title>\n`;
        xml += `    <assetId>${item.assetId}</assetId>\n`;
        xml += `    <assetName>${item.asset?.name || ''}</assetName>\n`;
        xml += `    <loop>${item.loop}</loop>\n`;
        xml += `    <status>${item.status}</status>\n`;
        xml += '  </item>\n';
    }

    xml += '</schedule>';
    return xml;
}

function parseCSV(csv: string): any[] {
    const lines = csv.trim().split('\n');
    const header = lines[0].split(',').map(h => h.trim());

    return lines.slice(1).map(line => {
        const values = line.split(',');
        const item: any = {};
        header.forEach((key, idx) => {
            item[key] = values[idx]?.trim();
        });
        if (item.loop) item.loop = item.loop === 'true';
        return item;
    });
}

function parseXML(xml: string): any[] {
    const items: any[] = [];
    const itemMatches = xml.match(/<item>([\s\S]*?)<\/item>/g) || [];

    for (const itemXml of itemMatches) {
        const getValue = (tag: string) => {
            const match = itemXml.match(new RegExp(`<${tag}>(.*?)<\/${tag}>`));
            return match ? match[1] : null;
        };

        items.push({
            startTime: getValue('startTime'),
            endTime: getValue('endTime'),
            title: getValue('title'),
            assetId: getValue('assetId'),
            assetName: getValue('assetName'),
            loop: getValue('loop') === 'true',
        });
    }

    return items;
}

export default scheduleImportRoutes;
