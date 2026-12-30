package server

import (
	"fmt"
	"regexp"
	"strings"
)

// packages/shared/src/index.ts의 권한 매트릭스/이름 검증/셸 허용목록을
// 그대로 옮긴 단일 출처다. 메뉴·라우트·API가 모두 이 표를 쓴다.

var allPermissions = []string{
	"dashboard.read",
	"files.read",
	"files.write",
	"files.share",
	"users.read",
	"users.write",
	"groups.read",
	"groups.write",
	"terminal.use",
	"audit.read",
	"settings.write",
	"accounts.write",
	"services.read",
	"services.write",
	"processes.read",
	"processes.write",
}

var rolePermissions = map[string][]string{
	"admin": allPermissions,
	"operator": {
		"dashboard.read",
		"files.read",
		"files.write",
		"files.share",
		"users.read",
		"groups.read",
		"terminal.use",
		"services.read",
		"processes.read",
	},
	"viewer": {"dashboard.read", "files.read", "users.read", "groups.read"},
}

func permissionsForRole(role string) []string {
	perms := rolePermissions[role]
	out := make([]string, len(perms))
	copy(out, perms)
	return out
}

func hasPermission(role, permission string) bool {
	for _, p := range rolePermissions[role] {
		if p == permission {
			return true
		}
	}
	return false
}

func isRole(value string) bool {
	return value == "admin" || value == "operator" || value == "viewer"
}

var linuxNamePattern = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`)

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

var allowedShells = []string{"/bin/bash", "/bin/sh", "/usr/sbin/nologin", "/bin/false"}

func isAllowedShell(shell string) bool {
	for _, s := range allowedShells {
		if s == shell {
			return true
		}
	}
	return false
}

const (
	terminalDefaultCols = 80
	terminalDefaultRows = 24
	terminalMinCols     = 2
	terminalMaxCols     = 500
	terminalMinRows     = 1
	terminalMaxRows     = 200
)

// clampTerminalSize는 cols/rows를 안전한 범위로 clamp한다. nil이면 기본값.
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
	return clamp(cols, terminalDefaultCols, terminalMinCols, terminalMaxCols),
		clamp(rows, terminalDefaultRows, terminalMinRows, terminalMaxRows)
}

var auditActions = []string{
	"auth.login", "auth.login_failed", "auth.logout", "auth.password_change",
	"auth.totp_setup", "auth.totp_enable", "auth.totp_disable",
	"auth.sessions_revoke", "accounts.create", "accounts.update",
	"accounts.delete", "files.write", "files.mkdir", "files.rename",
	"files.move", "files.copy", "files.delete", "files.upload",
	"files.bulk_delete", "files.bulk_move", "files.bulk_copy", "files.zip",
	"files.unzip", "files.chmod", "trash.restore", "trash.delete",
	"trash.empty", "shares.create", "shares.delete", "shares.download",
	"linux_users.create", "linux_users.update", "linux_users.delete",
	"linux_users.password", "linux_groups.create", "linux_groups.delete",
	"linux_groups.member_add", "linux_groups.member_remove", "terminal.open",
	"terminal.close", "settings.update", "services.start", "services.stop",
	"services.restart", "processes.kill", "audit.export",
}

func hasControlChars(value string) bool {
	for _, ch := range value {
		if ch <= 0x1f || ch == 0x7f {
			return true
		}
	}
	return false
}

// stripControlChars는 감사/표시용 문자열에서 제어문자를 공백으로 바꾼다.
func stripControlChars(value string) string {
	return strings.Map(func(ch rune) rune {
		if ch <= 0x1f || ch == 0x7f {
			return ' '
		}
		return ch
	}, value)
}

const bcryptMaxPasswordBytes = 72

// validatePassword는 통과하면 "", 실패하면 사유를 돌려준다.
// 개행 주입(chpasswd 두 줄 입력)과 bcrypt 72바이트 절단을 차단한다.
func validatePassword(password string, minLength int) string {
	if len([]rune(password)) < minLength {
		return fmt.Sprintf("비밀번호는 %d자 이상이어야 합니다.", minLength)
	}
	if hasControlChars(password) {
		return "비밀번호에 개행 등 제어문자를 사용할 수 없습니다."
	}
	if len(password) > bcryptMaxPasswordBytes {
		return fmt.Sprintf("비밀번호는 UTF-8 기준 %d바이트 이하여야 합니다.", bcryptMaxPasswordBytes)
	}
	return ""
}

var serviceUnitPattern = regexp.MustCompile(
	`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,100}(?:@[A-Za-z0-9][A-Za-z0-9_.:-]{0,63})?(?:\.(?:service|socket|timer|target|mount|path))?$`)

// validateServiceUnit은 systemd 유닛 이름을 엄격히 검증한다.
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
