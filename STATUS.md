# 진행 상태

- [x] 1단계: 새 저장소 생성, 아키텍처·보안 모델·API 계약 확정
- [x] 2단계: 서버/에이전트 코어 (인증·권한·파일 jail·계정·감사)
- [x] 3단계: 콘솔 UI 전 화면 (KO/EN, 스킨)
- [x] 4단계: Podman/Quadlet/Kubernetes, full-setup 원클릭 설치
- [x] 5단계: 내장 웹 터미널 (WebSocket PTY, 멀티탭, resize, 전체화면, 경로 연동)
- [x] 6단계: 테스트 43건·보안 테스트·CI 전체 통과·전 화면 캡쳐 검수·문서 현행화

## 2차 고도화

- [ ] 서버/에이전트 신규 기능 (서비스·프로세스·휴지통·zip·2FA 등) — 담당 병렬 진행 중
- [ ] 콘솔 UI 신규 화면 — 담당 병렬 진행 중
- [x] 배포·CI·문서: SEED_DEMO 기본 끔 전제 반영, 기본 비밀번호·토큰 제거
      (무작위 생성+안내, 데모는 명시적 opt-in+loopback)
- [x] 배포·CI·문서: compose agent/server 볼륨 분리, loopback 바인딩 정책,
      리소스 제한·헬스체크, 프로젝트명 고유화
- [x] 배포·CI·문서: systemd 하드닝(env 권한, ReadWritePaths 축소),
      install-agent 비특권 빌드·수동 설정 보존·재시작+헬스 체크·Node 검사
- [x] 배포·CI·문서: full-setup.sh/.bat reset 실패 중단, CSPRNG,
      .env 권한/ACL, 포트 설정 반영, 멱등 재실행
- [x] 배포·CI·문서: Kubernetes SEED_DEMO 명시, PVC 분리, 리소스 제한,
      securityContext(readOnlyRootFilesystem·seccomp·runAsNonRoot), 태그 정책
- [x] 배포·CI·문서: Containerfile prune 실패 노출, 소스 복사 최소화,
      비특권 사용자, 헬스체크
- [x] 배포·CI·문서: CI 최소 권한, npm audit, 스모크(agent.ok·역할별 차단·
      데모 계정 부재), 실패 시 정리, secret-scan 확충, 라이선스 누락=실패
- [x] 배포·CI·문서: README/docs 현행화(보안 모델, 배포, 사용자 매뉴얼,
      넣지 않은 기능과 이유, 단일 노드 한계, 성능 수치)
- [x] 최종 통합: 신규 기능 문서·API 계약·권한 표 확정
- [x] 성능 실측 수치 기입 (목록 1만 개 78ms 등)
- [x] CI 전체 통과 확인 (run 52766672154), 실스택 스모크 확인

## 미검증 (정직하게)

- 실제 Linux 호스트 계정 변경 (host 모드 useradd/chpasswd/uid 강등)
- 사용자 PC에서 full-setup.sh/.bat 실제 실행
- 실기기(모바일/태블릿) 표시와 터치
- Kubernetes 실클러스터 배포, TLS 종단 구성
- 실제 systemd 호스트에서 서비스 제어·저널 조회
