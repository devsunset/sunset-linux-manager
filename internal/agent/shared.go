// Package agent는 SUNSET Linux Manager의 특권 에이전트다.
//
// Unix 소켓 + x-agent-token 헤더 인증으로 허용목록 작업만 수행한다:
// 리눅스 사용자/그룹 관리, systemd 서비스, 프로세스, 웹 터미널 PTY.
// 임의 명령 실행 API는 존재하지 않으며, 외부 명령은 허용목록 절대경로를
// 인자 배열로만 실행한다(sh -c 금지). Node판 apps/agent와 동작·보안 규칙이
// 동등하도록 재작성했다.
package agent

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

// linuxNamePattern은 리눅스 사용자/그룹 이름 규칙이다.
// 명령 주입 문자열(`; rm -rf`, `$(...)`, 공백, 슬래시 등)은 전부 걸린다.
var linuxNamePattern = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`)

// reservedNames는 시스템 계정 등 절대 만들거나 건드릴 수 없는 예약 이름이다.
var reservedNames = map[string]bool{
	"root": true, "daemon": true, "bin": true, "sys": true, "sync": true,
	"games": true, "man": true, "lp": true, "mail": true, "news": true,
	"uucp": true, "proxy": true, "www-data": true, "backup": true,
	"list": true, "irc": true, "gnats": true, "nobody": true,
	"systemd": true, "systemd-network": true, "systemd-resolve": true,
	"systemd-timesync": true, "messagebus": true, "sshd": true,
	"postgres": true, "mysql": true, "redis": true, "docker": true,
	"adm": true, "sudo": true, "wheel": true, "shadow": true, "tty": true,
	"disk": true, "kmem": true, "dialout": true, "cdrom": true,
	"floppy": true, "tape": true, "video": true, "plugdev": true,
	"staff": true, "nogroup": true, "admin": true, "operator": true,
	"viewer": true,
}

func isReservedName(name string) bool {
	return reservedNames[name] || strings.HasPrefix(name, "systemd-")
}

// validateLinuxName은 통과하면 "", 실패하면 사람이 읽을 사유를 돌려준다.
func validateLinuxName(name string) string {
	if name == "" {
		return "이름을 입력해 주세요."
	}
	if !linuxNamePattern.MatchString(name) {
		return "이름은 소문자·숫자·_·- 만 사용할 수 있고, 소문자나 _ 로 시작해야 하며 32자 이하여야 합니다."
	}
	if isReservedName(name) {
		return "시스템 예약 이름은 사용할 수 없습니다."
	}
	return ""
}

// allowedShells는 로그인 셸 허용목록이다.
var allowedShells = map[string]bool{
	"/bin/bash":         true,
	"/bin/sh":           true,
	"/usr/sbin/nologin": true,
	"/bin/false":        true,
}

func isAllowedShell(shell string) bool { return allowedShells[shell] }

// homeDirFor는 홈 디렉터리 고정 패턴이다.
func homeDirFor(username string) string { return "/home/" + username }

// hasControlChars는 제어문자(C0 + DEL) 포함 여부다.
// 개행 주입(chpasswd 두 줄 입력 등) 차단의 기본 검사다.
func hasControlChars(value string) bool {
	for _, r := range value {
		if r <= 0x1f || r == 0x7f {
			return true
		}
	}
	return false
}

// bcryptMaxPasswordBytes: bcrypt는 72바이트까지만 반영하므로 그 이상은
// 조용히 잘리지 않게 거부한다.
const bcryptMaxPasswordBytes = 72

// validatePassword는 비밀번호 정책이다. 통과하면 "", 실패하면 사유를 돌려준다.
//   - 제어문자(개행/CR/NUL 등) 거부: chpasswd stdin 두 줄 주입으로 root
//     비밀번호를 바꾸는 공격을 원천 차단한다.
//   - UTF-8 72바이트 초과 거부(bcrypt 절단으로 인한 동등 비밀번호 방지).
//
// 길이 검사는 Node판과 동일하게 문자 수(코드 포인트) 기준이다.
func validatePassword(password string) string {
	const minLength = 8
	if utf8.RuneCountInString(password) < minLength {
		return "비밀번호는 8자 이상이어야 합니다."
	}
	if hasControlChars(password) {
		return "비밀번호에 개행 등 제어문자를 사용할 수 없습니다."
	}
	if len(password) > bcryptMaxPasswordBytes {
		return "비밀번호는 UTF-8 기준 72바이트 이하여야 합니다."
	}
	return ""
}

// serviceUnitPattern은 systemd 유닛 이름 엄격 검증이다. 슬래시/공백/선행
// 대시(옵션 주입)/제어문자를 막고 템플릿 유닛(foo@bar.service)만 추가로 허용한다.
var serviceUnitPattern = regexp.MustCompile(
	`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,100}(?:@[A-Za-z0-9][A-Za-z0-9_.:-]{0,63})?(?:\.(?:service|socket|timer|target|mount|path))?$`)

// validateServiceUnit은 통과하면 "", 실패하면 사유를 돌려준다.
func validateServiceUnit(unit string) string {
	if unit == "" || len(unit) > 180 {
		return "서비스 이름이 올바르지 않습니다."
	}
	if hasControlChars(unit) || strings.Contains(unit, "/") || strings.Contains(unit, "..") {
		return "서비스 이름이 올바르지 않습니다."
	}
	if !serviceUnitPattern.MatchString(unit) {
		return "서비스 이름이 올바르지 않습니다."
	}
	return ""
}

// clampTerminalSize는 cols/rows를 안전한 범위로 clamp한다. 값이 없으면 기본값.
func clampTerminalSize(cols, rows *int) (int, int) {
	clamp := func(value *int, fallback, min, max int) int {
		if value == nil {
			return fallback
		}
		if *value < min {
			return min
		}
		if *value > max {
			return max
		}
		return *value
	}
	return clamp(cols, 80, 2, 500), clamp(rows, 24, 1, 200)
}
