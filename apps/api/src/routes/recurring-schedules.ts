// Recurring Schedules API
// Handles daily/weekly schedule templates and automated scheduling

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma.js';

// Validation schemas
const createRecurringScheduleSchema = z.object({
    channelId: z.string(),
    name: z.string(),
    type: z.enum(['DAILY', 'WEEKLY', 'CUSTOM']),
    timezone: z.string().default('Asia/Kolkata'),
    startDate: z.string().datetime().optional(),
    endDate: z.string().datetime().optional(),
    daysOfWeek: z.array(z.number().min(0).max(6)).optional(),
    slots: z.array(z.object({
        startTime: z.string(),
        endTime: z.string(),
        assetId: z.string().optional(),
        playlistId: z.string().optional(),
        title: z.string().optional(),
        loop: z.boolean().default(false),
        priority: z.number().default(0),
    })),
    isActive: z.boolean().default(true),
});

const recurringScheduleRoutes: FastifyPluginAsync = async (app) => {
    // List recurring schedules for a channel
    app.get<{ Params: { channelId: string } }>('/channel/:channelId', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { channelId } = request.params;

        const schedules = await prisma.recurringSchedule.findMany({
            where: { channelId },
            include: { slots: true },
            orderBy: { createdAt: 'desc' },
        });

        return { schedules };
    });

    // Get single recurring schedule
    app.get<{ Params: { id: string } }>('/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        const schedule = await prisma.recurringSchedule.findUnique({
            where: { id },
            include: { slots: true },
        });

        if (!schedule) {
            return reply.status(404).send({ error: 'Schedule not found' });
        }

        return { schedule };
    });

    // Create recurring schedule
    app.post('/', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const data = createRecurringScheduleSchema.parse(request.body);

        const schedule = await prisma.recurringSchedule.create({
            data: {
                channelId: data.channelId,
                name: data.name,
                type: data.type,
                timezone: data.timezone,
                startDate: data.startDate ? new Date(data.startDate) : null,
                endDate: data.endDate ? new Date(data.endDate) : null,
                daysOfWeek: data.daysOfWeek || [0, 1, 2, 3, 4, 5, 6],
                isActive: data.isActive,
                slots: {
                    create: data.slots.map((slot) => ({
                        startTime: slot.startTime,
                        endTime: slot.endTime,
                        assetId: slot.assetId,
                        playlistId: slot.playlistId,
                        title: slot.title,
                        loop: slot.loop,
                        priority: slot.priority,
                    })),
                },
            },
            include: { slots: true },
        });

        return reply.status(201).send({ schedule });
    });

    // Update recurring schedule
    app.patch<{ Params: { id: string } }>('/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        const data = createRecurringScheduleSchema.partial().parse(request.body);

        // Update schedule
        const schedule = await prisma.recurringSchedule.update({
            where: { id },
            data: {
                ...(data.name && { name: data.name }),
                ...(data.type && { type: data.type }),
                ...(data.timezone && { timezone: data.timezone }),
                ...(data.startDate !== undefined && { startDate: data.startDate ? new Date(data.startDate) : null }),
                ...(data.endDate !== undefined && { endDate: data.endDate ? new Date(data.endDate) : null }),
                ...(data.daysOfWeek && { daysOfWeek: data.daysOfWeek }),
                ...(data.isActive !== undefined && { isActive: data.isActive }),
            },
        });

        // Update slots if provided
        if (data.slots) {
            // Delete old slots
            await prisma.recurringSlot.deleteMany({ where: { scheduleId: id } });
            // Create new slots
            await prisma.recurringSlot.createMany({
                data: data.slots.map((slot) => ({
                    scheduleId: id,
                    startTime: slot.startTime,
                    endTime: slot.endTime,
                    assetId: slot.assetId,
                    playlistId: slot.playlistId,
                    title: slot.title,
                    loop: slot.loop,
                    priority: slot.priority,
                })),
            });
        }

        const updated = await prisma.recurringSchedule.findUnique({
            where: { id },
            include: { slots: true },
        });

        return { schedule: updated };
    });

    // Delete recurring schedule
    app.delete<{ Params: { id: string } }>('/:id', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        await prisma.recurringSchedule.delete({ where: { id } });
        return { success: true };
    });

    // Toggle active state
    app.post<{ Params: { id: string } }>('/:id/toggle', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;

        const existing = await prisma.recurringSchedule.findUnique({ where: { id } });
        if (!existing) {
            return reply.status(404).send({ error: 'Schedule not found' });
        }

        const schedule = await prisma.recurringSchedule.update({
            where: { id },
            data: { isActive: !existing.isActive },
            include: { slots: true },
        });

        return { schedule };
    });

    // Apply recurring schedule to generate schedule items
    app.post<{ Params: { id: string } }>('/:id/apply', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        const { date, days = 7 } = request.body as { date?: string; days?: number };

        const schedule = await prisma.recurringSchedule.findUnique({
            where: { id },
            include: { slots: true },
        });

        if (!schedule) {
            return reply.status(404).send({ error: 'Schedule not found' });
        }

        if (!schedule.isActive) {
            return reply.status(400).send({ error: 'Schedule is not active' });
        }

        const startDate = date ? new Date(date) : new Date();
        const createdItems: any[] = [];

        for (let d = 0; d < days; d++) {
            const currentDay = new Date(startDate);
            currentDay.setDate(currentDay.getDate() + d);

            const dayOfWeek = currentDay.getDay();
            if (!schedule.daysOfWeek.includes(dayOfWeek)) continue;

            if (schedule.startDate && currentDay < schedule.startDate) continue;
            if (schedule.endDate && currentDay > schedule.endDate) continue;

            for (const slot of schedule.slots) {
                if (!slot.assetId) continue;

                const [startHour, startMin] = slot.startTime.split(':').map(Number);
                const [endHour, endMin] = slot.endTime.split(':').map(Number);

                const startTime = new Date(currentDay);
                startTime.setHours(startHour, startMin, 0, 0);

                const endTime = new Date(currentDay);
                endTime.setHours(endHour, endMin, 0, 0);

                try {
                    const item = await prisma.scheduleItem.create({
                        data: {
                            channelId: schedule.channelId,
                            assetId: slot.assetId,
                            startTime,
                            endTime,
                            title: slot.title,
                            loop: slot.loop,
                        },
                    });
                    createdItems.push(item);
                } catch (error) {
                    console.error('Failed to create schedule item:', error);
                }
            }
        }

        // Update last applied
        await prisma.recurringSchedule.update({
            where: { id },
            data: { lastApplied: new Date() },
        });

        return {
            success: true,
            itemsCreated: createdItems.length,
            items: createdItems,
        };
    });

    // Preview what would be generated
    app.post<{ Params: { id: string } }>('/:id/preview', async (request, reply) => {
        try {
            await request.jwtVerify();
        } catch {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        const { id } = request.params;
        const { date, days = 7 } = request.body as { date?: string; days?: number };

        const schedule = await prisma.recurringSchedule.findUnique({
            where: { id },
            include: { slots: true },
        });

        if (!schedule) {
            return reply.status(404).send({ error: 'Schedule not found' });
        }

        const startDate = date ? new Date(date) : new Date();
        const previewItems: any[] = [];

        for (let d = 0; d < days; d++) {
            const currentDay = new Date(startDate);
            currentDay.setDate(currentDay.getDate() + d);

            const dayOfWeek = currentDay.getDay();
            if (!schedule.daysOfWeek.includes(dayOfWeek)) continue;

            for (const slot of schedule.slots) {
                const [startHour, startMin] = slot.startTime.split(':').map(Number);
                const [endHour, endMin] = slot.endTime.split(':').map(Number);

                const startTime = new Date(currentDay);
                startTime.setHours(startHour, startMin, 0, 0);

                const endTime = new Date(currentDay);
                endTime.setHours(endHour, endMin, 0, 0);

                previewItems.push({
                    date: currentDay.toISOString().split('T')[0],
                    dayOfWeek: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][dayOfWeek],
                    startTime: startTime.toISOString(),
                    endTime: endTime.toISOString(),
                    title: slot.title,
                    assetId: slot.assetId,
                    duration: (endTime.getTime() - startTime.getTime()) / 1000,
                });
            }
        }

        return {
            schedule: schedule.name,
            days,
            totalItems: previewItems.length,
            items: previewItems,
        };
    });

    // ==========================================
    // SCHEDULE TEMPLATES (Pre-built)
    // ==========================================

    app.get('/templates', async () => {
        return {
            templates: [
                {
                    id: 'news-24x7',
                    name: 'News 24x7',
                    description: 'Hourly news bulletins with analysis shows',
                    type: 'DAILY',
                    slots: [
                        { startTime: '06:00', endTime: '09:00', title: 'Morning News' },
                        { startTime: '09:00', endTime: '12:00', title: 'Business Hour' },
                        { startTime: '12:00', endTime: '14:00', title: 'Afternoon News' },
                        { startTime: '14:00', endTime: '17:00', title: 'Magazine Shows' },
                        { startTime: '17:00', endTime: '20:00', title: 'Evening Prime' },
                        { startTime: '20:00', endTime: '23:00', title: 'Prime Time News' },
                        { startTime: '23:00', endTime: '06:00', title: 'Night Recap', loop: true },
                    ],
                },
                {
                    id: 'music-channel',
                    name: 'Music Channel',
                    description: 'Genre-based music programming',
                    type: 'DAILY',
                    slots: [
                        { startTime: '06:00', endTime: '10:00', title: 'Morning Melodies' },
                        { startTime: '10:00', endTime: '14:00', title: 'Top Hits' },
                        { startTime: '14:00', endTime: '18:00', title: 'Throwback Classics' },
                        { startTime: '18:00', endTime: '22:00', title: 'Evening Party Mix' },
                        { startTime: '22:00', endTime: '06:00', title: 'Late Night Lounge', loop: true },
                    ],
                },
                {
                    id: 'sports-weekend',
                    name: 'Sports Weekend',
                    description: 'Weekend sports programming',
                    type: 'WEEKLY',
                    daysOfWeek: [0, 6],
                    slots: [
                        { startTime: '08:00', endTime: '12:00', title: 'Morning Games' },
                        { startTime: '12:00', endTime: '18:00', title: 'Live Events' },
                        { startTime: '18:00', endTime: '23:00', title: 'Highlights & Analysis' },
                    ],
                },
            ],
        };
    });
};

export default recurringScheduleRoutes;
