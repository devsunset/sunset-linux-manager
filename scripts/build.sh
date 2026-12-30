#!/usr/bin/env bash
# SUNSET Linux Manager 빌드 스크립트 (소스에서 바이너리 생성 전용)
#
# 역할 구분:
#   - 이 스크립트(scripts/build.sh): 소스를 빌드해 바이너리 파일만
#     만듭니다. 설치·기동은 하지 않습니다. Go+Node가 필요합니다.
#   - 설치 스크립트(full-setup.sh): 파일 하나만 내려받아 실행하면
#     릴리스 바이너리를 다운로드해 실행 폴더에 구동 환경을 갖추고
#     기동까지 합니다. --from-source 를 주면 이 빌드 스크립트를
#     이용해 소스 빌드 설치를 합니다.
#
#   콘솔(React) 빌드 -> internal/consoleassets/dist/ 로 복사(go:embed)
#   -> CGO_ENABLED=0 정적 Go 바이너리 빌드 -> 체크섬 파일 생성
#
# 사용법:
#   scripts/build.sh                    호스트 아키텍처로 빌드 (dist/)
#   scripts/build.sh --arch arm64       특정 아키텍처 (amd64|arm64)
#   scripts/build.sh --arch all         amd64+arm64 크로스 빌드
#   scripts/build.sh --version 1.0.0    버전 문자열 주입 (기본: git describe)
#   scripts/build.sh --out /tmp/out     산출물 디렉터리 (기본: dist/)
#   scripts/build.sh --skip-console     콘솔 빌드 생략 (이미 복사된 자산 사용)
#
# 환경변수: VERSION, OUT_DIR, GO (Go 실행 파일 경로) 로도 지정할 수 있습니다.
#
# 산출물:
#   dist/sunset-linux-manager-<버전>-linux-<arch>   아키텍처별 바이너리
#   dist/sunset-linux-manager                       단일 아키텍처 빌드 시 복사본
#   dist/SHA256SUMS                                 체크섬 (sha256sum -c 로 검증)
#
# 빌드가 끝나면 internal/consoleassets/dist/ 는 커밋된 placeholder 상태로
# 복원됩니다. 빌드 산출물이 작업 트리를 더럽히지 않습니다.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

ARCH=""
VERSION="${VERSION:-}"
OUT_DIR="${OUT_DIR:-dist}"
SKIP_CONSOLE=0

usage() { grep '^# ' "$0" | sed 's/^# //'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --arch) [ $# -ge 2 ] || { echo "--arch 값이 필요합니다." >&2; exit 2; }; ARCH="$2"; shift 2 ;;
    --arch=*) ARCH="${1#--arch=}"; shift ;;
    --version) [ $# -ge 2 ] || { echo "--version 값이 필요합니다." >&2; exit 2; }; VERSION="$2"; shift 2 ;;
    --version=*) VERSION="${1#--version=}"; shift ;;
    --out) [ $# -ge 2 ] || { echo "--out 값이 필요합니다." >&2; exit 2; }; OUT_DIR="$2"; shift 2 ;;
    --out=*) OUT_DIR="${1#--out=}"; shift ;;
    --skip-console) SKIP_CONSOLE=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) echo "알 수 없는 옵션입니다: $1 (--help 참고)" >&2; exit 2 ;;
  esac
done

log() { echo "[build] $*"; }
die() { echo "[build] 실패: $*" >&2; exit 1; }

# --- 도구 확인 ---------------------------------------------------------------
GO_BIN="${GO:-go}"
command -v "$GO_BIN" >/dev/null 2>&1 \
  || die "Go 툴체인이 필요합니다(go.mod 참고). GO 환경변수로 경로를 지정할 수 있습니다."
log "Go: $("$GO_BIN" version)"

if [ -z "$ARCH" ]; then
  ARCH="$("$GO_BIN" env GOARCH)"
fi
case "$ARCH" in
  amd64|arm64) ARCHES=("$ARCH") ;;
  all) ARCHES=(amd64 arm64) ;;
  *) die "지원하지 않는 아키텍처입니다: $ARCH (amd64|arm64|all)" ;;
esac

if [ -z "$VERSION" ]; then
  VERSION="$(git describe --tags --always --dirty 2>/dev/null || echo dev)"
fi
case "$VERSION" in
  *[!A-Za-z0-9._+-]*|'') die "버전 문자열 형식이 올바르지 않습니다: $VERSION" ;;
esac
log "버전: $VERSION, 대상: linux/${ARCHES[*]}"

# --- 콘솔 빌드 + embed 자산 복사 (종료 시 placeholder 복원) -------------------
ASSETS_DIR="internal/consoleassets/dist"
BACKUP_DIR=""
restore_assets() {
  if [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ]; then
    rm -rf "$ASSETS_DIR"
    mkdir -p "$ASSETS_DIR"
    cp -a "$BACKUP_DIR/." "$ASSETS_DIR/"
    rm -rf "$BACKUP_DIR"
    BACKUP_DIR=""
  fi
}
trap restore_assets EXIT

if [ "$SKIP_CONSOLE" -eq 0 ]; then
  command -v npm >/dev/null 2>&1 || die "콘솔 빌드에 Node.js/npm이 필요합니다. 건너뛰려면 --skip-console 을 쓰세요."
  if [ ! -d node_modules ]; then
    log "의존성을 설치합니다(npm ci)..."
    npm ci --no-audit --no-fund
  fi
  log "콘솔을 빌드합니다..."
  npm run build -w @sunset-linux/console
  [ -f apps/console/dist/index.html ] || die "콘솔 빌드 결과(apps/console/dist/index.html)가 없습니다."

  # 원래 자산(placeholder)을 백업해 두고, 빌드 종료 시 그대로 복원합니다.
  BACKUP_DIR="$(mktemp -d)"
  cp -a "$ASSETS_DIR/." "$BACKUP_DIR/"
  rm -rf "$ASSETS_DIR"
  mkdir -p "$ASSETS_DIR"
  cp -a apps/console/dist/. "$ASSETS_DIR/"
  log "콘솔 자산을 $ASSETS_DIR 에 복사했습니다(embed)."
else
  log "콘솔 빌드를 건너뜁니다(--skip-console). 현재 $ASSETS_DIR 자산을 그대로 내장합니다."
fi

# --- Go 바이너리 빌드 ---------------------------------------------------------
mkdir -p "$OUT_DIR"
HOST_ARCH="$("$GO_BIN" env GOARCH)"
for arch in "${ARCHES[@]}"; do
  out="$OUT_DIR/sunset-linux-manager-$VERSION-linux-$arch"
  log "빌드: $out"
  CGO_ENABLED=0 GOOS=linux GOARCH="$arch" "$GO_BIN" build \
    -trimpath \
    -ldflags "-s -w -X main.Version=$VERSION" \
    -o "$out" \
    ./cmd/sunset-linux-manager
  chmod 0755 "$out"
  if [ "$arch" = "$HOST_ARCH" ] && [ "$(uname -s)" = "Linux" ]; then
    "$out" version >/dev/null || die "빌드된 바이너리가 version 명령에 응답하지 않습니다: $out"
    log "확인: $("$out" version)"
  fi
done

# 단일 아키텍처 빌드에서는 설치 스크립트가 바로 찾을 수 있게 고정 이름 복사본을 둡니다.
if [ "${#ARCHES[@]}" -eq 1 ]; then
  cp -a "$OUT_DIR/sunset-linux-manager-$VERSION-linux-${ARCHES[0]}" "$OUT_DIR/sunset-linux-manager"
fi

# --- 체크섬 -------------------------------------------------------------------
checksum_file="$OUT_DIR/SHA256SUMS"
: > "$checksum_file.tmp"
for arch in "${ARCHES[@]}"; do
  name="sunset-linux-manager-$VERSION-linux-$arch"
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$OUT_DIR" && sha256sum "$name") >> "$checksum_file.tmp"
  elif command -v shasum >/dev/null 2>&1; then
    (cd "$OUT_DIR" && shasum -a 256 "$name") >> "$checksum_file.tmp"
  else
    rm -f "$checksum_file.tmp"
    die "sha256sum/shasum이 없어 체크섬을 만들 수 없습니다."
  fi
done
mv "$checksum_file.tmp" "$checksum_file"

restore_assets
trap - EXIT
log "완료: $OUT_DIR/ (체크섬: $checksum_file)"
ls -l "$OUT_DIR"
