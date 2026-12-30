#!/usr/bin/env bash
# 추적 파일에 실제 비밀값으로 보이는 패턴이 들어갔는지 검사합니다.
#
# 1) 고신뢰 패턴(AWS/GitHub/Slack/Google 키, 개인키, JWT)은 저장소 전체를 봅니다.
# 2) 배포·설치·CI 파일에서는 알려진 기본 비밀번호와 하드코딩된
#    비밀번호/토큰 대입을 추가로 막습니다. 기본 비밀번호·기본 토큰은
#    이 제품에 존재하지 않으므로, 나타나면 그 자체가 결함입니다.
#    (데모 계정 비밀번호는 데모 모드 전용 문서·스모크에서만 허용합니다.)
set -euo pipefail
cd "$(dirname "$0")/.."
fail=0

HIGH_CONFIDENCE='(AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,}|gho_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|-----BEGIN [A-Z ]*PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,})'
if git grep -nE "$HIGH_CONFIDENCE" -- . ':!scripts/secret-scan.sh' ':!package-lock.json'; then
  echo "비밀값으로 보이는 패턴이 발견됐습니다." >&2; fail=1
fi

DEPLOY_PATHS=(deploy full-setup.sh full-setup.bat .github/workflows scripts/smoke-test.sh)
# 알려진 기본값이 배포 경로에 다시 들어오면 실패합니다.
# (smoke-test.sh의 데모 계정 검사용 비밀번호는 제외 대상이 아닙니다:
#  아래 패턴은 관리자 기본 비밀번호와 플레이스홀더 토큰만 봅니다.)
if git grep -nE '(admin1234|change-me-agent-token|change-me)' -- "${DEPLOY_PATHS[@]}"; then
  echo "배포 파일에 기본 비밀번호/토큰이 들어 있습니다. 무작위 생성+주입으로 바꾸십시오." >&2; fail=1
fi

# 하드코딩된 비밀값 대입: PASSWORD/TOKEN/SECRET = '...' 형태.
# 환경변수 참조(${...}, process.env), 플레이스홀더(<...>, 예시 문구)는 제외합니다.
if git grep -nE "(ADMIN_PASSWORD|AGENT_TOKEN|PASSWORD|TOKEN|SECRET)[[:space:]]*[:=][[:space:]]*['\"][^'\"\$<{]{8,}['\"]" \
    -- deploy .github/workflows full-setup.sh full-setup.bat; then
  echo "배포 파일에 하드코딩된 비밀값으로 보이는 대입이 있습니다." >&2; fail=1
fi

exit "$fail"
