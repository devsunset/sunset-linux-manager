package appconfig

import (
	"encoding/xml"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// InitOptions는 설치 스크립트가 처음 만들 때 반영할 값이다.
type InitOptions struct {
	Port      int    // 0이면 기본 8282
	AgentMode string // mock|host (빈 값이면 mock)
	Demo      bool
	// ImportEnvFiles는 옛 server.env/agent.env에서 비밀이 아닌 값을
	// 이어받는다. 옛 기본 포트 3300은 새 기본 8282로 바뀐다.
	ImportEnvFiles []string
}

// DefaultXML은 주석이 달린 기본 config.xml 본문이다.
func DefaultXML(opts InitOptions) string {
	port := opts.Port
	if port == 0 {
		port = DefaultPort
	}
	mode := opts.AgentMode
	if mode == "" {
		mode = "mock"
	}
	demo := strconv.FormatBool(opts.Demo)
	host := "0.0.0.0"
	if opts.Demo {
		host = "127.0.0.1" // 데모는 loopback 전용
	}
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!--
  SUNSET Linux Manager 설정 파일입니다.
  이 파일을 고친 뒤 ./restart.sh 로 재기동하면 반영됩니다.
  상대 경로는 이 파일이 있는 설치 폴더를 기준으로 합니다.
  우선순위: 기본값 < 이 파일(config.xml) < 환경변수.
  관리자 비밀번호와 에이전트 토큰 같은 비밀값은 이 파일에 넣지 마세요.
  비밀값은 아래 <secrets>가 가리키는 0600 파일에 보관합니다.
-->
<configuration version="1">
  <server>
    <!-- 바인딩 주소. 기본 0.0.0.0(외부 접속 가능). 방화벽에서 접속 허용 IP를 제한하세요. 서버 안에서만 쓰려면 127.0.0.1로 바꾸세요. -->
    <host>%s</host>
    <!-- 접속 포트. 기본 8282. 바꾸면 재기동 후 새 포트로 접속합니다. -->
    <port>%d</port>
    <!-- 서버 데이터(DB 등) 폴더. 기본 data/server -->
    <dataDirectory>data/server</dataDirectory>
    <!-- 파일 매니저 루트 폴더. 기본 data/server/files -->
    <filesRoot>data/server/files</filesRoot>
    <!-- 외부 콘솔 빌드 폴더. 비우면 바이너리 내장 콘솔을 씁니다. -->
    <consoleDirectory></consoleDirectory>
    <!-- 최초 관리자 계정 이름. 기본 admin (이미 만든 계정은 바뀌지 않습니다) -->
    <adminUsername>admin</adminUsername>
    <!-- 로그인 세션 유지 시간(시간). 기본 12, 범위 1~720 -->
    <sessionHours>12</sessionHours>
    <!-- 데모 계정(operator/viewer) 생성 여부. 운영에서는 false -->
    <seedDemo>%s</seedDemo>
    <!-- 데모 모드 여부. true면 loopback 바인딩에서만 기동합니다. -->
    <demoMode>%s</demoMode>
    <!-- 컨테이너 데모에서 0.0.0.0 바인딩을 허용하는 예외. 보통 false -->
    <demoContainerBind>false</demoContainerBind>
    <!-- 비밀번호 해시 강도. 기본 10, 범위 4~15 -->
    <bcryptRounds>10</bcryptRounds>
    <!-- HTTPS에서만 쿠키를 보내는 Secure 속성. TLS 프록시 뒤에서는 true 권장 -->
    <cookieSecure>false</cookieSecure>
    <!-- 앞단 프록시의 X-Forwarded-* 헤더를 신뢰할지 여부 -->
    <trustProxy>false</trustProxy>
    <!-- 서버 root 실행 허용(개발용). 운영에서는 false -->
    <allowRoot>false</allowRoot>
  </server>

  <ui>
    <!-- 화면에 표시할 사이트 이름. 기본 SUNSET Linux Manager -->
    <siteName>SUNSET Linux Manager</siteName>
    <!-- 내장 터미널 사용 여부. false면 터미널 메뉴가 막힙니다. -->
    <terminalEnabled>true</terminalEnabled>
    <!-- 처음 접속할 때 기본 언어. ko 또는 en (개인 선택이 우선) -->
    <defaultLanguage>ko</defaultLanguage>
    <!-- 처음 접속할 때 기본 스킨. dark, light, sunset 중 하나 (개인 선택이 우선) -->
    <defaultSkin>dark</defaultSkin>
  </ui>

  <files>
    <!-- 파일 1개 업로드 최대 크기(바이트). 기본 104857600 = 100MB -->
    <maxUploadBytes>104857600</maxUploadBytes>
    <!-- 계정별 파일 보관 쿼터(바이트). 기본 2147483648 = 2GB, 0이면 무제한 -->
    <uploadQuotaBytes>2147483648</uploadQuotaBytes>
    <!-- zip 해제 후 전체 최대 크기(바이트). 기본 1073741824 = 1GB -->
    <unzipMaxBytes>1073741824</unzipMaxBytes>
    <!-- 공유 링크 기본 만료 기간(일). 기본 7, 0이면 무기한 -->
    <shareDefaultExpiryDays>7</shareDefaultExpiryDays>
    <!-- 휴지통 자동 비우기 기간(일). 기본 0 = 자동 삭제 안 함 -->
    <trashRetentionDays>0</trashRetentionDays>
  </files>

  <logging>
    <!-- 로그 수준. debug, info, warn, error, silent 중 하나. 기본 info -->
    <level>info</level>
    <!-- 로그 폴더. 기본 logs (systemd 모드는 journalctl도 함께 봅니다) -->
    <directory>logs</directory>
    <!-- 서버 로그 파일 이름. 기본 server.log -->
    <serverFile>server.log</serverFile>
    <!-- 에이전트 로그 파일 이름. 기본 agent.log -->
    <agentFile>agent.log</agentFile>
  </logging>

  <audit>
    <!-- 감사 로그 보관 기간(일). 기본 365, 0이면 삭제 안 함 -->
    <retentionDays>365</retentionDays>
  </audit>

  <agent>
    <!-- 에이전트 모드. host=실제 리눅스 계정 관리(root 필요), mock=가상 계정 -->
    <mode>%s</mode>
    <!-- 서버-에이전트 Unix 소켓 경로. 기본 run/agent.sock, 비우면 소켓 비활성 -->
    <socketPath>run/agent.sock</socketPath>
    <!-- 에이전트 TCP 주소(개발/테스트용 loopback만). 보통 비웁니다. -->
    <tcpUrl></tcpUrl>
    <!-- 에이전트 TCP 포트(개발/테스트용). 보통 비웁니다. -->
    <tcpPort></tcpPort>
    <!-- mock 모드 가상 계정 상태 파일. 기본 data/agent/agent-state.json -->
    <stateFile>data/agent/agent-state.json</stateFile>
    <!-- mock 터미널 시작 폴더. 비우면 실행 계정 홈을 씁니다. -->
    <terminalWorkingDirectory></terminalWorkingDirectory>
    <!-- 전체 동시 터미널 세션 상한. 기본 0 = 제한 없음(내부 상한 적용), 범위 0~500 -->
    <maxTerminals>0</maxTerminals>
    <!-- mock 에이전트 root 실행 허용(개발용). 운영에서는 false -->
    <allowRoot>false</allowRoot>
  </agent>

  <secrets>
    <!-- 관리자 비밀번호·토큰을 보관하는 0600 파일. 비밀값 자체는 여기에 적지 마세요. -->
    <serverEnvFile>config/server.env</serverEnvFile>
    <!-- 에이전트 토큰을 보관하는 0600 파일. -->
    <agentEnvFile>config/agent.env</agentEnvFile>
  </secrets>
</configuration>
`, host, port, demo, demo, mode)
}

// InitFile은 config.xml이 없을 때만 만든다. 만들었으면 true를 돌려준다.
// 이미 있으면 절대 덮어쓰지 않는다.
func InitFile(path string, opts InitOptions) (bool, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return false, err
	}
	if _, err := os.Stat(abs); err == nil {
		// 기존 파일이 올바른지 검사만 한다.
		if _, err := LoadFile(abs); err != nil {
			return false, err
		}
		return false, nil
	} else if !os.IsNotExist(err) {
		return false, err
	}
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return false, err
	}
	content := DefaultXML(opts)
	// 옛 환경 파일에서 비밀이 아닌 설정값을 이어받는다.
	imported := map[string]string{}
	for _, envFile := range opts.ImportEnvFiles {
		for key, value := range readEnvFile(envFile) {
			imported[key] = value
		}
	}
	content = applyImportedEnv(content, imported, opts)
	tmp := abs + ".tmp"
	if err := os.WriteFile(tmp, []byte(content), 0o644); err != nil {
		return false, err
	}
	if err := os.Rename(tmp, abs); err != nil {
		_ = os.Remove(tmp)
		return false, err
	}
	if _, err := LoadFile(abs); err != nil {
		return false, err
	}
	return true, nil
}

func applyImportedEnv(content string, env map[string]string, opts InitOptions) string {
	set := func(key, value string) {
		if updated, err := setValueInText(content, key, value); err == nil {
			content = updated
		}
	}
	// 옛 기본 포트 3300은 새 기본 8282로 바꾸고, 사용자가 바꾼 포트만 이어받는다.
	if opts.Port == 0 {
		if port := env["SERVER_PORT"]; port != "" && port != "3300" {
			set("server.port", port)
		}
	}
	if value := env["SERVER_HOST"]; value != "" {
		set("server.host", value)
	}
	if value := env["ADMIN_USERNAME"]; value != "" {
		set("server.adminUsername", value)
	}
	if value := env["SESSION_HOURS"]; value != "" {
		set("server.sessionHours", value)
	}
	if value := env["LOG_LEVEL"]; value != "" {
		set("logging.level", value)
	}
	return content
}

var elementPatternCache = map[string]*regexp.Regexp{}

func setValueInText(content, key, value string) (string, error) {
	parts := strings.Split(key, ".")
	if len(parts) != 2 {
		return "", fmt.Errorf("설정 항목 이름이 올바르지 않습니다: %q (예: server.port)", key)
	}
	if !knownPaths["configuration."+key] {
		return "", fmt.Errorf("알 수 없는 설정 항목입니다: %q", key)
	}
	element := parts[1]
	pattern, ok := elementPatternCache[element]
	if !ok {
		pattern = regexp.MustCompile(`(?s)(<` + regexp.QuoteMeta(element) + `>)(.*?)(</` + regexp.QuoteMeta(element) + `>)`)
		elementPatternCache[element] = pattern
	}
	var escaped strings.Builder
	if err := xml.EscapeText(&escaped, []byte(value)); err != nil {
		return "", err
	}
	if !pattern.MatchString(content) {
		return "", fmt.Errorf("설정 파일에 <%s> 항목이 없습니다. 항목을 추가한 뒤 다시 시도하세요", element)
	}
	return pattern.ReplaceAllString(content, "${1}"+escaped.String()+"${3}"), nil
}

// SetValue는 주석과 다른 항목을 보존한 채 값 하나만 바꾼다.
// 바꾼 뒤 전체 설정을 다시 검증하고, 잘못됐으면 원래 파일로 되돌린다.
func SetValue(path, key, value string) error {
	abs, err := filepath.Abs(path)
	if err != nil {
		return err
	}
	raw, err := os.ReadFile(abs)
	if err != nil {
		return fmt.Errorf("설정 파일을 읽을 수 없습니다: %w", err)
	}
	updated, err := setValueInText(string(raw), key, value)
	if err != nil {
		return err
	}
	tmp := abs + ".tmp"
	if err := os.WriteFile(tmp, []byte(updated), 0o644); err != nil {
		return err
	}
	if _, err := LoadFile(tmp); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, abs)
}
