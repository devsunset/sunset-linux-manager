// Package appconfig는 설치 폴더의 config.xml을 읽고 검증한다.
//
// 설정 우선순위: 기본값 < config.xml < 환경변수.
// 비밀값(관리자 비밀번호, 에이전트 토큰, 비밀키)은 config.xml에 넣지 않고
// 환경변수 또는 config.xml의 <secrets>가 가리키는 0600 파일에서 읽는다.
package appconfig

import (
	"bytes"
	"encoding/xml"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

const DefaultPort = 8282

type Config struct {
	Path string // 읽은 config.xml 절대 경로 (없으면 빈 문자열)
	Dir  string // 상대 경로 기준 폴더

	ServerHost          string
	ServerPort          int
	DataDir             string
	FilesRoot           string
	ConsoleDir          string
	AdminUsername       string
	SessionHours        int
	SeedDemo            bool
	DemoMode            bool
	DemoContainerBind   bool
	BcryptRounds        int
	CookieSecure        bool
	TrustProxy          bool
	AllowRoot           bool
	SiteName            string
	TerminalEnabled     bool
	DefaultLanguage     string
	DefaultSkin         string
	MaxUploadBytes      int64
	UploadQuotaBytes    int64
	UnzipMaxBytes       int64
	ShareDefaultDays    int
	TrashRetentionDays  int
	LogLevel            string
	LogDir              string
	ServerLogFile       string
	AgentLogFile        string
	AuditRetentionDays  int
	AgentMode           string
	AgentSocket         string
	AgentTCPURL         string
	AgentTCPPort        *int
	AgentStateFile      string
	AgentTerminalCwd    string
	AgentMaxTerminals   int
	AgentAllowRoot      bool
	ServerSecretFile    string
	AgentSecretFile     string
	AdminPassword       string
	AgentToken          string
	SecretEncryptionKey string
}

func Defaults(dir string) *Config {
	if dir == "" {
		dir, _ = os.Getwd()
	}
	abs, err := filepath.Abs(dir)
	if err == nil {
		dir = abs
	}
	return &Config{
		Dir:                dir,
		ServerHost:         "0.0.0.0",
		ServerPort:         DefaultPort,
		DataDir:            filepath.Join(dir, "data", "server"),
		FilesRoot:          filepath.Join(dir, "data", "server", "files"),
		AdminUsername:      "admin",
		SessionHours:       12,
		BcryptRounds:       10,
		SiteName:           "SUNSET Linux Manager",
		TerminalEnabled:    true,
		DefaultLanguage:    "ko",
		DefaultSkin:        "dark",
		MaxUploadBytes:     100 * 1024 * 1024,
		UploadQuotaBytes:   2 * 1024 * 1024 * 1024,
		UnzipMaxBytes:      1024 * 1024 * 1024,
		ShareDefaultDays:   7,
		TrashRetentionDays: 0,
		LogLevel:           "info",
		LogDir:             filepath.Join(dir, "logs"),
		ServerLogFile:      "server.log",
		AgentLogFile:       "agent.log",
		AuditRetentionDays: 365,
		AgentMode:          "mock",
		AgentSocket:        filepath.Join(dir, "run", "agent.sock"),
		AgentStateFile:     filepath.Join(dir, "data", "agent", "agent-state.json"),
		ServerSecretFile:   filepath.Join(dir, "config", "server.env"),
		AgentSecretFile:    filepath.Join(dir, "config", "agent.env"),
	}
}

// ParseConfigArg는 serve/agent 인자에서 --config 경로를 뽑고 나머지를 돌려준다.
func ParseConfigArg(args []string) (string, []string, error) {
	var path string
	var rest []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		switch {
		case arg == "--config":
			if i+1 >= len(args) {
				return "", nil, fmt.Errorf("--config 값이 필요합니다 (예: --config ./config.xml)")
			}
			path = args[i+1]
			i++
		case strings.HasPrefix(arg, "--config="):
			path = strings.TrimPrefix(arg, "--config=")
			if path == "" {
				return "", nil, fmt.Errorf("--config 값이 필요합니다 (예: --config ./config.xml)")
			}
		default:
			rest = append(rest, arg)
		}
	}
	return path, rest, nil
}

// FindPath는 설정 파일 위치를 정한다.
// 명시 경로 > CONFIG_FILE 환경변수 > 현재 폴더 config.xml > 바이너리 폴더 config.xml.
func FindPath(explicit string, lookup func(string) (string, bool)) (string, bool, error) {
	if explicit != "" {
		abs, err := filepath.Abs(explicit)
		return abs, true, err
	}
	if lookup != nil {
		if value, ok := lookup("CONFIG_FILE"); ok && strings.TrimSpace(value) != "" {
			abs, err := filepath.Abs(strings.TrimSpace(value))
			return abs, true, err
		}
	}
	cwd, _ := os.Getwd()
	candidate := filepath.Join(cwd, "config.xml")
	if fileExists(candidate) {
		return candidate, false, nil
	}
	if exe, err := os.Executable(); err == nil {
		candidate = filepath.Join(filepath.Dir(exe), "config.xml")
		if fileExists(candidate) {
			return candidate, false, nil
		}
	}
	return "", false, nil
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

// Load는 config.xml(있으면)과 환경변수를 합쳐 최종 설정을 만든다.
func Load(explicit string, lookup func(string) (string, bool)) (*Config, error) {
	if lookup == nil {
		lookup = os.LookupEnv
	}
	path, required, err := FindPath(explicit, lookup)
	if err != nil {
		return nil, err
	}
	var cfg *Config
	if path == "" {
		cfg = Defaults("")
	} else {
		cfg, err = LoadFile(path)
		if err != nil {
			if required && os.IsNotExist(unwrapPathError(err)) {
				return nil, fmt.Errorf("설정 파일을 찾을 수 없습니다: %s", path)
			}
			return nil, err
		}
	}
	if err := cfg.ApplyEnv(lookup); err != nil {
		return nil, err
	}
	cfg.LoadSecrets(lookup)
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	return cfg, nil
}

func unwrapPathError(err error) error {
	for err != nil {
		if pe, ok := err.(*os.PathError); ok {
			return pe.Err
		}
		type unwrapper interface{ Unwrap() error }
		u, ok := err.(unwrapper)
		if !ok {
			return err
		}
		err = u.Unwrap()
	}
	return err
}

type xmlConfig struct {
	XMLName xml.Name   `xml:"configuration"`
	Version string     `xml:"version,attr"`
	Server  *xmlServer `xml:"server"`
	UI      *xmlUI     `xml:"ui"`
	Files   *xmlFiles  `xml:"files"`
	Logging *xmlLog    `xml:"logging"`
	Audit   *xmlAudit  `xml:"audit"`
	Agent   *xmlAgent  `xml:"agent"`
	Secrets *xmlSecret `xml:"secrets"`
}
type xmlServer struct {
	Host              *string `xml:"host"`
	Port              *string `xml:"port"`
	DataDirectory     *string `xml:"dataDirectory"`
	FilesRoot         *string `xml:"filesRoot"`
	ConsoleDirectory  *string `xml:"consoleDirectory"`
	AdminUsername     *string `xml:"adminUsername"`
	SessionHours      *string `xml:"sessionHours"`
	SeedDemo          *string `xml:"seedDemo"`
	DemoMode          *string `xml:"demoMode"`
	DemoContainerBind *string `xml:"demoContainerBind"`
	BcryptRounds      *string `xml:"bcryptRounds"`
	CookieSecure      *string `xml:"cookieSecure"`
	TrustProxy        *string `xml:"trustProxy"`
	AllowRoot         *string `xml:"allowRoot"`
}
type xmlUI struct {
	SiteName        *string `xml:"siteName"`
	TerminalEnabled *string `xml:"terminalEnabled"`
	DefaultLanguage *string `xml:"defaultLanguage"`
	DefaultSkin     *string `xml:"defaultSkin"`
}
type xmlFiles struct {
	MaxUploadBytes     *string `xml:"maxUploadBytes"`
	UploadQuotaBytes   *string `xml:"uploadQuotaBytes"`
	UnzipMaxBytes      *string `xml:"unzipMaxBytes"`
	ShareDefaultDays   *string `xml:"shareDefaultExpiryDays"`
	TrashRetentionDays *string `xml:"trashRetentionDays"`
}
type xmlLog struct {
	Level      *string `xml:"level"`
	Directory  *string `xml:"directory"`
	ServerFile *string `xml:"serverFile"`
	AgentFile  *string `xml:"agentFile"`
}
type xmlAudit struct {
	RetentionDays *string `xml:"retentionDays"`
}
type xmlAgent struct {
	Mode                     *string `xml:"mode"`
	SocketPath               *string `xml:"socketPath"`
	TCPURL                   *string `xml:"tcpUrl"`
	TCPPort                  *string `xml:"tcpPort"`
	StateFile                *string `xml:"stateFile"`
	TerminalWorkingDirectory *string `xml:"terminalWorkingDirectory"`
	MaxTerminals             *string `xml:"maxTerminals"`
	AllowRoot                *string `xml:"allowRoot"`
}
type xmlSecret struct {
	ServerEnvFile *string `xml:"serverEnvFile"`
	AgentEnvFile  *string `xml:"agentEnvFile"`
}

var knownPaths = map[string]bool{
	"configuration":        true,
	"configuration.server": true, "configuration.ui": true, "configuration.files": true,
	"configuration.logging": true, "configuration.audit": true, "configuration.agent": true,
	"configuration.secrets":     true,
	"configuration.server.host": true, "configuration.server.port": true,
	"configuration.server.dataDirectory": true, "configuration.server.filesRoot": true,
	"configuration.server.consoleDirectory": true, "configuration.server.adminUsername": true,
	"configuration.server.sessionHours": true, "configuration.server.seedDemo": true,
	"configuration.server.demoMode": true, "configuration.server.demoContainerBind": true,
	"configuration.server.bcryptRounds": true, "configuration.server.cookieSecure": true,
	"configuration.server.trustProxy": true, "configuration.server.allowRoot": true,
	"configuration.ui.siteName": true, "configuration.ui.terminalEnabled": true,
	"configuration.ui.defaultLanguage": true, "configuration.ui.defaultSkin": true,
	"configuration.files.maxUploadBytes": true, "configuration.files.uploadQuotaBytes": true,
	"configuration.files.unzipMaxBytes": true, "configuration.files.shareDefaultExpiryDays": true,
	"configuration.files.trashRetentionDays": true,
	"configuration.logging.level":            true, "configuration.logging.directory": true,
	"configuration.logging.serverFile": true, "configuration.logging.agentFile": true,
	"configuration.audit.retentionDays": true,
	"configuration.agent.mode":          true, "configuration.agent.socketPath": true,
	"configuration.agent.tcpUrl": true, "configuration.agent.tcpPort": true,
	"configuration.agent.stateFile": true, "configuration.agent.terminalWorkingDirectory": true,
	"configuration.agent.maxTerminals": true, "configuration.agent.allowRoot": true,
	"configuration.secrets.serverEnvFile": true, "configuration.secrets.agentEnvFile": true,
}

func checkKnownElements(raw []byte, path string) error {
	decoder := xml.NewDecoder(bytes.NewReader(raw))
	decoder.Strict = true
	var stack []string
	seen := map[string]bool{}
	for {
		token, err := decoder.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return fmt.Errorf("설정 파일 %s 형식이 올바르지 않습니다: %v", path, err)
		}
		switch t := token.(type) {
		case xml.StartElement:
			stack = append(stack, t.Name.Local)
			full := strings.Join(stack, ".")
			if !knownPaths[full] {
				return fmt.Errorf("설정 파일 %s에 알 수 없는 항목 <%s>가 있습니다. 항목 이름을 확인하세요", path, full)
			}
			if seen[full] {
				return fmt.Errorf("설정 파일 %s에 항목 <%s>가 중복됐습니다. 하나만 남기세요", path, full)
			}
			seen[full] = true
			for _, attr := range t.Attr {
				if !(full == "configuration" && attr.Name.Local == "version") {
					return fmt.Errorf("설정 파일 %s의 <%s>에 알 수 없는 속성 %q가 있습니다", path, full, attr.Name.Local)
				}
			}
		case xml.EndElement:
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
		}
	}
	return nil
}

// LoadFile은 config.xml 하나만 읽는다(환경변수 미적용).
func LoadFile(path string) (*Config, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(abs)
	if err != nil {
		return nil, fmt.Errorf("설정 파일을 읽을 수 없습니다: %w", err)
	}
	if err := checkKnownElements(raw, abs); err != nil {
		return nil, err
	}
	var parsed xmlConfig
	decoder := xml.NewDecoder(bytes.NewReader(raw))
	decoder.Strict = true
	if err := decoder.Decode(&parsed); err != nil {
		return nil, fmt.Errorf("설정 파일 %s 형식이 올바르지 않습니다: %v", abs, err)
	}
	if parsed.Version != "" && parsed.Version != "1" {
		return nil, fmt.Errorf("설정 파일 %s의 version=%q은 지원하지 않습니다 (지원: 1)", abs, parsed.Version)
	}
	dir := filepath.Dir(abs)
	cfg := Defaults(dir)
	cfg.Path = abs

	setStr := func(dst *string, value *string) {
		if value != nil {
			*dst = strings.TrimSpace(*value)
		}
	}
	setPath := func(dst *string, value *string) {
		if value != nil {
			*dst = resolvePath(dir, strings.TrimSpace(*value))
		}
	}
	var firstErr error
	setInt := func(name string, dst *int, value *string, min, max int64) {
		if value == nil || firstErr != nil {
			return
		}
		parsedValue, err := parseIntValue("config.xml <"+name+">", *value, min, max)
		if err != nil {
			firstErr = err
			return
		}
		*dst = int(parsedValue)
	}
	setInt64 := func(name string, dst *int64, value *string, min, max int64) {
		if value == nil || firstErr != nil {
			return
		}
		parsedValue, err := parseIntValue("config.xml <"+name+">", *value, min, max)
		if err != nil {
			firstErr = err
			return
		}
		*dst = parsedValue
	}
	setBool := func(name string, dst *bool, value *string) {
		if value == nil || firstErr != nil {
			return
		}
		parsedValue, err := parseBoolValue("config.xml <"+name+">", *value)
		if err != nil {
			firstErr = err
			return
		}
		*dst = parsedValue
	}

	if s := parsed.Server; s != nil {
		setStr(&cfg.ServerHost, s.Host)
		setInt("server.port", &cfg.ServerPort, s.Port, 1, 65535)
		setPath(&cfg.DataDir, s.DataDirectory)
		setPath(&cfg.FilesRoot, s.FilesRoot)
		if s.ConsoleDirectory != nil && strings.TrimSpace(*s.ConsoleDirectory) != "" {
			setPath(&cfg.ConsoleDir, s.ConsoleDirectory)
		} else if s.ConsoleDirectory != nil {
			cfg.ConsoleDir = ""
		}
		setStr(&cfg.AdminUsername, s.AdminUsername)
		setInt("server.sessionHours", &cfg.SessionHours, s.SessionHours, 1, 24*30)
		setBool("server.seedDemo", &cfg.SeedDemo, s.SeedDemo)
		// demoMode를 적지 않으면 seedDemo를 따릅니다.
		cfg.DemoMode = cfg.SeedDemo
		setBool("server.demoMode", &cfg.DemoMode, s.DemoMode)
		setBool("server.demoContainerBind", &cfg.DemoContainerBind, s.DemoContainerBind)
		setInt("server.bcryptRounds", &cfg.BcryptRounds, s.BcryptRounds, 4, 15)
		setBool("server.cookieSecure", &cfg.CookieSecure, s.CookieSecure)
		setBool("server.trustProxy", &cfg.TrustProxy, s.TrustProxy)
		setBool("server.allowRoot", &cfg.AllowRoot, s.AllowRoot)
	}
	if u := parsed.UI; u != nil {
		setStr(&cfg.SiteName, u.SiteName)
		setBool("ui.terminalEnabled", &cfg.TerminalEnabled, u.TerminalEnabled)
		setStr(&cfg.DefaultLanguage, u.DefaultLanguage)
		setStr(&cfg.DefaultSkin, u.DefaultSkin)
	}
	if f := parsed.Files; f != nil {
		setInt64("files.maxUploadBytes", &cfg.MaxUploadBytes, f.MaxUploadBytes, 1024, 10*1024*1024*1024)
		setInt64("files.uploadQuotaBytes", &cfg.UploadQuotaBytes, f.UploadQuotaBytes, 0, 1024*1024*1024*1024)
		setInt64("files.unzipMaxBytes", &cfg.UnzipMaxBytes, f.UnzipMaxBytes, 1024*1024, 100*1024*1024*1024)
		setInt("files.shareDefaultExpiryDays", &cfg.ShareDefaultDays, f.ShareDefaultDays, 0, 365)
		setInt("files.trashRetentionDays", &cfg.TrashRetentionDays, f.TrashRetentionDays, 0, 36500)
	}
	if l := parsed.Logging; l != nil {
		setStr(&cfg.LogLevel, l.Level)
		setPath(&cfg.LogDir, l.Directory)
		setStr(&cfg.ServerLogFile, l.ServerFile)
		setStr(&cfg.AgentLogFile, l.AgentFile)
	}
	if a := parsed.Audit; a != nil {
		setInt("audit.retentionDays", &cfg.AuditRetentionDays, a.RetentionDays, 0, 36500)
	}
	if a := parsed.Agent; a != nil {
		setStr(&cfg.AgentMode, a.Mode)
		if a.SocketPath != nil {
			if strings.TrimSpace(*a.SocketPath) == "" {
				cfg.AgentSocket = ""
			} else {
				setPath(&cfg.AgentSocket, a.SocketPath)
			}
		}
		setStr(&cfg.AgentTCPURL, a.TCPURL)
		if a.TCPPort != nil && strings.TrimSpace(*a.TCPPort) != "" {
			var port int
			setInt("agent.tcpPort", &port, a.TCPPort, 0, 65535)
			if firstErr == nil {
				cfg.AgentTCPPort = &port
			}
		}
		setPath(&cfg.AgentStateFile, a.StateFile)
		if a.TerminalWorkingDirectory != nil && strings.TrimSpace(*a.TerminalWorkingDirectory) != "" {
			setPath(&cfg.AgentTerminalCwd, a.TerminalWorkingDirectory)
		}
		setInt("agent.maxTerminals", &cfg.AgentMaxTerminals, a.MaxTerminals, 0, 500)
		setBool("agent.allowRoot", &cfg.AgentAllowRoot, a.AllowRoot)
	}
	if s := parsed.Secrets; s != nil {
		setPath(&cfg.ServerSecretFile, s.ServerEnvFile)
		setPath(&cfg.AgentSecretFile, s.AgentEnvFile)
	}
	if firstErr != nil {
		return nil, fmt.Errorf("설정 파일 %s: %w", abs, firstErr)
	}
	if err := cfg.Validate(); err != nil {
		return nil, fmt.Errorf("설정 파일 %s: %w", abs, err)
	}
	return cfg, nil
}

func resolvePath(base, value string) string {
	if value == "" {
		return ""
	}
	if filepath.IsAbs(value) {
		return filepath.Clean(value)
	}
	return filepath.Join(base, value)
}

func parseBoolValue(name, value string) (bool, error) {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "1", "true", "yes", "on":
		return true, nil
	case "0", "false", "no", "off":
		return false, nil
	}
	return false, fmt.Errorf("%s 값이 올바르지 않습니다: %q (true/false 중 하나여야 합니다)", name, value)
}

func parseIntValue(name, value string, min, max int64) (int64, error) {
	parsed, err := strconv.ParseInt(strings.TrimSpace(value), 10, 64)
	if err != nil || parsed < min || parsed > max {
		return 0, fmt.Errorf("%s 값이 올바르지 않습니다: %q (%d~%d 정수여야 합니다)", name, value, min, max)
	}
	return parsed, nil
}

// ApplyEnv는 환경변수로 config.xml 값을 덮어쓴다.
func (cfg *Config) ApplyEnv(lookup func(string) (string, bool)) error {
	get := func(name string) (string, bool) {
		value, ok := lookup(name)
		return value, ok && value != ""
	}
	str := func(name string, dst *string) {
		if value, ok := get(name); ok {
			*dst = strings.TrimSpace(value)
		}
	}
	path := func(name string, dst *string) {
		if value, ok := get(name); ok {
			*dst = resolvePath(cfg.Dir, strings.TrimSpace(value))
		}
	}
	var firstErr error
	integer := func(name string, dst *int, min, max int64) {
		value, ok := get(name)
		if !ok || firstErr != nil {
			return
		}
		parsed, err := parseIntValue("환경변수 "+name, value, min, max)
		if err != nil {
			firstErr = err
			return
		}
		*dst = int(parsed)
	}
	integer64 := func(name string, dst *int64, min, max int64) {
		value, ok := get(name)
		if !ok || firstErr != nil {
			return
		}
		parsed, err := parseIntValue("환경변수 "+name, value, min, max)
		if err != nil {
			firstErr = err
			return
		}
		*dst = parsed
	}
	boolean := func(name string, dst *bool) {
		value, ok := get(name)
		if !ok || firstErr != nil {
			return
		}
		parsed, err := parseBoolValue("환경변수 "+name, value)
		if err != nil {
			firstErr = err
			return
		}
		*dst = parsed
	}

	str("SERVER_HOST", &cfg.ServerHost)
	integer("SERVER_PORT", &cfg.ServerPort, 0, 65535)
	path("DATA_DIR", &cfg.DataDir)
	path("FILES_ROOT", &cfg.FilesRoot)
	path("CONSOLE_DIST", &cfg.ConsoleDir)
	str("ADMIN_USERNAME", &cfg.AdminUsername)
	integer("SESSION_HOURS", &cfg.SessionHours, 1, 24*30)
	seedSet := false
	if _, ok := get("SEED_DEMO"); ok {
		seedSet = true
	}
	boolean("SEED_DEMO", &cfg.SeedDemo)
	if seedSet {
		if _, ok := get("DEMO_MODE"); !ok {
			cfg.DemoMode = cfg.SeedDemo
		}
	}
	boolean("DEMO_MODE", &cfg.DemoMode)
	boolean("DEMO_CONTAINER_BIND", &cfg.DemoContainerBind)
	// 데모 모드는 loopback 전용입니다. SERVER_HOST를 명시하지 않았으면
	// 기본 외부 바인딩(0.0.0.0)을 loopback으로 낮춥니다. 명시한
	// 외부 바인딩은 서버 기동 검사에서 거부됩니다.
	if cfg.DemoMode && cfg.ServerHost == "0.0.0.0" {
		if _, ok := get("SERVER_HOST"); !ok {
			cfg.ServerHost = "127.0.0.1"
		}
	}
	integer("BCRYPT_ROUNDS", &cfg.BcryptRounds, 4, 15)
	boolean("COOKIE_SECURE", &cfg.CookieSecure)
	boolean("TRUST_PROXY", &cfg.TrustProxy)
	boolean("ALLOW_ROOT", &cfg.AllowRoot)
	str("SITE_NAME", &cfg.SiteName)
	boolean("TERMINAL_ENABLED", &cfg.TerminalEnabled)
	str("DEFAULT_LANGUAGE", &cfg.DefaultLanguage)
	str("DEFAULT_SKIN", &cfg.DefaultSkin)
	integer64("MAX_UPLOAD_BYTES", &cfg.MaxUploadBytes, 1024, 10*1024*1024*1024)
	integer64("UPLOAD_QUOTA_BYTES", &cfg.UploadQuotaBytes, 0, 1024*1024*1024*1024)
	integer64("UNZIP_MAX_BYTES", &cfg.UnzipMaxBytes, 1024*1024, 100*1024*1024*1024)
	integer("SHARE_DEFAULT_EXPIRY_DAYS", &cfg.ShareDefaultDays, 0, 365)
	integer("TRASH_RETENTION_DAYS", &cfg.TrashRetentionDays, 0, 36500)
	str("LOG_LEVEL", &cfg.LogLevel)
	path("LOG_DIR", &cfg.LogDir)
	str("SERVER_LOG_FILE", &cfg.ServerLogFile)
	str("AGENT_LOG_FILE", &cfg.AgentLogFile)
	integer("AUDIT_RETENTION_DAYS", &cfg.AuditRetentionDays, 0, 36500)
	str("AGENT_MODE", &cfg.AgentMode)
	if value, ok := lookup("AGENT_SOCKET"); ok {
		if strings.TrimSpace(value) == "" {
			cfg.AgentSocket = ""
		} else {
			cfg.AgentSocket = resolvePath(cfg.Dir, strings.TrimSpace(value))
		}
	}
	str("AGENT_TCP_URL", &cfg.AgentTCPURL)
	if value, ok := get("AGENT_TCP_PORT"); ok && firstErr == nil {
		var port int
		parsed, err := parseIntValue("환경변수 AGENT_TCP_PORT", value, 0, 65535)
		if err != nil {
			firstErr = err
		} else {
			port = int(parsed)
			cfg.AgentTCPPort = &port
		}
	}
	path("AGENT_STATE_FILE", &cfg.AgentStateFile)
	path("AGENT_TERMINAL_CWD", &cfg.AgentTerminalCwd)
	integer("AGENT_MAX_TERMINALS", &cfg.AgentMaxTerminals, 0, 500)
	boolean("AGENT_ALLOW_ROOT", &cfg.AgentAllowRoot)
	path("SERVER_SECRET_FILE", &cfg.ServerSecretFile)
	path("AGENT_SECRET_FILE", &cfg.AgentSecretFile)
	return firstErr
}

func readEnvFile(path string) map[string]string {
	values := map[string]string{}
	raw, err := os.ReadFile(path)
	if err != nil {
		return values
	}
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, value, found := strings.Cut(line, "=")
		if !found {
			continue
		}
		value = strings.TrimSpace(value)
		if len(value) >= 2 && value[0] == '"' && value[len(value)-1] == '"' {
			if unquoted, err := strconv.Unquote(value); err == nil {
				value = unquoted
			} else {
				value = strings.Trim(value, "\"")
			}
		} else {
			value = strings.Trim(value, "'")
		}
		values[strings.TrimSpace(key)] = value
	}
	return values
}

// LoadSecrets는 환경변수와 비밀 파일에서 비밀값을 읽는다.
func (cfg *Config) LoadSecrets(lookup func(string) (string, bool)) {
	serverSecrets := readEnvFile(cfg.ServerSecretFile)
	agentSecrets := readEnvFile(cfg.AgentSecretFile)
	pick := func(envName string, files ...map[string]string) string {
		if value, ok := lookup(envName); ok && value != "" {
			return value
		}
		for _, file := range files {
			if value := file[envName]; value != "" {
				return value
			}
		}
		return ""
	}
	cfg.AdminPassword = pick("ADMIN_PASSWORD", serverSecrets)
	cfg.AgentToken = pick("AGENT_TOKEN", agentSecrets, serverSecrets)
	cfg.SecretEncryptionKey = pick("SECRET_ENCRYPTION_KEY", serverSecrets)
}

var adminNamePattern = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`)

func hasControlChars(value string) bool {
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func (cfg *Config) Validate() error {
	if cfg.ServerHost == "" || hasControlChars(cfg.ServerHost) || strings.ContainsAny(cfg.ServerHost, " /") {
		return fmt.Errorf("<server><host> 값이 올바르지 않습니다: %q", cfg.ServerHost)
	}
	if cfg.ServerPort < 0 || cfg.ServerPort > 65535 {
		return fmt.Errorf("<server><port> 값이 올바르지 않습니다: %d (1~65535)", cfg.ServerPort)
	}
	if cfg.DataDir == "" {
		return fmt.Errorf("<server><dataDirectory>가 비어 있습니다")
	}
	if cfg.FilesRoot == "" {
		return fmt.Errorf("<server><filesRoot>가 비어 있습니다")
	}
	if !adminNamePattern.MatchString(cfg.AdminUsername) {
		return fmt.Errorf("<server><adminUsername> 형식이 올바르지 않습니다: %q", cfg.AdminUsername)
	}
	if cfg.SiteName == "" || len([]rune(cfg.SiteName)) > 80 || hasControlChars(cfg.SiteName) {
		return fmt.Errorf("<ui><siteName> 값이 올바르지 않습니다: %q (1~80자, 제어문자 불가)", cfg.SiteName)
	}
	if cfg.DefaultLanguage != "ko" && cfg.DefaultLanguage != "en" {
		return fmt.Errorf("<ui><defaultLanguage> 값이 올바르지 않습니다: %q (ko 또는 en)", cfg.DefaultLanguage)
	}
	switch cfg.DefaultSkin {
	case "dark", "light", "sunset":
	default:
		return fmt.Errorf("<ui><defaultSkin> 값이 올바르지 않습니다: %q (dark, light, sunset 중 하나)", cfg.DefaultSkin)
	}
	switch strings.ToLower(cfg.LogLevel) {
	case "debug", "info", "warn", "warning", "error", "silent":
		cfg.LogLevel = strings.ToLower(cfg.LogLevel)
	default:
		return fmt.Errorf("<logging><level> 값이 올바르지 않습니다: %q (debug, info, warn, error, silent 중 하나)", cfg.LogLevel)
	}
	for name, value := range map[string]string{
		"<logging><serverFile>": cfg.ServerLogFile,
		"<logging><agentFile>":  cfg.AgentLogFile,
	} {
		if value == "" || filepath.Base(value) != value || hasControlChars(value) {
			return fmt.Errorf("%s 값이 올바르지 않습니다: %q (파일 이름만 적으세요)", name, value)
		}
	}
	if cfg.AgentMode != "mock" && cfg.AgentMode != "host" {
		return fmt.Errorf("<agent><mode> 값이 올바르지 않습니다: %q (mock 또는 host)", cfg.AgentMode)
	}
	if cfg.AgentTCPURL != "" && !strings.HasPrefix(cfg.AgentTCPURL, "http://") {
		return fmt.Errorf("<agent><tcpUrl>은 http:// loopback 주소여야 합니다: %q", cfg.AgentTCPURL)
	}
	return nil
}

// Values는 비밀값을 뺀 설정값을 config get/print용으로 돌려준다.
func (cfg *Config) Values() map[string]string {
	boolText := func(v bool) string { return strconv.FormatBool(v) }
	tcpPort := ""
	if cfg.AgentTCPPort != nil {
		tcpPort = strconv.Itoa(*cfg.AgentTCPPort)
	}
	return map[string]string{
		"server.host": cfg.ServerHost, "server.port": strconv.Itoa(cfg.ServerPort),
		"server.dataDirectory": cfg.DataDir, "server.filesRoot": cfg.FilesRoot,
		"server.consoleDirectory": cfg.ConsoleDir, "server.adminUsername": cfg.AdminUsername,
		"server.sessionHours": strconv.Itoa(cfg.SessionHours), "server.seedDemo": boolText(cfg.SeedDemo),
		"server.demoMode": boolText(cfg.DemoMode), "server.demoContainerBind": boolText(cfg.DemoContainerBind),
		"server.bcryptRounds": strconv.Itoa(cfg.BcryptRounds), "server.cookieSecure": boolText(cfg.CookieSecure),
		"server.trustProxy": boolText(cfg.TrustProxy), "server.allowRoot": boolText(cfg.AllowRoot),
		"ui.siteName": cfg.SiteName, "ui.terminalEnabled": boolText(cfg.TerminalEnabled),
		"ui.defaultLanguage": cfg.DefaultLanguage, "ui.defaultSkin": cfg.DefaultSkin,
		"files.maxUploadBytes":         strconv.FormatInt(cfg.MaxUploadBytes, 10),
		"files.uploadQuotaBytes":       strconv.FormatInt(cfg.UploadQuotaBytes, 10),
		"files.unzipMaxBytes":          strconv.FormatInt(cfg.UnzipMaxBytes, 10),
		"files.shareDefaultExpiryDays": strconv.Itoa(cfg.ShareDefaultDays),
		"files.trashRetentionDays":     strconv.Itoa(cfg.TrashRetentionDays),
		"logging.level":                cfg.LogLevel, "logging.directory": cfg.LogDir,
		"logging.serverFile": cfg.ServerLogFile, "logging.agentFile": cfg.AgentLogFile,
		"audit.retentionDays": strconv.Itoa(cfg.AuditRetentionDays),
		"agent.mode":          cfg.AgentMode, "agent.socketPath": cfg.AgentSocket,
		"agent.tcpUrl": cfg.AgentTCPURL, "agent.tcpPort": tcpPort,
		"agent.stateFile": cfg.AgentStateFile, "agent.terminalWorkingDirectory": cfg.AgentTerminalCwd,
		"agent.maxTerminals": strconv.Itoa(cfg.AgentMaxTerminals), "agent.allowRoot": boolText(cfg.AgentAllowRoot),
		"secrets.serverEnvFile": cfg.ServerSecretFile, "secrets.agentEnvFile": cfg.AgentSecretFile,
	}
}
