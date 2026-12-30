package server

import (
	"archive/zip"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

// ---- 설정 파싱/운영 모드 ----

func envFrom(values map[string]string) envLookup {
	return func(name string) (string, bool) {
		value, ok := values[name]
		return value, ok
	}
}

func TestConfigParsing(t *testing.T) {
	for value, want := range map[string]bool{
		"false": false, "0": false, "no": false, "off": false,
		"true": true, "1": true, "yes": true, "on": true,
	} {
		got, err := parseBooleanEnv("SEED_DEMO", value, true, !want)
		if err != nil || got != want {
			t.Fatalf("SEED_DEMO=%q: %v %v", value, got, err)
		}
	}
	if _, err := parseBooleanEnv("SEED_DEMO", "maybe", true, false); err == nil {
		t.Fatal("잘못된 boolean은 거부해야 한다")
	}
	base := map[string]string{
		"DATA_DIR":       filepath.Join(t.TempDir(), "cfg"),
		"ADMIN_PASSWORD": "strong-admin-password-1",
		"AGENT_TOKEN":    strings.Repeat("x", 24),
	}
	withSeed := func(value string) map[string]string {
		merged := map[string]string{}
		for key, item := range base {
			merged[key] = item
		}
		if value != "" {
			merged["SEED_DEMO"] = value
		}
		return merged
	}
	cfg, err := loadConfig(envFrom(withSeed("false")))
	if err != nil || cfg.seedDemo {
		t.Fatalf("SEED_DEMO=false: %+v %v", cfg, err)
	}
	cfg, err = loadConfig(envFrom(withSeed("")))
	if err != nil || cfg.seedDemo || cfg.host != "127.0.0.1" {
		t.Fatalf("기본값: %+v %v", cfg, err)
	}
	cfg, err = loadConfig(envFrom(withSeed("true")))
	if err != nil || !cfg.seedDemo || !cfg.demoMode {
		t.Fatalf("SEED_DEMO=true: %+v %v", cfg, err)
	}

	// 운영 모드 기본 비밀번호/토큰 기동 거부, 숫자 검증, loopback 강제
	if _, err := loadConfig(envFrom(map[string]string{
		"DATA_DIR": filepath.Join(t.TempDir(), "cfg2"),
	})); err == nil || !strings.Contains(err.Error(), "기본 관리자 비밀번호") {
		t.Fatalf("기본 비밀번호 거부: %v", err)
	}
	if _, err := loadConfig(envFrom(map[string]string{
		"DATA_DIR":       filepath.Join(t.TempDir(), "cfg3"),
		"ADMIN_PASSWORD": "strong-admin-password-1",
	})); err == nil || !strings.Contains(err.Error(), "기본 에이전트 토큰") {
		t.Fatalf("기본 토큰 거부: %v", err)
	}
	if _, err := loadConfig(envFrom(map[string]string{
		"DATA_DIR":    filepath.Join(t.TempDir(), "cfg4"),
		"SEED_DEMO":   "true",
		"SERVER_PORT": "not-a-number",
	})); err == nil || !strings.Contains(err.Error(), "SERVER_PORT") {
		t.Fatalf("포트 검증: %v", err)
	}
	if _, err := loadConfig(envFrom(map[string]string{
		"DATA_DIR":      filepath.Join(t.TempDir(), "cfg5"),
		"SEED_DEMO":     "true",
		"AGENT_TCP_URL": "http://192.168.0.10:9999",
	})); err == nil || !strings.Contains(err.Error(), "loopback") {
		t.Fatalf("에이전트 loopback: %v", err)
	}
	// 데모 모드 loopback 강제
	if _, err := loadConfig(envFrom(map[string]string{
		"DATA_DIR":    filepath.Join(t.TempDir(), "cfg6"),
		"SEED_DEMO":   "true",
		"SERVER_HOST": "0.0.0.0",
	})); err == nil || !strings.Contains(err.Error(), "loopback") {
		t.Fatalf("데모 loopback 강제: %v", err)
	}
	// 데모 컨테이너 바인딩 예외는 명시적으로 켠 경우에만 허용
	if _, err := loadConfig(envFrom(map[string]string{
		"DATA_DIR":            filepath.Join(t.TempDir(), "cfg6b"),
		"SEED_DEMO":           "true",
		"SERVER_HOST":         "0.0.0.0",
		"DEMO_CONTAINER_BIND": "true",
	})); err != nil {
		t.Fatalf("데모 컨테이너 바인딩 예외: %v", err)
	}
	if _, err := loadConfig(envFrom(map[string]string{
		"DATA_DIR":            filepath.Join(t.TempDir(), "cfg6c"),
		"SEED_DEMO":           "true",
		"SERVER_HOST":         "192.168.0.10",
		"DEMO_CONTAINER_BIND": "true",
	})); err == nil || !strings.Contains(err.Error(), "loopback") {
		t.Fatalf("데모 컨테이너 바인딩은 0.0.0.0만 허용: %v", err)
	}
	// 짧은 토큰 거부
	if _, err := loadConfig(envFrom(map[string]string{
		"DATA_DIR":       filepath.Join(t.TempDir(), "cfg7"),
		"ADMIN_PASSWORD": "strong-admin-password-1",
		"AGENT_TOKEN":    "short",
	})); err == nil || !strings.Contains(err.Error(), "16자") {
		t.Fatalf("짧은 토큰 거부: %v", err)
	}
}

func TestProductionModeApp(t *testing.T) {
	ta := newTestApp(t, func(cfg *serverConfig) {
		cfg.seedDemo = false
		cfg.demoMode = false
		cfg.adminPassword = "strong-admin-password-1"
		cfg.agentToken = strings.Repeat("y", 24)
	})
	config := ta.do("GET", "/api/auth/config", "", nil, nil)
	if config.json["demoMode"] != false {
		t.Fatalf("demoMode: %v", config.json)
	}
	expectStatus(t, ta.do("POST", "/api/auth/login", "", map[string]any{
		"username": "operator", "password": "operator1234!",
	}, nil), 401, "데모 계정 없음")
	admin := ta.login("admin", "strong-admin-password-1")
	me := ta.do("GET", "/api/auth/me", admin, nil, nil)
	if me.json["user"].(map[string]any)["linuxUsername"] != nil {
		t.Fatalf("운영 admin linuxUsername null 기대: %v", me.json["user"])
	}
	if _, err := os.Stat(filepath.Join(ta.app.cfg.filesRoot, "readme.txt")); !os.IsNotExist(err) {
		t.Fatal("운영 모드 샘플 파일이 없어야 한다")
	}
	dataInfo, err := os.Stat(ta.app.cfg.dataDir)
	if err != nil || dataInfo.Mode().Perm() != 0o700 {
		t.Fatalf("데이터 디렉터리 0700: %v %v", dataInfo.Mode(), err)
	}
	dbInfo, err := os.Stat(filepath.Join(ta.app.cfg.dataDir, "slm.sqlite"))
	if err != nil || dbInfo.Mode().Perm() != 0o600 {
		t.Fatalf("DB 0600: %v %v", dbInfo.Mode(), err)
	}

	demo := newTestApp(t, nil)
	if demo.do("GET", "/api/auth/config", "", nil, nil).json["demoMode"] != true {
		t.Fatal("데모 demoMode=true 기대")
	}
}

// ---- 개행 주입/root 연결 차단 ----

func TestInjectionAndRootLink(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()
	admin := ta.cookies["admin"]
	operator := ta.cookies["operator"]

	expectStatus(t, ta.do("POST", "/api/linux-users", admin, map[string]any{
		"username": "mallory", "password": "valid-pass\nroot:hacked",
		"shell": "/bin/bash", "groups": []string{},
	}, nil), 400, "리눅스 비밀번호 개행")
	expectStatus(t, ta.do("POST", "/api/accounts", admin, map[string]any{
		"username": "mallory", "displayName": "말로리", "password": "valid-pass\r\nx",
		"role": "viewer", "linuxUsername": nil,
	}, nil), 400, "콘솔 비밀번호 개행")
	expectStatus(t, ta.do("POST", "/api/shares", operator, map[string]any{
		"path": "readme.txt", "password": "share\npass",
	}, nil), 400, "공유 비밀번호 개행")
	expectStatus(t, ta.do("POST", "/api/linux-users/operator1/password", admin,
		map[string]any{"password": "valid-pass\nroot:x"}, nil), 400, "비밀번호 변경 개행")

	// linuxUsername=root 연결과 중복 연결 차단
	expectStatus(t, ta.do("POST", "/api/accounts", admin, map[string]any{
		"username": "mallory", "displayName": "말로리", "password": "mallory-pass-1",
		"role": "operator", "linuxUsername": "root",
	}, nil), 400, "root 연결")
	expectStatus(t, ta.do("POST", "/api/accounts", admin, map[string]any{
		"username": "mallory", "displayName": "말로리", "password": "mallory-pass-1",
		"role": "operator", "linuxUsername": "operator1",
	}, nil), 409, "중복 연결")
}

// ---- XSS/보안 헤더/CSRF ----

func TestSecurityHeadersAndCSRF(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()
	operator := ta.cookies["operator"]

	expectStatus(t, ta.do("PUT", "/api/files/content", operator, map[string]any{
		"path": "evil.html", "content": "<script>alert(1)</script>",
	}, nil), 200, "HTML 쓰기")
	preview := ta.do("GET", "/api/files/preview?path=evil.html", operator, nil, nil)
	expectStatus(t, preview, 200, "HTML 미리보기")
	if !strings.Contains(preview.headers.Get("content-security-policy"), "sandbox") {
		t.Fatalf("미리보기 CSP sandbox: %s", preview.headers.Get("content-security-policy"))
	}
	for _, path := range []string{"/api/health", "/", "/api/auth/me"} {
		response := ta.do("GET", path, ta.cookies["admin"], nil, nil)
		if response.headers.Get("x-content-type-options") != "nosniff" ||
			response.headers.Get("referrer-policy") != "no-referrer" ||
			response.headers.Get("x-frame-options") != "SAMEORIGIN" ||
			response.headers.Get("content-security-policy") == "" {
			t.Fatalf("보안 헤더 %s: %v", path, response.headers)
		}
	}

	// 교차 출처 변경 요청 차단
	cross := ta.do("POST", "/api/files/mkdir", operator,
		map[string]any{"path": "csrf폴더"},
		map[string]string{"origin": "http://evil.example.com"})
	expectStatus(t, cross, 403, "교차 출처 Origin")
	fetchSite := ta.do("POST", "/api/files/mkdir", operator,
		map[string]any{"path": "csrf폴더2"},
		map[string]string{"sec-fetch-site": "cross-site"})
	expectStatus(t, fetchSite, 403, "sec-fetch-site")
	sameOrigin := ta.do("POST", "/api/files/mkdir", operator,
		map[string]any{"path": "정상폴더"},
		map[string]string{"origin": ta.server.URL})
	expectStatus(t, sameOrigin, 200, "같은 출처")

	if maskSensitiveURL("/s/abc123token/download?x=1") != "/s/***/download?x=1" {
		t.Fatal("공유 토큰 로그 마스킹")
	}
}

// ---- 세션 무효화/목록 ----

func TestSessionInvalidation(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()
	operator := ta.cookies["operator"]
	second := ta.login("operator", "operator1234!")

	created := ta.do("POST", "/api/shares", operator,
		map[string]any{"path": "readme.txt"}, nil)
	expectStatus(t, created, 201, "공유 생성")
	token := created.json["share"].(map[string]any)["token"].(string)

	sessions := ta.do("GET", "/api/auth/sessions", second, nil, nil)
	expectStatus(t, sessions, 200, "세션 목록")
	if len(sessions.json["items"].([]any)) < 2 {
		t.Fatalf("세션 2개 이상: %v", sessions.json)
	}
	currentCount := 0
	for _, item := range sessions.json["items"].([]any) {
		if item.(map[string]any)["current"] == true {
			currentCount++
		}
	}
	if currentCount != 1 {
		t.Fatalf("현재 세션 표시 1개: %d", currentCount)
	}

	// 비밀번호 변경 시 다른 세션과 공유가 무효화된다
	expectStatus(t, ta.do("POST", "/api/auth/password", second, map[string]any{
		"currentPassword": "operator1234!", "newPassword": "operator-new-pass-1",
	}, nil), 200, "비밀번호 변경")
	expectStatus(t, ta.do("GET", "/api/auth/me", operator, nil, nil), 401, "다른 세션 무효화")
	expectStatus(t, ta.do("GET", "/api/auth/me", second, nil, nil), 200, "현재 세션 유지")
	expectStatus(t, ta.do("GET", "/s/"+token, "", nil, nil), 404, "공유 무효화")

	// 세션 목록에서 다른 세션 종료
	third := ta.login("operator", "operator-new-pass-1")
	expectStatus(t, ta.do("DELETE", "/api/auth/sessions/others", third, nil, nil), 200, "다른 세션 종료")
	expectStatus(t, ta.do("GET", "/api/auth/me", second, nil, nil), 401, "종료된 세션")
	expectStatus(t, ta.do("GET", "/api/auth/me", third, nil, nil), 200, "유지된 세션")
}

func TestAccountDeleteInvalidates(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()
	admin := ta.cookies["admin"]
	created := ta.do("POST", "/api/accounts", admin, map[string]any{
		"username": "erin", "displayName": "에린", "password": "erin-pass-123",
		"role": "operator", "linuxUsername": nil,
	}, nil)
	expectStatus(t, created, 201, "계정 생성")
	erinID := int64(created.json["user"].(map[string]any)["id"].(float64))
	erin := ta.login("erin", "erin-pass-123")
	expectStatus(t, ta.do("PUT", "/api/files/content", erin,
		map[string]any{"path": "erin.txt", "content": "erin"}, nil), 200, "파일 쓰기")
	share := ta.do("POST", "/api/shares", erin, map[string]any{"path": "erin.txt"}, nil)
	token := share.json["share"].(map[string]any)["token"].(string)

	expectStatus(t, ta.do("DELETE", fmt.Sprintf("/api/accounts/%d", erinID), admin, nil, nil),
		200, "계정 삭제")
	expectStatus(t, ta.do("GET", "/api/auth/me", erin, nil, nil), 401, "세션 무효화")
	expectStatus(t, ta.do("GET", "/s/"+token, "", nil, nil), 404, "공유 무효화")
}

// ---- 공유 해시/rate limit ----

func TestShareHashAndRateLimit(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()
	operator := ta.cookies["operator"]
	created := ta.do("POST", "/api/shares", operator, map[string]any{
		"path": "readme.txt", "password": "share-pass-9",
	}, nil)
	token := created.json["share"].(map[string]any)["token"].(string)

	var storedHash string
	if err := ta.app.db.raw.QueryRow("SELECT token_hash FROM shares").Scan(&storedHash); err != nil {
		t.Fatal(err)
	}
	if storedHash == token || storedHash != hashShareToken(token) {
		t.Fatal("토큰은 해시로만 저장해야 한다")
	}
	list := ta.do("GET", "/api/shares", operator, nil, nil)
	if strings.Contains(string(list.body), token) {
		t.Fatal("목록에 토큰 원문이 없어야 한다")
	}
	lastStatus := 0
	for i := 0; i < 11; i++ {
		lastStatus = ta.do("POST", "/s/"+token+"/download", "",
			map[string]any{"password": "wrong-pass"}, nil).status
	}
	if lastStatus != 429 {
		t.Fatalf("공유 비밀번호 제한 429 기대: %d", lastStatus)
	}
}

// ---- 업로드 409/쿼터/Range ----

func TestUploadConflictQuotaRange(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()
	operator := ta.cookies["operator"]

	expectStatus(t, ta.upload(operator, "", "dup.txt", []byte("첫 번째"), false), 200, "첫 업로드")
	expectStatus(t, ta.upload(operator, "", "dup.txt", []byte("두 번째"), false), 409, "덮어쓰기 기본 409")
	content := ta.do("GET", "/api/files/content?path=dup.txt", operator, nil, nil)
	if content.json["content"] != "첫 번째" {
		t.Fatalf("409 후 원본 유지: %v", content.json)
	}
	expectStatus(t, ta.upload(operator, "", "dup.txt", []byte("두 번째"), true), 200, "overwrite=1")
	content = ta.do("GET", "/api/files/content?path=dup.txt", operator, nil, nil)
	if content.json["content"] != "두 번째" {
		t.Fatalf("덮어쓴 내용: %v", content.json)
	}

	// Range/ETag
	expectStatus(t, ta.do("PUT", "/api/files/content", operator,
		map[string]any{"path": "range.txt", "content": "0123456789"}, nil), 200, "range 파일")
	partial := ta.do("GET", "/api/files/download?path=range.txt", operator, nil,
		map[string]string{"range": "bytes=2-5"})
	expectStatus(t, partial, 206, "Range")
	if string(partial.body) != "2345" ||
		partial.headers.Get("content-range") != "bytes 2-5/10" {
		t.Fatalf("Range 응답: %q %s", partial.body, partial.headers.Get("content-range"))
	}
	suffix := ta.do("GET", "/api/files/download?path=range.txt", operator, nil,
		map[string]string{"range": "bytes=-3"})
	if string(suffix.body) != "789" {
		t.Fatalf("suffix Range: %q", suffix.body)
	}
	expectStatus(t, ta.do("GET", "/api/files/download?path=range.txt", operator, nil,
		map[string]string{"range": "bytes=99-100"}), 416, "범위 밖 Range")
	full := ta.do("GET", "/api/files/download?path=range.txt", operator, nil, nil)
	etag := full.headers.Get("etag")
	if etag == "" {
		t.Fatal("ETag 필요")
	}
	expectStatus(t, ta.do("GET", "/api/files/download?path=range.txt", operator, nil,
		map[string]string{"if-none-match": etag}), 304, "If-None-Match")
}

func TestUploadQuota(t *testing.T) {
	ta := newTestApp(t, func(cfg *serverConfig) {
		cfg.uploadQuotaBytes = 1024
		cfg.seedDemo = true
	})
	ta.loginAll()
	// 시드 파일이 이미 쿼터를 넘으므로 업로드는 413이어야 한다.
	response := ta.upload(ta.cookies["operator"], "", "big.bin", bytes.Repeat([]byte("x"), 4096), false)
	if response.status != 413 || response.json["code"] != "QUOTA_EXCEEDED" {
		t.Fatalf("쿼터 초과 413: %d %s", response.status, response.body)
	}
	// 설정으로 쿼터를 키우면 즉시 반영된다.
	expectStatus(t, ta.do("PUT", "/api/settings", ta.cookies["admin"],
		map[string]any{"uploadQuotaMb": 10}, nil), 200, "쿼터 설정")
	expectStatus(t, ta.upload(ta.cookies["operator"], "", "big.bin",
		bytes.Repeat([]byte("x"), 4096), false), 200, "쿼터 확대 후 업로드")
}

// ---- 심볼릭 링크/휴지통/검색/일괄 ----

func TestSymlinkTrashSearchBulk(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()
	operator := ta.cookies["operator"]
	scope := filepath.Join(ta.app.cfg.filesRoot, "operator")

	// 링크 삭제는 링크 자체만, 대상 파일은 그대로
	if err := os.Symlink(filepath.Join(scope, "readme.txt"), filepath.Join(scope, "링크.txt")); err != nil {
		t.Fatal(err)
	}
	expectStatus(t, ta.do("DELETE", "/api/files?path="+urlQuery("링크.txt"), operator, nil, nil),
		200, "링크 삭제")
	if _, err := os.Stat(filepath.Join(scope, "readme.txt")); err != nil {
		t.Fatal("대상 파일이 남아 있어야 한다")
	}
	// 범위 밖 링크 다운로드 차단
	outside := filepath.Join(ta.app.cfg.dataDir, "outside-secret.txt")
	if err := os.WriteFile(outside, []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(scope, "탈출.txt")); err != nil {
		t.Fatal(err)
	}
	expectStatus(t, ta.do("GET", "/api/files/download?path="+urlQuery("탈출.txt"),
		operator, nil, nil), 400, "탈출 링크 다운로드")

	// 휴지통 왕복/충돌/영구삭제/비우기
	expectStatus(t, ta.do("PUT", "/api/files/content", operator,
		map[string]any{"path": "버릴것.txt", "content": "trash-me"}, nil), 200, "파일 생성")
	deleted := ta.do("DELETE", "/api/files?path="+urlQuery("버릴것.txt"), operator, nil, nil)
	trashID := deleted.json["trashId"].(string)
	trash := ta.do("GET", "/api/trash", operator, nil, nil)
	found := false
	for _, item := range trash.json["items"].([]any) {
		if item.(map[string]any)["id"] == trashID {
			found = true
		}
	}
	if !found {
		t.Fatal("휴지통 항목 필요")
	}
	// 원래 위치에 같은 이름이 있으면 복원 충돌
	expectStatus(t, ta.do("PUT", "/api/files/content", operator,
		map[string]any{"path": "버릴것.txt", "content": "new"}, nil), 200, "같은 이름 재생성")
	expectStatus(t, ta.do("POST", "/api/trash/"+trashID+"/restore", operator, nil, nil),
		409, "복원 충돌")
	expectStatus(t, ta.do("DELETE", "/api/files?path="+urlQuery("버릴것.txt"), operator, nil, nil),
		200, "재생성 파일 삭제")
	restored := ta.do("POST", "/api/trash/"+trashID+"/restore", operator, nil, nil)
	expectStatus(t, restored, 200, "복원")
	content := ta.do("GET", "/api/files/content?path="+urlQuery("버릴것.txt"), operator, nil, nil)
	if content.json["content"] != "trash-me" {
		t.Fatalf("복원 내용: %v", content.json)
	}
	// 영구삭제/비우기
	again := ta.do("DELETE", "/api/files?path="+urlQuery("버릴것.txt"), operator, nil, nil)
	expectStatus(t, ta.do("DELETE", "/api/trash/"+again.json["trashId"].(string),
		operator, nil, nil), 200, "영구삭제")
	emptied := ta.do("POST", "/api/trash/empty", operator, nil, nil)
	expectStatus(t, emptied, 200, "휴지통 비우기")
	if len(ta.do("GET", "/api/trash", operator, nil, nil).json["items"].([]any)) != 0 {
		t.Fatal("비운 뒤 휴지통이 비어야 한다")
	}

	// 재귀 검색(심볼릭 루프 차단)과 일괄 부분 실패
	expectStatus(t, ta.do("POST", "/api/files/mkdir", operator,
		map[string]any{"path": "탐색/깊은"}, nil), 200, "탐색 폴더")
	expectStatus(t, ta.do("PUT", "/api/files/content", operator,
		map[string]any{"path": "탐색/깊은/찾을파일.txt", "content": "x"}, nil), 200, "찾을 파일")
	if err := os.Symlink(scope, filepath.Join(scope, "탐색", "루프")); err != nil {
		t.Fatal(err)
	}
	search := ta.do("GET", "/api/files/search?q="+urlQuery("찾을파일"), operator, nil, nil)
	expectStatus(t, search, 200, "재귀 검색")
	if search.json["total"].(float64) != 1 {
		t.Fatalf("검색 결과: %v", search.json)
	}
	bulk := ta.do("POST", "/api/files/bulk", operator, map[string]any{
		"action": "delete",
		"paths":  []string{"탐색/깊은/찾을파일.txt", "없는파일.txt"},
	}, nil)
	expectStatus(t, bulk, 200, "일괄 삭제")
	if bulk.json["succeeded"].(float64) != 1 || bulk.json["failed"].(float64) != 1 ||
		bulk.json["ok"] != false {
		t.Fatalf("일괄 부분 실패: %v", bulk.json)
	}
}

// ---- zip/체크섬/속성/chmod ----

func TestZipChecksumPropertiesChmod(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()
	operator := ta.cookies["operator"]

	expectStatus(t, ta.do("POST", "/api/files/mkdir", operator,
		map[string]any{"path": "묶음/하위"}, nil), 200, "묶음 폴더")
	expectStatus(t, ta.do("PUT", "/api/files/content", operator,
		map[string]any{"path": "묶음/a.txt", "content": "alpha"}, nil), 200, "a.txt")
	expectStatus(t, ta.do("PUT", "/api/files/content", operator,
		map[string]any{"path": "묶음/하위/b.txt", "content": "beta"}, nil), 200, "b.txt")
	zipped := ta.do("POST", "/api/files/zip", operator, map[string]any{
		"paths": []string{"묶음"}, "destPath": "묶음.zip",
	}, nil)
	expectStatus(t, zipped, 200, "zip 생성")
	if zipped.json["entries"].(float64) < 3 {
		t.Fatalf("zip 항목: %v", zipped.json)
	}
	// 폴더 다운로드 zip 스트림
	folderZip := ta.do("GET", "/api/files/download?path="+urlQuery("묶음"), operator, nil, nil)
	expectStatus(t, folderZip, 200, "폴더 zip 다운로드")
	zipReader, err := zip.NewReader(bytes.NewReader(folderZip.body), int64(len(folderZip.body)))
	if err != nil || len(zipReader.File) < 3 {
		t.Fatalf("폴더 zip 파싱: %v", err)
	}
	// 해제 왕복
	expectStatus(t, ta.do("POST", "/api/files/mkdir", operator,
		map[string]any{"path": "풀곳"}, nil), 200, "풀곳")
	unzipped := ta.do("POST", "/api/files/unzip", operator, map[string]any{
		"path": "묶음.zip", "destDir": "풀곳",
	}, nil)
	expectStatus(t, unzipped, 200, "unzip")
	content := ta.do("GET", "/api/files/content?path="+urlQuery("풀곳/묶음/하위/b.txt"),
		operator, nil, nil)
	if content.json["content"] != "beta" {
		t.Fatalf("해제 내용: %v", content.json)
	}
	// 충돌 시 해제 거부
	expectStatus(t, ta.do("POST", "/api/files/unzip", operator, map[string]any{
		"path": "묶음.zip", "destDir": "풀곳",
	}, nil), 409, "unzip 충돌")

	// 체크섬/속성/chmod
	checksum := ta.do("GET", "/api/files/checksum?path="+urlQuery("묶음/a.txt"), operator, nil, nil)
	expectStatus(t, checksum, 200, "체크섬")
	expected := sha256.Sum256([]byte("alpha"))
	if checksum.json["sha256"] != hex.EncodeToString(expected[:]) {
		t.Fatalf("sha256: %v", checksum.json)
	}
	properties := ta.do("GET", "/api/files/properties?path="+urlQuery("묶음/a.txt"), operator, nil, nil)
	expectStatus(t, properties, 200, "속성")
	if properties.json["type"] != "file" || properties.json["mode"] == "" ||
		properties.json["owner"] == "" {
		t.Fatalf("속성 값: %v", properties.json)
	}
	chmod := ta.do("POST", "/api/files/chmod", operator, map[string]any{
		"path": "묶음/a.txt", "mode": "0600",
	}, nil)
	expectStatus(t, chmod, 200, "chmod")
	if chmod.json["mode"] != "0600" {
		t.Fatalf("chmod mode: %v", chmod.json)
	}
	info, err := os.Stat(filepath.Join(ta.app.cfg.filesRoot, "operator", "묶음", "a.txt"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("실제 권한 반영: %v %v", info.Mode(), err)
	}
	expectStatus(t, ta.do("POST", "/api/files/chmod", operator, map[string]any{
		"path": "묶음/a.txt", "mode": "4755",
	}, nil), 400, "setuid 거부")
}

func TestZipSlipAndBomb(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()
	operator := ta.cookies["operator"]
	scope := filepath.Join(ta.app.cfg.filesRoot, "operator")

	craft := func(name string, entries map[string]string) {
		var buffer bytes.Buffer
		writer := zip.NewWriter(&buffer)
		for entryName, data := range entries {
			part, err := writer.Create(entryName)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := part.Write([]byte(data)); err != nil {
				t.Fatal(err)
			}
		}
		if err := writer.Close(); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(scope, name), buffer.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	craft("evil.zip", map[string]string{"../탈출.txt": "evil"})
	expectStatus(t, ta.do("POST", "/api/files/unzip", operator,
		map[string]any{"path": "evil.zip", "destDir": ""}, nil), 400, "zip slip")
	if _, err := os.Stat(filepath.Join(ta.app.cfg.filesRoot, "탈출.txt")); !os.IsNotExist(err) {
		t.Fatal("zip slip 파일이 생성되면 안 된다")
	}
	craft("abs.zip", map[string]string{"/tmp/abs.txt": "evil"})
	expectStatus(t, ta.do("POST", "/api/files/unzip", operator,
		map[string]any{"path": "abs.zip", "destDir": ""}, nil), 400, "절대경로 zip")
}

// ---- 서비스/프로세스/지표/감사 CSV ----

func TestServicesProcessesMetricsAuditCSV(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()
	admin, operator, viewer := ta.cookies["admin"], ta.cookies["operator"], ta.cookies["viewer"]

	services := ta.do("GET", "/api/services", operator, nil, nil)
	expectStatus(t, services, 200, "서비스 목록")
	if services.json["total"].(float64) < 8 {
		t.Fatalf("서비스 수: %v", services.json)
	}
	expectStatus(t, ta.do("GET", "/api/services", viewer, nil, nil), 403, "viewer 서비스")
	expectStatus(t, ta.do("POST", "/api/services/nginx.service/stop", operator, map[string]any{}, nil),
		403, "operator 서비스 변경")
	stopped := ta.do("POST", "/api/services/nginx.service/stop", admin, map[string]any{}, nil)
	expectStatus(t, stopped, 200, "서비스 중지")
	if stopped.json["service"].(map[string]any)["activeState"] != "inactive" {
		t.Fatalf("중지 상태: %v", stopped.json)
	}
	started := ta.do("POST", "/api/services/nginx/start", admin, map[string]any{}, nil)
	if started.json["service"].(map[string]any)["activeState"] != "active" {
		t.Fatalf("시작 상태: %v", started.json)
	}
	logs := ta.do("GET", "/api/services/nginx.service/logs?lines=5", operator, nil, nil)
	expectStatus(t, logs, 200, "서비스 로그")
	if logs.json["text"] == "" {
		t.Fatal("로그 본문 필요")
	}
	expectStatus(t, ta.do("POST", "/api/services/bad;unit/stop", admin, map[string]any{}, nil),
		400, "유닛 이름 검증")

	processes := ta.do("GET", "/api/processes", operator, nil, nil)
	expectStatus(t, processes, 200, "프로세스 목록")
	if processes.json["total"].(float64) < 6 {
		t.Fatalf("프로세스 수: %v", processes.json)
	}
	expectStatus(t, ta.do("GET", "/api/processes", viewer, nil, nil), 403, "viewer 프로세스")
	expectStatus(t, ta.do("DELETE", "/api/processes/918", operator, nil, nil), 403, "operator 종료")
	expectStatus(t, ta.do("DELETE", "/api/processes/1", admin, nil, nil), 400, "pid 1 보호")
	expectStatus(t, ta.do("DELETE", "/api/processes/918", admin, nil, nil), 200, "프로세스 종료")
	after := ta.do("GET", "/api/processes?q=918", admin, nil, nil)
	if after.json["total"].(float64) != 0 {
		t.Fatalf("종료 후 목록: %v", after.json)
	}

	metrics := ta.do("GET", "/api/system/metrics", viewer, nil, nil)
	expectStatus(t, metrics, 200, "지표")
	if metrics.json["cpuCount"].(float64) < 1 ||
		metrics.json["memory"].(map[string]any)["total"].(float64) <= 0 ||
		metrics.json["hostname"] == "" {
		t.Fatalf("지표 값: %v", metrics.json)
	}

	// 감사 CSV + 수식 인젝션 이스케이프
	ta.app.db.audit("admin", "files.write", "=2+5", `a"b`, "127.0.0.1")
	csv := ta.do("GET", "/api/audit/export.csv", admin, nil, nil)
	expectStatus(t, csv, 200, "CSV 내보내기")
	body := string(csv.body)
	if !strings.HasPrefix(body, "\ufeffid,at,actor,action,target,detail,ip") {
		t.Fatalf("CSV 헤더/BOM: %q", body[:min(60, len(body))])
	}
	if !strings.Contains(body, "'=2+5") || !strings.Contains(body, `"a""b"`) {
		t.Fatal("CSV 인젝션 이스케이프 필요")
	}
	expectStatus(t, ta.do("GET", "/api/audit/export.csv", operator, nil, nil), 403, "operator CSV")
}

// ---- TOTP 2FA ----

func TestTotpVectorAndFlow(t *testing.T) {
	// RFC 6238 테스트 벡터: 비밀 "12345678901234567890", T=59 -> 94287082 (8자리)
	secret := base32Encode([]byte("12345678901234567890"))
	for timeMs, want := range map[int64]string{
		59000: "94287082", 1111111109000: "07081804", 1234567890000: "89005924",
	} {
		code, err := totpAt(secret, timeMs, 8)
		if err != nil || code != want {
			t.Fatalf("RFC 6238 벡터 %d: %s want %s (%v)", timeMs, code, want, err)
		}
	}
	if base32Encode([]byte("12345678901234567890")) != "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" {
		t.Fatal("base32 인코딩 불일치")
	}

	ta := newTestApp(t, nil)
	ta.loginAll()
	operator := ta.cookies["operator"]

	setup := ta.do("POST", "/api/auth/totp/setup", operator, map[string]any{}, nil)
	expectStatus(t, setup, 200, "TOTP 설정")
	totpSecret := setup.json["secret"].(string)
	if !strings.HasPrefix(setup.json["otpauthUrl"].(string), "otpauth://totp/") {
		t.Fatalf("otpauthUrl: %v", setup.json)
	}
	currentCode, err := totpAt(totpSecret, time.Now().UnixMilli(), 6)
	if err != nil {
		t.Fatal(err)
	}
	enabled := ta.do("POST", "/api/auth/totp/enable", operator,
		map[string]any{"code": currentCode}, nil)
	expectStatus(t, enabled, 200, "TOTP 활성화")
	recoveryCodes := enabled.json["recoveryCodes"].([]any)
	if len(recoveryCodes) != 8 {
		t.Fatalf("복구 코드 8개: %v", enabled.json)
	}
	expectStatus(t, ta.do("POST", "/api/auth/totp/setup", operator, map[string]any{}, nil),
		409, "이미 켜진 TOTP")

	// 로그인 시 코드 필요
	required := ta.do("POST", "/api/auth/login", "", map[string]any{
		"username": "operator", "password": "operator1234!",
	}, nil)
	if required.status != 401 || required.json["code"] != "TOTP_REQUIRED" {
		t.Fatalf("TOTP_REQUIRED: %d %s", required.status, required.body)
	}
	invalid := ta.do("POST", "/api/auth/login", "", map[string]any{
		"username": "operator", "password": "operator1234!", "totp": "000000",
	}, nil)
	if invalid.status != 401 || invalid.json["code"] != "TOTP_INVALID" {
		// 현재 코드가 우연히 000000이면 통과할 수 있어 그 경우만 허용한다.
		if currentCode != "000000" {
			t.Fatalf("TOTP_INVALID: %d %s", invalid.status, invalid.body)
		}
	}
	loginCode, _ := totpAt(totpSecret, time.Now().UnixMilli(), 6)
	expectStatus(t, ta.do("POST", "/api/auth/login", "", map[string]any{
		"username": "operator", "password": "operator1234!", "totp": loginCode,
	}, nil), 200, "TOTP 로그인")
	// 복구 코드 로그인 (1회용)
	recovery := recoveryCodes[0].(string)
	expectStatus(t, ta.do("POST", "/api/auth/login", "", map[string]any{
		"username": "operator", "password": "operator1234!", "totp": recovery,
	}, nil), 200, "복구 코드 로그인")
	expectStatus(t, ta.do("POST", "/api/auth/login", "", map[string]any{
		"username": "operator", "password": "operator1234!", "totp": recovery,
	}, nil), 401, "복구 코드 재사용 거부")

	// 해제
	disableCode, _ := totpAt(totpSecret, time.Now().UnixMilli(), 6)
	expectStatus(t, ta.do("POST", "/api/auth/totp/disable", operator, map[string]any{
		"password": "operator1234!", "code": disableCode,
	}, nil), 200, "TOTP 해제")
	expectStatus(t, ta.do("POST", "/api/auth/login", "", map[string]any{
		"username": "operator", "password": "operator1234!",
	}, nil), 200, "해제 후 로그인")
}

func TestTotpSecretEncryption(t *testing.T) {
	key := strings.Repeat("A", 43) + "=" // base64 32바이트 상당
	// 실제 32바이트 키로 교체
	rawKey := make([]byte, 32)
	for i := range rawKey {
		rawKey[i] = byte(i)
	}
	key = encodeBase64(rawKey)
	encrypted, err := encryptSecret("JBSWY3DPEHPK3PXP", key)
	if err != nil || !strings.HasPrefix(encrypted, "enc:v1:") {
		t.Fatalf("암호화: %s %v", encrypted, err)
	}
	decrypted, err := decryptSecret(encrypted, key)
	if err != nil || decrypted != "JBSWY3DPEHPK3PXP" {
		t.Fatalf("복호화: %s %v", decrypted, err)
	}
	if _, err := decryptSecret(encrypted, ""); err == nil {
		t.Fatal("키 없으면 복호화 거부")
	}
	plain, err := encryptSecret("PLAINSECRET", "")
	if err != nil || plain != "PLAINSECRET" {
		t.Fatalf("키 없으면 평문: %s %v", plain, err)
	}
}

func encodeBase64(raw []byte) string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	var builder strings.Builder
	for i := 0; i < len(raw); i += 3 {
		var value uint32
		remaining := len(raw) - i
		for j := 0; j < 3; j++ {
			value <<= 8
			if j < remaining {
				value |= uint32(raw[i+j])
			}
		}
		for j := 0; j < 4; j++ {
			if j <= remaining {
				builder.WriteByte(alphabet[(value>>uint(18-6*j))&63])
			} else {
				builder.WriteByte('=')
			}
		}
	}
	return builder.String()
}

// ---- 설정 반영/정적 자산 ----

func TestSettingsReflectionAndStatic(t *testing.T) {
	ta := newTestApp(t, nil)
	ta.loginAll()
	admin, operator := ta.cookies["admin"], ta.cookies["operator"]

	// terminalEnabled 끄면 기존 세션 종료
	created := ta.do("POST", "/api/terminal/sessions", operator, map[string]any{}, nil)
	sessionID := created.json["id"].(string)
	expectStatus(t, ta.do("PUT", "/api/settings", admin,
		map[string]any{"terminalEnabled": false}, nil), 200, "터미널 끄기")
	expectStatus(t, ta.do("GET", "/api/terminal/sessions/"+sessionID+"/output?since=0",
		operator, nil, nil), 404, "기존 세션 종료")
	expectStatus(t, ta.do("PUT", "/api/settings", admin,
		map[string]any{"terminalEnabled": true}, nil), 200, "터미널 켜기")

	// sessionHours 기존 세션 반영: 1시간으로 줄이면 만료가 당겨진다
	before := ta.do("GET", "/api/auth/sessions", operator, nil, nil)
	beforeExpiry := before.json["items"].([]any)[0].(map[string]any)["expiresAt"].(string)
	expectStatus(t, ta.do("PUT", "/api/settings", admin,
		map[string]any{"sessionHours": 1, "siteName": "내 서버"}, nil), 200, "설정 변경")
	after := ta.do("GET", "/api/auth/sessions", operator, nil, nil)
	afterExpiry := after.json["items"].([]any)[0].(map[string]any)["expiresAt"].(string)
	if afterExpiry >= beforeExpiry {
		t.Fatalf("sessionHours 반영: %s -> %s", beforeExpiry, afterExpiry)
	}
	settings := ta.do("GET", "/api/settings", operator, nil, nil)
	if settings.json["settings"].(map[string]any)["siteName"] != "내 서버" {
		t.Fatalf("siteName 반영: %v", settings.json)
	}
	me := ta.do("GET", "/api/auth/me", operator, nil, nil)
	if me.json["settings"].(map[string]any)["siteName"] != "내 서버" {
		t.Fatal("me 설정 반영 필요")
	}

	// 정적 자산 gzip/immutable 캐시/index no-cache/SPA 폴백
	index := ta.do("GET", "/", "", nil, nil)
	expectStatus(t, index, 200, "index")
	if index.headers.Get("cache-control") != "no-cache" {
		t.Fatalf("index 캐시: %s", index.headers.Get("cache-control"))
	}
	spa := ta.do("GET", "/files", "", nil, nil)
	expectStatus(t, spa, 200, "SPA 폴백")
	if !strings.Contains(string(spa.body), "console") {
		t.Fatal("SPA 폴백은 index여야 한다")
	}
	asset := ta.do("GET", "/assets/app-abc123.js", "", nil,
		map[string]string{"accept-encoding": "gzip"})
	expectStatus(t, asset, 200, "자산")
	if !strings.Contains(asset.headers.Get("cache-control"), "immutable") {
		t.Fatalf("immutable 캐시: %s", asset.headers.Get("cache-control"))
	}
	if asset.headers.Get("content-encoding") != "gzip" {
		t.Fatalf("gzip 인코딩: %s", asset.headers.Get("content-encoding"))
	}
	gzipReader, err := gzip.NewReader(bytes.NewReader(asset.body))
	if err != nil {
		t.Fatal(err)
	}
	decompressed, _ := io.ReadAll(gzipReader)
	if !strings.Contains(string(decompressed), "sunset") {
		t.Fatal("gzip 본문 불일치")
	}
	etag := asset.headers.Get("etag")
	expectStatus(t, ta.do("GET", "/assets/app-abc123.js", "", nil,
		map[string]string{"if-none-match": etag}), 304, "자산 ETag")
	expectStatus(t, ta.do("GET", "/api/no-such-route", admin, nil, nil), 404, "API 404")
}

// ---- 구 DB 마이그레이션 ----

func TestLegacyDBMigration(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "data")
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		t.Fatal(err)
	}
	legacy, err := sql.Open("sqlite", "file:"+filepath.Join(dataDir, "slm.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = legacy.Exec(`
      CREATE TABLE accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin','operator','viewer')),
        linux_username TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY,
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE shares (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE,
        password_hash TEXT,
        expires_at TEXT,
        downloads INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        owner TEXT NOT NULL
      );
      INSERT INTO accounts (username, display_name, password_hash, role, linux_username, created_at)
        VALUES ('admin', '관리자', 'x', 'admin', 'demo', '2026-01-01T00:00:00.000Z'),
               ('second', '둘째', 'x', 'operator', 'demo', '2026-01-01T00:00:00.000Z');
      INSERT INTO sessions (token_hash, account_id, expires_at, created_at)
        VALUES ('abc', 1, '2999-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO shares (path, token, password_hash, expires_at, downloads, created_at, owner)
        VALUES ('readme.txt', 'plain-token-123', NULL, NULL, 3, '2026-01-01T00:00:00.000Z', 'admin');
    `)
	if err != nil {
		t.Fatal(err)
	}
	legacy.Close()

	ta := newTestApp(t, func(cfg *serverConfig) {
		cfg.dataDir = dataDir
		cfg.filesRoot = filepath.Join(dataDir, "files")
	})
	// 공유 토큰 해시화
	var tokenHash string
	var downloads int64
	if err := ta.app.db.raw.QueryRow(
		"SELECT token_hash, downloads FROM shares").Scan(&tokenHash, &downloads); err != nil {
		t.Fatal(err)
	}
	if tokenHash != hashShareToken("plain-token-123") || downloads != 3 {
		t.Fatalf("공유 마이그레이션: %s %d", tokenHash, downloads)
	}
	// linux_username 중복 정리: 첫 계정만 유지
	var adminLinux, secondLinux sql.NullString
	_ = ta.app.db.raw.QueryRow(
		"SELECT linux_username FROM accounts WHERE username = 'admin'").Scan(&adminLinux)
	_ = ta.app.db.raw.QueryRow(
		"SELECT linux_username FROM accounts WHERE username = 'second'").Scan(&secondLinux)
	if !adminLinux.Valid || secondLinux.Valid {
		t.Fatalf("중복 정리: %v %v", adminLinux, secondLinux)
	}
	// 세션 id 채우기
	var sessionID sql.NullString
	_ = ta.app.db.raw.QueryRow("SELECT id FROM sessions WHERE token_hash = 'abc'").Scan(&sessionID)
	if !sessionID.Valid || sessionID.String == "" {
		t.Fatal("세션 id를 채워야 한다")
	}
}
