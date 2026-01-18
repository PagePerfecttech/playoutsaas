// WebSocket Events
// Real-time event publishing for stream status updates

package stream

import (
	"bytes"
	"encoding/json"
	"net/http"
	"sync"
	"time"

	"github.com/rs/zerolog/log"

	"github.com/playout/worker/internal/ffmpeg"
)

// EventType represents the type of stream event
type EventType string

const (
	EventStreamStarted  EventType = "STREAM_STARTED"
	EventStreamStopped  EventType = "STREAM_STOPPED"
	EventStreamError    EventType = "STREAM_ERROR"
	EventProgressUpdate EventType = "PROGRESS_UPDATE"
	EventContentSwitch  EventType = "CONTENT_SWITCH"
)

// Event represents a stream event
type Event struct {
	Type      EventType              `json:"type"`
	ChannelID string                 `json:"channel_id"`
	StreamID  string                 `json:"stream_id,omitempty"`
	Timestamp time.Time              `json:"timestamp"`
	Data      map[string]interface{} `json:"data,omitempty"`
}

// EventPublisher handles event distribution
type EventPublisher struct {
	subscribers map[string][]chan Event
	apiURL      string
	mu          sync.RWMutex
}

// NewEventPublisher creates a new event publisher
func NewEventPublisher(apiURL string) *EventPublisher {
	return &EventPublisher{
		subscribers: make(map[string][]chan Event),
		apiURL:      apiURL,
	}
}

// Subscribe adds a subscriber for a channel's events
func (p *EventPublisher) Subscribe(channelID string) <-chan Event {
	p.mu.Lock()
	defer p.mu.Unlock()

	ch := make(chan Event, 100)
	p.subscribers[channelID] = append(p.subscribers[channelID], ch)
	return ch
}

// Unsubscribe removes a subscriber
func (p *EventPublisher) Unsubscribe(channelID string, ch <-chan Event) {
	p.mu.Lock()
	defer p.mu.Unlock()

	subs := p.subscribers[channelID]
	for i, sub := range subs {
		if sub == ch {
			p.subscribers[channelID] = append(subs[:i], subs[i+1:]...)
			close(sub)
			break
		}
	}
}

// Publish sends an event to all subscribers
func (p *EventPublisher) Publish(event Event) {
	event.Timestamp = time.Now()

	// Local subscribers
	p.mu.RLock()
	subs := p.subscribers[event.ChannelID]
	p.mu.RUnlock()

	for _, ch := range subs {
		select {
		case ch <- event:
		default:
			log.Warn().
				Str("channel", event.ChannelID).
				Str("type", string(event.Type)).
				Msg("Event channel full, dropping event")
		}
	}

	// Send to API
	go p.sendToAPI(event)
}

// sendToAPI sends event to main API server
func (p *EventPublisher) sendToAPI(event Event) {
	if p.apiURL == "" {
		return
	}

	data, err := json.Marshal(event)
	if err != nil {
		log.Error().Err(err).Msg("Failed to marshal event")
		return
	}

	url := p.apiURL + "/api/worker/events"
	resp, err := http.Post(url, "application/json", bytes.NewReader(data))
	if err != nil {
		log.Error().Err(err).Msg("Failed to send event to API")
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 400 {
		log.Warn().
			Int("status", resp.StatusCode).
			Msg("API rejected event")
	}
}

// PublishStreamStarted publishes stream started event
func (p *EventPublisher) PublishStreamStarted(channelID, streamID string) {
	p.Publish(Event{
		Type:      EventStreamStarted,
		ChannelID: channelID,
		StreamID:  streamID,
		Data: map[string]interface{}{
			"message": "Stream started successfully",
		},
	})
}

// PublishStreamStopped publishes stream stopped event
func (p *EventPublisher) PublishStreamStopped(channelID, streamID string) {
	p.Publish(Event{
		Type:      EventStreamStopped,
		ChannelID: channelID,
		StreamID:  streamID,
		Data: map[string]interface{}{
			"message": "Stream stopped",
		},
	})
}

// PublishStreamError publishes stream error event
func (p *EventPublisher) PublishStreamError(channelID, streamID, errMsg string) {
	p.Publish(Event{
		Type:      EventStreamError,
		ChannelID: channelID,
		StreamID:  streamID,
		Data: map[string]interface{}{
			"error": errMsg,
		},
	})
}

// PublishProgress publishes progress update
func (p *EventPublisher) PublishProgress(channelID, streamID string, progress ffmpeg.Progress) {
	p.Publish(Event{
		Type:      EventProgressUpdate,
		ChannelID: channelID,
		StreamID:  streamID,
		Data: map[string]interface{}{
			"frame":   progress.Frame,
			"fps":     progress.FPS,
			"bitrate": progress.Bitrate,
			"time":    progress.Time,
			"speed":   progress.Speed,
		},
	})
}
