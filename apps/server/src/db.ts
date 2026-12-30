import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { stripControlChars, type Role } from "@sunset-linux/shared";
import type { ServerConfig } from "./config.js";

export interface AccountRow {
  id: number;
  username: string;
  display_name: string;
  password_hash: string;
  role: Role;
  linux_username: string | null;
  created_at: string;
  totp_secret: string | null;
  totp_pending_secret: string | null;
  totp_enabled: number;
}

export interface SessionRow {
  token_hash: string;
  account_id: number;
  expires_at: string;
  created_at: string;
  id: string | null;
  user_agent: string;
  ip: string;
}

export interface ShareRow {
  id: number;
  path: string;
  /** 토큰 원문이 아니라 SHA-256 해시만 저장한다. 원문은 생성 응답에서 한 번만 보여준다. */
  token_hash: string;
  password_hash: string | null;
  expires_at: string | null;
  downloads: number;
  created_at: string;
  owner: string;
}

export interface AuditRow {
  id: number;
  at: string;
  actor: string;
  action: string;
  target: string;
  detail: string;
  ip: string;
}

export interface TrashRow {
  id: string;
  owner: string;
  original_path: string;
  deleted_at: string;
  size: number;
  type: "dir" | "file" | "link";
}

export function hashShareToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function tryChmod(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // 파일시스템이 권한을 지원하지 않으면 무시한다(Windows 등).
  }
}

export class Db {
  readonly raw: DatabaseSync;
  private readonly dbPath: string;

  constructor(config: ServerConfig) {
    // 데이터 디렉터리는 소유자만 접근한다(0700). 기존 디렉터리도 조인다.
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    tryChmod(config.dataDir, 0o700);
    this.dbPath = join(config.dataDir, "slm.sqlite");
    this.raw = new DatabaseSync(this.dbPath);
    this.raw.exec("PRAGMA journal_mode = WAL;");
    this.raw.exec("PRAGMA foreign_keys = ON;");
    this.raw.exec("PRAGMA busy_timeout = 5000;");
    this.raw.exec("PRAGMA synchronous = NORMAL;");
    this.migrate();
    this.tightenFilePermissions();
  }

  /** DB 본체와 WAL/SHM 파일은 0600으로 조인다. */
  tightenFilePermissions(): void {
    tryChmod(this.dbPath, 0o600);
    for (const suffix of ["-wal", "-shm"]) {
      const path = `${this.dbPath}${suffix}`;
      if (existsSync(path)) tryChmod(path, 0o600);
    }
  }

  private columnNames(table: string): Set<string> {
    const rows = this.raw.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{
      name: string;
    }>;
    return new Set(rows.map((row) => row.name));
  }

  private addColumnIfMissing(table: string, column: string, definition: string): void {
    if (!this.columnNames(table).has(column)) {
      this.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
    }
  }

  private migrate(): void {
    this.raw.exec(`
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
    `);

    // --- 기존 DB 마이그레이션 ---
    // 계정: TOTP 컬럼
    this.addColumnIfMissing("accounts", "totp_secret", "TEXT");
    this.addColumnIfMissing("accounts", "totp_pending_secret", "TEXT");
    this.addColumnIfMissing("accounts", "totp_enabled", "INTEGER NOT NULL DEFAULT 0");

    // linux_username 중복 정리 후 UNIQUE 인덱스.
    // 한 리눅스 계정을 두 콘솔 계정이 공유하면 터미널 소유권이 섞이므로 금지한다.
    // 기존 중복은 가장 먼저 만든 계정만 남기고 나머지는 연결을 해제한다.
    this.raw.exec(`
      UPDATE accounts SET linux_username = NULL
      WHERE linux_username IS NOT NULL
        AND id NOT IN (SELECT MIN(id) FROM accounts WHERE linux_username IS NOT NULL GROUP BY linux_username);
    `);
    this.raw.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_linux_username
        ON accounts(linux_username) WHERE linux_username IS NOT NULL;
    `);

    // 세션: id/ua/ip 컬럼 + 기존 세션 id 채우기
    this.addColumnIfMissing("sessions", "id", "TEXT");
    this.addColumnIfMissing("sessions", "user_agent", "TEXT NOT NULL DEFAULT ''");
    this.addColumnIfMissing("sessions", "ip", "TEXT NOT NULL DEFAULT ''");
    const sessionsWithoutId = this.raw
      .prepare("SELECT token_hash FROM sessions WHERE id IS NULL")
      .all() as unknown as Array<{ token_hash: string }>;
    const fillId = this.raw.prepare("UPDATE sessions SET id = ? WHERE token_hash = ?");
    for (const row of sessionsWithoutId) fillId.run(randomUUID(), row.token_hash);
    this.raw.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_id ON sessions(id);");

    // 공유: 평문 token 컬럼이 있는 구 DB는 해시 저장으로 테이블을 재구성한다.
    const shareColumns = this.columnNames("shares");
    if (shareColumns.has("token") && !shareColumns.has("token_hash")) {
      const oldRows = this.raw.prepare("SELECT * FROM shares").all() as unknown as Array<{
        id: number;
        path: string;
        token: string;
        password_hash: string | null;
        expires_at: string | null;
        downloads: number;
        created_at: string;
        owner: string;
      }>;
      this.raw.exec(`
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
      `);
      const insert = this.raw.prepare(
        `INSERT INTO shares_new (id, path, token_hash, password_hash, expires_at, downloads, created_at, owner)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of oldRows) {
        insert.run(
          row.id,
          row.path,
          hashShareToken(row.token),
          row.password_hash,
          row.expires_at,
          row.downloads,
          row.created_at,
          row.owner,
        );
      }
      this.raw.exec("DROP TABLE shares;");
      this.raw.exec("ALTER TABLE shares_new RENAME TO shares;");
    }

    this.raw.exec(`
      CREATE INDEX IF NOT EXISTS idx_audit_at ON audit(at DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_action_id ON audit(action, id DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_actor_id ON audit(actor, id DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions(account_id);
      CREATE INDEX IF NOT EXISTS idx_shares_owner ON shares(owner);
      CREATE INDEX IF NOT EXISTS idx_trash_owner ON trash(owner, deleted_at DESC);
      CREATE INDEX IF NOT EXISTS idx_totp_recovery_account ON totp_recovery_codes(account_id);
    `);
  }

  async seed(config: ServerConfig): Promise<void> {
    const now = new Date().toISOString();
    const insert = this.raw.prepare(
      `INSERT OR IGNORE INTO accounts (username, display_name, password_hash, role, linux_username, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const exists = this.raw.prepare("SELECT id FROM accounts WHERE username = ?");
    const rounds = config.bcryptRounds;
    // 이미 있는 계정은 해싱 자체를 생략한다(재기동 비용 절감).
    if (!exists.get(config.adminUsername)) {
      insert.run(
        config.adminUsername,
        "관리자",
        await bcrypt.hash(config.adminPassword, rounds),
        "admin",
        // 운영 모드에서는 데모 리눅스 계정에 연결하지 않는다.
        config.seedDemo ? "demo" : null,
        now,
      );
    }
    if (config.seedDemo) {
      if (!exists.get("operator")) {
        insert.run("operator", "운영자", await bcrypt.hash("operator1234!", rounds), "operator", "operator1", now);
      }
      if (!exists.get("viewer")) {
        insert.run("viewer", "조회자", await bcrypt.hash("viewer1234!", rounds), "viewer", "viewer1", now);
      }
    }
    const setSetting = this.raw.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)");
    setSetting.run("siteName", "SUNSET Linux Manager");
    setSetting.run("terminalEnabled", "1");
    setSetting.run("sessionHours", String(config.sessionHours));
  }

  getSetting(key: string): string | null {
    const row = this.raw.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.raw
      .prepare(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  /**
   * 감사 기록. actor/target/detail의 제어문자를 제거해 로그 위조를 막고 길이를 제한한다.
   * 비밀번호 등 민감값은 호출자가 detail에 넣지 않는 것이 원칙이다.
   */
  audit(actor: string, action: string, target: string, detail: string, ip: string): void {
    this.raw
      .prepare("INSERT INTO audit (at, actor, action, target, detail, ip) VALUES (?, ?, ?, ?, ?, ?)")
      .run(
        new Date().toISOString(),
        stripControlChars(actor).slice(0, 64),
        stripControlChars(action).slice(0, 64),
        stripControlChars(target).slice(0, 512),
        stripControlChars(detail).slice(0, 1024),
        stripControlChars(ip).slice(0, 64),
      );
  }

  /** 만료 세션과 보존 기간 지난 감사 로그 정리. 삭제 건수를 돌려준다. */
  cleanupExpired(auditRetentionDays: number): { sessions: number; audit: number } {
    const now = new Date().toISOString();
    const sessions = this.raw
      .prepare("DELETE FROM sessions WHERE expires_at <= ?")
      .run(now) as { changes: number };
    let auditChanges = 0;
    if (auditRetentionDays > 0) {
      const cutoff = new Date(Date.now() - auditRetentionDays * 24 * 3600 * 1000).toISOString();
      const audit = this.raw
        .prepare("DELETE FROM audit WHERE at < ?")
        .run(cutoff) as { changes: number };
      auditChanges = Number(audit.changes);
    }
    return { sessions: Number(sessions.changes), audit: auditChanges };
  }

  close(): void {
    this.raw.close();
  }
}
