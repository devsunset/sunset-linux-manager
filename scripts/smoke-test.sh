#!/usr/bin/env bash
# 기동 중인 스택에 로그인부터 핵심 API, 권한 차단, 데모 계정 부재까지 확인합니다.
#
# 사용법:
#   SMOKE_ADMIN_PASSWORD='<관리자 비밀번호>' scripts/smoke-test.sh [BASE_URL]
#   SMOKE_DEMO=1 SMOKE_ADMIN_PASSWORD='...' scripts/smoke-test.sh
#     데모 모드 스택용: operator/viewer 로그인 성공과 역할별 차단을 검사합니다.
# 기본(운영 전제) 모드에서는 데모 계정으로 로그인할 수 없어야 합니다.
set -euo pipefail
BASE="${1:-http://127.0.0.1:3300}"
ADMIN_USER="${SMOKE_ADMIN_USERNAME:-admin}"
ADMIN_PASSWORD="${SMOKE_ADMIN_PASSWORD:-}"
DEMO="${SMOKE_DEMO:-0}"
if [ -z "$ADMIN_PASSWORD" ]; then
  echo "[smoke] 실패: SMOKE_ADMIN_PASSWORD 환경변수가 필요합니다(기본 비밀번호는 없습니다)." >&2
  exit 2
fi
JAR="$(mktemp)"
trap 'rm -f "$JAR"' EXIT

fail() { echo "[smoke] 실패: $*" >&2; exit 1; }

# HTTP 상태 코드만 반환합니다(본문은 버림).
status_of() {
  # $1=method $2=path $3=cookie-jar-or-empty $4=json-body-or-empty
  local args=(-s -o /dev/null -w '%{http_code}' -X "$1")
  [ -n "${3:-}" ] && args+=(-b "$3")
  if [ -n "${4:-}" ]; then args+=(-H 'content-type: application/json' -d "$4"); fi
  curl "${args[@]}" "$BASE$2"
}

echo "[smoke] health + agent.ok"
HEALTH="$(curl -fsS "$BASE/api/health")" || fail "health 요청 실패"
echo "  $HEALTH"
# {"ok":true,"agent":{"mode":...,"ok":true,...}} 형태에서 agent.ok를 확인합니다.
if command -v python3 >/dev/null 2>&1; then
  printf '%s' "$HEALTH" | python3 -c '
import json, sys
h = json.load(sys.stdin)
assert h.get("ok") is True, "health ok != true"
assert (h.get("agent") or {}).get("ok") is True, "agent.ok != true"
' || fail "agent.ok가 true가 아닙니다"
else
  case "$HEALTH" in
    *'"agent"'*'"ok":true'*) ;;
    *) fail "agent.ok가 true가 아닙니다" ;;
  esac
fi

echo "[smoke] 미인증 차단 (401 기대)"
for path in /api/dashboard /api/audit /api/settings /api/accounts; do
  code="$(status_of GET "$path" "" "")"
  [ "$code" = "401" ] || fail "미인증 GET $path 가 $code 입니다(401 기대)"
  echo "  GET $path -> 401 ok"
done

echo "[smoke] 잘못된 비밀번호 차단 (401 기대)"
code="$(status_of POST /api/auth/login "" "{\"username\":\"$ADMIN_USER\",\"password\":\"wrong-password-smoke\"}")"
[ "$code" = "401" ] || fail "잘못된 비밀번호 로그인이 $code 입니다(401 기대)"
echo "  ok"

if [ "$DEMO" = "1" ]; then
  echo "[smoke] 데모 모드: operator/viewer 로그인 + 역할별 차단"
  OP_JAR="$(mktemp)"; VW_JAR="$(mktemp)"
  trap 'rm -f "$JAR" "$OP_JAR" "$VW_JAR"' EXIT
  curl -fsS -c "$OP_JAR" -H 'content-type: application/json' \
    -d '{"username":"operator","password":"operator1234!"}' "$BASE/api/auth/login" >/dev/null \
    || fail "operator 로그인 실패"
  curl -fsS -c "$VW_JAR" -H 'content-type: application/json' \
    -d '{"username":"viewer","password":"viewer1234!"}' "$BASE/api/auth/login" >/dev/null \
    || fail "viewer 로그인 실패"
  echo "  operator/viewer 로그인 ok"
  # viewer는 감사 로그·계정 관리에 접근할 수 없어야 합니다.
  # 설정 조회(GET)는 사이트명 표시용으로 전 역할 허용, 변경(PUT)은 차단입니다.
  for path in /api/audit /api/accounts; do
    code="$(status_of GET "$path" "$VW_JAR" "")"
    [ "$code" = "403" ] || fail "viewer GET $path 가 $code 입니다(403 기대)"
    echo "  viewer GET $path -> 403 ok"
  done
  code="$(status_of PUT /api/settings "$VW_JAR" '{"siteName":"nope"}')"
  [ "$code" = "403" ] || fail "viewer PUT /api/settings 가 $code 입니다(403 기대)"
  echo "  viewer PUT /api/settings -> 403 ok"
  # operator는 리눅스 사용자 변경·감사 로그에 접근할 수 없어야 합니다.
  code="$(status_of GET /api/audit "$OP_JAR" "")"
  [ "$code" = "403" ] || fail "operator GET /api/audit 가 $code 입니다(403 기대)"
  echo "  operator GET /api/audit -> 403 ok"
  code="$(status_of POST /api/linux-users "$OP_JAR" '{"username":"smoke-nope","shell":"/bin/bash","groups":[]}')"
  [ "$code" = "403" ] || fail "operator POST /api/linux-users 가 $code 입니다(403 기대)"
  echo "  operator POST /api/linux-users -> 403 ok"
else
  echo "[smoke] 데모 계정 부재 검사 (로그인 401 기대)"
  for cred in 'operator:operator1234!' 'viewer:viewer1234!'; do
    user="${cred%%:*}"; pass="${cred#*:}"
    code="$(status_of POST /api/auth/login "" "{\"username\":\"$user\",\"password\":\"$pass\"}")"
    [ "$code" = "401" ] || fail "데모 계정 $user 로그인이 $code 입니다(401 기대). SEED_DEMO가 켜져 있지 않은지 확인하십시오"
    echo "  $user 로그인 차단 ok"
  done
fi

echo "[smoke] 관리자 로그인"
curl -fsS -c "$JAR" -H 'content-type: application/json' \
  -d "{\"username\":\"$ADMIN_USER\",\"password\":\"$ADMIN_PASSWORD\"}" \
  "$BASE/api/auth/login" >/dev/null || fail "관리자 로그인 실패"
echo "  ok"

if [ "$DEMO" != "1" ]; then
  echo "[smoke] 콘솔 계정 목록에 데모 계정 부재 검사"
  ACCOUNTS="$(curl -fsS -b "$JAR" "$BASE/api/accounts")" || fail "계정 목록 조회 실패"
  case "$ACCOUNTS" in
    *'"username":"operator"'*|*'"username":"viewer"'*)
      fail "데모 계정이 존재합니다. SEED_DEMO 설정을 확인하십시오" ;;
  esac
  echo "  ok"
fi

for path in /api/auth/me /api/dashboard "/api/files?path=" /api/linux-users /api/linux-groups /api/shares "/api/audit?page=1&pageSize=5" /api/settings; do
  echo "[smoke] GET $path"
  curl -fsS -b "$JAR" "$BASE$path" >/dev/null && echo "  ok"
done
echo "[smoke] 완료"
