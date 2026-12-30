#!/usr/bin/env bash
# 기동 중인 스택(기본 http://127.0.0.1:3300)에 로그인부터 핵심 API까지 확인합니다.
set -euo pipefail
BASE="${1:-http://127.0.0.1:3300}"
JAR="$(mktemp)"
trap 'rm -f "$JAR"' EXIT
echo "[smoke] health"; curl -fsS "$BASE/api/health"; echo
echo "[smoke] login"
curl -fsS -c "$JAR" -H 'content-type: application/json' \
  -d '{"username":"admin","password":"admin1234!"}' "$BASE/api/auth/login"; echo
for path in /api/auth/me /api/dashboard "/api/files?path=" /api/linux-users /api/linux-groups /api/shares "/api/audit?page=1&pageSize=5" /api/settings; do
  echo "[smoke] GET $path"
  curl -fsS -b "$JAR" "$BASE$path" >/dev/null && echo "  ok"
done
echo "[smoke] 완료"
