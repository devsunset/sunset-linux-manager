package agent

import (
	"context"
	"fmt"
	"os"
	"strconv"
)

// startupPolicy는 기동 정책 검사 결과다.
type startupPolicy struct {
	ok      bool
	warning string
	message string
}

// checkAgentStartup은 기동 정책 검사다. 테스트 가능하도록 순수 함수로 분리한다.
//   - host 모드: root가 아니면 거부(사용자 uid 강등/계정 관리 불가).
//   - mock 모드: root 실행 거부(터미널 셸이 에이전트 권한=root가 되는
//     jail 우회 방지). 개발용으로 AGENT_ALLOW_ROOT=1을 명시한 경우만
//     경고와 함께 허용한다.
//   - 토큰: 모든 모드에서 필수. host 모드에서는 기본/짧은 토큰 거부.
func checkAgentStartup(mode string, uid int, allowRoot, token string) startupPolicy {
	if token == "" {
		return startupPolicy{message: "[agent] AGENT_TOKEN 환경변수가 필수입니다. 설치 시 생성한 무작위 토큰을 설정하세요."}
	}
	if mode == "host" {
		if token == "dev-token" || len(token) < 16 {
			return startupPolicy{message: "[agent] host 모드에서는 AGENT_TOKEN이 16자 이상의 무작위 값이어야 합니다."}
		}
		if uid != 0 {
			return startupPolicy{message: "[agent] host 모드 에이전트는 root로 실행해야 합니다(계정 관리와 터미널 uid 강등에 필요합니다). " +
				"비특권으로 실행하려면 AGENT_MODE=mock을 사용하세요."}
		}
		return startupPolicy{ok: true}
	}
	if uid == 0 {
		if allowRoot == "1" {
			return startupPolicy{ok: true, warning: "[agent] 경고: AGENT_ALLOW_ROOT=1 로 mock 에이전트의 root 실행을 허용했습니다. " +
				"mock 터미널 셸이 root 권한으로 열리므로 개발 환경에서만 사용하세요."}
		}
		return startupPolicy{message: "[agent] mock 모드 에이전트는 root로 실행할 수 없습니다(mock 터미널이 root 셸이 됩니다). " +
			"비특권 계정으로 실행하거나, 개발 환경에서 꼭 필요하면 AGENT_ALLOW_ROOT=1 을 설정하세요."}
	}
	return startupPolicy{ok: true}
}

// Run은 특권 에이전트를 실행한다. 설정은 환경변수로 받는다(Node판과 동일):
//   - AGENT_MODE: "host"면 실제 계정 관리, 그 외는 mock(가상 계정)
//   - AGENT_SOCKET: Unix 소켓 경로 (기본 /tmp/slm-agent.sock, ""이면 비활성)
//   - AGENT_TCP_PORT: 127.0.0.1 TCP 포트 (로컬 개발/테스트용, 선택)
//   - AGENT_TOKEN: 서버-에이전트 공유 토큰 (필수, 기본값 없음)
//   - AGENT_ALLOW_ROOT: mock 모드 root 실행 허용 (개발용 "1")
//   - AGENT_STATE_FILE: mock 상태 파일 (기본 ./data/agent-state.json)
//   - AGENT_TERMINAL_CWD: mock 터미널 기준 디렉터리
//   - AGENT_MAX_TERMINALS: 전체 동시 터미널 세션 상한 (1~500)
//
// ctx가 취소되면(SIGINT/SIGTERM) 세션을 정리하고 정상 종료한다.
func Run(ctx context.Context, args []string, version string) error {
	mode := "mock"
	if os.Getenv("AGENT_MODE") == "host" {
		mode = "host"
	}
	socketPath, socketSet := os.LookupEnv("AGENT_SOCKET")
	if !socketSet {
		socketPath = "/tmp/slm-agent.sock"
	}
	var tcpPort *int
	if raw, ok := os.LookupEnv("AGENT_TCP_PORT"); ok && raw != "" {
		value, err := strconv.Atoi(raw)
		if err != nil || value < 0 || value > 65535 {
			return fmt.Errorf("[agent] AGENT_TCP_PORT 값이 올바르지 않습니다: %q", raw)
		}
		tcpPort = &value
	}
	maxTerminals := 0
	if raw, ok := os.LookupEnv("AGENT_MAX_TERMINALS"); ok && raw != "" {
		value, err := strconv.Atoi(raw)
		if err != nil || value < 1 || value > 500 {
			return fmt.Errorf("[agent] AGENT_MAX_TERMINALS 값이 올바르지 않습니다: %q", raw)
		}
		maxTerminals = value
	}

	token := os.Getenv("AGENT_TOKEN")
	policy := checkAgentStartup(mode, os.Getuid(), os.Getenv("AGENT_ALLOW_ROOT"), token)
	if !policy.ok {
		return fmt.Errorf("%s", policy.message)
	}
	if policy.warning != "" {
		fmt.Fprintln(os.Stderr, policy.warning)
	}

	var backendImpl backend
	if mode == "host" {
		backendImpl = newHostBackend()
	} else {
		stateFile := os.Getenv("AGENT_STATE_FILE")
		if stateFile == "" {
			stateFile = "./data/agent-state.json"
		}
		mock, err := newMockBackend(stateFile, 10)
		if err != nil {
			return fmt.Errorf("[agent] 시작 실패: %w", err)
		}
		backendImpl = mock
	}

	handle := newAgent(agentOptions{
		backend:      backendImpl,
		token:        token,
		terminalCwd:  os.Getenv("AGENT_TERMINAL_CWD"),
		maxTerminals: maxTerminals,
	})
	listening, err := listenAgent(handle, listenOptions{
		socketPath: socketPath,
		tcpPort:    tcpPort,
	})
	if err != nil {
		handle.close()
		return fmt.Errorf("[agent] 시작 실패: %w", err)
	}

	message := fmt.Sprintf("[agent] SUNSET Linux Manager 에이전트 시작 (mode=%s", mode)
	if listening.socketPath != "" {
		message += fmt.Sprintf(", socket=%s", listening.socketPath)
	}
	if listening.tcpPort != 0 {
		message += fmt.Sprintf(", tcp=127.0.0.1:%d", listening.tcpPort)
	}
	message += ")"
	fmt.Println(message)

	<-ctx.Done()
	return listening.close()
}
