<p align="center"><img src="docs/assets/logo.svg" width="84" height="84" alt="SUNSET Linux Manager 로고"></p>

# SUNSET Linux Manager

리눅스 서버의 파일·계정·그룹·터미널을 웹으로 안전하게 관리하는 콘솔입니다.
기존 제품의 전면 리뉴얼로,
기존 저장소는 그대로 두고 새 저장소에서 권한 분리 구조로 다시 만들었습니다.

![대시보드](docs/assets/dashboard.png)

## 왜 다시 만들었나

기존 제품은 웹서버 전체를 `sudo` root로 실행하고, 웹 요청에서 `useradd`/`chpasswd`/`chown`을
`sh -c` 문자열 조립으로 직접 실행했습니다. 로그인 우회나 명령 주입 하나면
서버 전체가 root로 넘어가는 구조였습니다. SUNSET Linux Manager는 기능은 유지하되
권한 구조를 처음부터 다시 설계했습니다. 전수 분석은 [docs/legacy-analysis.md](docs/legacy-analysis.md).

## 핵심 설계: 권한 분리

```
브라우저 ── 3300 ──▶ 콘솔+API (전용 비특권 계정, Pod)
                        │  Unix 소켓 + 토큰 + 허용목록
                        ▼
                     특권 에이전트 (호스트 systemd, root)
                        │  인자 배열 실행만 (셸 없음)
                        ▼
              useradd/usermod/chpasswd/groupadd/chown, PTY 세션
```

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
[API 계약](docs/api-contract.md) · [배포](docs/deployment.md) · [사용 가이드](docs/guide.md)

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

### 2차 고도화

- **서비스 관리**: systemd 서비스 목록·상태, 시작/중지/재시작, 로그 조회
- **프로세스**: 프로세스 목록·검색, 종료(시그널) — 권한 범위 안에서만
- **파일 휴지통**: 삭제 복원·영구 삭제, 보관 기간
- **압축**: zip 압축 다운로드·압축 해제 (범위 jail 안에서만)
- **2단계 인증(2FA)**: TOTP 등록·해제, 복구 코드
- **파일 고도화**: 다중 선택 일괄 작업, 하위 폴더 재귀 검색, 속성/권한(chmod), SHA-256 체크섬
- **실시간 지표**: CPU/메모리 추이 그래프, 네트워크, 30초 자동 새로고침
- **세션 관리**: 본인 로그인 세션 목록, 다른 세션 종료
- 자세한 사용법은 [사용 가이드](docs/guide.md)를 참고하세요.

| 파일 매니저 | 내장 터미널 |
|---|---|
| ![파일](docs/assets/files.png) | ![터미널](docs/assets/terminal.png) |
| 리눅스 사용자 | 모바일 |
| ![사용자](docs/assets/users.png) | ![모바일](docs/assets/mobile.png) |
| 서비스 | 프로세스 |
| ![서비스](docs/assets/services.png) | ![프로세스](docs/assets/processes.png) |

## 원클릭 설치

```bash
git clone https://github.com/devsunset/sunset-linux-manager.git
cd sunset-linux-manager
./full-setup.sh        # Windows: full-setup.bat
```

Podman 확인·설치 시도부터 비밀값 생성, 빌드, 기동, 헬스 체크까지 자동 진행하고
실패 시 한 번 자동 복구합니다.

- 접속: <http://localhost:3300> (loopback 전용 바인딩)
- 관리자: `admin` / 설치 완료 안내에 **한 번만 표시되는 무작위 비밀번호**
  (이후에는 `.env`에서 확인, 로그인 후 즉시 변경하세요)
- 데모 계정은 만들지 않습니다. 체험용 데모 계정이 필요하면
  `./full-setup.sh --demo` (Windows: `full-setup.bat --demo`)로 명시적으로
  켜세요. 데모 모드는 loopback으로만 열리고 실제 호스트 계정은 건드리지 않습니다.

컨테이너 스택의 에이전트는 가상 계정(mock) 모드입니다. 실제 호스트 계정
관리는 아래 systemd 설치를 따르세요.

## 실제 리눅스 호스트 관리

콘솔+API는 비특권으로, 특권 에이전트만 root로 분리해 설치합니다.

```bash
npm ci && npm run build   # 일반 계정으로 빌드 (root 빌드 금지)
sudo ./deploy/systemd/install-agent.sh
```

전용 계정·그룹 생성, 무작위 토큰·관리자 비밀번호 생성, systemd 유닛
설치·활성화, 재시작과 헬스 체크까지 자동입니다. 기존 설정은 보존됩니다.
Podman Compose / Quadlet / Kubernetes 구성은 [docs/deployment.md](docs/deployment.md) 참고.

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
단일 볼륨에 있어 백업은 단순하지만, 동시 접속·대규모 파일 작업 성능은
호스트 사양에 종속됩니다.

성능 실측(개발 VM, 중앙값): 파일 1만 개 폴더 이름순 목록 2,494ms → 78ms,
크기순 12,826ms → 652ms, 감사 5만 행 검색 104ms → 27ms,
대시보드 65ms → 7.5ms. 정적 자산은 gzip+immutable 캐시로 재방문 전송을 없앴고,
업로드/다운로드는 스트리밍이라 파일 크기와 무관하게 메모리 사용이 일정합니다.

## 개발

```bash
npm ci
npm run build        # shared -> server/agent/console
npm test             # 단위/통합/보안 테스트
npm run typecheck && npm run lint
```

스택: Node.js 24 + TypeScript, Fastify, React + Vite, xterm.js, SQLite(WAL).
자매 제품 SUNSET CMS/GATEWAY와 같은 계열로 통일했고, 오픈소스는 MIT/Apache-2.0만 사용합니다.

## 검증 상태

- 테스트 88건 통과(권한 매트릭스, 개행 주입·명령 주입·경로 탈출 차단,
  root 실행 거부, 비밀번호 로그 미노출, WebSocket PTY 왕복·resize,
  공유 만료·무차별 대입 제한, zip slip, 휴지통 왕복, TOTP 벡터 등), 소스 경고 0건
- GitHub Actions CI: 빌드·테스트·npm audit·ShellCheck·컨테이너 빌드+
  스택 스모크(운영 전제 데모 계정 부재 검사, 데모 opt-in 역할별 차단 검사)
- 실스택 기동 후 전 화면 캡쳐 검수(데스크톱/모바일, 로그인 상태, 터미널 명령 실행 포함)
- 2차 고도화 완료: 전수 재감사 결함 수정, 성능 개선, 서비스/프로세스/휴지통/zip/2FA 추가
- 미검증: 실제 Linux 호스트 계정 변경(host 모드), 사용자 PC full-setup 실행, 실기기 표시

## 라이선스

Apache-2.0. 기존 제품의 코드를 복사하지 않고 재구현했습니다.
