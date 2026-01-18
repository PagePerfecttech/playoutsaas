import { FastifyPluginAsync } from 'fastify';
import prisma from '../lib/prisma.js';

const healthRoutes: FastifyPluginAsync = async (app) => {
    // Health check endpoint
    app.get('/health', async (request, reply) => {
        try {
            // Check database connection
            await prisma.$queryRaw`SELECT 1`;

            return reply.send({
                status: 'healthy',
                timestamp: new Date().toISOString(),
                uptime: process.uptime(),
                services: {
                    database: 'connected',
                    api: 'running',
                },
            });
        } catch (error) {
            console.error('HEALTH CHECK ERROR:', error);
            return reply.status(503).send({
                status: 'unhealthy',
                timestamp: new Date().toISOString(),
                services: {
                    database: 'disconnected',
                    api: 'running',
                },
                error: (error as Error).message,
            });
        }
    });

    // Ready check (for Kubernetes)
    app.get('/ready', async (request, reply) => {
        try {
            await prisma.$queryRaw`SELECT 1`;
            return reply.status(200).send({ ready: true });
        } catch (error) {
            return reply.status(503).send({ ready: false });
        }
    });

    // Live check (for Kubernetes)
    app.get('/live', async (request, reply) => {
        return reply.status(200).send({ live: true });
    });
};

export default healthRoutes;
