import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

// Validation schemas
const uploadAssetSchema = z.object({
    name: z.string().min(1),
    type: z.enum(['VIDEO', 'AUDIO', 'IMAGE']),
    tags: z.array(z.string()).optional().default([]),
});

const updateAssetSchema = z.object({
    name: z.string().min(1).optional(),
    tags: z.array(z.string()).optional(),
    metadata: z.record(z.any()).optional(),
});

const mediaRoutes: FastifyPluginAsync = async (app) => {
    // Auth middleware
    app.addHook('preHandler', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch (error) {
            return reply.status(401).send({ error: 'Unauthorized' });
        }
    });

    // List media assets
    app.get('/', async (request, reply) => {
        const { userId } = request.user as { userId: string };
        const query = request.query as {
            type?: string;
            search?: string;
            page?: string;
            limit?: string;
        };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        if (!user?.organizationId) {
            return reply.status(400).send({ error: 'No organization' });
        }

        const page = parseInt(query.page || '1', 10);
        const limit = Math.min(parseInt(query.limit || '20', 10), 100);
        const skip = (page - 1) * limit;

        const where: any = {
            organizationId: user.organizationId,
        };

        if (query.type) {
            where.type = query.type.toUpperCase();
        }

        if (query.search) {
            where.name = { contains: query.search, mode: 'insensitive' };
        }

        const [assets, total] = await Promise.all([
            prisma.mediaAsset.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                skip,
                take: limit,
                select: {
                    id: true,
                    name: true,
                    type: true,
                    size: true,
                    duration: true,
                    thumbnailUrl: true,
                    status: true,
                    tags: true,
                    createdAt: true,
                },
            }),
            prisma.mediaAsset.count({ where }),
        ]);

        return reply.send({
            assets: assets.map((a) => ({
                ...a,
                size: Number(a.size),
            })),
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
            },
        });
    });

    // Get single asset
    app.get('/:id', async (request, reply) => {
        const { id } = request.params as { id: string };
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        const asset = await prisma.mediaAsset.findFirst({
            where: { id, organizationId: user?.organizationId || '' },
        });

        if (!asset) {
            return reply.status(404).send({ error: 'Asset not found' });
        }

        return reply.send({
            asset: {
                ...asset,
                size: Number(asset.size),
            },
        });
    });

    // Create asset (for upload initiation)
    app.post('/', async (request, reply) => {
        try {
            const body = uploadAssetSchema.parse(request.body);
            const { userId } = request.user as { userId: string };

            const user = await prisma.user.findUnique({
                where: { id: userId },
                include: { organization: true },
            });

            if (!user?.organizationId || !user.organization) {
                return reply.status(400).send({ error: 'No organization' });
            }

            // Generate storage key
            const storageKey = `${user.organizationId}/${Date.now()}-${body.name}`;

            const asset = await prisma.mediaAsset.create({
                data: {
                    name: body.name,
                    originalName: body.name,
                    type: body.type,
                    mimeType: body.type === 'VIDEO' ? 'video/mp4' : body.type === 'AUDIO' ? 'audio/mpeg' : 'image/jpeg',
                    storageKey,
                    size: BigInt(0),
                    status: 'UPLOADING',
                    tags: body.tags,
                    organizationId: user.organizationId,
                },
            });

            return reply.status(201).send({
                asset: {
                    ...asset,
                    size: Number(asset.size),
                },
                uploadUrl: `/api/media/${asset.id}/upload`, // Placeholder for S3 presigned URL
            });
        } catch (error) {
            if (error instanceof z.ZodError) {
                return reply.status(400).send({ error: 'Validation error', details: error.errors });
            }
            app.log.error(error);
            return reply.status(500).send({ error: 'Internal server error' });
        }
    });

    // Update asset
    app.patch('/:id', async (request, reply) => {
        try {
            const { id } = request.params as { id: string };
            const body = updateAssetSchema.parse(request.body);
            const { userId } = request.user as { userId: string };

            const user = await prisma.user.findUnique({
                where: { id: userId },
                select: { organizationId: true },
            });

            const existingAsset = await prisma.mediaAsset.findFirst({
                where: { id, organizationId: user?.organizationId || '' },
            });

            if (!existingAsset) {
                return reply.status(404).send({ error: 'Asset not found' });
            }

            const asset = await prisma.mediaAsset.update({
                where: { id },
                data: {
                    name: body.name,
                    tags: body.tags,
                    metadata: body.metadata,
                },
            });

            return reply.send({
                asset: {
                    ...asset,
                    size: Number(asset.size),
                },
            });
        } catch (error) {
            if (error instanceof z.ZodError) {
                return reply.status(400).send({ error: 'Validation error', details: error.errors });
            }
            app.log.error(error);
            return reply.status(500).send({ error: 'Internal server error' });
        }
    });

    // Upload file endpoint
    app.post('/upload', async (request, reply) => {
        try {
            const { userId } = request.user as { userId: string };

            const user = await prisma.user.findUnique({
                where: { id: userId },
                select: { organizationId: true },
            });

            if (!user?.organizationId) {
                return reply.status(400).send({ error: 'No organization' });
            }

            // Handle multipart upload
            const data = await request.file();
            if (!data) {
                return reply.status(400).send({ error: 'No file provided' });
            }

            const filename = data.filename;
            const mimeType = data.mimetype;
            const fileId = randomUUID();

            // Determine media type from mime type
            let mediaType: 'VIDEO' | 'AUDIO' | 'IMAGE' = 'VIDEO';
            if (mimeType.startsWith('audio/')) mediaType = 'AUDIO';
            else if (mimeType.startsWith('image/')) mediaType = 'IMAGE';

            // Create uploads directory if not exists
            const uploadsDir = path.join(process.cwd(), 'uploads', user.organizationId);
            if (!fs.existsSync(uploadsDir)) {
                fs.mkdirSync(uploadsDir, { recursive: true });
            }

            // Save file using streams to avoid memory crash
            const storageKey = `${fileId}-${filename}`;
            const filePath = path.join(uploadsDir, storageKey);

            // Use util.promisify(stream.pipeline)
            const { pipeline } = await import('stream/promises');
            await pipeline(data.file, fs.createWriteStream(filePath));

            // Get file stats for size
            const stats = fs.statSync(filePath);
            const size = BigInt(stats.size);

            // Create database record
            const asset = await prisma.mediaAsset.create({
                data: {
                    name: filename.replace(/\.[^/.]+$/, ''), // Remove extension
                    originalName: filename,
                    type: mediaType,
                    mimeType,
                    storageKey: `${user.organizationId}/${storageKey}`,
                    size: size,
                    status: 'READY',
                    tags: [],
                    organizationId: user.organizationId,
                },
            });

            return reply.status(201).send({
                asset: {
                    ...asset,
                    size: Number(asset.size),
                },
            });
        } catch (error) {
            app.log.error(error);
            return reply.status(500).send({ error: 'Upload failed' });
        }
    });

    // Delete asset
    app.delete('/:id', async (request, reply) => {
        const { id } = request.params as { id: string };
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { organizationId: true },
        });

        const asset = await prisma.mediaAsset.findFirst({
            where: { id, organizationId: user?.organizationId || '' },
            include: { scheduleItems: true },
        });

        if (!asset) {
            return reply.status(404).send({ error: 'Asset not found' });
        }

        // Check if asset is in use
        if (asset.scheduleItems.length > 0) {
            return reply.status(400).send({
                error: 'Asset in use',
                message: 'This asset is used in schedules. Remove it from schedules first.',
            });
        }

        await prisma.mediaAsset.delete({ where: { id } });

        // TODO: Delete from S3

        return reply.send({ message: 'Asset deleted successfully' });
    });
};

export default mediaRoutes;
