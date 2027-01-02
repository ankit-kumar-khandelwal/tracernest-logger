package tracernest

import (
	"bufio"
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	_ "embed"
	"encoding/base64"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

//go:embed dashboard.html
var embeddedDashboardHTML string

const defaultBufferCapacity = 5000
const defaultBodyLimitBytes = 65536
const maxAuditEntries = 2000
const maxRuntimeSamples = 30
const maxRegexPatternLength = 256

// ServerConfig configures an in-process Zero-Port TracerNest server & HTTP middleware.
type ServerConfig struct {
	BasePath            string
	Title               string
	BufferSize          int
	BodyLimit           int
	APIKey              string
	Secret              string
	SessionTTL          time.Duration
	IdleTimeout         time.Duration
	DisableSetupAPI     bool
	HealthCheckDetailed bool
	TrustProxy          bool
	ExposeRootIngest    *bool
	ExcludeRoutes       []string
	SanitizeFields      []string
}

type rbacUser struct {
	ID                 string `json:"id"`
	Username           string `json:"username"`
	Role               string `json:"role"`
	PasswordHash       string `json:"-"`
	Salt               string `json:"-"`
	TokenVersion       int    `json:"tokenVersion"`
	Active             bool   `json:"active"`
	MustChangePassword bool   `json:"mustChangePassword"`
	CreatedAt          int64  `json:"createdAt"`
}

type LogRecord struct {
	ID        string         `json:"id"`
	Timestamp int64          `json:"timestamp"`
	Level     string         `json:"level"`
	Source    string         `json:"source"`
	Message   string         `json:"message"`
	Metadata  map[string]any `json:"metadata,omitempty"`
	Tags      []string       `json:"tags,omitempty"`
	TraceID   string         `json:"traceId,omitempty"`
}

type excludedRule struct {
	ID        string `json:"id"`
	Pattern   string `json:"pattern"`
	Enabled   bool   `json:"enabled"`
	CreatedAt int64  `json:"createdAt"`
}

type ttlRule struct {
	ID         string `json:"id"`
	Level      string `json:"level,omitempty"`
	Source     string `json:"source,omitempty"`
	TTLSeconds int64  `json:"ttlSeconds"`
	CreatedAt  int64  `json:"createdAt"`
}

type auditEvent struct {
	ID        string         `json:"id"`
	Timestamp int64          `json:"timestamp"`
	Action    string         `json:"action"`
	UserID    string         `json:"userId,omitempty"`
	Username  string         `json:"username,omitempty"`
	IP        string         `json:"ip,omitempty"`
	Details   map[string]any `json:"details,omitempty"`
}

type streamTicket struct {
	UserID    string
	ExpiresAt int64
}

type rateBucket struct {
	Count     int
	ResetAtMs int64
}

type sseClient struct {
	ch     chan LogRecord
	level  string
	search string
}

type runtimeSample struct {
	Timestamp        int64              `json:"timestamp"`
	HeapUsedBytes    uint64             `json:"heapUsedBytes"`
	HeapTotalBytes   uint64             `json:"heapTotalBytes"`
	HeapLimitBytes   uint64             `json:"heapLimitBytes"`
	RSSBytes         uint64             `json:"rssBytes"`
	ExternalBytes    uint64             `json:"externalBytes"`
	HeapUsagePercent float64            `json:"heapUsagePercent"`
	Goroutines       int                `json:"goroutines"`
	EventLoopLagMs   map[string]float64 `json:"eventLoopLagMs"`
}

// Server provides TracerNest's complete Zero-Port Architecture inside a Go HTTP server:
// HTTP interception middleware, embedded SPA dashboard, RBAC auth, SSE log streaming,
// metrics, runtime memory telemetry, and log/TTL/user management on the host's single port.
type Server struct {
	cfg              ServerConfig
	basePath         string
	exposeRootIngest bool
	secret           []byte
	apiKey           string
	startedAt        time.Time
	sensitiveSet     map[string]struct{}

	mu              sync.RWMutex
	logs            []LogRecord
	usersByID       map[string]*rbacUser
	userIDByName    map[string]string
	revokedTokens   map[string]int64
	activeSessions  map[string]int64
	rateBuckets     map[string]*rateBucket
	streamTickets   map[string]streamTicket
	excludedRules   []excludedRule
	ttlRules        []ttlRule
	auditLogs       []auditEvent
	alertsConfig    map[string]any
	latencySamples  []float64
	runtimeHistory  []runtimeSample
	expiredPurged   int64
	lastSampleAtMs  int64

	sseMu      sync.Mutex
	sseClients map[uint64]*sseClient
	sseSeq     uint64
}

// NewServer creates an in-process Zero-Port TracerNest server instance.
func NewServer(cfg ServerConfig) *Server {
	bp := strings.TrimSpace(cfg.BasePath)
	if bp == "" {
		bp = "/tracernest"
	}
	if !strings.HasPrefix(bp, "/") {
		bp = "/" + bp
	}
	if len(bp) > 1 {
		bp = strings.TrimRight(bp, "/")
	}

	if cfg.Title == "" {
		cfg.Title = "TracerNest-Logger Console"
	}
	if cfg.BufferSize <= 0 {
		cfg.BufferSize = defaultBufferCapacity
	}
	if cfg.BodyLimit <= 0 {
		cfg.BodyLimit = defaultBodyLimitBytes
	}
	if cfg.SessionTTL <= 0 {
		cfg.SessionTTL = 24 * time.Hour
	}
	if cfg.IdleTimeout <= 0 {
		cfg.IdleTimeout = 30 * time.Minute
	}

	exposeRoot := true
	if cfg.ExposeRootIngest != nil {
		exposeRoot = *cfg.ExposeRootIngest
	}

	secretStr := strings.TrimSpace(cfg.Secret)
	if len(secretStr) < 16 {
		secretStr = randomHex(32)
	}
	apiKey := strings.TrimSpace(cfg.APIKey)
	if apiKey == "" {
		apiKey = randomHex(24)
	}

	excludes := cfg.ExcludeRoutes
	if len(excludes) == 0 {
		excludes = []string{"/up", "/healthz", "/favicon.ico"}
	}
	cfg.ExcludeRoutes = excludes

	sensFields := cfg.SanitizeFields
	if len(sensFields) == 0 {
		sensFields = []string{
			"password", "password_confirmation", "current_password",
			"secret", "token", "api_key", "access_token", "refresh_token",
			"authorization", "credit_card", "card_number", "cvv", "cvc", "ssn",
		}
	}
	sensMap := make(map[string]struct{}, len(sensFields))
	for _, f := range sensFields {
		sensMap[strings.ToLower(strings.TrimSpace(f))] = struct{}{}
	}

	return &Server{
		cfg:              cfg,
		basePath:         bp,
		exposeRootIngest: exposeRoot,
		secret:           []byte(secretStr),
		apiKey:           apiKey,
		startedAt:        time.Now(),
		sensitiveSet:     sensMap,
		logs:             make([]LogRecord, 0, minInt(cfg.BufferSize, 256)),
		usersByID:        make(map[string]*rbacUser),
		userIDByName:     make(map[string]string),
		revokedTokens:    make(map[string]int64),
		activeSessions:   make(map[string]int64),
		rateBuckets:      make(map[string]*rateBucket),
		streamTickets:    make(map[string]streamTicket),
		excludedRules:    make([]excludedRule, 0),
		ttlRules:         make([]ttlRule, 0),
		auditLogs:        make([]auditEvent, 0, 64),
		alertsConfig:     map[string]any{"email": map[string]any{"enabled": false}, "teams": map[string]any{"enabled": false}},
		latencySamples:   make([]float64, 0, 64),
		runtimeHistory:   make([]runtimeSample, 0, maxRuntimeSamples),
		sseClients:       make(map[uint64]*sseClient),
	}
}

// BasePath returns the configured mount prefix (default "/tracernest").
func (s *Server) BasePath() string {
	return s.basePath
}

// APIKey returns the ingestion key accepted via x-tracernest-key / x-api-key.
func (s *Server) APIKey() string {
	return s.apiKey
}

// SlogHandler returns a zero-port slog.Handler writing directly to this Server without HTTP overhead.
func (s *Server) SlogHandler(service string) *Handler {
	return NewHandler(Config{
		Server:  s,
		Service: service,
	})
}

// Middleware wraps any net/http handler to provide TracerNest's Zero-Port dashboard,
// API suite, and non-blocking HTTP request/response interception on the same port.
func (s *Server) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.IsMatch(r) {
			s.ServeHTTP(w, r)
			return
		}
		if s.shouldSkipIntercept(r.URL.Path) {
			if next != nil {
				next.ServeHTTP(w, r)
			} else {
				http.NotFound(w, r)
			}
			return
		}

		start := time.Now()
		traceID := extractOrCreateTraceID(r)
		reqBody := captureRequestBody(r, s.cfg.BodyLimit)
		rec := &statusRecorder{
			ResponseWriter: w,
			statusCode:     http.StatusOK,
			bodyLimit:      s.cfg.BodyLimit,
		}

		if next != nil {
			next.ServeHTTP(rec, r)
		} else {
			http.NotFound(rec, r)
		}

		durationMs := float64(time.Since(start).Microseconds()) / 1000.0
		s.recordHTTP(r, rec.statusCode, durationMs, traceID, reqBody, rec.capturedBody())
	})
}

// Mount attaches TracerNest onto an http.ServeMux without opening any extra port.
func (s *Server) Mount(mux *http.ServeMux, fallback http.Handler) http.Handler {
	mux.Handle(s.basePath, s)
	mux.Handle(s.basePath+"/", s)
	if s.exposeRootIngest {
		mux.Handle("/api/logs/ingest", s)
		mux.Handle("/api/ingest", s)
	}
	if fallback != nil {
		mux.Handle("/", fallback)
	}
	return s.Middleware(mux)
}

// IsMatch returns true when the request targets the embedded TracerNest dashboard, API, or root ingest alias.
func (s *Server) IsMatch(r *http.Request) bool {
	if r == nil || r.URL == nil {
		return false
	}
	p := r.URL.Path
	if p == s.basePath || strings.HasPrefix(p, s.basePath+"/") {
		return true
	}
	if s.exposeRootIngest && r.Method == http.MethodPost && (p == "/api/logs/ingest" || p == "/api/ingest") {
		return true
	}
	return false
}

// Log records an application log entry directly into the in-process ring buffer and SSE streams.
func (s *Server) Log(level, source, message string, metadata map[string]any, tags ...string) LogRecord {
	lvl := normalizeLevel(level)
	if source == "" {
		source = "go"
	}
	sanitizedMeta := s.sanitizeMap(metadata)
	nowMs := time.Now().UnixMilli()
	rec := LogRecord{
		ID:        randomHex(12),
		Timestamp: nowMs,
		Level:     lvl,
		Source:    source,
		Message:   message,
		Metadata:  sanitizedMeta,
		Tags:      tags,
	}
	if traceVal, ok := sanitizedMeta["traceId"].(string); ok {
		rec.TraceID = traceVal
	}

	s.appendLog(rec)
	return rec
}

// RecordIngest persists an ingestEntry directly without network calls.
func (s *Server) RecordIngest(entry ingestEntry) {
	ts := entry.Timestamp
	if ts <= 0 {
		ts = time.Now().UnixMilli()
	}
	src := entry.Source
	if src == "" {
		src = "go"
	}
	rec := LogRecord{
		ID:        randomHex(12),
		Timestamp: ts,
		Level:     normalizeLevel(entry.Level),
		Source:    src,
		Message:   entry.Message,
		Metadata:  s.sanitizeMap(entry.Metadata),
		Tags:      entry.Tags,
	}
	s.appendLog(rec)
}

func (s *Server) appendLog(rec LogRecord) {
	s.mu.Lock()
	if len(s.logs) >= s.cfg.BufferSize {
		drop := len(s.logs) - s.cfg.BufferSize + 1
		copy(s.logs, s.logs[drop:])
		s.logs = s.logs[:len(s.logs)-drop]
	}
	s.logs = append(s.logs, rec)
	s.mu.Unlock()

	s.broadcastSSE(rec)
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")

	subPath := s.resolveSubPath(r.URL.Path)
	method := r.Method

	if method == http.MethodGet && isDashboardRoute(subPath) {
		s.serveDashboard(w, r)
		return
	}
	if method == http.MethodGet && subPath == "/api/auth/status" {
		s.mu.RLock()
		init := len(s.usersByID) > 0
		s.mu.RUnlock()
		writeJSON(w, http.StatusOK, map[string]any{"initialized": init, "setupDisabled": s.cfg.DisableSetupAPI})
		return
	}
	if method == http.MethodGet && (subPath == "/api/health" || subPath == "/health") {
		user := s.authenticate(r)
		writeJSON(w, http.StatusOK, s.buildHealth(user != nil || s.cfg.HealthCheckDetailed))
		return
	}
	if method == http.MethodPost && (subPath == "/api/auth/setup" || subPath == "/api/auth/setup/") {
		s.handleSetup(w, r)
		return
	}
	if method == http.MethodPost && subPath == "/api/auth/login" {
		s.handleLogin(w, r)
		return
	}
	if method == http.MethodPost && subPath == "/api/auth/reset" {
		writeJSON(w, http.StatusForbidden, map[string]any{
			"error": "Web reset is disabled for security. Restart the server or run the server-side reset utility.",
		})
		return
	}
	if method == http.MethodPost && (subPath == "/api/logs/ingest" || subPath == "/api/ingest") {
		s.handleIngest(w, r)
		return
	}

	user := s.authenticate(r)
	if user == nil && subPath == "/api/logs/stream" {
		if ticket := strings.TrimSpace(r.URL.Query().Get("ticket")); ticket != "" {
			user = s.consumeStreamTicket(ticket)
		}
	}
	if user == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "Unauthorized"})
		return
	}

	s.dispatchAuthenticated(w, r, user, method, subPath)
}

func (s *Server) dispatchAuthenticated(w http.ResponseWriter, r *http.Request, user *rbacUser, method, subPath string) {
	switch {
	case method == http.MethodGet && subPath == "/api/auth/me":
		writeJSON(w, http.StatusOK, map[string]any{"user": userPayload(user)})
	case method == http.MethodPost && subPath == "/api/auth/change-password":
		s.handleChangePassword(w, r, user)
	case method == http.MethodPost && subPath == "/api/auth/logout":
		s.handleLogout(w, r, user)
	case method == http.MethodPost && subPath == "/api/logs/stream/ticket":
		if !s.requirePerm(w, user.Role, "logs:stream") {
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ticket": s.createStreamTicket(user.ID), "expiresIn": 15})
	case method == http.MethodGet && subPath == "/api/logs/stream":
		if !s.requirePerm(w, user.Role, "logs:stream") {
			return
		}
		s.handleSSEStream(w, r)
	case method == http.MethodGet && subPath == "/api/logs":
		if !s.requirePerm(w, user.Role, "logs:read") {
			return
		}
		s.handleQueryLogs(w, r)
	case method == http.MethodDelete && subPath == "/api/logs":
		if !s.requirePerm(w, user.Role, "logs:clear") {
			return
		}
		s.mu.Lock()
		cleared := len(s.logs)
		s.logs = s.logs[:0]
		s.mu.Unlock()
		s.addAudit("LOGS_CLEARED", user, s.clientIP(r), map[string]any{"count": cleared})
		writeJSON(w, http.StatusOK, map[string]any{"message": "Buffer cleared successfully", "clearedCount": cleared})
	case method == http.MethodGet && subPath == "/api/logs/export":
		if !s.requirePerm(w, user.Role, "logs:export") {
			return
		}
		s.handleExportLogs(w, r, user)
	case method == http.MethodPost && (subPath == "/api/logs/decrypt" || subPath == "/api/logs/decrypt-payload"):
		if !s.requirePerm(w, user.Role, "logs:read") {
			return
		}
		var body map[string]any
		if !decodeJSONBody(w, r, &body) {
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"success": true, "decrypted": body["payload"]})
	case method == http.MethodGet && subPath == "/api/metrics":
		if !s.requirePerm(w, user.Role, "logs:read") {
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"stats": s.buildMetrics()})
	case method == http.MethodGet && subPath == "/api/runtime/metrics":
		if !s.requirePerm(w, user.Role, "logs:read") {
			return
		}
		writeJSON(w, http.StatusOK, s.buildRuntimeMetrics())
	case method == http.MethodGet && subPath == "/api/ttl":
		if !s.requirePerm(w, user.Role, "logs:read") {
			return
		}
		s.mu.RLock()
		rules := append([]ttlRule(nil), s.ttlRules...)
		purged := s.expiredPurged
		s.mu.RUnlock()
		writeJSON(w, http.StatusOK, map[string]any{"rules": rules, "defaultTtlSeconds": 0, "totalPurged": purged})
	case method == http.MethodPost && subPath == "/api/ttl/rules":
		if !s.requirePerm(w, user.Role, "ttl:manage") {
			return
		}
		s.handleCreateTTLRule(w, r, user)
	case method == http.MethodDelete && strings.HasPrefix(subPath, "/api/ttl/rules/"):
		if !s.requirePerm(w, user.Role, "ttl:manage") {
			return
		}
		s.handleDeleteTTLRule(w, subPath)
	case method == http.MethodPost && subPath == "/api/ttl/purge":
		if !s.requirePerm(w, user.Role, "ttl:manage") {
			return
		}
		purged := s.purgeExpiredLogs()
		writeJSON(w, http.StatusOK, map[string]any{"purgedCount": purged})
	case method == http.MethodGet && subPath == "/api/users":
		if !s.requirePerm(w, user.Role, "users:manage") {
			return
		}
		s.handleListUsers(w)
	case method == http.MethodPost && subPath == "/api/users":
		if !s.requirePerm(w, user.Role, "users:manage") {
			return
		}
		s.handleCreateUser(w, r, user)
	case (method == http.MethodPut || method == http.MethodPatch) && strings.HasPrefix(subPath, "/api/users/"):
		if !s.requirePerm(w, user.Role, "users:manage") {
			return
		}
		s.handleUpdateUser(w, r, user, strings.TrimPrefix(subPath, "/api/users/"))
	case method == http.MethodDelete && strings.HasPrefix(subPath, "/api/users/"):
		if !s.requirePerm(w, user.Role, "users:manage") {
			return
		}
		s.handleDeleteUser(w, r, user, strings.TrimPrefix(subPath, "/api/users/"))
	case method == http.MethodGet && subPath == "/api/alerts":
		if !s.requirePerm(w, user.Role, "alerts:manage") {
			return
		}
		s.mu.RLock()
		cfg := make(map[string]any, len(s.alertsConfig))
		for k, v := range s.alertsConfig {
			cfg[k] = v
		}
		s.mu.RUnlock()
		writeJSON(w, http.StatusOK, cfg)
	case method == http.MethodPost && subPath == "/api/alerts":
		if !s.requirePerm(w, user.Role, "alerts:manage") {
			return
		}
		var body map[string]any
		if !decodeJSONBody(w, r, &body) {
			return
		}
		s.mu.Lock()
		s.alertsConfig = body
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"message": "Alert configuration saved"})
	case method == http.MethodPost && subPath == "/api/alerts/test":
		if !s.requirePerm(w, user.Role, "alerts:manage") {
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"success": true, "message": "Test notification dispatched"})
	case method == http.MethodGet && subPath == "/api/audit":
		if !s.requirePerm(w, user.Role, "audit:read") {
			return
		}
		s.mu.RLock()
		logs := append([]auditEvent(nil), s.auditLogs...)
		s.mu.RUnlock()
		writeJSON(w, http.StatusOK, map[string]any{"logs": logs})
	case method == http.MethodGet && subPath == "/api/excluded-routes":
		if !s.requirePerm(w, user.Role, "logs:read") {
			return
		}
		s.mu.RLock()
		rules := append([]excludedRule(nil), s.excludedRules...)
		s.mu.RUnlock()
		writeJSON(w, http.StatusOK, map[string]any{"rules": rules})
	case method == http.MethodPost && subPath == "/api/excluded-routes":
		if !s.requirePerm(w, user.Role, "users:manage") {
			return
		}
		s.handleAddExcludedRoute(w, r, user)
	case (method == http.MethodPost || method == http.MethodPatch) && strings.HasPrefix(subPath, "/api/excluded-routes/") && strings.HasSuffix(subPath, "/toggle"):
		if !s.requirePerm(w, user.Role, "users:manage") {
			return
		}
		id := strings.TrimSuffix(strings.TrimPrefix(subPath, "/api/excluded-routes/"), "/toggle")
		s.handleToggleExcludedRoute(w, id)
	case method == http.MethodDelete && strings.HasPrefix(subPath, "/api/excluded-routes/"):
		if !s.requirePerm(w, user.Role, "users:manage") {
			return
		}
		s.handleDeleteExcludedRoute(w, strings.TrimPrefix(subPath, "/api/excluded-routes/"))
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "Route not found in TracerNest"})
	}
}

func (s *Server) resolveSubPath(fullPath string) string {
	if s.exposeRootIngest && (fullPath == "/api/logs/ingest" || fullPath == "/api/ingest") {
		return fullPath
	}
	if fullPath == s.basePath || fullPath == s.basePath+"/" {
		return "/"
	}
	if strings.HasPrefix(fullPath, s.basePath+"/") {
		return strings.TrimPrefix(fullPath, s.basePath)
	}
	return fullPath
}

func (s *Server) serveDashboard(w http.ResponseWriter, r *http.Request) {
	effective := s.basePath
	if prefix := sanitizeForwardedPrefix(r.Header.Get("X-Forwarded-Prefix")); prefix != "" {
		effective = prefix + effective
	}
	encodedPath, _ := json.Marshal(effective)
	safeScript := "<script>window.__TRACERNEST_BASE_PATH__ = " + strings.ReplaceAll(string(encodedPath), "<", `\u003c`) + ";</script>"

	html := embeddedDashboardHTML
	if strings.Contains(html, "<head>") {
		html = strings.Replace(html, "<head>", "<head>\n  "+safeScript, 1)
	} else {
		html = safeScript + "\n" + html
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, html)
}

func (s *Server) handleSetup(w http.ResponseWriter, r *http.Request) {
	if s.cfg.DisableSetupAPI {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "Web administrator setup is disabled."})
		return
	}
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if !decodeJSONBody(w, r, &body) {
		return
	}
	username := strings.TrimSpace(body.Username)
	if len(username) < 2 || len(body.Password) < 4 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Username and password are required"})
		return
	}

	s.mu.Lock()
	if len(s.usersByID) > 0 {
		s.mu.Unlock()
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "System is already initialized."})
		return
	}
	userCopy := *s.createUserLocked(username, body.Password, "admin")
	user := &userCopy
	s.mu.Unlock()

	token := s.issueSessionCookie(w, r, user)
	s.addAudit("ROOT_ADMIN_SETUP", user, s.clientIP(r), nil)
	writeJSON(w, http.StatusCreated, map[string]any{"token": token, "user": userPayload(user)})
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	ip := s.clientIP(r)
	if allowed, retry := s.consumeRateLimit("login:ip:" + ip); !allowed {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": fmt.Sprintf("Too many login attempts. Retry in %ds.", retry)})
		return
	}
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if !decodeJSONBody(w, r, &body) {
		return
	}
	normUser := strings.ToLower(strings.TrimSpace(body.Username))
	if normUser == "" || body.Password == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Username and password are required"})
		return
	}
	if allowed, retry := s.consumeRateLimit("login:user:" + normUser); !allowed {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": fmt.Sprintf("Too many login attempts for account. Retry in %ds.", retry)})
		return
	}

	s.mu.RLock()
	uid := s.userIDByName[normUser]
	stored := s.usersByID[uid]
	var userCopy rbacUser
	found := stored != nil
	if found {
		userCopy = *stored
	}
	s.mu.RUnlock()

	if !found || !userCopy.Active || !verifyPassword(body.Password, userCopy.Salt, userCopy.PasswordHash) {
		s.addAudit("AUTH_LOGIN_FAILED", nil, ip, map[string]any{"username": body.Username})
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "Invalid username or password"})
		return
	}
	user := &userCopy

	s.resetRateLimit("login:ip:"+ip, "login:user:"+normUser)
	token := s.issueSessionCookie(w, r, user)
	s.addAudit("AUTH_LOGIN_SUCCESS", user, ip, nil)
	writeJSON(w, http.StatusOK, map[string]any{
		"token":              token,
		"user":               userPayload(user),
		"mustChangePassword": user.MustChangePassword,
	})
}

func (s *Server) handleChangePassword(w http.ResponseWriter, r *http.Request, user *rbacUser) {
	var body struct {
		CurrentPassword string `json:"currentPassword"`
		NewPassword     string `json:"newPassword"`
	}
	if !decodeJSONBody(w, r, &body) {
		return
	}
	if len(body.NewPassword) < 6 || !verifyPassword(body.CurrentPassword, user.Salt, user.PasswordHash) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Invalid current password or weak new password"})
		return
	}
	salt := randomHex(16)
	hash := hashPassword(body.NewPassword, salt)
	s.mu.Lock()
	live := s.usersByID[user.ID]
	if live != nil {
		live.Salt = salt
		live.PasswordHash = hash
		live.MustChangePassword = false
		live.TokenVersion++
		copyVal := *live
		user = &copyVal
	}
	s.mu.Unlock()

	token := s.issueSessionCookie(w, r, user)
	s.addAudit("AUTH_PASSWORD_CHANGED", user, s.clientIP(r), nil)
	writeJSON(w, http.StatusOK, map[string]any{"message": "Password updated", "token": token})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request, user *rbacUser) {
	if token := extractToken(r); token != "" {
		if jti, exp := s.parseTokenMetadata(token); jti != "" {
			s.mu.Lock()
			s.revokedTokens[jti] = exp
			delete(s.activeSessions, jti)
			s.mu.Unlock()
		}
	}
	s.clearSessionCookie(w, r)
	s.addAudit("AUTH_LOGOUT", user, s.clientIP(r), nil)
	writeJSON(w, http.StatusOK, map[string]any{"message": "Logged out successfully"})
}

func (s *Server) handleIngest(w http.ResponseWriter, r *http.Request) {
	keyHeader := r.Header.Get("x-tracernest-key")
	if keyHeader == "" {
		keyHeader = r.Header.Get("x-api-key")
	}
	authorized := keyHeader != "" && subtle.ConstantTimeCompare([]byte(keyHeader), []byte(s.apiKey)) == 1
	if !authorized {
		if user := s.authenticate(r); user != nil {
			authorized = true
		}
	}
	if !authorized {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "Invalid ingestion credentials"})
		return
	}

	raw, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Invalid request payload"})
		return
	}
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Malformed JSON payload"})
		return
	}

	count := 0
	if items, ok := obj["logs"].([]any); ok {
		for _, rawItem := range items {
			if m, ok := rawItem.(map[string]any); ok {
				s.ingestMap(m)
				count++
			}
		}
	} else {
		s.ingestMap(obj)
		count = 1
	}
	writeJSON(w, http.StatusOK, map[string]any{"ingested": count})
}

func (s *Server) ingestMap(m map[string]any) {
	level := strVal(m["level"])
	source := strVal(m["source"])
	msg := strVal(m["message"])
	ts := time.Now().UnixMilli()
	switch v := m["timestamp"].(type) {
	case float64:
		if v > 0 {
			ts = int64(v)
		}
	case string:
		if parsed, err := time.Parse(time.RFC3339, v); err == nil {
			ts = parsed.UnixMilli()
		}
	}
	var tags []string
	if rawTags, ok := m["tags"].([]any); ok {
		for _, t := range rawTags {
			if sTag, ok := t.(string); ok {
				tags = append(tags, sTag)
			}
		}
	}
	meta, _ := m["metadata"].(map[string]any)
	rec := LogRecord{
		ID:        randomHex(12),
		Timestamp: ts,
		Level:     normalizeLevel(level),
		Source:    nonEmpty(source, "external"),
		Message:   msg,
		Metadata:  s.sanitizeMap(meta),
		Tags:      tags,
	}
	s.appendLog(rec)
}

func (s *Server) handleQueryLogs(w http.ResponseWriter, r *http.Request) {
	filtered := s.filterLogs(r.URL.Query())
	limit := clampInt(parseIntQuery(r.URL.Query().Get("limit"), 100), 1, 1000)
	offset := maxInt(parseIntQuery(r.URL.Query().Get("offset"), 0), 0)
	total := len(filtered)
	if offset > total {
		offset = total
	}
	end := minInt(offset+limit, total)
	writeJSON(w, http.StatusOK, map[string]any{
		"logs":   filtered[offset:end],
		"total":  total,
		"limit":  limit,
		"offset": offset,
	})
}

func (s *Server) handleExportLogs(w http.ResponseWriter, r *http.Request, user *rbacUser) {
	filtered := s.filterLogs(r.URL.Query())
	if len(filtered) > 10000 {
		filtered = filtered[:10000]
	}
	rawFmt := strings.ToLower(r.URL.Query().Get("format"))
	filename := fmt.Sprintf("tracernest-export-%d", time.Now().UnixMilli())
	s.addAudit("LOGS_EXPORTED", user, s.clientIP(r), map[string]any{"format": rawFmt, "count": len(filtered)})

	switch rawFmt {
	case "csv":
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="`+filename+`.csv"`)
		cw := csv.NewWriter(w)
		_ = cw.Write([]string{"id", "timestamp", "iso_time", "level", "source", "message"})
		for _, rec := range filtered {
			_ = cw.Write([]string{
				sanitizeCSV(rec.ID),
				strconv.FormatInt(rec.Timestamp, 10),
				sanitizeCSV(time.UnixMilli(rec.Timestamp).UTC().Format(time.RFC3339)),
				sanitizeCSV(rec.Level),
				sanitizeCSV(rec.Source),
				sanitizeCSV(rec.Message),
			})
		}
		cw.Flush()
	case "ndjson":
		w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="`+filename+`.ndjson"`)
		for idx, rec := range filtered {
			if idx > 0 {
				_, _ = io.WriteString(w, "\n")
			}
			b, _ := json.Marshal(rec)
			_, _ = w.Write(b)
		}
	default:
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="`+filename+`.json"`)
		b, _ := json.MarshalIndent(filtered, "", "  ")
		_, _ = w.Write(b)
	}
}

func (s *Server) handleSSEStream(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "Streaming unsupported"})
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	client := &sseClient{
		ch:     make(chan LogRecord, 64),
		level:  strings.ToLower(r.URL.Query().Get("level")),
		search: strings.ToLower(r.URL.Query().Get("search")),
	}
	s.sseMu.Lock()
	if len(s.sseClients) >= 50 {
		s.sseMu.Unlock()
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "Too many active SSE stream connections"})
		return
	}
	s.sseSeq++
	cid := s.sseSeq
	s.sseClients[cid] = client
	s.sseMu.Unlock()

	defer func() {
		s.sseMu.Lock()
		delete(s.sseClients, cid)
		s.sseMu.Unlock()
	}()

	_, _ = io.WriteString(w, ": connected\n\n")
	flusher.Flush()

	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case rec := <-client.ch:
			data, _ := json.Marshal(rec)
			_, _ = fmt.Fprintf(w, "data: %s\n\n", data)
			flusher.Flush()
		case <-heartbeat.C:
			_, _ = io.WriteString(w, ": ping\n\n")
			flusher.Flush()
		}
	}
}

func (s *Server) broadcastSSE(rec LogRecord) {
	s.sseMu.Lock()
	defer s.sseMu.Unlock()
	for _, c := range s.sseClients {
		if c.level != "" && c.level != "all" && rec.Level != c.level {
			continue
		}
		if c.search != "" && !strings.Contains(strings.ToLower(rec.Message), c.search) {
			continue
		}
		select {
		case c.ch <- rec:
		default:
		}
	}
}

func (s *Server) recordHTTP(r *http.Request, statusCode int, durationMs float64, traceID, reqBody, resBody string) {
	level := "info"
	if statusCode >= 500 {
		level = "error"
	} else if statusCode >= 400 {
		level = "warn"
	}
	msg := fmt.Sprintf("HTTP %s %s -> %d (%.2fms)", r.Method, r.URL.RequestURI(), statusCode, durationMs)
	meta := map[string]any{
		"traceId": traceID,
		"http": map[string]any{
			"method":       r.Method,
			"url":          r.URL.RequestURI(),
			"statusCode":   statusCode,
			"durationMs":   durationMs,
			"clientIp":     s.clientIP(r),
			"headers":      s.sanitizeHeaders(r.Header),
			"requestBody":  reqBody,
			"responseBody": resBody,
		},
	}

	s.mu.Lock()
	if len(s.latencySamples) >= 64 {
		copy(s.latencySamples, s.latencySamples[1:])
		s.latencySamples = s.latencySamples[:63]
	}
	s.latencySamples = append(s.latencySamples, durationMs)
	s.mu.Unlock()

	s.appendLog(LogRecord{
		ID:        randomHex(12),
		Timestamp: time.Now().UnixMilli(),
		Level:     level,
		Source:    "http",
		Message:   msg,
		Metadata:  meta,
		Tags:      []string{"go", "http", "zero-port"},
		TraceID:   traceID,
	})
}

func (s *Server) buildHealth(detailed bool) map[string]any {
	uptime := int64(time.Since(s.startedAt).Seconds())
	health := map[string]any{
		"status":    "healthy",
		"timestamp": time.Now().UTC().Format(time.RFC3339),
	}
	if !detailed {
		return health
	}
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	s.mu.RLock()
	logCount := len(s.logs)
	s.mu.RUnlock()
	health["uptime"] = uptime
	health["uptimeFormatted"] = fmt.Sprintf("%ds", uptime)
	health["runtime"] = map[string]any{
		"platform":   "go",
		"goVersion":  runtime.Version(),
		"goroutines": runtime.NumGoroutine(),
		"zeroPort":   true,
	}
	health["memory"] = map[string]any{
		"heapUsedMB":  round2(float64(m.HeapAlloc) / 1048576),
		"heapTotalMB": round2(float64(m.HeapSys) / 1048576),
		"rssMB":       round2(float64(m.Sys) / 1048576),
	}
	health["storage"] = map[string]any{
		"type":     "in-memory-ring",
		"logs":     logCount,
		"capacity": s.cfg.BufferSize,
	}
	return health
}

func (s *Server) buildMetrics() map[string]any {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	nowMs := time.Now().UnixMilli()
	oneMinAgo := nowMs - 60000
	oneHrAgo := nowMs - 3600000

	s.mu.RLock()
	total := len(s.logs)
	var errCnt, warnCnt, infoCnt, debugCnt, recentMin, errHr, warnHr int
	for _, rec := range s.logs {
		switch rec.Level {
		case "error", "fatal":
			errCnt++
			if rec.Timestamp >= oneHrAgo {
				errHr++
			}
		case "warn":
			warnCnt++
			if rec.Timestamp >= oneHrAgo {
				warnHr++
			}
		case "info":
			infoCnt++
		case "debug":
			debugCnt++
		}
		if rec.Timestamp >= oneMinAgo {
			recentMin++
		}
	}
	purged := s.expiredPurged
	s.mu.RUnlock()

	s.sseMu.Lock()
	activeSSE := len(s.sseClients)
	s.sseMu.Unlock()

	memMB := round2(float64(m.HeapAlloc) / 1048576)
	sysMB := round2(float64(m.Sys) / 1048576)
	return map[string]any{
		"totalLogs":          total,
		"errorCount":         errCnt,
		"warnCount":          warnCnt,
		"infoCount":          infoCnt,
		"debugCount":         debugCnt,
		"logsPerSecond":      round2(float64(recentMin) / 60.0),
		"bufferUsagePercent": minInt(100, int(round2(float64(total)*100.0/float64(maxInt(1, s.cfg.BufferSize))))),
		"memoryUsageMb":      memMB,
		"memoryPeakMb":       sysMB,
		"expiredLogsPurged":  purged,
		"stream":             map[string]any{"activeClients": activeSSE},
		"errorsLastHour":     errHr,
		"warnsLastHour":      warnHr,
		"memoryUsageMB":      memMB,
		"memoryPeakMB":       sysMB,
	}
}

func (s *Server) buildRuntimeMetrics() map[string]any {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	nowMs := time.Now().UnixMilli()

	s.mu.Lock()
	defer s.mu.Unlock()

	sorted := append([]float64(nil), s.latencySamples...)
	sort.Float64s(sorted)
	var sum float64
	for _, v := range sorted {
		sum += v
	}
	mean := 0.0
	maxVal := 0.0
	if len(sorted) > 0 {
		mean = round2(sum / float64(len(sorted)))
		maxVal = round2(sorted[len(sorted)-1])
	}

	limit := maxUint64(m.Sys, 64*1024*1024)
	pct := round2(minFloat(100.0, float64(m.HeapAlloc)*100.0/float64(limit)))
	sample := runtimeSample{
		Timestamp:        nowMs,
		HeapUsedBytes:    m.HeapAlloc,
		HeapTotalBytes:   m.HeapSys,
		HeapLimitBytes:   limit,
		RSSBytes:         m.Sys,
		ExternalBytes:    0,
		HeapUsagePercent: pct,
		Goroutines:       runtime.NumGoroutine(),
		EventLoopLagMs: map[string]float64{
			"p50":  pickPercentile(sorted, 50),
			"p95":  pickPercentile(sorted, 95),
			"p99":  pickPercentile(sorted, 99),
			"max":  maxVal,
			"mean": mean,
		},
	}

	if nowMs-s.lastSampleAtMs >= 1000 || len(s.runtimeHistory) == 0 {
		if len(s.runtimeHistory) >= maxRuntimeSamples {
			copy(s.runtimeHistory, s.runtimeHistory[1:])
			s.runtimeHistory = s.runtimeHistory[:maxRuntimeSamples-1]
		}
		s.runtimeHistory = append(s.runtimeHistory, sample)
		s.lastSampleAtMs = nowMs
	}
	hist := append([]runtimeSample(nil), s.runtimeHistory...)
	return map[string]any{
		"enabled": true,
		"current": sample,
		"history": hist,
	}
}

func (s *Server) filterLogs(q url.Values) []LogRecord {
	search := strings.ToLower(strings.TrimSpace(q.Get("search")))
	isRegex := q.Get("isRegex") == "true"
	level := strings.ToLower(strings.TrimSpace(q.Get("level")))
	source := strings.ToLower(strings.TrimSpace(q.Get("source")))
	traceID := strings.TrimSpace(q.Get("traceId"))
	fromTs := parseInt64Query(q.Get("from"), 0)
	toTs := parseInt64Query(q.Get("to"), 0)
	order := strings.ToLower(nonEmpty(q.Get("order"), q.Get("sort")))

	var re *regexp.Regexp
	if isRegex && search != "" && len(search) <= maxRegexPatternLength {
		re, _ = regexp.Compile("(?i)" + q.Get("search"))
	}

	s.mu.RLock()
	snapshot := append([]LogRecord(nil), s.logs...)
	s.mu.RUnlock()

	out := make([]LogRecord, 0, len(snapshot))
	for _, rec := range snapshot {
		if level != "" && level != "all" && rec.Level != level {
			continue
		}
		if source != "" && strings.ToLower(rec.Source) != source {
			continue
		}
		if traceID != "" && rec.TraceID != traceID {
			continue
		}
		if fromTs > 0 && rec.Timestamp < fromTs {
			continue
		}
		if toTs > 0 && rec.Timestamp > toTs {
			continue
		}
		if search != "" {
			if re != nil {
				if !re.MatchString(rec.Message) && !re.MatchString(rec.Source) {
					continue
				}
			} else if !strings.Contains(strings.ToLower(rec.Message), search) && !strings.Contains(strings.ToLower(rec.Source), search) {
				continue
			}
		}
		out = append(out, rec)
	}

	if order != "asc" && order != "time_asc" {
		for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
			out[i], out[j] = out[j], out[i]
		}
	}
	return out
}

func (s *Server) createUserLocked(username, password, role string) *rbacUser {
	salt := randomHex(16)
	user := &rbacUser{
		ID:           randomHex(12),
		Username:     username,
		Role:         normalizeRole(role),
		PasswordHash: hashPassword(password, salt),
		Salt:         salt,
		TokenVersion: 1,
		Active:       true,
		CreatedAt:    time.Now().UnixMilli(),
	}
	s.usersByID[user.ID] = user
	s.userIDByName[strings.ToLower(username)] = user.ID
	return user
}

func (s *Server) handleListUsers(w http.ResponseWriter) {
	s.mu.RLock()
	list := make([]map[string]any, 0, len(s.usersByID))
	for _, u := range s.usersByID {
		list = append(list, userPayload(u))
	}
	s.mu.RUnlock()
	writeJSON(w, http.StatusOK, map[string]any{"users": list})
}

func (s *Server) handleCreateUser(w http.ResponseWriter, r *http.Request, actor *rbacUser) {
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
		Role     string `json:"role"`
	}
	if !decodeJSONBody(w, r, &body) {
		return
	}
	uname := strings.TrimSpace(body.Username)
	if len(uname) < 2 || len(body.Password) < 6 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Valid username and password (>=6 chars) required"})
		return
	}
	s.mu.Lock()
	if _, exists := s.userIDByName[strings.ToLower(uname)]; exists {
		s.mu.Unlock()
		writeJSON(w, http.StatusConflict, map[string]any{"error": "Username already exists"})
		return
	}
	created := s.createUserLocked(uname, body.Password, body.Role)
	s.mu.Unlock()
	s.addAudit("USER_CREATED", actor, s.clientIP(r), map[string]any{"targetUser": created.Username, "role": created.Role})
	writeJSON(w, http.StatusCreated, map[string]any{"user": userPayload(created)})
}

func (s *Server) handleUpdateUser(w http.ResponseWriter, r *http.Request, actor *rbacUser, id string) {
	var body struct {
		Role   string `json:"role"`
		Active *bool  `json:"active"`
	}
	if !decodeJSONBody(w, r, &body) {
		return
	}
	s.mu.Lock()
	target := s.usersByID[id]
	if target == nil {
		s.mu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "User not found"})
		return
	}
	if body.Role != "" {
		target.Role = normalizeRole(body.Role)
	}
	if body.Active != nil {
		target.Active = *body.Active
	}
	target.TokenVersion++
	s.mu.Unlock()
	s.addAudit("USER_UPDATED", actor, s.clientIP(r), map[string]any{"targetUser": target.Username, "role": target.Role})
	writeJSON(w, http.StatusOK, map[string]any{"user": userPayload(target)})
}

func (s *Server) handleDeleteUser(w http.ResponseWriter, r *http.Request, actor *rbacUser, id string) {
	if actor.ID == id {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Cannot delete your own active account"})
		return
	}
	s.mu.Lock()
	target := s.usersByID[id]
	if target == nil {
		s.mu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "User not found"})
		return
	}
	delete(s.userIDByName, strings.ToLower(target.Username))
	delete(s.usersByID, id)
	s.mu.Unlock()
	s.addAudit("USER_DELETED", actor, s.clientIP(r), map[string]any{"targetUser": target.Username})
	writeJSON(w, http.StatusOK, map[string]any{"message": "User deleted"})
}

func (s *Server) handleCreateTTLRule(w http.ResponseWriter, r *http.Request, actor *rbacUser) {
	var body struct {
		Level      string `json:"level"`
		Source     string `json:"source"`
		TTLSeconds int64  `json:"ttlSeconds"`
	}
	if !decodeJSONBody(w, r, &body) || body.TTLSeconds <= 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Positive ttlSeconds is required"})
		return
	}
	rule := ttlRule{
		ID:         randomHex(8),
		Level:      strings.ToLower(strings.TrimSpace(body.Level)),
		Source:     strings.TrimSpace(body.Source),
		TTLSeconds: body.TTLSeconds,
		CreatedAt:  time.Now().UnixMilli(),
	}
	s.mu.Lock()
	s.ttlRules = append(s.ttlRules, rule)
	s.mu.Unlock()
	s.addAudit("TTL_RULE_CREATED", actor, s.clientIP(r), map[string]any{"ruleId": rule.ID})
	writeJSON(w, http.StatusCreated, map[string]any{"rule": rule})
}

func (s *Server) handleDeleteTTLRule(w http.ResponseWriter, subPath string) {
	id := strings.TrimPrefix(subPath, "/api/ttl/rules/")
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, r := range s.ttlRules {
		if r.ID == id {
			s.ttlRules = append(s.ttlRules[:i], s.ttlRules[i+1:]...)
			writeJSON(w, http.StatusOK, map[string]any{"message": "TTL rule deleted"})
			return
		}
	}
	writeJSON(w, http.StatusNotFound, map[string]any{"error": "TTL rule not found"})
}

func (s *Server) purgeExpiredLogs() int64 {
	nowMs := time.Now().UnixMilli()
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.ttlRules) == 0 {
		return 0
	}
	kept := make([]LogRecord, 0, len(s.logs))
	var purged int64
	for _, rec := range s.logs {
		expired := false
		for _, rule := range s.ttlRules {
			if rule.Level != "" && rec.Level != rule.Level {
				continue
			}
			if rule.Source != "" && !strings.EqualFold(rec.Source, rule.Source) {
				continue
			}
			if nowMs-rec.Timestamp >= rule.TTLSeconds*1000 {
				expired = true
				break
			}
		}
		if expired {
			purged++
		} else {
			kept = append(kept, rec)
		}
	}
	s.logs = kept
	s.expiredPurged += purged
	return purged
}

func (s *Server) handleAddExcludedRoute(w http.ResponseWriter, r *http.Request, actor *rbacUser) {
	var body struct {
		Pattern string `json:"pattern"`
	}
	if !decodeJSONBody(w, r, &body) || strings.TrimSpace(body.Pattern) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Route pattern is required"})
		return
	}
	rule := excludedRule{
		ID:        randomHex(8),
		Pattern:   strings.TrimSpace(body.Pattern),
		Enabled:   true,
		CreatedAt: time.Now().UnixMilli(),
	}
	s.mu.Lock()
	s.excludedRules = append(s.excludedRules, rule)
	s.mu.Unlock()
	s.addAudit("EXCLUDED_ROUTE_ADDED", actor, s.clientIP(r), map[string]any{"pattern": rule.Pattern})
	writeJSON(w, http.StatusCreated, map[string]any{"rule": rule})
}

func (s *Server) handleToggleExcludedRoute(w http.ResponseWriter, id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.excludedRules {
		if s.excludedRules[i].ID == id {
			s.excludedRules[i].Enabled = !s.excludedRules[i].Enabled
			writeJSON(w, http.StatusOK, map[string]any{"rule": s.excludedRules[i]})
			return
		}
	}
	writeJSON(w, http.StatusNotFound, map[string]any{"error": "Exclusion rule not found"})
}

func (s *Server) handleDeleteExcludedRoute(w http.ResponseWriter, id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, r := range s.excludedRules {
		if r.ID == id {
			s.excludedRules = append(s.excludedRules[:i], s.excludedRules[i+1:]...)
			writeJSON(w, http.StatusOK, map[string]any{"message": "Exclusion rule deleted"})
			return
		}
	}
	writeJSON(w, http.StatusNotFound, map[string]any{"error": "Exclusion rule not found"})
}

func (s *Server) shouldSkipIntercept(path string) bool {
	if path == s.basePath || strings.HasPrefix(path, s.basePath+"/") {
		return true
	}
	for _, ex := range s.cfg.ExcludeRoutes {
		if matchRoutePattern(path, ex) {
			return true
		}
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, rule := range s.excludedRules {
		if rule.Enabled && matchRoutePattern(path, rule.Pattern) {
			return true
		}
	}
	return false
}

func matchRoutePattern(path, pattern string) bool {
	if pattern == "" {
		return false
	}
	if strings.HasSuffix(pattern, "*") {
		return strings.HasPrefix(path, strings.TrimSuffix(pattern, "*"))
	}
	if pattern == "/" {
		return path == "/"
	}
	return path == pattern || strings.HasPrefix(path, strings.TrimRight(pattern, "/")+"/")
}

func (s *Server) sanitizeHeaders(h http.Header) map[string]string {
	out := make(map[string]string, len(h))
	for k, vals := range h {
		lk := strings.ToLower(k)
		if lk == "authorization" || lk == "cookie" || lk == "x-api-key" || lk == "x-tracernest-key" {
			out[k] = "••••••••••••"
			continue
		}
		if _, sens := s.sensitiveSet[lk]; sens {
			out[k] = "••••••••••••"
			continue
		}
		out[k] = strings.Join(vals, ", ")
	}
	return out
}

func (s *Server) sanitizeMap(m map[string]any) map[string]any {
	if m == nil {
		return nil
	}
	out := make(map[string]any, len(m))
	for k, v := range m {
		if _, sens := s.sensitiveSet[strings.ToLower(k)]; sens {
			out[k] = "••••••••••••"
			continue
		}
		if nested, ok := v.(map[string]any); ok {
			out[k] = s.sanitizeMap(nested)
			continue
		}
		out[k] = v
	}
	return out
}

func (s *Server) issueSessionCookie(w http.ResponseWriter, r *http.Request, user *rbacUser) string {
	jti := randomHex(16)
	nowMs := time.Now().UnixMilli()
	expMs := nowMs + s.cfg.SessionTTL.Milliseconds()
	payload, _ := json.Marshal(map[string]any{
		"sub": user.ID,
		"jti": jti,
		"tv":  user.TokenVersion,
		"iat": nowMs,
		"exp": expMs,
	})
	b64 := base64.RawURLEncoding.EncodeToString(payload)
	sig := signHMAC(s.secret, b64)
	token := b64 + "." + sig

	s.mu.Lock()
	s.activeSessions[jti] = nowMs
	s.mu.Unlock()

	secureAttr := ""
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		secureAttr = "; Secure"
	}
	maxAge := int(s.cfg.SessionTTL.Seconds())
	w.Header().Set("Set-Cookie", fmt.Sprintf("tracernest_token=%s; Path=/; Max-Age=%d; HttpOnly; SameSite=Lax%s", url.QueryEscape(token), maxAge, secureAttr))
	return token
}

func (s *Server) clearSessionCookie(w http.ResponseWriter, r *http.Request) {
	secureAttr := ""
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		secureAttr = "; Secure"
	}
	w.Header().Set("Set-Cookie", "tracernest_token=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:01 GMT; HttpOnly; SameSite=Lax"+secureAttr)
}

func (s *Server) authenticate(r *http.Request) *rbacUser {
	token := extractToken(r)
	if token == "" {
		return nil
	}
	parts := strings.Split(token, ".")
	if len(parts) != 2 {
		return nil
	}
	expectedSig := signHMAC(s.secret, parts[0])
	if subtle.ConstantTimeCompare([]byte(parts[1]), []byte(expectedSig)) != 1 {
		return nil
	}
	rawPayload, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil
	}
	var claims struct {
		Sub string `json:"sub"`
		JTI string `json:"jti"`
		TV  int    `json:"tv"`
		Exp int64  `json:"exp"`
	}
	if err := json.Unmarshal(rawPayload, &claims); err != nil {
		return nil
	}
	nowMs := time.Now().UnixMilli()
	if claims.Exp <= nowMs || claims.Sub == "" || claims.JTI == "" {
		return nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if _, revoked := s.revokedTokens[claims.JTI]; revoked {
		return nil
	}
	if lastSeen, ok := s.activeSessions[claims.JTI]; ok {
		if nowMs-lastSeen > s.cfg.IdleTimeout.Milliseconds() {
			delete(s.activeSessions, claims.JTI)
			s.revokedTokens[claims.JTI] = claims.Exp
			return nil
		}
		s.activeSessions[claims.JTI] = nowMs
	}
	user := s.usersByID[claims.Sub]
	if user == nil || !user.Active || user.TokenVersion != claims.TV {
		return nil
	}
	userCopy := *user
	return &userCopy
}

func (s *Server) parseTokenMetadata(token string) (string, int64) {
	parts := strings.Split(token, ".")
	if len(parts) != 2 {
		return "", 0
	}
	rawPayload, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return "", 0
	}
	var claims struct {
		JTI string `json:"jti"`
		Exp int64  `json:"exp"`
	}
	_ = json.Unmarshal(rawPayload, &claims)
	return claims.JTI, claims.Exp
}

func (s *Server) createStreamTicket(userID string) string {
	ticket := randomHex(20)
	s.mu.Lock()
	s.streamTickets[ticket] = streamTicket{UserID: userID, ExpiresAt: time.Now().UnixMilli() + 15000}
	s.mu.Unlock()
	return ticket
}

func (s *Server) consumeStreamTicket(ticket string) *rbacUser {
	nowMs := time.Now().UnixMilli()
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.streamTickets[ticket]
	if !ok {
		return nil
	}
	delete(s.streamTickets, ticket)
	if nowMs > entry.ExpiresAt {
		return nil
	}
	return s.usersByID[entry.UserID]
}

func (s *Server) consumeRateLimit(key string) (bool, int64) {
	const maxAttempts = 10
	const windowMs = int64(15 * 60 * 1000)
	nowMs := time.Now().UnixMilli()
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.rateBuckets) > 4096 {
		for k, b := range s.rateBuckets {
			if nowMs > b.ResetAtMs {
				delete(s.rateBuckets, k)
			}
		}
	}
	b, ok := s.rateBuckets[key]
	if !ok || nowMs > b.ResetAtMs {
		s.rateBuckets[key] = &rateBucket{Count: 1, ResetAtMs: nowMs + windowMs}
		return true, 0
	}
	b.Count++
	if b.Count > maxAttempts {
		return false, maxInt64(1, (b.ResetAtMs-nowMs)/1000)
	}
	return true, 0
}

func (s *Server) resetRateLimit(keys ...string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, k := range keys {
		delete(s.rateBuckets, k)
	}
}

func (s *Server) addAudit(action string, actor *rbacUser, ip string, details map[string]any) {
	evt := auditEvent{
		ID:        randomHex(10),
		Timestamp: time.Now().UnixMilli(),
		Action:    action,
		IP:        ip,
		Details:   details,
	}
	if actor != nil {
		evt.UserID = actor.ID
		evt.Username = actor.Username
	}
	s.mu.Lock()
	if len(s.auditLogs) >= maxAuditEntries {
		copy(s.auditLogs, s.auditLogs[1:])
		s.auditLogs = s.auditLogs[:maxAuditEntries-1]
	}
	s.auditLogs = append(s.auditLogs, evt)
	s.mu.Unlock()
}

func (s *Server) requirePerm(w http.ResponseWriter, role, perm string) bool {
	for _, p := range permissionsForRole(role) {
		if p == perm {
			return true
		}
	}
	writeJSON(w, http.StatusForbidden, map[string]any{"error": "Forbidden"})
	return false
}

func (s *Server) clientIP(r *http.Request) string {
	if s.cfg.TrustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			if parts := strings.Split(xff, ","); len(parts) > 0 {
				return strings.TrimSpace(parts[0])
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil && host != "" {
		return host
	}
	return r.RemoteAddr
}

type statusRecorder struct {
	http.ResponseWriter
	statusCode  int
	wroteHeader bool
	bodyLimit   int
	buf         bytes.Buffer
}

func (sr *statusRecorder) WriteHeader(code int) {
	if !sr.wroteHeader {
		sr.statusCode = code
		sr.wroteHeader = true
		sr.ResponseWriter.WriteHeader(code)
	}
}

func (sr *statusRecorder) Write(p []byte) (int, error) {
	if !sr.wroteHeader {
		sr.WriteHeader(http.StatusOK)
	}
	if !strings.Contains(sr.Header().Get("Content-Type"), "text/event-stream") && sr.buf.Len() < sr.bodyLimit {
		rem := sr.bodyLimit - sr.buf.Len()
		if len(p) > rem {
			_, _ = sr.buf.Write(p[:rem])
		} else {
			_, _ = sr.buf.Write(p)
		}
	}
	return sr.ResponseWriter.Write(p)
}

func (sr *statusRecorder) Flush() {
	if fl, ok := sr.ResponseWriter.(http.Flusher); ok {
		fl.Flush()
	}
}

func (sr *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if hj, ok := sr.ResponseWriter.(http.Hijacker); ok {
		return hj.Hijack()
	}
	return nil, nil, fmt.Errorf("hijacker unsupported")
}

func (sr *statusRecorder) Unwrap() http.ResponseWriter {
	return sr.ResponseWriter
}

func (sr *statusRecorder) capturedBody() string {
	return sr.buf.String()
}

func captureRequestBody(r *http.Request, limit int) string {
	if r.Body == nil || r.Method == http.MethodGet || r.Method == http.MethodHead {
		return ""
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, int64(limit)))
	_ = r.Body.Close()
	r.Body = io.NopCloser(bytes.NewReader(raw))
	if err != nil {
		return ""
	}
	return string(raw)
}

func extractToken(r *http.Request) string {
	auth := r.Header.Get("Authorization")
	if strings.HasPrefix(auth, "Bearer ") {
		return strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
	}
	if c, err := r.Cookie("tracernest_token"); err == nil && c != nil {
		decoded, err := url.QueryUnescape(c.Value)
		if err == nil {
			return strings.TrimSpace(decoded)
		}
		return strings.TrimSpace(c.Value)
	}
	return ""
}

func extractOrCreateTraceID(r *http.Request) string {
	if tp := strings.TrimSpace(r.Header.Get("traceparent")); tp != "" {
		parts := strings.Split(tp, "-")
		if len(parts) >= 2 && len(parts[1]) == 32 {
			return parts[1]
		}
	}
	if rid := strings.TrimSpace(r.Header.Get("X-Request-Id")); rid != "" {
		return rid
	}
	return randomHex(16)
}

func permissionsForRole(role string) []string {
	switch normalizeRole(role) {
	case "admin":
		return []string{"logs:read", "logs:stream", "logs:clear", "logs:export", "users:manage", "alerts:manage", "ttl:manage", "audit:read", "system:manage"}
	case "operator":
		return []string{"logs:read", "logs:stream", "logs:export", "ttl:manage"}
	case "auditor":
		return []string{"logs:read", "logs:export", "audit:read"}
	default:
		return []string{"logs:read", "logs:stream"}
	}
}

func userPayload(u *rbacUser) map[string]any {
	return map[string]any{
		"id":                 u.ID,
		"username":           u.Username,
		"role":               u.Role,
		"active":             u.Active,
		"mustChangePassword": u.MustChangePassword,
		"permissions":        permissionsForRole(u.Role),
	}
}

func hashPassword(password, salt string) string {
	digest := hmac.New(sha256.New, []byte(salt))
	_, _ = digest.Write([]byte(password))
	dk := digest.Sum(nil)
	for i := 0; i < 10000; i++ {
		mac := hmac.New(sha256.New, dk)
		_, _ = mac.Write([]byte(salt))
		dk = mac.Sum(dk[:0])
	}
	return hex.EncodeToString(dk)
}

func verifyPassword(password, salt, storedHash string) bool {
	computed := hashPassword(password, salt)
	return subtle.ConstantTimeCompare([]byte(computed), []byte(storedHash)) == 1
}

func signHMAC(secret []byte, payload string) string {
	mac := hmac.New(sha256.New, secret)
	_, _ = mac.Write([]byte(payload))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func normalizeLevel(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "error", "err", "critical", "fatal":
		return "error"
	case "warn", "warning":
		return "warn"
	case "debug", "trace":
		return "debug"
	default:
		return "info"
	}
}

func normalizeRole(role string) string {
	switch strings.ToLower(strings.TrimSpace(role)) {
	case "admin", "operator", "auditor", "viewer":
		return strings.ToLower(strings.TrimSpace(role))
	default:
		return "viewer"
	}
}

func isDashboardRoute(sub string) bool {
	switch sub {
	case "", "/", "/login", "/setup", "/decryption", "/logs", "/apis", "/exclusions", "/ttl", "/settings", "/alerts", "/audit", "/users":
		return true
	default:
		return false
	}
}

func sanitizeForwardedPrefix(raw string) string {
	if raw == "" {
		return ""
	}
	first := strings.TrimSpace(strings.Split(raw, ",")[0])
	if !strings.HasPrefix(first, "/") {
		return ""
	}
	for _, r := range first {
		if !(r == '/' || r == '-' || r == '_' || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')) {
			return ""
		}
	}
	return strings.TrimRight(first, "/")
}

func sanitizeCSV(raw string) string {
	if raw == "" {
		return ""
	}
	switch raw[0] {
	case '=', '+', '-', '@', '\t', '\r':
		return "'" + raw
	default:
		return raw
	}
}

func decodeJSONBody(w http.ResponseWriter, r *http.Request, dst any) bool {
	raw, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Unable to read request body"})
		return false
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Invalid JSON body"})
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func pickPercentile(sorted []float64, pct float64) float64 {
	if len(sorted) == 0 {
		return 0
	}
	idx := int((pct / 100.0) * float64(len(sorted)))
	if idx >= len(sorted) {
		idx = len(sorted) - 1
	}
	return round2(sorted[idx])
}

func round2(v float64) float64 {
	return float64(int64(v*100+0.5)) / 100
}

func strVal(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

func nonEmpty(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

func parseIntQuery(raw string, def int) int {
	if raw == "" {
		return def
	}
	if v, err := strconv.Atoi(raw); err == nil {
		return v
	}
	return def
}

func parseInt64Query(raw string, def int64) int64 {
	if raw == "" {
		return def
	}
	if v, err := strconv.ParseInt(raw, 10, 64); err == nil {
		return v
	}
	return def
}

func clampInt(v, minV, maxV int) int {
	if v < minV {
		return minV
	}
	if v > maxV {
		return maxV
	}
	return v
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

func maxUint64(a, b uint64) uint64 {
	if a > b {
		return a
	}
	return b
}

func minFloat(a, b float64) float64 {
	if a < b {
		return a
	}
	return b
}
