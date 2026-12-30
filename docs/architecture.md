# 아키텍처

## 왜 다시 만들었나

기존 제품은 웹서버 전체를 root로 실행하고, 웹 요청에서 `useradd`/`chpasswd`/`chown` 등을
`sh -c` 문자열 조립으로 직접 실행했습니다. 로그인 우회나 명령 주입 하나면
서버 전체가 root로 넘어가는 구조였습니다. SUNSET Linux Manager는 기능을 유지하되
권한 구조를 처음부터 다시 설계했습니다. 자세한 대조는 [legacy-analysis.md](legacy-analysis.md).

## 구성: Go 단일 바이너리

서버와 에이전트는 Go 단일 바이너리 `sunset-linux-manager` 하나로
배포됩니다. 콘솔(React SPA) 빌드 산출물은 `go:embed`로 바이너리에
내장되므로, 리눅스 호스트에 파일 하나를 놓고 직접 실행하면 됩니다.
런타임 의존성(Node.js 등)은 없습니다.

```
브라우저 ── HTTPS(프록시)/HTTP 8282 ──▶ sunset-linux-manager serve
                                          (비특권 전용 계정, 콘솔 내장)
                                          │  Unix 소켓 + 토큰 + 허용목록
                                          ▼
                                       sunset-linux-manager agent
                                          (호스트 systemd, root)
                                          │  인자 배열 실행만 (셸 없음)
                                          ▼
                                useradd/usermod/chpasswd/groupadd/chown, PTY 세션
```

| 명령 | 역할 | 실행 계정 |
|---|---|---|
| `sunset-linux-manager serve` | 콘솔+API. 정적 콘솔을 함께 서빙 | 전용 비특권 계정 `sunset-manager` (root 거부) |
| `sunset-linux-manager agent` | 특권 에이전트. 허용목록 작업만 수행 | root (host 모드) |
| `sunset-linux-manager version` | 버전 출력 | 누구나 |
| `sunset-linux-manager hash` | 비밀번호 bcrypt 해시 출력 | 누구나 |

- **콘솔+API** (`serve`): root로 시작하면 거부합니다
  (`ALLOW_ROOT=1`은 개발용 예외이며 경고를 남깁니다).
- **특권 에이전트** (`agent`): 계정·그룹·비밀번호·소유권·터미널 세션처럼
  root가 꼭 필요한 허용목록 작업만 받습니다. 임의 명령 실행 엔드포인트는
  존재하지 않습니다.
- **콘솔 UI**: React + TypeScript SPA. KO/EN, 다크/라이트/선셋 스킨.
  웹 터미널은 팝업이나 별도 서버 없이 콘솔 화면 안에 xterm.js로 내장되고,
  같은 제품의 WebSocket으로 에이전트 PTY 세션(본인 Linux 계정)에 연결됩니다.
  멀티 세션 탭, resize, 복사/붙여넣기, 제품 내 전체화면, 파일 매니저의
  '여기서 터미널 열기' 경로 연동을 제공합니다.
- **저장소**: SQLite(WAL). 단일 호스트 제품이라 별도 DB 서버 운영 부담을 없앴고,
  옛 BoltDB를 교체했습니다. 서버 데이터와 에이전트 상태는 디렉터리를 분리해,
  에이전트가 서버 DB에 접근할 수 없습니다. 공유하는 것은 소켓 디렉터리뿐입니다.

## 빌드

스크립트는 두 개로 역할이 나뉩니다. **빌드 스크립트**
`scripts/build.sh`는 소스에서 바이너리 파일만 만들고 설치·기동은
하지 않습니다. **설치 스크립트** `install.sh`는 파일 하나만
내려받아 실행하면 릴리스 바이너리를 다운로드(체크섬 검증)해 실행
폴더에 구동 환경을 갖추고 기동합니다. 소스 빌드 설치는
`install.sh --from-source`입니다.

빌드 스크립트 `scripts/build.sh`가 전체 과정을 수행합니다.

1. 콘솔(React)을 npm으로 빌드합니다.
2. 산출물을 `internal/consoleassets/dist/`로 복사합니다(`go:embed` 대상).
3. `CGO_ENABLED=0` 정적 바이너리를 빌드합니다(amd64/arm64 선택, 버전은
   `-ldflags -X main.Version`으로 주입).
4. 체크섬 파일(`dist/SHA256SUMS`)을 생성합니다.
5. `internal/consoleassets/dist/`를 커밋된 placeholder 상태로 복원해
   작업 트리를 더럽히지 않습니다.

## 설치 형태

- **설치(기본)**: 설치 스크립트 `install.sh` 하나만 내려받아
  실행하면 실행 폴더에 바이너리·`config.xml`·`config/`(비밀값)·`data/`·`logs/`·`run/`과
  `start.sh`·`stop.sh`·`restart.sh`·`status.sh`가 갖춰집니다.
  `/usr` 쪽에 복사하지 않으며 폴더 하나로 관리·이동·삭제가 됩니다.
  Linux+systemd에서는 호스트 설치로 systemd 유닛 2개를 등록하고
  (실행 파일 경로는 설치 폴더), serve는 비특권+하드닝, agent만
  root+하드닝으로 돕니다. 제거는 `scripts/uninstall.sh`입니다.
- **로컬 실행(체험)**: `install.sh --local`이 현재 계정으로
  serve+agent(mock)를 띄웁니다. 실제 호스트 계정은 건드리지 않습니다.
- **컨테이너(보조)**: 같은 바이너리 이미지를 serve/agent 두 역할로
  실행하는 Podman Compose/Quadlet/Kubernetes 구성을 제공합니다.
  Windows/macOS 체험과 평가용이며, 실제 호스트 관리는 호스트 설치가
  기준입니다. [deployment.md](deployment.md) 참고.
- 외부 공개는 TLS 리버스 프록시 전제입니다. 단일 노드 제품이라
  다중 호스트·고가용성은 제공하지 않습니다.

## 모드

- `AGENT_MODE=host`: 실제 리눅스 계정을 관리합니다. 에이전트를 호스트에
  root로 설치해야 합니다(호스트 설치의 기본값).
- `AGENT_MODE=mock`: 가상 계정·그룹으로 전체 기능을 체험하는 모드입니다.
  로컬/컨테이너 실행의 기본값이며, UI에 데모 모드 배지가 표시됩니다.
  실제 호스트 계정은 건드리지 않고, root 실행은 거부합니다.
- `SEED_DEMO`/`DEMO_MODE`: 데모 콘솔 계정(operator/viewer) 시드와
  데모 모드 표시 여부입니다. 기본값은 꺼짐(0)이며, `1`로 명시적으로
  켠 경우에만 생깁니다. 데모 모드는 loopback 바인딩에서만 허용합니다.
  기본 관리자 비밀번호·기본 에이전트 토큰은 없습니다.

## 스택 선택 근거

기존 제품처럼 리눅스에서 바이너리 파일 하나로 직접 실행하는 형태가
운영자에게 가장 단순합니다. Go 정적 바이너리는 런타임 설치가 필요
없고 amd64/arm64 크로스 빌드가 쉬우며, 콘솔까지 내장하면 배포물이
파일 하나로 끝납니다. 권한 분리는 바이너리를 나누는 대신 서브커맨드와
실행 계정·systemd 하드닝으로 강제합니다. 오픈소스는 MIT/Apache-2.0
계열만 사용합니다([licenses.md](licenses.md)).
