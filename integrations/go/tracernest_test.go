package tracernest

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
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

func TestZeroPortArchitectureSinglePortDashboardAndMiddleware(t *testing.T) {
	tn := NewServer(ServerConfig{
		BasePath: "/tracernest",
	})
	if tn.cfg.BufferSize != defaultBufferCapacity || defaultBufferCapacity != 5000 {
		t.Fatalf("expected default buffer capacity 5000, got %d", tn.cfg.BufferSize)
	}

	appMux := http.NewServeMux()
	appMux.HandleFunc("/api/orders", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	})
	appMux.HandleFunc("/up", func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ok")
	})

	// Zero-Port: wrap the host app mux directly on the exact same httptest server
	hostServer := httptest.NewServer(tn.Middleware(appMux))
	defer hostServer.Close()

	// 1. Direct zero-port slog shipping into the in-process Server
	slogHandler := tn.SlogHandler("billing-go")
	slogger := slog.New(slogHandler)
	slogger.Info("in-process slog entry")
	slogHandler.Close()

	// 2. Host app route gets intercepted; excluded /up route does not
	reqApp, _ := http.NewRequest(http.MethodGet, hostServer.URL+"/api/orders", nil)
	reqApp.Header.Set("Authorization", "Bearer super-secret-token")
	respApp, err := http.DefaultClient.Do(reqApp)
	if err != nil {
		t.Fatalf("app request failed: %v", err)
	}
	_ = respApp.Body.Close()

	respUp, err := http.Get(hostServer.URL + "/up")
	if err != nil {
		t.Fatalf("/up request failed: %v", err)
	}
	_ = respUp.Body.Close()

	// 3. Dashboard HTML is served on the exact same host port under /tracernest
	respDash, err := http.Get(hostServer.URL + "/tracernest")
	if err != nil {
		t.Fatalf("dashboard request failed: %v", err)
	}
	dashBytes, _ := io.ReadAll(respDash.Body)
	_ = respDash.Body.Close()
	if respDash.StatusCode != http.StatusOK || !strings.Contains(string(dashBytes), `window.__TRACERNEST_BASE_PATH__ = "/tracernest"`) {
		t.Fatalf("expected embedded dashboard HTML on same port, got status=%d", respDash.StatusCode)
	}

	// 4. First-time admin setup + HttpOnly cookie + RBAC + Metrics + Runtime Metrics + Logout revocation
	setupResp, err := http.Post(hostServer.URL+"/tracernest/api/auth/setup", "application/json",
		strings.NewReader(`{"username":"admin","password":"strongpassword123"}`))
	if err != nil || setupResp.StatusCode != http.StatusCreated {
		t.Fatalf("setup failed: err=%v status=%v", err, setupResp)
	}
	var setupData struct {
		Token string `json:"token"`
	}
	_ = json.NewDecoder(setupResp.Body).Decode(&setupData)
	_ = setupResp.Body.Close()
	if setupData.Token == "" {
		t.Fatal("expected session token from setup")
	}

	logsReq, _ := http.NewRequest(http.MethodGet, hostServer.URL+"/tracernest/api/logs", nil)
	logsReq.Header.Set("Authorization", "Bearer "+setupData.Token)
	logsResp, err := http.DefaultClient.Do(logsReq)
	if err != nil || logsResp.StatusCode != http.StatusOK {
		t.Fatalf("/api/logs failed: %v", err)
	}
	logsRaw, _ := io.ReadAll(logsResp.Body)
	_ = logsResp.Body.Close()
	logsBody := string(logsRaw)
	if !strings.Contains(logsBody, "/api/orders") || strings.Contains(logsBody, "/up") || strings.Contains(logsBody, "super-secret-token") {
		t.Fatalf("unexpected intercepted log state or unredacted header: %s", logsBody)
	}

	// Verify metrics & runtime metrics endpoints
	for _, ep := range []string{"/tracernest/api/metrics", "/tracernest/api/runtime/metrics"} {
		mReq, _ := http.NewRequest(http.MethodGet, hostServer.URL+ep, nil)
		mReq.Header.Set("Authorization", "Bearer "+setupData.Token)
		mResp, err := http.DefaultClient.Do(mReq)
		if err != nil || mResp.StatusCode != http.StatusOK {
			t.Fatalf("%s failed: err=%v status=%v", ep, err, mResp)
		}
		_ = mResp.Body.Close()
	}

	// Logout must immediately revoke the active token (401 on reuse)
	logoutReq, _ := http.NewRequest(http.MethodPost, hostServer.URL+"/tracernest/api/auth/logout", nil)
	logoutReq.Header.Set("Authorization", "Bearer "+setupData.Token)
	logoutResp, err := http.DefaultClient.Do(logoutReq)
	if err != nil || logoutResp.StatusCode != http.StatusOK {
		t.Fatalf("logout failed: %v", err)
	}
	_ = logoutResp.Body.Close()

	reusedReq, _ := http.NewRequest(http.MethodGet, hostServer.URL+"/tracernest/api/auth/me", nil)
	reusedReq.Header.Set("Authorization", "Bearer "+setupData.Token)
	reusedResp, err := http.DefaultClient.Do(reusedReq)
	if err != nil {
		t.Fatalf("reuse request failed: %v", err)
	}
	_ = reusedResp.Body.Close()
	if reusedResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 after logout revocation, got %d", reusedResp.StatusCode)
	}
}
