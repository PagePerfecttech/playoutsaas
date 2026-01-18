// Admin Asset Routes
// Platform-managed shared media library

import { FastifyPluginAsync } from 'fastify';
import prisma from '../lib/prisma.js';
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

interface CreateAdminAssetRequest {
    title: string;
    description?: string;
    category: string;
    type: string;
    storageKey: string;
    mimeType: string;
    size: number;
    visibilityPlan?: string;
    licenseType?: string;
    licenseInfo?: string;
    language?: string;
    tags?: string[];
}

interface UpdateAdminAssetRequest {
    title?: string;
    description?: string;
    visibilityPlan?: string;
    licenseType?: string;
    licenseInfo?: string;
    language?: string;
    tags?: string[];
}

// Category display names
const CATEGORY_LABELS: Record<string, string> = {
    COUNTDOWN: 'Countdown Videos',
    FILLER: 'Filler Loops',
    EMERGENCY: 'Emergency Slates',
    FESTIVAL: 'Festival Greetings',
    MUSIC: 'Music Videos',
    BACKGROUND: 'Background Videos',
    SLATE: 'Channel Slates',
    BUMPER: 'Bumpers',
    TRANSITION: 'Transitions',
    NEWS: 'News Elements',
    PROMO: 'Promos',
};

const adminAssetRoutes: FastifyPluginAsync = async (app) => {
    // ==========================================
    // ADMIN ROUTES (Create, Update, Publish)
    // ==========================================

    // Create new admin asset
    app.post('/', async (request, reply) => {
        const user = request.user as any;

        // Only admins can create
        if (user.role !== 'ADMIN') {
            return reply.status(403).send({ error: 'Admin access required' });
        }

        const body = request.body as CreateAdminAssetRequest;

        // Validate and probe the media file
        let mediaInfo = null;
        try {
            const { stdout } = await execAsync(
                `ffprobe -v quiet -print_format json -show_format -show_streams "${body.storageKey}"`
            );
            const probeData = JSON.parse(stdout);
            const videoStream = probeData.streams?.find((s: any) => s.codec_type === 'video');

            mediaInfo = {
                duration: Math.round(parseFloat(probeData.format?.duration || '0') * 1000),
                width: videoStream?.width,
                height: videoStream?.height,
                fps: videoStream?.r_frame_rate ? eval(videoStream.r_frame_rate) : null,
                bitrate: parseInt(probeData.format?.bit_rate || '0'),
                codec: videoStream?.codec_name,
            };
        } catch (error) {
            app.log.error(error, 'FFprobe failed for admin asset');
        }

        const asset = await prisma.adminAsset.create({
            data: {
                title: body.title,
                description: body.description,
                category: body.category as any,
                type: body.type as any,
                storageKey: body.storageKey,
                mimeType: body.mimeType,
                size: BigInt(body.size),
                visibilityPlan: (body.visibilityPlan as any) || 'FREE',
                licenseType: (body.licenseType as any) || 'INTERNAL',
                licenseInfo: body.licenseInfo,
                language: body.language,
                tags: body.tags || [],
                duration: mediaInfo?.duration,
                width: mediaInfo?.width,
                height: mediaInfo?.height,
                fps: mediaInfo?.fps,
                bitrate: mediaInfo?.bitrate,
                codec: mediaInfo?.codec,
                status: 'DRAFT',
            },
        });

        app.log.info({ assetId: asset.id }, 'Admin asset created');

        return reply.status(201).send({
            ...asset,
            size: Number(asset.size),
        });
    });

    // Update admin asset metadata
    app.patch('/:id', async (request, reply) => {
        const user = request.user as any;
        if (user.role !== 'ADMIN') {
            return reply.status(403).send({ error: 'Admin access required' });
        }

        const { id } = request.params as { id: string };
        const body = request.body as UpdateAdminAssetRequest;

        const asset = await prisma.adminAsset.update({
            where: { id },
            data: {
                ...(body.title && { title: body.title }),
                ...(body.description !== undefined && { description: body.description }),
                ...(body.visibilityPlan && { visibilityPlan: body.visibilityPlan as any }),
                ...(body.licenseType && { licenseType: body.licenseType as any }),
                ...(body.licenseInfo !== undefined && { licenseInfo: body.licenseInfo }),
                ...(body.language !== undefined && { language: body.language }),
                ...(body.tags && { tags: body.tags }),
            },
        });

        return reply.send({ ...asset, size: Number(asset.size) });
    });

    // Publish an asset
    app.post('/:id/publish', async (request, reply) => {
        const user = request.user as any;
        if (user.role !== 'ADMIN') {
            return reply.status(403).send({ error: 'Admin access required' });
        }

        const { id } = request.params as { id: string };

        const asset = await prisma.adminAsset.update({
            where: { id },
            data: {
                status: 'PUBLISHED',
                publishedAt: new Date(),
            },
        });

        app.log.info({ assetId: id }, 'Admin asset published');

        return reply.send({
            message: 'Asset published',
            status: asset.status,
        });
    });

    // Deprecate an asset
    app.post('/:id/deprecate', async (request, reply) => {
        const user = request.user as any;
        if (user.role !== 'ADMIN') {
            return reply.status(403).send({ error: 'Admin access required' });
        }

        const { id } = request.params as { id: string };

        const asset = await prisma.adminAsset.update({
            where: { id },
            data: {
                status: 'DEPRECATED',
                deprecatedAt: new Date(),
            },
        });

        app.log.info({ assetId: id }, 'Admin asset deprecated');

        return reply.send({
            message: 'Asset deprecated - existing uses will still work',
            status: asset.status,
        });
    });

    // Archive an asset (check usage first)
    app.post('/:id/archive', async (request, reply) => {
        const user = request.user as any;
        if (user.role !== 'ADMIN') {
            return reply.status(403).send({ error: 'Admin access required' });
        }

        const { id } = request.params as { id: string };

        // Check if in use
        const usageCount = await prisma.adminAssetUsage.count({
            where: { adminAssetId: id },
        });

        if (usageCount > 0) {
            return reply.status(400).send({
                error: 'Cannot archive asset in use',
                message: `This asset is used by ${usageCount} channel(s). Deprecate first and wait for channels to switch.`,
                usageCount,
            });
        }

        const asset = await prisma.adminAsset.update({
            where: { id },
            data: { status: 'ARCHIVED' },
        });

        return reply.send({
            message: 'Asset archived',
            status: asset.status,
        });
    });

    // Create new version of an asset
    app.post('/:id/version', async (request, reply) => {
        const user = request.user as any;
        if (user.role !== 'ADMIN') {
            return reply.status(403).send({ error: 'Admin access required' });
        }

        const { id } = request.params as { id: string };
        const body = request.body as { storageKey: string; mimeType: string; size: number };

        // Get original asset
        const original = await prisma.adminAsset.findUnique({ where: { id } });
        if (!original) {
            return reply.status(404).send({ error: 'Asset not found' });
        }

        // Mark old version as not latest
        await prisma.adminAsset.update({
            where: { id },
            data: { latestVersion: false },
        });

        // Create new version
        const newVersion = await prisma.adminAsset.create({
            data: {
                title: original.title,
                description: original.description,
                category: original.category,
                type: original.type,
                storageKey: body.storageKey,
                mimeType: body.mimeType,
                size: BigInt(body.size),
                visibilityPlan: original.visibilityPlan,
                licenseType: original.licenseType,
                licenseInfo: original.licenseInfo,
                language: original.language,
                tags: original.tags,
                version: original.version + 1,
                latestVersion: true,
                parentId: original.parentId || original.id,
                status: 'DRAFT',
            },
        });

        app.log.info({ originalId: id, newId: newVersion.id, version: newVersion.version }, 'New version created');

        return reply.status(201).send({
            message: `Version ${newVersion.version} created`,
            asset: { ...newVersion, size: Number(newVersion.size) },
        });
    });

    // Get usage statistics for an asset
    app.get('/:id/usage', async (request, reply) => {
        const user = request.user as any;
        if (user.role !== 'ADMIN') {
            return reply.status(403).send({ error: 'Admin access required' });
        }

        const { id } = request.params as { id: string };

        const usages = await prisma.adminAssetUsage.findMany({
            where: { adminAssetId: id },
            orderBy: { lastUsedAt: 'desc' },
        });

        const stats = {
            totalChannels: usages.length,
            totalUses: usages.reduce((sum, u) => sum + u.useCount, 0),
            lastUsed: usages[0]?.lastUsedAt || null,
            byType: usages.reduce((acc, u) => {
                acc[u.usageType] = (acc[u.usageType] || 0) + 1;
                return acc;
            }, {} as Record<string, number>),
        };

        return reply.send({ stats, usages });
    });

    // ==========================================
    // CLIENT ROUTES (Browse, Preview, Use)
    // ==========================================

    // List admin assets (client browse)
    app.get('/', async (request, reply) => {
        const user = request.user as any;
        const { category, type, search, limit = 50, offset = 0 } = request.query as Partial<{
            category: string;
            type: string;
            search: string;
            limit: number;
            offset: number;
        }>;

        // Determine what plans user can access
        const org = await prisma.organization.findUnique({
            where: { id: user.organizationId },
            select: { plan: true },
        });

        const planHierarchy = ['FREE', 'STARTER', 'PRO', 'BUSINESS', 'ENTERPRISE'];
        const userPlanIndex = planHierarchy.indexOf(org?.plan || 'FREE');
        const accessiblePlans = planHierarchy.slice(0, userPlanIndex + 1);

        // Build query
        const where: any = {
            status: 'PUBLISHED',
            latestVersion: true,
            visibilityPlan: { in: accessiblePlans },
        };

        if (category) where.category = category;
        if (type) where.type = type;
        if (search) {
            where.OR = [
                { title: { contains: search, mode: 'insensitive' } },
                { description: { contains: search, mode: 'insensitive' } },
                { tags: { has: search } },
            ];
        }

        const [assets, total] = await Promise.all([
            prisma.adminAsset.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                take: limit,
                skip: offset,
                select: {
                    id: true,
                    title: true,
                    description: true,
                    category: true,
                    type: true,
                    duration: true,
                    width: true,
                    height: true,
                    thumbnailUrl: true,
                    visibilityPlan: true,
                    licenseType: true,
                    tags: true,
                    createdAt: true,
                },
            }),
            prisma.adminAsset.count({ where }),
        ]);

        return reply.send({
            assets,
            pagination: { total, limit, offset },
            categories: Object.entries(CATEGORY_LABELS).map(([key, label]) => ({ key, label })),
        });
    });

    // Get single asset details
    app.get('/:id', async (request, reply) => {
        const { id } = request.params as { id: string };

        const asset = await prisma.adminAsset.findUnique({
            where: { id },
            include: {
                versions: {
                    select: { id: true, version: true, createdAt: true, latestVersion: true },
                    orderBy: { version: 'desc' },
                },
            },
        });

        if (!asset) {
            return reply.status(404).send({ error: 'Asset not found' });
        }

        return reply.send({
            ...asset,
            size: Number(asset.size),
            categoryLabel: CATEGORY_LABELS[asset.category] || asset.category,
        });
    });

    // Get preview URL (no download)
    app.get('/:id/preview', async (request, reply) => {
        const { id } = request.params as { id: string };

        const asset = await prisma.adminAsset.findUnique({
            where: { id },
            select: { storageKey: true, status: true },
        });

        if (!asset || asset.status !== 'PUBLISHED') {
            return reply.status(404).send({ error: 'Asset not available for preview' });
        }

        // Generate signed preview URL (would integrate with MinIO)
        // For now, return the storage key
        return reply.send({
            previewUrl: `/storage/preview/${asset.storageKey}`,
            downloadAllowed: false,
        });
    });

    // Record usage when client adds asset to schedule
    app.post('/:id/use', async (request, reply) => {
        const user = request.user as any;
        const { id } = request.params as { id: string };
        const { channelId, usageType } = request.body as { channelId: string; usageType: string };

        // Verify asset exists and is published
        const asset = await prisma.adminAsset.findUnique({ where: { id } });
        if (!asset || asset.status !== 'PUBLISHED') {
            return reply.status(404).send({ error: 'Asset not available' });
        }

        // Upsert usage record
        await prisma.adminAssetUsage.upsert({
            where: {
                adminAssetId_channelId_usageType: {
                    adminAssetId: id,
                    channelId,
                    usageType: usageType as any,
                },
            },
            create: {
                adminAssetId: id,
                channelId,
                usageType: usageType as any,
            },
            update: {
                lastUsedAt: new Date(),
                useCount: { increment: 1 },
            },
        });

        return reply.send({ recorded: true });
    });

    // Get categories with counts
    app.get('/meta/categories', async (request, reply) => {
        const counts = await prisma.adminAsset.groupBy({
            by: ['category'],
            where: { status: 'PUBLISHED', latestVersion: true },
            _count: true,
        });

        const categories = Object.entries(CATEGORY_LABELS).map(([key, label]) => ({
            key,
            label,
            count: counts.find(c => c.category === key)?._count || 0,
        }));

        return reply.send({ categories });
    });
};

export default adminAssetRoutes;
