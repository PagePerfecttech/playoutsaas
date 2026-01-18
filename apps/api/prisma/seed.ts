/**
 * Admin Seed Script
 * Creates a default admin account for PLayout
 * 
 * Run with: npm run db:seed
 */

import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

// Default admin credentials
const ADMIN_EMAIL = 'admin@playout.tv';
const ADMIN_PASSWORD = 'Admin@123456';
const ADMIN_NAME = 'System Admin';

async function main() {
    console.log('🌱 Starting admin seed...\n');

    // Check if admin already exists
    const existingAdmin = await prisma.user.findUnique({
        where: { email: ADMIN_EMAIL },
    });

    if (existingAdmin) {
        console.log('⚠️  Admin user already exists:', ADMIN_EMAIL);

        // Update role to ADMIN if not already
        if (existingAdmin.role !== 'ADMIN') {
            await prisma.user.update({
                where: { email: ADMIN_EMAIL },
                data: { role: 'ADMIN' },
            });
            console.log('✅ Updated existing user to ADMIN role');
        }

        return;
    }

    // Create admin organization
    const organization = await prisma.organization.create({
        data: {
            name: 'PLayout Admin',
            slug: 'playout-admin',
            plan: 'ENTERPRISE',
            maxChannels: 100,
            maxStorage: BigInt(1024 * 1024 * 1024 * 1024), // 1TB
            maxViewers: 100000,
        },
    });

    console.log('✅ Created admin organization:', organization.name);

    // Hash password
    const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 12);

    // Create admin user
    const admin = await prisma.user.create({
        data: {
            email: ADMIN_EMAIL,
            passwordHash,
            name: ADMIN_NAME,
            role: 'ADMIN',
            organizationId: organization.id,
            emailVerified: true,
        },
    });

    console.log('✅ Created admin user:', admin.email);
    console.log('\n========================================');
    console.log('🔐 ADMIN CREDENTIALS');
    console.log('========================================');
    console.log(`   Email:    ${ADMIN_EMAIL}`);
    console.log(`   Password: ${ADMIN_PASSWORD}`);
    console.log('========================================');
    console.log('\n⚠️  IMPORTANT: Change this password after first login!\n');
}

main()
    .catch((e) => {
        console.error('❌ Seed failed:', e);
        process.exit(1);
    })
    .finally(async () => {
        await prisma.$disconnect();
    });
