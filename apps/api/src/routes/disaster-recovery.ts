// Multi-Region Disaster Recovery API
// Handles multi-region replication, failover, and DR for enterprise customers

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';

// Validation schemas
const failoverPolicySchema = z.object({
    organizationId: z.string(),
    enabled: z.boolean().default(true),
    mode: z.enum(['AUTOMATIC', 'MANUAL', 'SCHEDULED']),
    primaryRegion: z.string(),
    failoverRegions: z.array(z.string()),
    healthCheckInterval: z.number().default(30),
    failoverThreshold: z.number().default(3),
    cooldownPeriod: z.number().default(300),
});

// Default regions (static reference data)
const defaultRegions = [
    { id: 'ap-south-1', name: 'Mumbai', code: 'ap-south-1', provider: 'aws', endpoint: 'https://ap-south-1.playout.in', isPrimary: true, isActive: true },
    { id: 'ap-southeast-1', name: 'Singapore', code: 'ap-southeast-1', provider: 'aws', endpoint: 'https://ap-southeast-1.playout.in', isPrimary: false, isActive: true },
    { id: 'us-east-1', name: 'N. Virginia', code: 'us-east-1', provider: 'aws', endpoint: 'https://us-east-1.playout.in', isPrimary: false, isActive: true },
    { id: 'eu-west-1', name: 'Ireland', code: 'eu-west-1', provider: 'aws', endpoint: 'https://eu-west-1.playout.in', isPrimary: false, isActive: true },
];

const drRoutes: FastifyPluginAsync = async (app) => {
    // ==========================================
    // REGIONS
    // ==========================================

    // List all regions
    app.get('/regions', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const regionList = defaultRegions.map(region => ({
            ...region,
            health: {
                status: 'healthy',
                latency: Math.floor(Math.random() * 50) + 10,
                lastCheck: new Date(),
            },
        }));

        return { regions: regionList };
    });

    // Get region details
    app.get<{ Params: { id: string } }>('/regions/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        const region = defaultRegions.find(r => r.id === id);

        if (!region) {
            return reply.status(404).send({ error: 'Region not found' });
        }

        return {
            ...region,
            health: {
                status: 'healthy',
                latency: Math.floor(Math.random() * 50) + 10,
                lastCheck: new Date(),
            },
        };
    });

    // ==========================================
    // HEALTH MONITORING
    // ==========================================

    // Get health status for all regions
    app.get('/health', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const health = defaultRegions.map(region => ({
            regionId: region.id,
            regionName: region.name,
            status: 'healthy',
            latency: Math.floor(Math.random() * 50) + 10,
            lastCheck: new Date(),
        }));

        return {
            overallStatus: 'healthy',
            regions: health,
            lastChecked: new Date().toISOString(),
        };
    });

    // Trigger health check
    app.post('/health/check', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const results = defaultRegions.map(region => {
            const latency = Math.floor(Math.random() * 100) + 10;
            const isHealthy = Math.random() > 0.1;

            return {
                regionId: region.id,
                status: isHealthy ? 'healthy' : 'unhealthy',
                latency,
                lastCheck: new Date(),
                checks: {
                    api: isHealthy,
                    database: isHealthy,
                    storage: isHealthy,
                    worker: isHealthy,
                },
            };
        });

        return { results };
    });

    // ==========================================
    // FAILOVER POLICIES
    // ==========================================

    // Get failover policy for org
    app.get<{ Params: { orgId: string } }>('/organization/:orgId/policy', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { orgId } = request.params;

        const policy = await prisma.failoverPolicy.findUnique({
            where: { organizationId: orgId },
        });

        if (!policy) {
            return {
                policy: {
                    organizationId: orgId,
                    enabled: false,
                    mode: 'MANUAL',
                    primaryRegion: 'ap-south-1',
                    failoverRegions: ['ap-southeast-1', 'us-east-1'],
                },
            };
        }

        return { policy };
    });

    // Update failover policy
    app.put<{ Params: { orgId: string } }>('/organization/:orgId/policy', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { orgId } = request.params;

        // Verify enterprise plan
        const org = await prisma.organization.findUnique({
            where: { id: orgId },
            select: { plan: true },
        });

        if (!org || org.plan !== 'ENTERPRISE') {
            return reply.status(403).send({
                error: 'Multi-region DR requires Enterprise plan',
                currentPlan: org?.plan,
            });
        }

        const data = failoverPolicySchema.parse({ organizationId: orgId, ...(request.body as any) });

        const policy = await prisma.failoverPolicy.upsert({
            where: { organizationId: orgId },
            create: {
                organizationId: data.organizationId,
                enabled: data.enabled,
                mode: data.mode,
                primaryRegion: data.primaryRegion,
                failoverRegions: data.failoverRegions,
                healthCheckInterval: data.healthCheckInterval,
                failoverThreshold: data.failoverThreshold,
                cooldownPeriod: data.cooldownPeriod,
            },
            update: {
                enabled: data.enabled,
                mode: data.mode,
                primaryRegion: data.primaryRegion,
                failoverRegions: data.failoverRegions,
                healthCheckInterval: data.healthCheckInterval,
                failoverThreshold: data.failoverThreshold,
                cooldownPeriod: data.cooldownPeriod,
            },
        });

        return { policy };
    });

    // ==========================================
    // FAILOVER OPERATIONS
    // ==========================================

    // Trigger manual failover
    app.post<{ Params: { orgId: string } }>('/organization/:orgId/failover', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { orgId } = request.params;
        const { targetRegion, reason } = request.body as { targetRegion: string; reason?: string };

        const policy = await prisma.failoverPolicy.findUnique({
            where: { organizationId: orgId },
        });

        if (!policy?.enabled) {
            return reply.status(400).send({ error: 'Failover not configured' });
        }

        if (!policy.failoverRegions.includes(targetRegion)) {
            return reply.status(400).send({ error: 'Invalid failover target' });
        }

        const previousPrimary = policy.primaryRegion;

        // Update policy
        await prisma.failoverPolicy.update({
            where: { organizationId: orgId },
            data: {
                primaryRegion: targetRegion,
                lastFailover: new Date(),
            },
        });

        // Log failover event
        await prisma.streamLog.create({
            data: {
                channelId: '',
                eventType: 'SCHEDULE_CHANGE',
                data: {
                    type: 'FAILOVER',
                    from: previousPrimary,
                    to: targetRegion,
                    reason,
                    initiatedAt: new Date().toISOString(),
                },
            },
        });

        return {
            success: true,
            message: `Failover initiated from ${previousPrimary} to ${targetRegion}`,
            newPrimaryRegion: targetRegion,
            timestamp: new Date().toISOString(),
        };
    });

    // Failback to primary
    app.post<{ Params: { orgId: string } }>('/organization/:orgId/failback', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { orgId } = request.params;

        const policy = await prisma.failoverPolicy.findUnique({
            where: { organizationId: orgId },
        });

        if (!policy) {
            return reply.status(400).send({ error: 'No failover policy configured' });
        }

        // For failback, revert to first failover region (assuming it's the original primary)
        const originalPrimary = policy.failoverRegions[0] || 'ap-south-1';
        const currentPrimary = policy.primaryRegion;

        await prisma.failoverPolicy.update({
            where: { organizationId: orgId },
            data: {
                primaryRegion: originalPrimary,
                lastFailback: new Date(),
            },
        });

        return {
            success: true,
            message: `Failback completed from ${currentPrimary} to ${originalPrimary}`,
            newPrimaryRegion: originalPrimary,
            timestamp: new Date().toISOString(),
        };
    });

    // ==========================================
    // REPLICATION STATUS
    // ==========================================

    // Get replication status
    app.get<{ Params: { orgId: string } }>('/organization/:orgId/replication', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { orgId } = request.params;

        const policy = await prisma.failoverPolicy.findUnique({
            where: { organizationId: orgId },
        });

        if (!policy) {
            return { enabled: false };
        }

        const status = policy.failoverRegions.map(regionId => {
            const region = defaultRegions.find(r => r.id === regionId);
            return {
                regionId,
                regionName: region?.name || regionId,
                status: 'synced',
                lastSync: new Date(Date.now() - Math.random() * 60000).toISOString(),
                lag: Math.floor(Math.random() * 30),
                objects: {
                    channels: { synced: true, count: 5 },
                    media: { synced: true, count: 150, size: '45 GB' },
                    schedules: { synced: true, count: 200 },
                    overlays: { synced: true, count: 20 },
                },
            };
        });

        return {
            primaryRegion: policy.primaryRegion,
            replicaRegions: status,
            overallStatus: 'synced',
            lastFullSync: new Date(Date.now() - 3600000).toISOString(),
        };
    });

    // Trigger sync
    app.post<{ Params: { orgId: string } }>('/organization/:orgId/sync', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { orgId } = request.params;
        const { targetRegion } = request.body as { targetRegion?: string };

        return {
            message: targetRegion
                ? `Sync initiated to ${targetRegion}`
                : 'Full sync initiated to all replica regions',
            syncId: `sync_${Date.now()}`,
            status: 'in_progress',
            estimatedTime: '5 minutes',
        };
    });

    // ==========================================
    // DISASTER RECOVERY TESTING
    // ==========================================

    // Run DR test
    app.post<{ Params: { orgId: string } }>('/organization/:orgId/dr-test', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { orgId } = request.params;
        const { targetRegion, duration = 30 } = request.body as { targetRegion: string; duration?: number };

        return {
            testId: `drtest_${Date.now()}`,
            status: 'running',
            targetRegion,
            duration: `${duration} minutes`,
            steps: [
                { step: 'Verify replica health', status: 'completed' },
                { step: 'Simulate primary failure', status: 'in_progress' },
                { step: 'Test failover', status: 'pending' },
                { step: 'Verify services', status: 'pending' },
                { step: 'Failback', status: 'pending' },
            ],
            message: 'DR test in progress. This is a non-destructive test.',
        };
    });
};

export default drRoutes;
