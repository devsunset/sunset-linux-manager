package server

import (
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"
)

// Node판 auth.ts + routes-auth.ts: 세션 쿠키, 권한 게이트, 로그인/공유 제한,
// 계정 관리, TOTP, 세션 목록.

const sessionCookie = "slm_session"

// 계정이 없을 때도 bcrypt 비교를 수행해 계정 존재 여부를 타이밍으로
// 알아낼 수 없게 한다. 임의 문자열의 rounds=10 해시다.
const dummyPasswordHash = "$2b$10$/fjU.jtmzA6hp3j2/W.V2uc7/3rAEWJssv5cruCprpdZMX5AeIKz2"

func publicUser(account *accountRow) map[string]any {
	return map[string]any{
		"id":            account.id,
		"username":      account.username,
		"displayName":   account.displayName,
		"role":          account.role,
		"linuxUsername": nullString(account.linuxUsername),
		"permissions":   permissionsForRole(account.role),
		"totpEnabled":   account.totpEnabled == 1,
	}
}

func (a *app) sessionHours() int {
	if stored, ok := a.db.getSetting("sessionHours"); ok {
		if hours, err := strconv.Atoi(stored); err == nil && hours >= 1 && hours <= 24*30 {
			return hours
		}
	}
	return a.cfg.sessionHours
}

// shouldUseSecureCookie: HTTPS 요청이면 Secure 쿠키를 붙인다. COOKIE_SECURE=true면 강제.
func (a *app) shouldUseSecureCookie(r *http.Request) bool {
	return a.cfg.cookieSecure || a.isHTTPS(r)
}

func (a *app) createSession(w http.ResponseWriter, r *http.Request, account *accountRow) error {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return err
	}
	token := base64.RawURLEncoding.EncodeToString(raw)
	hours := a.sessionHours()
	now := time.Now()
	expires := now.Add(time.Duration(hours) * time.Hour)
	userAgent := truncateRunes(stripControlChars(r.Header.Get("user-agent")), 256)
	if _, err := a.db.raw.Exec(
		`INSERT INTO sessions (token_hash, account_id, expires_at, created_at, id, user_agent, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
		hashToken(token), account.id, formatISO(expires), formatISO(now), newUUID(), userAgent, a.clientIP(r),
	); err != nil {
		return err
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookie,
		Value:    token,
		Path:     "/",
		MaxAge:   hours * 3600,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   a.shouldUseSecureCookie(r),
	})
	return nil
}

func (a *app) destroySession(w http.ResponseWriter, r *http.Request) {
	if cookie, err := r.Cookie(sessionCookie); err == nil && cookie.Value != "" {
		_, _ = a.db.raw.Exec("DELETE FROM sessions WHERE token_hash = ?", hashToken(cookie.Value))
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookie,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		Expires:  time.Unix(0, 0),
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})
}

func currentTokenHash(r *http.Request) string {
	cookie, err := r.Cookie(sessionCookie)
	if err != nil || cookie.Value == "" {
		return ""
	}
	return hashToken(cookie.Value)
}

// invalidateSessions는 계정 세션을 무효화한다. keepTokenHash가 있으면 그 세션만 남긴다.
func (a *app) invalidateSessions(accountID int64, keepTokenHash string) {
	if keepTokenHash != "" {
		_, _ = a.db.raw.Exec(
			"DELETE FROM sessions WHERE account_id = ? AND token_hash != ?", accountID, keepTokenHash)
	} else {
		_, _ = a.db.raw.Exec("DELETE FROM sessions WHERE account_id = ?", accountID)
	}
}

// applySessionHoursToExisting은 sessionHours 변경을 기존 세션 만료에 반영한다.
func (a *app) applySessionHoursToExisting(hours int) {
	rows, err := a.db.raw.Query("SELECT token_hash, created_at FROM sessions")
	if err != nil {
		return
	}
	type sessionExpiry struct {
		tokenHash string
		createdAt string
	}
	var sessions []sessionExpiry
	for rows.Next() {
		var row sessionExpiry
		if err := rows.Scan(&row.tokenHash, &row.createdAt); err == nil {
			sessions = append(sessions, row)
		}
	}
	rows.Close()
	now := time.Now()
	for _, row := range sessions {
		created, err := time.Parse("2006-01-02T15:04:05.000Z", row.createdAt)
		if err != nil {
			created, err = time.Parse(time.RFC3339, row.createdAt)
			if err != nil {
				continue
			}
		}
		expires := created.Add(time.Duration(hours) * time.Hour)
		if !expires.After(now) {
			_, _ = a.db.raw.Exec("DELETE FROM sessions WHERE token_hash = ?", row.tokenHash)
		} else {
			_, _ = a.db.raw.Exec("UPDATE sessions SET expires_at = ? WHERE token_hash = ?",
				formatISO(expires), row.tokenHash)
		}
	}
}

func (a *app) currentAccount(r *http.Request) *accountRow {
	cookie, err := r.Cookie(sessionCookie)
	if err != nil || cookie.Value == "" {
		return nil
	}
	row, err := scanAccount(a.db.raw.QueryRow(
		`SELECT `+prefixedAccountColumns("a")+` FROM sessions s JOIN accounts a ON a.id = s.account_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
		hashToken(cookie.Value), nowISO()))
	if err != nil {
		return nil
	}
	return row
}

func prefixedAccountColumns(prefix string) string {
	columns := strings.Split(accountColumns, ", ")
	for i, column := range columns {
		columns[i] = prefix + "." + column
	}
	return strings.Join(columns, ", ")
}

func (a *app) requireAuth(next handlerFunc) handlerFunc {
	return func(w http.ResponseWriter, r *http.Request, _ *accountRow, params map[string]string) error {
		account := a.currentAccount(r)
		if account == nil {
			return unauthorized("")
		}
		return next(w, r, account, params)
	}
}

func (a *app) requirePerm(permission string, next handlerFunc) handlerFunc {
	return func(w http.ResponseWriter, r *http.Request, _ *accountRow, params map[string]string) error {
		account := a.currentAccount(r)
		if account == nil {
			return unauthorized("")
		}
		if !hasPermission(account.role, permission) {
			return forbidden("")
		}
		return next(w, r, account, params)
	}
}

// ---- 로그인/공유 시도 제한 ----

type rateLimiter struct {
	mu         sync.Mutex
	failures   map[string][]time.Time
	window     time.Duration
	maxEntries int
}

func newRateLimiter() *rateLimiter {
	return &rateLimiter{failures: map[string][]time.Time{}, window: 10 * time.Minute, maxEntries: 10_000}
}

func (l *rateLimiter) pruneLocked(key string, now time.Time) []time.Time {
	list := l.failures[key]
	kept := list[:0]
	for _, at := range list {
		if now.Sub(at) < l.window {
			kept = append(kept, at)
		}
	}
	if len(kept) == 0 {
		delete(l.failures, key)
	} else {
		l.failures[key] = kept
	}
	return kept
}

func (l *rateLimiter) recordLocked(key string, now time.Time) {
	list := l.pruneLocked(key, now)
	l.failures[key] = append(list, now)
	for len(l.failures) > l.maxEntries {
		for oldest := range l.failures {
			delete(l.failures, oldest)
			break
		}
	}
}

// loginRateLimiter: 계정+IP 10회, 계정 30회, IP 100회 (10분 창).
type loginRateLimiter struct{ *rateLimiter }

func newLoginRateLimiter() *loginRateLimiter { return &loginRateLimiter{newRateLimiter()} }

func (l *loginRateLimiter) keys(username, ip string) []struct {
	key   string
	limit int
} {
	user := truncateRunes(strings.ToLower(username), 64)
	return []struct {
		key   string
		limit int
	}{
		{"u:" + user + "|" + ip, 10},
		{"a:" + user, 30},
		{"i:" + ip, 100},
	}
}

func (l *loginRateLimiter) isBlocked(username, ip string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	for _, entry := range l.keys(username, ip) {
		if len(l.pruneLocked(entry.key, now)) >= entry.limit {
			return true
		}
	}
	return false
}

func (l *loginRateLimiter) recordFailure(username, ip string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	for _, entry := range l.keys(username, ip) {
		l.recordLocked(entry.key, now)
	}
}

func (l *loginRateLimiter) clear(username, ip string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	user := truncateRunes(strings.ToLower(username), 64)
	delete(l.failures, "u:"+user+"|"+ip)
	delete(l.failures, "a:"+user)
	// IP 단위 기록은 다른 계정 공격 흔적일 수 있어 유지한다.
}

// shareRateLimiter: 토큰+IP 기준 10분 내 10회.
type shareRateLimiter struct{ *rateLimiter }

func newShareRateLimiter() *shareRateLimiter { return &shareRateLimiter{newRateLimiter()} }

func (l *shareRateLimiter) isBlocked(tokenHash, ip string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.pruneLocked(tokenHash+"|"+ip, time.Now())) >= 10
}

func (l *shareRateLimiter) recordFailure(tokenHash, ip string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.recordLocked(tokenHash+"|"+ip, time.Now())
}

func (l *shareRateLimiter) clear(tokenHash, ip string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.failures, tokenHash+"|"+ip)
}

// ---- 설정 뷰/쿼터 ----

func (a *app) settingsView() map[string]any {
	quotaMb := int64(0)
	if stored, ok := a.db.getSetting("uploadQuotaMb"); ok {
		if parsed, err := strconv.ParseInt(stored, 10, 64); err == nil {
			quotaMb = parsed
		} else {
			quotaMb = (a.cfg.uploadQuotaBytes + 512*1024) / (1024 * 1024)
		}
	} else {
		quotaMb = (a.cfg.uploadQuotaBytes + 512*1024) / (1024 * 1024)
	}
	terminalEnabled, _ := a.db.getSetting("terminalEnabled")
	siteName, ok := a.db.getSetting("siteName")
	if !ok || siteName == "" {
		siteName = a.cfg.siteName
	}
	if siteName == "" {
		siteName = "SUNSET Linux Manager"
	}
	sessionHours := a.cfg.sessionHours
	if stored, ok := a.db.getSetting("sessionHours"); ok {
		if parsed, err := strconv.Atoi(stored); err == nil {
			sessionHours = parsed
		}
	}
	return map[string]any{
		"terminalEnabled": terminalEnabled != "0",
		"siteName":        siteName,
		"sessionHours":    sessionHours,
		"uploadQuotaMb":   quotaMb,
	}
}

// uploadQuotaBytes는 계정 파일 쿼터다. 설정 화면 값이 있으면 우선, 0이면 무제한.
func (a *app) uploadQuotaBytes() int64 {
	if stored, ok := a.db.getSetting("uploadQuotaMb"); ok {
		if parsed, err := strconv.ParseInt(stored, 10, 64); err == nil {
			if parsed < 0 {
				parsed = 0
			}
			return parsed * 1024 * 1024
		}
	}
	return a.cfg.uploadQuotaBytes
}

func bcryptCompare(password, hash string) bool {
	if len(password) > bcryptMaxPasswordBytes {
		return false
	}
	return bcrypt.CompareHashAndPassword([]byte(hash), []byte(password)) == nil
}

func (a *app) bcryptHash(password string) (string, error) {
	hash, err := bcrypt.GenerateFromPassword([]byte(password), a.cfg.bcryptRounds)
	return string(hash), err
}

// validatePasswordField는 zod passwordField와 같은 검증을 한다.
func validatePasswordField(password string, minLength int) error {
	if len([]rune(password)) > 256 || validatePassword(password, minLength) != "" {
		return badRequest("비밀번호 정책에 맞지 않습니다(8자 이상, 제어문자 불가, UTF-8 72바이트 이하).")
	}
	return nil
}

// ---- 인증 라우트 ----

func (a *app) handleAuthConfig(w http.ResponseWriter, r *http.Request, _ *accountRow, _ map[string]string) error {
	writeJSON(w, 200, map[string]any{
		"demoMode":        a.cfg.demoMode,
		"siteName":        a.settingsView()["siteName"],
		"terminalEnabled": a.settingsView()["terminalEnabled"],
		"defaultLanguage": a.cfg.defaultLanguage,
		"defaultSkin":     a.cfg.defaultSkin,
	})
	return nil
}

func (a *app) handleLogin(w http.ResponseWriter, r *http.Request, _ *accountRow, _ map[string]string) error {
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
		Totp     string `json:"totp"`
	}
	if _, err := decodeBody(r, &body); err != nil {
		return err
	}
	if len([]rune(body.Username)) < 1 || len([]rune(body.Username)) > 64 ||
		len([]rune(body.Password)) < 1 || len([]rune(body.Password)) > 256 ||
		len([]rune(body.Totp)) > 32 {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	ip := a.clientIP(r)
	if a.loginLimiter.isBlocked(body.Username, ip) {
		return &apiError{status: 429, code: "TOO_MANY_ATTEMPTS",
			message: "로그인 시도가 너무 많습니다. 10분 후 다시 시도해 주세요."}
	}
	account, err := scanAccount(a.db.raw.QueryRow(
		"SELECT "+accountColumns+" FROM accounts WHERE username = ?", body.Username))
	hash := dummyPasswordHash
	if err == nil {
		hash = account.passwordHash
	}
	ok := bcryptCompare(body.Password, hash)
	if err != nil || !ok {
		a.loginLimiter.recordFailure(body.Username, ip)
		a.db.audit(body.Username, "auth.login_failed", body.Username, "", ip)
		return unauthorized("계정 이름 또는 비밀번호가 올바르지 않습니다.")
	}

	if account.totpEnabled == 1 {
		if body.Totp == "" {
			// 비밀번호가 맞은 뒤에만 2FA 필요 사실을 알린다.
			return &apiError{status: 401, code: "TOTP_REQUIRED",
				message: "인증 앱의 6자리 코드를 입력해 주세요."}
		}
		secret := ""
		if account.totpSecret.Valid {
			decrypted, err := decryptSecret(account.totpSecret.String, a.cfg.secretEncryptionKey)
			if err != nil {
				return err
			}
			secret = decrypted
		}
		totpOK := secret != "" && verifyTotp(secret, body.Totp, time.Now())
		recoveryOK := false
		if !totpOK {
			var id int64
			err := a.db.raw.QueryRow(
				"SELECT id FROM totp_recovery_codes WHERE account_id = ? AND code_hash = ? AND used_at IS NULL",
				account.id, hashRecoveryCode(body.Totp)).Scan(&id)
			if err == nil {
				_, _ = a.db.raw.Exec("UPDATE totp_recovery_codes SET used_at = ? WHERE id = ?", nowISO(), id)
				recoveryOK = true
			}
		}
		if !totpOK && !recoveryOK {
			a.loginLimiter.recordFailure(body.Username, ip)
			a.db.audit(body.Username, "auth.login_failed", body.Username, "totp", ip)
			return &apiError{status: 401, code: "TOTP_INVALID", message: "인증 코드가 올바르지 않습니다."}
		}
	}

	a.loginLimiter.clear(body.Username, ip)
	if err := a.createSession(w, r, account); err != nil {
		return err
	}
	a.auditLog(r, account, "auth.login", account.username, "")
	writeJSON(w, 200, map[string]any{"user": publicUser(account)})
	return nil
}

func (a *app) handleLogout(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	a.auditLog(r, account, "auth.logout", account.username, "")
	a.destroySession(w, r)
	writeJSON(w, 200, map[string]any{"ok": true})
	return nil
}

func (a *app) handleMe(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	health := a.agent.health(r.Context())
	mode, ok := "unknown", false
	if health != nil {
		mode, ok = health.Mode, health.OK
	}
	writeJSON(w, 200, map[string]any{
		"user":     publicUser(account),
		"agent":    map[string]any{"mode": mode, "ok": ok},
		"settings": a.settingsView(),
		"demoMode": a.cfg.demoMode,
	})
	return nil
}

// invalidateAccountAccess는 비밀번호 변경/계정 삭제 시 공유와 터미널까지 무효화한다.
func (a *app) invalidateAccountAccess(account *accountRow, keepTokenHash string) {
	a.invalidateSessions(account.id, keepTokenHash)
	_, _ = a.db.raw.Exec("DELETE FROM shares WHERE owner = ?", account.username)
	a.closeTerminalsForAccount(account.id)
}

func (a *app) handlePasswordChange(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	var body struct {
		CurrentPassword string `json:"currentPassword"`
		NewPassword     string `json:"newPassword"`
	}
	if _, err := decodeBody(r, &body); err != nil {
		return err
	}
	if len([]rune(body.CurrentPassword)) < 1 || len([]rune(body.CurrentPassword)) > 256 {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	if err := validatePasswordField(body.NewPassword, 8); err != nil {
		return err
	}
	if !bcryptCompare(body.CurrentPassword, account.passwordHash) {
		return badRequest("현재 비밀번호가 올바르지 않습니다.")
	}
	hash, err := a.bcryptHash(body.NewPassword)
	if err != nil {
		return err
	}
	if _, err := a.db.raw.Exec("UPDATE accounts SET password_hash = ? WHERE id = ?", hash, account.id); err != nil {
		return err
	}
	// 현재 세션만 남기고 다른 세션·공유·터미널을 무효화한다.
	a.invalidateAccountAccess(account, currentTokenHash(r))
	a.auditLog(r, account, "auth.password_change", account.username, "")
	writeJSON(w, 200, map[string]any{"ok": true})
	return nil
}

func (a *app) handleSessions(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	current := currentTokenHash(r)
	rows, err := a.db.raw.Query(
		`SELECT token_hash, account_id, expires_at, created_at, id, user_agent, ip
         FROM sessions WHERE account_id = ? AND expires_at > ?
         ORDER BY created_at DESC`, account.id, nowISO())
	if err != nil {
		return err
	}
	defer rows.Close()
	items := []map[string]any{}
	for rows.Next() {
		var row sessionRow
		if err := rows.Scan(&row.tokenHash, &row.accountID, &row.expiresAt, &row.createdAt,
			&row.id, &row.userAgent, &row.ip); err != nil {
			return err
		}
		items = append(items, map[string]any{
			"id":        nullString(row.id),
			"createdAt": row.createdAt,
			"expiresAt": row.expiresAt,
			"userAgent": row.userAgent,
			"ip":        row.ip,
			"current":   row.tokenHash == current,
		})
	}
	if err := rows.Err(); err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{"items": items})
	return nil
}

func (a *app) handleSessionsRevokeOthers(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	a.invalidateSessions(account.id, currentTokenHash(r))
	a.auditLog(r, account, "auth.sessions_revoke", account.username, "others")
	writeJSON(w, 200, map[string]any{"ok": true})
	return nil
}

// ---- 2FA TOTP ----

func (a *app) handleTotpSetup(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	if account.totpEnabled == 1 {
		return conflict("이미 2단계 인증이 켜져 있습니다. 먼저 끈 뒤 다시 설정해 주세요.")
	}
	secret := generateTotpSecret()
	encrypted, err := encryptSecret(secret, a.cfg.secretEncryptionKey)
	if err != nil {
		return err
	}
	if _, err := a.db.raw.Exec(
		"UPDATE accounts SET totp_pending_secret = ? WHERE id = ?", encrypted, account.id); err != nil {
		return err
	}
	a.auditLog(r, account, "auth.totp_setup", account.username, "")
	writeJSON(w, 200, map[string]any{
		"secret":     secret,
		"otpauthUrl": otpauthURL(secret, account.username),
	})
	return nil
}

func (a *app) handleTotpEnable(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	var body struct {
		Code string `json:"code"`
	}
	if _, err := decodeBody(r, &body); err != nil {
		return err
	}
	if len([]rune(body.Code)) < 1 || len([]rune(body.Code)) > 32 {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	if account.totpEnabled == 1 {
		return conflict("이미 2단계 인증이 켜져 있습니다.")
	}
	if !account.totpPendingSecret.Valid || account.totpPendingSecret.String == "" {
		return badRequest("먼저 2단계 인증 설정을 시작해 주세요.")
	}
	secret, err := decryptSecret(account.totpPendingSecret.String, a.cfg.secretEncryptionKey)
	if err != nil {
		return err
	}
	if !verifyTotp(secret, body.Code, time.Now()) {
		return badRequest("인증 코드가 올바르지 않습니다. 인증 앱의 현재 코드를 입력해 주세요.")
	}
	recoveryCodes := generateRecoveryCodes(8)
	now := nowISO()
	encrypted, err := encryptSecret(secret, a.cfg.secretEncryptionKey)
	if err != nil {
		return err
	}
	tx, err := a.db.raw.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(
		"UPDATE accounts SET totp_secret = ?, totp_pending_secret = NULL, totp_enabled = 1 WHERE id = ?",
		encrypted, account.id); err != nil {
		return err
	}
	if _, err := tx.Exec("DELETE FROM totp_recovery_codes WHERE account_id = ?", account.id); err != nil {
		return err
	}
	for _, code := range recoveryCodes {
		if _, err := tx.Exec(
			"INSERT INTO totp_recovery_codes (account_id, code_hash, used_at, created_at) VALUES (?, ?, NULL, ?)",
			account.id, hashRecoveryCode(code), now); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	a.auditLog(r, account, "auth.totp_enable", account.username, "")
	// 복구코드는 이 응답에서 한 번만 보여준다. 해시만 저장한다.
	writeJSON(w, 200, map[string]any{"ok": true, "recoveryCodes": recoveryCodes})
	return nil
}

func (a *app) handleTotpDisable(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	var body struct {
		Password string `json:"password"`
		Code     string `json:"code"`
	}
	if _, err := decodeBody(r, &body); err != nil {
		return err
	}
	if len([]rune(body.Password)) < 1 || len([]rune(body.Password)) > 256 ||
		len([]rune(body.Code)) < 1 || len([]rune(body.Code)) > 32 {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	if account.totpEnabled != 1 {
		return badRequest("2단계 인증이 켜져 있지 않습니다.")
	}
	if !bcryptCompare(body.Password, account.passwordHash) {
		return badRequest("비밀번호가 올바르지 않습니다.")
	}
	secret := ""
	if account.totpSecret.Valid {
		decrypted, err := decryptSecret(account.totpSecret.String, a.cfg.secretEncryptionKey)
		if err != nil {
			return err
		}
		secret = decrypted
	}
	codeOK := secret != "" && verifyTotp(secret, body.Code, time.Now())
	if !codeOK {
		var id int64
		err := a.db.raw.QueryRow(
			"SELECT id FROM totp_recovery_codes WHERE account_id = ? AND code_hash = ? AND used_at IS NULL",
			account.id, hashRecoveryCode(body.Code)).Scan(&id)
		codeOK = err == nil
	}
	if !codeOK {
		return badRequest("인증 코드가 올바르지 않습니다.")
	}
	if _, err := a.db.raw.Exec(
		"UPDATE accounts SET totp_secret = NULL, totp_pending_secret = NULL, totp_enabled = 0 WHERE id = ?",
		account.id); err != nil {
		return err
	}
	_, _ = a.db.raw.Exec("DELETE FROM totp_recovery_codes WHERE account_id = ?", account.id)
	a.invalidateSessions(account.id, currentTokenHash(r))
	a.auditLog(r, account, "auth.totp_disable", account.username, "")
	writeJSON(w, 200, map[string]any{"ok": true})
	return nil
}

// ---- 콘솔 계정 관리 ----

// assertLinuxUsernameLink는 예약 이름(root 등)과 중복 연결을 금지한다.
func (a *app) assertLinuxUsernameLink(linuxUsername *string, excludeAccountID int64) error {
	if linuxUsername == nil || *linuxUsername == "" {
		return nil
	}
	if problem := validateLinuxName(*linuxUsername); problem != "" {
		return badRequest(problem)
	}
	var id int64
	var username string
	err := a.db.raw.QueryRow(
		"SELECT id, username FROM accounts WHERE linux_username = ?", *linuxUsername).Scan(&id, &username)
	if err == nil && id != excludeAccountID {
		return conflict("리눅스 계정 '" + *linuxUsername + "'은(는) 이미 콘솔 계정 '" + username + "'에 연결되어 있습니다.")
	}
	return nil
}

func assertDisplayName(displayName string) error {
	if hasControlChars(displayName) {
		return badRequest("표시 이름에 제어문자를 사용할 수 없습니다.")
	}
	return nil
}

func (a *app) handleAccountsList(w http.ResponseWriter, r *http.Request, _ *accountRow, _ map[string]string) error {
	rows, err := a.db.raw.Query("SELECT " + accountColumns + " FROM accounts ORDER BY id")
	if err != nil {
		return err
	}
	defer rows.Close()
	items := []map[string]any{}
	for rows.Next() {
		row, err := scanAccount(rows)
		if err != nil {
			return err
		}
		view := publicUser(row)
		view["createdAt"] = row.createdAt
		items = append(items, view)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{"items": items})
	return nil
}

func validateLinuxUsernameField(value *string) error {
	if value != nil && !linuxNamePattern.MatchString(*value) {
		return badRequest("리눅스 사용자 이름 형식이 올바르지 않습니다.")
	}
	return nil
}

func (a *app) handleAccountCreate(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	var body struct {
		Username      string  `json:"username"`
		DisplayName   string  `json:"displayName"`
		Password      string  `json:"password"`
		Role          string  `json:"role"`
		LinuxUsername *string `json:"linuxUsername"`
	}
	if _, err := decodeBody(r, &body); err != nil {
		return err
	}
	if !linuxNamePattern.MatchString(body.Username) {
		return badRequest("계정 이름 형식이 올바르지 않습니다.")
	}
	if len([]rune(body.DisplayName)) < 1 || len([]rune(body.DisplayName)) > 64 {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	if err := validatePasswordField(body.Password, 8); err != nil {
		return err
	}
	if !isRole(body.Role) {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	if err := validateLinuxUsernameField(body.LinuxUsername); err != nil {
		return err
	}
	if err := assertDisplayName(body.DisplayName); err != nil {
		return err
	}
	if isReservedName(body.Username) &&
		body.Username != "admin" && body.Username != "operator" && body.Username != "viewer" {
		return badRequest("시스템 예약 이름은 콘솔 계정으로 사용할 수 없습니다.")
	}
	if err := a.assertLinuxUsernameLink(body.LinuxUsername, -1); err != nil {
		return err
	}
	var existingID int64
	if err := a.db.raw.QueryRow("SELECT id FROM accounts WHERE username = ?", body.Username).Scan(&existingID); err == nil {
		return conflict("이미 존재하는 계정입니다: " + body.Username)
	}
	hash, err := a.bcryptHash(body.Password)
	if err != nil {
		return err
	}
	var linuxUsername any
	if body.LinuxUsername != nil {
		linuxUsername = *body.LinuxUsername
	}
	result, err := a.db.raw.Exec(
		`INSERT INTO accounts (username, display_name, password_hash, role, linux_username, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
		body.Username, body.DisplayName, hash, body.Role, linuxUsername, nowISO())
	if err != nil {
		if strings.Contains(err.Error(), "UNIQUE constraint") {
			return conflict("이미 존재하는 계정이거나 이미 연결된 리눅스 계정입니다.")
		}
		return err
	}
	a.auditLog(r, account, "accounts.create", body.Username, "role="+body.Role)
	createdID, _ := result.LastInsertId()
	created, err := scanAccount(a.db.raw.QueryRow(
		"SELECT "+accountColumns+" FROM accounts WHERE id = ?", createdID))
	if err != nil {
		return err
	}
	writeJSON(w, 201, map[string]any{"user": publicUser(created)})
	return nil
}

func (a *app) handleAccountPatch(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error {
	id := parseIDParam(params["id"])
	var body struct {
		DisplayName   *string `json:"displayName"`
		Role          *string `json:"role"`
		LinuxUsername *string `json:"linuxUsername"`
		Password      *string `json:"password"`
	}
	present, err := decodeBody(r, &body)
	if err != nil {
		return err
	}
	if (present["displayName"] && body.DisplayName == nil) ||
		(present["role"] && body.Role == nil) ||
		(present["password"] && body.Password == nil) {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	if body.DisplayName != nil && (len([]rune(*body.DisplayName)) < 1 || len([]rune(*body.DisplayName)) > 64) {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	if body.Role != nil && !isRole(*body.Role) {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	if present["linuxUsername"] {
		if err := validateLinuxUsernameField(body.LinuxUsername); err != nil {
			return err
		}
	}
	if body.Password != nil {
		if err := validatePasswordField(*body.Password, 8); err != nil {
			return err
		}
	}
	target, err := scanAccount(a.db.raw.QueryRow(
		"SELECT "+accountColumns+" FROM accounts WHERE id = ?", id))
	if err != nil {
		return notFound("계정을 찾을 수 없습니다.")
	}
	// 부분 적용 방지: 모든 검증을 먼저 끝낸 뒤 한 트랜잭션으로 적용한다.
	if body.DisplayName != nil {
		if err := assertDisplayName(*body.DisplayName); err != nil {
			return err
		}
	}
	if present["linuxUsername"] {
		if err := a.assertLinuxUsernameLink(body.LinuxUsername, id); err != nil {
			return err
		}
	}
	if body.Role != nil && *body.Role != target.role {
		if target.id == account.id {
			return badRequest("본인 계정의 역할은 변경할 수 없습니다.")
		}
		if target.role == "admin" {
			var admins int64
			_ = a.db.raw.QueryRow("SELECT COUNT(*) FROM accounts WHERE role = 'admin'").Scan(&admins)
			if admins <= 1 {
				return badRequest("마지막 관리자 계정의 역할은 변경할 수 없습니다.")
			}
		}
	}
	var passwordHash string
	if body.Password != nil {
		hash, err := a.bcryptHash(*body.Password)
		if err != nil {
			return err
		}
		passwordHash = hash
	}
	tx, err := a.db.raw.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	apply := func(query string, args ...any) error {
		_, err := tx.Exec(query, args...)
		return err
	}
	if body.DisplayName != nil {
		if err := apply("UPDATE accounts SET display_name = ? WHERE id = ?", *body.DisplayName, id); err != nil {
			return err
		}
	}
	if body.Role != nil {
		if err := apply("UPDATE accounts SET role = ? WHERE id = ?", *body.Role, id); err != nil {
			return err
		}
	}
	if present["linuxUsername"] {
		var value any
		if body.LinuxUsername != nil {
			value = *body.LinuxUsername
		}
		if err := apply("UPDATE accounts SET linux_username = ? WHERE id = ?", value, id); err != nil {
			if strings.Contains(err.Error(), "UNIQUE constraint") {
				return conflict("이미 연결된 리눅스 계정입니다.")
			}
			return err
		}
	}
	if body.Password != nil {
		if err := apply("UPDATE accounts SET password_hash = ? WHERE id = ?", passwordHash, id); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		if strings.Contains(err.Error(), "UNIQUE constraint") {
			return conflict("이미 연결된 리눅스 계정입니다.")
		}
		return err
	}
	// 비밀번호 재설정/역할·연결 변경 시 기존 접근을 무효화한다.
	if body.Password != nil {
		keep := ""
		if target.id == account.id {
			keep = currentTokenHash(r)
		}
		a.invalidateAccountAccess(target, keep)
	} else if (body.Role != nil && *body.Role != target.role) ||
		(present["linuxUsername"] && !nullStringEquals(target.linuxUsername, body.LinuxUsername)) {
		a.closeTerminalsForAccount(target.id)
	}
	detail := ""
	if body.Role != nil {
		detail = "role=" + *body.Role
	}
	a.auditLog(r, account, "accounts.update", target.username, detail)
	updated, err := scanAccount(a.db.raw.QueryRow(
		"SELECT "+accountColumns+" FROM accounts WHERE id = ?", id))
	if err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{"user": publicUser(updated)})
	return nil
}

func nullStringEquals(current sql.NullString, next *string) bool {
	if next == nil {
		return !current.Valid
	}
	return current.Valid && current.String == *next
}

func (a *app) handleAccountDelete(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error {
	id := parseIDParam(params["id"])
	target, err := scanAccount(a.db.raw.QueryRow(
		"SELECT "+accountColumns+" FROM accounts WHERE id = ?", id))
	if err != nil {
		return notFound("계정을 찾을 수 없습니다.")
	}
	if target.id == account.id {
		return badRequest("본인 계정은 삭제할 수 없습니다.")
	}
	if target.role == "admin" {
		var admins int64
		_ = a.db.raw.QueryRow("SELECT COUNT(*) FROM accounts WHERE role = 'admin'").Scan(&admins)
		if admins <= 1 {
			return badRequest("마지막 관리자 계정은 삭제할 수 없습니다.")
		}
	}
	a.closeTerminalsForAccount(target.id)
	// 세션/공유/휴지통/TOTP 복구코드까지 함께 정리한다.
	rows, err := a.db.raw.Query("SELECT id FROM trash WHERE owner = ?", target.username)
	if err != nil {
		return err
	}
	var trashIDs []string
	for rows.Next() {
		var trashID string
		if err := rows.Scan(&trashID); err == nil {
			trashIDs = append(trashIDs, trashID)
		}
	}
	rows.Close()
	tx, err := a.db.raw.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, statement := range []struct {
		query string
		arg   any
	}{
		{"DELETE FROM sessions WHERE account_id = ?", id},
		{"DELETE FROM shares WHERE owner = ?", target.username},
		{"DELETE FROM trash WHERE owner = ?", target.username},
		{"DELETE FROM totp_recovery_codes WHERE account_id = ?", id},
		{"DELETE FROM accounts WHERE id = ?", id},
	} {
		if _, err := tx.Exec(statement.query, statement.arg); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	for _, trashID := range trashIDs {
		_ = os.RemoveAll(filepath.Join(a.cfg.dataDir, "trash", trashID))
	}
	a.auditLog(r, account, "accounts.delete", target.username, "")
	writeJSON(w, 200, map[string]any{"ok": true})
	return nil
}
