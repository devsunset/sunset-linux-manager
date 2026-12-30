package agent

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// host 백엔드 읽기 경로와 보호 규칙, Run() 기동 경로 검증이다.
// 실제 계정 변경(useradd 등)은 호스트를 건드리므로 여기서 실행하지 않는다.

func TestHostBackendReadPaths(t *testing.T) {
	host := newHostBackend()
	if host.Mode() != "host" {
		t.Fatalf("mode=%s", host.Mode())
	}

	users, err := host.ListUsers()
	if err != nil {
		t.Fatalf("ListUsers 실패: %v", err)
	}
	for _, user := range users {
		if user.UID < 1000 || user.UID >= 65534 {
			t.Errorf("시스템 계정이 목록에 있음: %+v", user)
		}
		if user.Groups == nil {
			t.Errorf("groups가 null임: %+v", user)
		}
	}

	groups, err := host.ListGroups()
	if err != nil {
		t.Fatalf("ListGroups 실패: %v", err)
	}
	if len(groups) == 0 {
		t.Error("그룹 목록이 비어 있습니다")
	}
	for i := 1; i < len(groups); i++ {
		if groups[i-1].GID > groups[i].GID {
			t.Errorf("그룹 gid 정렬 안 됨: %d > %d", groups[i-1].GID, groups[i].GID)
		}
	}
	for _, group := range groups {
		if group.Members == nil {
			t.Errorf("members가 null임: %+v", group)
		}
	}

	processes, err := host.ListProcesses()
	if err != nil {
		t.Fatalf("ListProcesses 실패: %v", err)
	}
	if len(processes) == 0 {
		t.Error("프로세스 목록이 비어 있습니다")
	}
	foundSelf := false
	for _, proc := range processes {
		if proc.PID == os.Getpid() {
			foundSelf = true
		}
	}
	if !foundSelf {
		t.Error("자기 프로세스가 목록에 없습니다")
	}
	// 두 번째 조회는 샘플 간격 기반 CPU 계산 경로를 탄다.
	if _, err := host.ListProcesses(); err != nil {
		t.Fatalf("ListProcesses 재조회 실패: %v", err)
	}
}

func TestHostKillProcessProtections(t *testing.T) {
	host := newHostBackend()

	err := host.KillProcess(1)
	if agentErr, ok := err.(*agentError); !ok || agentErr.status != 400 {
		t.Errorf("pid 1: err=%v, want 400", err)
	}
	err = host.KillProcess(os.Getpid())
	if agentErr, ok := err.(*agentError); !ok || agentErr.status != 403 {
		t.Errorf("자기 pid: err=%v, want 403", err)
	}
	err = host.KillProcess(1 << 30)
	if agentErr, ok := err.(*agentError); !ok || agentErr.status != 404 {
		t.Errorf("없는 pid: err=%v, want 404", err)
	}
}

func TestHostProtectedUnitAndManageable(t *testing.T) {
	host := newHostBackend()

	// 핵심 유닛 stop/restart는 systemctl 실행 전에 거부된다.
	for _, action := range []serviceAction{serviceStop, serviceRestart} {
		_, err := host.ServiceAction("systemd-journald.service", action)
		if agentErr, ok := err.(*agentError); !ok || agentErr.status != 403 {
			t.Errorf("보호 유닛 %s: err=%v, want 403", action, err)
		}
	}
	// 잘못된 유닛 이름은 검증에서 거부된다.
	if _, err := host.ServiceAction("-evil", serviceStart); err == nil {
		t.Error("선행 대시 유닛이 허용됐습니다")
	}
	if _, err := host.ServiceLogs("../etc/passwd", 10); err == nil {
		t.Error("경로 탈출 유닛 로그가 허용됐습니다")
	}

	// 시스템 계정 변경은 명령 실행 전에 거부된다.
	if err := host.SetPassword("root", "whatever123"); err == nil {
		t.Error("root 비밀번호 변경이 허용됐습니다")
	} else if agentErr, ok := err.(*agentError); !ok || agentErr.status != 403 {
		t.Errorf("root 비밀번호: err=%v, want 403", err)
	}
	if err := host.DeleteUser("root", false); err == nil {
		t.Error("root 삭제가 허용됐습니다")
	}
	if _, err := host.TerminalUser("root"); err == nil {
		t.Error("root 터미널이 허용됐습니다")
	}
	if user, err := host.TerminalUser("no-such-user-xyz"); err != nil || user != nil {
		t.Errorf("없는 사용자 TerminalUser: user=%v err=%v, want nil,nil", user, err)
	}
}

// TestRunUnixSocket은 Run() 전체 경로(환경변수 → 기동 → Unix 소켓 호출 →
// ctx 취소 종료)를 실측한다.
func TestRunUnixSocket(t *testing.T) {
	workDir := t.TempDir()
	socketPath := filepath.Join(workDir, "run", "agent.sock")
	t.Setenv("AGENT_MODE", "mock")
	t.Setenv("AGENT_SOCKET", socketPath)
	t.Setenv("AGENT_TOKEN", "run-smoke-token-0123456789")
	t.Setenv("AGENT_ALLOW_ROOT", "1") // 테스트 환경이 root일 수 있다
	t.Setenv("AGENT_STATE_FILE", filepath.Join(workDir, "agent-state.json"))
	t.Setenv("AGENT_TERMINAL_CWD", filepath.Join(workDir, "terminal-home"))
	t.Setenv("AGENT_TCP_PORT", "")
	t.Setenv("AGENT_MAX_TERMINALS", "")

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- Run(ctx, nil, "test") }()

	// 소켓이 열릴 때까지 기다린다.
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(socketPath); err == nil {
			break
		}
		select {
		case err := <-done:
			t.Fatalf("Run이 먼저 종료됨: %v", err)
		default:
		}
		if time.Now().After(deadline) {
			t.Fatal("소켓이 열리지 않았습니다")
		}
		time.Sleep(20 * time.Millisecond)
	}

	info, err := os.Stat(socketPath)
	if err != nil {
		t.Fatalf("소켓 stat 실패: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o660 {
		t.Errorf("소켓 권한=%o, want 660", perm)
	}
	if dirInfo, err := os.Stat(filepath.Dir(socketPath)); err == nil {
		if perm := dirInfo.Mode().Perm(); perm != 0o750 {
			t.Errorf("소켓 디렉터리 권한=%o, want 750", perm)
		}
	}

	client := &http.Client{Transport: &http.Transport{
		DialContext: func(_ context.Context, _, _ string) (net.Conn, error) {
			return net.Dial("unix", socketPath)
		},
	}}
	req, err := http.NewRequest("GET", "http://agent.local/health", nil)
	if err != nil {
		t.Fatalf("요청 생성 실패: %v", err)
	}
	req.Header.Set("x-agent-token", "run-smoke-token-0123456789")
	res, err := client.Do(req)
	if err != nil {
		t.Fatalf("Unix 소켓 호출 실패: %v", err)
	}
	raw, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("health status=%d body=%s", res.StatusCode, raw)
	}
	var health map[string]any
	if err := json.Unmarshal(raw, &health); err != nil {
		t.Fatalf("health JSON 해석 실패: %v", err)
	}
	if health["ok"] != true || health["mode"] != "mock" || health["pty"] != true {
		t.Errorf("health 이상: %v", health)
	}

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Errorf("Run 종료 오류: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("ctx 취소 후 Run이 종료되지 않았습니다")
	}
	if _, err := os.Stat(socketPath); !os.IsNotExist(err) {
		t.Error("종료 후 소켓 파일이 남아 있습니다")
	}
}

func TestRunRejectsMissingToken(t *testing.T) {
	t.Setenv("AGENT_MODE", "mock")
	t.Setenv("AGENT_TOKEN", "")
	if err := Run(context.Background(), nil, "test"); err == nil {
		t.Error("토큰 없이 Run이 허용됐습니다")
	}
}
