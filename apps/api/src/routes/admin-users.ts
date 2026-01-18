// Admin Users Routes - List and manage users
// Admin-only access

import { FastifyPluginAsync } from 'fastify';
import prisma from '../lib/prisma.js';

const adminUsersRoutes: FastifyPluginAsync = async (app) => {
    // Auth + Admin check middleware
    app.addHook('preHandler', async (request, reply) => {
        try {
            await request.jwtVerify();
            const { userId } = request.user as { userId: string };

            const user = await prisma.user.findUnique({
                where: { id: userId },
                select: { role: true },
            });

            if (user?.role !== 'ADMIN') {
                return reply.status(403).send({ error: 'Admin access required' });
            }
        } catch (error) {
            return reply.status(401).send({ error: 'Unauthorized' });
        }
    });

    // List all users (admin only)
    app.get('/', async (request, reply) => {
        const query = request.query as {
            search?: string;
            role?: string;
            page?: string;
            limit?: string;
        };

        const page = parseInt(query.page || '1', 10);
        const limit = Math.min(parseInt(query.limit || '50', 10), 100);
        const skip = (page - 1) * limit;

        const where: any = {};

        if (query.search) {
            where.OR = [
                { email: { contains: query.search, mode: 'insensitive' } },
                { name: { contains: query.search, mode: 'insensitive' } },
            ];
        }

        if (query.role) {
            where.role = query.role;
        }

        const [users, total] = await Promise.all([
            prisma.user.findMany({
                where,
                select: {
                    id: true,
                    email: true,
                    name: true,
                    role: true,
                    emailVerified: true,
                    createdAt: true,
                    lastLoginAt: true,
                    organization: {
                        select: {
                            id: true,
                            name: true,
                            plan: true,
                        },
                    },
                    _count: {
                        select: {
                            channels: true,
                        },
                    },
                },
                orderBy: { createdAt: 'desc' },
                skip,
                take: limit,
            }),
            prisma.user.count({ where }),
        ]);

        return reply.send({
            users: users.map(u => ({
                ...u,
                channelCount: u._count.channels,
                _count: undefined,
            })),
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
            },
        });
    });

    // Get user stats
    app.get('/stats', async (request, reply) => {
        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

        const [totalUsers, activeUsers, newUsers, byRole] = await Promise.all([
            prisma.user.count(),
            prisma.user.count({
                where: { lastLoginAt: { gte: thirtyDaysAgo } },
            }),
            prisma.user.count({
                where: { createdAt: { gte: thirtyDaysAgo } },
            }),
            prisma.user.groupBy({
                by: ['role'],
                _count: true,
            }),
        ]);

        return reply.send({
            total: totalUsers,
            active: activeUsers,
            newLast30Days: newUsers,
            byRole: byRole.reduce((acc, item) => {
                acc[item.role] = item._count;
                return acc;
            }, {} as Record<string, number>),
        });
    });

    // Get single user details (admin only)
    app.get('/:id', async (request, reply) => {
        const { id } = request.params as { id: string };

        const user = await prisma.user.findUnique({
            where: { id },
            select: {
                id: true,
                email: true,
                name: true,
                phone: true,
                role: true,
                emailVerified: true,
                createdAt: true,
                lastLoginAt: true,
                organization: {
                    select: {
                        id: true,
                        name: true,
                        slug: true,
                        plan: true,
                        maxChannels: true,
                        maxStorage: true,
                        storageUsed: true,
                    },
                },
                channels: {
                    select: {
                        id: true,
                        name: true,
                        status: true,
                    },
                    take: 10,
                },
                _count: {
                    select: {
                        channels: true,
                        sessions: true,
                    },
                },
            },
        });

        if (!user) {
            return reply.status(404).send({ error: 'User not found' });
        }

        return reply.send({ user });
    });

    // Update user role (admin only)
    app.patch('/:id/role', async (request, reply) => {
        const { id } = request.params as { id: string };
        const { role } = request.body as { role: 'USER' | 'ADMIN' };

        if (!['USER', 'ADMIN'].includes(role)) {
            return reply.status(400).send({ error: 'Invalid role' });
        }

        const user = await prisma.user.update({
            where: { id },
            data: { role },
            select: {
                id: true,
                email: true,
                name: true,
                role: true,
            },
        });

        return reply.send({ user });
    });
};

export default adminUsersRoutes;
