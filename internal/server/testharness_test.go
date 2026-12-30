package server

// Node판 테스트(apps/server/test, packages/shared/test)를 Go로 옮긴 검증.
// 실제 에이전트 대신 내부 API 계약(apps/agent/src/app.ts)을 따르는
// 인메모리 가짜 에이전트를 loopback TCP로 띄운다.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
)

const testAgentToken = "test-agent-token-0123456789"

type fakeUser struct {
	Username  string   `json:"username"`
	UID       int      `json:"uid"`
	GID       int      `json:"gid"`
	Home      string   `json:"home"`
	Shell     string   `json:"shell"`
	Groups    []string `json:"groups"`
	Locked    bool     `json:"locked"`
	ExpiresAt any      `json:"expiresAt"`
}

type fakeGroup struct {
	Name    string   `json:"name"`
	GID     int      `json:"gid"`
	Members []string `json:"members"`
}

type fakeService struct {
	Unit        string `json:"unit"`
	Description string `json:"description"`
	ActiveState string `json:"activeState"`
	SubState    string `json:"subState"`
	Enabled     bool   `json:"enabled"`
	logs        []string
}

type fakeProcess struct {
	PID         int     `json:"pid"`
	User        string  `json:"user"`
	CPUPercent  float64 `json:"cpuPercent"`
	MemoryBytes int64   `json:"memoryBytes"`
	Command     string  `json:"command"`
}

type fakeTerminal struct {
	id       string
	username string
	cwd      string
	output   []byte
	alive    bool
	exitCode any
	cols     int
	rows     int
}

type fakeAgent struct {
	mu        sync.Mutex
	users     []*fakeUser
	groups    []*fakeGroup
	services  []*fakeService
	processes []*fakeProcess
	terminals map[string]*fakeTerminal
	nextUID   int
	nextGid   int
	seq       int
}

func newFakeAgent() *fakeAgent {
	agent := &fakeAgent{
		terminals: map[string]*fakeTerminal{},
		nextUID:   1003,
		nextGid:   1004,
		users: []*fakeUser{
			{"demo", 1000, 1000, "/home/demo", "/bin/bash", []string{"demo", "sudo"}, false, nil},
			{"operator1", 1001, 1001, "/home/operator1", "/bin/bash", []string{"operator1", "developers"}, false, nil},
			{"viewer1", 1002, 1002, "/home/viewer1", "/bin/bash", []string{"viewer1"}, false, nil},
		},
		groups: []*fakeGroup{
			{"demo", 1000, []string{"demo"}},
			{"sudo", 27, []string{"demo"}},
			{"operator1", 1001, []string{"operator1"}},
			{"viewer1", 1002, []string{"viewer1"}},
			{"developers", 1003, []string{"operator1"}},
		},
		processes: []*fakeProcess{
			{1, "root", 0.1, 12 << 20, "/sbin/init"},
			{412, "root", 0.4, 28 << 20, "/usr/sbin/sshd -D"},
			{918, "demo", 2.3, 180 << 20, "sunset-linux-manager serve"},
			{1024, "operator1", 0.8, 64 << 20, "-bash"},
			{2048, "www-data", 1.2, 96 << 20, "nginx: worker process"},
			{3072, "postgres", 0.0, 140 << 20, "postgres: checkpointer"},
		},
	}
	makeService := func(unit, description string, active, enabled bool) *fakeService {
		activeState, subState := "inactive", "dead"
		if active {
			activeState, subState = "active", "running"
		}
		return &fakeService{
			Unit: unit, Description: description, ActiveState: activeState,
			SubState: subState, Enabled: enabled,
			logs: []string{unit + ": 가상 서비스 로그입니다(mock 모드)."},
		}
	}
	agent.services = []*fakeService{
		makeService("ssh.service", "OpenBSD Secure Shell server", true, true),
		makeService("cron.service", "Regular background program processing daemon", true, true),
		makeService("nginx.service", "A high performance web server", true, true),
		makeService("postgresql.service", "PostgreSQL RDBMS", false, true),
		makeService("docker.service", "Docker Application Container Engine", false, false),
		makeService("redis-server.service", "Advanced key-value store", true, true),
		makeService("sunset-linux-manager.service", "SUNSET Linux Manager server", true, true),
		makeService("backup.timer.service", "Daily backup job", false, false),
	}
	return agent
}

func (f *fakeAgent) findUser(name string) *fakeUser {
	for _, user := range f.users {
		if user.Username == name {
			return user
		}
	}
	return nil
}

func (f *fakeAgent) findGroup(name string) *fakeGroup {
	for _, group := range f.groups {
		if group.Name == name {
			return group
		}
	}
	return nil
}

func agentJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("content-type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func agentError(w http.ResponseWriter, status int, code, message string) {
	agentJSON(w, status, map[string]any{"error": message, "code": code})
}

func (f *fakeAgent) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-agent-token") != testAgentToken {
			agentError(w, 401, "UNAUTHORIZED", "에이전트 토큰이 올바르지 않습니다.")
			return
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		segments := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
		if r.URL.Path == "/" {
			segments = nil
		}
		for i, segment := range segments {
			decoded, _ := url.PathUnescape(segment)
			segments[i] = decoded
		}
		var body map[string]any
		if r.Body != nil {
			raw, _ := io.ReadAll(r.Body)
			if len(raw) > 0 {
				_ = json.Unmarshal(raw, &body)
			}
		}
		if body == nil {
			body = map[string]any{}
		}

		switch {
		case r.Method == "GET" && r.URL.Path == "/health":
			agentJSON(w, 200, map[string]any{"ok": true, "mode": "mock", "version": "1.0.0", "pty": false})
		case r.Method == "GET" && r.URL.Path == "/system":
			agentJSON(w, 200, map[string]any{"hostname": "fake", "uptimeSec": 1})
		case len(segments) >= 1 && segments[0] == "users":
			f.handleUsers(w, r, segments, body)
		case len(segments) >= 1 && segments[0] == "groups":
			f.handleGroups(w, r, segments, body)
		case len(segments) >= 1 && segments[0] == "services":
			f.handleServices(w, r, segments)
		case len(segments) >= 1 && segments[0] == "processes":
			f.handleProcesses(w, r, segments)
		case len(segments) >= 2 && segments[0] == "terminal" && segments[1] == "sessions":
			f.handleTerminals(w, r, segments, body)
		default:
			agentError(w, 404, "NOT_FOUND", "요청한 에이전트 경로를 찾을 수 없습니다.")
		}
	})
}

func (f *fakeAgent) handleUsers(w http.ResponseWriter, r *http.Request, segments []string, body map[string]any) {
	if r.Method == "GET" && len(segments) == 1 {
		agentJSON(w, 200, map[string]any{"items": f.users})
		return
	}
	if r.Method == "POST" && len(segments) == 1 {
		username, _ := body["username"].(string)
		if f.findUser(username) != nil {
			agentError(w, 409, "CONFLICT", "이미 존재하는 사용자입니다: "+username)
			return
		}
		shell, _ := body["shell"].(string)
		if shell == "" {
			shell = "/bin/bash"
		}
		var groups []string
		if rawGroups, ok := body["groups"].([]any); ok {
			for _, raw := range rawGroups {
				if name, ok := raw.(string); ok {
					groups = append(groups, name)
				}
			}
		}
		uid := f.nextUID
		f.nextUID++
		gid := f.nextGid
		f.nextGid++
		f.groups = append(f.groups, &fakeGroup{username, gid, []string{username}})
		userGroups := append([]string{username}, groups...)
		user := &fakeUser{username, uid, gid, "/home/" + username, shell, userGroups, false, nil}
		f.users = append(f.users, user)
		for _, name := range groups {
			if group := f.findGroup(name); group != nil {
				group.Members = append(group.Members, username)
			}
		}
		agentJSON(w, 201, map[string]any{"user": user})
		return
	}
	if len(segments) < 2 {
		agentError(w, 404, "NOT_FOUND", "찾을 수 없습니다.")
		return
	}
	user := f.findUser(segments[1])
	if user == nil {
		agentError(w, 404, "NOT_FOUND", "리눅스 사용자 '"+segments[1]+"'을(를) 찾을 수 없습니다.")
		return
	}
	switch {
	case r.Method == "PATCH" && len(segments) == 2:
		if shell, ok := body["shell"].(string); ok {
			user.Shell = shell
		}
		if locked, ok := body["locked"].(bool); ok {
			user.Locked = locked
		}
		if rawGroups, ok := body["groups"].([]any); ok {
			var groups []string
			for _, raw := range rawGroups {
				if name, ok := raw.(string); ok {
					groups = append(groups, name)
				}
			}
			user.Groups = groups
		}
		agentJSON(w, 200, map[string]any{"user": user})
	case r.Method == "DELETE" && len(segments) == 2:
		for i, candidate := range f.users {
			if candidate == user {
				f.users = append(f.users[:i], f.users[i+1:]...)
			}
		}
		agentJSON(w, 200, map[string]any{"ok": true})
	case r.Method == "POST" && len(segments) == 3 && segments[2] == "password":
		agentJSON(w, 200, map[string]any{"ok": true})
	default:
		agentError(w, 404, "NOT_FOUND", "찾을 수 없습니다.")
	}
}

func (f *fakeAgent) handleGroups(w http.ResponseWriter, r *http.Request, segments []string, body map[string]any) {
	if r.Method == "GET" && len(segments) == 1 {
		agentJSON(w, 200, map[string]any{"items": f.groups})
		return
	}
	if r.Method == "POST" && len(segments) == 1 {
		name, _ := body["name"].(string)
		if f.findGroup(name) != nil {
			agentError(w, 409, "CONFLICT", "이미 존재하는 그룹입니다: "+name)
			return
		}
		group := &fakeGroup{name, f.nextGid, []string{}}
		f.nextGid++
		f.groups = append(f.groups, group)
		agentJSON(w, 201, map[string]any{"group": group})
		return
	}
	if len(segments) < 2 {
		agentError(w, 404, "NOT_FOUND", "찾을 수 없습니다.")
		return
	}
	group := f.findGroup(segments[1])
	if group == nil {
		agentError(w, 404, "NOT_FOUND", "그룹을 찾을 수 없습니다.")
		return
	}
	switch {
	case r.Method == "DELETE" && len(segments) == 2:
		for i, candidate := range f.groups {
			if candidate == group {
				f.groups = append(f.groups[:i], f.groups[i+1:]...)
			}
		}
		agentJSON(w, 200, map[string]any{"ok": true})
	case r.Method == "POST" && len(segments) == 3 && segments[2] == "members":
		username, _ := body["username"].(string)
		if f.findUser(username) == nil {
			agentError(w, 404, "NOT_FOUND", "사용자를 찾을 수 없습니다.")
			return
		}
		found := false
		for _, member := range group.Members {
			if member == username {
				found = true
			}
		}
		if !found {
			group.Members = append(group.Members, username)
		}
		agentJSON(w, 200, map[string]any{"group": group})
	case r.Method == "DELETE" && len(segments) == 4 && segments[2] == "members":
		var members []string
		for _, member := range group.Members {
			if member != segments[3] {
				members = append(members, member)
			}
		}
		group.Members = members
		agentJSON(w, 200, map[string]any{"group": group})
	default:
		agentError(w, 404, "NOT_FOUND", "찾을 수 없습니다.")
	}
}

func (f *fakeAgent) findService(unit string) *fakeService {
	normalized := unit
	if !strings.Contains(unit, ".") {
		normalized = unit + ".service"
	}
	for _, service := range f.services {
		if service.Unit == normalized {
			return service
		}
	}
	return nil
}

func (f *fakeAgent) handleServices(w http.ResponseWriter, r *http.Request, segments []string) {
	if r.Method == "GET" && len(segments) == 1 {
		q := strings.ToLower(r.URL.Query().Get("q"))
		var filtered []*fakeService
		for _, service := range f.services {
			if q == "" || strings.Contains(strings.ToLower(service.Unit), q) ||
				strings.Contains(strings.ToLower(service.Description), q) {
				filtered = append(filtered, service)
			}
		}
		page, pageSize := 1, 50
		fmt.Sscanf(r.URL.Query().Get("page"), "%d", &page)
		fmt.Sscanf(r.URL.Query().Get("pageSize"), "%d", &pageSize)
		start := (page - 1) * pageSize
		if start > len(filtered) {
			start = len(filtered)
		}
		end := start + pageSize
		if end > len(filtered) {
			end = len(filtered)
		}
		items := []map[string]any{}
		for _, service := range filtered[start:end] {
			items = append(items, serviceView(service))
		}
		agentJSON(w, 200, map[string]any{"total": len(filtered), "items": items})
		return
	}
	if len(segments) < 2 {
		agentError(w, 404, "NOT_FOUND", "찾을 수 없습니다.")
		return
	}
	service := f.findService(segments[1])
	if service == nil {
		agentError(w, 404, "NOT_FOUND", "서비스를 찾을 수 없습니다.")
		return
	}
	switch {
	case r.Method == "POST" && len(segments) == 3:
		if segments[2] == "stop" {
			service.ActiveState, service.SubState = "inactive", "dead"
		} else {
			service.ActiveState, service.SubState = "active", "running"
		}
		service.logs = append(service.logs, service.Unit+": "+segments[2])
		agentJSON(w, 200, map[string]any{"service": serviceView(service)})
	case r.Method == "GET" && len(segments) == 3 && segments[2] == "logs":
		lines := 200
		fmt.Sscanf(r.URL.Query().Get("lines"), "%d", &lines)
		logs := service.logs
		if lines < len(logs) {
			logs = logs[len(logs)-lines:]
		}
		agentJSON(w, 200, map[string]any{
			"unit": service.Unit, "lines": logs, "text": strings.Join(logs, "\n"),
		})
	default:
		agentError(w, 404, "NOT_FOUND", "찾을 수 없습니다.")
	}
}

func serviceView(service *fakeService) map[string]any {
	return map[string]any{
		"unit": service.Unit, "description": service.Description,
		"activeState": service.ActiveState, "subState": service.SubState,
		"enabled": service.Enabled,
	}
}

func (f *fakeAgent) handleProcesses(w http.ResponseWriter, r *http.Request, segments []string) {
	if r.Method == "GET" && len(segments) == 1 {
		q := strings.ToLower(r.URL.Query().Get("q"))
		var filtered []*fakeProcess
		for _, proc := range f.processes {
			if q == "" || strings.Contains(strings.ToLower(proc.Command), q) ||
				strings.Contains(strings.ToLower(proc.User), q) ||
				fmt.Sprintf("%d", proc.PID) == q {
				filtered = append(filtered, proc)
			}
		}
		sort.SliceStable(filtered, func(i, j int) bool {
			switch r.URL.Query().Get("sort") {
			case "memory":
				return filtered[i].MemoryBytes > filtered[j].MemoryBytes
			case "pid":
				return filtered[i].PID < filtered[j].PID
			default:
				return filtered[i].CPUPercent > filtered[j].CPUPercent
			}
		})
		agentJSON(w, 200, map[string]any{"total": len(filtered), "items": filtered})
		return
	}
	if r.Method == "DELETE" && len(segments) == 2 {
		var pid int
		fmt.Sscanf(segments[1], "%d", &pid)
		for i, proc := range f.processes {
			if proc.PID == pid {
				f.processes = append(f.processes[:i], f.processes[i+1:]...)
				agentJSON(w, 200, map[string]any{"ok": true, "pid": pid})
				return
			}
		}
		agentError(w, 404, "NOT_FOUND", "프로세스를 찾을 수 없습니다.")
		return
	}
	agentError(w, 404, "NOT_FOUND", "찾을 수 없습니다.")
}

func (f *fakeAgent) handleTerminals(w http.ResponseWriter, r *http.Request, segments []string, body map[string]any) {
	if r.Method == "POST" && len(segments) == 2 {
		username, _ := body["username"].(string)
		user := f.findUser(username)
		if user == nil {
			agentError(w, 404, "NOT_FOUND", "리눅스 사용자 '"+username+"'을(를) 찾을 수 없습니다.")
			return
		}
		if user.Locked {
			agentError(w, 403, "FORBIDDEN", "잠긴 계정으로는 터미널을 열 수 없습니다.")
			return
		}
		f.seq++
		cwd, _ := body["cwd"].(string)
		terminal := &fakeTerminal{
			id: fmt.Sprintf("term-%d", f.seq), username: username, cwd: cwd, alive: true,
		}
		terminal.output = append(terminal.output,
			[]byte(fmt.Sprintf("mock terminal for %s cwd=%s\r\n$ ", username, cwd))...)
		f.terminals[terminal.id] = terminal
		agentJSON(w, 201, map[string]any{
			"id": terminal.id, "username": username, "cwd": cwd,
		})
		return
	}
	if len(segments) < 3 {
		agentError(w, 404, "NOT_FOUND", "찾을 수 없습니다.")
		return
	}
	terminal := f.terminals[segments[2]]
	if terminal == nil {
		agentError(w, 404, "NOT_FOUND", "터미널 세션을 찾을 수 없습니다.")
		return
	}
	switch {
	case r.Method == "POST" && len(segments) == 4 && segments[3] == "input":
		data, _ := body["data"].(string)
		terminal.output = append(terminal.output, []byte(data)...)
		if strings.Contains(data, "echo ") {
			rest := strings.TrimSpace(strings.SplitN(data, "echo ", 2)[1])
			terminal.output = append(terminal.output, []byte("\r\n"+rest+"\r\n$ ")...)
		}
		if trimmed := strings.TrimSpace(data); trimmed == "exit" || strings.HasPrefix(trimmed, "exit ") {
			terminal.alive = false
			code := 0
			fmt.Sscanf(strings.TrimPrefix(trimmed, "exit"), "%d", &code)
			terminal.exitCode = code
		}
		agentJSON(w, 200, map[string]any{"ok": true})
	case r.Method == "POST" && len(segments) == 4 && segments[3] == "resize":
		if cols, ok := body["cols"].(float64); ok {
			terminal.cols = int(cols)
		}
		if rows, ok := body["rows"].(float64); ok {
			terminal.rows = int(rows)
		}
		agentJSON(w, 200, map[string]any{"ok": true, "cols": terminal.cols, "rows": terminal.rows})
	case r.Method == "GET" && len(segments) == 4 && segments[3] == "output":
		since := 0
		fmt.Sscanf(r.URL.Query().Get("since"), "%d", &since)
		if since > len(terminal.output) {
			since = len(terminal.output)
		}
		agentJSON(w, 200, map[string]any{
			"data": string(terminal.output[since:]), "next": len(terminal.output),
			"alive": terminal.alive, "exitCode": terminal.exitCode,
		})
	case r.Method == "DELETE" && len(segments) == 3:
		delete(f.terminals, terminal.id)
		agentJSON(w, 200, map[string]any{"ok": true})
	default:
		agentError(w, 404, "NOT_FOUND", "찾을 수 없습니다.")
	}
}

// ---- 테스트 앱 하네스 ----

type testApp struct {
	t       *testing.T
	app     *app
	server  *httptest.Server
	agent   *fakeAgent
	cookies map[string]string
}

func newTestApp(t *testing.T, mutate func(*serverConfig)) *testApp {
	t.Helper()
	agent := newFakeAgent()
	agentServer := httptest.NewServer(agent.handler())
	t.Cleanup(agentServer.Close)

	dataDir := filepath.Join(t.TempDir(), "data")
	cfg := &serverConfig{
		port:               0,
		host:               "127.0.0.1",
		dataDir:            dataDir,
		filesRoot:          filepath.Join(dataDir, "files"),
		agentSocket:        filepath.Join(t.TempDir(), "unused.sock"),
		agentTCPURL:        agentServer.URL,
		agentToken:         testAgentToken,
		adminUsername:      "admin",
		adminPassword:      "admin1234!",
		sessionHours:       12,
		seedDemo:           true,
		demoMode:           true,
		bcryptRounds:       4,
		logger:             false,
		maxUploadBytes:     defaultMaxUploadBytes,
		uploadQuotaBytes:   defaultUploadQuotaBytes,
		unzipMaxBytes:      defaultUnzipMaxBytes,
		auditRetentionDays: 365,
		shareDefaultDays:   7,
		siteName:           "SUNSET Linux Manager",
		terminalEnabled:    true,
		defaultLanguage:    "ko",
		defaultSkin:        "dark",
	}
	if mutate != nil {
		mutate(cfg)
	}
	consoleFS := fstest.MapFS{
		"index.html": {Data: []byte("<!doctype html><html><body>console</body></html>")},
		"assets/app-abc123.js": {
			Data: []byte(strings.Repeat("console.log('sunset');\n", 200)),
		},
		"skin-init.js": {Data: []byte("window.__skin='light';")},
	}
	application, err := buildApp(cfg, consoleFS, "test")
	if err != nil {
		t.Fatalf("buildApp: %v", err)
	}
	server := httptest.NewServer(application.handler())
	t.Cleanup(func() {
		server.Close()
		application.close()
	})
	return &testApp{t: t, app: application, server: server, agent: agent, cookies: map[string]string{}}
}

type testResponse struct {
	status  int
	headers http.Header
	body    []byte
	json    map[string]any
}

func (ta *testApp) do(method, path, cookie string, body any, headers map[string]string) testResponse {
	ta.t.Helper()
	var reader io.Reader
	contentType := ""
	switch value := body.(type) {
	case nil:
	case []byte:
		reader = bytes.NewReader(value)
	case string:
		reader = strings.NewReader(value)
	default:
		raw, err := json.Marshal(value)
		if err != nil {
			ta.t.Fatal(err)
		}
		reader = bytes.NewReader(raw)
		contentType = "application/json"
	}
	request, err := http.NewRequest(method, ta.server.URL+path, reader)
	if err != nil {
		ta.t.Fatal(err)
	}
	if contentType != "" {
		request.Header.Set("content-type", contentType)
	}
	if cookie != "" {
		request.Header.Set("cookie", cookie)
	}
	for key, value := range headers {
		request.Header.Set(key, value)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		ta.t.Fatal(err)
	}
	defer response.Body.Close()
	raw, _ := io.ReadAll(response.Body)
	result := testResponse{status: response.StatusCode, headers: response.Header, body: raw}
	_ = json.Unmarshal(raw, &result.json)
	return result
}

func (ta *testApp) login(username, password string) string {
	ta.t.Helper()
	response := ta.do("POST", "/api/auth/login", "", map[string]any{
		"username": username, "password": password,
	}, nil)
	if response.status != 200 {
		ta.t.Fatalf("login %s: %d %s", username, response.status, response.body)
	}
	cookie := strings.Split(response.headers.Get("set-cookie"), ";")[0]
	ta.cookies[username] = cookie
	return cookie
}

func (ta *testApp) loginAll() {
	ta.t.Helper()
	ta.login("admin", "admin1234!")
	ta.login("operator", "operator1234!")
	ta.login("viewer", "viewer1234!")
}

func expectStatus(t *testing.T, response testResponse, want int, label string) {
	t.Helper()
	if response.status != want {
		t.Fatalf("%s: status=%d want=%d body=%s", label, response.status, want, response.body)
	}
}
