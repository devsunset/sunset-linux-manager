import { describe, expect, it } from "vitest";
import {
  ALLOWED_SHELLS,
  clampTerminalSize,
  hasPermission,
  isAllowedShell,
  isReservedName,
  permissionsForRole,
  validateLinuxName,
} from "../src/index.js";

describe("권한 매트릭스 (docs/security.md)", () => {
  it("admin은 모든 권한을 가진다", () => {
    expect(permissionsForRole("admin")).toHaveLength(12);
    expect(hasPermission("admin", "accounts.write")).toBe(true);
    expect(hasPermission("admin", "users.write")).toBe(true);
  });

  it("operator는 파일/공유/터미널 가능, 사용자 변경·감사·설정 불가", () => {
    expect(hasPermission("operator", "files.write")).toBe(true);
    expect(hasPermission("operator", "files.share")).toBe(true);
    expect(hasPermission("operator", "terminal.use")).toBe(true);
    expect(hasPermission("operator", "users.read")).toBe(true);
    expect(hasPermission("operator", "users.write")).toBe(false);
    expect(hasPermission("operator", "groups.write")).toBe(false);
    expect(hasPermission("operator", "audit.read")).toBe(false);
    expect(hasPermission("operator", "settings.write")).toBe(false);
    expect(hasPermission("operator", "accounts.write")).toBe(false);
  });

  it("viewer는 조회만 가능하다", () => {
    expect(permissionsForRole("viewer").sort()).toEqual(
      ["dashboard.read", "files.read", "groups.read", "users.read"].sort(),
    );
    expect(hasPermission("viewer", "files.write")).toBe(false);
    expect(hasPermission("viewer", "terminal.use")).toBe(false);
  });
});

describe("이름 검증/예약어/주입 거부", () => {
  it("정상 이름 통과", () => {
    for (const name of ["demo", "operator1", "_svc", "a-b_c9", "x".repeat(32)]) {
      expect(validateLinuxName(name), name).toBeNull();
    }
  });

  it("예약어 거부", () => {
    for (const name of ["root", "daemon", "bin", "sys", "nobody", "systemd", "systemd-network", "sshd"]) {
      expect(isReservedName(name), name).toBe(true);
      expect(validateLinuxName(name), name).not.toBeNull();
    }
  });

  it("명령 주입/경로 문자열 거부", () => {
    const bad = [
      "a;rm -rf /",
      "$(id)",
      "`id`",
      "a&&id",
      "a|id",
      "../etc",
      "a/b",
      "a b",
      "Demo",
      "1demo",
      "-rf",
      "a\nid",
      "",
      "x".repeat(33),
      "사용자",
    ];
    for (const name of bad) {
      expect(validateLinuxName(name), JSON.stringify(name)).not.toBeNull();
    }
  });

  it("셸 허용목록", () => {
    expect([...ALLOWED_SHELLS]).toEqual(["/bin/bash", "/bin/sh", "/usr/sbin/nologin", "/bin/false"]);
    expect(isAllowedShell("/bin/bash")).toBe(true);
    expect(isAllowedShell("/bin/zsh")).toBe(false);
    expect(isAllowedShell("/bin/bash;id")).toBe(false);
  });
});

describe("터미널 크기 clamp", () => {
  it("기본값/범위 제한", () => {
    expect(clampTerminalSize(undefined, undefined)).toEqual({ cols: 80, rows: 24 });
    expect(clampTerminalSize(120, 40)).toEqual({ cols: 120, rows: 40 });
    expect(clampTerminalSize(99999, 0)).toEqual({ cols: 500, rows: 1 });
    expect(clampTerminalSize("wide", Number.NaN)).toEqual({ cols: 80, rows: 24 });
  });
});
