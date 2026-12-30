// Command sunset-linux-manager is the single-binary SUNSET Linux Manager.
//
//	sunset-linux-manager serve   콘솔+API (비특권 전용 계정으로 실행)
//	sunset-linux-manager agent   특권 에이전트 (호스트 root, 허용목록만)
//	sunset-linux-manager version 버전 출력
//	sunset-linux-manager hash    비밀번호 bcrypt 해시 출력 (인자 또는 stdin)
//	sunset-linux-manager config  config.xml 생성·검사·조회·변경
package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"sort"
	"strings"
	"syscall"

	"github.com/devsunset/sunset-linux-manager/internal/agent"
	"github.com/devsunset/sunset-linux-manager/internal/appconfig"
	"github.com/devsunset/sunset-linux-manager/internal/consoleassets"
	"github.com/devsunset/sunset-linux-manager/internal/server"
	"golang.org/x/crypto/bcrypt"
)

// Version is set at build time with -ldflags "-X main.Version=...".
var Version = "dev"

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var err error
	switch os.Args[1] {
	case "serve":
		err = server.Run(ctx, os.Args[2:], consoleassets.FS(), Version)
	case "agent":
		err = agent.Run(ctx, os.Args[2:], Version)
	case "version", "--version", "-v":
		fmt.Println("sunset-linux-manager", Version)
	case "hash":
		err = hashPassword(os.Args[2:])
	case "config":
		err = runConfig(os.Args[2:])
	case "help", "--help", "-h":
		usage()
	default:
		fmt.Fprintf(os.Stderr, "알 수 없는 명령입니다: %s\n", os.Args[1])
		usage()
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "오류:", err)
		os.Exit(1)
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, "사용법: sunset-linux-manager <serve|agent|config|version|hash>")
	fmt.Fprintln(os.Stderr, "  serve    콘솔+API 실행 (비특권 계정, config.xml 참조)")
	fmt.Fprintln(os.Stderr, "  agent    특권 에이전트 실행 (호스트 root, config.xml 참조)")
	fmt.Fprintln(os.Stderr, "  config   config.xml 생성·검사·조회·변경 (init|check|get|set|print)")
	fmt.Fprintln(os.Stderr, "  version  버전 출력")
	fmt.Fprintln(os.Stderr, "  hash     비밀번호 bcrypt 해시 출력")
}

func hashPassword(args []string) error {
	var password string
	if len(args) > 0 {
		password = args[0]
	} else {
		raw, err := io.ReadAll(os.Stdin)
		if err != nil {
			return err
		}
		password = strings.TrimRight(string(raw), "\r\n")
	}
	if password == "" {
		return fmt.Errorf("비밀번호가 비어 있습니다")
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(password), 12)
	if err != nil {
		return err
	}
	fmt.Println(string(hash))
	return nil
}

// runConfig는 config.xml 관리 명령이다.
//
//	config init  [--config PATH] [--port N] [--agent-mode mock|host] [--demo]
//	             [--import-env FILE]...   없을 때만 생성(기존 파일 보존)
//	config check [--config PATH]          형식·값 검증
//	config get   [--config PATH] KEY      최종값 출력(환경변수 반영, 비밀값 제외)
//	config set   [--config PATH] KEY VALUE 값 변경(주석 보존, 검증 후 교체)
//	config print [--config PATH]          최종 설정 전체 출력(비밀값 제외)
func runConfig(args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("사용법: config <init|check|get|set|print> [--config config.xml]")
	}
	action := args[0]
	rest := args[1:]
	var configPath string
	var positional []string
	opts := appconfig.InitOptions{}
	for i := 0; i < len(rest); i++ {
		arg := rest[i]
		next := func() (string, error) {
			if i+1 >= len(rest) {
				return "", fmt.Errorf("%s 값이 필요합니다", arg)
			}
			i++
			return rest[i], nil
		}
		switch {
		case arg == "--config":
			value, err := next()
			if err != nil {
				return err
			}
			configPath = value
		case strings.HasPrefix(arg, "--config="):
			configPath = strings.TrimPrefix(arg, "--config=")
		case arg == "--port":
			value, err := next()
			if err != nil {
				return err
			}
			port, err := parsePortFlag(value)
			if err != nil {
				return err
			}
			opts.Port = port
		case strings.HasPrefix(arg, "--port="):
			port, err := parsePortFlag(strings.TrimPrefix(arg, "--port="))
			if err != nil {
				return err
			}
			opts.Port = port
		case arg == "--agent-mode":
			value, err := next()
			if err != nil {
				return err
			}
			opts.AgentMode = value
		case strings.HasPrefix(arg, "--agent-mode="):
			opts.AgentMode = strings.TrimPrefix(arg, "--agent-mode=")
		case arg == "--demo":
			opts.Demo = true
		case arg == "--import-env":
			value, err := next()
			if err != nil {
				return err
			}
			opts.ImportEnvFiles = append(opts.ImportEnvFiles, value)
		case strings.HasPrefix(arg, "--import-env="):
			opts.ImportEnvFiles = append(opts.ImportEnvFiles, strings.TrimPrefix(arg, "--import-env="))
		case strings.HasPrefix(arg, "--"):
			return fmt.Errorf("알 수 없는 config 옵션입니다: %s", arg)
		default:
			positional = append(positional, arg)
		}
	}
	if configPath == "" {
		if value := os.Getenv("CONFIG_FILE"); value != "" {
			configPath = value
		} else {
			configPath = "config.xml"
		}
	}
	switch action {
	case "init":
		if opts.AgentMode != "" && opts.AgentMode != "mock" && opts.AgentMode != "host" {
			return fmt.Errorf("--agent-mode 값이 올바르지 않습니다: %q (mock 또는 host)", opts.AgentMode)
		}
		created, err := appconfig.InitFile(configPath, opts)
		if err != nil {
			return err
		}
		if created {
			fmt.Println("config.xml을 만들었습니다:", configPath)
		} else {
			fmt.Println("기존 config.xml을 보존했습니다:", configPath)
		}
		return nil
	case "check":
		cfg, err := appconfig.Load(configPath, os.LookupEnv)
		if err != nil {
			return err
		}
		fmt.Printf("설정이 올바릅니다: %s (포트 %d)\n", cfg.Path, cfg.ServerPort)
		return nil
	case "get":
		if len(positional) != 1 {
			return fmt.Errorf("사용법: config get [--config config.xml] KEY (예: server.port)")
		}
		cfg, err := appconfig.Load(configPath, os.LookupEnv)
		if err != nil {
			return err
		}
		value, ok := cfg.Values()[positional[0]]
		if !ok {
			return fmt.Errorf("알 수 없는 설정 항목입니다: %q (예: server.port)", positional[0])
		}
		fmt.Println(value)
		return nil
	case "set":
		if len(positional) != 2 {
			return fmt.Errorf("사용법: config set [--config config.xml] KEY VALUE (예: server.port 8282)")
		}
		if err := appconfig.SetValue(configPath, positional[0], positional[1]); err != nil {
			return err
		}
		fmt.Printf("%s = %s 로 바꿨습니다. 재기동하면 반영됩니다.\n", positional[0], positional[1])
		return nil
	case "print":
		cfg, err := appconfig.Load(configPath, os.LookupEnv)
		if err != nil {
			return err
		}
		values := cfg.Values()
		keys := make([]string, 0, len(values))
		for key := range values {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		fmt.Println("config:", cfg.Path)
		for _, key := range keys {
			fmt.Printf("%s=%s\n", key, values[key])
		}
		return nil
	default:
		return fmt.Errorf("알 수 없는 config 명령입니다: %s (init|check|get|set|print)", action)
	}
}

func parsePortFlag(value string) (int, error) {
	port := 0
	for _, r := range value {
		if r < '0' || r > '9' {
			return 0, fmt.Errorf("--port 값이 올바르지 않습니다: %q (1~65535)", value)
		}
		port = port*10 + int(r-'0')
	}
	if port < 1 || port > 65535 {
		return 0, fmt.Errorf("--port 값이 올바르지 않습니다: %q (1~65535)", value)
	}
	return port, nil
}
