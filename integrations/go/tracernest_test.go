package tracernest

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

func TestHandlerShipsLogsAndFlushesOnClose(t *testing.T) {
	if Version == "" {
		t.Fatal("expected non-empty Version constant")
	}
	var mu sync.Mutex
	var received []ingestEntry
	var gotKey string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		gotKey = r.Header.Get("x-tracernest-key")
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("failed reading body: %v", err)
		}
		var payload struct {
			Logs []ingestEntry `json:"logs"`
		}
		if err := json.Unmarshal(body, &payload); err != nil {
			t.Errorf("failed decoding ingest payload: %v", err)
		}
		received = append(received, payload.Logs...)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	h := NewHandler(Config{
		Endpoint:    srv.URL,
		APIKey:      "test-master-key-0123456789abcdef",
		Service:     "billing-go",
		MinLevel:    slog.LevelInfo,
		HTTPTimeout: time.Second,
	})
	logger := slog.New(h).With("env", "test")
	logger.Info("invoice created", "invoiceId", "inv_42")
	logger.Error("payment failed", "code", 502)
	h.Close()

	mu.Lock()
	defer mu.Unlock()
	if gotKey != "test-master-key-0123456789abcdef" {
		t.Fatalf("expected x-tracernest-key header, got %q", gotKey)
	}
	if len(received) != 2 {
		t.Fatalf("expected 2 ingested logs, got %d", len(received))
	}
	if received[0].Source != "billing-go" || received[0].Metadata["env"] != "test" {
		t.Fatalf("unexpected first log payload: %+v", received[0])
	}
}

func TestWithGroupAndQueueSaturationDoNotBlock(t *testing.T) {
	h := NewHandler(Config{
		Endpoint:      "http://127.0.0.1:0/unreachable",
		QueueCapacity: 2,
		HTTPTimeout:   50 * time.Millisecond,
	})
	defer h.Close()

	grouped := h.WithGroup("http").WithAttrs([]slog.Attr{slog.String("method", "GET")})
	ctx := context.Background()
	for i := 0; i < 10; i++ {
		rec := slog.NewRecord(time.Now(), slog.LevelWarn, "burst log", 0)
		if err := grouped.Handle(ctx, rec); err != nil {
			t.Fatalf("unexpected handle error: %v", err)
		}
	}
}
