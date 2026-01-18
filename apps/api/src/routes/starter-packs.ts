// Channel Starter Packs
// Pre-built channel setups for quick onboarding

import { FastifyPluginAsync } from 'fastify';
import prisma from '../lib/prisma.js';

interface StarterPack {
    id: string;
    name: string;
    description: string;
    icon: string;
    category: string;
    includes: {
        adminAssets: { category: string; count: number }[];
        overlays: string[];
        schedule: string;
    };
    settings: {
        resolution: string;
        fps: number;
        bitrate: string;
    };
    forPlans: string[];
}

// Pre-defined starter packs
const STARTER_PACKS: StarterPack[] = [
    {
        id: 'news-24x7',
        name: 'News Channel',
        description: 'Breaking news, tickers, and professional news looks',
        icon: '📰',
        category: 'NEWS',
        includes: {
            adminAssets: [
                { category: 'SLATE', count: 2 },
                { category: 'BUMPER', count: 4 },
                { category: 'COUNTDOWN', count: 1 },
                { category: 'EMERGENCY', count: 2 },
            ],
            overlays: ['logo', 'ticker', 'lower_third', 'clock'],
            schedule: '24x7_loop',
        },
        settings: {
            resolution: '1920x1080',
            fps: 30,
            bitrate: '4000k',
        },
        forPlans: ['FREE', 'STARTER', 'PRO', 'BUSINESS', 'ENTERPRISE'],
    },
    {
        id: 'religious-channel',
        name: 'Religious Channel',
        description: 'Spiritual content with prayer times and ceremony slots',
        icon: '🙏',
        category: 'RELIGIOUS',
        includes: {
            adminAssets: [
                { category: 'FILLER', count: 5 },
                { category: 'FESTIVAL', count: 8 },
                { category: 'BACKGROUND', count: 3 },
                { category: 'SLATE', count: 2 },
            ],
            overlays: ['logo', 'text'],
            schedule: 'daily_prayers',
        },
        settings: {
            resolution: '1920x1080',
            fps: 25,
            bitrate: '3000k',
        },
        forPlans: ['FREE', 'STARTER', 'PRO', 'BUSINESS', 'ENTERPRISE'],
    },
    {
        id: 'music-channel',
        name: 'Music Channel',
        description: 'Non-stop music with visualizers and now-playing info',
        icon: '🎵',
        category: 'MUSIC',
        includes: {
            adminAssets: [
                { category: 'MUSIC', count: 10 },
                { category: 'FILLER', count: 3 },
                { category: 'TRANSITION', count: 5 },
                { category: 'BUMPER', count: 4 },
            ],
            overlays: ['logo', 'ticker'],
            schedule: 'shuffle_loop',
        },
        settings: {
            resolution: '1920x1080',
            fps: 30,
            bitrate: '3500k',
        },
        forPlans: ['STARTER', 'PRO', 'BUSINESS', 'ENTERPRISE'],
    },
    {
        id: 'kids-channel',
        name: 'Kids Channel',
        description: 'Fun, colorful setup with safe content blocks',
        icon: '🧸',
        category: 'KIDS',
        includes: {
            adminAssets: [
                { category: 'FILLER', count: 8 },
                { category: 'COUNTDOWN', count: 2 },
                { category: 'BUMPER', count: 6 },
            ],
            overlays: ['logo'],
            schedule: 'time_blocks',
        },
        settings: {
            resolution: '1920x1080',
            fps: 30,
            bitrate: '3000k',
        },
        forPlans: ['PRO', 'BUSINESS', 'ENTERPRISE'],
    },
    {
        id: 'sports-channel',
        name: 'Sports Channel',
        description: 'High-quality sports with live score integration ready',
        icon: '⚽',
        category: 'SPORTS',
        includes: {
            adminAssets: [
                { category: 'TRANSITION', count: 5 },
                { category: 'BUMPER', count: 4 },
                { category: 'SLATE', count: 2 },
                { category: 'NEWS', count: 3 },
            ],
            overlays: ['logo', 'ticker', 'lower_third'],
            schedule: 'event_based',
        },
        settings: {
            resolution: '1920x1080',
            fps: 50,
            bitrate: '6000k',
        },
        forPlans: ['PRO', 'BUSINESS', 'ENTERPRISE'],
    },
    {
        id: 'free-starter',
        name: 'Free Starter',
        description: 'Basic channel with PLayout branding - completely free',
        icon: '🆓',
        category: 'FREE',
        includes: {
            adminAssets: [
                { category: 'FILLER', count: 5 },
                { category: 'SLATE', count: 1 },
            ],
            overlays: ['watermark'],
            schedule: 'simple_loop',
        },
        settings: {
            resolution: '1280x720',
            fps: 25,
            bitrate: '2000k',
        },
        forPlans: ['FREE'],
    },
];

const starterPackRoutes: FastifyPluginAsync = async (app) => {
    // List available starter packs
    app.get('/', async (request, reply) => {
        const user = request.user as any;

        // Get user's plan
        const org = await prisma.organization.findUnique({
            where: { id: user.organizationId },
            select: { plan: true },
        });

        const userPlan = org?.plan || 'FREE';

        // Filter packs by plan access
        const availablePacks = STARTER_PACKS.filter(pack =>
            pack.forPlans.includes(userPlan)
        );

        const allPacks = STARTER_PACKS.map(pack => ({
            ...pack,
            available: pack.forPlans.includes(userPlan),
            requiredPlan: pack.forPlans[0],
        }));

        return reply.send({
            packs: allPacks,
            availableCount: availablePacks.length,
            userPlan,
        });
    });

    // Get starter pack details
    app.get('/:id', async (request, reply) => {
        const { id } = request.params as { id: string };

        const pack = STARTER_PACKS.find(p => p.id === id);
        if (!pack) {
            return reply.status(404).send({ error: 'Starter pack not found' });
        }

        // Get actual admin assets for this pack
        const assetCategories = pack.includes.adminAssets.map(a => a.category);
        const assets = await prisma.adminAsset.findMany({
            where: {
                category: { in: assetCategories as any },
                status: 'PUBLISHED',
                latestVersion: true,
            },
            select: {
                id: true,
                title: true,
                category: true,
                thumbnailUrl: true,
                duration: true,
            },
            take: 20,
        });

        return reply.send({
            pack,
            previewAssets: assets,
        });
    });

    // Apply starter pack to create a new channel
    app.post('/:id/apply', async (request, reply) => {
        const user = request.user as any;
        const { id } = request.params as { id: string };
        const { channelName } = request.body as { channelName: string };

        const pack = STARTER_PACKS.find(p => p.id === id);
        if (!pack) {
            return reply.status(404).send({ error: 'Starter pack not found' });
        }

        // Check plan access
        const org = await prisma.organization.findUnique({
            where: { id: user.organizationId },
            select: { plan: true, maxChannels: true },
        });

        if (!pack.forPlans.includes(org?.plan || 'FREE')) {
            return reply.status(403).send({
                error: 'Upgrade required',
                message: `This starter pack requires ${pack.forPlans[0]} plan or higher`,
            });
        }

        // Check channel limit
        const channelCount = await prisma.channel.count({
            where: { organizationId: user.organizationId },
        });

        if (channelCount >= (org?.maxChannels || 1)) {
            return reply.status(400).send({
                error: 'Channel limit reached',
                message: 'Upgrade your plan to create more channels',
            });
        }

        // Create the channel
        const channel = await prisma.channel.create({
            data: {
                organizationId: user.organizationId,
                name: channelName,
                slug: channelName.toLowerCase().replace(/\s+/g, '-'),
                settings: {
                    starterPack: pack.id,
                    resolution: pack.settings.resolution,
                    fps: pack.settings.fps,
                    bitrate: pack.settings.bitrate,
                },
                status: 'IDLE',
            },
        });

        // Get admin assets for this pack
        const assetCategories = pack.includes.adminAssets.map(a => a.category);
        const assets = await prisma.adminAsset.findMany({
            where: {
                category: { in: assetCategories as any },
                status: 'PUBLISHED',
                latestVersion: true,
            },
            take: 20,
        });

        // Set fallback asset (emergency slate)
        const emergencyAsset = assets.find(a => a.category === 'EMERGENCY' || a.category === 'SLATE');
        if (emergencyAsset) {
            // Record usage
            await prisma.adminAssetUsage.create({
                data: {
                    adminAssetId: emergencyAsset.id,
                    channelId: channel.id,
                    usageType: 'EMERGENCY_SLATE',
                },
            });
        }

        // Create default overlays based on pack
        for (const overlayType of pack.includes.overlays) {
            await prisma.overlay.create({
                data: {
                    channelId: channel.id,
                    name: `Default ${overlayType}`,
                    type: overlayType.toUpperCase() as any,
                    content: {},
                    isActive: overlayType === 'logo',
                },
            });
        }

        app.log.info({ channelId: channel.id, pack: pack.id }, 'Channel created from starter pack');

        return reply.status(201).send({
            message: `Channel "${channelName}" created with ${pack.name} starter pack!`,
            channel: {
                id: channel.id,
                name: channel.name,
                slug: channel.slug,
            },
            nextSteps: [
                'Upload your logo',
                'Add your content to the schedule',
                'Start streaming!',
            ],
        });
    });
};

export default starterPackRoutes;
