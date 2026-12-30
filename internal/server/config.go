package server

import (
	"fmt"
	"net/url"
	"os"
	"strings"

	"github.com/devsunset/sunset-linux-manager/internal/appconfig"
)

// 설정 우선순위: 기본값 < 설치 폴더 config.xml < 환경변수.
// 비밀값은 config.xml에 없고 환경변수 또는 0600 비밀 파일에서 읽는다.
type serverConfig struct {
	configPath          string
	port                int
	host                string
	dataDir             string
	filesRoot           string
	agentSocket         string
	agentTCPURL         string
	agentToken          string
	adminUsername       string
	adminPassword       string
	sessionHours        int
	seedDemo            bool
	demoMode            bool
	demoContainerBind   bool
	consoleDist         string
	bcryptRounds        int
	logger              bool
	logLevel            string
	logDir              string
	cookieSecure        bool
	trustProxy          bool
	allowRoot           bool
	maxUploadBytes      int64
	uploadQuotaBytes    int64
	unzipMaxBytes       int64
	auditRetentionDays  int
	trashRetentionDays  int
	shareDefaultDays    int
	siteName            string
	terminalEnabled     bool
	defaultLanguage     string
	defaultSkin         string
	secretEncryptionKey string
	// syncSettings는 기동 시 config.xml의 화면 설정을 DB에 반영할지 여부다.
	// 콘솔 설정 화면 변경은 즉시 DB에 반영되지만, 재기동하면 config.xml이 기준이다.
	syncSettings bool
}

const (
	defaultMaxUploadBytes   = 100 * 1024 * 1024
	defaultUploadQuotaBytes = 2 * 1024 * 1024 * 1024
	defaultUnzipMaxBytes    = 1024 * 1024 * 1024
)

// parseBooleanEnv는 boolean 환경변수를 명시적으로 파싱한다.
func parseBooleanEnv(name, value string, present bool, defaultValue bool) (bool, error) {
	if !present || value == "" {
		return defaultValue, nil
	}
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "1", "true", "yes", "on":
		return true, nil
	case "0", "false", "no", "off":
		return false, nil
	}
	return false, fmt.Errorf("[server] 환경변수 %s 값이 올바르지 않습니다: %q (true/false 중 하나여야 합니다)", name, value)
}

// assertLoopbackAgentURL은 에이전트 TCP를 loopback으로 제한한다.
func assertLoopbackAgentURL(rawURL string) (*url.URL, error) {
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Host == "" {
		return nil, fmt.Errorf("[server] AGENT_TCP_URL 형식이 올바르지 않습니다: %q", rawURL)
	}
	host := strings.ToLower(parsed.Hostname())
	if host != "127.0.0.1" && host != "localhost" && host != "::1" {
		return nil, fmt.Errorf("[server] AGENT_TCP_URL은 loopback(127.0.0.1/localhost/::1)만 허용합니다. 원격 에이전트 연결은 지원하지 않습니다.")
	}
	if parsed.Scheme != "http" {
		return nil, fmt.Errorf("[server] AGENT_TCP_URL은 http:// loopback 주소여야 합니다.")
	}
	return parsed, nil
}

func isLoopbackHost(host string) bool {
	switch strings.ToLower(strings.Trim(host, "[]")) {
	case "127.0.0.1", "localhost", "::1":
		return true
	}
	return false
}

// assertProductionSecrets는 운영 모드에서 기본 비밀값 기동을 거부하고,
// 데모 모드는 loopback 바인딩에서만 허용한다.
func assertProductionSecrets(cfg *serverConfig) error {
	if cfg.demoMode {
		if !isLoopbackHost(cfg.host) && !(cfg.demoContainerBind && cfg.host == "0.0.0.0") {
			return fmt.Errorf("[server] 데모 모드는 loopback(127.0.0.1/localhost/::1) 바인딩에서만 허용합니다. " +
				"데모 비밀번호는 알려진 값이므로 외부에 공개할 수 없습니다. " +
				"운영으로 실행하려면 config.xml의 seedDemo/demoMode를 false로 바꾸고 강한 관리자 비밀번호를 설정하세요.")
		}
		return nil
	}
	if cfg.adminPassword == "" || cfg.adminPassword == defaultAdminPassword {
		return fmt.Errorf("[server] 운영 모드에서는 기본 관리자 비밀번호로 기동할 수 없습니다. " +
			"설치 스크립트가 만든 비밀 파일(config/server.env)의 ADMIN_PASSWORD를 확인하세요. " +
			"데모로 실행하려면 config.xml의 seedDemo를 true로 명시하세요.")
	}
	if cfg.agentToken == "" || cfg.agentToken == defaultAgentToken {
		return fmt.Errorf("[server] 운영 모드에서는 기본 에이전트 토큰으로 기동할 수 없습니다. " +
			"비밀 파일(config/agent.env)의 AGENT_TOKEN(16자 이상)을 확인하세요.")
	}
	if len(cfg.agentToken) < 16 {
		return fmt.Errorf("[server] 운영 모드에서는 AGENT_TOKEN이 16자 이상이어야 합니다.")
	}
	return nil
}

type envLookup func(string) (string, bool)

func fromAppConfig(app *appconfig.Config) (*serverConfig, error) {
	if app.AgentTCPURL != "" {
		if _, err := assertLoopbackAgentURL(app.AgentTCPURL); err != nil {
			return nil, err
		}
	}
	adminPassword := app.AdminPassword
	if adminPassword == "" {
		adminPassword = defaultAdminPassword
	}
	if hasControlChars(adminPassword) {
		return nil, fmt.Errorf("[server] ADMIN_PASSWORD에 제어문자를 사용할 수 없습니다.")
	}
	agentToken := app.AgentToken
	if agentToken == "" {
		agentToken = defaultAgentToken
	}
	cfg := &serverConfig{
		configPath:          app.Path,
		port:                app.ServerPort,
		host:                app.ServerHost,
		dataDir:             app.DataDir,
		filesRoot:           app.FilesRoot,
		agentSocket:         app.AgentSocket,
		agentTCPURL:         app.AgentTCPURL,
		agentToken:          agentToken,
		adminUsername:       app.AdminUsername,
		adminPassword:       adminPassword,
		sessionHours:        app.SessionHours,
		seedDemo:            app.SeedDemo,
		demoMode:            app.DemoMode,
		demoContainerBind:   app.DemoContainerBind,
		consoleDist:         app.ConsoleDir,
		bcryptRounds:        app.BcryptRounds,
		logger:              app.LogLevel != "silent",
		logLevel:            app.LogLevel,
		logDir:              app.LogDir,
		cookieSecure:        app.CookieSecure,
		trustProxy:          app.TrustProxy,
		allowRoot:           app.AllowRoot,
		maxUploadBytes:      app.MaxUploadBytes,
		uploadQuotaBytes:    app.UploadQuotaBytes,
		unzipMaxBytes:       app.UnzipMaxBytes,
		auditRetentionDays:  app.AuditRetentionDays,
		trashRetentionDays:  app.TrashRetentionDays,
		shareDefaultDays:    app.ShareDefaultDays,
		siteName:            app.SiteName,
		terminalEnabled:     app.TerminalEnabled,
		defaultLanguage:     app.DefaultLanguage,
		defaultSkin:         app.DefaultSkin,
		secretEncryptionKey: app.SecretEncryptionKey,
		syncSettings:        true,
	}
	if err := assertProductionSecrets(cfg); err != nil {
		return nil, err
	}
	return cfg, nil
}

// loadConfig는 환경변수만으로 설정을 만든다(테스트·컨테이너 경로).
func loadConfig(lookup envLookup) (*serverConfig, error) {
	app := appconfig.Defaults("")
	// 환경변수만 쓰는 경로의 기존 기본값 유지: 데이터는 ./data,
	// 에이전트 소켓은 /tmp/slm-agent.sock이다.
	cwd, _ := os.Getwd()
	app.DataDir = cwd + string(os.PathSeparator) + "data"
	app.FilesRoot = app.DataDir + string(os.PathSeparator) + "files"
	app.AgentSocket = "/tmp/slm-agent.sock"
	if err := app.ApplyEnv(lookup); err != nil {
		return nil, err
	}
	app.LoadSecrets(lookup)
	if err := app.Validate(); err != nil {
		return nil, err
	}
	return fromAppConfig(app)
}

// loadConfigFromArgs는 config.xml + 환경변수로 설정을 만든다.
func loadConfigFromArgs(args []string) (*serverConfig, error) {
	explicit, rest, err := appconfig.ParseConfigArg(args)
	if err != nil {
		return nil, err
	}
	if len(rest) > 0 {
		return nil, fmt.Errorf("알 수 없는 serve 인자입니다: %s (사용법: serve [--config config.xml])", strings.Join(rest, " "))
	}
	app, err := appconfig.Load(explicit, os.LookupEnv)
	if err != nil {
		return nil, err
	}
	return fromAppConfig(app)
}

// checkRootPolicy는 root 실행 거부 정책이다. allowRoot는 개발용 예외다.
func checkRootPolicy(uid int, allowRoot string) (ok bool, warning string, message string) {
	if uid != 0 {
		return true, "", ""
	}
	if allowRoot == "1" || strings.EqualFold(allowRoot, "true") {
		return true, "[server] 경고: allowRoot로 root 실행을 허용했습니다. 개발 환경에서만 사용하세요. 운영에서는 비특권 전용 계정으로 실행해야 합니다.", ""
	}
	return false, "", "[server] 오류: SUNSET Linux Manager 서버는 root로 실행할 수 없습니다. " +
		"웹/API는 비특권 전용 계정으로 실행하고, root 작업은 특권 에이전트만 수행합니다. " +
		"개발 환경에서 꼭 필요하면 config.xml의 server.allowRoot를 true로 설정하세요."
}
