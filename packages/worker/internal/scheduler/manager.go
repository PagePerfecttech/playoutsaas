// Scheduler
// Handles playlist scheduling and content switching

package scheduler

import (
	"context"
	"sync"
	"time"

	"github.com/rs/zerolog/log"

	"github.com/playout/worker/internal/stream"
)

// Manager handles schedule execution
type Manager struct {
	streamMgr *stream.Manager
	schedules map[string]*Schedule
	mu        sync.RWMutex
	stopCh    chan struct{}
}

// Schedule represents a channel's schedule
type Schedule struct {
	ChannelID    string
	Items        []ScheduleItem
	CurrentIdx   int
	Running      bool
	Loop         bool
	FallbackPath string
	Outputs      []string
	mu           sync.Mutex
}

// ScheduleItem represents a scheduled content item
type ScheduleItem struct {
	ID        string
	AssetPath string
	StartTime time.Time
	EndTime   time.Time
	Duration  time.Duration
	Loop      bool
	Title     string
}

// NewManager creates a new scheduler manager
func NewManager(streamMgr *stream.Manager) *Manager {
	return &Manager{
		streamMgr: streamMgr,
		schedules: make(map[string]*Schedule),
		stopCh:    make(chan struct{}),
	}
}

// SetSchedule sets the schedule for a channel
func (m *Manager) SetSchedule(channelID string, items []ScheduleItem, loop bool, fallbackPath string, outputs []string) {
	m.mu.Lock()
	defer m.mu.Unlock()

	schedule := &Schedule{
		ChannelID:    channelID,
		Items:        items,
		CurrentIdx:   -1,
		Running:      false,
		Loop:         loop,
		FallbackPath: fallbackPath,
		Outputs:      outputs,
	}

	m.schedules[channelID] = schedule

	log.Info().
		Str("channel", channelID).
		Int("items", len(items)).
		Bool("loop", loop).
		Str("fallback", fallbackPath).
		Msg("Schedule set")
}

// Start starts schedule execution for a channel
func (m *Manager) Start(ctx context.Context, channelID string) error {
	m.mu.RLock()
	schedule, ok := m.schedules[channelID]
	m.mu.RUnlock()

	if !ok {
		log.Warn().Str("channel", channelID).Msg("No schedule found, using continuous mode")
		return nil
	}

	schedule.mu.Lock()
	if schedule.Running {
		schedule.mu.Unlock()
		return nil
	}
	schedule.Running = true
	schedule.mu.Unlock()

	go m.runSchedule(ctx, schedule)

	return nil
}

// Stop stops schedule execution for a channel
func (m *Manager) Stop(channelID string) {
	m.mu.RLock()
	schedule, ok := m.schedules[channelID]
	m.mu.RUnlock()

	if !ok {
		return
	}

	schedule.mu.Lock()
	schedule.Running = false
	schedule.mu.Unlock()
}

// GetCurrent returns the current playing item
func (m *Manager) GetCurrent(channelID string) *ScheduleItem {
	m.mu.RLock()
	schedule, ok := m.schedules[channelID]
	m.mu.RUnlock()

	if !ok {
		return nil
	}

	schedule.mu.Lock()
	defer schedule.mu.Unlock()

	if schedule.CurrentIdx < 0 || schedule.CurrentIdx >= len(schedule.Items) {
		return nil
	}

	return &schedule.Items[schedule.CurrentIdx]
}

// GetUpcoming returns upcoming items
func (m *Manager) GetUpcoming(channelID string, count int) []ScheduleItem {
	m.mu.RLock()
	schedule, ok := m.schedules[channelID]
	m.mu.RUnlock()

	if !ok {
		return nil
	}

	schedule.mu.Lock()
	defer schedule.mu.Unlock()

	start := schedule.CurrentIdx + 1
	if start < 0 {
		start = 0
	}

	end := start + count
	if end > len(schedule.Items) {
		end = len(schedule.Items)
	}

	if start >= len(schedule.Items) {
		return nil
	}

	result := make([]ScheduleItem, end-start)
	copy(result, schedule.Items[start:end])
	return result
}

// runSchedule executes the schedule loop
func (m *Manager) runSchedule(ctx context.Context, schedule *Schedule) {
	log.Info().Str("channel", schedule.ChannelID).Msg("Schedule execution started")

	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-m.stopCh:
			return
		case now := <-ticker.C:
			schedule.mu.Lock()
			if !schedule.Running {
				schedule.mu.Unlock()
				return
			}

			// Find current item based on time
			for i, item := range schedule.Items {
				if now.After(item.StartTime) && now.Before(item.EndTime) {
					if schedule.CurrentIdx != i {
						schedule.CurrentIdx = i
						schedule.mu.Unlock()

						// Switch to new content
						m.switchContent(schedule.ChannelID, item)
						continue
					}
					break
				}
			}
			schedule.mu.Unlock()
		}
	}
}

// switchContent switches the playing content
func (m *Manager) switchContent(channelID string, item ScheduleItem) {
	log.Info().
		Str("channel", channelID).
		Str("title", item.Title).
		Str("asset", item.AssetPath).
		Msg("Switching content")

	// Get current stream
	currentStream := m.streamMgr.Get(channelID)
	if currentStream == nil {
		return
	}

	// Stop current stream
	m.streamMgr.Stop(channelID)

	// Wait a moment
	time.Sleep(500 * time.Millisecond)

	// Start new stream with new content
	config := stream.Config{
		ChannelID:  channelID,
		InputPath:  item.AssetPath,
		Loop:       item.Loop,
		Resolution: "1920x1080",
		Bitrate:    "4000k",
		FPS:        30,
	}

	ctx := context.Background()
	if _, err := m.streamMgr.Start(ctx, config); err != nil {
		log.Error().
			Err(err).
			Str("channel", channelID).
			Msg("Failed to switch content")
	}
}

// AddItem adds an item to the schedule
func (m *Manager) AddItem(channelID string, item ScheduleItem) {
	m.mu.Lock()
	defer m.mu.Unlock()

	schedule, ok := m.schedules[channelID]
	if !ok {
		schedule = &Schedule{
			ChannelID:  channelID,
			Items:      make([]ScheduleItem, 0),
			CurrentIdx: -1,
		}
		m.schedules[channelID] = schedule
	}

	schedule.mu.Lock()
	schedule.Items = append(schedule.Items, item)
	schedule.mu.Unlock()

	log.Debug().
		Str("channel", channelID).
		Str("item", item.Title).
		Msg("Schedule item added")
}

// RemoveItem removes an item from the schedule
func (m *Manager) RemoveItem(channelID string, itemID string) bool {
	m.mu.RLock()
	schedule, ok := m.schedules[channelID]
	m.mu.RUnlock()

	if !ok {
		return false
	}

	schedule.mu.Lock()
	defer schedule.mu.Unlock()

	for i, item := range schedule.Items {
		if item.ID == itemID {
			schedule.Items = append(schedule.Items[:i], schedule.Items[i+1:]...)
			return true
		}
	}

	return false
}

// ClearSchedule clears all items from a channel's schedule
func (m *Manager) ClearSchedule(channelID string) {
	m.mu.Lock()
	defer m.mu.Unlock()

	if schedule, ok := m.schedules[channelID]; ok {
		schedule.mu.Lock()
		schedule.Items = nil
		schedule.CurrentIdx = -1
		schedule.mu.Unlock()
	}
}
