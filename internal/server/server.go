// Package server는 SUNSET Linux Manager의 콘솔+API 서버다.
// Node판 apps/server를 Go로 동등하게 재작성했다: 인증/세션/권한, 파일 매니저
// (범위 jail), 공유 링크, 휴지통, zip, 리눅스 사용자/그룹/서비스/프로세스
// (특권 에이전트 경유), 감사, 설정, TOTP, 내장 터미널 WebSocket, 정적 콘솔.
// 웹/API는 비특권 전용 계정으로만 실행하고 root 작업은 에이전트만 수행한다.
package server

import (
	"bufio"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

type apiError struct {
	status  int
	code    string
	message string
}

func (e *apiError) Error() string { return e.message }

func badRequest(message string) *apiError {
	return &apiError{status: 400, code: "VALIDATION", message: message}
}
func unauthorized(message string) *apiError {
	if message == "" {
		message = "로그인이 필요합니다."
	}
	return &apiError{status: 401, code: "UNAUTHORIZED", message: message}
}
func forbidden(message string) *apiError {
	if message == "" {
		message = "이 작업을 수행할 권한이 없습니다."
	}
	return &apiError{status: 403, code: "FORBIDDEN", message: message}
}
func notFound(message string) *apiError {
	if message == "" {
		message = "요청한 항목을 찾을 수 없습니다."
	}
	return &apiError{status: 404, code: "NOT_FOUND", message: message}
}
func conflict(message string) *apiError {
	return &apiError{status: 409, code: "CONFLICT", message: message}
}

// maskSensitiveURL은 공유 토큰이 로그에 남지 않게 URL을 마스킹한다.
var shareURLPattern = regexp.MustCompile(`/s/[^/?#]+`)

func maskSensitiveURL(rawURL string) string {
	return shareURLPattern.ReplaceAllString(rawURL, "/s/***")
}

type terminalSessionOwner struct {
	accountID int64
	username  string
	cwd       string
}

type app struct {
	cfg       *serverConfig
	db        *database
	agent     *agentClient
	consoleFS fs.FS
	version   string

	loginLimiter *loginRateLimiter
	shareLimiter *shareRateLimiter

	terminalMu       sync.Mutex
	terminalSessions map[string]terminalSessionOwner
	terminalSockets  map[string]map[*terminalSocket]bool

	scopeSizeMu    sync.Mutex
	scopeSizeCache map[string]scopeSizeEntry

	countsMu    sync.Mutex
	countsCache *countsEntry

	metricsMu     sync.Mutex
	lastCPUSample *cpuSample
	lastNetSample *netSample
}

type scopeSizeEntry struct {
	size      int64
	expiresAt time.Time
}

type countsEntry struct {
	linuxUsers int64
	groups     int64
	expiresAt  time.Time
}

// Run은 콘솔+API 서버를 실행한다. ctx가 취소되면 우아하게 종료한다.
func Run(ctx context.Context, args []string, consoleFS fs.FS, version string) error {
	cfg, err := loadConfigFromArgs(args)
	if err != nil {
		return err
	}
	allowRoot := ""
	if cfg.allowRoot {
		allowRoot = "1"
	}
	ok, warning, message := checkRootPolicy(os.Getuid(), allowRoot)
	if !ok {
		return errors.New(message)
	}
	if warning != "" {
		log.Print(warning)
	}
	application, err := buildApp(cfg, consoleFS, version)
	if err != nil {
		return err
	}
	defer application.close()

	listener, err := net.Listen("tcp", net.JoinHostPort(cfg.host, strconv.Itoa(cfg.port)))
	if err != nil {
		return err
	}
	server := &http.Server{
		Handler:           application.handler(),
		ReadHeaderTimeout: 30 * time.Second,
	}
	cleanupDone := make(chan struct{})
	go func() {
		ticker := time.NewTicker(time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				application.cleanupExpired()
			case <-cleanupDone:
				return
			}
		}
	}()
	defer close(cleanupDone)

	configLabel := cfg.configPath
	if configLabel == "" {
		configLabel = "(기본값+환경변수)"
	}
	log.Printf("[server] SUNSET Linux Manager 시작: http://localhost:%d (config=%s, files=%s)", cfg.port, configLabel, cfg.filesRoot)
	serveErr := make(chan error, 1)
	go func() { serveErr <- server.Serve(listener) }()
	select {
	case err := <-serveErr:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdownCtx)
		return nil
	}
}

// cleanupExpired는 만료 세션·감사 로그·오래된 휴지통을 정리한다.
func (a *app) cleanupExpired() {
	a.db.cleanupExpired(a.cfg.auditRetentionDays)
	if a.cfg.trashRetentionDays > 0 {
		cutoff := formatISO(time.Now().Add(-time.Duration(a.cfg.trashRetentionDays) * 24 * time.Hour))
		rows, err := a.db.raw.Query("SELECT id FROM trash WHERE deleted_at < ?", cutoff)
		if err == nil {
			var ids []string
			for rows.Next() {
				var id string
				if rows.Scan(&id) == nil {
					ids = append(ids, id)
				}
			}
			rows.Close()
			for _, id := range ids {
				_ = os.RemoveAll(filepath.Join(a.cfg.dataDir, "trash", id))
				_, _ = a.db.raw.Exec("DELETE FROM trash WHERE id = ?", id)
			}
		}
	}
}

func buildApp(cfg *serverConfig, consoleFS fs.FS, version string) (*app, error) {
	// 운영 모드 기본 비밀값 기동 거부(loadConfig를 거치지 않은 경우도 방어).
	if err := assertProductionSecrets(cfg); err != nil {
		return nil, err
	}
	db, err := openDatabase(cfg)
	if err != nil {
		return nil, err
	}
	if err := db.seed(cfg); err != nil {
		db.close()
		return nil, err
	}
	if cfg.syncSettings {
		// config.xml이 기준이다. 콘솔 설정 화면 변경은 즉시 반영되지만
		// 재기동하면 config.xml 값으로 돌아간다.
		terminal := "0"
		if cfg.terminalEnabled {
			terminal = "1"
		}
		_ = db.setSetting("siteName", cfg.siteName)
		_ = db.setSetting("terminalEnabled", terminal)
		_ = db.setSetting("sessionHours", strconv.Itoa(cfg.sessionHours))
		_ = db.setSetting("uploadQuotaMb", strconv.FormatInt(cfg.uploadQuotaBytes/(1024*1024), 10))
	}
	if err := os.MkdirAll(cfg.filesRoot, 0o700); err != nil {
		db.close()
		return nil, err
	}
	// 샘플 파일은 데모 모드에서만 만든다.
	if cfg.seedDemo {
		seedFiles(cfg.filesRoot)
	}
	db.cleanupExpired(cfg.auditRetentionDays)
	db.tightenFilePermissions()

	agent, err := newAgentClient(cfg.agentSocket, cfg.agentTCPURL, cfg.agentToken)
	if err != nil {
		db.close()
		return nil, err
	}
	if cfg.consoleDist != "" {
		consoleFS = os.DirFS(cfg.consoleDist)
	}
	return &app{
		cfg:              cfg,
		db:               db,
		agent:            agent,
		consoleFS:        consoleFS,
		version:          version,
		loginLimiter:     newLoginRateLimiter(),
		shareLimiter:     newShareRateLimiter(),
		terminalSessions: map[string]terminalSessionOwner{},
		terminalSockets:  map[string]map[*terminalSocket]bool{},
		scopeSizeCache:   map[string]scopeSizeEntry{},
	}, nil
}

func (a *app) close() {
	a.closeAllTerminals()
	a.agent.close()
	a.db.close()
}

// ---- 요청 컨텍스트 헬퍼 ----

func (a *app) clientIP(r *http.Request) string {
	if a.cfg.trustProxy {
		if forwarded := r.Header.Get("x-forwarded-for"); forwarded != "" {
			return strings.TrimSpace(strings.Split(forwarded, ",")[0])
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func (a *app) isHTTPS(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	if a.cfg.trustProxy {
		proto := r.Header.Get("x-forwarded-proto")
		if strings.TrimSpace(strings.Split(proto, ",")[0]) == "https" {
			return true
		}
	}
	return false
}

func (a *app) auditLog(r *http.Request, account *accountRow, action, target, detail string) {
	actor := "anonymous"
	if account != nil {
		actor = account.username
	}
	a.db.audit(actor, action, target, detail, a.clientIP(r))
}

// scopeRootFor: admin은 FILES_ROOT 전체, 그 외는 FILES_ROOT/<username>.
func (a *app) scopeRootFor(account *accountRow) string {
	if account.role == "admin" {
		return a.cfg.filesRoot
	}
	return filepath.Join(a.cfg.filesRoot, account.username)
}

// scopeRootForOwner는 공유 소유자 기준 범위다(공개 다운로드 시 사용).
func (a *app) scopeRootForOwner(owner string) string {
	row, err := scanAccount(a.db.raw.QueryRow(
		"SELECT "+accountColumns+" FROM accounts WHERE username = ?", owner))
	if err == nil {
		return a.scopeRootFor(row)
	}
	return filepath.Join(a.cfg.filesRoot, owner)
}

type pagination struct {
	page     int
	pageSize int
	offset   int
}

func parsePagination(query url.Values) pagination {
	page := int(queryFloat(query.Get("page"), 1))
	if page < 1 {
		page = 1
	}
	pageSize := int(queryFloat(query.Get("pageSize"), 50))
	if pageSize < 1 {
		pageSize = 1
	}
	if pageSize > 200 {
		pageSize = 200
	}
	return pagination{page: page, pageSize: pageSize, offset: (page - 1) * pageSize}
}

func queryFloat(raw string, fallback float64) float64 {
	if raw == "" {
		return fallback
	}
	value, err := strconv.ParseFloat(raw, 64)
	if err != nil || value != value { // NaN
		return fallback
	}
	// Math.floor 후 || fallback 규칙: 0이면 fallback
	floored := float64(int64(value))
	if floored == 0 {
		return fallback
	}
	return floored
}

// ---- 본문 파싱 ----

const maxBodyBytes = 2 * 1024 * 1024

// decodeBody는 JSON 본문을 구조체로 읽고, 존재한 필드 집합을 함께 돌려준다
// (null과 미지정을 구분해야 하는 PATCH 계약용).
func decodeBody(r *http.Request, target any) (map[string]bool, error) {
	present := map[string]bool{}
	if r.Body == nil || r.ContentLength == 0 {
		// 본문 없는 POST도 빈 객체로 취급한다.
		raw, err := io.ReadAll(io.LimitReader(r.Body, maxBodyBytes+1))
		if err != nil || len(raw) == 0 {
			return present, nil
		}
		return decodeBodyBytes(raw, target, present)
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBodyBytes+1))
	if err != nil {
		return present, badRequest("요청 본문을 읽을 수 없습니다.")
	}
	if len(raw) > maxBodyBytes {
		return present, &apiError{status: 413, code: "TOO_LARGE", message: "요청 크기가 상한을 초과했습니다."}
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return present, nil
	}
	return decodeBodyBytes(raw, target, present)
}

func decodeBodyBytes(raw []byte, target any, present map[string]bool) (map[string]bool, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return present, &apiError{status: 400, code: "BAD_REQUEST", message: "요청을 처리할 수 없습니다."}
	}
	for key := range fields {
		present[key] = true
	}
	if target != nil {
		if err := json.Unmarshal(raw, target); err != nil {
			return present, badRequest("입력값이 올바르지 않습니다.")
		}
	}
	return present, nil
}

// ---- 응답 ----

func writeJSON(w http.ResponseWriter, status int, value any) {
	raw, err := json.Marshal(value)
	if err != nil {
		raw = []byte(`{"error":"서버 내부 오류가 발생했습니다.","code":"INTERNAL"}`)
		status = 500
	}
	w.Header().Set("content-type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(raw)
}

func writeRawJSON(w http.ResponseWriter, status int, raw json.RawMessage) {
	w.Header().Set("content-type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(raw)
}

func (a *app) writeError(w http.ResponseWriter, r *http.Request, err error) {
	var apiErr *apiError
	if errors.As(err, &apiErr) {
		writeJSON(w, apiErr.status, map[string]any{"error": apiErr.message, "code": apiErr.code})
		return
	}
	if strings.Contains(err.Error(), "UNIQUE constraint") {
		writeJSON(w, 409, map[string]any{"error": "이미 존재하는 항목과 충돌했습니다.", "code": "CONFLICT"})
		return
	}
	if a.cfg.logger {
		log.Printf("[server] 내부 오류 %s %s: %v", r.Method, maskSensitiveURL(r.URL.RequestURI()), err)
	}
	writeJSON(w, 500, map[string]any{"error": "서버 내부 오류가 발생했습니다.", "code": "INTERNAL"})
}

// handlerFunc는 오류를 반환하는 핸들러다. account는 인증 래퍼가 채운다.
type handlerFunc func(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error

type route struct {
	method  string
	pattern string
	handler handlerFunc
}

func (a *app) routes() []route {
	read := func(perm string, h handlerFunc) handlerFunc { return a.requirePerm(perm, h) }
	auth := func(h handlerFunc) handlerFunc { return a.requireAuth(h) }
	return []route{
		{"GET", "/api/health", a.handleHealth},
		{"GET", "/api/auth/config", a.handleAuthConfig},
		{"POST", "/api/auth/login", a.handleLogin},
		{"POST", "/api/auth/logout", auth(a.handleLogout)},
		{"GET", "/api/auth/me", auth(a.handleMe)},
		{"POST", "/api/auth/password", auth(a.handlePasswordChange)},
		{"GET", "/api/auth/sessions", auth(a.handleSessions)},
		{"DELETE", "/api/auth/sessions/others", auth(a.handleSessionsRevokeOthers)},
		{"POST", "/api/auth/totp/setup", auth(a.handleTotpSetup)},
		{"POST", "/api/auth/totp/enable", auth(a.handleTotpEnable)},
		{"POST", "/api/auth/totp/disable", auth(a.handleTotpDisable)},
		{"GET", "/api/accounts", read("accounts.write", a.handleAccountsList)},
		{"POST", "/api/accounts", read("accounts.write", a.handleAccountCreate)},
		{"PATCH", "/api/accounts/:id", read("accounts.write", a.handleAccountPatch)},
		{"DELETE", "/api/accounts/:id", read("accounts.write", a.handleAccountDelete)},

		{"GET", "/api/dashboard", read("dashboard.read", a.handleDashboard)},
		{"GET", "/api/system/metrics", read("dashboard.read", a.handleMetrics)},
		{"GET", "/api/audit", read("audit.read", a.handleAudit)},
		{"GET", "/api/audit/export.csv", read("audit.read", a.handleAuditExport)},
		{"GET", "/api/settings", read("dashboard.read", a.handleSettingsGet)},
		{"PUT", "/api/settings", read("settings.write", a.handleSettingsPut)},

		{"GET", "/api/files", read("files.read", a.handleFilesList)},
		{"GET", "/api/files/search", read("files.read", a.handleFilesSearch)},
		{"GET", "/api/files/content", read("files.read", a.handleFileContentGet)},
		{"PUT", "/api/files/content", read("files.write", a.handleFileContentPut)},
		{"POST", "/api/files/mkdir", read("files.write", a.handleMkdir)},
		{"POST", "/api/files/rename", read("files.write", a.moveLike("rename"))},
		{"POST", "/api/files/move", read("files.write", a.moveLike("move"))},
		{"POST", "/api/files/copy", read("files.write", a.moveLike("copy"))},
		{"DELETE", "/api/files", read("files.write", a.handleFileDelete)},
		{"POST", "/api/files/bulk", read("files.write", a.handleFilesBulk)},
		{"POST", "/api/files/upload", read("files.write", a.handleUpload)},
		{"POST", "/api/files/zip", read("files.write", a.handleZipCreate)},
		{"POST", "/api/files/unzip", read("files.write", a.handleUnzip)},
		{"GET", "/api/files/checksum", read("files.read", a.handleChecksum)},
		{"GET", "/api/files/properties", read("files.read", a.handleProperties)},
		{"POST", "/api/files/chmod", read("files.write", a.handleChmod)},
		{"GET", "/api/files/download", read("files.read", a.handleDownload)},
		{"GET", "/api/files/preview", read("files.read", a.handlePreview)},

		{"GET", "/api/trash", read("files.write", a.handleTrashList)},
		{"POST", "/api/trash/empty", read("files.write", a.handleTrashEmpty)},
		{"POST", "/api/trash/:id/restore", read("files.write", a.handleTrashRestore)},
		{"DELETE", "/api/trash/:id", read("files.write", a.handleTrashDelete)},

		{"GET", "/api/shares", read("files.share", a.handleSharesList)},
		{"POST", "/api/shares", read("files.share", a.handleShareCreate)},
		{"DELETE", "/api/shares/:id", read("files.share", a.handleShareDelete)},
		{"GET", "/s/:token", a.handleSharePage},
		{"POST", "/s/:token/download", a.handleShareDownload},

		{"GET", "/api/linux-users", read("users.read", a.handleLinuxUsers)},
		{"POST", "/api/linux-users", read("users.write", a.handleLinuxUserCreate)},
		{"PATCH", "/api/linux-users/:name", read("users.write", a.handleLinuxUserPatch)},
		{"DELETE", "/api/linux-users/:name", read("users.write", a.handleLinuxUserDelete)},
		{"POST", "/api/linux-users/:name/password", read("users.write", a.handleLinuxUserPassword)},
		{"GET", "/api/linux-groups", read("groups.read", a.handleLinuxGroups)},
		{"POST", "/api/linux-groups", read("groups.write", a.handleLinuxGroupCreate)},
		{"DELETE", "/api/linux-groups/:name", read("groups.write", a.handleLinuxGroupDelete)},
		{"POST", "/api/linux-groups/:name/members", read("groups.write", a.handleLinuxGroupMemberAdd)},
		{"DELETE", "/api/linux-groups/:name/members/:username", read("groups.write", a.handleLinuxGroupMemberRemove)},

		{"GET", "/api/services", read("services.read", a.handleServices)},
		{"POST", "/api/services/:unit/start", read("services.write", a.serviceAction("start"))},
		{"POST", "/api/services/:unit/stop", read("services.write", a.serviceAction("stop"))},
		{"POST", "/api/services/:unit/restart", read("services.write", a.serviceAction("restart"))},
		{"GET", "/api/services/:unit/logs", read("services.read", a.handleServiceLogs)},
		{"GET", "/api/processes", read("processes.read", a.handleProcesses)},
		{"DELETE", "/api/processes/:pid", read("processes.write", a.handleProcessKill)},

		{"POST", "/api/terminal/sessions", read("terminal.use", a.handleTerminalCreate)},
		{"GET", "/api/terminal/sessions/:id/ws", read("terminal.use", a.handleTerminalWS)},
		{"POST", "/api/terminal/sessions/:id/input", read("terminal.use", a.handleTerminalInput)},
		{"GET", "/api/terminal/sessions/:id/output", read("terminal.use", a.handleTerminalOutput)},
		{"DELETE", "/api/terminal/sessions/:id", read("terminal.use", a.handleTerminalDelete)},
	}
}

func matchPattern(pattern, urlPath string) (map[string]string, bool) {
	patternParts := strings.Split(strings.TrimPrefix(pattern, "/"), "/")
	pathParts := strings.Split(strings.TrimPrefix(urlPath, "/"), "/")
	if len(patternParts) != len(pathParts) {
		return nil, false
	}
	params := map[string]string{}
	for i, part := range patternParts {
		if strings.HasPrefix(part, ":") {
			if pathParts[i] == "" {
				return nil, false
			}
			params[part[1:]] = pathParts[i]
			continue
		}
		if part != pathParts[i] {
			return nil, false
		}
	}
	return params, true
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (rec *statusRecorder) WriteHeader(status int) {
	rec.status = status
	rec.ResponseWriter.WriteHeader(status)
}

func (rec *statusRecorder) Write(raw []byte) (int, error) {
	if rec.status == 0 {
		rec.status = 200
	}
	return rec.ResponseWriter.Write(raw)
}

// Unwrap은 WebSocket 업그레이드(Hijacker 등)를 위해 원본을 노출한다.
func (rec *statusRecorder) Unwrap() http.ResponseWriter { return rec.ResponseWriter }

// Hijack은 WebSocket 업그레이드를 위해 원본 ResponseWriter에 위임한다.
func (rec *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hijacker, ok := rec.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, http.ErrNotSupported
	}
	return hijacker.Hijack()
}

// Flush는 스트리밍 응답을 위해 원본에 위임한다.
func (rec *statusRecorder) Flush() {
	if flusher, ok := rec.ResponseWriter.(http.Flusher); ok {
		flusher.Flush()
	}
}

func (a *app) handler() http.Handler {
	routes := a.routes()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		started := time.Now()
		rec := &statusRecorder{ResponseWriter: w}
		a.serve(rec, r, routes)
		if a.cfg.logger {
			urlPath := r.URL.Path
			if urlPath != "/api/health" &&
				!regexp.MustCompile(`^/api/terminal/sessions/[^/]+/output$`).MatchString(urlPath) {
				status := rec.status
				if status == 0 {
					status = 200
				}
				// 요청 본문(비밀번호 등)과 쿠키는 로그에 남기지 않는다.
				log.Printf("[server] %s %s %d %dms", r.Method,
					maskSensitiveURL(r.URL.RequestURI()), status, time.Since(started).Milliseconds())
			}
		}
	})
}

func (a *app) serve(w http.ResponseWriter, r *http.Request, routes []route) {
	urlPath := r.URL.Path
	header := w.Header()
	header.Set("x-content-type-options", "nosniff")
	header.Set("referrer-policy", "no-referrer")
	header.Set("x-frame-options", "SAMEORIGIN")
	header.Set("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=()")
	if a.cfg.cookieSecure || a.isHTTPS(r) {
		header.Set("strict-transport-security", "max-age=31536000; includeSubDomains")
	}
	switch {
	case strings.HasPrefix(urlPath, "/api/"):
		header.Set("content-security-policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'")
	case strings.HasPrefix(urlPath, "/s/"):
		header.Set("content-security-policy",
			"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
	default:
		header.Set("content-security-policy",
			"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "+
				"img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; "+
				"connect-src 'self' ws: wss:; frame-ancestors 'self'; base-uri 'self'; form-action 'self'")
	}

	// 변경 요청 Origin 검사(CSRF)
	mutating := r.Method == http.MethodPost || r.Method == http.MethodPut ||
		r.Method == http.MethodPatch || r.Method == http.MethodDelete
	if mutating && (strings.HasPrefix(urlPath, "/api/") || strings.HasPrefix(urlPath, "/s/")) {
		if origin := r.Header.Get("origin"); origin != "" {
			parsed, err := url.Parse(origin)
			if err != nil || parsed.Host == "" {
				a.writeError(w, r, &apiError{status: 403, code: "FORBIDDEN", message: "요청 출처가 올바르지 않습니다."})
				return
			}
			host := r.Host
			if a.cfg.trustProxy {
				if forwarded := r.Header.Get("x-forwarded-host"); forwarded != "" {
					host = strings.TrimSpace(strings.Split(forwarded, ",")[0])
				}
			}
			if parsed.Host != host {
				a.writeError(w, r, &apiError{status: 403, code: "FORBIDDEN", message: "교차 출처 요청은 허용하지 않습니다."})
				return
			}
		}
		if r.Header.Get("sec-fetch-site") == "cross-site" {
			a.writeError(w, r, &apiError{status: 403, code: "FORBIDDEN", message: "교차 출처 요청은 허용하지 않습니다."})
			return
		}
	}

	for _, route := range routes {
		methodMatches := route.method == r.Method ||
			(r.Method == http.MethodHead && route.method == http.MethodGet &&
				!strings.HasSuffix(route.pattern, "/ws"))
		if !methodMatches {
			continue
		}
		if params, matched := matchPattern(route.pattern, urlPath); matched {
			if err := route.handler(w, r, nil, params); err != nil {
				a.writeError(w, r, err)
			}
			return
		}
	}
	a.serveNotFound(w, r)
}

func (a *app) handleHealth(w http.ResponseWriter, r *http.Request, _ *accountRow, _ map[string]string) error {
	health := a.agent.health(r.Context())
	mode, ok, pty := "unknown", false, false
	if health != nil {
		mode, ok, pty = health.Mode, health.OK, health.PTY
	}
	writeJSON(w, 200, map[string]any{
		"ok":    true,
		"agent": map[string]any{"mode": mode, "ok": ok, "pty": pty},
	})
	return nil
}

var compressiblePattern = regexp.MustCompile(`^(text/|application/(json|javascript|xml)|image/svg)`)

// serveNotFound는 정적 콘솔 서빙 + SPA 폴백이다.
func (a *app) serveNotFound(w http.ResponseWriter, r *http.Request) {
	urlPath := r.URL.Path
	if strings.HasPrefix(urlPath, "/api/") || strings.HasPrefix(urlPath, "/s/") {
		writeJSON(w, 404, map[string]any{"error": "요청한 경로를 찾을 수 없습니다.", "code": "NOT_FOUND"})
		return
	}
	indexInfo, indexErr := fs.Stat(a.consoleFS, "index.html")
	if indexErr != nil {
		writeJSON(w, 200, map[string]any{
			"name":    "SUNSET Linux Manager",
			"message": "콘솔 빌드(apps/console/dist)가 아직 없습니다. API는 /api 아래에서 동작합니다. 콘솔을 빌드한 뒤 다시 접속해 주세요.",
			"api":     "/api/health",
		})
		return
	}
	if (r.Method == http.MethodGet || r.Method == http.MethodHead) && urlPath != "/" {
		if a.serveStaticFile(w, r, urlPath) {
			return
		}
	}
	w.Header().Set("content-type", "text/html; charset=utf-8")
	w.Header().Set("cache-control", "no-cache")
	if r.Method == http.MethodHead {
		w.Header().Set("content-length", strconv.FormatInt(indexInfo.Size(), 10))
		w.WriteHeader(200)
		return
	}
	file, err := a.consoleFS.Open("index.html")
	if err != nil {
		a.writeError(w, r, err)
		return
	}
	defer file.Close()
	w.WriteHeader(200)
	_, _ = io.Copy(w, file)
}

func (a *app) serveStaticFile(w http.ResponseWriter, r *http.Request, urlPath string) bool {
	// jail: .. 성분과 절대경로 탈출을 거부하고 SPA 폴백으로 흡수한다.
	cleaned := path.Clean("/" + strings.TrimPrefix(urlPath, "/"))
	rel := strings.TrimPrefix(cleaned, "/")
	if rel == "" || rel == "." || strings.HasPrefix(rel, "../") {
		return false
	}
	file, err := a.consoleFS.Open(rel)
	if err != nil {
		return false
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.IsDir() {
		return false
	}
	contentType := mimeTypeFor(rel)
	etag := fmt.Sprintf("W/\"%d-%d\"", info.Size(), info.ModTime().UnixMilli())
	header := w.Header()
	header.Set("content-type", contentType)
	header.Set("etag", etag)
	// 해시가 붙은 번들 자산은 영구 캐시, 그 외는 짧게 캐시한다.
	if strings.HasPrefix(urlPath, "/assets/") {
		header.Set("cache-control", "public, max-age=31536000, immutable")
	} else {
		header.Set("cache-control", "public, max-age=3600")
	}
	if ifNoneMatch := r.Header.Get("if-none-match"); ifNoneMatch != "" {
		for _, candidate := range strings.Split(ifNoneMatch, ",") {
			if strings.TrimSpace(candidate) == etag {
				w.WriteHeader(304)
				return true
			}
		}
	}
	if r.Method == http.MethodHead {
		header.Set("content-length", strconv.FormatInt(info.Size(), 10))
		w.WriteHeader(200)
		return true
	}
	if strings.Contains(r.Header.Get("accept-encoding"), "gzip") &&
		compressiblePattern.MatchString(contentType) && info.Size() > 1024 {
		header.Set("content-encoding", "gzip")
		header.Set("vary", "accept-encoding")
		w.WriteHeader(200)
		gzipWriter, _ := gzip.NewWriterLevel(w, 6)
		_, _ = io.Copy(gzipWriter, file)
		_ = gzipWriter.Close()
		return true
	}
	header.Set("content-length", strconv.FormatInt(info.Size(), 10))
	w.WriteHeader(200)
	_, _ = io.Copy(w, file)
	return true
}

var errNoRows = sql.ErrNoRows

// nullString은 sql.NullString을 JSON 값(string|null)으로 바꾼다.
func nullString(value sql.NullString) any {
	if value.Valid {
		return value.String
	}
	return nil
}

func parseIDParam(raw string) int64 {
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		return -1
	}
	return id
}
