package agent

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// Node판 apps/agent/test/hardening.test.ts를 옮긴 테스트다.

const hardeningToken = "hardening-agent-token"

func TestStartupPolicy(t *testing.T) {
	cases := []struct {
		name      string
		mode      string
		uid       int
		allowRoot string
		token     string
		wantOK    bool
	}{
		{"host 비root 거부", "host", 1000, "", strings.Repeat("x", 20), false},
		{"host root 허용", "host", 0, "", strings.Repeat("x", 20), true},
		{"host 기본 토큰 거부", "host", 0, "", "dev-token", false},
		{"host 짧은 토큰 거부", "host", 0, "", "short", false},
		{"mock root 거부", "mock", 0, "", hardeningToken, false},
		{"mock root 허용 플래그", "mock", 0, "1", hardeningToken, true},
		{"mock 비root 허용", "mock", 1000, "", hardeningToken, true},
		{"토큰 없음 거부", "mock", 1000, "", "", false},
	}
	for _, tc := range cases {
		policy := checkAgentStartup(tc.mode, tc.uid, tc.allowRoot, tc.token)
		if policy.ok != tc.wantOK {
			t.Errorf("%s: ok=%v, want %v (message=%q)", tc.name, policy.ok, tc.wantOK, policy.message)
		}
	}
}

func TestCommandAllowlist(t *testing.T) {
	systemctl, err := resolveCommandPath("systemctl")
	if err != nil {
		t.Fatalf("systemctl 경로 해석 실패: %v", err)
	}
	if !regexp.MustCompile(`^/(usr/)?bin/systemctl$`).MatchString(systemctl) {
		t.Errorf("systemctl 경로 이상: %s", systemctl)
	}
	chpasswd, err := resolveCommandPath("chpasswd")
	if err != nil {
		t.Fatalf("chpasswd 경로 해석 실패: %v", err)
	}
	if !regexp.MustCompile(`^/(usr/)?sbin/chpasswd$`).MatchString(chpasswd) {
		t.Errorf("chpasswd 경로 이상: %s", chpasswd)
	}
	if _, err := resolveCommandPath("rm"); err == nil {
		t.Error("허용목록 밖 명령 rm이 허용됐습니다")
	}
	if _, err := resolveCommandPath("/bin/sh"); err == nil {
		t.Error("절대경로 직접 지정 /bin/sh가 허용됐습니다")
	}
}

func TestPasswordNewlineInjectionBlocked(t *testing.T) {
	ta := startTestAgent(t, testToken)

	status, _ := ta.call(t, "POST", "/users", map[string]any{
		"username": "mallory", "password": "goodpass123\nroot:hacked123",
		"shell": "/bin/bash", "groups": []string{},
	})
	if status != 400 {
		t.Errorf("개행 주입 생성 status=%d, want 400", status)
	}
	status, _ = ta.call(t, "POST", "/users/demo/password",
		map[string]any{"password": "goodpass123\nroot:hacked123"})
	if status != 400 {
		t.Errorf("개행 주입 비밀번호 변경 status=%d, want 400", status)
	}
	status, _ = ta.call(t, "POST", "/users/demo/password",
		map[string]any{"password": "goodpass123\rroot:x"})
	if status != 400 {
		t.Errorf("CR 주입 status=%d, want 400", status)
	}
	status, _ = ta.call(t, "POST", "/users/demo/password",
		map[string]any{"password": strings.Repeat("a", 73)})
	if status != 400 {
		t.Errorf("73바이트 비밀번호 status=%d, want 400", status)
	}
}

func TestSystemAccountBlocked(t *testing.T) {
	ta := startTestAgent(t, testToken)
	if status, _ := ta.call(t, "PATCH", "/users/root", map[string]any{"locked": true}); status != 400 {
		t.Errorf("root 패치 status=%d, want 400", status)
	}
	if status, _ := ta.call(t, "DELETE", "/users/root", nil); status != 400 {
		t.Errorf("root 삭제 status=%d, want 400", status)
	}
	if status, _ := ta.call(t, "POST", "/users/root/password",
		map[string]any{"password": "whatever123"}); status != 400 {
		t.Errorf("root 비밀번호 status=%d, want 400", status)
	}
	if status, _ := ta.call(t, "POST", "/terminal/sessions",
		map[string]any{"username": "root"}); status != 400 {
		t.Errorf("root 터미널 status=%d, want 400", status)
	}
}

func TestLockedAccountTerminalBlocked(t *testing.T) {
	ta := startTestAgent(t, testToken)
	if status, _ := ta.call(t, "PATCH", "/users/viewer1",
		map[string]any{"locked": true}); status != 200 {
		t.Fatalf("잠금 status=%d", status)
	}
	defer ta.call(t, "PATCH", "/users/viewer1", map[string]any{"locked": false})
	status, _ := ta.call(t, "POST", "/terminal/sessions", map[string]any{"username": "viewer1"})
	if status != 403 {
		t.Errorf("잠긴 계정 터미널 status=%d, want 403", status)
	}
}

func TestPatchPartialApplyPrevented(t *testing.T) {
	ta := startTestAgent(t, testToken)
	_, before := ta.call(t, "GET", "/users", nil)
	var demoBefore map[string]any
	for _, item := range itemsOf(t, before) {
		if item["username"] == "demo" {
			demoBefore = item
		}
	}
	status, _ := ta.call(t, "PATCH", "/users/demo", map[string]any{
		"shell": "/bin/sh", "groups": []string{"no-such-group"},
	})
	if status != 400 {
		t.Fatalf("없는 그룹 패치 status=%d, want 400", status)
	}
	_, after := ta.call(t, "GET", "/users", nil)
	for _, item := range itemsOf(t, after) {
		if item["username"] == "demo" && item["shell"] != demoBefore["shell"] {
			t.Errorf("부분 적용됨: shell %v -> %v", demoBefore["shell"], item["shell"])
		}
	}
}

func TestMockServices(t *testing.T) {
	ta := startTestAgent(t, testToken)

	status, list := ta.call(t, "GET", "/services?q=nginx", nil)
	if status != 200 {
		t.Fatalf("서비스 목록 status=%d", status)
	}
	items := itemsOf(t, list)
	if len(items) != 1 || items[0]["unit"] != "nginx.service" ||
		items[0]["activeState"] != "active" {
		t.Fatalf("nginx 검색 이상: %v", items)
	}

	status, stop := ta.call(t, "POST", "/services/nginx.service/stop", map[string]any{})
	if status != 200 || stop["service"].(map[string]any)["activeState"] != "inactive" {
		t.Errorf("stop 이상: status=%d body=%v", status, stop)
	}
	_, start := ta.call(t, "POST", "/services/nginx/start", map[string]any{})
	if start["service"].(map[string]any)["activeState"] != "active" {
		t.Errorf("start 이상: %v", start)
	}

	status, logs := ta.call(t, "GET", "/services/nginx.service/logs?lines=10", nil)
	if status != 200 {
		t.Fatalf("로그 status=%d", status)
	}
	if !strings.Contains(strings.Join(stringList(logs["lines"]), "\n"), "nginx.service") {
		t.Errorf("로그 내용 이상: %v", logs)
	}

	if status, _ := ta.call(t, "POST", "/services/..%2Fetc/stop", map[string]any{}); status != 400 {
		t.Errorf("경로 탈출 유닛 status=%d, want 400", status)
	}
	if status, _ := ta.call(t, "GET", "/services/nope.service/logs", nil); status != 404 {
		t.Errorf("없는 서비스 로그 status=%d, want 404", status)
	}
}

func TestMockProcesses(t *testing.T) {
	ta := startTestAgent(t, testToken)

	status, list := ta.call(t, "GET", "/processes?sort=memory", nil)
	if status != 200 || !(list["total"].(float64) > 0) {
		t.Fatalf("프로세스 목록 이상: status=%d body=%v", status, list)
	}
	if status, _ := ta.call(t, "DELETE", "/processes/1", nil); status != 400 {
		t.Errorf("pid 1 종료 status=%d, want 400", status)
	}
	if status, _ := ta.call(t, "DELETE", "/processes/2048", nil); status != 200 {
		t.Errorf("가상 프로세스 종료 status=%d, want 200", status)
	}
	_, after := ta.call(t, "GET", "/processes?q=nginx", nil)
	if after["total"] != float64(0) {
		t.Errorf("종료 후 nginx 프로세스 잔존: %v", after)
	}
}

func TestMockTerminalIsolation(t *testing.T) {
	ta := startTestAgent(t, testToken)
	_, demo := ta.call(t, "POST", "/terminal/sessions", map[string]any{"username": "demo"})
	_, operator := ta.call(t, "POST", "/terminal/sessions", map[string]any{"username": "operator1"})
	demoID := demo["id"].(string)
	operatorID := operator["id"].(string)
	defer ta.call(t, "DELETE", fmt.Sprintf("/terminal/sessions/%s", demoID), nil)
	defer ta.call(t, "DELETE", fmt.Sprintf("/terminal/sessions/%s", operatorID), nil)

	ta.call(t, "POST", fmt.Sprintf("/terminal/sessions/%s/input", demoID),
		map[string]any{"data": "pwd; echo TOKEN=[$AGENT_TOKEN]\n"})
	demoOut := waitOutput(t, ta, demoID, "TOKEN=[]")
	if !strings.Contains(demoOut, "terminal-home/demo") {
		t.Errorf("demo cwd 이상: %q", demoOut)
	}
	if !strings.Contains(demoOut, "TOKEN=[]") {
		t.Errorf("토큰이 터미널 환경에 상속됨: %q", demoOut)
	}

	ta.call(t, "POST", fmt.Sprintf("/terminal/sessions/%s/input", operatorID),
		map[string]any{"data": "pwd; echo OP-DONE-$((6*7))\n"})
	operatorOut := waitOutput(t, ta, operatorID, "OP-DONE-42")
	if !strings.Contains(operatorOut, "terminal-home/operator1") {
		t.Errorf("operator1 cwd 이상: %q", operatorOut)
	}
	if strings.Contains(operatorOut, "terminal-home/demo") {
		t.Errorf("operator1이 demo 홈을 봄: %q", operatorOut)
	}
}

func TestTerminalBufferCapDroppedBytes(t *testing.T) {
	ta := startTestAgent(t, testToken)
	_, created := ta.call(t, "POST", "/terminal/sessions", map[string]any{"username": "demo"})
	id := created["id"].(string)
	defer ta.call(t, "DELETE", fmt.Sprintf("/terminal/sessions/%s", id), nil)

	ta.call(t, "POST", fmt.Sprintf("/terminal/sessions/%s/input", id),
		map[string]any{"data": "head -c 400000 /dev/zero | tr '\\0' 'a'; echo DONE-$((40+2))\n"})
	waitOutput(t, ta, id, "DONE-42")
	_, body := ta.call(t, "GET", fmt.Sprintf("/terminal/sessions/%s/output?since=0", id), nil)
	if !(body["droppedBytes"].(float64) > 0) {
		t.Errorf("droppedBytes=%v, want >0", body["droppedBytes"])
	}
	if len(body["data"].(string)) > 256*1024+1024 {
		t.Errorf("버퍼 상한 초과: %d bytes", len(body["data"].(string)))
	}
}

func TestSocketPreemptionRejected(t *testing.T) {
	workDir := t.TempDir()
	socketPath := filepath.Join(workDir, "agent.sock")

	backend, err := newMockBackend(filepath.Join(workDir, "state2.json"), 4)
	if err != nil {
		t.Fatalf("mock 백엔드 실패: %v", err)
	}
	first := newAgent(agentOptions{backend: backend, token: hardeningToken, log: func(string) {}})
	listening, err := listenAgent(first, listenOptions{socketPath: socketPath})
	if err != nil {
		t.Fatalf("첫 소켓 기동 실패: %v", err)
	}

	backend2, err := newMockBackend(filepath.Join(workDir, "state3.json"), 4)
	if err != nil {
		t.Fatalf("mock 백엔드 실패: %v", err)
	}
	second := newAgent(agentOptions{backend: backend2, token: hardeningToken, log: func(string) {}})
	if _, err := listenAgent(second, listenOptions{socketPath: socketPath}); err == nil ||
		!strings.Contains(err.Error(), "이미 사용 중") {
		t.Errorf("살아 있는 소켓 선점이 거부되지 않음: err=%v", err)
	}
	second.close()
	if err := listening.close(); err != nil {
		t.Fatalf("소켓 종료 실패: %v", err)
	}

	regularPath := filepath.Join(workDir, "regular.sock")
	if err := os.WriteFile(regularPath, []byte("not a socket"), 0o644); err != nil {
		t.Fatalf("일반 파일 생성 실패: %v", err)
	}
	backend3, err := newMockBackend(filepath.Join(workDir, "state4.json"), 4)
	if err != nil {
		t.Fatalf("mock 백엔드 실패: %v", err)
	}
	third := newAgent(agentOptions{backend: backend3, token: hardeningToken, log: func(string) {}})
	if _, err := listenAgent(third, listenOptions{socketPath: regularPath}); err == nil ||
		!strings.Contains(err.Error(), "소켓이 아닌") {
		t.Errorf("일반 파일 소켓 경로가 거부되지 않음: err=%v", err)
	}
	third.close()
}

// TestHostTerminalGroupCleanup은 root 실행 시에만 돈다(Node판 skipIf 동일).
func TestHostTerminalGroupCleanup(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("root가 아니어서 건너뜁니다")
	}
	manager := newTerminalManager(terminalOptions{mode: "host"})
	session, err := manager.create(&terminalUserInfo{
		Username: "nobody", Shell: "/bin/sh", Home: "/tmp",
		UID: intPtr(65534), GID: intPtr(65534), GroupIDs: []int{65534},
	}, terminalCreateOptions{})
	if err != nil {
		t.Fatalf("host 터미널 생성 실패: %v", err)
	}
	defer manager.closeAll()

	if err := manager.input(session.ID, "id\n"); err != nil {
		t.Fatalf("입력 실패: %v", err)
	}
	var output strings.Builder
	next := int64(0)
	for attempt := 0; attempt < 60 && !strings.Contains(output.String(), "uid="); attempt++ {
		result, err := manager.output(session.ID, next)
		if err != nil {
			t.Fatalf("출력 조회 실패: %v", err)
		}
		output.WriteString(result.Data)
		next = result.Next
		if !strings.Contains(output.String(), "uid=") {
			time.Sleep(100 * time.Millisecond)
		}
	}
	if !strings.Contains(output.String(), "uid=65534") {
		t.Errorf("uid 강등 안 됨: %q", output.String())
	}
	if strings.Contains(output.String(), "groups=0") || strings.Contains(output.String(), "(root)") {
		t.Errorf("root 보조 그룹이 남음: %q", output.String())
	}
}
