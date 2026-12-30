// Command sunset-linux-manager is the single-binary SUNSET Linux Manager.
//
//	sunset-linux-manager serve   콘솔+API (비특권 전용 계정으로 실행)
//	sunset-linux-manager agent   특권 에이전트 (호스트 root, 허용목록만)
//	sunset-linux-manager version 버전 출력
//	sunset-linux-manager hash    비밀번호 bcrypt 해시 출력 (인자 또는 stdin)
package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/devsunset/sunset-linux-manager/internal/agent"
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
	fmt.Fprintln(os.Stderr, "사용법: sunset-linux-manager <serve|agent|version|hash>")
	fmt.Fprintln(os.Stderr, "  serve    콘솔+API 실행 (비특권 계정, 환경변수로 설정)")
	fmt.Fprintln(os.Stderr, "  agent    특권 에이전트 실행 (호스트 root, 환경변수로 설정)")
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
