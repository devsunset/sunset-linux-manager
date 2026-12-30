#!/usr/bin/env bash
# 추적 파일에 실제 비밀값으로 보이는 패턴이 들어갔는지 검사합니다.
set -euo pipefail
cd "$(dirname "$0")/.."
fail=0
# 데모 기본값(admin1234!, change-me-*)은 문서화된 초기값이라 제외합니다.
if git grep -nE '(AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)' -- . ':!scripts/secret-scan.sh'; then
  echo "비밀값으로 보이는 패턴이 발견됐습니다." >&2; fail=1
fi
exit "$fail"
