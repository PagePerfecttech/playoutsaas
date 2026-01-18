// Fallback Content System
// Handles slate/fallback content when main stream fails

package stream

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/rs/zerolog/log"

	"github.com/playout/worker/internal/ffmpeg"
)

// FallbackManager handles fallback content
type FallbackManager struct {
	ffmpeg       *ffmpeg.Manager
	hlsDir       string
	slatePath    string
	activeSlates map[string]*ffmpeg.Process
	mu           sync.RWMutex
}

// FallbackConfig configures fallback behavior
type FallbackConfig struct {
	SlatePath    string        // Path to slate video
	MaxDuration  time.Duration // Maximum time to show slate
	RetryDelay   time.Duration // Delay before retrying main content
	RetryCount   int           // Number of retries
}

// NewFallbackManager creates a fallback manager
func NewFallbackManager(ffmpegMgr *ffmpeg.Manager, hlsDir string) *FallbackManager {
	slatePath := os.Getenv("FALLBACK_SLATE_PATH")
	if slatePath == "" {
		slatePath = "/app/assets/slate.mp4"
	}

	return &FallbackManager{
		ffmpeg:       ffmpegMgr,
		hlsDir:       hlsDir,
		slatePath:    slatePath,
		activeSlates: make(map[string]*ffmpeg.Process),
	}
}

// StartSlate starts showing slate/fallback content
func (f *FallbackManager) StartSlate(ctx context.Context, channelID string) error {
	f.mu.Lock()
	
	// Check if slate already running
	if _, exists := f.activeSlates[channelID]; exists {
		f.mu.Unlock()
		log.Debug().Str("channel", channelID).Msg("Slate already running")
		return nil
	}
	f.mu.Unlock()

	log.Info().
		Str("channel", channelID).
		Str("slate", f.slatePath).
		Msg("Starting fallback slate")

	// Verify slate file exists
	if _, err := os.Stat(f.slatePath); os.IsNotExist(err) {
		log.Warn().Msg("Slate file not found, using generated pattern")
		return f.startGeneratedSlate(ctx, channelID)
	}

	// Create HLS output directory
	outputDir := filepath.Join(f.hlsDir, channelID)
	if err := os.MkdirAll(outputDir, 0755); err != nil {
		return err
	}

	// Start FFmpeg with slate
	config := ffmpeg.StreamConfig{
		InputPath:    f.slatePath,
		OutputPath:   outputDir,
		Resolution:   "1920x1080",
		Bitrate:      "2000k",
		FPS:          30,
		Loop:         true,
		SegmentTime:  4,
		PlaylistSize: 6,
	}

	process, err := f.ffmpeg.StartStream(ctx, channelID+"-slate", config)
	if err != nil {
		return err
	}

	f.mu.Lock()
	f.activeSlates[channelID] = process
	f.mu.Unlock()

	return nil
}

// startGeneratedSlate creates a slate with FFmpeg filters (no input file needed)
func (f *FallbackManager) startGeneratedSlate(ctx context.Context, channelID string) error {
	outputDir := filepath.Join(f.hlsDir, channelID)
	if err := os.MkdirAll(outputDir, 0755); err != nil {
		return err
	}

	// Use FFmpeg lavfi to generate a slate pattern
	config := ffmpeg.StreamConfig{
		InputPath:    "color=c=black:s=1920x1080:r=30",
		OutputPath:   outputDir,
		Resolution:   "1920x1080",
		Bitrate:      "1000k",
		FPS:          30,
		Loop:         false, // lavfi doesn't need loop
		SegmentTime:  4,
		PlaylistSize: 6,
	}

	process, err := f.ffmpeg.StartStream(ctx, channelID+"-slate", config)
	if err != nil {
		return err
	}

	f.mu.Lock()
	f.activeSlates[channelID] = process
	f.mu.Unlock()

	return nil
}

// StopSlate stops the fallback slate
func (f *FallbackManager) StopSlate(channelID string) error {
	f.mu.Lock()
	process, exists := f.activeSlates[channelID]
	if !exists {
		f.mu.Unlock()
		return nil
	}
	delete(f.activeSlates, channelID)
	f.mu.Unlock()

	log.Info().Str("channel", channelID).Msg("Stopping fallback slate")

	if process != nil {
		return process.Stop()
	}

	return nil
}

// IsSlateActive checks if slate is running for a channel
func (f *FallbackManager) IsSlateActive(channelID string) bool {
	f.mu.RLock()
	defer f.mu.RUnlock()
	_, exists := f.activeSlates[channelID]
	return exists
}

// SetSlatePath updates the default slate path
func (f *FallbackManager) SetSlatePath(path string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.slatePath = path
}

// GetSlatePath returns current slate path
func (f *FallbackManager) GetSlatePath() string {
	f.mu.RLock()
	defer f.mu.RUnlock()
	return f.slatePath
}

// HandleStreamFailure handles stream failure by starting fallback
func (f *FallbackManager) HandleStreamFailure(ctx context.Context, channelID string, config FallbackConfig) {
	log.Warn().Str("channel", channelID).Msg("Stream failure detected, starting fallback")

	// Start slate
	if err := f.StartSlate(ctx, channelID); err != nil {
		log.Error().Err(err).Str("channel", channelID).Msg("Failed to start fallback slate")
		return
	}

	// If max duration set, schedule stop
	if config.MaxDuration > 0 {
		go func() {
			select {
			case <-time.After(config.MaxDuration):
				f.StopSlate(channelID)
				log.Info().Str("channel", channelID).Msg("Fallback max duration reached")
			case <-ctx.Done():
				return
			}
		}()
	}
}
