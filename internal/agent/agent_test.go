package agent

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Node판 apps/agent/test/agent.test.ts를 옮긴 테스트다.

const testToken = "test-agent-token"

type testAgent struct {
	base      string
	workDir   string
	stateFile string
	listening *listeningAgent
	mu        sync.Mutex
	logs      []string
}

func startTestAgent(t *testing.T, token string) *testAgent {
	t.Helper()
	workDir := t.TempDir()
	stateFile := filepath.Join(workDir, "agent-state.json")
	backend, err := newMockBackend(stateFile, 4)
	if err != nil {
		t.Fatalf("mock 백엔드 생성 실패: %v", err)
	}
	ta := &testAgent{workDir: workDir, stateFile: stateFile}
	handle := newAgent(agentOptions{
		backend:     backend,
		token:       token,
		terminalCwd: filepath.Join(workDir, "terminal-home"),
		log: func(line string) {
			ta.mu.Lock()
			ta.logs = append(ta.logs, line)
			ta.mu.Unlock()
		},
	})
	tcpPort := 0
	listening, err := listenAgent(handle, listenOptions{tcpPort: &tcpPort})
	if err != nil {
		t.Fatalf("에이전트 기동 실패: %v", err)
	}
	ta.listening = listening
	ta.base = fmt.Sprintf("http://127.0.0.1:%d", listening.tcpPort)
	t.Cleanup(func() { _ = listening.close() })
	return ta
}

func (ta *testAgent) call(t *testing.T, method, path string, body any) (int, map[string]any) {
	t.Helper()
	return ta.callWithToken(t, method, path, body, testToken)
}

func (ta *testAgent) callWithToken(t *testing.T, method, path string, body any, token string) (int, map[string]any) {
	t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("본문 직렬화 실패: %v", err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, ta.base+path, reader)
	if err != nil {
		t.Fatalf("요청 생성 실패: %v", err)
	}
	if token != "" {
		req.Header.Set("x-agent-token", token)
	}
	if body != nil {
		req.Header.Set("content-type", "application/json")
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("요청 실패 %s %s: %v", method, path, err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("응답 읽기 실패: %v", err)
	}
	parsed := map[string]any{}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &parsed); err != nil {
			t.Fatalf("응답 JSON 해석 실패 %s %s: %s", method, path, raw)
		}
	}
	return res.StatusCode, parsed
}

func itemsOf(t *testing.T, body map[string]any) []map[string]any {
	t.Helper()
	raw, ok := body["items"].([]any)
	if !ok {
		t.Fatalf("items가 배열이 아닙니다: %v", body)
	}
	items := make([]map[string]any, 0, len(raw))
	for _, item := range raw {
		entry, ok := item.(map[string]any)
		if !ok {
			t.Fatalf("items 항목이 객체가 아닙니다: %v", item)
		}
		items = append(items, entry)
	}
	return items
}

func stringList(value any) []string {
	raw, _ := value.([]any)
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func waitOutput(t *testing.T, ta *testAgent, id, needle string) string {
	t.Helper()
	var output strings.Builder
	next := int64(0)
	for attempt := 0; attempt < 80 && !strings.Contains(output.String(), needle); attempt++ {
		_, body := ta.call(t, "GET", fmt.Sprintf("/terminal/sessions/%s/output?since=%d", id, next), nil)
		if data, ok := body["data"].(string); ok {
			output.WriteString(data)
		}
		if n, ok := body["next"].(float64); ok {
			next = int64(n)
		}
		if !strings.Contains(output.String(), needle) {
			time.Sleep(100 * time.Millisecond)
		}
	}
	return output.String()
}

func TestAgentAuthAndHealth(t *testing.T) {
	ta := startTestAgent(t, testToken)

	if status, _ := ta.callWithToken(t, "GET", "/health", nil, ""); status != 401 {
		t.Errorf("토큰 없음: status=%d, want 401", status)
	}
	if status, _ := ta.callWithToken(t, "GET", "/health", nil, "wrong-token"); status != 401 {
		t.Errorf("틀린 토큰: status=%d, want 401", status)
	}

	status, health := ta.call(t, "GET", "/health", nil)
	if status != 200 || health["ok"] != true || health["mode"] != "mock" {
		t.Errorf("health 응답 이상: status=%d body=%v", status, health)
	}
	status, system := ta.call(t, "GET", "/system", nil)
	if status != 200 || system["hostname"] == "" || system["hostname"] == nil || system["memory"] == nil {
		t.Errorf("system 응답 이상: status=%d body=%v", status, system)
	}
}

func TestMockSeedUsersAndGroups(t *testing.T) {
	ta := startTestAgent(t, testToken)

	_, users := ta.call(t, "GET", "/users", nil)
	items := itemsOf(t, users)
	var demo map[string]any
	names := []string{}
	for _, item := range items {
		names = append(names, item["username"].(string))
		if item["username"] == "demo" {
			demo = item
		}
	}
	if demo == nil || demo["uid"] != float64(1000) || demo["home"] != "/home/demo" ||
		demo["shell"] != "/bin/bash" {
		t.Errorf("demo 시드 이상: %v", demo)
	}
	if !containsString(stringList(demo["groups"]), "sudo") {
		t.Errorf("demo 그룹에 sudo 없음: %v", demo["groups"])
	}
	for _, want := range []string{"demo", "operator1", "viewer1"} {
		if !containsString(names, want) {
			t.Errorf("시드 사용자 %s 없음: %v", want, names)
		}
	}

	_, groups := ta.call(t, "GET", "/groups", nil)
	groupNames := []string{}
	for _, item := range itemsOf(t, groups) {
		groupNames = append(groupNames, item["name"].(string))
	}
	for _, want := range []string{"demo", "sudo", "developers"} {
		if !containsString(groupNames, want) {
			t.Errorf("시드 그룹 %s 없음: %v", want, groupNames)
		}
	}
}

func TestMockUserCRUDAndPasswordSecrecy(t *testing.T) {
	ta := startTestAgent(t, testToken)
	secret := "Sup3rSecret!pw"

	status, created := ta.call(t, "POST", "/users", map[string]any{
		"username": "alice", "password": secret,
		"shell": "/bin/bash", "groups": []string{"developers"},
	})
	if status != 201 {
		t.Fatalf("사용자 생성 status=%d body=%v", status, created)
	}
	createdJSON, _ := json.Marshal(created)
	if strings.Contains(string(createdJSON), secret) {
		t.Error("생성 응답에 비밀번호 평문이 있습니다")
	}
	if strings.Contains(string(createdJSON), "passwordHash") {
		t.Error("생성 응답에 passwordHash가 있습니다")
	}
	user := created["user"].(map[string]any)
	if user["home"] != "/home/alice" {
		t.Errorf("home 이상: %v", user["home"])
	}
	groups := stringList(user["groups"])
	if !containsString(groups, "alice") || !containsString(groups, "developers") {
		t.Errorf("groups 이상: %v", groups)
	}

	status, patched := ta.call(t, "PATCH", "/users/alice", map[string]any{
		"locked": true, "shell": "/bin/sh",
	})
	if status != 200 || patched["user"].(map[string]any)["locked"] != true {
		t.Errorf("패치 이상: status=%d body=%v", status, patched)
	}

	newSecret := "An0therSecret!pw"
	if status, _ := ta.call(t, "POST", "/users/alice/password",
		map[string]any{"password": newSecret}); status != 200 {
		t.Errorf("비밀번호 변경 status=%d", status)
	}

	// 상태 파일에는 해시만 있고 평문이 없다.
	stateText, err := os.ReadFile(ta.stateFile)
	if err != nil {
		t.Fatalf("상태 파일 읽기 실패: %v", err)
	}
	if strings.Contains(string(stateText), secret) || strings.Contains(string(stateText), newSecret) {
		t.Error("상태 파일에 비밀번호 평문이 있습니다")
	}
	if !strings.Contains(string(stateText), "$2") {
		t.Error("상태 파일에 bcrypt 해시가 없습니다")
	}
	// 캡처한 로그에 비밀번호가 없다.
	ta.mu.Lock()
	logText := strings.Join(ta.logs, "\n")
	ta.mu.Unlock()
	if strings.Contains(logText, secret) || strings.Contains(logText, newSecret) {
		t.Error("로그에 비밀번호가 있습니다")
	}

	if status, _ := ta.call(t, "DELETE", "/users/alice?removeHome=true", nil); status != 200 {
		t.Errorf("삭제 status=%d", status)
	}
	_, users := ta.call(t, "GET", "/users", nil)
	for _, item := range itemsOf(t, users) {
		if item["username"] == "alice" {
			t.Error("삭제 후에도 alice가 남아 있습니다")
		}
	}
}

func TestMockRejectsReservedInjectionAndBadShell(t *testing.T) {
	ta := startTestAgent(t, testToken)
	for _, username := range []string{"root", "daemon", "a;rm -rf /", "$(id)", "../etc", "Bad Name"} {
		status, _ := ta.call(t, "POST", "/users", map[string]any{
			"username": username, "shell": "/bin/bash", "groups": []string{},
		})
		if status != 400 {
			t.Errorf("사용자명 %q: status=%d, want 400", username, status)
		}
	}
	status, _ := ta.call(t, "POST", "/users", map[string]any{
		"username": "bob", "shell": "/bin/zsh", "groups": []string{},
	})
	if status != 400 {
		t.Errorf("허용 외 셸: status=%d, want 400", status)
	}
	status, _ = ta.call(t, "POST", "/users", map[string]any{
		"username": "demo", "shell": "/bin/bash", "groups": []string{},
	})
	if status != 409 {
		t.Errorf("중복 사용자: status=%d, want 409", status)
	}
}

func TestMockGroupMembership(t *testing.T) {
	ta := startTestAgent(t, testToken)

	status, _ := ta.call(t, "POST", "/groups", map[string]any{"name": "projectx"})
	if status != 201 {
		t.Fatalf("그룹 생성 status=%d", status)
	}
	_, added := ta.call(t, "POST", "/groups/projectx/members", map[string]any{"username": "viewer1"})
	if !containsString(stringList(added["group"].(map[string]any)["members"]), "viewer1") {
		t.Errorf("멤버 추가 반영 안 됨: %v", added)
	}
	_, users := ta.call(t, "GET", "/users", nil)
	for _, item := range itemsOf(t, users) {
		if item["username"] == "viewer1" &&
			!containsString(stringList(item["groups"]), "projectx") {
			t.Errorf("viewer1 그룹에 projectx 없음: %v", item["groups"])
		}
	}

	_, removed := ta.call(t, "DELETE", "/groups/projectx/members/viewer1", nil)
	if containsString(stringList(removed["group"].(map[string]any)["members"]), "viewer1") {
		t.Errorf("멤버 제거 반영 안 됨: %v", removed)
	}
	if status, _ := ta.call(t, "DELETE", "/groups/projectx", nil); status != 200 {
		t.Errorf("그룹 삭제 status=%d", status)
	}

	// 예약 이름 그룹(sudo)도 멤버 관리는 가능해야 한다.
	if status, _ := ta.call(t, "POST", "/groups/sudo/members",
		map[string]any{"username": "operator1"}); status != 200 {
		t.Errorf("sudo 멤버 추가 status=%d", status)
	}
	if status, _ := ta.call(t, "DELETE", "/groups/sudo/members/operator1", nil); status != 200 {
		t.Errorf("sudo 멤버 제거 status=%d", status)
	}
	// 하지만 예약 이름 그룹 생성은 거부된다.
	if status, _ := ta.call(t, "POST", "/groups", map[string]any{"name": "root"}); status != 400 {
		t.Errorf("root 그룹 생성 status=%d, want 400", status)
	}
}

func TestTerminalEchoRoundTrip(t *testing.T) {
	ta := startTestAgent(t, testToken)
	status, created := ta.call(t, "POST", "/terminal/sessions", map[string]any{"username": "demo"})
	if status != 201 {
		t.Fatalf("터미널 생성 status=%d body=%v", status, created)
	}
	id := created["id"].(string)
	if created["username"] != "demo" {
		t.Errorf("username 이상: %v", created)
	}
	ta.call(t, "POST", fmt.Sprintf("/terminal/sessions/%s/input", id),
		map[string]any{"data": "echo hello-slm-terminal\n"})
	output := waitOutput(t, ta, id, "hello-slm-terminal")
	if !strings.Contains(output, "hello-slm-terminal") {
		t.Errorf("echo 출력 없음: %q", output)
	}
	if status, _ := ta.call(t, "DELETE", fmt.Sprintf("/terminal/sessions/%s", id), nil); status != 200 {
		t.Errorf("터미널 종료 status=%d", status)
	}
}

func TestTerminalCwdSizeResizePwd(t *testing.T) {
	ta := startTestAgent(t, testToken)
	status, created := ta.call(t, "POST", "/terminal/sessions", map[string]any{
		"username": "demo", "cwd": "작업폴더/하위", "cols": 100, "rows": 30,
	})
	if status != 201 {
		t.Fatalf("터미널 생성 status=%d body=%v", status, created)
	}
	if created["username"] != "demo" || created["cwd"] != "작업폴더/하위" {
		t.Errorf("생성 응답 이상: %v", created)
	}
	id := created["id"].(string)
	defer ta.call(t, "DELETE", fmt.Sprintf("/terminal/sessions/%s", id), nil)

	_, info := ta.call(t, "GET", fmt.Sprintf("/terminal/sessions/%s", id), nil)
	if info["cwd"] != "작업폴더/하위" || info["cols"] != float64(100) ||
		info["rows"] != float64(30) || info["alive"] != true {
		t.Errorf("세션 정보 이상: %v", info)
	}
	isPty := info["pty"] == true

	status, resized := ta.call(t, "POST", fmt.Sprintf("/terminal/sessions/%s/resize", id),
		map[string]any{"cols": 120, "rows": 40})
	if status != 200 || resized["cols"] != float64(120) || resized["rows"] != float64(40) {
		t.Errorf("resize 이상: status=%d body=%v", status, resized)
	}
	ta.call(t, "POST", fmt.Sprintf("/terminal/sessions/%s/input", id),
		map[string]any{"data": "pwd; stty size; echo PWD-DONE-$((6*7))\n"})
	output := waitOutput(t, ta, id, "PWD-DONE-42")
	if !strings.Contains(output, "terminal-home") {
		t.Errorf("pwd에 terminal-home 없음: %q", output)
	}
	if !strings.Contains(output, "작업폴더/하위") {
		t.Errorf("pwd에 작업폴더/하위 없음: %q", output)
	}
	if isPty {
		if out := waitOutput(t, ta, id, "40 120"); !strings.Contains(out, "40 120") {
			t.Errorf("PTY 크기가 40 120이 아님: %q", out)
		}
	}
}

func TestTerminalCwdEscapeRejected(t *testing.T) {
	ta := startTestAgent(t, testToken)
	for _, cwd := range []string{"../outside", "a/../../outside", "/etc", `..\outside`} {
		status, _ := ta.call(t, "POST", "/terminal/sessions",
			map[string]any{"username": "demo", "cwd": cwd})
		if status != 400 {
			t.Errorf("cwd %q: status=%d, want 400", cwd, status)
		}
	}
}

func TestTerminalMultiSessionPerUser(t *testing.T) {
	ta := startTestAgent(t, testToken)
	ids := []string{}
	defer func() {
		for _, id := range ids {
			ta.call(t, "DELETE", fmt.Sprintf("/terminal/sessions/%s", id), nil)
		}
	}()
	for i := 0; i < 5; i++ {
		status, created := ta.call(t, "POST", "/terminal/sessions",
			map[string]any{"username": "operator1"})
		if status != 201 {
			t.Fatalf("세션 %d 생성 status=%d", i, status)
		}
		ids = append(ids, created["id"].(string))
	}
	unique := map[string]bool{}
	for _, id := range ids {
		unique[id] = true
	}
	if len(unique) != 5 {
		t.Errorf("세션 id가 서로 다름이 아님: %v", ids)
	}
}

func TestTerminalExitCode(t *testing.T) {
	ta := startTestAgent(t, testToken)
	_, created := ta.call(t, "POST", "/terminal/sessions", map[string]any{"username": "demo"})
	id := created["id"].(string)
	ta.call(t, "POST", fmt.Sprintf("/terminal/sessions/%s/input", id),
		map[string]any{"data": "exit 7\n"})
	alive := true
	var exitCode any
	for attempt := 0; attempt < 60 && alive; attempt++ {
		_, body := ta.call(t, "GET", fmt.Sprintf("/terminal/sessions/%s/output?since=0", id), nil)
		alive = body["alive"] == true
		exitCode = body["exitCode"]
		if alive {
			time.Sleep(100 * time.Millisecond)
		}
	}
	if alive {
		t.Error("exit 후에도 세션이 살아 있습니다")
	}
	if exitCode != float64(7) {
		t.Errorf("exitCode=%v, want 7", exitCode)
	}
	ta.call(t, "DELETE", fmt.Sprintf("/terminal/sessions/%s", id), nil)
}

func TestTerminalUnknownUser(t *testing.T) {
	ta := startTestAgent(t, testToken)
	status, _ := ta.call(t, "POST", "/terminal/sessions", map[string]any{"username": "ghostuser"})
	if status != 404 {
		t.Errorf("없는 사용자 터미널 status=%d, want 404", status)
	}
}

func TestHostParsers(t *testing.T) {
	passwd := parsePasswd("root:x:0:0:root:/root:/bin/bash\ndemo:x:1000:1000:Demo:/home/demo:/bin/bash\nbadline\n")
	if len(passwd) != 2 {
		t.Fatalf("passwd 파싱 결과 %d건, want 2", len(passwd))
	}
	if passwd[1].username != "demo" || passwd[1].uid != 1000 || passwd[1].home != "/home/demo" {
		t.Errorf("passwd[1] 이상: %+v", passwd[1])
	}
	groups := parseGroup("sudo:x:27:demo,operator1\ndevelopers:x:1003:\n")
	if len(groups) != 2 || len(groups[0].members) != 2 ||
		groups[0].members[0] != "demo" || groups[0].members[1] != "operator1" {
		t.Errorf("group 파싱 이상: %+v", groups)
	}
	if len(groups[1].members) != 0 {
		t.Errorf("빈 멤버 그룹 이상: %+v", groups[1])
	}
}
