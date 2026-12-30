package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// ---- 공유 계약 (packages/shared/test) ----

func TestPermissionMatrix(t *testing.T) {
	if len(permissionsForRole("admin")) != len(allPermissions) {
		t.Fatal("admin은 모든 권한을 가져야 한다")
	}
	for _, perm := range []string{"files.write", "files.share", "terminal.use", "services.read", "processes.read"} {
		if !hasPermission("operator", perm) {
			t.Fatalf("operator에 %s 권한이 있어야 한다", perm)
		}
	}
	for _, perm := range []string{"users.write", "groups.write", "audit.read", "settings.write", "accounts.write", "services.write", "processes.write"} {
		if hasPermission("operator", perm) {
			t.Fatalf("operator에 %s 권한이 없어야 한다", perm)
		}
	}
	for _, perm := range allPermissions {
		allowed := perm == "dashboard.read" || perm == "files.read" ||
			perm == "users.read" || perm == "groups.read"
		if hasPermission("viewer", perm) != allowed {
			t.Fatalf("viewer 권한 %s 불일치", perm)
		}
	}
}

func TestNameValidation(t *testing.T) {
	for _, name := range []string{"alice", "a", "_svc", "user-1", "user_2", strings.Repeat("a", 32)} {
		if problem := validateLinuxName(name); problem != "" {
			t.Fatalf("%q 통과해야 한다: %s", name, problem)
		}
	}
	for _, name := range []string{"root", "sudo", "admin", "systemd-network", "www-data"} {
		if validateLinuxName(name) == "" {
			t.Fatalf("예약어 %q 거부해야 한다", name)
		}
	}
	for _, name := range []string{"", "Alice", "1alice", "a b", "a;rm -rf", "$(id)", "a/b", "../etc", "a:b", strings.Repeat("a", 33), "-alice"} {
		if validateLinuxName(name) == "" {
			t.Fatalf("주입/형식 오류 %q 거부해야 한다", name)
		}
	}
	for _, shell := range allowedShells {
		if !isAllowedShell(shell) {
			t.Fatalf("셸 %q 허용해야 한다", shell)
		}
	}
	for _, shell := range []string{"/bin/zsh", "/bin/bash -c id", "bash", ""} {
		if isAllowedShell(shell) {
			t.Fatalf("셸 %q 거부해야 한다", shell)
		}
	}
}

func TestTerminalClampAndSharedValidation(t *testing.T) {
	cols, rows := clampTerminalSize(nil, nil)
	if cols != 80 || rows != 24 {
		t.Fatalf("기본값 80x24, got %dx%d", cols, rows)
	}
	small, big := 1, 9999
	cols, rows = clampTerminalSize(&small, &big)
	if cols != 2 || rows != 200 {
		t.Fatalf("clamp 범위, got %dx%d", cols, rows)
	}
	seen := map[string]bool{}
	for _, action := range auditActions {
		if seen[action] {
			t.Fatalf("감사 액션 중복: %s", action)
		}
		seen[action] = true
	}
	if validatePassword("short", 8) == "" ||
		validatePassword("valid-pass\nroot:x", 8) == "" ||
		validatePassword(strings.Repeat("a", 73), 8) == "" ||
		validatePassword("valid-pass-123", 8) != "" {
		t.Fatal("비밀번호 정책 불일치")
	}
	for _, unit := range []string{"ssh", "ssh.service", "foo@bar.service", "backup.timer", "a-b_c:d.service"} {
		if validateServiceUnit(unit) != "" {
			t.Fatalf("유닛 %q 통과해야 한다", unit)
		}
	}
	for _, unit := range []string{"", "-ssh", "ssh service", "ssh;rm", "../ssh", "ssh/unit", "ssh..service", ".ssh"} {
		if validateServiceUnit(unit) == "" {
			t.Fatalf("유닛 %q 거부해야 한다", unit)
		}
	}
}

// ---- root 실행 거부 / jail ----

func TestRootPolicy(t *testing.T) {
	ok, _, message := checkRootPolicy(0, "")
	if ok || !strings.Contains(message, "root로 실행할 수 없습니다") {
		t.Fatal("uid 0 + ALLOW_ROOT 없음이면 거부해야 한다")
	}
	ok, warning, _ := checkRootPolicy(0, "1")
	if !ok || !strings.Contains(warning, "경고") {
		t.Fatal("ALLOW_ROOT=1이면 경고와 함께 허용해야 한다")
	}
	if ok, _, _ := checkRootPolicy(1000, ""); !ok {
		t.Fatal("비특권 uid는 허용해야 한다")
	}
}

func TestFileJail(t *testing.T) {
	workDir := t.TempDir()
	scope := filepath.Join(workDir, "jail-scope")
	outside := filepath.Join(workDir, "jail-outside")
	if err := os.MkdirAll(filepath.Join(scope, "문서"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(scope, "탈출링크")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(scope, "문서"), filepath.Join(scope, "내부링크")); err != nil {
		t.Fatal(err)
	}
	if resolved, err := resolveInScope(scope, "문서", true); err != nil || !strings.Contains(resolved, "문서") {
		t.Fatalf("내부 경로: %s %v", resolved, err)
	}
	if _, err := resolveInScope(scope, "", true); err != nil {
		t.Fatal(err)
	}
	for _, escape := range []string{
		"../jail-outside/secret.txt", "문서/../../jail-outside",
		"탈출링크/secret.txt", "탈출링크/new-file.txt",
	} {
		if _, err := resolveInScope(scope, escape, true); err == nil {
			t.Fatalf("탈출 %q 차단해야 한다", escape)
		}
	}
	if resolved, err := resolveInScope(scope, "내부링크/새파일.txt", true); err != nil ||
		!strings.Contains(resolved, "새파일.txt") {
		t.Fatalf("내부 링크: %s %v", resolved, err)
	}
}

// ---- 인증/권한 ----

func TestAuthAndPermissions(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()

	expectStatus(t, ta.do("GET", "/api/auth/me", "", nil, nil), 401, "미인증")
	expectStatus(t, ta.do("POST", "/api/auth/login", "", map[string]any{
		"username": "admin", "password": "wrong-password",
	}, nil), 401, "잘못된 비밀번호")

	adminMe := ta.do("GET", "/api/auth/me", ta.cookies["admin"], nil, nil)
	expectStatus(t, adminMe, 200, "admin me")
	user := adminMe.json["user"].(map[string]any)
	if user["role"] != "admin" || user["linuxUsername"] != "demo" {
		t.Fatalf("admin user: %v", user)
	}
	if !strings.Contains(fmt.Sprint(user["permissions"]), "accounts.write") {
		t.Fatal("admin 권한에 accounts.write 필요")
	}
	agent := adminMe.json["agent"].(map[string]any)
	if agent["mode"] != "mock" || agent["ok"] != true {
		t.Fatalf("agent 상태: %v", agent)
	}
	viewerMe := ta.do("GET", "/api/auth/me", ta.cookies["viewer"], nil, nil)
	if strings.Contains(fmt.Sprint(viewerMe.json["user"].(map[string]any)["permissions"]), "files.write") {
		t.Fatal("viewer에 files.write가 없어야 한다")
	}

	cases := []struct {
		user, method, path string
		body               any
	}{
		{"viewer", "POST", "/api/files/mkdir", map[string]any{"path": "새폴더"}},
		{"viewer", "POST", "/api/shares", map[string]any{"path": "readme.txt"}},
		{"viewer", "POST", "/api/terminal/sessions", map[string]any{}},
		{"viewer", "GET", "/api/audit", nil},
		{"viewer", "PUT", "/api/settings", map[string]any{"siteName": "x"}},
		{"operator", "POST", "/api/linux-users", map[string]any{"username": "mallory", "shell": "/bin/bash", "groups": []string{}}},
		{"operator", "POST", "/api/linux-groups", map[string]any{"name": "mallory"}},
		{"operator", "GET", "/api/accounts", nil},
		{"operator", "GET", "/api/audit", nil},
	}
	for _, tc := range cases {
		response := ta.do(tc.method, tc.path, ta.cookies[tc.user], tc.body, nil)
		if response.status != 403 || response.json["code"] != "FORBIDDEN" {
			t.Fatalf("%s %s %s: %d %s", tc.user, tc.method, tc.path, response.status, response.body)
		}
	}

	// 로그인 실패 횟수 제한
	lastStatus := 0
	for i := 0; i < 11; i++ {
		lastStatus = ta.do("POST", "/api/auth/login", "", map[string]any{
			"username": "nosuchuser", "password": "whatever123",
		}, nil).status
	}
	if lastStatus != 429 {
		t.Fatalf("로그인 제한 429 기대, got %d", lastStatus)
	}
}

// ---- 파일 CRUD/검색/정렬/페이지 ----

func TestFilesCRUD(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()
	operator := ta.cookies["operator"]

	list := ta.do("GET", "/api/files", operator, nil, nil)
	expectStatus(t, list, 200, "operator 목록")
	if list.json["path"] != "" || list.json["parent"] != nil {
		t.Fatalf("루트 목록: %v", list.json)
	}

	expectStatus(t, ta.do("POST", "/api/files/mkdir", operator,
		map[string]any{"path": "작업/하위"}, nil), 200, "mkdir")
	expectStatus(t, ta.do("PUT", "/api/files/content", operator,
		map[string]any{"path": "작업/메모.txt", "content": "안녕하세요"}, nil), 200, "쓰기")
	content := ta.do("GET", "/api/files/content?path="+urlQuery("작업/메모.txt"), operator, nil, nil)
	expectStatus(t, content, 200, "읽기")
	if content.json["content"] != "안녕하세요" {
		t.Fatalf("내용: %v", content.json)
	}

	// 검색/정렬/페이지
	search := ta.do("GET", "/api/files/search?q="+urlQuery("메모"), operator, nil, nil)
	expectStatus(t, search, 200, "검색")
	if search.json["total"].(float64) < 1 {
		t.Fatalf("검색 결과: %v", search.json)
	}
	sorted := ta.do("GET", "/api/files?path="+urlQuery("작업")+"&sort=size&order=desc&page=1&pageSize=1", operator, nil, nil)
	expectStatus(t, sorted, 200, "정렬/페이지")
	if len(sorted.json["items"].([]any)) != 1 {
		t.Fatalf("페이지 크기: %v", sorted.json)
	}
	filtered := ta.do("GET", "/api/files?q=readme", operator, nil, nil)
	if filtered.json["total"].(float64) != 1 {
		t.Fatalf("q 필터: %v", filtered.json)
	}

	// rename/copy/move
	expectStatus(t, ta.do("POST", "/api/files/copy", operator,
		map[string]any{"from": "작업/메모.txt", "to": "작업/복사본.txt"}, nil), 200, "copy")
	expectStatus(t, ta.do("POST", "/api/files/rename", operator,
		map[string]any{"from": "작업/복사본.txt", "to": "작업/이름변경.txt"}, nil), 200, "rename")
	expectStatus(t, ta.do("POST", "/api/files/move", operator,
		map[string]any{"from": "작업/이름변경.txt", "to": "작업/하위/이동.txt"}, nil), 200, "move")
	// 충돌/자기 자신 안으로
	expectStatus(t, ta.do("POST", "/api/files/copy", operator,
		map[string]any{"from": "작업/메모.txt", "to": "작업/메모.txt"}, nil), 400, "자기 자신")
	expectStatus(t, ta.do("POST", "/api/files/mkdir", operator,
		map[string]any{"path": "작업"}, nil), 409, "mkdir 충돌")

	// 다운로드/미리보기
	download := ta.do("GET", "/api/files/download?path="+urlQuery("작업/메모.txt"), operator, nil, nil)
	expectStatus(t, download, 200, "다운로드")
	if string(download.body) != "안녕하세요" {
		t.Fatalf("다운로드 본문: %q", download.body)
	}
	preview := ta.do("GET", "/api/files/preview?path="+urlQuery("작업/메모.txt"), operator, nil, nil)
	expectStatus(t, preview, 200, "미리보기")

	// 삭제는 휴지통 이동
	deleted := ta.do("DELETE", "/api/files?path="+urlQuery("작업/하위/이동.txt"), operator, nil, nil)
	expectStatus(t, deleted, 200, "삭제")
	if deleted.json["trashId"] == nil || deleted.json["trashId"] == "" {
		t.Fatalf("trashId: %v", deleted.json)
	}

	// 업로드 + 파일명 sanitize
	upload := ta.upload(operator, "", "../../evil.txt", []byte("업로드 내용"), false)
	expectStatus(t, upload, 200, "업로드")
	if upload.json["name"] != "evil.txt" {
		t.Fatalf("sanitize: %v", upload.json)
	}
	uploaded := ta.do("GET", "/api/files/content?path=evil.txt", operator, nil, nil)
	if uploaded.json["content"] != "업로드 내용" {
		t.Fatalf("업로드 내용: %v", uploaded.json)
	}

	// viewer 범위 탈출 차단
	viewer := ta.cookies["viewer"]
	escape := ta.do("GET", "/api/files/content?path="+urlQuery("../operator/readme.txt"), viewer, nil, nil)
	if escape.status != 400 {
		t.Fatalf("범위 탈출 400 기대: %d %s", escape.status, escape.body)
	}
	otherScope := ta.do("GET", "/api/files?path="+urlQuery("../admin"), viewer, nil, nil)
	if otherScope.status != 400 {
		t.Fatalf("다른 범위 400 기대: %d", otherScope.status)
	}
}

func urlQuery(value string) string {
	replacer := strings.NewReplacer(" ", "%20", "/", "%2F")
	// 한글은 그대로 둬도 Go 클라이언트가 인코딩한다.
	return replacer.Replace(value)
}

func (ta *testApp) upload(cookie, dir, filename string, content []byte, overwrite bool) testResponse {
	ta.t.Helper()
	var buffer bytes.Buffer
	writer := multipart.NewWriter(&buffer)
	part, err := writer.CreateFormFile("file", filename)
	if err != nil {
		ta.t.Fatal(err)
	}
	if _, err := part.Write(content); err != nil {
		ta.t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		ta.t.Fatal(err)
	}
	path := "/api/files/upload?path=" + urlQuery(dir)
	if overwrite {
		path += "&overwrite=1"
	}
	return ta.do("POST", path, cookie, buffer.Bytes(),
		map[string]string{"content-type": writer.FormDataContentType()})
}

// ---- 공유 링크 ----

func TestShares(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()
	operator := ta.cookies["operator"]

	created := ta.do("POST", "/api/shares", operator, map[string]any{
		"path": "readme.txt", "expiresInDays": 7, "password": "share-pass-1",
	}, nil)
	expectStatus(t, created, 201, "공유 생성")
	share := created.json["share"].(map[string]any)
	token, _ := share["token"].(string)
	if token == "" || share["url"] != "/s/"+token || share["hasPassword"] != true {
		t.Fatalf("공유 뷰: %v", share)
	}

	page := ta.do("GET", "/s/"+token, "", nil, nil)
	expectStatus(t, page, 200, "공유 페이지")
	if !strings.Contains(string(page.body), "readme.txt") ||
		!strings.Contains(string(page.body), `type="password"`) {
		t.Fatalf("공유 페이지 본문: %s", page.body)
	}
	wrong := ta.do("POST", "/s/"+token+"/download", "",
		map[string]any{"password": "wrong-pass"}, nil)
	expectStatus(t, wrong, 401, "공유 비밀번호 오류")
	download := ta.do("POST", "/s/"+token+"/download", "",
		"password=share-pass-1",
		map[string]string{"content-type": "application/x-www-form-urlencoded"})
	expectStatus(t, download, 200, "공유 다운로드")
	if len(download.body) == 0 {
		t.Fatal("공유 다운로드 본문이 비어 있다")
	}
	list := ta.do("GET", "/api/shares", operator, nil, nil)
	items := list.json["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["downloads"].(float64) != 1 {
		t.Fatalf("다운로드 카운트: %v", list.json)
	}
	if items[0].(map[string]any)["token"] != nil {
		t.Fatal("목록에 토큰 원문이 없어야 한다")
	}

	// 만료된 링크
	expired := ta.do("POST", "/api/shares", operator, map[string]any{
		"path": "readme.txt", "expiresInDays": 1,
	}, nil)
	expiredToken := expired.json["share"].(map[string]any)["token"].(string)
	if _, err := ta.app.db.raw.Exec(
		"UPDATE shares SET expires_at = ? WHERE token_hash = ?",
		formatISO(time.Now().Add(-time.Hour)), hashShareToken(expiredToken)); err != nil {
		t.Fatal(err)
	}
	expectStatus(t, ta.do("GET", "/s/"+expiredToken, "", nil, nil), 410, "만료 페이지")
	expectStatus(t, ta.do("POST", "/s/"+expiredToken+"/download", "",
		map[string]any{}, nil), 410, "만료 다운로드")
	expectStatus(t, ta.do("GET", "/s/no-such-token", "", nil, nil), 404, "없는 토큰")

	// 삭제
	shareID := int64(share["id"].(float64))
	expectStatus(t, ta.do("DELETE", fmt.Sprintf("/api/shares/%d", shareID), operator, nil, nil),
		200, "공유 삭제")
	expectStatus(t, ta.do("GET", "/s/"+token, "", nil, nil), 404, "삭제 후 페이지")
}

// ---- 리눅스 사용자/그룹 + 대시보드 ----

func TestLinuxUsersGroupsDashboard(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()
	admin := ta.cookies["admin"]

	created := ta.do("POST", "/api/linux-users", admin, map[string]any{
		"username": "carol", "password": "carol-pass-123",
		"shell": "/bin/bash", "groups": []string{"developers"},
	}, nil)
	expectStatus(t, created, 201, "사용자 생성")
	if created.json["user"].(map[string]any)["home"] != "/home/carol" {
		t.Fatalf("home: %v", created.json)
	}
	if strings.Contains(string(created.body), "carol-pass-123") {
		t.Fatal("응답에 비밀번호가 있으면 안 된다")
	}
	list := ta.do("GET", "/api/linux-users?q=carol", ta.cookies["viewer"], nil, nil)
	if list.json["total"].(float64) != 1 {
		t.Fatalf("viewer 조회: %v", list.json)
	}
	patched := ta.do("PATCH", "/api/linux-users/carol", admin,
		map[string]any{"locked": true}, nil)
	if patched.json["user"].(map[string]any)["locked"] != true {
		t.Fatalf("잠금: %v", patched.json)
	}
	expectStatus(t, ta.do("POST", "/api/linux-users/carol/password", admin,
		map[string]any{"password": "new-carol-pass-1"}, nil), 200, "비밀번호 변경")

	group := ta.do("POST", "/api/linux-groups", admin, map[string]any{"name": "teamcarol"}, nil)
	expectStatus(t, group, 201, "그룹 생성")
	member := ta.do("POST", "/api/linux-groups/teamcarol/members", admin,
		map[string]any{"username": "carol"}, nil)
	if !strings.Contains(fmt.Sprint(member.json["group"].(map[string]any)["members"]), "carol") {
		t.Fatalf("멤버 추가: %v", member.json)
	}
	unmember := ta.do("DELETE", "/api/linux-groups/teamcarol/members/carol", admin, nil, nil)
	if strings.Contains(fmt.Sprint(unmember.json["group"].(map[string]any)["members"]), "carol") {
		t.Fatalf("멤버 제거: %v", unmember.json)
	}
	expectStatus(t, ta.do("POST", "/api/linux-users", admin, map[string]any{
		"username": "root", "shell": "/bin/bash", "groups": []string{},
	}, nil), 400, "root 생성 거부")
	expectStatus(t, ta.do("PATCH", "/api/linux-users/root", admin,
		map[string]any{"locked": true}, nil), 400, "root 수정 거부")
	expectStatus(t, ta.do("DELETE", "/api/linux-groups/teamcarol", admin, nil, nil), 200, "그룹 삭제")
	expectStatus(t, ta.do("DELETE", "/api/linux-users/carol", admin, nil, nil), 200, "사용자 삭제")

	dashboard := ta.do("GET", "/api/dashboard", ta.cookies["viewer"], nil, nil)
	expectStatus(t, dashboard, 200, "대시보드")
	if dashboard.json["agent"].(map[string]any)["mode"] != "mock" {
		t.Fatalf("agent: %v", dashboard.json["agent"])
	}
	counts := dashboard.json["counts"].(map[string]any)
	if counts["linuxUsers"].(float64) < 3 {
		t.Fatalf("카운트: %v", counts)
	}
	system := dashboard.json["system"].(map[string]any)
	if system["hostname"] == "" || system["disk"].(map[string]any)["total"].(float64) <= 0 {
		t.Fatalf("시스템: %v", system)
	}
	if _, exists := system["disk"].(map[string]any)["path"]; exists {
		t.Fatal("disk.path를 노출하면 안 된다")
	}
	// viewer는 audit.read/files.share가 없어 감사/공유 카운트가 노출되지 않는다.
	if _, exists := dashboard.json["recentAudit"]; exists {
		t.Fatal("viewer recentAudit 노출 금지")
	}
	if _, exists := counts["auditToday"]; exists {
		t.Fatal("viewer auditToday 노출 금지")
	}
	if _, exists := counts["shares"]; exists {
		t.Fatal("viewer shares 노출 금지")
	}
	adminDashboard := ta.do("GET", "/api/dashboard", admin, nil, nil)
	if _, exists := adminDashboard.json["recentAudit"]; !exists {
		t.Fatal("admin recentAudit 필요")
	}
}

// ---- 터미널 ----

func TestTerminalProxyAndSettings(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()
	operator := ta.cookies["operator"]

	created := ta.do("POST", "/api/terminal/sessions", operator, map[string]any{}, nil)
	expectStatus(t, created, 201, "터미널 생성")
	sessionID := created.json["id"].(string)
	if created.json["username"] != "operator1" {
		t.Fatalf("username: %v", created.json)
	}
	expectStatus(t, ta.do("POST", "/api/terminal/sessions/"+sessionID+"/input", operator,
		map[string]any{"data": "echo hello-terminal\n"}, nil), 200, "입력")
	output := ta.do("GET", "/api/terminal/sessions/"+sessionID+"/output?since=0", operator, nil, nil)
	expectStatus(t, output, 200, "출력")
	if !strings.Contains(output.json["data"].(string), "hello-terminal") {
		t.Fatalf("echo 왕복: %v", output.json)
	}
	// 다른 사용자 세션 접근 차단
	expectStatus(t, ta.do("GET", "/api/terminal/sessions/"+sessionID+"/output?since=0",
		ta.cookies["admin"], nil, nil), 404, "타인 세션")
	expectStatus(t, ta.do("DELETE", "/api/terminal/sessions/"+sessionID,
		ta.cookies["admin"], nil, nil), 404, "타인 삭제")
	expectStatus(t, ta.do("DELETE", "/api/terminal/sessions/"+sessionID, operator, nil, nil),
		200, "세션 종료")

	// 설정에서 터미널 끄면 403, 켜면 복구
	admin := ta.cookies["admin"]
	expectStatus(t, ta.do("PUT", "/api/settings", admin,
		map[string]any{"terminalEnabled": false}, nil), 200, "터미널 끄기")
	expectStatus(t, ta.do("POST", "/api/terminal/sessions", operator, map[string]any{}, nil),
		403, "꺼진 터미널")
	expectStatus(t, ta.do("PUT", "/api/settings", admin,
		map[string]any{"terminalEnabled": true}, nil), 200, "터미널 켜기")
	restored := ta.do("POST", "/api/terminal/sessions", operator, map[string]any{}, nil)
	expectStatus(t, restored, 201, "복구된 터미널")
	ta.do("DELETE", "/api/terminal/sessions/"+restored.json["id"].(string), operator, nil, nil)
}

func wsURL(ta *testApp, sessionID string) string {
	return "ws" + strings.TrimPrefix(ta.server.URL, "http") +
		"/api/terminal/sessions/" + sessionID + "/ws"
}

func wsDial(t *testing.T, ta *testApp, sessionID, cookie string, headers http.Header) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	if headers == nil {
		headers = http.Header{}
	}
	if cookie != "" {
		headers.Set("cookie", cookie)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return websocket.Dial(ctx, wsURL(ta, sessionID), &websocket.DialOptions{HTTPHeader: headers})
}

func wsReadUntil(t *testing.T, conn *websocket.Conn, wantType, contains string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_, raw, err := conn.Read(ctx)
		cancel()
		if err != nil {
			t.Fatalf("WS 읽기: %v", err)
		}
		var message map[string]any
		if err := json.Unmarshal(raw, &message); err != nil {
			t.Fatal(err)
		}
		if message["type"] == wantType &&
			(contains == "" || strings.Contains(fmt.Sprint(message["data"]), contains)) {
			return message
		}
	}
	t.Fatalf("WS %s 메시지(%q)를 받지 못했다", wantType, contains)
	return nil
}

func wsSend(t *testing.T, conn *websocket.Conn, message map[string]any) {
	t.Helper()
	raw, _ := json.Marshal(message)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := conn.Write(ctx, websocket.MessageText, raw); err != nil {
		t.Fatal(err)
	}
}

func TestTerminalWebSocket(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()
	operator := ta.cookies["operator"]

	created := ta.do("POST", "/api/terminal/sessions", operator,
		map[string]any{"cwd": "문서", "cols": 100, "rows": 30}, nil)
	expectStatus(t, created, 201, "cwd 터미널 생성")
	if created.json["cwd"] != "문서" {
		t.Fatalf("cwd 연동: %v", created.json)
	}
	sessionID := created.json["id"].(string)

	conn, _, err := wsDial(t, ta, sessionID, operator, nil)
	if err != nil {
		t.Fatalf("WS 연결: %v", err)
	}
	ready := wsReadUntil(t, conn, "ready", "")
	if ready["username"] != "operator1" || ready["cwd"] != "문서" {
		t.Fatalf("ready: %v", ready)
	}
	wsSend(t, conn, map[string]any{"type": "ping"})
	wsReadUntil(t, conn, "pong", "")
	wsSend(t, conn, map[string]any{"type": "resize", "cols": 120, "rows": 40})
	wsSend(t, conn, map[string]any{"type": "input", "data": "echo ws-hello\n"})
	wsReadUntil(t, conn, "output", "ws-hello")
	_ = conn.Close(websocket.StatusNormalClosure, "")

	// WS 종료 후 세션 유지 + 재연결 시 출력 재생
	conn2, _, err := wsDial(t, ta, sessionID, operator, nil)
	if err != nil {
		t.Fatalf("WS 재연결: %v", err)
	}
	wsReadUntil(t, conn2, "ready", "")
	wsReadUntil(t, conn2, "output", "ws-hello")

	// DELETE 시 열린 WS에 exit 통지
	expectStatus(t, ta.do("DELETE", "/api/terminal/sessions/"+sessionID, operator, nil, nil),
		200, "세션 삭제")
	wsReadUntil(t, conn2, "exit", "")
	_ = conn2.CloseNow()

	// cwd 탈출 생성 거부
	expectStatus(t, ta.do("POST", "/api/terminal/sessions", operator,
		map[string]any{"cwd": "../admin"}, nil), 400, "cwd 탈출")

	// 타인 세션/권한 없는 계정/미인증/교차 출처 WS 차단
	created2 := ta.do("POST", "/api/terminal/sessions", operator, map[string]any{}, nil)
	session2 := created2.json["id"].(string)
	otherConn, _, err := wsDial(t, ta, session2, ta.cookies["admin"], nil)
	if err == nil {
		message := wsReadUntil(t, otherConn, "error", "")
		if message["message"] == "" {
			t.Fatal("타인 세션 오류 메시지 필요")
		}
		_ = otherConn.CloseNow()
	}
	if _, response, err := wsDial(t, ta, session2, ta.cookies["viewer"], nil); err == nil {
		t.Fatal("viewer WS는 거부해야 한다")
	} else if response != nil && response.StatusCode != 403 {
		t.Fatalf("viewer WS 상태: %d", response.StatusCode)
	}
	if _, response, err := wsDial(t, ta, session2, "", nil); err == nil {
		t.Fatal("미인증 WS는 거부해야 한다")
	} else if response != nil && response.StatusCode != 401 {
		t.Fatalf("미인증 WS 상태: %d", response.StatusCode)
	}
	crossOrigin := http.Header{"origin": []string{"http://evil.example.com"}}
	if _, response, err := wsDial(t, ta, session2, operator, crossOrigin); err == nil {
		t.Fatal("교차 출처 WS는 거부해야 한다")
	} else if response != nil && response.StatusCode != 403 {
		t.Fatalf("교차 출처 WS 상태: %d", response.StatusCode)
	}

	// exit 코드 통지
	exitCreated := ta.do("POST", "/api/terminal/sessions", operator, map[string]any{}, nil)
	exitConn, _, err := wsDial(t, ta, exitCreated.json["id"].(string), operator, nil)
	if err != nil {
		t.Fatalf("exit WS 연결: %v", err)
	}
	wsReadUntil(t, exitConn, "ready", "")
	wsSend(t, exitConn, map[string]any{"type": "input", "data": "exit 3\n"})
	exitMessage := wsReadUntil(t, exitConn, "exit", "")
	if exitMessage["code"].(float64) != 3 {
		t.Fatalf("exit 코드 3 기대: %v", exitMessage)
	}
	_ = exitConn.CloseNow()

	// 멀티 세션 5개 허용
	for i := 0; i < 4; i++ {
		expectStatus(t, ta.do("POST", "/api/terminal/sessions", operator,
			map[string]any{}, nil), 201, "멀티 세션")
	}
}

// ---- 계정 관리/감사 ----

func TestAccountsAndAudit(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()
	admin := ta.cookies["admin"]

	created := ta.do("POST", "/api/accounts", admin, map[string]any{
		"username": "dave", "displayName": "데이브", "password": "dave-pass-123",
		"role": "operator", "linuxUsername": nil,
	}, nil)
	expectStatus(t, created, 201, "계정 생성")
	daveID := int64(created.json["user"].(map[string]any)["id"].(float64))
	ta.login("dave", "dave-pass-123")

	patched := ta.do("PATCH", fmt.Sprintf("/api/accounts/%d", daveID), admin,
		map[string]any{"role": "viewer"}, nil)
	expectStatus(t, patched, 200, "역할 변경")
	if patched.json["user"].(map[string]any)["role"] != "viewer" {
		t.Fatalf("역할: %v", patched.json)
	}
	// 본인 역할 변경/삭제, 마지막 관리자 보호
	adminMe := ta.do("GET", "/api/auth/me", admin, nil, nil)
	adminID := int64(adminMe.json["user"].(map[string]any)["id"].(float64))
	expectStatus(t, ta.do("PATCH", fmt.Sprintf("/api/accounts/%d", adminID), admin,
		map[string]any{"role": "viewer"}, nil), 400, "본인 역할 변경")
	expectStatus(t, ta.do("DELETE", fmt.Sprintf("/api/accounts/%d", adminID), admin, nil, nil),
		400, "본인 삭제")

	expectStatus(t, ta.do("DELETE", fmt.Sprintf("/api/accounts/%d", daveID), admin, nil, nil),
		200, "계정 삭제")
	expectStatus(t, ta.do("GET", "/api/auth/me", ta.cookies["dave"], nil, nil), 401, "삭제 후 세션")

	audit := ta.do("GET", "/api/audit?pageSize=200", admin, nil, nil)
	expectStatus(t, audit, 200, "감사")
	if strings.Contains(string(audit.body), "dave-pass-123") ||
		strings.Contains(string(audit.body), "admin1234!") {
		t.Fatal("감사 로그에 비밀번호가 있으면 안 된다")
	}
	found := false
	for _, item := range audit.json["items"].([]any) {
		if item.(map[string]any)["action"] == "accounts.create" {
			found = true
		}
	}
	if !found {
		t.Fatal("accounts.create 감사 필요")
	}
}

// ---- 에이전트 다운 시 우아한 실패 ----

func TestAgentDown(t *testing.T) {
	ta := newTestApp(t, func(cfg *serverConfig) {
		cfg.agentTCPURL = "http://127.0.0.1:1"
	})
	ta.loginAll()
	response := ta.do("GET", "/api/linux-users", ta.cookies["admin"], nil, nil)
	if response.status != 503 || response.json["code"] != "AGENT_UNAVAILABLE" {
		t.Fatalf("에이전트 다운: %d %s", response.status, response.body)
	}
	dashboard := ta.do("GET", "/api/dashboard", ta.cookies["admin"], nil, nil)
	expectStatus(t, dashboard, 200, "대시보드")
	if dashboard.json["agent"].(map[string]any)["ok"] != false {
		t.Fatalf("agent.ok=false 기대: %v", dashboard.json["agent"])
	}
	health := ta.do("GET", "/api/health", "", nil, nil)
	expectStatus(t, health, 200, "헬스")
	if health.json["agent"].(map[string]any)["ok"] != false {
		t.Fatalf("헬스 agent: %v", health.json)
	}
}
