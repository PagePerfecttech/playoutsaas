// Stream Manager
// Handles multiple concurrent stream processes

package stream

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/rs/zerolog/log"

	"github.com/playout/worker/internal/ffmpeg"
)

// Manager manages multiple stream instances
type Manager struct {
	ffmpeg  *ffmpeg.Manager
	streams map[string]*Stream
	mu      sync.RWMutex
	hlsDir  string
}

// Stream represents an active streaming channel
type Stream struct {
	ID        string
	ChannelID string
	Status    Status
	Process   *ffmpeg.Process
	Config    Config
	StartedAt time.Time
	LastError string
	mu        sync.Mutex
}

// Status represents stream state
type Status string

const (
	StatusIdle     Status = "IDLE"
	StatusStarting Status = "STARTING"
	StatusLive     Status = "LIVE"
	StatusStopping Status = "STOPPING"
	StatusError    Status = "ERROR"
)

// Config holds stream configuration
type Config struct {
	ChannelID   string
	InputPath   string
	Resolution  string
	Bitrate     string
	FPS         int
	Loop        bool
	FallbackURL string
	Outputs     []string
}

// NewManager creates a new stream manager
func NewManager(ffmpegMgr *ffmpeg.Manager) *Manager {
	hlsDir := os.Getenv("HLS_OUTPUT_DIR")
	if hlsDir == "" {
		hlsDir = "/var/hls"
	}

	return &Manager{
		ffmpeg:  ffmpegMgr,
		streams: make(map[string]*Stream),
		hlsDir:  hlsDir,
	}
}

// Start starts a new stream for a channel
func (m *Manager) Start(ctx context.Context, config Config) (*Stream, error) {
	m.mu.Lock()

	// Check if stream already exists
	if existing, ok := m.streams[config.ChannelID]; ok {
		m.mu.Unlock()
		if existing.Status == StatusLive || existing.Status == StatusStarting {
			return nil, fmt.Errorf("stream already running for channel %s", config.ChannelID)
		}
	}

	// Create stream instance
	stream := &Stream{
		ID:        uuid.New().String(),
		ChannelID: config.ChannelID,
		Status:    StatusStarting,
		Config:    config,
		StartedAt: time.Now(),
	}

	m.streams[config.ChannelID] = stream
	m.mu.Unlock()

	log.Info().
		Str("channel", config.ChannelID).
		Str("stream_id", stream.ID).
		Msg("Starting stream")

	// Create HLS output directory
	outputDir := filepath.Join(m.hlsDir, config.ChannelID)
	if err := os.MkdirAll(outputDir, 0755); err != nil {
		stream.setError(fmt.Sprintf("failed to create output dir: %v", err))
		return stream, err
	}

	// Build FFmpeg config
	ffmpegConfig := ffmpeg.StreamConfig{
		InputPath:    config.InputPath,
		OutputPath:   outputDir,
		Resolution:   config.Resolution,
		Bitrate:      config.Bitrate,
		FPS:          config.FPS,
		Loop:         config.Loop,
		SegmentTime:  4,
		PlaylistSize: 6,
		Outputs:      config.Outputs,
	}

	// Start FFmpeg process
	process, err := m.ffmpeg.StartStream(ctx, config.ChannelID, ffmpegConfig)
	if err != nil {
		stream.setError(fmt.Sprintf("failed to start ffmpeg: %v", err))
		return stream, err
	}

	stream.mu.Lock()
	stream.Process = process
	stream.Status = StatusLive
	stream.mu.Unlock()

	// Monitor process in background
	go m.monitorStream(stream)

	log.Info().
		Str("channel", config.ChannelID).
		Str("status", string(stream.Status)).
		Msg("Stream started")

	return stream, nil
}

// Stop stops a stream
func (m *Manager) Stop(channelID string) error {
	m.mu.RLock()
	stream, ok := m.streams[channelID]
	m.mu.RUnlock()

	if !ok {
		return fmt.Errorf("stream not found for channel %s", channelID)
	}

	stream.mu.Lock()
	stream.Status = StatusStopping
	stream.mu.Unlock()

	log.Info().Str("channel", channelID).Msg("Stopping stream")

	if stream.Process != nil {
		if err := stream.Process.Stop(); err != nil {
			log.Error().Err(err).Str("channel", channelID).Msg("Error stopping FFmpeg")
		}
	}

	return nil
}

// StopAll stops all running streams
func (m *Manager) StopAll() {
	m.mu.RLock()
	channels := make([]string, 0, len(m.streams))
	for channelID := range m.streams {
		channels = append(channels, channelID)
	}
	m.mu.RUnlock()

	log.Info().Int("count", len(channels)).Msg("Stopping all streams")

	for _, channelID := range channels {
		m.Stop(channelID)
	}
}

// Get returns a stream by channel ID
func (m *Manager) Get(channelID string) *Stream {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.streams[channelID]
}

// GetAll returns all streams
func (m *Manager) GetAll() []*Stream {
	m.mu.RLock()
	defer m.mu.RUnlock()

	streams := make([]*Stream, 0, len(m.streams))
	for _, s := range m.streams {
		streams = append(streams, s)
	}
	return streams
}

// GetStatus returns stream status info
func (m *Manager) GetStatus(channelID string) *StreamStatus {
	stream := m.Get(channelID)
	if stream == nil {
		return nil
	}

	stream.mu.Lock()
	defer stream.mu.Unlock()

	status := &StreamStatus{
		ChannelID: stream.ChannelID,
		StreamID:  stream.ID,
		Status:    stream.Status,
		StartedAt: stream.StartedAt,
		LastError: stream.LastError,
	}

	if stream.Process != nil {
		progress := stream.Process.Progress()
		status.Frame = progress.Frame
		status.FPS = progress.FPS
		status.Bitrate = progress.Bitrate
		status.Time = progress.Time
		status.Speed = progress.Speed
	}

	return status
}

// StreamStatus represents current stream status
type StreamStatus struct {
	ChannelID string    `json:"channel_id"`
	StreamID  string    `json:"stream_id"`
	Status    Status    `json:"status"`
	StartedAt time.Time `json:"started_at"`
	LastError string    `json:"last_error,omitempty"`
	Frame     int64     `json:"frame"`
	FPS       float64   `json:"fps"`
	Bitrate   string    `json:"bitrate"`
	Time      string    `json:"time"`
	Speed     string    `json:"speed"`
}

// monitorStream monitors a stream and handles process exit
func (m *Manager) monitorStream(stream *Stream) {
	if stream.Process == nil {
		return
	}

	// Wait for process to finish
	err := stream.Process.Wait()

	stream.mu.Lock()
	currentStatus := stream.Status
	stream.mu.Unlock()

	// Handle exit
	if currentStatus != StatusStopping {
		// Unexpected exit
		if err != nil {
			stream.setError(fmt.Sprintf("ffmpeg crashed: %v", err))
		} else {
			stream.setError("ffmpeg exited unexpectedly")
		}

		log.Warn().
			Str("channel", stream.ChannelID).
			Str("error", stream.LastError).
			Msg("Stream ended unexpectedly")

		// TODO: Trigger fallback content
	} else {
		stream.mu.Lock()
		stream.Status = StatusIdle
		stream.mu.Unlock()

		log.Info().Str("channel", stream.ChannelID).Msg("Stream stopped cleanly")
	}
}

// setError sets error state on stream
func (s *Stream) setError(err string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.Status = StatusError
	s.LastError = err
}

// GetHLSPath returns the HLS playlist path for a channel
func (m *Manager) GetHLSPath(channelID string) string {
	return filepath.Join(m.hlsDir, channelID, "playlist.m3u8")
}
