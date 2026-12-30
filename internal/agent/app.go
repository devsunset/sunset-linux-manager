package agent

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// agentVersion은 /health 응답의 버전이다. Node판 AGENT_VERSION과 동일하다.
const agentVersion = "1.0.1"

const maxBodyBytes = 1024 * 1024

type agentOptions struct {
	backend      backend
	token        string
	terminalCwd  string
	maxTerminals int
	// log는 테스트에서 로그를 캡처하기 위한 주입 지점이다. 기본은 표준 출력.
	log func(line string)
}

// tokenMatches는 공유 토큰 상수시간 비교다.
func tokenMatches(provided, expected string) bool {
	if provided == "" {
		return false
	}
	if len(provided) != len(expected) {
		// 길이가 달라도 상수 시간 비교 경로를 타서 타이밍 정보를 줄인다.
		subtle.ConstantTimeCompare([]byte(expected), []byte(expected))
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) == 1
}

// readJSONBody는 본문을 상한까지 읽어 JSON 객체로 해석한다.
// 빈 본문은 빈 객체로 취급한다.
func readJSONBody(r *http.Request) (map[string]json.RawMessage, error) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBodyBytes+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > maxBodyBytes {
		return nil, badRequest("요청 본문이 너무 큽니다.")
	}
	if len(raw) == 0 {
		return map[string]json.RawMessage{}, nil
	}
	var body map[string]json.RawMessage
	if err := json.Unmarshal(raw, &body); err != nil || body == nil {
		return nil, badRequest("JSON 본문을 해석할 수 없습니다.")
	}
	return body, nil
}

// discardBody는 본문을 상한까지 읽어 버린다(서비스 액션처럼 본문이
// 필요 없는 경로). 해석 실패는 무시한다.
func discardBody(r *http.Request) {
	_, _ = io.Copy(io.Discard, io.LimitReader(r.Body, maxBodyBytes+1))
}

// 필드 추출 헬퍼: 타입이 맞지 않으면 Node판 zod 검증과 같은 400을 낸다.

func bodyString(body map[string]json.RawMessage, field string) (string, bool, error) {
	raw, ok := body[field]
	if !ok {
		return "", false, nil
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return "", false, badRequest("입력값이 올바르지 않습니다.")
	}
	return value, true, nil
}

func bodyBool(body map[string]json.RawMessage, field string) (*bool, error) {
	raw, ok := body[field]
	if !ok {
		return nil, nil
	}
	var value bool
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, badRequest("입력값이 올바르지 않습니다.")
	}
	return &value, nil
}

func bodyInt(body map[string]json.RawMessage, field string) (*int, error) {
	raw, ok := body[field]
	if !ok {
		return nil, nil
	}
	var value float64
	if err := json.Unmarshal(raw, &value); err != nil || value != math.Trunc(value) {
		return nil, badRequest("입력값이 올바르지 않습니다.")
	}
	intValue := int(value)
	return &intValue, nil
}

func bodyStringList(body map[string]json.RawMessage, field string) ([]string, bool, error) {
	raw, ok := body[field]
	if !ok {
		return nil, false, nil
	}
	var values []string
	if err := json.Unmarshal(raw, &values); err != nil {
		return nil, false, badRequest("입력값이 올바르지 않습니다.")
	}
	if values == nil {
		return nil, false, badRequest("입력값이 올바르지 않습니다.")
	}
	return values, true, nil
}

// parseNameRefList는 그룹 이름 참조 목록(형식만 검증, 최대 64개)을 해석한다.
func parseNameRefList(body map[string]json.RawMessage, field string) ([]string, bool, error) {
	values, present, err := bodyStringList(body, field)
	if err != nil || !present {
		return nil, present, err
	}
	if len(values) > 64 {
		return nil, false, badRequest("입력값이 올바르지 않습니다.")
	}
	for _, value := range values {
		if !linuxNamePattern.MatchString(value) {
			return nil, false, badRequest("이름 형식이 올바르지 않습니다.")
		}
	}
	return values, true, nil
}

// parsePasswordField는 비밀번호 필드를 해석한다. 개행 주입(chpasswd 두 줄
// 입력) 등 제어문자와 bcrypt 72바이트 초과를 거부한다.
func parsePasswordField(body map[string]json.RawMessage, field string, required bool) (*string, error) {
	value, present, err := bodyString(body, field)
	if err != nil {
		return nil, err
	}
	if !present {
		if required {
			return nil, badRequest("입력값이 올바르지 않습니다.")
		}
		return nil, nil
	}
	if len([]rune(value)) > 256 || validatePassword(value) != "" {
		return nil, badRequest("비밀번호 정책에 맞지 않습니다(8자 이상, 제어문자 불가, UTF-8 72바이트 이하).")
	}
	return &value, nil
}

func parseShellField(body map[string]json.RawMessage, required bool) (*string, error) {
	value, present, err := bodyString(body, "shell")
	if err != nil {
		return nil, err
	}
	if !present {
		if required {
			def := "/bin/bash"
			return &def, nil
		}
		return nil, nil
	}
	if !isAllowedShell(value) {
		return nil, badRequest("입력값이 올바르지 않습니다.")
	}
	return &value, nil
}

// assertCreatableName: 생성 대상 이름은 예약어까지 검증한다.
func assertCreatableName(name string) error {
	if problem := validateLinuxName(name); problem != "" {
		return badRequest("%s", problem)
	}
	return nil
}

// assertNameRef: 기존 대상 참조는 형식만 검증한다(sudo 그룹 멤버 관리 등).
func assertNameRef(name string) error {
	if !linuxNamePattern.MatchString(name) {
		return badRequest("이름 형식이 올바르지 않습니다.")
	}
	return nil
}

// assertManageableUserRef: 기존 사용자 대상 작업은 시스템/예약 계정(root 등)을
// 건드릴 수 없다.
func assertManageableUserRef(name string) error {
	if err := assertNameRef(name); err != nil {
		return err
	}
	if isReservedName(name) {
		return badRequest("시스템 계정은 관리 대상이 아닙니다.")
	}
	return nil
}

type agentHandle struct {
	backend   backend
	token     string
	terminals *terminalManager
	log       func(line string)
	handler   http.Handler
}

func newAgent(options agentOptions) *agentHandle {
	log := options.log
	if log == nil {
		log = func(line string) { fmt.Println(line) }
	}
	handle := &agentHandle{
		backend: options.backend,
		token:   options.token,
		terminals: newTerminalManager(terminalOptions{
			mode:        options.backend.Mode(),
			mockCwd:     options.terminalCwd,
			maxSessions: options.maxTerminals,
		}),
		log: log,
	}
	handle.handler = http.HandlerFunc(handle.serveHTTP)
	return handle
}

func (h *agentHandle) close() {
	h.terminals.closeAll()
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(status int) {
	r.status = status
	r.ResponseWriter.WriteHeader(status)
}

var terminalOutputPathPattern = regexp.MustCompile(`^/terminal/sessions/[^/]+/output$`)

func (h *agentHandle) serveHTTP(w http.ResponseWriter, r *http.Request) {
	startedAt := time.Now()
	recorder := &statusRecorder{ResponseWriter: w, status: 200}
	err := h.route(recorder, r)
	if err != nil {
		var agentErr *agentError
		if errors.As(err, &agentErr) {
			sendJSON(recorder, agentErr.status, map[string]any{
				"error": agentErr.message, "code": agentErr.code,
			})
		} else {
			h.log(fmt.Sprintf("[agent] 내부 오류: %s", err.Error()))
			sendJSON(recorder, 500, map[string]any{
				"error": "에이전트 내부 오류가 발생했습니다.", "code": "INTERNAL",
			})
		}
	}
	// 본문(비밀번호 등)은 절대 로그에 남기지 않는다. 메서드/경로/상태만 기록한다.
	// 터미널 출력 폴링과 헬스 체크는 로그를 남기지 않는다(폴링 폭주 방지).
	pathname := r.URL.Path
	if pathname == "/health" || terminalOutputPathPattern.MatchString(pathname) {
		return
	}
	h.log(fmt.Sprintf("[agent] %s %s %d %dms",
		r.Method, pathname, recorder.status, time.Since(startedAt).Milliseconds()))
}

func sendJSON(w http.ResponseWriter, status int, body any) {
	payload, err := json.Marshal(body)
	if err != nil {
		w.Header().Set("content-type", "application/json; charset=utf-8")
		w.WriteHeader(500)
		_, _ = w.Write([]byte(`{"error":"에이전트 내부 오류가 발생했습니다.","code":"INTERNAL"}`))
		return
	}
	w.Header().Set("content-type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(payload)
}

func (h *agentHandle) route(w http.ResponseWriter, r *http.Request) error {
	method := r.Method
	path := r.URL.Path
	var segments []string
	for _, segment := range strings.Split(path, "/") {
		if segment == "" {
			continue
		}
		decoded, err := url.PathUnescape(segment)
		if err != nil {
			decoded = segment
		}
		segments = append(segments, decoded)
	}
	segment := func(index int) (string, bool) {
		if index < len(segments) {
			return segments[index], true
		}
		return "", false
	}

	// 인증: 모든 경로에 공유 토큰 상수시간 비교
	if !tokenMatches(r.Header.Get("x-agent-token"), h.token) {
		return newAgentError(401, "UNAUTHORIZED", "에이전트 토큰이 올바르지 않습니다.")
	}

	if method == http.MethodGet && path == "/health" {
		sendJSON(w, 200, map[string]any{
			"ok": true, "mode": h.backend.Mode(),
			"version": agentVersion, "pty": h.terminals.usesPty(),
		})
		return nil
	}
	if method == http.MethodGet && path == "/system" {
		sendJSON(w, 200, systemInfo())
		return nil
	}

	if first, ok := segment(0); ok && first == "users" {
		if method == http.MethodGet && len(segments) == 1 {
			users, err := h.backend.ListUsers()
			if err != nil {
				return err
			}
			sendJSON(w, 200, map[string]any{"items": users})
			return nil
		}
		if method == http.MethodPost && len(segments) == 1 {
			body, err := readJSONBody(r)
			if err != nil {
				return err
			}
			username, present, err := bodyString(body, "username")
			if err != nil || !present {
				if err != nil {
					return err
				}
				return badRequest("입력값이 올바르지 않습니다.")
			}
			password, err := parsePasswordField(body, "password", false)
			if err != nil {
				return err
			}
			shell, err := parseShellField(body, true)
			if err != nil {
				return err
			}
			groups, _, err := parseNameRefList(body, "groups")
			if err != nil {
				return err
			}
			if groups == nil {
				groups = []string{}
			}
			if err := assertCreatableName(username); err != nil {
				return err
			}
			if !isAllowedShell(*shell) {
				return badRequest("허용되지 않은 셸입니다.")
			}
			user, err := h.backend.CreateUser(createUserInput{
				Username: username, Password: password, Shell: *shell, Groups: groups,
			})
			if err != nil {
				return err
			}
			sendJSON(w, 201, map[string]any{"user": user})
			return nil
		}
		if name, ok := segment(1); ok {
			if err := assertManageableUserRef(name); err != nil {
				return err
			}
			if method == http.MethodPatch && len(segments) == 2 {
				body, err := readJSONBody(r)
				if err != nil {
					return err
				}
				shell, err := parseShellField(body, false)
				if err != nil {
					return err
				}
				groups, groupsPresent, err := parseNameRefList(body, "groups")
				if err != nil {
					return err
				}
				locked, err := bodyBool(body, "locked")
				if err != nil {
					return err
				}
				patch := patchUserInput{Shell: shell, Locked: locked}
				if groupsPresent {
					patch.Groups = groups
				}
				user, err := h.backend.PatchUser(name, patch)
				if err != nil {
					return err
				}
				sendJSON(w, 200, map[string]any{"user": user})
				return nil
			}
			if method == http.MethodDelete && len(segments) == 2 {
				removeHome := r.URL.Query().Get("removeHome") == "true"
				if err := h.backend.DeleteUser(name, removeHome); err != nil {
					return err
				}
				sendJSON(w, 200, map[string]any{"ok": true})
				return nil
			}
			if method == http.MethodPost && len(segments) == 3 && segments[2] == "password" {
				body, err := readJSONBody(r)
				if err != nil {
					return err
				}
				password, err := parsePasswordField(body, "password", true)
				if err != nil {
					return err
				}
				if err := h.backend.SetPassword(name, *password); err != nil {
					return err
				}
				sendJSON(w, 200, map[string]any{"ok": true})
				return nil
			}
		}
	}

	if first, ok := segment(0); ok && first == "groups" {
		if method == http.MethodGet && len(segments) == 1 {
			groups, err := h.backend.ListGroups()
			if err != nil {
				return err
			}
			sendJSON(w, 200, map[string]any{"items": groups})
			return nil
		}
		if method == http.MethodPost && len(segments) == 1 {
			body, err := readJSONBody(r)
			if err != nil {
				return err
			}
			name, present, err := bodyString(body, "name")
			if err != nil {
				return err
			}
			if !present {
				return badRequest("입력값이 올바르지 않습니다.")
			}
			if err := assertCreatableName(name); err != nil {
				return err
			}
			group, err := h.backend.CreateGroup(name)
			if err != nil {
				return err
			}
			sendJSON(w, 201, map[string]any{"group": group})
			return nil
		}
		if name, ok := segment(1); ok {
			if err := assertNameRef(name); err != nil {
				return err
			}
			if method == http.MethodDelete && len(segments) == 2 {
				if err := h.backend.DeleteGroup(name); err != nil {
					return err
				}
				sendJSON(w, 200, map[string]any{"ok": true})
				return nil
			}
			if method == http.MethodPost && len(segments) == 3 && segments[2] == "members" {
				body, err := readJSONBody(r)
				if err != nil {
					return err
				}
				username, present, err := bodyString(body, "username")
				if err != nil {
					return err
				}
				if !present || !linuxNamePattern.MatchString(username) {
					return badRequest("이름 형식이 올바르지 않습니다.")
				}
				if err := assertManageableUserRef(username); err != nil {
					return err
				}
				group, err := h.backend.AddMember(name, username)
				if err != nil {
					return err
				}
				sendJSON(w, 200, map[string]any{"group": group})
				return nil
			}
			if method == http.MethodDelete && len(segments) == 4 && segments[2] == "members" {
				if err := assertManageableUserRef(segments[3]); err != nil {
					return err
				}
				group, err := h.backend.RemoveMember(name, segments[3])
				if err != nil {
					return err
				}
				sendJSON(w, 200, map[string]any{"group": group})
				return nil
			}
		}
	}

	if first, ok := segment(0); ok && first == "services" {
		if method == http.MethodGet && len(segments) == 1 {
			query := r.URL.Query()
			q := strings.ToLower(query.Get("q"))
			page := queryInt(query.Get("page"), 1)
			if page < 1 {
				page = 1
			}
			pageSize := queryInt(query.Get("pageSize"), 50)
			if pageSize < 1 {
				pageSize = 1
			}
			if pageSize > 200 {
				pageSize = 200
			}
			all, err := h.backend.ListServices()
			if err != nil {
				return err
			}
			filtered := all
			if q != "" {
				filtered = []ServiceInfo{}
				for _, service := range all {
					if strings.Contains(strings.ToLower(service.Unit), q) ||
						strings.Contains(strings.ToLower(service.Description), q) {
						filtered = append(filtered, service)
					}
				}
			}
			start := (page - 1) * pageSize
			if start > len(filtered) {
				start = len(filtered)
			}
			end := start + pageSize
			if end > len(filtered) {
				end = len(filtered)
			}
			sendJSON(w, 200, map[string]any{
				"total": len(filtered), "items": filtered[start:end],
			})
			return nil
		}
		if unit, ok := segment(1); ok {
			if problem := validateServiceUnit(unit); problem != "" {
				return badRequest("%s", problem)
			}
			if method == http.MethodPost && len(segments) == 3 &&
				(segments[2] == "start" || segments[2] == "stop" || segments[2] == "restart") {
				discardBody(r)
				service, err := h.backend.ServiceAction(unit, serviceAction(segments[2]))
				if err != nil {
					return err
				}
				sendJSON(w, 200, map[string]any{"service": service})
				return nil
			}
			if method == http.MethodGet && len(segments) == 3 && segments[2] == "logs" {
				linesRaw, err := strconv.ParseFloat(r.URL.Query().Get("lines"), 64)
				lines := 200
				if err == nil && !math.IsNaN(linesRaw) && !math.IsInf(linesRaw, 0) {
					lines = int(math.Floor(linesRaw))
					if lines < 1 {
						lines = 1
					}
					if lines > 1000 {
						lines = 1000
					}
				}
				logLines, err := h.backend.ServiceLogs(unit, lines)
				if err != nil {
					return err
				}
				sendJSON(w, 200, map[string]any{
					"unit": unit, "lines": logLines, "text": strings.Join(logLines, "\n"),
				})
				return nil
			}
		}
	}

	if first, ok := segment(0); ok && first == "processes" {
		if method == http.MethodGet && len(segments) == 1 {
			query := r.URL.Query()
			q := strings.ToLower(query.Get("q"))
			sortBy := query.Get("sort")
			if sortBy == "" {
				sortBy = "cpu"
			}
			all, err := h.backend.ListProcesses()
			if err != nil {
				return err
			}
			filtered := all
			if q != "" {
				filtered = []ProcessInfo{}
				for _, proc := range all {
					if strings.Contains(strings.ToLower(proc.Command), q) ||
						strings.Contains(strings.ToLower(proc.User), q) ||
						strconv.Itoa(proc.PID) == q {
						filtered = append(filtered, proc)
					}
				}
			}
			sorted := append([]ProcessInfo{}, filtered...)
			sort.SliceStable(sorted, func(i, j int) bool {
				switch sortBy {
				case "memory":
					return sorted[i].MemoryBytes > sorted[j].MemoryBytes
				case "pid":
					return sorted[i].PID < sorted[j].PID
				default:
					return sorted[i].CPUPercent > sorted[j].CPUPercent
				}
			})
			sendJSON(w, 200, map[string]any{"total": len(sorted), "items": sorted})
			return nil
		}
		if method == http.MethodDelete && len(segments) == 2 {
			pid, err := strconv.Atoi(segments[1])
			if err != nil || pid <= 1 {
				return badRequest("프로세스 번호가 올바르지 않습니다.")
			}
			if err := h.backend.KillProcess(pid); err != nil {
				return err
			}
			sendJSON(w, 200, map[string]any{"ok": true, "pid": pid})
			return nil
		}
	}

	if len(segments) >= 2 && segments[0] == "terminal" && segments[1] == "sessions" {
		if method == http.MethodPost && len(segments) == 2 {
			body, err := readJSONBody(r)
			if err != nil {
				return err
			}
			username, present, err := bodyString(body, "username")
			if err != nil {
				return err
			}
			if !present || !linuxNamePattern.MatchString(username) {
				return badRequest("이름 형식이 올바르지 않습니다.")
			}
			cwd, cwdPresent, err := bodyString(body, "cwd")
			if err != nil {
				return err
			}
			if cwdPresent && len([]rune(cwd)) > 1024 {
				return badRequest("입력값이 올바르지 않습니다.")
			}
			cols, err := bodyInt(body, "cols")
			if err != nil {
				return err
			}
			rows, err := bodyInt(body, "rows")
			if err != nil {
				return err
			}
			if err := assertManageableUserRef(username); err != nil {
				return err
			}
			user, err := h.backend.TerminalUser(username)
			if err != nil {
				return err
			}
			if user == nil {
				return notFound("리눅스 사용자 '%s'을(를) 찾을 수 없습니다.", username)
			}
			info, err := h.terminals.create(user, terminalCreateOptions{
				cwd: cwd, cols: cols, rows: rows,
			})
			if err != nil {
				return err
			}
			sendJSON(w, 201, info)
			return nil
		}
		if id, ok := segment(2); ok {
			if method == http.MethodPost && len(segments) == 4 && segments[3] == "input" {
				body, err := readJSONBody(r)
				if err != nil {
					return err
				}
				data, present, err := bodyString(body, "data")
				if err != nil {
					return err
				}
				if !present || len([]rune(data)) > 64*1024 {
					return badRequest("입력값이 올바르지 않습니다.")
				}
				if err := h.terminals.input(id, data); err != nil {
					return err
				}
				sendJSON(w, 200, map[string]any{"ok": true})
				return nil
			}
			if method == http.MethodPost && len(segments) == 4 && segments[3] == "resize" {
				body, err := readJSONBody(r)
				if err != nil {
					return err
				}
				cols, err := bodyInt(body, "cols")
				if err != nil {
					return err
				}
				rows, err := bodyInt(body, "rows")
				if err != nil {
					return err
				}
				if cols == nil || rows == nil {
					return badRequest("입력값이 올바르지 않습니다.")
				}
				newCols, newRows, err := h.terminals.resize(id, cols, rows)
				if err != nil {
					return err
				}
				sendJSON(w, 200, map[string]any{"cols": newCols, "rows": newRows})
				return nil
			}
			if method == http.MethodGet && len(segments) == 3 {
				detail, err := h.terminals.info(id)
				if err != nil {
					return err
				}
				sendJSON(w, 200, detail)
				return nil
			}
			if method == http.MethodGet && len(segments) == 4 && segments[3] == "output" {
				sinceRaw, err := strconv.ParseFloat(r.URL.Query().Get("since"), 64)
				var since int64
				if err == nil && sinceRaw > 0 && !math.IsInf(sinceRaw, 0) {
					since = int64(math.Floor(sinceRaw))
				}
				output, err := h.terminals.output(id, since)
				if err != nil {
					return err
				}
				sendJSON(w, 200, output)
				return nil
			}
			if method == http.MethodDelete && len(segments) == 3 {
				h.terminals.close(id)
				sendJSON(w, 200, map[string]any{"ok": true})
				return nil
			}
		}
	}

	return notFound("요청한 에이전트 경로를 찾을 수 없습니다.")
}

// queryInt는 Node판 Math.floor(Number(v)) || fallback 동작을 따른다.
func queryInt(raw string, fallback int) int {
	if raw == "" {
		return fallback
	}
	value, err := strconv.ParseFloat(raw, 64)
	if err != nil || math.IsNaN(value) || math.IsInf(value, 0) {
		return fallback
	}
	floored := int(math.Floor(value))
	if floored == 0 {
		return fallback
	}
	return floored
}

// systemInfo는 GET /system 응답이다. Node판 os 모듈 값과 같은 형태다.
func systemInfo() map[string]any {
	hostname, _ := os.Hostname()
	var uptimeSec int64
	if raw, err := os.ReadFile("/proc/uptime"); err == nil {
		if value, err := strconv.ParseFloat(strings.SplitN(string(raw), " ", 2)[0], 64); err == nil {
			uptimeSec = int64(math.Floor(value))
		}
	}
	loadavg := []float64{0, 0, 0}
	if raw, err := os.ReadFile("/proc/loadavg"); err == nil {
		fields := strings.Fields(string(raw))
		for i := 0; i < 3 && i < len(fields); i++ {
			loadavg[i], _ = strconv.ParseFloat(fields[i], 64)
		}
	}
	var total, free int64
	if raw, err := os.ReadFile("/proc/meminfo"); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			fields := strings.Fields(line)
			if len(fields) < 2 {
				continue
			}
			valueKB, err := strconv.ParseInt(fields[1], 10, 64)
			if err != nil {
				continue
			}
			switch fields[0] {
			case "MemTotal:":
				total = valueKB * 1024
			case "MemFree:":
				free = valueKB * 1024
			}
		}
	}
	return map[string]any{
		"hostname":  hostname,
		"uptimeSec": uptimeSec,
		"loadavg":   loadavg,
		"memory":    map[string]any{"total": total, "free": free, "used": total - free},
	}
}

// socketIsAlive는 소켓이 이미 살아 있으면 true다(선점 거부용).
func socketIsAlive(socketPath string) bool {
	conn, err := net.DialTimeout("unix", socketPath, 500*time.Millisecond)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

// prepareSocketPath는 죽은 소켓 파일만 정리하고, 살아 있는 소켓/일반
// 파일이 있으면 기동을 거부한다.
func prepareSocketPath(socketPath string) error {
	parent := filepath.Dir(socketPath)
	if _, err := os.Stat(parent); os.IsNotExist(err) {
		// 전용 디렉터리를 새로 만들 때는 소유자/그룹만 접근하게 한다.
		if err := os.MkdirAll(parent, 0o750); err != nil {
			return err
		}
	}
	info, err := os.Lstat(socketPath)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSocket == 0 {
		return fmt.Errorf("에이전트 소켓 경로에 소켓이 아닌 파일이 있어 기동을 거부합니다: %s", socketPath)
	}
	if socketIsAlive(socketPath) {
		return fmt.Errorf("에이전트 소켓이 이미 사용 중입니다(다른 에이전트가 실행 중일 수 있습니다): %s", socketPath)
	}
	return os.Remove(socketPath)
}

type listenOptions struct {
	socketPath string // ""이면 Unix 소켓을 열지 않는다
	tcpPort    *int   // nil이면 TCP를 열지 않는다 (127.0.0.1 전용)
}

type listeningAgent struct {
	socketPath string
	tcpPort    int // 0이면 TCP 없음
	servers    []*http.Server
	handle     *agentHandle
}

// listenAgent는 Unix 소켓(기본) + 선택적 127.0.0.1 TCP(로컬 개발/테스트용)를
// 함께 연다.
func listenAgent(handle *agentHandle, options listenOptions) (*listeningAgent, error) {
	if options.socketPath == "" && options.tcpPort == nil {
		return nil, fmt.Errorf("AGENT_SOCKET 또는 AGENT_TCP_PORT 중 하나는 필요합니다.")
	}
	listening := &listeningAgent{handle: handle}

	if options.socketPath != "" {
		if err := prepareSocketPath(options.socketPath); err != nil {
			return nil, err
		}
		listener, err := net.Listen("unix", options.socketPath)
		if err != nil {
			return nil, err
		}
		// 소켓 파일 권한 0660 (소유자/그룹만). 실패는 치명적이지 않다
		// (토큰 인증이 이중 방어).
		_ = os.Chmod(options.socketPath, 0o660)
		server := &http.Server{Handler: handle.handler}
		listening.servers = append(listening.servers, server)
		listening.socketPath = options.socketPath
		go func() { _ = server.Serve(listener) }()
	}

	if options.tcpPort != nil {
		listener, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", *options.tcpPort))
		if err != nil {
			_ = listening.close()
			return nil, err
		}
		server := &http.Server{Handler: handle.handler}
		listening.servers = append(listening.servers, server)
		if addr, ok := listener.Addr().(*net.TCPAddr); ok {
			listening.tcpPort = addr.Port
		} else {
			listening.tcpPort = *options.tcpPort
		}
		go func() { _ = server.Serve(listener) }()
	}

	return listening, nil
}

func (l *listeningAgent) close() error {
	l.handle.terminals.closeAll()
	var firstErr error
	for _, server := range l.servers {
		if err := server.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if l.socketPath != "" {
		if err := os.Remove(l.socketPath); err != nil && !os.IsNotExist(err) && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}
