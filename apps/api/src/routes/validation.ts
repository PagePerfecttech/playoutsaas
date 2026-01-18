// Asset Validation Service
// Detects "poison files" and validates media before use

import { FastifyPluginAsync } from 'fastify';
import { exec } from 'child_process';
import { promisify } from 'util';
import prisma from '../lib/prisma.js';

const execAsync = promisify(exec);

interface ValidationResult {
    valid: boolean;
    errors: string[];
    warnings: string[];
    metadata?: MediaMetadata;
}

interface MediaMetadata {
    duration: number;
    width: number;
    height: number;
    codec: string;
    audioCodec: string;
    bitrate: number;
    fps: number;
    format: string;
}

// Validation rules
const VALIDATION_RULES = {
    minDuration: 1, // seconds
    maxDuration: 86400, // 24 hours
    supportedFormats: ['mp4', 'mov', 'mkv', 'avi', 'webm', 'ts', 'mxf'],
    supportedVideoCodecs: ['h264', 'hevc', 'vp9', 'prores', 'mpeg2video'],
    supportedAudioCodecs: ['aac', 'mp3', 'ac3', 'eac3', 'opus', 'pcm_s16le'],
    maxFileSize: 10 * 1024 * 1024 * 1024, // 10GB
    minWidth: 320,
    minHeight: 180,
    maxWidth: 7680, // 8K
    maxHeight: 4320,
};

// Quarantine threshold
const FAILURE_THRESHOLD = 2;

/**
 * Validate media file using FFprobe
 */
async function validateMediaFile(filePath: string): Promise<ValidationResult> {
    const errors: string[] = [];
    const warnings: string[] = [];

    try {
        // Run FFprobe
        const { stdout } = await execAsync(`ffprobe -v quiet -print_format json -show_format -show_streams "${filePath}"`);
        const probeData = JSON.parse(stdout);

        if (!probeData.format || !probeData.streams) {
            errors.push('Unable to read media file structure');
            return { valid: false, errors, warnings };
        }

        // Extract video stream
        const videoStream = probeData.streams.find((s: any) => s.codec_type === 'video');
        const audioStream = probeData.streams.find((s: any) => s.codec_type === 'audio');

        if (!videoStream) {
            errors.push('No video stream found');
        }

        // Build metadata
        const metadata: MediaMetadata = {
            duration: parseFloat(probeData.format.duration) || 0,
            width: videoStream?.width || 0,
            height: videoStream?.height || 0,
            codec: videoStream?.codec_name || '',
            audioCodec: audioStream?.codec_name || '',
            bitrate: parseInt(probeData.format.bit_rate) || 0,
            fps: eval(videoStream?.r_frame_rate || '0') || 0,
            format: probeData.format.format_name || '',
        };

        // Validate duration
        if (metadata.duration < VALIDATION_RULES.minDuration) {
            errors.push(`Duration too short: ${metadata.duration}s (min: ${VALIDATION_RULES.minDuration}s)`);
        }
        if (metadata.duration > VALIDATION_RULES.maxDuration) {
            errors.push(`Duration too long: ${metadata.duration}s (max: ${VALIDATION_RULES.maxDuration}s)`);
        }

        // Validate resolution
        if (metadata.width < VALIDATION_RULES.minWidth || metadata.height < VALIDATION_RULES.minHeight) {
            errors.push(`Resolution too low: ${metadata.width}x${metadata.height}`);
        }
        if (metadata.width > VALIDATION_RULES.maxWidth || metadata.height > VALIDATION_RULES.maxHeight) {
            warnings.push(`Resolution very high: ${metadata.width}x${metadata.height} - may require transcoding`);
        }

        // Validate codecs
        if (videoStream && !VALIDATION_RULES.supportedVideoCodecs.includes(metadata.codec)) {
            warnings.push(`Video codec ${metadata.codec} may require transcoding`);
        }
        if (audioStream && !VALIDATION_RULES.supportedAudioCodecs.includes(metadata.audioCodec)) {
            warnings.push(`Audio codec ${metadata.audioCodec} may require transcoding`);
        }

        // Check for corruption indicators
        if (metadata.duration === 0 || isNaN(metadata.duration)) {
            errors.push('File appears to be corrupted (no duration)');
        }
        if (metadata.bitrate === 0) {
            warnings.push('Unable to determine bitrate');
        }

        // Validate aspect ratio
        const aspectRatio = metadata.width / metadata.height;
        if (aspectRatio < 0.5 || aspectRatio > 3) {
            warnings.push(`Unusual aspect ratio: ${aspectRatio.toFixed(2)}`);
        }

        return {
            valid: errors.length === 0,
            errors,
            warnings,
            metadata,
        };
    } catch (error: any) {
        errors.push(`FFprobe failed: ${error.message}`);
        return { valid: false, errors, warnings };
    }
}

/**
 * Quarantine an asset after repeated failures
 */
async function quarantineAsset(assetId: string, reason: string) {
    await prisma.mediaAsset.update({
        where: { id: assetId },
        data: {
            status: 'QUARANTINED',
            metadata: {
                quarantinedAt: new Date().toISOString(),
                quarantineReason: reason,
            },
        },
    });

    // Log the event
    await prisma.activityLog.create({
        data: {
            action: 'ASSET_QUARANTINED',
            details: { assetId, reason },
        },
    });
}

/**
 * Record a playback failure and check for quarantine
 */
async function recordPlaybackFailure(assetId: string, error: string): Promise<boolean> {
    // Get current failure count from metadata
    const asset = await prisma.mediaAsset.findUnique({ where: { id: assetId } });
    if (!asset) return false;

    const currentFailures = (asset.metadata as any)?.failureCount || 0;
    const newFailures = currentFailures + 1;

    // Update failure count
    await prisma.mediaAsset.update({
        where: { id: assetId },
        data: {
            metadata: {
                ...(asset.metadata as object || {}),
                failureCount: newFailures,
                lastFailure: new Date().toISOString(),
                lastError: error,
            },
        },
    });

    // Check if we should quarantine
    if (newFailures >= FAILURE_THRESHOLD) {
        await quarantineAsset(assetId, `Exceeded failure threshold (${newFailures} failures)`);
        return true; // Asset was quarantined
    }

    return false;
}

// API Routes for validation
const validationRoutes: FastifyPluginAsync = async (app) => {
    // Validate an asset
    app.post('/validate/:id', async (request, reply) => {
        const { id } = request.params as { id: string };

        const asset = await prisma.mediaAsset.findUnique({ where: { id } });
        if (!asset) {
            return reply.status(404).send({ error: 'Asset not found' });
        }

        // Get file path (from S3 or local)
        const filePath = asset.storageKey; // This would need to be resolved to actual path

        app.log.info({ assetId: id }, 'Validating asset');

        const result = await validateMediaFile(filePath);

        // Update asset with validation result
        await prisma.mediaAsset.update({
            where: { id },
            data: {
                status: result.valid ? 'READY' : 'INVALID',
                duration: result.metadata?.duration ? Math.round(result.metadata.duration * 1000) : null,
                width: result.metadata?.width,
                height: result.metadata?.height,
                metadata: {
                    ...(asset.metadata as object || {}),
                    validation: {
                        checkedAt: new Date().toISOString(),
                        valid: result.valid,
                        errors: result.errors,
                        warnings: result.warnings,
                        codec: result.metadata?.codec,
                        audioCodec: result.metadata?.audioCodec,
                        bitrate: result.metadata?.bitrate,
                        fps: result.metadata?.fps,
                    },
                },
            },
        });

        return reply.send({
            assetId: id,
            ...result,
        });
    });

    // Get quarantined assets
    app.get('/quarantined', async (request, reply) => {
        const assets = await prisma.mediaAsset.findMany({
            where: { status: 'QUARANTINED' },
            select: {
                id: true,
                name: true,
                metadata: true,
                createdAt: true,
            },
            orderBy: { createdAt: 'desc' },
        });

        return reply.send({ assets });
    });

    // Un-quarantine an asset (manual review passed)
    app.post('/unquarantine/:id', async (request, reply) => {
        const { id } = request.params as { id: string };

        await prisma.mediaAsset.update({
            where: { id },
            data: {
                status: 'READY',
                metadata: {
                    failureCount: 0,
                    unquarantinedAt: new Date().toISOString(),
                },
            },
        });

        return reply.send({ message: 'Asset restored' });
    });

    // Record a playback failure
    app.post('/failure/:id', async (request, reply) => {
        const { id } = request.params as { id: string };
        const { error } = request.body as { error: string };

        const wasQuarantined = await recordPlaybackFailure(id, error);

        return reply.send({
            recorded: true,
            quarantined: wasQuarantined,
        });
    });
};

export default validationRoutes;
export { validateMediaFile, quarantineAsset, recordPlaybackFailure };
