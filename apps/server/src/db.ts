import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import bcrypt from "bcryptjs";
import type { Role } from "@sunset-linux/shared";
import type { ServerConfig } from "./config.js";

export interface AccountRow {
  id: number;
  username: string;
  display_name: string;
  password_hash: string;
  role: Role;
  linux_username: string | null;
  created_at: string;
}

export interface ShareRow {
  id: number;
  path: string;
  token: string;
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

export class Db {
  readonly raw: DatabaseSync;

  constructor(config: ServerConfig) {
    mkdirSync(config.dataDir, { recursive: true });
    this.raw = new DatabaseSync(join(config.dataDir, "slm.sqlite"));
    this.raw.exec("PRAGMA journal_mode = WAL;");
    this.raw.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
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
        token TEXT NOT NULL UNIQUE,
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
      CREATE INDEX IF NOT EXISTS idx_audit_at ON audit(at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions(account_id);
    `);
  }

  async seed(config: ServerConfig): Promise<void> {
    const now = new Date().toISOString();
    const insert = this.raw.prepare(
      `INSERT OR IGNORE INTO accounts (username, display_name, password_hash, role, linux_username, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const rounds = config.bcryptRounds;
    insert.run(
      config.adminUsername,
      "관리자",
      await bcrypt.hash(config.adminPassword, rounds),
      "admin",
      "demo",
      now,
    );
    if (config.seedDemo) {
      insert.run("operator", "운영자", await bcrypt.hash("operator1234!", rounds), "operator", "operator1", now);
      insert.run("viewer", "조회자", await bcrypt.hash("viewer1234!", rounds), "viewer", "viewer1", now);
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

  audit(actor: string, action: string, target: string, detail: string, ip: string): void {
    this.raw
      .prepare("INSERT INTO audit (at, actor, action, target, detail, ip) VALUES (?, ?, ?, ?, ?, ?)")
      .run(new Date().toISOString(), actor, action, target, detail, ip);
  }

  close(): void {
    this.raw.close();
  }
}
