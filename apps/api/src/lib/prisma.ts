import dotenv from 'dotenv';

// Load environment variables first
dotenv.config();

import { Pool, neonConfig } from '@neondatabase/serverless';
import { PrismaNeon } from '@prisma/adapter-neon';
import { PrismaClient } from '@prisma/client';
import ws from 'ws';

// Enable WebSocket for local Node.js environment
neonConfig.webSocketConstructor = ws;

// Get connection string
const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
    throw new Error('DATABASE_URL environment variable is not set');
}

// Create Prisma client (standard connection)
const prisma = new PrismaClient();

export { prisma };
export default prisma;
