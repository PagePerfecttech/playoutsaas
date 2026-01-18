// Schedule Simulation (Dry Run)
// Previews next 24-72 hours and detects gaps, overlaps, missing assets

import { FastifyPluginAsync } from 'fastify';
import prisma from '../lib/prisma.js';

interface SimulationResult {
    channelId: string;
    timeRange: {
        start: Date;
        end: Date;
    };
    issues: SimulationIssue[];
    timeline: TimelineItem[];
    coverage: number; // percentage of time covered
    totalGapDuration: number; // seconds
}

interface SimulationIssue {
    type: 'GAP' | 'OVERLAP' | 'MISSING_ASSET' | 'INVALID_ASSET' | 'SHORT_DURATION';
    severity: 'ERROR' | 'WARNING' | 'INFO';
    startTime: Date;
    endTime: Date;
    duration: number; // seconds
    message: string;
    affectedItems?: string[];
}

interface TimelineItem {
    id: string;
    assetId: string;
    assetName: string;
    startTime: Date;
    endTime: Date;
    duration: number;
    status: 'OK' | 'WARNING' | 'ERROR';
    issues: string[];
}

const MIN_SCHEDULE_DURATION = 5; // seconds - items shorter than this trigger warning

const simulationRoutes: FastifyPluginAsync = async (app) => {
    // Run simulation for a channel
    app.get('/simulate/:channelId', async (request, reply) => {
        const { channelId } = request.params as { channelId: string };
        const { hours = 24 } = request.query as { hours?: number };

        const startTime = new Date();
        const endTime = new Date(startTime.getTime() + hours * 60 * 60 * 1000);

        app.log.info({ channelId, hours }, 'Running schedule simulation');

        // Get schedule items for the time range
        const scheduleItems = await prisma.scheduleItem.findMany({
            where: {
                channelId,
                OR: [
                    {
                        startTime: { gte: startTime, lte: endTime },
                    },
                    {
                        endTime: { gte: startTime, lte: endTime },
                    },
                ],
            },
            include: {
                asset: {
                    select: {
                        id: true,
                        name: true,
                        status: true,
                        duration: true,
                    },
                },
            },
            orderBy: { startTime: 'asc' },
        });

        const issues: SimulationIssue[] = [];
        const timeline: TimelineItem[] = [];

        // Check each item
        for (const item of scheduleItems) {
            const itemIssues: string[] = [];

            // Check if asset exists
            if (!item.asset) {
                issues.push({
                    type: 'MISSING_ASSET',
                    severity: 'ERROR',
                    startTime: item.startTime,
                    endTime: item.endTime,
                    duration: (item.endTime.getTime() - item.startTime.getTime()) / 1000,
                    message: `Asset not found for schedule item "${item.title}"`,
                    affectedItems: [item.id],
                });
                itemIssues.push('Missing asset');
            }

            // Check if asset is valid
            if (item.asset?.status === 'QUARANTINED') {
                issues.push({
                    type: 'INVALID_ASSET',
                    severity: 'ERROR',
                    startTime: item.startTime,
                    endTime: item.endTime,
                    duration: (item.endTime.getTime() - item.startTime.getTime()) / 1000,
                    message: `Asset "${item.asset.name}" is quarantined and cannot be played`,
                    affectedItems: [item.id],
                });
                itemIssues.push('Quarantined asset');
            }

            if (item.asset?.status === 'INVALID') {
                issues.push({
                    type: 'INVALID_ASSET',
                    severity: 'ERROR',
                    startTime: item.startTime,
                    endTime: item.endTime,
                    duration: (item.endTime.getTime() - item.startTime.getTime()) / 1000,
                    message: `Asset "${item.asset.name}" failed validation`,
                    affectedItems: [item.id],
                });
                itemIssues.push('Invalid asset');
            }

            // Check duration
            const duration = (item.endTime.getTime() - item.startTime.getTime()) / 1000;
            if (duration < MIN_SCHEDULE_DURATION) {
                issues.push({
                    type: 'SHORT_DURATION',
                    severity: 'WARNING',
                    startTime: item.startTime,
                    endTime: item.endTime,
                    duration,
                    message: `Item "${item.title}" is only ${duration}s long`,
                    affectedItems: [item.id],
                });
                itemIssues.push('Very short duration');
            }

            timeline.push({
                id: item.id,
                assetId: item.assetId,
                assetName: item.asset?.name || 'Unknown',
                startTime: item.startTime,
                endTime: item.endTime,
                duration,
                status: itemIssues.length > 0 ? (itemIssues.some(i => i.includes('Invalid') || i.includes('Missing')) ? 'ERROR' : 'WARNING') : 'OK',
                issues: itemIssues,
            });
        }

        // Check for gaps and overlaps
        let totalGapDuration = 0;

        for (let i = 0; i < scheduleItems.length - 1; i++) {
            const current = scheduleItems[i];
            const next = scheduleItems[i + 1];

            const gapMs = next.startTime.getTime() - current.endTime.getTime();
            const gapSeconds = gapMs / 1000;

            if (gapSeconds > 1) {
                // GAP detected
                totalGapDuration += gapSeconds;
                issues.push({
                    type: 'GAP',
                    severity: gapSeconds > 60 ? 'ERROR' : 'WARNING',
                    startTime: current.endTime,
                    endTime: next.startTime,
                    duration: gapSeconds,
                    message: `Gap of ${formatDuration(gapSeconds)} between "${current.title}" and "${next.title}"`,
                    affectedItems: [current.id, next.id],
                });
            } else if (gapSeconds < -1) {
                // OVERLAP detected
                issues.push({
                    type: 'OVERLAP',
                    severity: 'WARNING',
                    startTime: next.startTime,
                    endTime: current.endTime,
                    duration: Math.abs(gapSeconds),
                    message: `Overlap of ${formatDuration(Math.abs(gapSeconds))} between "${current.title}" and "${next.title}"`,
                    affectedItems: [current.id, next.id],
                });
            }
        }

        // Check gap at start
        if (scheduleItems.length > 0 && scheduleItems[0].startTime > startTime) {
            const gapSeconds = (scheduleItems[0].startTime.getTime() - startTime.getTime()) / 1000;
            if (gapSeconds > 1) {
                totalGapDuration += gapSeconds;
                issues.push({
                    type: 'GAP',
                    severity: 'ERROR',
                    startTime,
                    endTime: scheduleItems[0].startTime,
                    duration: gapSeconds,
                    message: `No content scheduled for the first ${formatDuration(gapSeconds)}`,
                });
            }
        }

        // Calculate coverage
        const totalTimeMs = endTime.getTime() - startTime.getTime();
        const coveredTimeMs = scheduleItems.reduce((sum, item) => {
            const itemStart = Math.max(item.startTime.getTime(), startTime.getTime());
            const itemEnd = Math.min(item.endTime.getTime(), endTime.getTime());
            return sum + Math.max(0, itemEnd - itemStart);
        }, 0);
        const coverage = (coveredTimeMs / totalTimeMs) * 100;

        // Sort issues by severity and time
        issues.sort((a, b) => {
            const severityOrder = { ERROR: 0, WARNING: 1, INFO: 2 };
            if (severityOrder[a.severity] !== severityOrder[b.severity]) {
                return severityOrder[a.severity] - severityOrder[b.severity];
            }
            return a.startTime.getTime() - b.startTime.getTime();
        });

        const result: SimulationResult = {
            channelId,
            timeRange: { start: startTime, end: endTime },
            issues,
            timeline,
            coverage,
            totalGapDuration,
        };

        return reply.send(result);
    });

    // Get auto gap-filler suggestions
    app.post('/auto-fill/:channelId', async (request, reply) => {
        const { channelId } = request.params as { channelId: string };
        const { hours = 24 } = request.query as { hours?: number };

        // First run simulation to find gaps
        const startTime = new Date();
        const endTime = new Date(startTime.getTime() + hours * 60 * 60 * 1000);

        const scheduleItems = await prisma.scheduleItem.findMany({
            where: {
                channelId,
                startTime: { gte: startTime, lte: endTime },
            },
            orderBy: { startTime: 'asc' },
        });

        // Find filler content for this channel
        const channel = await prisma.channel.findUnique({
            where: { id: channelId },
            select: { organizationId: true },
        });

        if (!channel) {
            return reply.status(404).send({ error: 'Channel not found' });
        }

        // Get available filler assets
        const fillerAssets = await prisma.mediaAsset.findMany({
            where: {
                organizationId: channel.organizationId,
                type: 'VIDEO',
                status: 'READY',
                // Could add a 'isFiller' flag to assets
            },
            select: { id: true, name: true, duration: true },
            take: 20,
        });

        // Find gaps and suggest fillers
        const suggestions = [];

        for (let i = 0; i < scheduleItems.length - 1; i++) {
            const current = scheduleItems[i];
            const next = scheduleItems[i + 1];
            const gapMs = next.startTime.getTime() - current.endTime.getTime();

            if (gapMs > 5000) { // Gap > 5 seconds
                const gapDuration = gapMs / 1000;

                // Find best filler (closest to gap duration)
                const bestFiller = fillerAssets
                    .filter(a => a.duration && a.duration / 1000 <= gapDuration)
                    .sort((a, b) => (b.duration || 0) - (a.duration || 0))[0];

                if (bestFiller) {
                    suggestions.push({
                        gapStart: current.endTime,
                        gapEnd: next.startTime,
                        gapDuration,
                        suggestedFiller: bestFiller,
                        fillType: 'single',
                    });
                }
            }
        }

        return reply.send({
            channelId,
            gaps: suggestions.length,
            suggestions,
        });
    });
};

function formatDuration(seconds: number): string {
    if (seconds < 60) return `${Math.round(seconds)}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
    const hours = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    return `${hours}h ${mins}m`;
}

export default simulationRoutes;
