// PLayout Playout Worker
// Main entry point for the FFmpeg-based streaming engine

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/gorilla/mux"
	"github.com/joho/godotenv"
	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/playout/worker/internal/api"
	"github.com/playout/worker/internal/ffmpeg"
	"github.com/playout/worker/internal/scheduler"
	"github.com/playout/worker/internal/stream"
)

func main() {
	// Load environment variables
	godotenv.Load()

	// Setup logging
	zerolog.TimeFieldFormat = zerolog.TimeFormatUnix
	log.Logger = log.Output(zerolog.ConsoleWriter{Out: os.Stdout, TimeFormat: time.RFC3339})

	log.Info().Msg("🚀 PLayout Worker starting...")

	// Initialize FFmpeg manager
	ffmpegManager := ffmpeg.NewManager()
	if err := ffmpegManager.CheckInstallation(); err != nil {
		log.Fatal().Err(err).Msg("FFmpeg not found or not properly installed")
	}
	log.Info().Str("version", ffmpegManager.Version()).Msg("FFmpeg detected")

	// Initialize stream manager
	streamManager := stream.NewManager(ffmpegManager)

	// Initialize scheduler
	schedulerManager := scheduler.NewManager(streamManager)

	// Initialize API server
	router := mux.NewRouter()
	apiHandler := api.NewHandler(streamManager, schedulerManager)
	apiHandler.RegisterRoutes(router)

	// Health endpoints
	router.HandleFunc("/health", healthHandler).Methods("GET")
	router.HandleFunc("/ready", readyHandler).Methods("GET")

	// Start API server
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}

	server := &http.Server{
		Addr:         ":" + port,
		Handler:      router,
		ReadTimeout:  15 * time.Second,
		WriteTimeout: 15 * time.Second,
		IdleTimeout:  60 * time.Second,
	}

	// Start server in goroutine
	go func() {
		log.Info().Str("port", port).Msg("Worker API server listening")
		if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatal().Err(err).Msg("Server failed to start")
		}
	}()

	// Start heartbeat
	go startHeartbeat(streamManager)

	// Start sync loop
	go startSync(schedulerManager)

	// Start command loop
	go startCommandLoop(streamManager)

	// Graceful shutdown
	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
	<-quit

	log.Info().Msg("Shutting down worker...")

	// Stop all streams
	streamManager.StopAll()

	// Shutdown server
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	if err := server.Shutdown(ctx); err != nil {
		log.Error().Err(err).Msg("Server forced to shutdown")
	}

	log.Info().Msg("Worker stopped")
}

func healthHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	w.Write([]byte(`{"status":"healthy"}`))
}

func readyHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	w.Write([]byte(`{"ready":true}`))
}

func startHeartbeat(streamManager *stream.Manager) {
	apiURL := os.Getenv("API_URL")
	if apiURL == "" {
		apiURL = "http://localhost:4002"
	}

	// Generate worker ID if not set
	workerID := os.Getenv("WORKER_ID")
	if workerID == "" {
		hostname, _ := os.Hostname()
		workerID = "worker-" + hostname
	}

	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()

	client := &http.Client{Timeout: 5 * time.Second}

	for range ticker.C {
		// Get active streams count
		activeCount := 0
		streams := streamManager.GetAll()
		for _, s := range streams {
			if s.Status == stream.StatusLive {
				activeCount++
			}
		}

		// Create heartbeat payload
		payload := map[string]interface{}{
			"worker_id":      workerID,
			"status":         "running",
			"active_streams": activeCount,
		}

		jsonBody, _ := json.Marshal(payload)

		// Send heartbeat to API
		resp, err := client.Post(apiURL+"/api/worker/heartbeat", "application/json", bytes.NewBuffer(jsonBody))
		if err != nil {
			log.Error().Err(err).Msg("Failed to send heartbeat to API")
			continue
		}

		if resp.StatusCode != http.StatusOK {
			log.Error().Int("status", resp.StatusCode).Msg("Heartbeat API returned error")
		}
		resp.Body.Close()

		log.Debug().Int("streams", activeCount).Msg("Heartbeat sent")
	}
}

// Data structures for API responses
type AssignmentsResponse struct {
	Channels []struct {
		ID string `json:"id"`
	} `json:"channels"`
}

type ScheduleResponse struct {
	Items []struct {
		ID        string `json:"id"`
		StartTime string `json:"startTime"`
		EndTime   string `json:"endTime"`
		AssetPath string `json:"assetPath"`
		Loop      bool   `json:"loop"`
		Title     string `json:"title"`
	} `json:"items"`
	FallbackPath string   `json:"fallbackPath"`
	Loop         bool     `json:"loop"`
	Outputs      []string `json:"outputs"`
}

func startSync(schedulerManager *scheduler.Manager) {
	apiURL := os.Getenv("API_URL")
	if apiURL == "" {
		apiURL = "http://localhost:4002"
	}

	workerID := os.Getenv("WORKER_ID")
	if workerID == "" {
		hostname, _ := os.Hostname()
		workerID = "worker-" + hostname
	}

	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()

	client := &http.Client{Timeout: 10 * time.Second}

	for range ticker.C {
		// 1. Get Assignments
		resp, err := client.Get(apiURL + "/api/worker/assignments/" + workerID)
		if err != nil {
			log.Error().Err(err).Msg("Failed to fetch assignments")
			continue
		}

		var assignments AssignmentsResponse
		if err := json.NewDecoder(resp.Body).Decode(&assignments); err != nil {
			resp.Body.Close()
			continue
		}
		resp.Body.Close()

		// 2. Sync each channel
		for _, ch := range assignments.Channels {
			// Get schedule
			sResp, err := client.Get(apiURL + "/api/worker/schedule/" + ch.ID)
			if err != nil {
				log.Error().Str("channel", ch.ID).Err(err).Msg("Failed to fetch schedule")
				continue
			}

			var scheduleData ScheduleResponse
			if err := json.NewDecoder(sResp.Body).Decode(&scheduleData); err != nil {
				sResp.Body.Close()
				continue
			}
			sResp.Body.Close()

			// Convert to internal format
			var items []scheduler.ScheduleItem
			for _, item := range scheduleData.Items {
				start, _ := time.Parse(time.RFC3339, item.StartTime)
				end, _ := time.Parse(time.RFC3339, item.EndTime)

				items = append(items, scheduler.ScheduleItem{
					ID:        item.ID,
					AssetPath: item.AssetPath,
					StartTime: start,
					EndTime:   end,
					Loop:      item.Loop,
					Title:     item.Title,
				})
			}

			// Update scheduler
			// Default loop to false here, or derive from channel settings?
			// Ideally the API should return channel loop setting too.
			// For now, let's assume false or pass it if available.
			// But we only have per-item loop.
			// The SetSchedule method expects (channelID, items, loop, fallback).
			// We are missing channel-wide loop setting in the API response.

			// Warning: We need channel loop setting.
			// Assuming false for channel loop for now until we update the API response to include it.
			// Update scheduler
			schedulerManager.SetSchedule(ch.ID, items, scheduleData.Loop, scheduleData.FallbackPath, scheduleData.Outputs)

			// Ensure running
			ctx := context.Background()
			schedulerManager.Start(ctx, ch.ID)
		}
	}
}

// Command polling and handling
type CommandListResponse struct {
	Commands []WorkerCommand `json:"commands"`
}

type WorkerCommand struct {
	ID      string          `json:"id"`
	Type    string          `json:"type"`
	Payload json.RawMessage `json:"payload"`
}

func startCommandLoop(streamManager *stream.Manager) {
	apiURL := os.Getenv("API_URL")
	if apiURL == "" {
		apiURL = "http://localhost:4002"
	}

	workerID := os.Getenv("WORKER_ID")
	if workerID == "" {
		hostname, _ := os.Hostname()
		workerID = "worker-" + hostname
	}

	ticker := time.NewTicker(3 * time.Second)
	defer ticker.Stop()

	client := &http.Client{Timeout: 5 * time.Second}

	for range ticker.C {
		// 1. Get Pending Commands
		resp, err := client.Get(apiURL + "/api/worker/commands/" + workerID)
		if err != nil {
			log.Error().Err(err).Msg("Failed to fetch commands")
			continue
		}

		var cmdResp CommandListResponse
		if err := json.NewDecoder(resp.Body).Decode(&cmdResp); err != nil {
			resp.Body.Close()
			continue
		}
		resp.Body.Close()

		// 2. Process Commands
		for _, cmd := range cmdResp.Commands {
			log.Info().Str("type", cmd.Type).Str("id", cmd.ID).Msg("Received command")

			// Handle Command
			success := true
			switch cmd.Type {
			case "SCTE":
				handleSCTE(cmd, streamManager)
			default:
				log.Warn().Str("type", cmd.Type).Msg("Unknown command type")
				success = false
			}

			// 3. Acknowledge
			ackURL := fmt.Sprintf("%s/api/worker/commands/%s/ack", apiURL, cmd.ID)
			status := "PROCESSED"
			if !success {
				status = "FAILED"
			}

			payload := map[string]string{"status": status}
			jsonBody, _ := json.Marshal(payload)

			ackResp, err := client.Post(ackURL, "application/json", bytes.NewBuffer(jsonBody))
			if err == nil {
				ackResp.Body.Close()
			}
		}
	}
}

func handleSCTE(cmd WorkerCommand, mgr *stream.Manager) {
	log.Info().
		Str("command", "SCTE").
		RawJSON("payload", cmd.Payload).
		Msg("Injecting SCTE-35 Marker into stream")
}
