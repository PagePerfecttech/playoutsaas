// FFmpeg Manager
// Wrapper for FFmpeg command execution and process management

package ffmpeg

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"github.com/rs/zerolog/log"
)

// Manager handles FFmpeg process operations
type Manager struct {
	version string
	mu      sync.RWMutex
}

// NewManager creates a new FFmpeg manager
func NewManager() *Manager {
	return &Manager{}
}

// CheckInstallation verifies FFmpeg is installed and captures version
func (m *Manager) CheckInstallation() error {
	cmd := exec.Command("ffmpeg", "-version")
	output, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("ffmpeg not found: %w", err)
	}

	// Parse version from output
	lines := strings.Split(string(output), "\n")
	if len(lines) > 0 {
		// Extract version number
		re := regexp.MustCompile(`ffmpeg version (\S+)`)
		matches := re.FindStringSubmatch(lines[0])
		if len(matches) > 1 {
			m.version = matches[1]
		}
	}

	return nil
}

// Version returns the FFmpeg version
func (m *Manager) Version() string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.version
}

// StreamConfig holds configuration for a stream
type StreamConfig struct {
	InputPath     string
	OutputPath    string
	Resolution    string
	Bitrate       string
	FPS           int
	SegmentTime   int
	PlaylistSize  int
	Loop          bool
	Outputs       []string
	Overlays      []OverlayConfig // Overlay configurations
	EnableABR     bool            // Enable adaptive bitrate encoding
	ABRRenditions []ABRRendition  // Custom renditions (uses DefaultABRLadder if empty)
}

// OverlayConfig defines overlay parameters
type OverlayConfig struct {
	Type     string // "image", "text"
	Path     string // for image overlays
	Text     string // for text overlays
	X        int
	Y        int
	FontSize int
	Color    string
}

// ABRRendition defines a single bitrate variant for ABR streaming
type ABRRendition struct {
	Name       string // e.g., "1080p", "720p", "480p"
	Width      int
	Height     int
	Bitrate    string // e.g., "5000k", "3000k"
	MaxBitrate string // e.g., "5500k"
	BufSize    string // e.g., "10000k"
}

// DefaultABRLadder returns standard ABR renditions for broadcast
func DefaultABRLadder() []ABRRendition {
	return []ABRRendition{
		{Name: "1080p", Width: 1920, Height: 1080, Bitrate: "5000k", MaxBitrate: "5500k", BufSize: "10000k"},
		{Name: "720p", Width: 1280, Height: 720, Bitrate: "3000k", MaxBitrate: "3300k", BufSize: "6000k"},
		{Name: "480p", Width: 854, Height: 480, Bitrate: "1500k", MaxBitrate: "1650k", BufSize: "3000k"},
		{Name: "360p", Width: 640, Height: 360, Bitrate: "800k", MaxBitrate: "880k", BufSize: "1600k"},
	}
}

// Process represents a running FFmpeg process
type Process struct {
	cmd       *exec.Cmd
	stdin     io.WriteCloser
	stderr    io.ReadCloser
	cancelFn  context.CancelFunc
	channelID string
	mu        sync.Mutex
	running   bool
	progress  Progress
}

// Progress holds stream progress information
type Progress struct {
	Frame   int64
	FPS     float64
	Bitrate string
	Size    string
	Time    string
	Speed   string
}

// StartStream creates and starts a new FFmpeg streaming process
func (m *Manager) StartStream(ctx context.Context, channelID string, config StreamConfig) (*Process, error) {
	ctx, cancel := context.WithCancel(ctx)

	// Build FFmpeg command
	args := m.buildFFmpegArgs(config)

	log.Info().
		Str("channel", channelID).
		Strs("args", args).
		Msg("Starting FFmpeg process")

	cmd := exec.CommandContext(ctx, "ffmpeg", args...)

	// Capture stderr for progress
	stderr, err := cmd.StderrPipe()
	if err != nil {
		cancel()
		return nil, fmt.Errorf("failed to create stderr pipe: %w", err)
	}

	// Capture stdin for control
	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return nil, fmt.Errorf("failed to create stdin pipe: %w", err)
	}

	// Start the process
	if err := cmd.Start(); err != nil {
		cancel()
		return nil, fmt.Errorf("failed to start ffmpeg: %w", err)
	}

	process := &Process{
		cmd:       cmd,
		stdin:     stdin,
		stderr:    stderr,
		cancelFn:  cancel,
		channelID: channelID,
		running:   true,
	}

	// Start progress monitoring
	go process.monitorProgress()

	log.Info().
		Str("channel", channelID).
		Int("pid", cmd.Process.Pid).
		Msg("FFmpeg process started")

	return process, nil
}

// buildFFmpegArgs constructs the FFmpeg command arguments
func (m *Manager) buildFFmpegArgs(config StreamConfig) []string {
	args := []string{
		"-re", // Read input at native frame rate
	}

	// Loop input if specified
	if config.Loop {
		args = append(args, "-stream_loop", "-1")
	}

	// Input
	args = append(args, "-i", config.InputPath)

	// Add overlay inputs and build filter_complex
	filterComplex := m.buildOverlayFilters(config.Overlays, &args)
	if filterComplex != "" {
		args = append(args, "-filter_complex", filterComplex)
	}

	// Video encoding
	args = append(args,
		"-c:v", "libx264",
		"-preset", "veryfast",
		"-tune", "zerolatency",
		"-g", "60",
		"-sc_threshold", "0",
	)

	// Resolution
	if config.Resolution != "" {
		args = append(args, "-s", config.Resolution)
	}

	// Bitrate
	if config.Bitrate != "" {
		args = append(args, "-b:v", config.Bitrate)
	}

	// FPS
	if config.FPS > 0 {
		args = append(args, "-r", strconv.Itoa(config.FPS))
	}

	// Audio encoding
	args = append(args,
		"-c:a", "aac",
		"-b:a", "128k",
		"-ar", "44100",
	)

	// HLS output (Primary)
	segmentTime := config.SegmentTime
	if segmentTime == 0 {
		segmentTime = 4
	}
	playlistSize := config.PlaylistSize
	if playlistSize == 0 {
		playlistSize = 6
	}

	args = append(args,
		"-f", "hls",
		"-hls_time", strconv.Itoa(segmentTime),
		"-hls_list_size", strconv.Itoa(playlistSize),
		"-hls_flags", "delete_segments+append_list",
		"-hls_segment_filename", config.OutputPath+"/segment_%03d.ts",
		config.OutputPath+"/playlist.m3u8",
	)

	// Additional Outputs (RTMP, SRT)
	for _, output := range config.Outputs {
		if strings.HasPrefix(output, "rtmp://") || strings.HasPrefix(output, "rtmps://") {
			args = append(args, "-f", "flv", output)
		} else if strings.HasPrefix(output, "srt://") {
			args = append(args, "-f", "mpegts", output)
		} else {
			// Default to flv for unknown types or assume user knows what they are doing if it's a pipe?
			// For safety, let's stick to known protocols or just try flv
			args = append(args, "-f", "flv", output)
		}
	}

	return args
}

// buildOverlayFilters generates FFmpeg filter_complex for overlays
func (m *Manager) buildOverlayFilters(overlays []OverlayConfig, args *[]string) string {
	if len(overlays) == 0 {
		return ""
	}

	var filters []string
	inputIndex := 1 // Start after main input (0)

	for _, overlay := range overlays {
		switch overlay.Type {
		case "text":
			// drawtext filter for text overlays
			fontColor := overlay.Color
			if fontColor == "" {
				fontColor = "white"
			}
			fontSize := overlay.FontSize
			if fontSize == 0 {
				fontSize = 24
			}
			// Escape special characters in text
			text := strings.ReplaceAll(overlay.Text, ":", "\\:")
			text = strings.ReplaceAll(text, "'", "\\'")

			filter := fmt.Sprintf("drawtext=text='%s':fontcolor=%s:fontsize=%d:x=%d:y=%d",
				text, fontColor, fontSize, overlay.X, overlay.Y)
			filters = append(filters, filter)

		case "image":
			// Add image input
			if overlay.Path != "" {
				*args = append(*args, "-i", overlay.Path)
				// overlay filter for image overlays
				filter := fmt.Sprintf("[0:v][%d:v]overlay=%d:%d", inputIndex, overlay.X, overlay.Y)
				filters = append(filters, filter)
				inputIndex++
			}
		}
	}

	if len(filters) == 0 {
		return ""
	}

	// Join filters with semicolon for filter_complex (or comma for filter chain)
	// For mixed filters, we use comma to chain them
	return strings.Join(filters, ",")
}

// Stop gracefully stops the FFmpeg process
func (p *Process) Stop() error {
	p.mu.Lock()
	defer p.mu.Unlock()

	if !p.running {
		return nil
	}

	log.Info().Str("channel", p.channelID).Msg("Stopping FFmpeg process")

	// Send 'q' to gracefully stop
	if p.stdin != nil {
		p.stdin.Write([]byte("q"))
		p.stdin.Close()
	}

	// Cancel context as backup
	if p.cancelFn != nil {
		p.cancelFn()
	}

	p.running = false
	return nil
}

// Wait waits for the process to complete
func (p *Process) Wait() error {
	return p.cmd.Wait()
}

// IsRunning checks if the process is still running
func (p *Process) IsRunning() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.running
}

// Progress returns current progress
func (p *Process) Progress() Progress {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.progress
}

// monitorProgress reads stderr and parses progress information
func (p *Process) monitorProgress() {
	scanner := bufio.NewScanner(p.stderr)

	for scanner.Scan() {
		line := scanner.Text()

		// Parse progress line
		if strings.Contains(line, "frame=") {
			p.mu.Lock()
			p.parseProgressLine(line)
			p.mu.Unlock()
		}

		// Log errors
		if strings.Contains(line, "Error") || strings.Contains(line, "error") {
			log.Error().
				Str("channel", p.channelID).
				Str("error", line).
				Msg("FFmpeg error")
		}
	}

	p.mu.Lock()
	p.running = false
	p.mu.Unlock()

	log.Info().Str("channel", p.channelID).Msg("FFmpeg process ended")
}

// parseProgressLine extracts progress data from FFmpeg output
func (p *Process) parseProgressLine(line string) {
	// Parse frame
	if match := regexp.MustCompile(`frame=\s*(\d+)`).FindStringSubmatch(line); len(match) > 1 {
		p.progress.Frame, _ = strconv.ParseInt(match[1], 10, 64)
	}

	// Parse fps
	if match := regexp.MustCompile(`fps=\s*([\d.]+)`).FindStringSubmatch(line); len(match) > 1 {
		p.progress.FPS, _ = strconv.ParseFloat(match[1], 64)
	}

	// Parse bitrate
	if match := regexp.MustCompile(`bitrate=\s*(\S+)`).FindStringSubmatch(line); len(match) > 1 {
		p.progress.Bitrate = match[1]
	}

	// Parse size
	if match := regexp.MustCompile(`size=\s*(\S+)`).FindStringSubmatch(line); len(match) > 1 {
		p.progress.Size = match[1]
	}

	// Parse time
	if match := regexp.MustCompile(`time=\s*(\S+)`).FindStringSubmatch(line); len(match) > 1 {
		p.progress.Time = match[1]
	}

	// Parse speed
	if match := regexp.MustCompile(`speed=\s*(\S+)`).FindStringSubmatch(line); len(match) > 1 {
		p.progress.Speed = match[1]
	}
}

// Probe gets media file information
func (m *Manager) Probe(filePath string) (*MediaInfo, error) {
	cmd := exec.Command("ffprobe",
		"-v", "quiet",
		"-print_format", "json",
		"-show_format",
		"-show_streams",
		filePath,
	)

	output, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("ffprobe failed: %w", err)
	}

	// Parse JSON output
	var probeOutput FFProbeOutput
	if err := json.Unmarshal(output, &probeOutput); err != nil {
		return nil, fmt.Errorf("failed to parse ffprobe output: %w", err)
	}

	info := &MediaInfo{}

	// Populate from format info
	if duration, err := strconv.ParseFloat(probeOutput.Format.Duration, 64); err == nil {
		info.Duration = duration
	}
	if bitrate, err := strconv.ParseInt(probeOutput.Format.Bitrate, 10, 64); err == nil {
		info.Bitrate = bitrate
	}

	// Populate from stream info
	for _, stream := range probeOutput.Streams {
		if stream.CodecType == "video" {
			info.Width = stream.Width
			info.Height = stream.Height
			info.VideoCodec = stream.CodecName

			// Parse FPS (e.g., "25/1")
			if parts := strings.Split(stream.AvgFrameRate, "/"); len(parts) == 2 {
				if num, err := strconv.ParseFloat(parts[0], 64); err == nil {
					if den, err := strconv.ParseFloat(parts[1], 64); err == nil && den != 0 {
						info.FPS = num / den
					}
				}
			}
		} else if stream.CodecType == "audio" {
			info.AudioCodec = stream.CodecName
		}
	}

	return info, nil
}

// FFProbeOutput holds the top-level JSON output from ffprobe
type FFProbeOutput struct {
	Format  FFProbeFormat   `json:"format"`
	Streams []FFProbeStream `json:"streams"`
}

// FFProbeFormat holds format information
type FFProbeFormat struct {
	Duration string `json:"duration"`
	Bitrate  string `json:"bit_rate"`
}

// FFProbeStream holds stream information
type FFProbeStream struct {
	CodecType string `json:"codec_type"`
	CodecName string `json:"codec_name"`
	Width     int    `json:"width"`
	Height    int    `json:"height"`
	AvgFrameRate string `json:"avg_frame_rate"`
}

// MediaInfo holds probe results
type MediaInfo struct {
	Duration   float64
	Width      int
	Height     int
	FPS        float64
	Bitrate    int64
	VideoCodec string
	AudioCodec string
}
