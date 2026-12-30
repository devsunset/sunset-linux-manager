package server

import (
	"os"
	"path/filepath"
	"strings"
)

// Node판 seed-files.ts와 동일한 데모 샘플 파일.
var seedFileContents = map[string]string{
	"readme.txt":                      "SUNSET Linux Manager 파일 공간에 오신 것을 환영합니다.\n\n이 공간은 콘솔 계정별 범위로 나뉩니다.\n- admin 계정은 전체 파일 공간을 볼 수 있습니다.\n- operator/viewer 계정은 자기 이름의 폴더 안에서만 작업합니다.\n\n파일을 올리고, 편집하고, 공유 링크를 만들어 보세요.\n",
	"admin/readme.txt":                "관리자 파일 공간입니다.\n\n- 문서/ 폴더에 운영 메모를 모아 두었습니다.\n- 설정-예시/ 폴더에는 서버 설정 예시가 있습니다.\n- 사진/ 폴더는 이미지 미리보기 확인용입니다.\n\n관리자 계정은 operator/viewer 폴더까지 전체를 볼 수 있습니다.\n",
	"admin/문서/운영-메모.txt":              "운영 메모 (예시)\n\n1. 매주 월요일 백업 상태 확인\n2. 신규 입사자 계정은 리눅스 사용자 메뉴에서 만들고 그룹에 배정\n3. 퇴사자 계정은 먼저 잠금(locked) 후 30일 뒤 삭제\n4. 공유 링크는 만료 기간과 비밀번호를 꼭 설정할 것\n\n이 파일은 파일 편집기에서 바로 수정할 수 있습니다.\n",
	"admin/문서/점검-체크리스트.md":            "# 월간 점검 체크리스트\n\n- [ ] 디스크 사용량 확인 (대시보드)\n- [ ] 감사 로그에서 실패한 로그인 확인\n- [ ] 만료된 공유 링크 정리\n- [ ] 잠긴 계정 목록 검토\n- [ ] 에이전트 모드(host/mock) 확인\n",
	"admin/설정-예시/server.conf.example": "# SUNSET Linux Manager 서버 설정 예시\n# 실제 값은 환경변수로 주입합니다. 이 파일은 참고용입니다.\n\nSERVER_PORT=3300\nDATA_DIR=/var/lib/sunset-linux-manager\nFILES_ROOT=/var/lib/sunset-linux-manager/files\nAGENT_SOCKET=/run/sunset-linux-manager/agent.sock\n# AGENT_TOKEN은 비밀값 저장소에서 주입하세요. 파일에 평문으로 두지 마세요.\nSESSION_HOURS=12\n",
	"admin/사진/설명.txt":                 "사진 폴더입니다.\n\n이미지 파일(png/jpg/gif/webp)을 올리면 파일 목록에서 미리보기를 볼 수 있습니다.\n",
	"operator/readme.txt":             "운영자 파일 공간입니다.\n\n파일 업로드·편집·공유 링크 만들기가 가능합니다.\n리눅스 사용자/그룹은 조회만 할 수 있고, 변경은 관리자만 가능합니다.\n웹 터미널은 본인 리눅스 계정(operator1)으로 열립니다.\n",
	"operator/문서/작업-일지.txt":           "작업 일지 (예시)\n\n2026-12-30  파일 공간 초기 구성 확인\n2026-12-30  공유 링크 만료/비밀번호 동작 확인\n\n날짜와 작업 내용을 한 줄씩 기록해 보세요.\n",
	"operator/사진/설명.txt":              "운영자 사진 폴더입니다. 이미지를 올리면 미리보기가 표시됩니다.\n",
	"viewer/readme.txt":               "조회자 파일 공간입니다.\n\n파일 조회와 다운로드만 가능합니다. 업로드·편집·공유·터미널은 권한이 없습니다.\n권한이 필요하면 관리자에게 역할 변경을 요청하세요.\n",
	"viewer/문서/읽기-전용-안내.txt":          "이 폴더의 파일은 읽기 전용으로 제공됩니다.\n\n내용 확인은 파일 목록에서 파일을 선택하면 됩니다.\n다운로드는 가능하지만 수정본을 다시 올릴 수는 없습니다.\n",
}

// seedFiles는 FILES_ROOT에 샘플 파일/폴더를 한 번만 시드한다(이미 있으면 건드리지 않는다).
func seedFiles(filesRoot string) {
	for relPath, content := range seedFileContents {
		target := filepath.Join(append([]string{filesRoot}, strings.Split(relPath, "/")...)...)
		if _, err := os.Stat(target); err == nil {
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			continue
		}
		_ = os.WriteFile(target, []byte(content), 0o644)
	}
	for _, dir := range []string{"admin/사진", "operator/사진", "viewer/문서"} {
		_ = os.MkdirAll(filepath.Join(append([]string{filesRoot}, strings.Split(dir, "/")...)...), 0o755)
	}
}
