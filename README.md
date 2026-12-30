<p align="center"><img src="docs/assets/logo.svg" width="84" height="84" alt="SUNSET Linux Manager 로고"></p>

# SUNSET Linux Manager

리눅스 서버의 파일·계정·그룹·터미널을 웹으로 안전하게 관리하는 콘솔입니다.
기존 제품의 전면 리뉴얼로,
기존 저장소는 그대로 두고 새 저장소에서 권한 분리 구조로 다시 만들었습니다.
서버와 에이전트는 Go 단일 바이너리 하나로 배포되며, 리눅스에서 직접
실행합니다. 콘솔(React)도 바이너리에 내장되어 별도 웹 서버가 필요 없습니다.

![대시보드](docs/assets/dashboard.png)

## 왜 다시 만들었나

기존 제품은 웹서버 전체를 `sudo` root로 실행하고, 웹 요청에서 `useradd`/`chpasswd`/`chown`을
`sh -c` 문자열 조립으로 직접 실행했습니다. 로그인 우회나 명령 주입 하나면
서버 전체가 root로 넘어가는 구조였습니다. SUNSET Linux Manager는 기능은 유지하되
권한 구조를 처음부터 다시 설계했습니다. 전수 분석은 [docs/legacy-analysis.md](docs/legacy-analysis.md).

## 핵심 설계: 권한 분리

```
브라우저 ── 3300 ──▶ sunset-linux-manager serve (전용 비특권 계정)
                        │  Unix 소켓 + 토큰 + 허용목록
                        ▼
                     sunset-linux-manager agent (호스트 systemd, root)
                        │  인자 배열 실행만 (셸 없음)
                        ▼
              useradd/usermod/chpasswd/groupadd/chown, PTY 세션
```

같은 바이너리가 서브커맨드로 역할을 나눕니다.

| 명령 | 역할 |
|---|---|
| `sunset-linux-manager serve` | 콘솔+API. 비특권 전용 계정으로만 실행(root 거부) |
| `sunset-linux-manager agent` | 특권 에이전트. 호스트 root, 허용목록 작업만 수행 |
| `sunset-linux-manager version` | 버전 출력 |
| `sunset-linux-manager hash` | 비밀번호 bcrypt 해시 출력(인자 또는 표준입력) |

- 웹/API/콘솔은 비특권 계정으로만 돕니다. root로 시작하면 거부합니다.
- 계정·그룹·비밀번호·소유권처럼 root가 꼭 필요한 작업만 별도 특권 에이전트가
  허용목록 + 엄격한 입력 검증으로 처리합니다. 임의 명령 실행 API는 없습니다.
- `sh -c` 문자열 조립 전면 금지. 외부 명령은 인자 배열로만, 비밀번호는
  표준입력으로만 전달하고 로그에 남기지 않습니다.
- 파일 작업은 사용자 범위(scope) jail 안에서만, 심볼릭 링크·경로 탈출 차단.
- 모든 변경은 감사 로그에 남고, 메뉴·라우트·API 권한이 하나의 코드 체계로 통일됩니다.
- **기본 비밀번호·기본 토큰이 없습니다.** 설치 시 무작위 생성해 한 번만 안내합니다.
  데모 계정도 기본으로는 만들지 않으며, 명시적으로 켠 경우에만
  loopback 바인딩으로 열립니다.

자세히: [아키텍처](docs/architecture.md) · [보안 모델](docs/security.md) ·
[API 계약](docs/api-contract.md) · [배포](docs/deployment.md) · [사용 가이드](docs/guide.md) ·
[라이선스 기록](docs/licenses.md)

## 기능

- **대시보드**: 호스트·OS·업타임·CPU·메모리·디스크, 계정/그룹/공유/감사 카운트, 최근 감사
- **파일 매니저**: 목록/그리드, 검색·정렬·페이지, 업로드(드래그앤드롭)·다운로드,
  이동·복사·이름변경·삭제, 텍스트 편집, 이미지/텍스트 미리보기, 만료·비밀번호 공유 링크
- **리눅스 사용자/그룹**: 생성·수정·삭제, 셸·그룹·잠금, 비밀번호 재설정, 멤버 관리
- **내장 웹 터미널**: 팝업·별도 서버·iframe 없이 콘솔 안에 xterm.js 내장,
  WebSocket PTY 세션(본인 Linux 계정), 멀티 세션 탭, 창 크기 자동 조정,
  복사/붙여넣기, 제품 내 전체화면, 재연결, 파일 매니저 '여기서 터미널 열기' 경로 연동
- **감사 로그**: 검색·액션 필터·페이지네이션
- **설정**: 사이트명, 터미널 토글, 세션 시간, 콘솔 계정·역할·Linux 계정 매핑
- **KO/EN**, 다크/라이트/선셋 스킨, 모바일 반응형
- **서비스 관리**: systemd 서비스 목록·상태, 시작/중지/재시작, 로그 조회
- **프로세스**: 프로세스 목록·검색, 종료(시그널) — 권한 범위 안에서만
- **파일 휴지통**: 삭제 복원·영구 삭제, 보관 기간
- **압축**: zip 압축 다운로드·압축 해제 (범위 jail 안에서만)
- **2단계 인증(2FA)**: TOTP 등록·해제, 복구 코드
- **파일 고도화**: 다중 선택 일괄 작업, 하위 폴더 재귀 검색, 속성/권한(chmod), SHA-256 체크섬
- **실시간 지표**: CPU/메모리 추이 그래프, 네트워크, 30초 자동 새로고침
- **세션 관리**: 본인 로그인 세션 목록, 다른 세션 종료

자세한 사용법은 [사용 가이드](docs/guide.md)를 참고하세요.

| 파일 매니저 | 내장 터미널 |
|---|---|
| ![파일](docs/assets/files.png) | ![터미널](docs/assets/terminal.png) |
| 리눅스 사용자 | 모바일 |
| ![사용자](docs/assets/users.png) | ![모바일](docs/assets/mobile.png) |
| 서비스 | 프로세스 |
| ![서비스](docs/assets/services.png) | ![프로세스](docs/assets/processes.png) |

## 설치 (리눅스 호스트, 권장)

설치 방법은 **두 가지**이며 둘 다 완전히 동작합니다.
어느 쪽이든 단일 바이너리를 `/usr/local/bin`에 설치하고 systemd
서비스 2개(serve 비특권, agent root)로 등록합니다.

### 방법 1. 미리 빌드된 바이너리 다운로드 설치 (기본, 권장)

고객 리눅스에 Go/Node가 없어도 됩니다. 아키텍처(amd64/arm64)를
자동 감지해 GitHub Release 자산을 내려받고, SHA256 체크섬이
일치할 때만 설치합니다.

```bash
git clone https://github.com/devsunset/sunset-linux-manager.git
cd sunset-linux-manager
./full-setup.sh                  # 최신 릴리스 다운로드 설치
./full-setup.sh --version v1.0.0 # 특정 버전 고정 설치
```

### 방법 2. 소스에서 빌드해 설치

Go와 Node.js가 필요합니다. 네트워크가 막힌 환경이나 소스를
직접 검증해 빌드하려는 경우에 쓰세요.

```bash
./full-setup.sh --from-source    # 소스 빌드 후 설치
```

두 방법 모두 접속은 <http://localhost:3300> (loopback 전용 바인딩),
관리자는 `admin` / 설치 완료 안내에 **한 번만 표시되는 무작위 비밀번호**입니다.
로그인 후 즉시 변경하세요. 데모 계정은 만들지 않습니다.

바이너리를 직접 다루려면:

```bash
scripts/install.sh --download-only --out dist
                                 # 릴리스 바이너리만 다운로드+체크섬 검증
sudo scripts/install.sh          # 최신 릴리스 다운로드 설치(멱등)
sudo scripts/install.sh --version v1.0.0   # 버전 고정 다운로드 설치
sudo scripts/install.sh --from-source      # 소스 빌드 설치
scripts/build.sh                 # 개발자용: dist/ 바이너리 빌드 (+ SHA256SUMS)
sudo scripts/uninstall.sh        # 제거(데이터·설정 보존), --purge는 전부 제거
```

설치 스크립트는 전용 비특권 계정 생성, 데이터/소켓 디렉터리와 권한,
무작위 토큰·관리자 비밀번호 생성(환경 파일 0600), systemd 유닛 등록,
헬스 체크까지 수행합니다. 릴리스 자산은 태그(`v*`) 푸시 시
GitHub Actions가 테스트 통과 후 amd64/arm64 바이너리와
SHA256SUMS를 만들어 올립니다.

### 체험·평가 (가상 계정 mock)

실제 호스트 계정을 건드리지 않고 기능을 체험할 수 있습니다.

```bash
./full-setup.sh --demo           # 데모 계정 포함, loopback 전용
./full-setup.sh --local          # systemd 없이 현재 계정으로 로컬 실행
./full-setup.sh --podman         # Podman compose 스택(보조 경로)
./full-setup.sh --stop           # 로컬/Podman 실행 중지
```

Windows에서는 `full-setup.bat`이 Podman 스택으로 체험 환경을 띄웁니다.
실제 호스트 관리는 리눅스에서 위 설치를 따르세요. Podman/Quadlet/Kubernetes
구성은 보조 경로로 [docs/deployment.md](docs/deployment.md)에 정리했습니다.

외부 공개 시에는 앞단에 TLS 리버스 프록시를 두고 3300 포트는 프록시에서만
닿게 하세요. 평문 HTTP로 외부에 직접 여는 구성은 지원하지 않습니다.

## 넣지 않은 기능과 이유

웹사이트/DB/SSL 호스팅, 컨테이너 관리, 방화벽 편집, 패키지 적용,
임의 명령 API, sudoers 편집, 다중 호스트, 전문 검색, OIDC/LDAP,
터미널 녹화는 넣지 않았습니다. 이유는 [docs/security.md](docs/security.md)의
"넣지 않은 기능과 이유"를 참고하세요. 요약하면, 단일 호스트 계정·파일
관리라는 제품 범위와 권한 분리 보안 모델을 지키기 위해서입니다.

## 단일 노드 한계

이 제품은 **단일 리눅스 호스트**를 관리합니다. 다중 호스트 통합 관제,
클러스터 고가용성, 분산 세션은 제공하지 않습니다. 데이터는 SQLite(WAL)
단일 파일에 있어 백업은 단순하지만, 동시 접속·대규모 파일 작업 성능은
호스트 사양에 종속됩니다.

## 개발

```bash
scripts/build.sh             # 콘솔 빌드 -> embed -> Go 정적 바이너리
go vet ./... && go test ./...
npm ci && npm run build -w @sunset-linux/console   # 콘솔만 빌드
```

스택: Go(서버·에이전트 단일 바이너리, 콘솔 go:embed 내장),
React + Vite + xterm.js(콘솔), SQLite(WAL).
오픈소스는 MIT/Apache-2.0 계열만 사용합니다([docs/licenses.md](docs/licenses.md)).

## 검증 상태

- CI: Go vet·테스트, 콘솔 빌드·타입검사, 바이너리 스모크(빈 상태에서
  serve+agent mock 기동→헬스→로그인, 데모 계정 부재·역할별 차단·root
  실행 거부 검사), amd64/arm64 크로스 빌드, ShellCheck, secret-scan,
  라이선스 검사, 컨테이너 스택 스모크
- 설치·제거 스크립트는 접두사 모드로 멱등 재실행·비밀값 보존·환경 파일
  권한(0600)을 검사합니다.
- Go 테스트 59건 전부 통과, `go vet` 경고 0건. 바이너리 크기는
  amd64 13,086,880바이트, arm64 12,255,392바이트(정적 링크)입니다.
- Node판 대비 벤치마크(같은 VM, mock 모드, 파일 1만 개 폴더, 중앙값):
  대시보드 2.7→2.1ms, 파일 목록 이름순 17.8→12.6ms, 크기순
  188.2→62.9ms, 메모리(RSS 합계) 약 296MB→약 34MB, 배포 크기는
  Node 운영 의존성 약 135MB와 런타임이 필요하던 것에서 단일
  바이너리 약 13MB로 줄었습니다.
- 릴리스 바이너리 다운로드 설치(체크섬 검증·버전 고정·불일치 거부)와
  소스 빌드 설치(`--from-source`) 두 경로 모두 실측 검증했습니다.
- 미검증: 실제 Linux 호스트 계정 변경(host 모드), 실제 systemd 호스트
  설치·서비스 제어, 사용자 PC full-setup 실행, 실기기 표시,
  Kubernetes 실클러스터 배포와 TLS 종단 구성

## 라이선스

Apache-2.0. 기존 제품의 코드를 복사하지 않고 재구현했습니다.
의존성 라이선스 기록은 [docs/licenses.md](docs/licenses.md)를 참고하세요.
