import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';

// Validation schemas
const createPlaylistSchema = z.object({
    name: z.string().min(1).max(100),
    description: z.string().optional(),
    loop: z.boolean().optional().default(false),
});

const updatePlaylistSchema = z.object({
    name: z.string().min(1).max(100).optional(),
    description: z.string().optional(),
    loop: z.boolean().optional(),
});

const addItemSchema = z.object({
    assetId: z.string(),
    duration: z.number().optional(),
});

const reorderItemsSchema = z.object({
    items: z.array(z.object({
        id: z.string(),
        order: z.number(),
    })),
});

const playlistRoutes: FastifyPluginAsync = async (app) => {
    // Auth middleware
    app.addHook('preHandler', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch (error) {
            return reply.status(401).send({ error: 'Unauthorized' });
        }
    });

    // Helper to get user's organization
    const getOrganizationId = async (userId: string) => {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });
        return user?.organizationId;
    };

    // Helper to calculate total playlist duration
    const calculateTotalDuration = async (playlistId: string) => {
        const items = await prisma.playlistItem.findMany({
            where: { playlistId },
            include: { asset: { select: { duration: true } } },
        });

        const total = items.reduce((sum, item) => {
            return sum + (item.duration || item.asset.duration || 0);
        }, 0);

        await prisma.playlist.update({
            where: { id: playlistId },
            data: { totalDuration: total },
        });

        return total;
    };

    // List all playlists for organization
    app.get('/', async (request, reply) => {
        const { userId } = request.user as { userId: string };
        const organizationId = await getOrganizationId(userId);

        if (!organizationId) {
            return reply.status(400).send({ error: 'No organization' });
        }

        const playlists = await prisma.playlist.findMany({
            where: { organizationId },
            include: {
                items: {
                    include: {
                        asset: {
                            select: {
                                id: true,
                                name: true,
                                type: true,
                                duration: true,
                                thumbnailUrl: true,
                            },
                        },
                    },
                    orderBy: { order: 'asc' },
                },
                _count: { select: { items: true } },
            },
            orderBy: { updatedAt: 'desc' },
        });

        return reply.send({ playlists });
    });

    // Get single playlist with items
    app.get('/:id', async (request, reply) => {
        const { id } = request.params as { id: string };
        const { userId } = request.user as { userId: string };
        const organizationId = await getOrganizationId(userId);

        const playlist = await prisma.playlist.findFirst({
            where: { id, organizationId: organizationId || '' },
            include: {
                items: {
                    include: {
                        asset: {
                            select: {
                                id: true,
                                name: true,
                                type: true,
                                duration: true,
                                thumbnailUrl: true,
                                size: true,
                            },
                        },
                    },
                    orderBy: { order: 'asc' },
                },
            },
        });

        if (!playlist) {
            return reply.status(404).send({ error: 'Playlist not found' });
        }

        return reply.send({ playlist });
    });

    // Create new playlist
    app.post('/', async (request, reply) => {
        try {
            const body = createPlaylistSchema.parse(request.body);
            const { userId } = request.user as { userId: string };
            const organizationId = await getOrganizationId(userId);

            if (!organizationId) {
                return reply.status(400).send({ error: 'No organization' });
            }

            const playlist = await prisma.playlist.create({
                data: {
                    organizationId,
                    name: body.name,
                    description: body.description,
                    loop: body.loop,
                },
                include: {
                    items: true,
                },
            });

            return reply.status(201).send({ playlist });
        } catch (error) {
            if (error instanceof z.ZodError) {
                return reply.status(400).send({ error: 'Validation error', details: error.errors });
            }
            app.log.error(error);
            return reply.status(500).send({ error: 'Internal server error' });
        }
    });

    // Update playlist
    app.patch('/:id', async (request, reply) => {
        try {
            const { id } = request.params as { id: string };
            const body = updatePlaylistSchema.parse(request.body);
            const { userId } = request.user as { userId: string };
            const organizationId = await getOrganizationId(userId);

            const existing = await prisma.playlist.findFirst({
                where: { id, organizationId: organizationId || '' },
            });

            if (!existing) {
                return reply.status(404).send({ error: 'Playlist not found' });
            }

            const playlist = await prisma.playlist.update({
                where: { id },
                data: body,
                include: {
                    items: {
                        include: {
                            asset: {
                                select: {
                                    id: true,
                                    name: true,
                                    type: true,
                                    duration: true,
                                    thumbnailUrl: true,
                                },
                            },
                        },
                        orderBy: { order: 'asc' },
                    },
                },
            });

            return reply.send({ playlist });
        } catch (error) {
            if (error instanceof z.ZodError) {
                return reply.status(400).send({ error: 'Validation error', details: error.errors });
            }
            app.log.error(error);
            return reply.status(500).send({ error: 'Internal server error' });
        }
    });

    // Delete playlist
    app.delete('/:id', async (request, reply) => {
        const { id } = request.params as { id: string };
        const { userId } = request.user as { userId: string };
        const organizationId = await getOrganizationId(userId);

        const existing = await prisma.playlist.findFirst({
            where: { id, organizationId: organizationId || '' },
        });

        if (!existing) {
            return reply.status(404).send({ error: 'Playlist not found' });
        }

        await prisma.playlist.delete({ where: { id } });

        return reply.send({ message: 'Playlist deleted' });
    });

    // Add item to playlist
    app.post('/:id/items', async (request, reply) => {
        try {
            const { id } = request.params as { id: string };
            const body = addItemSchema.parse(request.body);
            const { userId } = request.user as { userId: string };
            const organizationId = await getOrganizationId(userId);

            // Verify playlist access
            const playlist = await prisma.playlist.findFirst({
                where: { id, organizationId: organizationId || '' },
            });

            if (!playlist) {
                return reply.status(404).send({ error: 'Playlist not found' });
            }

            // Verify asset exists
            const asset = await prisma.mediaAsset.findFirst({
                where: { id: body.assetId, organizationId: organizationId || '' },
            });

            if (!asset) {
                return reply.status(404).send({ error: 'Asset not found' });
            }

            // Get current max order
            const maxOrderItem = await prisma.playlistItem.findFirst({
                where: { playlistId: id },
                orderBy: { order: 'desc' },
            });

            const newOrder = (maxOrderItem?.order ?? -1) + 1;

            const item = await prisma.playlistItem.create({
                data: {
                    playlistId: id,
                    assetId: body.assetId,
                    order: newOrder,
                    duration: body.duration,
                },
                include: {
                    asset: {
                        select: {
                            id: true,
                            name: true,
                            type: true,
                            duration: true,
                            thumbnailUrl: true,
                        },
                    },
                },
            });

            // Recalculate total duration
            await calculateTotalDuration(id);

            return reply.status(201).send({ item });
        } catch (error) {
            if (error instanceof z.ZodError) {
                return reply.status(400).send({ error: 'Validation error', details: error.errors });
            }
            app.log.error(error);
            return reply.status(500).send({ error: 'Internal server error' });
        }
    });

    // Remove item from playlist
    app.delete('/:id/items/:itemId', async (request, reply) => {
        const { id, itemId } = request.params as { id: string; itemId: string };
        const { userId } = request.user as { userId: string };
        const organizationId = await getOrganizationId(userId);

        // Verify playlist access
        const playlist = await prisma.playlist.findFirst({
            where: { id, organizationId: organizationId || '' },
        });

        if (!playlist) {
            return reply.status(404).send({ error: 'Playlist not found' });
        }

        const item = await prisma.playlistItem.findFirst({
            where: { id: itemId, playlistId: id },
        });

        if (!item) {
            return reply.status(404).send({ error: 'Item not found' });
        }

        await prisma.playlistItem.delete({ where: { id: itemId } });

        // Recalculate total duration
        await calculateTotalDuration(id);

        return reply.send({ message: 'Item removed' });
    });

    // Reorder items in playlist
    app.patch('/:id/items/reorder', async (request, reply) => {
        try {
            const { id } = request.params as { id: string };
            const body = reorderItemsSchema.parse(request.body);
            const { userId } = request.user as { userId: string };
            const organizationId = await getOrganizationId(userId);

            // Verify playlist access
            const playlist = await prisma.playlist.findFirst({
                where: { id, organizationId: organizationId || '' },
            });

            if (!playlist) {
                return reply.status(404).send({ error: 'Playlist not found' });
            }

            // Update all items in transaction
            await prisma.$transaction(
                body.items.map((item) =>
                    prisma.playlistItem.update({
                        where: { id: item.id },
                        data: { order: item.order },
                    })
                )
            );

            // Fetch updated playlist
            const updated = await prisma.playlist.findUnique({
                where: { id },
                include: {
                    items: {
                        include: {
                            asset: {
                                select: {
                                    id: true,
                                    name: true,
                                    type: true,
                                    duration: true,
                                    thumbnailUrl: true,
                                },
                            },
                        },
                        orderBy: { order: 'asc' },
                    },
                },
            });

            return reply.send({ playlist: updated });
        } catch (error) {
            if (error instanceof z.ZodError) {
                return reply.status(400).send({ error: 'Validation error', details: error.errors });
            }
            app.log.error(error);
            return reply.status(500).send({ error: 'Internal server error' });
        }
    });
};

export default playlistRoutes;
