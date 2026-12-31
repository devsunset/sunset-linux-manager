#!/usr/bin/env bash
# SUNSET Linux Manager 리눅스 호스트 설치 (단일 바이너리 + systemd)
#
# 사용법:
#   sudo scripts/host-install.sh                 최신 릴리스 바이너리를 내려받아 설치 (기본)
#   sudo scripts/host-install.sh --version v1.0.0  특정 릴리스 버전 고정 설치
#   sudo scripts/host-install.sh --from-source   소스에서 빌드한 뒤 설치 (Go+Node 필요)
#   sudo scripts/host-install.sh --binary PATH   지정한 바이너리 설치
#   sudo scripts/host-install.sh --port 8282     콘솔 포트 지정 (기본 8282, config.xml에 기록)
#   sudo scripts/host-install.sh --skip-systemd  파일만 설치 (서비스 등록 생략)
#   scripts/host-install.sh --download-only [--out DIR]
#                                           설치 없이 릴리스 바이너리만 내려받아
#                                           체크섬 검증 후 DIR(기본: 실행 경로)에 둠
#   sudo scripts/host-install.sh --install-dir DIR
#                                           설치 폴더 지정 (기본: 스크립트 실행 경로)
#
# 기본 다운로드 설치는 고객 리눅스에 Go/Node가 없어도 됩니다.
# 아키텍처(amd64/arm64)를 자동 감지해 GitHub Release 자산을 내려받고,
# SHA256SUMS 체크섬이 일치할 때만 설치합니다. 네트워크가 막힌 환경에서는
# --from-source 로 소스 빌드 설치를 쓰세요.
# 환경변수: SLM_VERSION(버전 고정), SLM_RELEASE_BASE_URL(미러 주소),
#           SLM_RELEASE_API_URL(최신 릴리스 조회 주소)
#
# 설치 위치는 스크립트를 실행한 현재 경로입니다(/usr 쪽에 복사하지
# 않습니다). 폴더 하나로 관리·이동·삭제할 수 있게 전부 그 아래 모입니다.
#   <설치 폴더>/sunset-linux-manager   바이너리 (0755)
#   <설치 폴더>/config.xml             설정 파일 (포트 기본 8282, 주석 포함)
#   <설치 폴더>/config/{server,agent}.env  비밀값만 보관 (0600)
#   <설치 폴더>/data/{server,agent}/   데이터
#   <설치 폴더>/run/agent.sock         에이전트 소켓
#   <설치 폴더>/logs/                  로그
#   <설치 폴더>/systemd/*.service      유닛 사본 (등록본은 /etc/systemd/system,
#                                      실행 파일 경로는 설치 폴더를 가리킴)
# 하는 일:
#   - 바이너리를 설치 폴더에 내려받거나 빌드해 둠
#   - 전용 비특권 계정 sunset-manager 생성 (로그인 불가)
#   - 데이터/소켓 디렉터리와 권한 설정
#   - systemd 유닛 2개 등록: serve(비특권+하드닝), agent(root+하드닝)
#   - AGENT_TOKEN/관리자 비밀번호를 CSPRNG로 무작위 생성해
#     config/{server,agent}.env 에 0600으로 저장
#     (기본 비밀번호·기본 토큰은 없습니다. 데모 계정도 만들지 않습니다)
#   - 서비스 재시작 후 헬스 체크까지 확인
#
# 여러 번 실행해도 안전합니다(멱등). 기존 config.xml과 비밀값은
# 보존합니다. 포트는 config.xml의 server.port를 참조합니다(기본 8282).
# config.xml을 고치고 ./restart.sh 하면 반영됩니다. 관리자 비밀번호는
# 새로 생성한 경우에만 완료 안내에서 한 번 표시됩니다.
#
# 빌드는 root로 하지 않습니다. --build 시 sudo를 호출한 일반 계정으로
# 빌드합니다. 제거는 scripts/uninstall.sh 를 쓰세요.
#
# SLM_INSTALL_DIR 환경변수나 --install-dir 로 설치 폴더를 지정할 수
# 있습니다(기본: 실행 경로). SLM_INSTALL_ROOT를 지정하면 그 폴더를
# 설치 폴더로 쓰는 테스트 모드가 되어 계정 생성과 systemd 등록을
# 건너뜁니다(유닛 사본은 설치 폴더/systemd/ 에 만듭니다).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# PREFIX가 비어 있지 않으면 테스트 모드(계정 생성·systemd 등록 생략)이며,
# 그 값이 곧 설치 폴더입니다.
PREFIX="${SLM_INSTALL_ROOT:-}"
INSTALL_DIR="${SLM_INSTALL_DIR:-}"

BINARY=""
FORCE_BUILD=0
SKIP_SYSTEMD=0
PORT=""
VERSION="${SLM_VERSION:-}"
DOWNLOAD_ONLY=0
OUT_DIR=""
DOWNLOAD_TMP=""
# 설치 폴더 확정 뒤에 채워지는 경로들
BIN_DEST=""
ETC_DIR=""
SERVER_STATE=""
AGENT_STATE=""
RUN_DIR=""
LOG_DIR=""
UNIT_DIR=""
CANON_SOCKET=""
CANON_SERVER_STATE=""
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
    --install-dir) [ $# -ge 2 ] || die "--install-dir 값이 필요합니다."; INSTALL_DIR="$2"; shift 2 ;;
    --install-dir=*) INSTALL_DIR="${1#--install-dir=}"; shift ;;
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
  /*) log "테스트 설치 모드: $PREFIX (계정 생성·systemd 등록 생략)" ;;
  *) die "SLM_INSTALL_ROOT는 절대 경로여야 합니다: $PREFIX" ;;
esac

# --- 설치 폴더 확정: 기본은 스크립트를 실행한 현재 경로 -------------------------
if [ -z "$INSTALL_DIR" ]; then
  if [ -n "$PREFIX" ]; then INSTALL_DIR="$PREFIX"; else INSTALL_DIR="$PWD"; fi
fi
mkdir -p "$INSTALL_DIR" || die "설치 폴더를 만들 수 없습니다: $INSTALL_DIR"
INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd)"
BIN_DEST="$INSTALL_DIR/sunset-linux-manager"
ETC_DIR="$INSTALL_DIR/config"
SERVER_STATE="$INSTALL_DIR/data/server"
AGENT_STATE="$INSTALL_DIR/data/agent"
RUN_DIR="$INSTALL_DIR/run"
LOG_DIR="$INSTALL_DIR/logs"
UNIT_DIR="$INSTALL_DIR/systemd"
CANON_SOCKET="$RUN_DIR/agent.sock"
CANON_SERVER_STATE="$SERVER_STATE"
if [ "${#CANON_SOCKET}" -gt 100 ]; then
  die "설치 경로가 너무 길어 Unix 소켓 경로 제한(약 107자)을 넘습니다: $CANON_SOCKET 더 짧은 경로에서 실행하세요."
fi
log "설치 폴더: $INSTALL_DIR"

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
  [ "$(uname -s)" = "Linux" ] || die "리눅스 호스트 전용입니다. Windows/macOS 체험은 install.bat 또는 Podman 구성을 쓰세요(docs/deployment.md)."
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

install_file() {
  # $1=모드 $2=원본 $3=대상. 같은 폴더 임시 파일에 복사해 크기를 확인한 뒤
  # rename으로 교체합니다. 복사 실패(디스크 부족·권한 등) 시 잘린 파일로
  # 진행하지 않고 즉시 중단합니다. 기존 대상 파일은 실패해도 그대로입니다.
  local mode="$1" src="$2" dest="$3" tmp_dest src_size dest_size
  tmp_dest="$dest.tmp.$$"
  rm -f "$tmp_dest"
  if ! install -m "$mode" "$src" "$tmp_dest"; then
    rm -f "$tmp_dest"
    die "파일 복사에 실패해 설치를 중단합니다: $src -> $dest (디스크 여유 공간과 쓰기 권한을 확인한 뒤 다시 실행하세요.)"
  fi
  src_size="$(wc -c < "$src" | tr -d ' ')"
  dest_size="$(wc -c < "$tmp_dest" | tr -d ' ')"
  if [ "$src_size" != "$dest_size" ]; then
    rm -f "$tmp_dest"
    die "복사된 파일 크기가 원본과 달라 설치를 중단합니다: $dest (원본 ${src_size}바이트, 복사본 ${dest_size}바이트. 디스크 여유 공간을 확인하세요.)"
  fi
  if ! mv "$tmp_dest" "$dest"; then
    rm -f "$tmp_dest"
    die "파일 교체에 실패해 설치를 중단합니다: $dest (쓰기 권한을 확인한 뒤 다시 실행하세요.)"
  fi
}

# 릴리스 바이너리를 $1 디렉터리에 내려받아 검증하고,
# DOWNLOADED_BINARY에 설치된 바이너리 경로를 넣습니다.
# 설치 폴더에는 고정 이름 바이너리 하나만 둡니다(버전 이름 복사본 없음).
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
  mkdir -p "$dest_dir" || { rm -rf "$tmp"; die "설치 폴더를 만들 수 없습니다: $dest_dir (쓰기 권한을 확인하세요.)"; }
  install_file 0755 "$tmp/$asset" "$dest_dir/sunset-linux-manager"
  install_file 0644 "$tmp/SHA256SUMS" "$dest_dir/SHA256SUMS"
  # 설치 폴더에 실제로 놓인 바이너리도 체크섬을 다시 확인합니다.
  actual="$(sha256_of "$dest_dir/sunset-linux-manager")"
  if [ "$(printf '%s' "$expected" | tr 'A-F' 'a-f')" != "$(printf '%s' "$actual" | tr 'A-F' 'a-f')" ]; then
    rm -rf "$tmp"
    die "설치된 바이너리 체크섬이 일치하지 않아 설치를 중단합니다: $dest_dir/sunset-linux-manager (디스크 상태를 확인한 뒤 다시 실행하세요.)"
  fi
  # 옛 설치가 남긴 버전 이름 복사본(각 약 12MB)을 정리합니다.
  local stale
  for stale in "$dest_dir"/sunset-linux-manager-v*-linux-*; do
    [ -e "$stale" ] && rm -f "$stale"
  done
  rm -rf "$tmp"
  DOWNLOADED_BINARY="$dest_dir/sunset-linux-manager"
}

# --- 실행/종료 스크립트 생성 ----------------------------------------------------
# 설치 폴더 안에 start/stop/restart/status.sh를 만듭니다.
# 두 프로세스(서버 비특권, 에이전트)를 함께 다루고 PID 파일로
# 중복 실행을 막습니다. 로그는 설치 폴더/logs/ 에 남습니다.
generate_control_scripts() {
  local dir="$1" mode="$2"
  mkdir -p "$dir/config" "$dir/run" "$dir/logs" \
    || die "설치 폴더를 만들 수 없습니다: $dir (쓰기 권한을 확인하세요.)"
  printf '%s\n' "$mode" > "$dir/config/install-mode" \
    || die "설치 모드 기록에 실패했습니다: $dir/config/install-mode"
  cat > "$dir/start.sh" <<'EOS_START_SH'
#!/usr/bin/env bash
# SUNSET Linux Manager 시작 (설치 폴더 config.xml을 참조합니다)
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
MODE="$(cat "$DIR/config/install-mode" 2>/dev/null || echo local)"
BIN="$DIR/sunset-linux-manager"
CONFIG="$DIR/config.xml"
# 설정이 잘못됐으면 어느 항목이 문제인지 보여주고 기동을 거부합니다.
if ! "$BIN" config check --config "$CONFIG" >/dev/null; then
  "$BIN" config check --config "$CONFIG" >&2 || true
  echo "설정 파일이 올바르지 않아 기동하지 않습니다: $CONFIG" >&2
  exit 1
fi
PORT="$("$BIN" config get --config "$CONFIG" server.port)"
HOST="$("$BIN" config get --config "$CONFIG" server.host 2>/dev/null || echo 0.0.0.0)"
LOG_DIR="$("$BIN" config get --config "$CONFIG" logging.directory)"
SERVER_LOG="$("$BIN" config get --config "$CONFIG" logging.serverFile)"
AGENT_LOG="$("$BIN" config get --config "$CONFIG" logging.agentFile)"
LOG_DIR="${LOG_DIR:-$DIR/logs}"
SERVER_LOG="${SERVER_LOG:-server.log}"
AGENT_LOG="${AGENT_LOG:-agent.log}"

health_ok() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O /dev/null "http://127.0.0.1:$PORT/api/health" 2>/dev/null
  else
    return 2
  fi
}
wait_health() {
  # 헬스가 실제로 응답할 때만 성공(0). curl/wget이 없으면 2.
  local i
  for i in $(seq 1 30); do
    health_ok && return 0
    [ $? -eq 2 ] && return 2
    sleep 1
  done
  return 1
}
access_hint() {
  case "$HOST" in
    0.0.0.0|"")
      echo "접속: http://<이 서버 IP 또는 도메인>:$PORT (서버 안에서는 http://127.0.0.1:$PORT)"
      echo "주의: 외부에 열린 상태입니다. 방화벽에서 접속 허용 IP를 제한하세요." ;;
    127.0.0.1|localhost|::1)
      echo "접속: http://127.0.0.1:$PORT (loopback 전용이라 외부에서는 접속할 수 없습니다."
      echo "      외부 접속이 필요하면 config.xml의 <host>를 0.0.0.0으로 바꾸고 ./restart.sh 하세요.)" ;;
    *) echo "접속: http://$HOST:$PORT" ;;
  esac
}

if [ "$MODE" = "systemd" ]; then
  # 유닛이 실제로 등록돼 있을 때만 systemd로 시작합니다. 등록이 없으면
  # 시작했다고 거짓 보고하지 않고 재설치 방법을 안내합니다.
  if ! command -v systemctl >/dev/null 2>&1 \
     || ! systemctl cat sunset-linux-manager-server.service >/dev/null 2>&1; then
    echo "systemd 유닛이 등록돼 있지 않아 시작할 수 없습니다." >&2
    echo "호스트 설치를 다시 하세요: sudo ./install.sh --host" >&2
    echo "systemd 없이 쓰려면: ./install.sh --local" >&2
    exit 1
  fi
  if [ "$(id -u)" -eq 0 ]; then
    systemctl start sunset-linux-manager-agent.service sunset-linux-manager-server.service
  else
    sudo systemctl start sunset-linux-manager-agent.service sunset-linux-manager-server.service
  fi
  if [ $? -ne 0 ]; then
    echo "systemd 서비스 시작에 실패했습니다. journalctl -u sunset-linux-manager-server -u sunset-linux-manager-agent 로 로그를 확인하세요." >&2
    exit 1
  fi
  wait_health; health_rc=$?
  if [ "$health_rc" -eq 1 ]; then
    echo "서비스는 시작했지만 헬스 응답이 없습니다. journalctl -u sunset-linux-manager-server -u sunset-linux-manager-agent 로 로그를 확인하세요." >&2
    exit 1
  fi
  echo "시작했습니다(systemd). 설정: $CONFIG"
  access_hint
  exit 0
fi

# 로컬 모드: 에이전트(mock)+서버를 현재 계정으로 띄웁니다.
# sudo로 실행하면 설치 폴더 소유권을 원래 사용자로 되돌리고 그 계정으로
# 다시 실행합니다(root 소유 로그/런 폴더 때문에 못 뜨는 문제 자가 복구).
if [ "$(id -u)" -eq 0 ]; then
  if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ] && id "$SUDO_USER" >/dev/null 2>&1; then
    owner_group="$(id -gn "$SUDO_USER")"
    chown -R "$SUDO_USER:$owner_group" "$DIR" 2>/dev/null || true
    echo "설치 폴더 소유권을 $SUDO_USER 계정으로 되돌리고 그 계정으로 시작합니다."
    exec sudo -u "$SUDO_USER" "$DIR/start.sh"
  fi
  echo "로컬 모드는 root로 실행하지 않습니다. 일반 계정으로 ./start.sh 를 실행하세요." >&2
  exit 1
fi
if ! mkdir -p "$DIR/run" "$LOG_DIR" 2>/dev/null \
   || [ ! -w "$DIR/run" ] || [ ! -w "$LOG_DIR" ] \
   || { [ -e "$LOG_DIR/$SERVER_LOG" ] && [ ! -w "$LOG_DIR/$SERVER_LOG" ]; } \
   || { [ -e "$LOG_DIR/$AGENT_LOG" ] && [ ! -w "$LOG_DIR/$AGENT_LOG" ]; } \
   || { [ -e "$DIR/run/server.pid" ] && [ ! -w "$DIR/run/server.pid" ]; } \
   || { [ -e "$DIR/run/agent.pid" ] && [ ! -w "$DIR/run/agent.pid" ]; }; then
  echo "설치 폴더에 쓸 수 없어 시작하지 못했습니다(소유권이 root 등으로 잡혀 있을 수 있습니다): $DIR" >&2
  echo "아래 명령으로 소유권을 되돌린 뒤 다시 실행하세요:" >&2
  echo "  sudo chown -R $(id -un):$(id -gn) \"$DIR\"" >&2
  echo "  ./start.sh" >&2
  exit 1
fi
alive() {
  local pidfile="$DIR/run/$1.pid" pid
  [ -f "$pidfile" ] || return 1
  pid="$(cat "$pidfile" 2>/dev/null || true)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}
if alive server && alive agent; then
  echo "이미 실행 중입니다. (상태: ./status.sh)"
  access_hint
  exit 0
fi
# 남은 pid 파일 정리 후 시작합니다.
"$DIR/stop.sh" >/dev/null 2>&1 || true

# 비밀값은 바이너리가 config.xml의 <secrets> 파일을 직접 읽습니다.
# 환경변수를 설정한 경우에만 config.xml보다 우선합니다.
if [ -z "$("$BIN" config get --config "$CONFIG" agent.terminalWorkingDirectory)" ]; then
  export AGENT_TERMINAL_CWD="${AGENT_TERMINAL_CWD:-$HOME}"
fi

nohup "$BIN" agent --config "$CONFIG" >> "$LOG_DIR/$AGENT_LOG" 2>&1 &
echo $! > "$DIR/run/agent.pid"
nohup "$BIN" serve --config "$CONFIG" >> "$LOG_DIR/$SERVER_LOG" 2>&1 &
echo $! > "$DIR/run/server.pid"

wait_health; health_rc=$?
if [ "$health_rc" -eq 1 ]; then
  echo "기동에 실패했습니다. 로그를 확인하세요: $LOG_DIR/$SERVER_LOG, $LOG_DIR/$AGENT_LOG" >&2
  tail -n 20 "$LOG_DIR/$SERVER_LOG" "$LOG_DIR/$AGENT_LOG" >&2 || true
  exit 1
fi
echo "시작했습니다. 설정: $CONFIG"
access_hint
echo "종료: ./stop.sh  상태: ./status.sh  로그: $LOG_DIR/"
EOS_START_SH
  chmod 0755 "$dir/start.sh" || die "실행 스크립트 권한 설정에 실패했습니다: $dir/start.sh"
  cat > "$dir/stop.sh" <<'EOS_STOP_SH'
#!/usr/bin/env bash
# SUNSET Linux Manager 종료
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
MODE="$(cat "$DIR/config/install-mode" 2>/dev/null || echo local)"

if [ "$MODE" = "systemd" ]; then
  if [ "$(id -u)" -eq 0 ]; then
    systemctl stop sunset-linux-manager-server.service sunset-linux-manager-agent.service
  else
    sudo systemctl stop sunset-linux-manager-server.service sunset-linux-manager-agent.service
  fi
  if [ $? -ne 0 ]; then
    echo "systemd 서비스 종료에 실패했습니다. systemctl status sunset-linux-manager-server 로 확인하세요." >&2
    exit 1
  fi
  echo "종료했습니다(systemd)."
  exit 0
fi

stopped=0
for name in server agent; do
  pidfile="$DIR/run/$name.pid"
  [ -f "$pidfile" ] || continue
  pid="$(cat "$pidfile" 2>/dev/null || true)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    stopped=1
    for _ in $(seq 1 10); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -9 "$pid" 2>/dev/null || true
    fi
  fi
  rm -f "$pidfile"
done
SOCKET="$("$DIR/sunset-linux-manager" config get --config "$DIR/config.xml" agent.socketPath 2>/dev/null || echo "$DIR/run/agent.sock")"
[ -n "$SOCKET" ] && rm -f "$SOCKET"
if [ "$stopped" -eq 1 ]; then
  echo "종료했습니다."
else
  echo "실행 중인 프로세스가 없습니다."
fi
EOS_STOP_SH
  chmod 0755 "$dir/stop.sh" || die "실행 스크립트 권한 설정에 실패했습니다: $dir/stop.sh"
  cat > "$dir/restart.sh" <<'EOS_RESTART_SH'
#!/usr/bin/env bash
# SUNSET Linux Manager 재시작 (config.xml을 다시 읽습니다)
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
MODE="$(cat "$DIR/config/install-mode" 2>/dev/null || echo local)"
if ! "$DIR/sunset-linux-manager" config check --config "$DIR/config.xml" >/dev/null; then
  "$DIR/sunset-linux-manager" config check --config "$DIR/config.xml" >&2 || true
  echo "설정 파일이 올바르지 않아 재기동하지 않습니다: $DIR/config.xml" >&2
  exit 1
fi
if [ "$MODE" = "systemd" ]; then
  if ! command -v systemctl >/dev/null 2>&1 \
     || ! systemctl cat sunset-linux-manager-server.service >/dev/null 2>&1; then
    echo "systemd 유닛이 등록돼 있지 않아 재시작할 수 없습니다. sudo ./install.sh --host 로 다시 설치하세요." >&2
    exit 1
  fi
  if [ "$(id -u)" -eq 0 ]; then
    systemctl restart sunset-linux-manager-agent.service sunset-linux-manager-server.service
  else
    sudo systemctl restart sunset-linux-manager-agent.service sunset-linux-manager-server.service
  fi
  if [ $? -ne 0 ]; then
    echo "systemd 서비스 재시작에 실패했습니다. journalctl -u sunset-linux-manager-server -u sunset-linux-manager-agent 로 로그를 확인하세요." >&2
    exit 1
  fi
  PORT="$("$DIR/sunset-linux-manager" config get --config "$DIR/config.xml" server.port)"
  healthy=0
  for _ in $(seq 1 30); do
    if command -v curl >/dev/null 2>&1; then
      curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 && { healthy=1; break; }
    elif command -v wget >/dev/null 2>&1; then
      wget -q -O /dev/null "http://127.0.0.1:$PORT/api/health" 2>/dev/null && { healthy=1; break; }
    else
      healthy=1; break
    fi
    sleep 1
  done
  if [ "$healthy" -ne 1 ]; then
    echo "재시작했지만 헬스 응답이 없습니다. journalctl -u sunset-linux-manager-server -u sunset-linux-manager-agent 로 로그를 확인하세요." >&2
    exit 1
  fi
  echo "재시작했습니다(systemd). 접속: http://127.0.0.1:$PORT"
  exit 0
fi
"$DIR/stop.sh"
exec "$DIR/start.sh"
EOS_RESTART_SH
  chmod 0755 "$dir/restart.sh" || die "실행 스크립트 권한 설정에 실패했습니다: $dir/restart.sh"
  cat > "$dir/status.sh" <<'EOS_STATUS_SH'
#!/usr/bin/env bash
# SUNSET Linux Manager 상태 (config.xml 기준)
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
MODE="$(cat "$DIR/config/install-mode" 2>/dev/null || echo local)"
CONFIG="$DIR/config.xml"
echo "설치 폴더: $DIR"
echo "모드: $MODE"
echo "설정 파일: $CONFIG"
if [ -x "$DIR/sunset-linux-manager" ]; then
  echo "바이너리: $("$DIR/sunset-linux-manager" version 2>/dev/null || echo '버전 확인 불가')"
else
  echo "바이너리: 없음 ($DIR/sunset-linux-manager)"
fi
PORT="$("$DIR/sunset-linux-manager" config get --config "$CONFIG" server.port 2>/dev/null || echo 8282)"
LOG_DIR="$("$DIR/sunset-linux-manager" config get --config "$CONFIG" logging.directory 2>/dev/null || echo "$DIR/logs")"
echo "설정 포트: $PORT"
HOST="$("$DIR/sunset-linux-manager" config get --config "$CONFIG" server.host 2>/dev/null || echo 0.0.0.0)"
echo "바인딩 주소: $HOST"
case "$HOST" in
  127.0.0.1|localhost|::1)
    echo "주의: loopback 전용이라 외부에서는 접속할 수 없습니다. 외부 접속은 config.xml의 <host>를 0.0.0.0으로 바꾸고 ./restart.sh 하세요." ;;
esac
if "$DIR/sunset-linux-manager" config check --config "$CONFIG" >/dev/null 2>&1; then
  echo "설정 검사: 정상"
else
  echo "설정 검사: 오류 (아래 항목을 확인하세요)"
  "$DIR/sunset-linux-manager" config check --config "$CONFIG" >&2 || true
fi
if [ "$MODE" = "systemd" ]; then
  systemctl --no-pager --full status \
    sunset-linux-manager-agent.service sunset-linux-manager-server.service || true
else
  for name in agent server; do
    pidfile="$DIR/run/$name.pid"
    pid="$(cat "$pidfile" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      echo "$name: 실행 중 (pid $pid)"
    else
      echo "$name: 중지됨"
    fi
  done
fi
if command -v curl >/dev/null 2>&1; then
  if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
    echo "헬스: 정상 (http://127.0.0.1:$PORT)"
  else
    echo "헬스: 응답 없음 (http://127.0.0.1:$PORT)"
  fi
fi
echo "로그: $LOG_DIR/ (systemd 모드는 journalctl도 함께 보세요)"
EOS_STATUS_SH
  chmod 0755 "$dir/status.sh" || die "실행 스크립트 권한 설정에 실패했습니다: $dir/status.sh"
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
  download_release_binary "${OUT_DIR:-$INSTALL_DIR}"
  log "다운로드 완료: $DOWNLOADED_BINARY"
  echo "$DOWNLOADED_BINARY"
  exit 0
elif [ "$FORCE_BUILD" -eq 1 ]; then
  build_from_source
  BINARY="$ROOT/dist/sunset-linux-manager"
elif [ -z "$BINARY" ]; then
  # 기본 경로: 미리 빌드된 릴리스 바이너리를 설치 폴더에 다운로드
  # (Go/Node 불필요, 체크섬 검증 후에만 사용)
  download_release_binary "$INSTALL_DIR"
  BINARY="$INSTALL_DIR/sunset-linux-manager"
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
mk_dir 0750 root sunset-manager "$ETC_DIR"
mk_dir 0750 sunset-manager sunset-manager "$SERVER_STATE"
mk_dir 0750 sunset-manager sunset-manager "$SERVER_STATE/files"
mk_dir 0750 root sunset-manager "$AGENT_STATE"
mk_dir 0770 root sunset-manager "$RUN_DIR"
mk_dir 0770 root sunset-manager "$LOG_DIR"
mk_dir 0755 root root "$UNIT_DIR"
if [ -z "$PREFIX" ]; then
  # 비특권 서버 계정이 설치 폴더를 통과할 수 있게 합니다.
  chgrp sunset-manager "$INSTALL_DIR" 2>/dev/null || true
  chmod g+x,o+x "$INSTALL_DIR" 2>/dev/null \
    || warn "설치 폴더 통과 권한을 바꾸지 못했습니다: $INSTALL_DIR"
fi

# --- 비밀값 (기존 값 보존) -------------------------------------------------------
AGENT_ENV="$ETC_DIR/agent.env"
SERVER_ENV="$ETC_DIR/server.env"
LEGACY_TOKEN_FILE="$ETC_DIR/agent-token"

read_env_key() {
  # $1=file $2=key -> 마지막 값 (없으면 빈 문자열, 감싼 따옴표 제거)
  [ -f "$1" ] || return 0
  sed -n "s/^$2=//p" "$1" | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
}

quote_env_value() {
  # 공백·특수문자가 있는 값(설치 경로 등)은 큰따옴표로 감쌉니다.
  # systemd EnvironmentFile과 셸 source 양쪽에서 읽을 수 있습니다.
  case "$1" in
    ''|*" "*|*\"*|*'$'*|*'\\'*)
      printf '"%s"' "$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\$/\\$/g')"
      ;;
    *) printf '%s' "$1" ;;
  esac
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
  local file="$1" key="$2" value
  value="$(quote_env_value "$3")"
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

for pair in "agent:$AGENT_ENV" "server:$SERVER_ENV"; do
  name="${pair%%:*}"
  src="${pair#*:}"
  if [ -f "$src" ]; then
    cp -a "$src" "$WORK_DIR/$name.env"
  else
    : > "$WORK_DIR/$name.env"
  fi
done

# config.xml 생성(없을 때만, 기존 파일 보존). 옛 환경 파일의 비밀이
# 아닌 값은 이어받되 옛 기본 포트 3300은 새 기본 8282로 바뀝니다.
INIT_ARGS=(config init --config "$INSTALL_DIR/config.xml" --agent-mode host
  --import-env "$WORK_DIR/server.env" --import-env "$WORK_DIR/agent.env")
[ -n "$PORT" ] && INIT_ARGS+=(--port "$PORT")
"$BINARY" "${INIT_ARGS[@]}" >/dev/null \
  || die "config.xml을 만들거나 검사하지 못했습니다: $INSTALL_DIR/config.xml (바이너리가 최신인지, 기존 config.xml 항목이 올바른지 확인하세요.)"
"$BINARY" config set --config "$INSTALL_DIR/config.xml" agent.mode host >/dev/null \
  || die "config.xml 항목을 바꾸지 못했습니다: agent.mode"
if [ -n "$PORT" ]; then
  "$BINARY" config set --config "$INSTALL_DIR/config.xml" server.port "$PORT" >/dev/null \
    || die "config.xml 항목을 바꾸지 못했습니다: server.port"
fi
# 운영 설치에서는 데모 계정/데모 모드를 켜지 않습니다.
"$BINARY" config set --config "$INSTALL_DIR/config.xml" server.seedDemo false >/dev/null
"$BINARY" config set --config "$INSTALL_DIR/config.xml" server.demoMode false >/dev/null
chmod 0644 "$INSTALL_DIR/config.xml"
if [ -z "$PREFIX" ]; then
  chown root:sunset-manager "$INSTALL_DIR/config.xml" 2>/dev/null || true
fi
log "설정 파일: $INSTALL_DIR/config.xml"

# 비밀 파일에는 비밀값만 남깁니다. 나머지 설정은 config.xml이 기준입니다.
SECRET_KEY_VALUE="$(read_env_key "$WORK_DIR/server.env" SECRET_ENCRYPTION_KEY)"
: > "$WORK_DIR/agent.env"
: > "$WORK_DIR/server.env"
set_key "$WORK_DIR/agent.env" AGENT_TOKEN "$TOKEN"
set_key "$WORK_DIR/server.env" ADMIN_PASSWORD "$ADMIN_PASSWORD_VALUE"
set_key "$WORK_DIR/server.env" AGENT_TOKEN "$TOKEN"
[ -n "$SECRET_KEY_VALUE" ] && set_key "$WORK_DIR/server.env" SECRET_ENCRYPTION_KEY "$SECRET_KEY_VALUE"

install_file 0600 "$WORK_DIR/agent.env" "$AGENT_ENV"
install_file 0600 "$WORK_DIR/server.env" "$SERVER_ENV"
if [ -z "$PREFIX" ]; then
  chown root:root "$AGENT_ENV" "$SERVER_ENV"
fi
log "비밀 파일을 저장했습니다(0600): $ETC_DIR/{agent,server}.env"

# 토큰이 환경 파일로 이전됐으므로 옛 토큰 파일은 제거합니다.
if [ -f "$LEGACY_TOKEN_FILE" ]; then
  rm -f "$LEGACY_TOKEN_FILE"
  log "옛 토큰 파일을 제거했습니다(토큰은 환경 파일에만 보관)."
fi

SERVER_HOST_VALUE="$("$BINARY" config get --config "$INSTALL_DIR/config.xml" server.host 2>/dev/null || echo 0.0.0.0)"
case "$SERVER_HOST_VALUE" in
  127.0.0.1|::1|localhost)
    warn "config.xml server.host=$SERVER_HOST_VALUE (loopback 전용)이라 외부에서는 접속할 수 없습니다. 기존 설정이라 그대로 뒀습니다. 외부 접속이 필요하면 <host>를 0.0.0.0으로 바꾸고 ./restart.sh 하세요." ;;
  *) warn "config.xml server.host=$SERVER_HOST_VALUE 로 외부 바인딩 상태입니다. 방화벽에서 접속 허용 IP를 제한하고, 가능하면 앞단 TLS 리버스 프록시를 두세요(docs/deployment.md)." ;;
esac

# --- 바이너리 설치 (원자적 교체, 이전 버전 백업) ----------------------------------
BIN_SRC_ABS="$(cd "$(dirname "$BINARY")" && pwd)/$(basename "$BINARY")"
if [ "$BIN_SRC_ABS" = "$BIN_DEST" ]; then
  log "바이너리가 이미 설치 위치에 있습니다: $BIN_DEST"
else
  if [ -f "$BIN_DEST" ]; then
    install_file 0755 "$BIN_DEST" "$BIN_DEST.bak"
    log "이전 바이너리를 백업했습니다: $BIN_DEST.bak"
  fi
  install_file 0755 "$BINARY" "$BIN_DEST"
  log "바이너리를 설치했습니다: $BIN_DEST"
fi

if [ -f "$(dirname "$BINARY")/SHA256SUMS" ] && [ "$(dirname "$BINARY")" != "$INSTALL_DIR" ]; then
  install_file 0644 "$(dirname "$BINARY")/SHA256SUMS" "$INSTALL_DIR/SHA256SUMS"
fi

# --- systemd 유닛 ------------------------------------------------------------------
# 저장소 트리가 있으면 deploy/systemd/ 의 유닛 파일을 쓰고, 바이너리와
# 이 스크립트만 있는 단독 설치에서는 내장된 동일 내용을 씁니다.
# 두 내용은 CI(scripts/check-unit-sync.sh)가 일치하는지 검사합니다.
render_unit() {
  # @INSTALL_DIR@ 자리표시자를 실제 설치 폴더로 바꿉니다(공백 경로 포함).
  local esc
  esc="$(printf '%s' "$INSTALL_DIR" | sed -e 's/\\/\\\\/g' -e 's/[&|]/\\&/g')"
  sed "s|@INSTALL_DIR@|$esc|g"
}
write_unit() {
  # $1=유닛 이름. 설치 폴더/systemd/ 에 사본을 만듭니다.
  local unit="$1" dest="$UNIT_DIR/$1"
  if [ -f "$ROOT/deploy/systemd/$unit" ]; then
    render_unit < "$ROOT/deploy/systemd/$unit" > "$dest.tmp"
    install_file 0644 "$dest.tmp" "$dest"
    rm -f "$dest.tmp"
    return 0
  fi
  case "$unit" in
    sunset-linux-manager-server.service)
      render_unit > "$dest" <<'UNIT_SERVER'
[Unit]
# 이 파일은 템플릿입니다. 설치 스크립트가 @INSTALL_DIR@를
# 실제 설치 폴더(스크립트 실행 경로)로 바꿔 등록합니다.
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
EnvironmentFile="@INSTALL_DIR@/config/server.env"
WorkingDirectory=@INSTALL_DIR@
ExecStart="@INSTALL_DIR@/sunset-linux-manager" serve --config "@INSTALL_DIR@/config.xml"
Restart=on-failure
RestartSec=3
UMask=0027
LimitNOFILE=8192
# 하드닝: 상태 디렉터리만 쓰기 허용, 나머지는 읽기 전용입니다.
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths="@INSTALL_DIR@/data/server" "@INSTALL_DIR@/run" "@INSTALL_DIR@/logs"
# 설치 폴더가 홈 아래일 수 있어 ProtectHome은 켜지 않습니다.
ProtectHome=false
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
      render_unit > "$dest" <<'UNIT_AGENT'
[Unit]
# 이 파일은 템플릿입니다. 설치 스크립트가 @INSTALL_DIR@를
# 실제 설치 폴더(스크립트 실행 경로)로 바꿔 등록합니다.
Description=SUNSET Linux Manager privileged agent (allowlist only)
Documentation=https://github.com/devsunset/sunset-linux-manager
After=network.target

[Service]
Type=simple
# 에이전트만 root로 돕니다. 콘솔+API는 절대 root로 돌리지 마세요.
User=root
Group=sunset-manager
# agent.env는 root 전용(0600)입니다. 토큰을 서버 외에 노출하지 마세요.
EnvironmentFile="@INSTALL_DIR@/config/agent.env"
WorkingDirectory=@INSTALL_DIR@
ExecStart="@INSTALL_DIR@/sunset-linux-manager" agent --config "@INSTALL_DIR@/config.xml"
Restart=on-failure
RestartSec=3
UMask=0007
LimitNOFILE=8192
# 하드닝: 계정 파일과 홈 디렉터리는 써야 하므로 그 범위만 엽니다.
# /etc 전체를 여는 이유: useradd/usermod/chpasswd가 임시 파일을 만들고
# rename으로 교체하므로, 파일 단위 bind mount만으로는 동작하지 않습니다.
# 대신 에이전트와 무관한 민감 경로는 InaccessiblePaths로 다시 닫습니다.
# NoNewPrivileges는 켜지 않습니다. 터미널 세션이 본인 계정으로 강등한 뒤
# sudo 같은 setuid 명령을 쓸 수 있어야 하기 때문입니다.
ProtectSystem=strict
ReadWritePaths=/etc /home "@INSTALL_DIR@/data/agent" "@INSTALL_DIR@/run" "@INSTALL_DIR@/logs"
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
log "systemd 유닛 사본을 만들었습니다: $UNIT_DIR/sunset-linux-manager-{agent,server}.service (실행 경로는 설치 폴더)"
generate_control_scripts "$INSTALL_DIR" systemd
log "실행/종료 스크립트를 만들었습니다: $INSTALL_DIR/{start,stop,restart,status}.sh"

# --- 서비스 등록·재시작·헬스 체크 ---------------------------------------------------
PORT_VALUE="$("$BIN_DEST" config get --config "$INSTALL_DIR/config.xml" server.port 2>/dev/null || echo 8282)"
ADMIN_USER_VALUE="$("$BIN_DEST" config get --config "$INSTALL_DIR/config.xml" server.adminUsername 2>/dev/null || echo admin)"

if [ -n "$PREFIX" ] || [ "$SKIP_SYSTEMD" -eq 1 ]; then
  log "systemd 등록을 건너뜁니다. 수동으로 등록하려면:"
  echo "  sudo install -m 0644 \"$UNIT_DIR/sunset-linux-manager-agent.service\" \"$UNIT_DIR/sunset-linux-manager-server.service\" /etc/systemd/system/"
  echo "  sudo systemctl daemon-reload"
  echo "  sudo systemctl enable --now sunset-linux-manager-agent.service sunset-linux-manager-server.service"
else
  install_file 0644 "$UNIT_DIR/sunset-linux-manager-agent.service" \
    /etc/systemd/system/sunset-linux-manager-agent.service
  install_file 0644 "$UNIT_DIR/sunset-linux-manager-server.service" \
    /etc/systemd/system/sunset-linux-manager-server.service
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
echo " 설치 폴더: $INSTALL_DIR"
echo " 접속:   http://<이 서버 IP 또는 도메인>:$PORT_VALUE (서버 안에서는 http://127.0.0.1:$PORT_VALUE)"
if [ -n "$NEW_ADMIN_PASSWORD" ]; then
  echo " 관리자: $ADMIN_USER_VALUE / $NEW_ADMIN_PASSWORD"
  echo " 이 비밀번호는 지금 한 번만 표시됩니다. 로그인 후 즉시 변경하세요."
else
  echo " 관리자: $ADMIN_USER_VALUE (기존 비밀번호 유지)"
fi
echo " 데모 계정은 만들지 않았습니다."
echo " 주의: 외부에 열린 상태입니다. 방화벽에서 접속 허용 IP를 제한하고,"
echo " 가능하면 앞단에 TLS 리버스 프록시를 두세요(docs/deployment.md)."
echo " 설정:   $INSTALL_DIR/config.xml (고친 뒤 ./restart.sh)"
echo " 시작/종료: $INSTALL_DIR/start.sh , $INSTALL_DIR/stop.sh (restart/status도 있음)"
echo " 로그:   $LOG_DIR/ 와 journalctl -u sunset-linux-manager-server -u sunset-linux-manager-agent"
echo " 제거:   서비스 종료 후 설치 폴더를 지우세요 (저장소가 있으면 sudo scripts/uninstall.sh)"
echo "============================================================"
