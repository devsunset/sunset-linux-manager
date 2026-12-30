# 진행 상태

- [x] 1단계: 새 저장소 생성, 아키텍처·보안 모델·API 계약 확정
- [x] 2단계: 서버/에이전트 코어 (인증·권한·파일 jail·계정·감사)
- [x] 3단계: 콘솔 UI 전 화면 (KO/EN, 스킨)
- [x] 4단계: 배포 경로와 full-setup 원클릭 설치
- [x] 5단계: 내장 웹 터미널 (WebSocket PTY, 멀티탭, resize, 전체화면, 경로 연동)
- [x] 6단계: 테스트·보안 테스트·CI·전 화면 캡쳐 검수·문서 현행화
- [x] 2차 고도화: 서비스·프로세스·휴지통·zip·2FA, 전수 재감사 결함 수정,
      성능 개선, CI 전체 통과 확인

## Go 단일 바이너리 전환

- [ ] 서버/에이전트 Go 재작성 (serve/agent/version/hash 서브커맨드,
      콘솔 go:embed) — 담당 병렬 진행 중, 동등성 검증 후 기존 Node판 제거
- [x] 배포: scripts/build.sh (콘솔 빌드→embed 복사→CGO_ENABLED=0 정적
      바이너리, amd64/arm64, 버전 ldflags, SHA256SUMS, placeholder 복원)
- [x] 배포: scripts/install.sh (바이너리 /usr/local/bin 설치, 전용
      비특권 계정, 디렉터리·권한, systemd 유닛 2개 하드닝, 무작위
      토큰·관리자 비밀번호 env 0600·한 번만 안내, 멱등 재실행·기존
      비밀값 보존, 헬스 체크) + scripts/uninstall.sh (기본 보존/--purge)
- [x] 배포: full-setup.sh 바이너리 방식 전환 (Linux+systemd 호스트 설치,
      로컬 mock 실행, Podman 보조 경로, --demo loopback 강제, --stop/--reset)
- [x] 배포: full-setup.bat은 Windows 체험 전용(Podman)으로 명시
- [x] 배포: Podman 보조 경로 유지 결정, 단일 바이너리 Containerfile로
      교체, compose/Quadlet/Kubernetes 단일 이미지(serve/agent 역할) 반영
- [x] CI: Go vet·테스트, 콘솔 빌드, 바이너리 스모크(빈 상태 기동→헬스→
      로그인, 데모 계정 부재·역할별 차단·root 실행 거부), amd64/arm64
      크로스 빌드, ShellCheck, secret-scan(옛 명칭 0건 포함), Go/npm
      라이선스 검사, 설치·제거 접두사 스모크, 컨테이너 스택 스모크
- [x] 문서: README·architecture·deployment·security·guide·api-contract·
      legacy-analysis를 바이너리 설치 기준으로 현행화, docs/licenses.md 신설
      (의존성 실제 목록은 통합 시 기입)

## 미검증 (정직하게)

- 실제 Linux 호스트 계정 변경 (host 모드 useradd/chpasswd/uid 강등)
- 실제 systemd 호스트에서 install.sh 설치·서비스 제어·저널 조회
- 사용자 PC에서 full-setup.sh/.bat 실제 실행
- 실기기(모바일/태블릿) 표시와 터치
- Kubernetes 실클러스터 배포, TLS 종단 구성
- 컨테이너 이미지 실제 빌드·기동 (로컬에 Podman/Docker 없음, CI에서 검증)
