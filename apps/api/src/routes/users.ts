import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import prisma from '../lib/prisma.js';

// Validation schemas
const updateProfileSchema = z.object({
    name: z.string().min(2).optional(),
    phone: z.string().optional(),
});

const changePasswordSchema = z.object({
    currentPassword: z.string().min(1),
    newPassword: z.string().min(8),
});

const userRoutes: FastifyPluginAsync = async (app) => {
    // Auth middleware
    app.addHook('preHandler', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch (error) {
            return reply.status(401).send({ error: 'Unauthorized' });
        }
    });

    // Get current user profile
    app.get('/profile', async (request, reply) => {
        const { userId } = request.user as { userId: string };

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: {
                id: true,
                email: true,
                name: true,
                phone: true,
                avatar: true,
                role: true,
                emailVerified: true,
                createdAt: true,
                lastLoginAt: true,
                organization: {
                    select: {
                        id: true,
                        name: true,
                        slug: true,
                        logo: true,
                        plan: true,
                        planExpiresAt: true,
                        maxChannels: true,
                        maxViewers: true,
                        maxStorage: true,
                        storageUsed: true,
                        createdAt: true,
                    },
                },
            },
        });

        if (!user) {
            return reply.status(404).send({ error: 'User not found' });
        }

        return reply.send({
            user: {
                ...user,
                organization: user.organization
                    ? {
                        ...user.organization,
                        maxStorage: Number(user.organization.maxStorage),
                        storageUsed: Number(user.organization.storageUsed),
                    }
                    : null,
            },
        });
    });

    // Update profile
    app.patch('/profile', async (request, reply) => {
        try {
            const { userId } = request.user as { userId: string };
            const body = updateProfileSchema.parse(request.body);

            const user = await prisma.user.update({
                where: { id: userId },
                data: {
                    name: body.name,
                    phone: body.phone,
                },
                select: {
                    id: true,
                    email: true,
                    name: true,
                    phone: true,
                    avatar: true,
                    role: true,
                },
            });

            return reply.send({ user });
        } catch (error) {
            if (error instanceof z.ZodError) {
                return reply.status(400).send({ error: 'Validation error', details: error.errors });
            }
            app.log.error(error);
            return reply.status(500).send({ error: 'Internal server error' });
        }
    });

    // Change password
    app.post('/change-password', async (request, reply) => {
        try {
            const { userId } = request.user as { userId: string };
            const body = changePasswordSchema.parse(request.body);

            const user = await prisma.user.findUnique({
                where: { id: userId },
            });

            if (!user) {
                return reply.status(404).send({ error: 'User not found' });
            }

            // Verify current password
            const isValid = await bcrypt.compare(body.currentPassword, user.passwordHash);
            if (!isValid) {
                return reply.status(400).send({ error: 'Current password is incorrect' });
            }

            // Hash new password
            const passwordHash = await bcrypt.hash(body.newPassword, 12);

            await prisma.user.update({
                where: { id: userId },
                data: { passwordHash },
            });

            // Log activity
            await prisma.activityLog.create({
                data: {
                    userId,
                    action: 'PASSWORD_CHANGED',
                    ipAddress: request.ip,
                    userAgent: request.headers['user-agent'] || null,
                },
            });

            return reply.send({ message: 'Password changed successfully' });
        } catch (error) {
            if (error instanceof z.ZodError) {
                return reply.status(400).send({ error: 'Validation error', details: error.errors });
            }
            app.log.error(error);
            return reply.status(500).send({ error: 'Internal server error' });
        }
    });

    // Get activity logs
    app.get('/activity', async (request, reply) => {
        const { userId } = request.user as { userId: string };
        const query = request.query as { page?: string; limit?: string };

        const page = parseInt(query.page || '1', 10);
        const limit = Math.min(parseInt(query.limit || '20', 10), 100);
        const skip = (page - 1) * limit;

        const [logs, total] = await Promise.all([
            prisma.activityLog.findMany({
                where: { userId },
                orderBy: { createdAt: 'desc' },
                skip,
                take: limit,
            }),
            prisma.activityLog.count({ where: { userId } }),
        ]);

        return reply.send({
            logs,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
            },
        });
    });

    // Get active sessions
    app.get('/sessions', async (request, reply) => {
        const { userId } = request.user as { userId: string };

        const sessions = await prisma.session.findMany({
            where: {
                userId,
                expiresAt: { gt: new Date() },
            },
            select: {
                id: true,
                userAgent: true,
                ipAddress: true,
                createdAt: true,
                expiresAt: true,
            },
            orderBy: { createdAt: 'desc' },
        });

        return reply.send({ sessions });
    });

    // Revoke session
    app.delete('/sessions/:id', async (request, reply) => {
        const { userId } = request.user as { userId: string };
        const { id } = request.params as { id: string };

        const session = await prisma.session.findFirst({
            where: { id, userId },
        });

        if (!session) {
            return reply.status(404).send({ error: 'Session not found' });
        }

        await prisma.session.delete({ where: { id } });

        return reply.send({ message: 'Session revoked' });
    });
};

export default userRoutes;
