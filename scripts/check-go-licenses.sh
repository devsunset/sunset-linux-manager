#!/usr/bin/env bash
# Go 의존성 라이선스가 MIT/Apache-2.0 계열인지 검사합니다(상용 판매 안전 기준).
#
# 바이너리에 실제로 링크되는 의존성(go list -deps ./...)의 LICENSE
# 파일을 읽어 분류합니다. 라이선스를 확인할 수 없거나 허용 목록에
# 없는 의존성은 통과가 아니라 실패로 처리합니다.
# 허용: MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD,
#       Unlicense, CC0-1.0, BlueOak-1.0.0, Python-2.0
# 정책과 기록은 docs/licenses.md 를 참고하세요.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

GO_BIN="${GO:-go}"
command -v "$GO_BIN" >/dev/null 2>&1 || { echo "Go 툴체인이 필요합니다." >&2; exit 1; }

# 모듈 캐시에 라이선스 파일이 있도록 먼저 내려받습니다.
"$GO_BIN" mod download

classify() {
  # $1=라이선스 파일 경로 -> 라이선스 이름 출력 (모르면 빈 문자열)
  local file="$1"
  if grep -qi 'Apache License' "$file" && grep -qi 'Version 2\.0' "$file"; then
    echo "Apache-2.0"; return 0
  fi
  if grep -qi 'MIT License' "$file" \
     || grep -qi 'Permission is hereby granted, free of charge' "$file"; then
    echo "MIT"; return 0
  fi
  if grep -qi 'Redistribution and use in source and binary forms' "$file"; then
    if grep -qi 'Neither the name' "$file"; then
      echo "BSD-3-Clause"
    else
      echo "BSD-2-Clause"
    fi
    return 0
  fi
  if grep -qi 'Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee' "$file"; then
    echo "0BSD"; return 0
  fi
  if grep -qiE 'Permission to use, copy, modify, and(/or)? distribute' "$file"; then
    echo "ISC"; return 0
  fi
  if grep -qi 'Blue Oak Model License' "$file"; then
    echo "BlueOak-1.0.0"; return 0
  fi
  if grep -qi 'free and unencumbered software released into the public domain' "$file"; then
    echo "Unlicense"; return 0
  fi
  if grep -qi 'CC0 1\.0 Universal' "$file"; then
    echo "CC0-1.0"; return 0
  fi
  if grep -qi 'Python Software Foundation License' "$file"; then
    echo "Python-2.0"; return 0
  fi
  echo ""
}

# 메인 모듈(버전 없음)은 제외하고, 링크되는 모듈만 중복 없이 모읍니다.
MODULES="$("$GO_BIN" list -deps -f '{{if .Module}}{{if .Module.Version}}{{.Module.Path}} {{.Module.Version}} {{.Module.Dir}}{{end}}{{end}}' ./... | sort -u)"

checked=0
bad=0
while read -r path version dir; do
  [ -n "$path" ] || continue
  checked=$((checked + 1))
  license=""
  license_file=""
  if [ -n "$dir" ] && [ -d "$dir" ]; then
    for name in LICENSE LICENSE.txt LICENSE.md LICENCE LICENCE.txt COPYING COPYING.txt; do
      if [ -f "$dir/$name" ]; then
        license_file="$dir/$name"
        break
      fi
    done
  fi
  if [ -n "$license_file" ]; then
    license="$(classify "$license_file")"
  fi
  if [ -z "$license" ]; then
    echo "라이선스 확인 불가(실패): $path@$version"
    bad=$((bad + 1))
  else
    echo "$path@$version $license"
  fi
done <<EOF
$MODULES
EOF

echo "Go 의존성 ${checked}개 검사, 실패 ${bad}개"
[ "$bad" -eq 0 ]
