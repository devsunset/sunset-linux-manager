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
브라우저 ── 8282 ──▶ sunset-linux-manager serve (전용 비특권 계정)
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

## 설치 (리눅스, 설치 스크립트 하나면 됩니다)

스크립트는 **두 개**이며 역할이 다릅니다. 둘 다 완전히 동작합니다.

| 스크립트 | 역할 | 필요한 것 |
|---|---|---|
| **설치 스크립트** `install.sh` | 파일 하나만 내려받아 실행하면 바이너리를 다운로드해 실행 폴더에 구동 환경을 갖추고 기동 | 없음 (curl/wget만) |
| **빌드 스크립트** `scripts/build.sh` | 소스에서 바이너리 파일만 생성. 설치·기동은 하지 않음 | Go + Node.js |

### 방법 1. 설치 스크립트 하나로 설치 (기본, 권장)

저장소 전체를 클론할 필요가 없습니다. 빈 폴더에서 실행하면 그 폴더에
바이너리·설정 파일(`config.xml`)·비밀값(`config/`)·데이터(`data/`)·로그(`logs/`)와
실행/종료 스크립트(`start.sh`·`stop.sh`·`restart.sh`·`status.sh`)까지
전부 갖춰집니다. `/usr` 쪽에 복사하지 않으므로 폴더 하나로
관리·이동·삭제가 됩니다.

```bash
mkdir sunset-linux-manager && cd sunset-linux-manager
curl -fsSL https://raw.githubusercontent.com/devsunset/sunset-linux-manager/main/install.sh -o install.sh
bash install.sh                  # 최신 릴리스 다운로드 설치+기동
bash install.sh --version v1.0.0 # 특정 버전 고정 설치
./start.sh    # 시작
./stop.sh     # 종료
./restart.sh  # 재시작
./status.sh   # 상태
```

아키텍처(amd64/arm64)를 자동 감지해 GitHub Release 자산을 내려받고,
SHA256 체크섬이 일치할 때만 설치합니다. Linux+systemd 환경에서는
systemd 서비스 2개(serve 비특권, agent root)로 등록되며 실행 파일
경로는 설치 폴더를 가리킵니다. systemd가 없으면 현재 계정으로
로컬 실행(가상 계정 mock)합니다.

### 방법 2. 소스에서 빌드해 설치

Go와 Node.js가 필요합니다. 네트워크가 막힌 환경이나 소스를
직접 검증해 빌드하려는 경우에 쓰세요. 설치 위치 규칙은 같습니다.

```bash
bash install.sh --from-source    # 소스 빌드 후 설치+기동
# 바이너리만 만들려면 (설치·기동 없음):
git clone https://github.com/devsunset/sunset-linux-manager.git
cd sunset-linux-manager
scripts/build.sh                    # dist/ 에 바이너리+SHA256SUMS 생성
```

두 방법 모두 기본 바인딩은 `0.0.0.0`이라 외부에서
`http://<서버 IP 또는 도메인>:8282`로 접속할 수 있습니다(서버 안에서는
<http://localhost:8282>). 외부에 열리는 만큼 방화벽에서 접속 허용 IP를
제한하세요. 서버 안에서만 쓰려면 `config.xml`의 `<host>`를
`127.0.0.1`로 바꾸면 됩니다.
관리자는 `admin` / 설치 완료 안내에 **한 번만 표시되는 무작위 비밀번호**입니다.
로그인 후 즉시 변경하세요. 데모 계정은 만들지 않습니다.

### 설정 파일 config.xml

설치하면 바이너리와 같은 폴더에 주석이 달린 `config.xml`이 생성됩니다.
포트(기본 8282)·바인딩 주소·데이터/로그 위치·세션 시간·터미널 사용
여부·사이트 이름·기본 언어/스킨·업로드 제한·공유 만료·감사 보관·
에이전트 소켓 등 설정 항목이 전부 들어 있습니다. 고친 뒤
`./restart.sh`로 재기동하면 반영됩니다. 이미 있는 `config.xml`은
재설치해도 덮어쓰지 않습니다.

```xml
<server>
  <host>0.0.0.0</host>
  <port>8282</port>   <!-- 바꾸면 재기동 후 새 포트로 접속 -->
</server>
```

우선순위는 기본값 < `config.xml` < 환경변수입니다. 관리자 비밀번호와
에이전트 토큰 같은 비밀값은 `config.xml`에 넣지 않고, `<secrets>`가
가리키는 0600 파일(`config/server.env`, `config/agent.env`)에 보관합니다.
설정 파일이 잘못됐으면 어느 항목이 문제인지 알려주고 기동을 거부합니다.
전체 항목은 [config.xml.example](config.xml.example)과
[docs/deployment.md](docs/deployment.md)를 보세요.

릴리스 자산은 태그(`v*`) 푸시 시 GitHub Actions가 테스트 통과 후
amd64/arm64 바이너리, 설치 스크립트, SHA256SUMS를 만들어 올립니다.

### 체험·평가 (가상 계정 mock)

실제 호스트 계정을 건드리지 않고 기능을 체험할 수 있습니다.

```bash
bash install.sh --demo       # 데모 계정 포함, loopback 전용
bash install.sh --local      # systemd 없이 현재 계정으로 로컬 실행
./stop.sh                       # 종료 (restart.sh/status.sh도 있음)
```

Windows에서는 `install.bat`이 Podman 스택으로 체험 환경을 띄웁니다.
실제 호스트 관리는 리눅스에서 위 설치를 따르세요. Podman/Quadlet/Kubernetes
구성은 보조 경로로 [docs/deployment.md](docs/deployment.md)에 정리했습니다.

외부 공개 시에는 앞단에 TLS 리버스 프록시를 두고 8282 포트는 프록시에서만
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
- 빈 폴더에 설치 스크립트 하나만 놓고 실행하는 단독 부트스트랩
  (바이너리 다운로드·체크섬 검증·스크립트 생성·기동·종료)과
  소스 빌드 설치(`--from-source`) 두 경로 모두 실측 검증했습니다.
- 미검증: 실제 Linux 호스트 계정 변경(host 모드), 실제 systemd 호스트
  설치·서비스 제어, 사용자 PC install 실행, 실기기 표시,
  Kubernetes 실클러스터 배포와 TLS 종단 구성

## 라이선스

Apache-2.0. 기존 제품의 코드를 복사하지 않고 재구현했습니다.
의존성 라이선스 기록은 [docs/licenses.md](docs/licenses.md)를 참고하세요.
