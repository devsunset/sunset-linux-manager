package server

import (
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// Node판 apps/server/src/config.ts와 동일한 환경변수 계약.
type serverConfig struct {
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
	cookieSecure        bool
	trustProxy          bool
	maxUploadBytes      int64
	uploadQuotaBytes    int64
	unzipMaxBytes       int64
	auditRetentionDays  int
	secretEncryptionKey string
}

const (
	defaultMaxUploadBytes   = 100 * 1024 * 1024
	defaultUploadQuotaBytes = 2 * 1024 * 1024 * 1024
	defaultUnzipMaxBytes    = 1024 * 1024 * 1024
)

// parseBooleanEnv는 boolean 환경변수를 명시적으로 파싱한다.
// 그 외 값은 조용히 true로 해석하지 않고 기동을 거부한다.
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

func parseIntEnv(name, value string, present bool, defaultValue, min, max int64) (int64, error) {
	if !present || value == "" {
		return defaultValue, nil
	}
	parsed, err := strconv.ParseInt(strings.TrimSpace(value), 10, 64)
	if err != nil || parsed < min || parsed > max {
		return 0, fmt.Errorf("[server] 환경변수 %s 값이 올바르지 않습니다: %q (%d~%d 정수여야 합니다)", name, value, min, max)
	}
	return parsed, nil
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

// assertProductionSecrets는 운영 모드(데모 아님)에서 기본 비밀값 기동을 거부하고,
// 데모 모드는 알려진 데모 비밀번호 때문에 loopback 바인딩에서만 허용한다.
func assertProductionSecrets(cfg *serverConfig) error {
	if cfg.demoMode {
		// 컨테이너 안에서는 포트 게시를 받으려면 0.0.0.0 바인딩이 필요하다.
		// DEMO_CONTAINER_BIND=1은 호스트 쪽 게시가 loopback으로 제한됨을
		// 전제로 명시적으로 켜는 예외다(compose 기본 BIND_HOST=127.0.0.1).
		if !isLoopbackHost(cfg.host) && !(cfg.demoContainerBind && cfg.host == "0.0.0.0") {
			return fmt.Errorf("[server] 데모 모드는 loopback(127.0.0.1/localhost/::1) 바인딩에서만 허용합니다. " +
				"데모 비밀번호는 알려진 값이므로 외부에 공개할 수 없습니다. " +
				"운영으로 실행하려면 SEED_DEMO=false와 강한 ADMIN_PASSWORD/AGENT_TOKEN을 설정하세요.")
		}
		return nil
	}
	if cfg.adminPassword == "" || cfg.adminPassword == defaultAdminPassword {
		return fmt.Errorf("[server] 운영 모드에서는 기본 관리자 비밀번호로 기동할 수 없습니다. " +
			"ADMIN_PASSWORD에 설치 시 생성한 강한 비밀번호를 설정하세요. " +
			"데모로 실행하려면 SEED_DEMO=true를 명시하세요.")
	}
	if cfg.agentToken == "" || cfg.agentToken == defaultAgentToken {
		return fmt.Errorf("[server] 운영 모드에서는 기본 에이전트 토큰으로 기동할 수 없습니다. " +
			"AGENT_TOKEN에 설치 시 생성한 무작위 토큰(16자 이상)을 설정하세요.")
	}
	if len(cfg.agentToken) < 16 {
		return fmt.Errorf("[server] 운영 모드에서는 AGENT_TOKEN이 16자 이상이어야 합니다.")
	}
	return nil
}

type envLookup func(string) (string, bool)

func loadConfig(lookup envLookup) (*serverConfig, error) {
	get := func(name string) (string, bool) { return lookup(name) }
	getOr := func(name, fallback string) string {
		if value, ok := lookup(name); ok {
			return value
		}
		return fallback
	}

	dataDirRaw := getOr("DATA_DIR", "./data")
	dataDir, err := filepath.Abs(dataDirRaw)
	if err != nil {
		return nil, err
	}
	seedDemoValue, seedDemoPresent := get("SEED_DEMO")
	seedDemo, err := parseBooleanEnv("SEED_DEMO", seedDemoValue, seedDemoPresent, false)
	if err != nil {
		return nil, err
	}
	demoValue, demoPresent := get("DEMO_MODE")
	demoMode, err := parseBooleanEnv("DEMO_MODE", demoValue, demoPresent, seedDemo)
	if err != nil {
		return nil, err
	}
	adminUsername := getOr("ADMIN_USERNAME", "admin")
	if !linuxNamePattern.MatchString(adminUsername) {
		return nil, fmt.Errorf("[server] ADMIN_USERNAME 형식이 올바르지 않습니다: %q", adminUsername)
	}
	adminPassword := getOr("ADMIN_PASSWORD", defaultAdminPassword)
	if hasControlChars(adminPassword) {
		return nil, fmt.Errorf("[server] ADMIN_PASSWORD에 제어문자를 사용할 수 없습니다.")
	}
	agentToken := getOr("AGENT_TOKEN", defaultAgentToken)
	agentTCPURL := getOr("AGENT_TCP_URL", "")
	if agentTCPURL != "" {
		if _, err := assertLoopbackAgentURL(agentTCPURL); err != nil {
			return nil, err
		}
	}

	intEnv := func(name string, def, min, max int64) (int64, error) {
		value, present := get(name)
		return parseIntEnv(name, value, present, def, min, max)
	}
	boolEnv := func(name string, def bool) (bool, error) {
		value, present := get(name)
		return parseBooleanEnv(name, value, present, def)
	}

	port, err := intEnv("SERVER_PORT", 3300, 0, 65535)
	if err != nil {
		return nil, err
	}
	sessionHours, err := intEnv("SESSION_HOURS", 12, 1, 24*30)
	if err != nil {
		return nil, err
	}
	bcryptRounds, err := intEnv("BCRYPT_ROUNDS", 10, 4, 15)
	if err != nil {
		return nil, err
	}
	maxUpload, err := intEnv("MAX_UPLOAD_BYTES", defaultMaxUploadBytes, 1024, 10*1024*1024*1024)
	if err != nil {
		return nil, err
	}
	uploadQuota, err := intEnv("UPLOAD_QUOTA_BYTES", defaultUploadQuotaBytes, 0, 1024*1024*1024*1024)
	if err != nil {
		return nil, err
	}
	unzipMax, err := intEnv("UNZIP_MAX_BYTES", defaultUnzipMaxBytes, 1024*1024, 100*1024*1024*1024)
	if err != nil {
		return nil, err
	}
	auditRetention, err := intEnv("AUDIT_RETENTION_DAYS", 365, 0, 36500)
	if err != nil {
		return nil, err
	}
	cookieSecure, err := boolEnv("COOKIE_SECURE", false)
	if err != nil {
		return nil, err
	}
	trustProxy, err := boolEnv("TRUST_PROXY", false)
	if err != nil {
		return nil, err
	}
	demoContainerBind, err := boolEnv("DEMO_CONTAINER_BIND", false)
	if err != nil {
		return nil, err
	}

	filesRoot := filepath.Join(dataDir, "files")
	if value, ok := get("FILES_ROOT"); ok && value != "" {
		filesRoot, err = filepath.Abs(value)
		if err != nil {
			return nil, err
		}
	}
	consoleDist := ""
	if value, ok := get("CONSOLE_DIST"); ok && value != "" {
		consoleDist, err = filepath.Abs(value)
		if err != nil {
			return nil, err
		}
	}

	cfg := &serverConfig{
		port:                int(port),
		host:                getOr("SERVER_HOST", "127.0.0.1"),
		dataDir:             dataDir,
		filesRoot:           filesRoot,
		agentSocket:         getOr("AGENT_SOCKET", "/tmp/slm-agent.sock"),
		agentTCPURL:         agentTCPURL,
		agentToken:          agentToken,
		adminUsername:       adminUsername,
		adminPassword:       adminPassword,
		sessionHours:        int(sessionHours),
		seedDemo:            seedDemo,
		demoMode:            demoMode,
		demoContainerBind:   demoContainerBind,
		consoleDist:         consoleDist,
		bcryptRounds:        int(bcryptRounds),
		logger:              getOr("LOG_LEVEL", "") != "silent",
		cookieSecure:        cookieSecure,
		trustProxy:          trustProxy,
		maxUploadBytes:      maxUpload,
		uploadQuotaBytes:    uploadQuota,
		unzipMaxBytes:       unzipMax,
		auditRetentionDays:  int(auditRetention),
		secretEncryptionKey: getOr("SECRET_ENCRYPTION_KEY", ""),
	}
	if err := assertProductionSecrets(cfg); err != nil {
		return nil, err
	}
	return cfg, nil
}

// checkRootPolicy는 root 실행 거부 정책이다. ALLOW_ROOT=1은 개발용 예외다.
func checkRootPolicy(uid int, allowRoot string) (ok bool, warning string, message string) {
	if uid != 0 {
		return true, "", ""
	}
	if allowRoot == "1" {
		return true, "[server] 경고: ALLOW_ROOT=1 로 root 실행을 허용했습니다. 개발 환경에서만 사용하세요. 운영에서는 비특권 전용 계정으로 실행해야 합니다.", ""
	}
	return false, "", "[server] 오류: SUNSET Linux Manager 서버는 root로 실행할 수 없습니다. " +
		"웹/API는 비특권 전용 계정으로 실행하고, root 작업은 특권 에이전트만 수행합니다. " +
		"개발 환경에서 꼭 필요하면 ALLOW_ROOT=1 을 설정하세요."
}

func osEnvLookup(name string) (string, bool) {
	return os.LookupEnv(name)
}
