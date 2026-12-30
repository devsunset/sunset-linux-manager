package server

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/crypto/bcrypt"
	_ "modernc.org/sqlite"
)

// Node판 apps/server/src/db.ts와 동일한 SQLite 스키마/마이그레이션.
// 기존 DB 파일을 그대로 이어서 쓸 수 있어야 한다.

type accountRow struct {
	id                int64
	username          string
	displayName       string
	passwordHash      string
	role              string
	linuxUsername     sql.NullString
	createdAt         string
	totpSecret        sql.NullString
	totpPendingSecret sql.NullString
	totpEnabled       int
}

type sessionRow struct {
	tokenHash string
	accountID int64
	expiresAt string
	createdAt string
	id        sql.NullString
	userAgent string
	ip        string
}

type shareRow struct {
	id           int64
	path         string
	tokenHash    string
	passwordHash sql.NullString
	expiresAt    sql.NullString
	downloads    int64
	createdAt    string
	owner        string
}

type auditRow struct {
	id     int64
	at     string
	actor  string
	action string
	target string
	detail string
	ip     string
}

type trashRow struct {
	id           string
	owner        string
	originalPath string
	deletedAt    string
	size         int64
	typ          string
}

func hashShareToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func hashToken(token string) string {
	return hashShareToken(token)
}

// nowISO는 JS Date.toISOString()과 같은 밀리초 정밀도 UTC 문자열이다.
// DB에 저장된 시각 문자열 비교(만료 등)가 Node판과 호환되도록 형식을 맞춘다.
func nowISO() string {
	return formatISO(time.Now())
}

func formatISO(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

func newUUID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func tryChmod(path string, mode os.FileMode) {
	_ = os.Chmod(path, mode)
}

type database struct {
	raw    *sql.DB
	dbPath string
}

func openDatabase(cfg *serverConfig) (*database, error) {
	// 데이터 디렉터리는 소유자만 접근한다(0700). 기존 디렉터리도 조인다.
	if err := os.MkdirAll(cfg.dataDir, 0o700); err != nil {
		return nil, err
	}
	tryChmod(cfg.dataDir, 0o700)
	dbPath := filepath.Join(cfg.dataDir, "slm.sqlite")
	raw, err := sql.Open("sqlite", "file:"+(&url.URL{Path: dbPath}).EscapedPath())
	if err != nil {
		return nil, err
	}
	// 단일 연결로 WAL 잠금 경합과 트랜잭션 중첩 문제를 피한다.
	raw.SetMaxOpenConns(1)
	db := &database{raw: raw, dbPath: dbPath}
	for _, pragma := range []string{
		"PRAGMA journal_mode = WAL;",
		"PRAGMA foreign_keys = ON;",
		"PRAGMA busy_timeout = 5000;",
		"PRAGMA synchronous = NORMAL;",
	} {
		if _, err := raw.Exec(pragma); err != nil {
			_ = raw.Close()
			return nil, err
		}
	}
	if err := db.migrate(); err != nil {
		_ = raw.Close()
		return nil, err
	}
	db.tightenFilePermissions()
	return db, nil
}

// tightenFilePermissions는 DB 본체와 WAL/SHM 파일을 0600으로 조인다.
func (db *database) tightenFilePermissions() {
	tryChmod(db.dbPath, 0o600)
	for _, suffix := range []string{"-wal", "-shm"} {
		path := db.dbPath + suffix
		if _, err := os.Stat(path); err == nil {
			tryChmod(path, 0o600)
		}
	}
}

func (db *database) columnNames(table string) (map[string]bool, error) {
	rows, err := db.raw.Query(fmt.Sprintf("PRAGMA table_info(%s)", table))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	names := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull, pk int
		var defaultValue sql.NullString
		if err := rows.Scan(&cid, &name, &typ, &notNull, &defaultValue, &pk); err != nil {
			return nil, err
		}
		names[name] = true
	}
	return names, rows.Err()
}

func (db *database) addColumnIfMissing(table, column, definition string) error {
	names, err := db.columnNames(table)
	if err != nil {
		return err
	}
	if names[column] {
		return nil
	}
	_, err = db.raw.Exec(fmt.Sprintf("ALTER TABLE %s ADD COLUMN %s %s;", table, column, definition))
	return err
}

func (db *database) migrate() error {
	_, err := db.raw.Exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin','operator','viewer')),
        linux_username TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shares (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        password_hash TEXT,
        expires_at TEXT,
        downloads INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        owner TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        ip TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS trash (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        original_path TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        type TEXT NOT NULL DEFAULT 'file'
      );
      CREATE TABLE IF NOT EXISTS totp_recovery_codes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      );
    `)
	if err != nil {
		return err
	}

	// --- 기존 DB 마이그레이션 ---
	if err := db.addColumnIfMissing("accounts", "totp_secret", "TEXT"); err != nil {
		return err
	}
	if err := db.addColumnIfMissing("accounts", "totp_pending_secret", "TEXT"); err != nil {
		return err
	}
	if err := db.addColumnIfMissing("accounts", "totp_enabled", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		return err
	}

	// linux_username 중복 정리 후 UNIQUE 인덱스.
	if _, err := db.raw.Exec(`
      UPDATE accounts SET linux_username = NULL
      WHERE linux_username IS NOT NULL
        AND id NOT IN (SELECT MIN(id) FROM accounts WHERE linux_username IS NOT NULL GROUP BY linux_username);
    `); err != nil {
		return err
	}
	if _, err := db.raw.Exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_linux_username
        ON accounts(linux_username) WHERE linux_username IS NOT NULL;
    `); err != nil {
		return err
	}

	// 세션: id/ua/ip 컬럼 + 기존 세션 id 채우기
	if err := db.addColumnIfMissing("sessions", "id", "TEXT"); err != nil {
		return err
	}
	if err := db.addColumnIfMissing("sessions", "user_agent", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return err
	}
	if err := db.addColumnIfMissing("sessions", "ip", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return err
	}
	rows, err := db.raw.Query("SELECT token_hash FROM sessions WHERE id IS NULL")
	if err != nil {
		return err
	}
	var withoutID []string
	for rows.Next() {
		var tokenHash string
		if err := rows.Scan(&tokenHash); err != nil {
			rows.Close()
			return err
		}
		withoutID = append(withoutID, tokenHash)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	for _, tokenHash := range withoutID {
		if _, err := db.raw.Exec("UPDATE sessions SET id = ? WHERE token_hash = ?", newUUID(), tokenHash); err != nil {
			return err
		}
	}
	if _, err := db.raw.Exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_id ON sessions(id);"); err != nil {
		return err
	}

	// 공유: 평문 token 컬럼이 있는 구 DB는 해시 저장으로 테이블을 재구성한다.
	shareColumns, err := db.columnNames("shares")
	if err != nil {
		return err
	}
	if shareColumns["token"] && !shareColumns["token_hash"] {
		if err := db.migrateSharesTokenHash(); err != nil {
			return err
		}
	}

	_, err = db.raw.Exec(`
      CREATE INDEX IF NOT EXISTS idx_audit_at ON audit(at DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_action_id ON audit(action, id DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_actor_id ON audit(actor, id DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions(account_id);
      CREATE INDEX IF NOT EXISTS idx_shares_owner ON shares(owner);
      CREATE INDEX IF NOT EXISTS idx_trash_owner ON trash(owner, deleted_at DESC);
      CREATE INDEX IF NOT EXISTS idx_totp_recovery_account ON totp_recovery_codes(account_id);
    `)
	return err
}

func (db *database) migrateSharesTokenHash() error {
	rows, err := db.raw.Query("SELECT id, path, token, password_hash, expires_at, downloads, created_at, owner FROM shares")
	if err != nil {
		return err
	}
	type oldShare struct {
		id           int64
		path         string
		token        string
		passwordHash sql.NullString
		expiresAt    sql.NullString
		downloads    int64
		createdAt    string
		owner        string
	}
	var oldRows []oldShare
	for rows.Next() {
		var row oldShare
		if err := rows.Scan(&row.id, &row.path, &row.token, &row.passwordHash, &row.expiresAt, &row.downloads, &row.createdAt, &row.owner); err != nil {
			rows.Close()
			return err
		}
		oldRows = append(oldRows, row)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	tx, err := db.raw.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`
        CREATE TABLE shares_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          path TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          password_hash TEXT,
          expires_at TEXT,
          downloads INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          owner TEXT NOT NULL
        );
      `); err != nil {
		return err
	}
	for _, row := range oldRows {
		if _, err := tx.Exec(
			`INSERT INTO shares_new (id, path, token_hash, password_hash, expires_at, downloads, created_at, owner)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			row.id, row.path, hashShareToken(row.token), row.passwordHash, row.expiresAt, row.downloads, row.createdAt, row.owner,
		); err != nil {
			return err
		}
	}
	if _, err := tx.Exec("DROP TABLE shares;"); err != nil {
		return err
	}
	if _, err := tx.Exec("ALTER TABLE shares_new RENAME TO shares;"); err != nil {
		return err
	}
	return tx.Commit()
}

func (db *database) seed(cfg *serverConfig) error {
	now := nowISO()
	accountExists := func(username string) (bool, error) {
		var id int64
		err := db.raw.QueryRow("SELECT id FROM accounts WHERE username = ?", username).Scan(&id)
		if err == sql.ErrNoRows {
			return false, nil
		}
		return err == nil, err
	}
	insert := func(username, displayName, password, role string, linuxUsername any) error {
		exists, err := accountExists(username)
		if err != nil || exists {
			return err
		}
		// 이미 있는 계정은 해싱 자체를 생략한다(재기동 비용 절감).
		hash, err := bcrypt.GenerateFromPassword([]byte(password), cfg.bcryptRounds)
		if err != nil {
			return err
		}
		_, err = db.raw.Exec(
			`INSERT OR IGNORE INTO accounts (username, display_name, password_hash, role, linux_username, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
			username, displayName, string(hash), role, linuxUsername, now,
		)
		return err
	}
	// 운영 모드에서는 데모 리눅스 계정에 연결하지 않는다.
	var adminLinux any
	if cfg.seedDemo {
		adminLinux = "demo"
	}
	if err := insert(cfg.adminUsername, "관리자", cfg.adminPassword, "admin", adminLinux); err != nil {
		return err
	}
	if cfg.seedDemo {
		if err := insert("operator", "운영자", "operator1234!", "operator", "operator1"); err != nil {
			return err
		}
		if err := insert("viewer", "조회자", "viewer1234!", "viewer", "viewer1"); err != nil {
			return err
		}
	}
	siteName := cfg.siteName
	if siteName == "" {
		siteName = "SUNSET Linux Manager"
	}
	terminal := "1"
	if cfg.syncSettings && !cfg.terminalEnabled {
		terminal = "0"
	}
	for key, value := range map[string]string{
		"siteName":        siteName,
		"terminalEnabled": terminal,
		"sessionHours":    fmt.Sprintf("%d", cfg.sessionHours),
	} {
		if _, err := db.raw.Exec("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)", key, value); err != nil {
			return err
		}
	}
	return nil
}

func (db *database) getSetting(key string) (string, bool) {
	var value string
	err := db.raw.QueryRow("SELECT value FROM settings WHERE key = ?", key).Scan(&value)
	if err != nil {
		return "", false
	}
	return value, true
}

func (db *database) setSetting(key, value string) error {
	_, err := db.raw.Exec(
		"INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		key, value,
	)
	return err
}

func truncateRunes(value string, max int) string {
	runes := []rune(value)
	if len(runes) > max {
		return string(runes[:max])
	}
	return value
}

// audit는 감사 기록을 남긴다. 제어문자를 제거해 로그 위조를 막고 길이를 제한한다.
// 비밀번호 등 민감값은 호출자가 detail에 넣지 않는 것이 원칙이다.
func (db *database) audit(actor, action, target, detail, ip string) {
	_, _ = db.raw.Exec(
		"INSERT INTO audit (at, actor, action, target, detail, ip) VALUES (?, ?, ?, ?, ?, ?)",
		nowISO(),
		truncateRunes(stripControlChars(actor), 64),
		truncateRunes(stripControlChars(action), 64),
		truncateRunes(stripControlChars(target), 512),
		truncateRunes(stripControlChars(detail), 1024),
		truncateRunes(stripControlChars(ip), 64),
	)
}

// cleanupExpired는 만료 세션과 보존 기간 지난 감사 로그를 정리한다.
func (db *database) cleanupExpired(auditRetentionDays int) {
	now := nowISO()
	_, _ = db.raw.Exec("DELETE FROM sessions WHERE expires_at <= ?", now)
	if auditRetentionDays > 0 {
		cutoff := formatISO(time.Now().Add(-time.Duration(auditRetentionDays) * 24 * time.Hour))
		_, _ = db.raw.Exec("DELETE FROM audit WHERE at < ?", cutoff)
	}
}

func (db *database) close() {
	_ = db.raw.Close()
}

const accountColumns = "id, username, display_name, password_hash, role, linux_username, created_at, totp_secret, totp_pending_secret, totp_enabled"

func scanAccount(scanner interface{ Scan(...any) error }) (*accountRow, error) {
	var row accountRow
	err := scanner.Scan(
		&row.id, &row.username, &row.displayName, &row.passwordHash, &row.role,
		&row.linuxUsername, &row.createdAt, &row.totpSecret, &row.totpPendingSecret, &row.totpEnabled,
	)
	if err != nil {
		return nil, err
	}
	return &row, nil
}
