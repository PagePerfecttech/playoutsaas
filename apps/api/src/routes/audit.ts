// Audit Logs with Diffs
// Tracks every change with before/after state

import { FastifyPluginAsync } from 'fastify';
import prisma from '../lib/prisma.js';
import { diff as jsonDiff } from 'json-diff';

interface AuditEntry {
    id: string;
    action: string;
    entityType: string;
    entityId: string;
    userId: string;
    previousState: Record<string, unknown> | null;
    newState: Record<string, unknown> | null;
    diff: Record<string, unknown> | null;
    ipAddress: string;
    userAgent: string;
    createdAt: Date;
}

type AuditAction =
    | 'CREATE'
    | 'UPDATE'
    | 'DELETE'
    | 'START'
    | 'STOP'
    | 'SCHEDULE_UPDATE'
    | 'LOGIN'
    | 'LOGOUT';

type EntityType =
    | 'channel'
    | 'media_asset'
    | 'schedule_item'
    | 'user'
    | 'organization'
    | 'webhook';

/**
 * Create an audit log entry
 */
async function createAuditLog(params: {
    action: AuditAction;
    entityType: EntityType;
    entityId: string;
    userId: string;
    previousState?: Record<string, unknown> | null;
    newState?: Record<string, unknown> | null;
    ipAddress?: string;
    userAgent?: string;
}) {
    const {
        action,
        entityType,
        entityId,
        userId,
        previousState = null,
        newState = null,
        ipAddress = '',
        userAgent = '',
    } = params;

    // Calculate diff if both states exist
    let diff: Record<string, unknown> | null = null;
    if (previousState && newState) {
        diff = jsonDiff(previousState, newState) as Record<string, unknown> | null;
    }

    await prisma.auditLog.create({
        data: {
            action,
            entityType,
            entityId,
            userId,
            previousState: previousState as any,
            newState: newState as any,
            diff: diff as any,
            ipAddress,
            userAgent,
        },
    });
}

/**
 * Wrapper to track entity changes
 */
function withAudit<T extends Record<string, unknown>>(
    action: AuditAction,
    entityType: EntityType,
    getContext: () => { userId: string; ipAddress?: string; userAgent?: string }
) {
    return async (
        entityId: string,
        previousState: T | null,
        newState: T | null,
        operation: () => Promise<T>
    ): Promise<T> => {
        const ctx = getContext();
        const result = await operation();

        await createAuditLog({
            action,
            entityType,
            entityId,
            userId: ctx.userId,
            previousState,
            newState: newState || (result as Record<string, unknown>),
            ipAddress: ctx.ipAddress,
            userAgent: ctx.userAgent,
        });

        return result;
    };
}

// Audit log API routes
const auditRoutes: FastifyPluginAsync = async (app) => {
    // Get audit logs (with filters)
    app.get('/', async (request, reply) => {
        const {
            entityType,
            entityId,
            userId,
            action,
            startDate,
            endDate,
            limit = 100,
            offset = 0,
        } = request.query as Partial<{
            entityType: string;
            entityId: string;
            userId: string;
            action: string;
            startDate: string;
            endDate: string;
            limit: number;
            offset: number;
        }>;

        const where: any = {};

        if (entityType) where.entityType = entityType;
        if (entityId) where.entityId = entityId;
        if (userId) where.userId = userId;
        if (action) where.action = action;

        if (startDate || endDate) {
            where.createdAt = {};
            if (startDate) where.createdAt.gte = new Date(startDate);
            if (endDate) where.createdAt.lte = new Date(endDate);
        }

        const [logs, total] = await Promise.all([
            prisma.auditLog.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                take: limit,
                skip: offset,
                include: {
                    user: {
                        select: { id: true, email: true, name: true },
                    },
                },
            }),
            prisma.auditLog.count({ where }),
        ]);

        return reply.send({
            logs,
            pagination: {
                total,
                limit,
                offset,
                hasMore: offset + logs.length < total,
            },
        });
    });

    // Get audit log for a specific entity
    app.get('/entity/:type/:id', async (request, reply) => {
        const { type, id } = request.params as { type: string; id: string };

        const logs = await prisma.auditLog.findMany({
            where: {
                entityType: type,
                entityId: id,
            },
            orderBy: { createdAt: 'desc' },
            take: 50,
            include: {
                user: {
                    select: { id: true, email: true, name: true },
                },
            },
        });

        return reply.send({ logs });
    });

    // Get a single audit log with full diff
    app.get('/:id', async (request, reply) => {
        const { id } = request.params as { id: string };

        const log = await prisma.auditLog.findUnique({
            where: { id },
            include: {
                user: {
                    select: { id: true, email: true, name: true },
                },
            },
        });

        if (!log) {
            return reply.status(404).send({ error: 'Audit log not found' });
        }

        return reply.send({ log });
    });

    // Get entity history (timeline of changes)
    app.get('/history/:type/:id', async (request, reply) => {
        const { type, id } = request.params as { type: string; id: string };

        const logs = await prisma.auditLog.findMany({
            where: {
                entityType: type,
                entityId: id,
            },
            orderBy: { createdAt: 'asc' },
            select: {
                id: true,
                action: true,
                createdAt: true,
                diff: true,
                user: {
                    select: { name: true, email: true },
                },
            },
        });

        // Build timeline
        const timeline = logs.map((log, index) => ({
            id: log.id,
            action: log.action,
            timestamp: log.createdAt,
            user: log.user?.name || log.user?.email || 'System',
            changes: summarizeDiff(log.diff as Record<string, unknown>),
            isLatest: index === logs.length - 1,
        }));

        return reply.send({ timeline });
    });

    // Get audit statistics
    app.get('/stats', async (request, reply) => {
        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

        const [totalLogs, recentLogs, actionBreakdown] = await Promise.all([
            prisma.auditLog.count(),
            prisma.auditLog.count({
                where: { createdAt: { gte: thirtyDaysAgo } },
            }),
            prisma.auditLog.groupBy({
                by: ['action'],
                _count: true,
                where: { createdAt: { gte: thirtyDaysAgo } },
            }),
        ]);

        return reply.send({
            total: totalLogs,
            last30Days: recentLogs,
            byAction: actionBreakdown.reduce((acc, item) => {
                acc[item.action] = item._count;
                return acc;
            }, {} as Record<string, number>),
        });
    });
};

/**
 * Summarize a JSON diff for display
 */
function summarizeDiff(diff: Record<string, unknown> | null): string[] {
    if (!diff) return [];

    const changes: string[] = [];

    for (const [key, value] of Object.entries(diff)) {
        if (key === '__old' || key === '__new') continue;

        if (typeof value === 'object' && value !== null) {
            const v = value as Record<string, unknown>;
            if ('__old' in v && '__new' in v) {
                changes.push(`${key}: "${v.__old}" → "${v.__new}"`);
            } else if ('__new' in v) {
                changes.push(`${key}: added`);
            } else if ('__old' in v) {
                changes.push(`${key}: removed`);
            }
        }
    }

    return changes;
}

export default auditRoutes;
export { createAuditLog, withAudit };
