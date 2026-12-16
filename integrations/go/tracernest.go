// Package tracernest provides a zero-dependency Go log/slog.Handler that ships
// structured logs to a TracerNest server via POST /api/logs/ingest.
//
// Usage:
//
//	h := tracernest.NewHandler(tracernest.Config{
//		Endpoint: "http://127.0.0.1:4321/tracernest-logger/api/logs/ingest",
//		APIKey:   "your-32-char-master-key",
//		Service:  "billing-service",
//	})
//	defer h.Close()
//	logger := slog.New(h)
//	logger.Info("invoice created", "invoiceId", "inv_123")
package tracernest

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Version is the synchronized TracerNest Go integration release version.
const Version = "2.1.10"

type Config struct {
	Endpoint      string
	APIKey        string
	Service       string
	Server        *Server
	MinLevel      slog.Level
	QueueCapacity int
	HTTPTimeout   time.Duration
}

type ingestEntry struct {
	Level     string         `json:"level"`
	Source    string         `json:"source"`
	Message   string         `json:"message"`
	Timestamp int64          `json:"timestamp"`
	Metadata  map[string]any `json:"metadata,omitempty"`
	Tags      []string       `json:"tags,omitempty"`
}

type Handler struct {
	cfg    Config
	client *http.Client
	ch     chan ingestEntry
	wg     sync.WaitGroup
	once   sync.Once
	attrs  []slog.Attr
	groups []string
}

func NewHandler(cfg Config) *Handler {
	if cfg.Service == "" {
		cfg.Service = "go"
	}
	if cfg.QueueCapacity <= 0 {
		cfg.QueueCapacity = 1000
	}
	if cfg.HTTPTimeout <= 0 {
		cfg.HTTPTimeout = 3 * time.Second
	}
	h := &Handler{
		cfg:    cfg,
		client: &http.Client{Timeout: cfg.HTTPTimeout},
		ch:     make(chan ingestEntry, cfg.QueueCapacity),
	}
	h.wg.Add(1)
	go h.worker()
	return h
}

func (h *Handler) Enabled(_ context.Context, level slog.Level) bool {
	return level >= h.cfg.MinLevel
}

func (h *Handler) Handle(_ context.Context, r slog.Record) error {
	meta := make(map[string]any)
	for _, a := range h.attrs {
		meta[a.Key] = a.Value.Any()
	}
	r.Attrs(func(a slog.Attr) bool {
		meta[a.Key] = a.Value.Any()
		return true
	})

	entry := ingestEntry{
		Level:     strings.ToLower(r.Level.String()),
		Source:    h.cfg.Service,
		Message:   r.Message,
		Timestamp: r.Time.UnixMilli(),
		Metadata:  meta,
		Tags:      []string{"go", h.cfg.Service},
	}

	select {
	case h.ch <- entry:
	default:
		// Drop when queue is full to protect host goroutines from blocking.
	}
	return nil
}

func (h *Handler) WithAttrs(attrs []slog.Attr) slog.Handler {
	merged := make([]slog.Attr, 0, len(h.attrs)+len(attrs))
	merged = append(merged, h.attrs...)
	merged = append(merged, attrs...)
	return &Handler{
		cfg:    h.cfg,
		client: h.client,
		ch:     h.ch,
		attrs:  merged,
		groups: h.groups,
	}
}

func (h *Handler) WithGroup(name string) slog.Handler {
	if name == "" {
		return h
	}
	groups := append(append([]string{}, h.groups...), name)
	return &Handler{
		cfg:    h.cfg,
		client: h.client,
		ch:     h.ch,
		attrs:  h.attrs,
		groups: groups,
	}
}

func (h *Handler) Close() {
	h.once.Do(func() {
		close(h.ch)
		h.wg.Wait()
	})
}

func (h *Handler) worker() {
	defer h.wg.Done()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()

	batch := make([]ingestEntry, 0, 25)
	flush := func() {
		if len(batch) == 0 {
			return
		}
		h.sendBatch(batch)
		batch = batch[:0]
	}

	for {
		select {
		case entry, ok := <-h.ch:
			if !ok {
				flush()
				return
			}
			batch = append(batch, entry)
			if len(batch) >= 25 {
				flush()
			}
		case <-ticker.C:
			flush()
		}
	}
}

func (h *Handler) sendBatch(batch []ingestEntry) {
	if h.cfg.Server != nil {
		for _, item := range batch {
			h.cfg.Server.RecordIngest(item)
		}
		if strings.TrimSpace(h.cfg.Endpoint) == "" {
			return
		}
	}
	if strings.TrimSpace(h.cfg.Endpoint) == "" {
		return
	}
	payload, err := json.Marshal(map[string]any{"logs": batch})
	if err != nil {
		return
	}
	req, err := http.NewRequest(http.MethodPost, h.cfg.Endpoint, bytes.NewReader(payload))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-tracernest-key", h.cfg.APIKey)

	resp, err := h.client.Do(req)
	if err != nil {
		return
	}
	_ = resp.Body.Close()
}
