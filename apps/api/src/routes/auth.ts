import { FastifyPluginAsync } from 'fastify';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import prisma from '../lib/prisma.js';
import crypto from 'crypto';

// Validation schemas
const registerSchema = z.object({
    email: z.string().email('Invalid email address'),
    password: z.string().min(8, 'Password must be at least 8 characters'),
    name: z.string().min(2, 'Name must be at least 2 characters'),
    phone: z.string().min(10, 'Phone number must be at least 10 digits').optional(),
    organizationName: z.string().min(2, 'Organization name is required').optional(),
});

const loginSchema = z.object({
    email: z.string().email('Invalid email address'),
    password: z.string().min(1, 'Password is required'),
});

// Helper to generate slug from name
function generateSlug(name: string): string {
    return name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
}

// Generate refresh token
function generateRefreshToken(): string {
    return crypto.randomBytes(64).toString('hex');
}

const authRoutes: FastifyPluginAsync = async (app) => {
    // Register new user
    app.post('/register', async (request, reply) => {
        try {
            const body = registerSchema.parse(request.body);

            // Check if user already exists
            const existingUser = await prisma.user.findUnique({
                where: { email: body.email },
            });

            if (existingUser) {
                return reply.status(400).send({
                    error: 'User already exists',
                    message: 'An account with this email already exists',
                });
            }

            // Hash password
            const passwordHash = await bcrypt.hash(body.password, 12);

            // Always create organization for new users
            const orgName = body.organizationName || `${body.name}'s Organization`;
            const slug = generateSlug(orgName);
            const organization = await prisma.organization.create({
                data: {
                    name: orgName,
                    slug: `${slug}-${Date.now()}`,
                    plan: 'FREE',
                    maxChannels: 1,
                    maxStorage: BigInt(5 * 1024 * 1024 * 1024), // 5GB free
                    maxViewers: 100,
                },
            });
            const organizationId = organization.id;

            // Create user
            const user = await prisma.user.create({
                data: {
                    email: body.email,
                    passwordHash,
                    name: body.name,
                    phone: body.phone || null,
                    role: organizationId ? 'OWNER' : 'USER',
                    organizationId,
                    verifyToken: crypto.randomBytes(32).toString('hex'),
                },
                select: {
                    id: true,
                    email: true,
                    name: true,
                    role: true,
                    organization: {
                        select: {
                            id: true,
                            name: true,
                            plan: true,
                        },
                    },
                },
            });

            // Generate tokens
            const accessToken = app.jwt.sign({ userId: user.id, role: user.role });
            const refreshToken = generateRefreshToken();

            // Create session
            await prisma.session.create({
                data: {
                    userId: user.id,
                    refreshToken,
                    userAgent: request.headers['user-agent'] || null,
                    ipAddress: request.ip,
                    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
                },
            });

            // Set refresh token cookie
            reply.setCookie('refreshToken', refreshToken, {
                httpOnly: true,
                secure: process.env.NODE_ENV === 'production',
                sameSite: 'lax',
                path: '/',
                maxAge: 7 * 24 * 60 * 60, // 7 days
            });

            return reply.status(201).send({
                message: 'Account created successfully',
                user,
                accessToken,
            });
        } catch (error) {
            if (error instanceof z.ZodError) {
                return reply.status(400).send({
                    error: 'Validation error',
                    details: error.errors,
                });
            }
            app.log.error(error);
            return reply.status(500).send({
                error: 'Internal server error',
                message: 'Failed to create account',
            });
        }
    });

    // Login
    app.post('/login', async (request, reply) => {
        try {
            const body = loginSchema.parse(request.body);

            // Find user
            const user = await prisma.user.findUnique({
                where: { email: body.email },
                include: {
                    organization: {
                        select: {
                            id: true,
                            name: true,
                            plan: true,
                        },
                    },
                },
            });

            if (!user) {
                return reply.status(401).send({
                    error: 'Invalid credentials',
                    message: 'Email or password is incorrect',
                });
            }

            // Verify password
            const isValidPassword = await bcrypt.compare(body.password, user.passwordHash);
            if (!isValidPassword) {
                return reply.status(401).send({
                    error: 'Invalid credentials',
                    message: 'Email or password is incorrect',
                });
            }

            // Update last login
            await prisma.user.update({
                where: { id: user.id },
                data: { lastLoginAt: new Date() },
            });

            // Generate tokens
            const accessToken = app.jwt.sign({ userId: user.id, role: user.role });
            const refreshToken = generateRefreshToken();

            // Create session
            await prisma.session.create({
                data: {
                    userId: user.id,
                    refreshToken,
                    userAgent: request.headers['user-agent'] || null,
                    ipAddress: request.ip,
                    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
                },
            });

            // Set refresh token cookie
            reply.setCookie('refreshToken', refreshToken, {
                httpOnly: true,
                secure: process.env.NODE_ENV === 'production',
                sameSite: 'lax',
                path: '/',
                maxAge: 7 * 24 * 60 * 60,
            });

            return reply.send({
                message: 'Login successful',
                user: {
                    id: user.id,
                    email: user.email,
                    name: user.name,
                    role: user.role,
                    organization: user.organization,
                },
                accessToken,
            });
        } catch (error) {
            if (error instanceof z.ZodError) {
                return reply.status(400).send({
                    error: 'Validation error',
                    details: error.errors,
                });
            }
            app.log.error(error);
            return reply.status(500).send({
                error: 'Internal server error',
                message: 'Login failed',
            });
        }
    });

    // Refresh token
    app.post('/refresh', async (request, reply) => {
        try {
            const refreshToken = request.cookies.refreshToken;

            if (!refreshToken) {
                return reply.status(401).send({
                    error: 'No refresh token',
                    message: 'Please login again',
                });
            }

            // Find session
            const session = await prisma.session.findUnique({
                where: { refreshToken },
                include: {
                    user: {
                        include: {
                            organization: {
                                select: {
                                    id: true,
                                    name: true,
                                    plan: true,
                                },
                            },
                        },
                    },
                },
            });

            if (!session || session.expiresAt < new Date()) {
                // Delete expired session
                if (session) {
                    await prisma.session.delete({ where: { id: session.id } });
                }
                reply.clearCookie('refreshToken');
                return reply.status(401).send({
                    error: 'Session expired',
                    message: 'Please login again',
                });
            }

            // Generate new access token
            const accessToken = app.jwt.sign({
                userId: session.user.id,
                role: session.user.role,
            });

            return reply.send({
                user: {
                    id: session.user.id,
                    email: session.user.email,
                    name: session.user.name,
                    role: session.user.role,
                    organization: session.user.organization,
                },
                accessToken,
            });
        } catch (error) {
            app.log.error(error);
            return reply.status(500).send({
                error: 'Internal server error',
                message: 'Token refresh failed',
            });
        }
    });

    // Logout
    app.post('/logout', async (request, reply) => {
        try {
            const refreshToken = request.cookies.refreshToken;

            if (refreshToken) {
                // Delete session
                await prisma.session.deleteMany({
                    where: { refreshToken },
                });
            }

            reply.clearCookie('refreshToken');
            return reply.send({ message: 'Logged out successfully' });
        } catch (error) {
            app.log.error(error);
            return reply.status(500).send({
                error: 'Internal server error',
                message: 'Logout failed',
            });
        }
    });

    // Get current user (protected route)
    app.get('/me', async (request, reply) => {
        try {
            await request.jwtVerify();
            const { userId } = request.user as { userId: string };

            const user = await prisma.user.findUnique({
                where: { id: userId },
                select: {
                    id: true,
                    email: true,
                    name: true,
                    avatar: true,
                    role: true,
                    phone: true,
                    emailVerified: true,
                    createdAt: true,
                    organization: {
                        select: {
                            id: true,
                            name: true,
                            slug: true,
                            plan: true,
                            maxChannels: true,
                            maxViewers: true,
                            storageUsed: true,
                            maxStorage: true,
                        },
                    },
                },
            });

            if (!user) {
                return reply.status(404).send({
                    error: 'User not found',
                });
            }

            // Convert BigInt to number for JSON serialization
            const userResponse = {
                ...user,
                organization: user.organization ? {
                    ...user.organization,
                    storageUsed: Number(user.organization.storageUsed),
                    maxStorage: Number(user.organization.maxStorage),
                } : null,
            };

            return reply.send({ user: userResponse });
        } catch (error) {
            app.log.error(error);
            return reply.status(401).send({
                error: 'Unauthorized',
                message: 'Please login to continue',
            });
        }
    });
};

export default authRoutes;
