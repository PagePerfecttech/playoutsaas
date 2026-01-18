// Worker API Client
// Communicates with Go playout worker for stream control

const WORKER_URL = process.env.WORKER_URL || 'http://localhost:8080';

interface WorkerResponse {
    message?: string;
    stream_id?: string;
    status?: string;
    hls_path?: string;
    error?: string;
}

interface StartStreamParams {
    channelId: string;
    inputPath: string;
    resolution?: string;
    bitrate?: string;
    fps?: number;
    loop?: boolean;
    fallbackUrl?: string;
    outputs?: string[];
}

interface StopStreamParams {
    channelId: string;
}

interface ScheduleItem {
    assetId: string;
    startTime: string;
    endTime: string;
    inputPath: string;
    title?: string;
}

interface SetScheduleParams {
    channelId: string;
    items: ScheduleItem[];
    loop?: boolean;
    fallbackPath?: string;
    outputs?: string[];
}

/**
 * Call worker API endpoint
 */
async function callWorker<T = WorkerResponse>(
    endpoint: string,
    method: 'GET' | 'POST' = 'POST',
    body?: unknown
): Promise<{ data?: T; error?: string }> {
    try {
        const response = await fetch(`${WORKER_URL}${endpoint}`, {
            method,
            headers: {
                'Content-Type': 'application/json',
            },
            body: body ? JSON.stringify(body) : undefined,
        });

        const data = await response.json();

        if (!response.ok) {
            return { error: data.error || `Worker error: ${response.status}` };
        }

        return { data };
    } catch (error) {
        console.error('Worker API error:', error);
        return { error: error instanceof Error ? error.message : 'Worker unreachable' };
    }
}

/**
 * Start stream on worker
 */
export async function startStream(params: StartStreamParams): Promise<{ hlsPath?: string; error?: string }> {
    const result = await callWorker<WorkerResponse>('/stream/start', 'POST', {
        channel_id: params.channelId,
        input_path: params.inputPath,
        resolution: params.resolution || '1920x1080',
        bitrate: params.bitrate || '4000k',
        fps: params.fps || 30,
        loop: params.loop ?? true,
        fallback_url: params.fallbackUrl,
        outputs: params.outputs || [],
    });

    if (result.error) {
        return { error: result.error };
    }

    return { hlsPath: result.data?.hls_path };
}

/**
 * Stop stream on worker
 */
export async function stopStream(params: StopStreamParams): Promise<{ error?: string }> {
    const result = await callWorker('/stream/stop', 'POST', {
        channel_id: params.channelId,
    });

    if (result.error) {
        return { error: result.error };
    }

    return {};
}

/**
 * Get stream status from worker
 */
export async function getStreamStatus(channelId: string): Promise<{
    status?: string;
    streamId?: string;
    error?: string;
}> {
    const result = await callWorker<{ status: string; stream_id: string }>(
        `/stream/status/${channelId}`,
        'GET'
    );

    if (result.error) {
        return { error: result.error };
    }

    return {
        status: result.data?.status,
        streamId: result.data?.stream_id,
    };
}

/**
 * Push schedule to worker
 */
export async function setSchedule(params: SetScheduleParams): Promise<{ error?: string }> {
    const result = await callWorker(`/schedule/${params.channelId}`, 'POST', {
        items: params.items.map((item) => ({
            asset_id: item.assetId,
            start_time: item.startTime,
            end_time: item.endTime,
            input_path: item.inputPath,
            title: item.title,
        })),
        loop: params.loop ?? false,
        fallback_path: params.fallbackPath,
        outputs: params.outputs || [],
    });

    if (result.error) {
        return { error: result.error };
    }

    return {};
}

/**
 * Get worker metrics
 */
export async function getWorkerMetrics(): Promise<{
    totalStreams?: number;
    liveStreams?: number;
    workerStatus?: string;
    error?: string;
}> {
    const result = await callWorker<{
        total_streams: number;
        live_streams: number;
        worker_status: string;
    }>('/metrics', 'GET');

    if (result.error) {
        return { error: result.error };
    }

    return {
        totalStreams: result.data?.total_streams,
        liveStreams: result.data?.live_streams,
        workerStatus: result.data?.worker_status,
    };
}

/**
 * Trigger SCTE-35 marker on worker
 */
export async function triggerScte(params: {
    channelId: string;
    type: 'splice_insert' | 'splice_null' | 'time_signal';
    spliceEventId: string;
    duration?: number;
    autoReturn?: boolean;
}): Promise<{ error?: string }> {
    const result = await callWorker(`/scte/${params.channelId}`, 'POST', {
        type: params.type,
        splice_event_id: params.spliceEventId,
        duration: params.duration || 30,
        auto_return: params.autoReturn ?? true,
    });

    if (result.error) {
        return { error: result.error };
    }

    return {};
}

/**
 * Update overlays on a live stream
 */
export async function updateOverlays(channelId: string, overlays: {
    type: 'text' | 'image';
    text?: string;
    path?: string;
    x: number;
    y: number;
    fontSize?: number;
    color?: string;
}[]): Promise<{ error?: string }> {
    const result = await callWorker(`/overlays/${channelId}`, 'POST', { overlays });

    if (result.error) {
        return { error: result.error };
    }

    return {};
}

export const workerClient = {
    startStream,
    stopStream,
    getStreamStatus,
    setSchedule,
    getWorkerMetrics,
    triggerScte,
    updateOverlays,
};

export default workerClient;
