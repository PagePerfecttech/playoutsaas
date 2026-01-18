
import { FastifyPluginAsync } from 'fastify';
import prisma from '../lib/prisma.js';

const manifestRoutes: FastifyPluginAsync = async (app) => {
    // Dynamic Manifest Proxy for SSAI
    app.get<{ Params: { channelId: string } }>('/manifest/:channelId/stream.m3u8', async (request, reply) => {
        const { channelId } = request.params;

        // 1. Get Channel config
        const channel = await prisma.channel.findUnique({
            where: { id: channelId },
            include: { overlays: true } // check if we need to know about ads
        });

        if (!channel || !channel.hlsUrl) {
            return reply.callNotFound();
        }

        // 2. Fetch Original Manifest
        const upstream = await fetch(channel.hlsUrl);
        if (!upstream.ok) return reply.status(502).send("Upstream error");
        let m3u8 = await upstream.text();

        // 3. SSAI Logic (Basic)
        // Check for active "Ad Break" in DB
        const activeAdBreak = await prisma.adBreak.findFirst({
            where: {
                channelId,
                status: 'ACTIVE',
                // simplistic check
            }
        });

        if (activeAdBreak) {
            // REPLACE SEGMENTS WITH AD SEGMENTS
            // This is complex. For Demo, we can inject a discontinuity and a single ad segment.
            // Or redirect to Slate.
            // Let's inject a EXT-X-DISCONTINUITY and a Mock Ad Segment.
            const adSegment = `#EXTINF:10.0,\nhttps://test-streams.mux.dev/x36xhzz/url_2/193039199_mp4_h264_aac_ld_7.ts\n`;

            // Naive injection at top of list (for Live, usually at bottom?)
            // Live playlists drift. We need to replace the *next* segment?
            // For "Demo SSAI", let's just prepend the ad if not already there.
            // But clients cache. 
            // Correct way: parse m3u8, find Sequence number, decide if we are in "Ad Window".
        }

        // Return modified manifest
        reply.header('Content-Type', 'application/vnd.apple.mpegurl');
        return m3u8;
    });
};

export default manifestRoutes;
