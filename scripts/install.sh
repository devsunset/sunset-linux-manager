#!/usr/bin/env bash
# SUNSET Linux Manager 리눅스 호스트 설치 (단일 바이너리 + systemd)
#
# 사용법:
#   sudo scripts/install.sh                 최신 릴리스 바이너리를 내려받아 설치 (기본)
#   sudo scripts/install.sh --version v1.0.0  특정 릴리스 버전 고정 설치
#   sudo scripts/install.sh --from-source   소스에서 빌드한 뒤 설치 (Go+Node 필요)
#   sudo scripts/install.sh --binary PATH   지정한 바이너리 설치
#   sudo scripts/install.sh --port 3300     콘솔 포트 지정 (기본 3300)
#   sudo scripts/install.sh --skip-systemd  파일만 설치 (서비스 등록 생략)
#   scripts/install.sh --download-only --out dist
#                                           설치 없이 릴리스 바이너리만 내려받아
#                                           체크섬 검증 후 dist/ 에 둠 (root 불필요)
#
# 기본 다운로드 설치는 고객 리눅스에 Go/Node가 없어도 됩니다.
# 아키텍처(amd64/arm64)를 자동 감지해 GitHub Release 자산을 내려받고,
# SHA256SUMS 체크섬이 일치할 때만 설치합니다. 네트워크가 막힌 환경에서는
# --from-source 로 소스 빌드 설치를 쓰세요.
# 환경변수: SLM_VERSION(버전 고정), SLM_RELEASE_BASE_URL(미러 주소),
#           SLM_RELEASE_API_URL(최신 릴리스 조회 주소)
#
# 하는 일:
#   - 바이너리를 /usr/local/bin/sunset-linux-manager 에 설치 (0755)
#   - 전용 비특권 계정 sunset-manager 생성 (로그인 불가)
#   - 데이터/소켓 디렉터리와 권한 설정
#   - systemd 유닛 2개 설치: serve(비특권+하드닝), agent(root+하드닝)
#   - AGENT_TOKEN/관리자 비밀번호를 CSPRNG로 무작위 생성해
#     /etc/sunset-linux-manager/{server,agent}.env 에 0600으로 저장
#     (기본 비밀번호·기본 토큰은 없습니다. 데모 계정도 만들지 않습니다)
#   - 서비스 재시작 후 헬스 체크까지 확인
#
# 여러 번 실행해도 안전합니다(멱등). 기존 비밀값과 수동으로 고친 환경
# 값은 보존하고, 빠진 키만 보완합니다. 관리자 비밀번호는 새로 생성한
# 경우에만 완료 안내에서 한 번 표시됩니다.
#
# 빌드는 root로 하지 않습니다. --build 시 sudo를 호출한 일반 계정으로
# 빌드합니다. 제거는 scripts/uninstall.sh 를 쓰세요.
#
# SLM_INSTALL_ROOT 환경변수를 지정하면 모든 경로 앞에 접두사를 붙여
# 설치합니다(패키징·테스트용 DESTDIR 방식). 이 경우 계정 생성과
# systemd 등록은 건너뜁니다.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PREFIX="${SLM_INSTALL_ROOT:-}"

BIN_DIR="$PREFIX/usr/local/bin"
ETC_DIR="$PREFIX/etc/sunset-linux-manager"
SERVER_STATE="$PREFIX/var/lib/sunset-linux-manager-server"
AGENT_STATE="$PREFIX/var/lib/sunset-linux-manager"
RUN_DIR="$PREFIX/run/sunset-linux-manager"
UNIT_DIR="$PREFIX/etc/systemd/system"
BIN_DEST="$BIN_DIR/sunset-linux-manager"

# 환경 파일과 유닛에 기록되는 정규 경로(접두사 없음)
CANON_SOCKET="/run/sunset-linux-manager/agent.sock"
CANON_SERVER_STATE="/var/lib/sunset-linux-manager-server"
CANON_AGENT_STATE_FILE="/var/lib/sunset-linux-manager/agent-state.json"

BINARY=""
FORCE_BUILD=0
SKIP_SYSTEMD=0
PORT=""
VERSION="${SLM_VERSION:-}"
DOWNLOAD_ONLY=0
OUT_DIR=""
DOWNLOAD_TMP=""
RELEASE_BASE_URL="${SLM_RELEASE_BASE_URL:-https://github.com/devsunset/sunset-linux-manager/releases}"
RELEASE_API_URL="${SLM_RELEASE_API_URL:-https://api.github.com/repos/devsunset/sunset-linux-manager/releases/latest}"

usage() { grep '^# ' "$0" | sed 's/^# //'; }
log() { echo "[install] $*"; }
warn() { echo "[install] 주의: $*" >&2; }
die() { echo "[install] 실패: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --binary) [ $# -ge 2 ] || die "--binary 값이 필요합니다."; BINARY="$2"; shift 2 ;;
    --binary=*) BINARY="${1#--binary=}"; shift ;;
    --build|--from-source) FORCE_BUILD=1; shift ;;
    --version) [ $# -ge 2 ] || die "--version 값이 필요합니다."; VERSION="$2"; shift 2 ;;
    --version=*) VERSION="${1#--version=}"; shift ;;
    --download-only) DOWNLOAD_ONLY=1; shift ;;
    --out) [ $# -ge 2 ] || die "--out 값이 필요합니다."; OUT_DIR="$2"; shift 2 ;;
    --out=*) OUT_DIR="${1#--out=}"; shift ;;
    --port) [ $# -ge 2 ] || die "--port 값이 필요합니다."; PORT="$2"; shift 2 ;;
    --port=*) PORT="${1#--port=}"; shift ;;
    --skip-systemd) SKIP_SYSTEMD=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) die "알 수 없는 옵션입니다: $1 (--help 참고)" ;;
  esac
done

if [ -n "$PORT" ]; then
  case "$PORT" in
    ''|*[!0-9]*) die "--port 값이 올바르지 않습니다: $PORT" ;;
  esac
  if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
    die "--port 범위는 1~65535입니다: $PORT"
  fi
fi

case "$PREFIX" in
  '') ;;
  /*) log "접두사 설치 모드: $PREFIX (계정 생성·systemd 등록 생략)" ;;
  *) die "SLM_INSTALL_ROOT는 절대 경로여야 합니다: $PREFIX" ;;
esac

if [ "$DOWNLOAD_ONLY" -eq 1 ]; then
  [ -z "$BINARY" ] || die "--download-only 와 --binary 는 함께 쓸 수 없습니다."
  [ "$FORCE_BUILD" -eq 0 ] || die "--download-only 와 --from-source 는 함께 쓸 수 없습니다."
  [ -z "$PORT" ] || die "--download-only 와 --port 는 함께 쓸 수 없습니다."
elif [ -n "$BINARY" ] && [ "$FORCE_BUILD" -eq 1 ]; then
  die "--binary 와 --from-source 는 함께 쓸 수 없습니다."
elif [ -n "$BINARY" ] && [ -n "$VERSION" ]; then
  die "--binary 와 --version 은 함께 쓸 수 없습니다. 지정한 바이너리를 그대로 설치합니다."
elif [ "$FORCE_BUILD" -eq 1 ] && [ -n "$VERSION" ]; then
  die "--from-source 와 --version 은 함께 쓸 수 없습니다. 소스 빌드 버전은 체크아웃 상태로 정해집니다."
fi

if [ -z "$PREFIX" ] && [ "$DOWNLOAD_ONLY" -eq 0 ]; then
  [ "$(uname -s)" = "Linux" ] || die "리눅스 호스트 전용입니다. Windows/macOS 체험은 full-setup.bat 또는 Podman 구성을 쓰세요(docs/deployment.md)."
  [ "$(id -u)" -eq 0 ] || die "root 권한이 필요합니다: sudo $0"
  if [ "$SKIP_SYSTEMD" -eq 0 ]; then
    command -v systemctl >/dev/null 2>&1 || die "systemctl이 없습니다. 파일만 설치하려면 --skip-systemd 를 쓰세요."
    [ -d /run/systemd/system ] || die "systemd가 실행 중이 아닙니다. 파일만 설치하려면 --skip-systemd 를 쓰세요."
  fi
fi

host_arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo amd64 ;;
    aarch64|arm64) echo arm64 ;;
    *) echo "" ;;
  esac
}

random_secret() {
  # CSPRNG: openssl rand 또는 /dev/urandom. $1=바이트 수, hex로 출력합니다.
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$1"
  else
    head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'
    echo
  fi
}

# --- 릴리스 바이너리 다운로드 ---------------------------------------------------
# 기본 설치 경로입니다. 고객 리눅스에 Go/Node가 없어도 됩니다.
# 체크섬이 일치하지 않으면 설치를 거부합니다.
fetch_file() {
  # $1=URL $2=저장 경로. 실패하면 0이 아닌 값으로 돌아갑니다.
  local url="$1" dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 15 \
      -A "sunset-linux-manager-installer" -o "$dest.tmp" "$url" \
      && mv "$dest.tmp" "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -q --tries=3 --timeout=30 \
      --header="User-Agent: sunset-linux-manager-installer" \
      -O "$dest.tmp" "$url" && mv "$dest.tmp" "$dest"
  else
    die "다운로드에 curl 또는 wget이 필요합니다. 설치한 뒤 다시 실행하거나, --from-source 로 소스 빌드 설치를 쓰세요."
  fi
}

fetch_stdout() {
  # $1=URL. 본문을 표준출력으로 냅니다.
  local url="$1"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 15 \
      -A "sunset-linux-manager-installer" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -q --tries=3 --timeout=30 \
      --header="User-Agent: sunset-linux-manager-installer" -O - "$url"
  else
    die "다운로드에 curl 또는 wget이 필요합니다. 설치한 뒤 다시 실행하거나, --from-source 로 소스 빌드 설치를 쓰세요."
  fi
}

normalize_version() {
  # $1=입력 버전(1.0.0 또는 v1.0.0) -> v1.0.0 형태를 출력합니다.
  local v="$1"
  case "$v" in v*) ;; *) v="v$v" ;; esac
  case "$v" in
    v[0-9]*.[0-9]*.[0-9]*)
      case "$v" in
        *[!0-9A-Za-z.+-]*) die "버전 형식이 올바르지 않습니다: $1 (예: v1.0.0)" ;;
      esac
      ;;
    *) die "버전 형식이 올바르지 않습니다: $1 (예: v1.0.0)" ;;
  esac
  echo "$v"
}

resolve_release_tag() {
  if [ -n "$VERSION" ]; then
    normalize_version "$VERSION"
    return 0
  fi
  local body tag
  body="$(fetch_stdout "$RELEASE_API_URL")" \
    || die "최신 릴리스 정보를 가져오지 못했습니다($RELEASE_API_URL). 네트워크·프록시를 확인하거나, --version vX.Y.Z 로 버전을 고정하거나, --from-source 로 소스 빌드 설치를 쓰세요."
  tag="$(printf '%s' "$body" \
    | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
    | head -n 1)"
  [ -n "$tag" ] \
    || die "최신 릴리스 태그를 찾지 못했습니다. --version vX.Y.Z 로 버전을 고정하거나, --from-source 로 소스 빌드 설치를 쓰세요."
  normalize_version "$tag"
}

sha256_of() {
  # $1=파일 -> 소문자 hex 체크섬
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | awk '{print $NF}'
  else
    die "체크섬 검증에 sha256sum/shasum/openssl 중 하나가 필요합니다."
  fi
}

# 릴리스 바이너리를 $1 디렉터리에 내려받아 검증하고,
# DOWNLOADED_BINARY에 버전 이름 바이너리 경로를 넣습니다.
DOWNLOADED_BINARY=""
download_release_binary() {
  local dest_dir="$1" arch tag asset base tmp expected actual
  arch="$(host_arch)"
  [ -n "$arch" ] || die "지원하지 않는 아키텍처입니다: $(uname -m) (amd64/arm64만 릴리스 바이너리를 제공합니다). --from-source 로 소스 빌드 설치를 쓰세요."
  tag="$(resolve_release_tag)"
  asset="sunset-linux-manager-$tag-linux-$arch"
  base="${RELEASE_BASE_URL%/}/download/$tag"
  tmp="$(mktemp -d)"
  log "릴리스 바이너리를 내려받습니다: $asset ($tag)"
  if ! fetch_file "$base/$asset" "$tmp/$asset"; then
    rm -rf "$tmp"
    die "릴리스 바이너리 다운로드에 실패했습니다: $base/$asset 네트워크·프록시를 확인하거나, --version 으로 다른 버전을 지정하거나, --from-source 로 소스 빌드 설치를 쓰세요."
  fi
  if ! fetch_file "$base/SHA256SUMS" "$tmp/SHA256SUMS"; then
    rm -rf "$tmp"
    die "체크섬 파일 다운로드에 실패했습니다: $base/SHA256SUMS 체크섬을 검증할 수 없어 설치를 중단합니다. 네트워크를 확인하거나 --from-source 로 소스 빌드 설치를 쓰세요."
  fi
  expected="$(awk -v n="$asset" '$2 == n || $2 == "*" n {print $1; exit}' "$tmp/SHA256SUMS")"
  if [ -z "$expected" ]; then
    rm -rf "$tmp"
    die "SHA256SUMS에 $asset 항목이 없습니다. 설치를 거부합니다."
  fi
  actual="$(sha256_of "$tmp/$asset")"
  if [ "$(printf '%s' "$expected" | tr 'A-F' 'a-f')" != "$(printf '%s' "$actual" | tr 'A-F' 'a-f')" ]; then
    rm -rf "$tmp"
    die "체크섬이 일치하지 않아 설치를 거부합니다: $asset (기대 $expected, 실제 $actual). 다시 내려받거나 --from-source 로 소스 빌드 설치를 쓰세요."
  fi
  log "체크섬 검증 통과: $asset"
  mkdir -p "$dest_dir"
  install -m 0755 "$tmp/$asset" "$dest_dir/$asset"
  install -m 0644 "$tmp/SHA256SUMS" "$dest_dir/SHA256SUMS"
  install -m 0755 "$tmp/$asset" "$dest_dir/sunset-linux-manager"
  rm -rf "$tmp"
  DOWNLOADED_BINARY="$dest_dir/$asset"
}

# --- 바이너리 확보 -------------------------------------------------------------
build_from_source() {
  [ -f "$ROOT/scripts/build.sh" ] || die "빌드 스크립트가 없습니다: $ROOT/scripts/build.sh (바이너리를 --binary 로 지정하세요)"
  local arch
  arch="$(host_arch)"
  [ -n "$arch" ] || die "지원하지 않는 아키텍처입니다: $(uname -m) (amd64/arm64만 지원)"
  if [ "$(id -u)" -eq 0 ]; then
    # root 빌드 금지: sudo 호출 계정으로 빌드합니다.
    local build_user="${SUDO_USER:-}"
    if [ -z "$build_user" ] || [ "$build_user" = "root" ]; then
      die "바이너리가 없고 root로는 빌드하지 않습니다. 일반 계정으로 먼저 빌드하세요: scripts/build.sh (그 뒤 sudo $0)"
    fi
    log "소스에서 빌드합니다(계정: $build_user, root 아님)..."
    local build_home
    build_home="$(getent passwd "$build_user" | cut -d: -f6)"
    runuser -u "$build_user" -- env HOME="$build_home" PATH="$PATH" \
      bash "$ROOT/scripts/build.sh" --arch "$arch"
  else
    log "소스에서 빌드합니다..."
    bash "$ROOT/scripts/build.sh" --arch "$arch"
  fi
}

if [ "$DOWNLOAD_ONLY" -eq 1 ]; then
  download_release_binary "${OUT_DIR:-$ROOT/dist}"
  log "다운로드 완료: $DOWNLOADED_BINARY (고정 이름 복사본: ${OUT_DIR:-$ROOT/dist}/sunset-linux-manager)"
  echo "$DOWNLOADED_BINARY"
  exit 0
elif [ "$FORCE_BUILD" -eq 1 ]; then
  build_from_source
  BINARY="$ROOT/dist/sunset-linux-manager"
elif [ -z "$BINARY" ]; then
  # 기본 경로: 미리 빌드된 릴리스 바이너리 다운로드 (Go/Node 불필요)
  DOWNLOAD_TMP="$(mktemp -d)"
  download_release_binary "$DOWNLOAD_TMP"
  BINARY="$DOWNLOADED_BINARY"
fi
[ -f "$BINARY" ] || die "바이너리를 찾을 수 없습니다: $BINARY"
[ -x "$BINARY" ] || chmod 0755 "$BINARY" 2>/dev/null || die "바이너리에 실행 권한이 없습니다: $BINARY"
log "바이너리: $BINARY"

# 체크섬 파일이 바이너리 옆에 있으면 검증합니다.
BIN_DIRNAME="$(cd "$(dirname "$BINARY")" && pwd)"
BIN_BASENAME="$(basename "$BINARY")"
if [ -f "$BIN_DIRNAME/SHA256SUMS" ]; then
  if command -v sha256sum >/dev/null 2>&1; then
    if grep -q " $BIN_BASENAME\$" "$BIN_DIRNAME/SHA256SUMS"; then
      (cd "$BIN_DIRNAME" && sha256sum -c --ignore-missing SHA256SUMS >/dev/null) \
        || die "체크섬 검증에 실패했습니다: $BIN_DIRNAME/SHA256SUMS"
      log "체크섬 검증 통과: $BIN_BASENAME"
    fi
  else
    warn "sha256sum이 없어 체크섬 검증을 건너뜁니다."
  fi
fi

# 아키텍처가 맞는지 version 명령으로 확인합니다(접두사 모드에서는 생략).
if [ -z "$PREFIX" ]; then
  VERSION_OUT="$("$BINARY" version 2>/dev/null)" \
    || die "바이너리를 실행할 수 없습니다(아키텍처 불일치 가능: 호스트 $(uname -m)). 맞는 아키텍처 바이너리를 지정하세요."
  log "확인: $VERSION_OUT"
fi

# --- 전용 계정 -----------------------------------------------------------------
if [ -z "$PREFIX" ]; then
  getent group sunset-manager >/dev/null 2>&1 || groupadd --system sunset-manager
  if ! id sunset-manager >/dev/null 2>&1; then
    NOLOGIN="/usr/sbin/nologin"
    [ -x "$NOLOGIN" ] || NOLOGIN="/sbin/nologin"
    [ -x "$NOLOGIN" ] || NOLOGIN="/bin/false"
    useradd --system --gid sunset-manager \
      --home-dir "$CANON_SERVER_STATE" --shell "$NOLOGIN" sunset-manager
    log "전용 계정 sunset-manager를 생성했습니다(로그인 불가)."
  fi
fi

# --- 디렉터리와 권한 -------------------------------------------------------------
mk_dir() {
  # $1=mode $2=owner $3=group $4=path (접두사 모드에서는 소유권을 바꾸지 않음)
  install -d -m "$1" "$4"
  if [ -z "$PREFIX" ]; then
    chown "$2:$3" "$4"
  fi
}
mk_dir 0755 root root "$BIN_DIR"
mk_dir 0750 root root "$ETC_DIR"
mk_dir 0750 sunset-manager sunset-manager "$SERVER_STATE"
mk_dir 0750 root sunset-manager "$AGENT_STATE"
mk_dir 0770 root sunset-manager "$RUN_DIR"
mk_dir 0755 root root "$UNIT_DIR"

# --- 비밀값 (기존 값 보존) -------------------------------------------------------
AGENT_ENV="$ETC_DIR/agent.env"
SERVER_ENV="$ETC_DIR/server.env"
LEGACY_TOKEN_FILE="$ETC_DIR/agent-token"

read_env_key() {
  # $1=file $2=key -> 마지막 값 (없으면 빈 문자열)
  [ -f "$1" ] || return 0
  sed -n "s/^$2=//p" "$1" | tail -n 1
}

TOKEN="$(read_env_key "$AGENT_ENV" AGENT_TOKEN)"
[ -n "$TOKEN" ] || TOKEN="$(read_env_key "$SERVER_ENV" AGENT_TOKEN)"
if [ -z "$TOKEN" ] && [ -s "$LEGACY_TOKEN_FILE" ]; then
  TOKEN="$(tr -d ' \n' < "$LEGACY_TOKEN_FILE")"
  [ -n "$TOKEN" ] && log "기존 토큰 파일의 값을 이어받았습니다."
fi
if [ "${#TOKEN}" -lt 16 ]; then
  if [ -n "$TOKEN" ]; then
    warn "기존 AGENT_TOKEN이 너무 짧아(16자 미만) 새로 생성합니다. 서버/에이전트가 함께 재시작됩니다."
  fi
  TOKEN="$(random_secret 32)"
  log "에이전트 토큰을 새로 생성했습니다."
fi

NEW_ADMIN_PASSWORD=""
ADMIN_PASSWORD_VALUE="$(read_env_key "$SERVER_ENV" ADMIN_PASSWORD)"
if [ -z "$ADMIN_PASSWORD_VALUE" ]; then
  NEW_ADMIN_PASSWORD="$(random_secret 12)"
  ADMIN_PASSWORD_VALUE="$NEW_ADMIN_PASSWORD"
  log "초기 관리자 비밀번호를 무작위로 생성했습니다."
fi

# --- 환경 파일 쓰기 (수동 설정 보존, 빠진 키만 보완) ------------------------------
# 작업 사본을 만들어 키를 맞춘 뒤 0600으로 원자적으로 교체합니다.
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"; if [ -n "$DOWNLOAD_TMP" ]; then rm -rf "$DOWNLOAD_TMP"; fi' EXIT

set_key() {
  # $1=file $2=key $3=value (기존 값 교체, 없으면 추가)
  local file="$1" key="$2" value="$3"
  if grep -q "^$key=" "$file" 2>/dev/null; then
    SLM_VALUE="$value" awk -v k="$key" '
      BEGIN { v = ENVIRON["SLM_VALUE"] }
      index($0, k "=") == 1 { print k "=" v; next }
      { print }
    ' "$file" > "$file.tmp"
    cat "$file.tmp" > "$file"
    rm -f "$file.tmp"
  else
    echo "$key=$value" >> "$file"
  fi
}
ensure_key() {
  # $1=file $2=key $3=value (키가 없을 때만 추가)
  grep -q "^$2=" "$1" 2>/dev/null || echo "$2=$3" >> "$1"
}

for pair in "agent:$AGENT_ENV" "server:$SERVER_ENV"; do
  name="${pair%%:*}"
  src="${pair#*:}"
  if [ -f "$src" ]; then
    cp -a "$src" "$WORK_DIR/$name.env"
  else
    : > "$WORK_DIR/$name.env"
  fi
done

set_key "$WORK_DIR/agent.env" AGENT_MODE host
set_key "$WORK_DIR/agent.env" AGENT_SOCKET "$CANON_SOCKET"
ensure_key "$WORK_DIR/agent.env" AGENT_STATE_FILE "$CANON_AGENT_STATE_FILE"
set_key "$WORK_DIR/agent.env" AGENT_TOKEN "$TOKEN"

ensure_key "$WORK_DIR/server.env" SERVER_HOST 127.0.0.1
if [ -n "$PORT" ]; then
  set_key "$WORK_DIR/server.env" SERVER_PORT "$PORT"
else
  ensure_key "$WORK_DIR/server.env" SERVER_PORT 3300
fi
ensure_key "$WORK_DIR/server.env" DATA_DIR "$CANON_SERVER_STATE"
ensure_key "$WORK_DIR/server.env" FILES_ROOT "$CANON_SERVER_STATE/files"
set_key "$WORK_DIR/server.env" AGENT_SOCKET "$CANON_SOCKET"
ensure_key "$WORK_DIR/server.env" ADMIN_USERNAME admin
set_key "$WORK_DIR/server.env" ADMIN_PASSWORD "$ADMIN_PASSWORD_VALUE"
# 운영 설치에서는 데모 계정/데모 모드를 켜지 않습니다.
set_key "$WORK_DIR/server.env" SEED_DEMO 0
set_key "$WORK_DIR/server.env" DEMO_MODE 0
set_key "$WORK_DIR/server.env" AGENT_TOKEN "$TOKEN"

install -m 0600 "$WORK_DIR/agent.env" "$AGENT_ENV.tmp"
mv "$AGENT_ENV.tmp" "$AGENT_ENV"
install -m 0600 "$WORK_DIR/server.env" "$SERVER_ENV.tmp"
mv "$SERVER_ENV.tmp" "$SERVER_ENV"
if [ -z "$PREFIX" ]; then
  chown root:root "$AGENT_ENV" "$SERVER_ENV"
fi
log "환경 파일을 저장했습니다(0600): $ETC_DIR/{agent,server}.env"

# 토큰이 환경 파일로 이전됐으므로 옛 토큰 파일은 제거합니다.
if [ -f "$LEGACY_TOKEN_FILE" ]; then
  rm -f "$LEGACY_TOKEN_FILE"
  log "옛 토큰 파일을 제거했습니다(토큰은 환경 파일에만 보관)."
fi

SERVER_HOST_VALUE="$(read_env_key "$SERVER_ENV" SERVER_HOST)"
case "$SERVER_HOST_VALUE" in
  127.0.0.1|::1|localhost|'') ;;
  *) warn "SERVER_HOST=$SERVER_HOST_VALUE 로 외부 바인딩 상태입니다. 앞단 TLS 리버스 프록시 없이 평문 HTTP로 열지 마세요(docs/deployment.md)." ;;
esac

# --- 바이너리 설치 (원자적 교체, 이전 버전 백업) ----------------------------------
BIN_SRC_ABS="$(cd "$(dirname "$BINARY")" && pwd)/$(basename "$BINARY")"
if [ "$BIN_SRC_ABS" = "$BIN_DEST" ]; then
  log "바이너리가 이미 설치 위치에 있습니다: $BIN_DEST"
else
  if [ -f "$BIN_DEST" ]; then
    cp -a "$BIN_DEST" "$BIN_DEST.bak"
    log "이전 바이너리를 백업했습니다: $BIN_DEST.bak"
  fi
  install -m 0755 "$BINARY" "$BIN_DIR/.sunset-linux-manager.tmp.$$"
  mv "$BIN_DIR/.sunset-linux-manager.tmp.$$" "$BIN_DEST"
  log "바이너리를 설치했습니다: $BIN_DEST"
fi

# --- systemd 유닛 ------------------------------------------------------------------
# 저장소 트리가 있으면 deploy/systemd/ 의 유닛 파일을 쓰고, 바이너리와
# 이 스크립트만 있는 단독 설치에서는 내장된 동일 내용을 씁니다.
# 두 내용은 CI(scripts/check-unit-sync.sh)가 일치하는지 검사합니다.
write_unit() {
  # $1=유닛 이름
  local unit="$1" dest="$UNIT_DIR/$1"
  if [ -f "$ROOT/deploy/systemd/$unit" ]; then
    install -m 0644 "$ROOT/deploy/systemd/$unit" "$dest"
    return 0
  fi
  case "$unit" in
    sunset-linux-manager-server.service)
      cat > "$dest" <<'UNIT_SERVER'
[Unit]
Description=SUNSET Linux Manager console+API (non-privileged)
Documentation=https://github.com/devsunset/sunset-linux-manager
After=network-online.target sunset-linux-manager-agent.service
Wants=network-online.target sunset-linux-manager-agent.service

[Service]
Type=simple
# 콘솔+API는 전용 비특권 계정으로만 돕니다. root로 바꾸지 마세요.
# 바이너리 자체도 root 실행을 거부합니다.
User=sunset-manager
Group=sunset-manager
# server.env는 0600(root 전용)입니다. systemd가 root로 읽어 주입하므로
# 비특권 계정으로 실행해도 동작하고, 비밀값이 계정에 노출되지 않습니다.
EnvironmentFile=/etc/sunset-linux-manager/server.env
ExecStart=/usr/local/bin/sunset-linux-manager serve
Restart=on-failure
RestartSec=3
StateDirectory=sunset-linux-manager-server
StateDirectoryMode=0750
UMask=0027
LimitNOFILE=8192
# 하드닝: 상태 디렉터리만 쓰기 허용, 나머지는 읽기 전용입니다.
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/sunset-linux-manager-server
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectHostname=true
ProtectClock=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
RestrictRealtime=true
RestrictSUIDSGID=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
CapabilityBoundingSet=
SystemCallArchitectures=native
LockPersonality=true
MemoryMax=1G
CPUQuota=200%
TasksMax=512

[Install]
WantedBy=multi-user.target
UNIT_SERVER
      ;;
    sunset-linux-manager-agent.service)
      cat > "$dest" <<'UNIT_AGENT'
[Unit]
Description=SUNSET Linux Manager privileged agent (allowlist only)
Documentation=https://github.com/devsunset/sunset-linux-manager
After=network.target

[Service]
Type=simple
# 에이전트만 root로 돕니다. 콘솔+API는 절대 root로 돌리지 마세요.
User=root
Group=sunset-manager
# agent.env는 root 전용(0600)입니다. 토큰을 서버 외에 노출하지 마세요.
EnvironmentFile=/etc/sunset-linux-manager/agent.env
ExecStart=/usr/local/bin/sunset-linux-manager agent
Restart=on-failure
RestartSec=3
RuntimeDirectory=sunset-linux-manager
RuntimeDirectoryMode=0770
StateDirectory=sunset-linux-manager
StateDirectoryMode=0750
UMask=0007
LimitNOFILE=8192
# 하드닝: 계정 파일과 홈 디렉터리는 써야 하므로 그 범위만 엽니다.
# /etc 전체를 여는 이유: useradd/usermod/chpasswd가 임시 파일을 만들고
# rename으로 교체하므로, 파일 단위 bind mount만으로는 동작하지 않습니다.
# 대신 에이전트와 무관한 민감 경로는 InaccessiblePaths로 다시 닫습니다.
# NoNewPrivileges는 켜지 않습니다. 터미널 세션이 본인 계정으로 강등한 뒤
# sudo 같은 setuid 명령을 쓸 수 있어야 하기 때문입니다.
ProtectSystem=strict
ReadWritePaths=/etc /home /var/lib/sunset-linux-manager /run/sunset-linux-manager
InaccessiblePaths=/etc/ssh /etc/sudoers /etc/sudoers.d /etc/cron.d /etc/cron.daily /etc/cron.hourly /etc/cron.weekly /etc/cron.monthly /etc/systemd/system
ProtectHome=false
PrivateTmp=true
ProtectHostname=true
ProtectClock=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
RestrictRealtime=true
RestrictSUIDSGID=false
LockPersonality=true
MemoryMax=512M
CPUQuota=100%
TasksMax=256

[Install]
WantedBy=multi-user.target
UNIT_AGENT
      ;;
    *) die "알 수 없는 유닛입니다: $unit" ;;
  esac
  chmod 0644 "$dest"
}
write_unit sunset-linux-manager-agent.service
write_unit sunset-linux-manager-server.service
log "systemd 유닛을 설치했습니다: $UNIT_DIR/sunset-linux-manager-{agent,server}.service"

# --- 서비스 등록·재시작·헬스 체크 ---------------------------------------------------
PORT_VALUE="$(read_env_key "$SERVER_ENV" SERVER_PORT)"
PORT_VALUE="${PORT_VALUE:-3300}"
ADMIN_USER_VALUE="$(read_env_key "$SERVER_ENV" ADMIN_USERNAME)"
ADMIN_USER_VALUE="${ADMIN_USER_VALUE:-admin}"

if [ -n "$PREFIX" ] || [ "$SKIP_SYSTEMD" -eq 1 ]; then
  log "systemd 등록을 건너뜁니다. 수동으로 등록하려면:"
  echo "  sudo systemctl daemon-reload"
  echo "  sudo systemctl enable --now sunset-linux-manager-agent.service sunset-linux-manager-server.service"
else
  systemctl daemon-reload
  systemctl enable sunset-linux-manager-agent.service sunset-linux-manager-server.service >/dev/null
  # 재실행 시에도 새 바이너리·설정이 반영되도록 항상 재시작합니다.
  systemctl restart sunset-linux-manager-agent.service
  systemctl restart sunset-linux-manager-server.service

  log "헬스 체크를 기다립니다: http://127.0.0.1:$PORT_VALUE/api/health"
  HEALTHY=0
  for _ in $(seq 1 30); do
    if command -v curl >/dev/null 2>&1; then
      if curl -fsS "http://127.0.0.1:$PORT_VALUE/api/health" >/dev/null 2>&1; then HEALTHY=1; break; fi
    elif command -v wget >/dev/null 2>&1; then
      if wget -q -O /dev/null "http://127.0.0.1:$PORT_VALUE/api/health" 2>/dev/null; then HEALTHY=1; break; fi
    else
      warn "curl/wget이 없어 헬스 체크를 건너뜁니다. 브라우저로 접속해 확인하세요."
      HEALTHY=1; break
    fi
    sleep 2
  done
  if [ "$HEALTHY" -ne 1 ]; then
    systemctl --no-pager --full status \
      sunset-linux-manager-agent.service sunset-linux-manager-server.service >&2 || true
    die "헬스 체크에 실패했습니다. journalctl -u sunset-linux-manager-server -u sunset-linux-manager-agent 로 로그를 확인하세요."
  fi
  [ -S "$RUN_DIR/agent.sock" ] \
    || die "에이전트 소켓이 없습니다: $RUN_DIR/agent.sock (journalctl -u sunset-linux-manager-agent 확인)"
  log "헬스 체크 통과 (에이전트 소켓 확인)."
fi

echo ""
echo "============================================================"
echo " SUNSET Linux Manager 설치 완료 (host 모드, 단일 바이너리)"
echo " 접속:   http://127.0.0.1:$PORT_VALUE (기본 loopback 전용)"
if [ -n "$NEW_ADMIN_PASSWORD" ]; then
  echo " 관리자: $ADMIN_USER_VALUE / $NEW_ADMIN_PASSWORD"
  echo " 이 비밀번호는 지금 한 번만 표시됩니다. 로그인 후 즉시 변경하세요."
else
  echo " 관리자: $ADMIN_USER_VALUE (기존 비밀번호 유지)"
fi
echo " 데모 계정은 만들지 않았습니다(SEED_DEMO=0)."
echo " 외부 공개 시 앞단에 TLS 리버스 프록시를 두고, $PORT_VALUE 포트는"
echo " 프록시에서만 닿게 하세요(docs/deployment.md)."
echo " 로그:   journalctl -u sunset-linux-manager-server -u sunset-linux-manager-agent"
echo " 제거:   sudo scripts/uninstall.sh"
echo "============================================================"
