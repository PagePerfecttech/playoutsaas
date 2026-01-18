// API Handler
// HTTP API for worker control

package api

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/gorilla/mux"
	"github.com/rs/zerolog/log"

	"github.com/playout/worker/internal/scheduler"
	"github.com/playout/worker/internal/stream"
)

// Handler handles HTTP API requests
type Handler struct {
	streamMgr    *stream.Manager
	schedulerMgr *scheduler.Manager
}

// NewHandler creates a new API handler
func NewHandler(streamMgr *stream.Manager, schedulerMgr *scheduler.Manager) *Handler {
	return &Handler{
		streamMgr:    streamMgr,
		schedulerMgr: schedulerMgr,
	}
}

// RegisterRoutes registers API routes
func (h *Handler) RegisterRoutes(r *mux.Router) {
	// Stream control
	r.HandleFunc("/stream/start", h.startStream).Methods("POST")
	r.HandleFunc("/stream/stop", h.stopStream).Methods("POST")
	r.HandleFunc("/stream/status/{channelId}", h.getStreamStatus).Methods("GET")
	r.HandleFunc("/streams", h.listStreams).Methods("GET")

	// Schedule
	r.HandleFunc("/schedule/{channelId}", h.setSchedule).Methods("POST")
	r.HandleFunc("/schedule/{channelId}", h.getSchedule).Methods("GET")
	r.HandleFunc("/schedule/{channelId}/current", h.getCurrentItem).Methods("GET")

	// SCTE-35 Triggers
	r.HandleFunc("/scte/{channelId}", h.triggerScte).Methods("POST")

	// Overlays
	r.HandleFunc("/overlays/{channelId}", h.updateOverlays).Methods("POST")

	// Metrics
	r.HandleFunc("/metrics", h.getMetrics).Methods("GET")
}

// StartStreamRequest represents the start stream request
type StartStreamRequest struct {
	ChannelID   string   `json:"channel_id"`
	InputPath   string   `json:"input_path"`
	Resolution  string   `json:"resolution"`
	Bitrate     string   `json:"bitrate"`
	FPS         int      `json:"fps"`
	Loop        bool     `json:"loop"`
	FallbackURL string   `json:"fallback_url"`
	Outputs     []string `json:"outputs"`
}

// startStream handles stream start requests
func (h *Handler) startStream(w http.ResponseWriter, r *http.Request) {
	var req StartStreamRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		h.jsonError(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	if req.ChannelID == "" || req.InputPath == "" {
		h.jsonError(w, "channel_id and input_path are required", http.StatusBadRequest)
		return
	}

	log.Info().
		Str("channel", req.ChannelID).
		Str("input", req.InputPath).
		Msg("Start stream request received")

	config := stream.Config{
		ChannelID:   req.ChannelID,
		InputPath:   req.InputPath,
		Resolution:  req.Resolution,
		Bitrate:     req.Bitrate,
		FPS:         req.FPS,
		Loop:        req.Loop,
		FallbackURL: req.FallbackURL,
		Outputs:     req.Outputs,
	}

	// Set defaults
	if config.Resolution == "" {
		config.Resolution = "1920x1080"
	}
	if config.Bitrate == "" {
		config.Bitrate = "4000k"
	}
	if config.FPS == 0 {
		config.FPS = 30
	}

	ctx := context.Background()
	streamObj, err := h.streamMgr.Start(ctx, config)
	if err != nil {
		log.Error().Err(err).Str("channel", req.ChannelID).Msg("Failed to start stream")
		h.jsonError(w, err.Error(), http.StatusInternalServerError)
		return
	}

	h.jsonResponse(w, map[string]interface{}{
		"message":   "Stream started",
		"stream_id": streamObj.ID,
		"status":    streamObj.Status,
		"hls_path":  h.streamMgr.GetHLSPath(req.ChannelID),
	})
}

// StopStreamRequest represents the stop stream request
type StopStreamRequest struct {
	ChannelID string `json:"channel_id"`
}

// stopStream handles stream stop requests
func (h *Handler) stopStream(w http.ResponseWriter, r *http.Request) {
	var req StopStreamRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		h.jsonError(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	if req.ChannelID == "" {
		h.jsonError(w, "channel_id is required", http.StatusBadRequest)
		return
	}

	log.Info().Str("channel", req.ChannelID).Msg("Stop stream request received")

	if err := h.streamMgr.Stop(req.ChannelID); err != nil {
		h.jsonError(w, err.Error(), http.StatusInternalServerError)
		return
	}

	h.jsonResponse(w, map[string]string{
		"message": "Stream stopping",
	})
}

// getStreamStatus returns stream status
func (h *Handler) getStreamStatus(w http.ResponseWriter, r *http.Request) {
	vars := mux.Vars(r)
	channelID := vars["channelId"]

	status := h.streamMgr.GetStatus(channelID)
	if status == nil {
		h.jsonError(w, "Stream not found", http.StatusNotFound)
		return
	}

	h.jsonResponse(w, status)
}

// listStreams returns all active streams
func (h *Handler) listStreams(w http.ResponseWriter, r *http.Request) {
	streams := h.streamMgr.GetAll()

	result := make([]map[string]interface{}, len(streams))
	for i, s := range streams {
		result[i] = map[string]interface{}{
			"stream_id":  s.ID,
			"channel_id": s.ChannelID,
			"status":     s.Status,
			"started_at": s.StartedAt,
		}
	}

	h.jsonResponse(w, map[string]interface{}{
		"streams": result,
		"count":   len(streams),
	})
}

// SetScheduleRequest represents set schedule request
type SetScheduleRequest struct {
	Items        []scheduler.ScheduleItem `json:"items"`
	Loop         bool                     `json:"loop"`
	FallbackPath string                   `json:"fallback_path"`
	Outputs      []string                 `json:"outputs"`
}

// setSchedule sets channel schedule
func (h *Handler) setSchedule(w http.ResponseWriter, r *http.Request) {
	vars := mux.Vars(r)
	channelID := vars["channelId"]

	var req SetScheduleRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		h.jsonError(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	h.schedulerMgr.SetSchedule(channelID, req.Items, req.Loop, req.FallbackPath, req.Outputs)

	h.jsonResponse(w, map[string]string{
		"message": "Schedule updated",
	})
}

// getSchedule returns channel schedule
func (h *Handler) getSchedule(w http.ResponseWriter, r *http.Request) {
	vars := mux.Vars(r)
	channelID := vars["channelId"]

	current := h.schedulerMgr.GetCurrent(channelID)
	upcoming := h.schedulerMgr.GetUpcoming(channelID, 10)

	h.jsonResponse(w, map[string]interface{}{
		"current":  current,
		"upcoming": upcoming,
	})
}

// getCurrentItem returns current playing item
func (h *Handler) getCurrentItem(w http.ResponseWriter, r *http.Request) {
	vars := mux.Vars(r)
	channelID := vars["channelId"]

	current := h.schedulerMgr.GetCurrent(channelID)
	if current == nil {
		h.jsonError(w, "No current item", http.StatusNotFound)
		return
	}

	h.jsonResponse(w, current)
}

// getMetrics returns worker metrics
func (h *Handler) getMetrics(w http.ResponseWriter, r *http.Request) {
	streams := h.streamMgr.GetAll()

	liveCount := 0
	for _, s := range streams {
		if s.Status == stream.StatusLive {
			liveCount++
		}
	}

	h.jsonResponse(w, map[string]interface{}{
		"total_streams": len(streams),
		"live_streams":  liveCount,
		"worker_status": "running",
	})
}

// jsonResponse writes JSON response
func (h *Handler) jsonResponse(w http.ResponseWriter, data interface{}) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(data)
}

// jsonError writes JSON error response
func (h *Handler) jsonError(w http.ResponseWriter, message string, status int) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]string{"error": message})
}

// ==========================================
// SCTE-35 HANDLERS
// ==========================================

// ScteRequest represents SCTE-35 trigger request
type ScteRequest struct {
	Type          string `json:"type"` // splice_insert, splice_null, time_signal
	SpliceEventID string `json:"splice_event_id"`
	Duration      int    `json:"duration"`
	AutoReturn    bool   `json:"auto_return"`
}

// triggerScte handles SCTE-35 marker injection
func (h *Handler) triggerScte(w http.ResponseWriter, r *http.Request) {
	vars := mux.Vars(r)
	channelID := vars["channelId"]

	var req ScteRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		h.jsonError(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	log.Info().
		Str("channel", channelID).
		Str("type", req.Type).
		Str("spliceEventId", req.SpliceEventID).
		Int("duration", req.Duration).
		Msg("SCTE-35 trigger received")

	// TODO: Inject SCTE-35 into FFmpeg pipeline via stdin or metadata
	// For now, log and return success
	// In production, this would signal the FFmpeg process to insert SCTE markers

	h.jsonResponse(w, map[string]interface{}{
		"message":         "SCTE-35 trigger received",
		"channel_id":      channelID,
		"splice_event_id": req.SpliceEventID,
		"type":            req.Type,
		"duration":        req.Duration,
	})
}

// ==========================================
// OVERLAY HANDLERS
// ==========================================

// OverlayRequest represents overlay update request
type OverlayRequest struct {
	Overlays []struct {
		Type     string `json:"type"` // text, image
		Text     string `json:"text,omitempty"`
		Path     string `json:"path,omitempty"`
		X        int    `json:"x"`
		Y        int    `json:"y"`
		FontSize int    `json:"fontSize,omitempty"`
		Color    string `json:"color,omitempty"`
	} `json:"overlays"`
}

// updateOverlays handles live overlay updates
func (h *Handler) updateOverlays(w http.ResponseWriter, r *http.Request) {
	vars := mux.Vars(r)
	channelID := vars["channelId"]

	var req OverlayRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		h.jsonError(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	log.Info().
		Str("channel", channelID).
		Int("overlayCount", len(req.Overlays)).
		Msg("Overlay update received")

	// TODO: In production, this would update overlays on running FFmpeg process
	// This requires FFmpeg re-encoding or using zmq/sendcmd filters

	h.jsonResponse(w, map[string]interface{}{
		"message":      "Overlays updated",
		"channel_id":   channelID,
		"overlayCount": len(req.Overlays),
	})
}
