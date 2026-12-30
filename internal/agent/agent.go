package agent

import (
	"context"
	"fmt"
	"os"

	"github.com/devsunset/sunset-linux-manager/internal/appconfig"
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
		return startupPolicy{message: "[agent] 에이전트 토큰이 없습니다. 비밀 파일(config/agent.env)의 AGENT_TOKEN을 확인하세요."}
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

// Run은 특권 에이전트를 실행한다. 설정은 config.xml이 기준이고
// 환경변수가 덮어쓴다(우선순위: 기본값 < config.xml < 환경변수).
// 토큰은 config.xml에 없고 환경변수 또는 비밀 파일에서 읽는다.
//
// ctx가 취소되면(SIGINT/SIGTERM) 세션을 정리하고 정상 종료한다.
func Run(ctx context.Context, args []string, version string) error {
	explicit, rest, err := appconfig.ParseConfigArg(args)
	if err != nil {
		return err
	}
	if len(rest) > 0 {
		return fmt.Errorf("알 수 없는 agent 인자입니다: %v (사용법: agent [--config config.xml])", rest)
	}
	cfg, err := appconfig.Load(explicit, os.LookupEnv)
	if err != nil {
		return err
	}
	mode := cfg.AgentMode
	allowRoot := ""
	if cfg.AgentAllowRoot {
		allowRoot = "1"
	}
	policy := checkAgentStartup(mode, os.Getuid(), allowRoot, cfg.AgentToken)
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
		mock, err := newMockBackend(cfg.AgentStateFile, 10)
		if err != nil {
			return fmt.Errorf("[agent] 시작 실패: %w", err)
		}
		backendImpl = mock
	}

	handle := newAgent(agentOptions{
		backend:      backendImpl,
		token:        cfg.AgentToken,
		terminalCwd:  cfg.AgentTerminalCwd,
		maxTerminals: cfg.AgentMaxTerminals,
	})
	listening, err := listenAgent(handle, listenOptions{
		socketPath: cfg.AgentSocket,
		tcpPort:    cfg.AgentTCPPort,
	})
	if err != nil {
		handle.close()
		return fmt.Errorf("[agent] 시작 실패: %w", err)
	}

	message := fmt.Sprintf("[agent] SUNSET Linux Manager 에이전트 시작 (mode=%s", mode)
	if cfg.Path != "" {
		message += fmt.Sprintf(", config=%s", cfg.Path)
	}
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
