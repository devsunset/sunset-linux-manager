# 진행 상태

- [x] 1단계: 새 저장소 생성, 아키텍처·보안 모델·API 계약 확정
- [x] 2단계: 서버/에이전트 코어 (인증·권한·파일 jail·계정·감사)
- [x] 3단계: 콘솔 UI 전 화면 (KO/EN, 스킨)
- [x] 4단계: Podman/Quadlet/Kubernetes, full-setup 원클릭 설치
- [x] 5단계: 내장 웹 터미널 (WebSocket PTY, 멀티탭, resize, 전체화면, 경로 연동)
- [x] 6단계: 테스트 43건·보안 테스트·CI 전체 통과·전 화면 캡쳐 검수·문서 현행화

## 미검증 (정직하게)

- 실제 Linux 호스트 계정 변경 (host 모드 useradd/chpasswd/uid 강등)
- 사용자 PC에서 full-setup.sh/.bat 실제 실행
- 실기기(모바일/태블릿) 표시와 터치
- Kubernetes 실클러스터 배포, TLS 종단 구성
