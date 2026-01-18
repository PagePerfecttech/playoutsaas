// Storage & Quotas API
// Handles storage limits, usage tracking, and quota management

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';

// Plan storage limits (in bytes)
const PLAN_LIMITS = {
    FREE: {
        storage: 5 * 1024 * 1024 * 1024, // 5 GB
        channels: 1,
        viewers: 100,
        bandwidth: 50 * 1024 * 1024 * 1024, // 50 GB/month
    },
    STARTER: {
        storage: 25 * 1024 * 1024 * 1024, // 25 GB
        channels: 2,
        viewers: 500,
        bandwidth: 200 * 1024 * 1024 * 1024,
    },
    PRO: {
        storage: 100 * 1024 * 1024 * 1024, // 100 GB
        channels: 5,
        viewers: 2000,
        bandwidth: 500 * 1024 * 1024 * 1024,
    },
    BUSINESS: {
        storage: 500 * 1024 * 1024 * 1024, // 500 GB
        channels: 20,
        viewers: 10000,
        bandwidth: 2 * 1024 * 1024 * 1024 * 1024, // 2 TB
    },
    ENTERPRISE: {
        storage: -1, // unlimited
        channels: -1,
        viewers: -1,
        bandwidth: -1,
    },
};

const storageRoutes: FastifyPluginAsync = async (app) => {
    // ==========================================
    // USAGE OVERVIEW
    // ==========================================

    // Get organization storage usage
    app.get<{ Params: { orgId: string } }>('/organization/:orgId/usage', async (request, reply) => {
        const { orgId } = request.params;

        const org = await prisma.organization.findUnique({
            where: { id: orgId },
            select: {
                id: true,
                name: true,
                plan: true,
                maxStorage: true,
                storageUsed: true,
                maxChannels: true,
                maxViewers: true,
                _count: {
                    select: {
                        channels: true,
                        mediaAssets: true,
                    },
                },
            },
        });

        if (!org) {
            return reply.status(404).send({ error: 'Organization not found' });
        }

        const limits = PLAN_LIMITS[org.plan as keyof typeof PLAN_LIMITS] || PLAN_LIMITS.FREE;

        return {
            organization: {
                id: org.id,
                name: org.name,
                plan: org.plan,
            },
            storage: {
                used: Number(org.storageUsed),
                limit: Number(org.maxStorage),
                percentage: limits.storage === -1 ? 0 : (Number(org.storageUsed) / Number(org.maxStorage)) * 100,
                unlimited: limits.storage === -1,
            },
            channels: {
                used: org._count.channels,
                limit: org.maxChannels,
                percentage: limits.channels === -1 ? 0 : (org._count.channels / org.maxChannels) * 100,
                unlimited: limits.channels === -1,
            },
            assets: {
                count: org._count.mediaAssets,
            },
            viewers: {
                limit: org.maxViewers,
                unlimited: limits.viewers === -1,
            },
        };
    });

    // Get detailed storage breakdown
    app.get<{ Params: { orgId: string } }>('/organization/:orgId/breakdown', async (request, reply) => {
        const { orgId } = request.params;

        // Get storage by media type
        const assetsByType = await prisma.mediaAsset.groupBy({
            by: ['type'],
            where: { organizationId: orgId },
            _sum: { size: true },
            _count: true,
        });

        // Get largest assets
        const largestAssets = await prisma.mediaAsset.findMany({
            where: { organizationId: orgId },
            select: {
                id: true,
                name: true,
                size: true,
                type: true,
                createdAt: true,
            },
            orderBy: { size: 'desc' },
            take: 10,
        });

        // Get recent uploads
        const recentUploads = await prisma.mediaAsset.findMany({
            where: { organizationId: orgId },
            select: {
                id: true,
                name: true,
                size: true,
                createdAt: true,
            },
            orderBy: { createdAt: 'desc' },
            take: 10,
        });

        return {
            byType: assetsByType.map(t => ({
                type: t.type,
                size: Number(t._sum.size || 0),
                count: t._count,
                percentage: 0, // calculated on frontend
            })),
            largestAssets: largestAssets.map(a => ({
                ...a,
                size: Number(a.size),
            })),
            recentUploads: recentUploads.map(a => ({
                ...a,
                size: Number(a.size),
            })),
        };
    });

    // ==========================================
    // QUOTA MANAGEMENT
    // ==========================================

    // Check if action is allowed before upload
    app.post('/check-quota', async (request, reply) => {
        const { organizationId, fileSize, action } = request.body as {
            organizationId: string;
            fileSize: number;
            action: 'upload' | 'create_channel';
        };

        const org = await prisma.organization.findUnique({
            where: { id: organizationId },
            select: {
                plan: true,
                maxStorage: true,
                storageUsed: true,
                maxChannels: true,
                _count: { select: { channels: true } },
            },
        });

        if (!org) {
            return reply.status(404).send({ error: 'Organization not found' });
        }

        const limits = PLAN_LIMITS[org.plan as keyof typeof PLAN_LIMITS] || PLAN_LIMITS.FREE;

        if (action === 'upload') {
            const currentUsage = Number(org.storageUsed);
            const maxStorage = Number(org.maxStorage);
            const newUsage = currentUsage + fileSize;
            const allowed = limits.storage === -1 || newUsage <= maxStorage;

            return {
                allowed,
                currentUsage,
                limit: maxStorage,
                requestedSize: fileSize,
                newUsage,
                message: allowed ? 'Upload allowed' : 'Storage quota exceeded',
                upgradeRequired: !allowed,
            };
        }

        if (action === 'create_channel') {
            const allowed = limits.channels === -1 || org._count.channels < org.maxChannels;

            return {
                allowed,
                currentCount: org._count.channels,
                limit: org.maxChannels,
                message: allowed ? 'Channel creation allowed' : 'Channel limit reached',
                upgradeRequired: !allowed,
            };
        }

        return { allowed: true };
    });

    // Update storage usage after upload
    app.post('/update-usage', async (request, reply) => {
        const { organizationId, delta } = request.body as {
            organizationId: string;
            delta: number; // positive for add, negative for delete
        };

        const org = await prisma.organization.update({
            where: { id: organizationId },
            data: {
                storageUsed: {
                    increment: delta,
                },
            },
            select: {
                id: true,
                storageUsed: true,
                maxStorage: true,
            },
        });

        return {
            storageUsed: Number(org.storageUsed),
            maxStorage: Number(org.maxStorage),
        };
    });

    // ==========================================
    // PLAN LIMITS
    // ==========================================

    app.get('/plans', async () => {
        return {
            plans: [
                {
                    id: 'FREE',
                    name: 'Free',
                    price: 0,
                    currency: 'INR',
                    features: {
                        storage: '5 GB',
                        channels: 1,
                        viewers: 100,
                        bandwidth: '50 GB/month',
                        overlays: false,
                        scte35: false,
                        analytics: 'Basic',
                        support: 'Community',
                    },
                },
                {
                    id: 'STARTER',
                    name: 'Starter',
                    price: 999,
                    currency: 'INR',
                    features: {
                        storage: '25 GB',
                        channels: 2,
                        viewers: 500,
                        bandwidth: '200 GB/month',
                        overlays: true,
                        scte35: false,
                        analytics: 'Basic',
                        support: 'Email',
                    },
                },
                {
                    id: 'PRO',
                    name: 'Pro',
                    price: 4999,
                    currency: 'INR',
                    popular: true,
                    features: {
                        storage: '100 GB',
                        channels: 5,
                        viewers: 2000,
                        bandwidth: '500 GB/month',
                        overlays: true,
                        scte35: true,
                        analytics: 'Advanced',
                        support: 'Priority',
                    },
                },
                {
                    id: 'BUSINESS',
                    name: 'Business',
                    price: 14999,
                    currency: 'INR',
                    features: {
                        storage: '500 GB',
                        channels: 20,
                        viewers: 10000,
                        bandwidth: '2 TB/month',
                        overlays: true,
                        scte35: true,
                        analytics: 'Enterprise',
                        support: '24/7 Phone',
                    },
                },
                {
                    id: 'ENTERPRISE',
                    name: 'Enterprise',
                    price: -1, // Custom
                    currency: 'INR',
                    features: {
                        storage: 'Unlimited',
                        channels: 'Unlimited',
                        viewers: 'Unlimited',
                        bandwidth: 'Unlimited',
                        overlays: true,
                        scte35: true,
                        ssai: true,
                        sso: true,
                        analytics: 'Custom',
                        support: 'Dedicated',
                    },
                },
            ],
        };
    });

    // ==========================================
    // CLEANUP / HOUSEKEEPING
    // ==========================================

    // Find unused assets
    app.get<{ Params: { orgId: string } }>('/organization/:orgId/unused-assets', async (request, reply) => {
        const { orgId } = request.params;
        const { days = 30 } = request.query as { days?: number };

        const cutoffDate = new Date();
        cutoffDate.setDate(cutoffDate.getDate() - days);

        // Find assets not in any schedule
        const unusedAssets = await prisma.mediaAsset.findMany({
            where: {
                organizationId: orgId,
                createdAt: { lt: cutoffDate },
                scheduleItems: { none: {} },
            },
            select: {
                id: true,
                name: true,
                size: true,
                type: true,
                createdAt: true,
            },
            orderBy: { size: 'desc' },
            take: 50,
        });

        const totalSize = unusedAssets.reduce((sum, a) => sum + Number(a.size), 0);

        return {
            assets: unusedAssets.map(a => ({ ...a, size: Number(a.size) })),
            totalCount: unusedAssets.length,
            totalSize,
            message: `Found ${unusedAssets.length} unused assets (${formatBytes(totalSize)}) older than ${days} days`,
        };
    });

    // Bulk delete unused assets
    app.post<{ Params: { orgId: string } }>('/organization/:orgId/cleanup', async (request, reply) => {
        const { orgId } = request.params;
        const { assetIds, dryRun = true } = request.body as { assetIds: string[]; dryRun?: boolean };

        if (dryRun) {
            const assets = await prisma.mediaAsset.findMany({
                where: { id: { in: assetIds }, organizationId: orgId },
                select: { id: true, name: true, size: true },
            });

            return {
                dryRun: true,
                wouldDelete: assets.length,
                totalSize: assets.reduce((sum, a) => sum + Number(a.size), 0),
                assets,
            };
        }

        // Actually delete
        const deleted = await prisma.mediaAsset.deleteMany({
            where: { id: { in: assetIds }, organizationId: orgId },
        });

        return {
            deleted: deleted.count,
            success: true,
        };
    });
};

function formatBytes(bytes: number): string {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

export default storageRoutes;
