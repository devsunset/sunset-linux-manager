package server

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
)

// Node판 files.ts: 범위 jail, 경로 정규화, MIME, 소유자 이름.

func jailError() *apiError {
	return &apiError{status: 400, code: "PATH_OUTSIDE_SCOPE", message: "허용된 파일 범위를 벗어난 경로입니다."}
}

func isWithin(root, target string) bool {
	return target == root || strings.HasPrefix(target, root+string(filepath.Separator))
}

var realRootCache = struct {
	sync.Mutex
	entries map[string]realRootEntry
}{entries: map[string]realRootEntry{}}

type realRootEntry struct {
	real      string
	expiresAt time.Time
}

func realScopeRoot(scopeRoot string) (string, error) {
	realRootCache.Lock()
	if cached, ok := realRootCache.entries[scopeRoot]; ok &&
		time.Now().Before(cached.expiresAt) {
		if _, err := os.Stat(cached.real); err == nil {
			realRootCache.Unlock()
			return cached.real, nil
		}
	}
	realRootCache.Unlock()

	if err := os.MkdirAll(scopeRoot, 0o755); err != nil {
		return "", err
	}
	real, err := filepath.EvalSymlinks(scopeRoot)
	if err != nil {
		return "", err
	}
	realRootCache.Lock()
	if len(realRootCache.entries) > 256 {
		realRootCache.entries = map[string]realRootEntry{}
	}
	realRootCache.entries[scopeRoot] = realRootEntry{real: real, expiresAt: time.Now().Add(5 * time.Second)}
	realRootCache.Unlock()
	return real, nil
}

// resolveInScope는 범위 기준 상대경로를 절대경로로 변환하면서 jail을 강제한다.
// followFinalSymlink=false면 마지막 성분이 심볼릭 링크여도 링크 자체를 대상으로
// 삼는다(삭제/이동/속성 조회용). 부모 경로는 여전히 realpath 검사를 받는다.
func resolveInScope(scopeRoot, relPath string, followFinalSymlink bool) (string, error) {
	if strings.ContainsRune(relPath, '\x00') {
		return "", jailError()
	}
	cleaned := strings.TrimLeft(strings.ReplaceAll(relPath, "\\", "/"), "/")
	var segments []string
	for _, segment := range strings.Split(cleaned, "/") {
		if segment == "" || segment == "." {
			continue
		}
		if segment == ".." {
			return "", jailError()
		}
		segments = append(segments, segment)
	}

	realRoot, err := realScopeRoot(scopeRoot)
	if err != nil {
		return "", err
	}
	candidate := realRoot
	if len(segments) > 0 {
		candidate = filepath.Join(append([]string{realRoot}, segments...)...)
	}
	if !isWithin(realRoot, filepath.Clean(candidate)) {
		return "", jailError()
	}
	if len(segments) == 0 {
		return realRoot, nil
	}

	if !followFinalSymlink {
		parentRel := strings.Join(segments[:len(segments)-1], "/")
		realParent, err := resolveInScope(scopeRoot, parentRel, true)
		if err != nil {
			return "", err
		}
		target := filepath.Join(realParent, segments[len(segments)-1])
		if !isWithin(realRoot, target) {
			return "", jailError()
		}
		return target, nil
	}

	// 심볼릭 링크 검사: 존재하는 가장 깊은 조상까지 realpath로 확인한다.
	existing := candidate
	var rest []string
	for {
		if _, err := os.Stat(existing); err == nil {
			break
		}
		parent := filepath.Dir(existing)
		if parent == existing {
			break
		}
		rest = append([]string{filepath.Base(existing)}, rest...)
		existing = parent
	}
	realExisting, err := filepath.EvalSymlinks(existing)
	if err != nil {
		return "", jailError()
	}
	if !isWithin(realRoot, realExisting) {
		return "", jailError()
	}
	resolved := realExisting
	if len(rest) > 0 {
		resolved = filepath.Join(append([]string{realExisting}, rest...)...)
	}
	if !isWithin(realRoot, resolved) {
		return "", jailError()
	}
	return resolved, nil
}

// normalizeRelPath는 범위 기준 상대경로를 정규화한다("" = 루트).
func normalizeRelPath(relPath string) (string, error) {
	cleaned := strings.Trim(strings.ReplaceAll(relPath, "\\", "/"), "/")
	var segments []string
	for _, segment := range strings.Split(cleaned, "/") {
		if segment == "" || segment == "." {
			continue
		}
		if segment == ".." {
			return "", jailError()
		}
		segments = append(segments, segment)
	}
	return strings.Join(segments, "/"), nil
}

func parentRelPath(relPath string) (any, error) {
	normalized, err := normalizeRelPath(relPath)
	if err != nil {
		return nil, err
	}
	if normalized == "" {
		return nil, nil
	}
	idx := strings.LastIndex(normalized, "/")
	if idx == -1 {
		return "", nil
	}
	return normalized[:idx], nil
}

// sanitizeFileName은 업로드 파일명에서 경로 성분과 제어문자를 제거한다.
func sanitizeFileName(name string) (string, error) {
	base := filepath.Base(strings.ReplaceAll(name, "\\", "/"))
	// filepath.Base는 슬래시 기준이므로 다시 한 번 자른다.
	if idx := strings.LastIndex(base, "/"); idx >= 0 {
		base = base[idx+1:]
	}
	cleaned := strings.Map(func(ch rune) rune {
		if ch <= 0x1f || ch == 0x7f {
			return -1
		}
		return ch
	}, base)
	cleaned = strings.TrimSpace(cleaned)
	if cleaned == "" || cleaned == "." || cleaned == ".." {
		return "", badRequest("파일 이름이 올바르지 않습니다.")
	}
	return cleaned, nil
}

func fileExt(name string) string {
	ext := filepath.Ext(name)
	// Node extname: ".hidden"은 확장자 없음, "a."는 "."
	base := filepath.Base(name)
	if strings.HasPrefix(base, ".") && strings.Count(base, ".") == 1 {
		return ""
	}
	if ext == "" || ext == "." {
		return ""
	}
	return strings.ToLower(ext[1:])
}

var mimeTypes = map[string]string{
	"txt":     "text/plain; charset=utf-8",
	"md":      "text/markdown; charset=utf-8",
	"log":     "text/plain; charset=utf-8",
	"json":    "application/json; charset=utf-8",
	"html":    "text/html; charset=utf-8",
	"css":     "text/css; charset=utf-8",
	"js":      "text/javascript; charset=utf-8",
	"png":     "image/png",
	"jpg":     "image/jpeg",
	"jpeg":    "image/jpeg",
	"gif":     "image/gif",
	"webp":    "image/webp",
	"svg":     "image/svg+xml",
	"pdf":     "application/pdf",
	"zip":     "application/zip",
	"gz":      "application/gzip",
	"tar":     "application/x-tar",
	"mp4":     "video/mp4",
	"mp3":     "audio/mpeg",
	"wav":     "audio/wav",
	"csv":     "text/csv; charset=utf-8",
	"conf":    "text/plain; charset=utf-8",
	"example": "text/plain; charset=utf-8",
	"ico":     "image/x-icon",
	"woff2":   "font/woff2",
	"woff":    "font/woff",
}

func mimeTypeFor(name string) string {
	if mime, ok := mimeTypes[fileExt(name)]; ok {
		return mime
	}
	return "application/octet-stream"
}

func isTextLike(name string) bool {
	return strings.HasPrefix(mimeTypeFor(name), "text/") || fileExt(name) == "json"
}

func contentDisposition(disposition, filename string) string {
	fallback := strings.Map(func(ch rune) rune {
		if ch == '"' {
			return -1
		}
		if ch < 0x20 || ch > 0x7e {
			return '_'
		}
		return ch
	}, filename)
	return fmt.Sprintf("%s; filename=\"%s\"; filename*=UTF-8''%s",
		disposition, fallback, encodePathSegment(filename))
}

// modeString은 권한 비트를 8진 문자열로 만든다(예: "0644", setuid 포함 시 "4755").
func modeString(mode uint32) string {
	return fmt.Sprintf("%04o", mode&0o7777)
}

type idNameCache struct {
	users     map[int]string
	groups    map[int]string
	expiresAt time.Time
}

var idNames = struct {
	sync.Mutex
	cache *idNameCache
}{}

func loadIDNames() *idNameCache {
	idNames.Lock()
	defer idNames.Unlock()
	if idNames.cache != nil && time.Now().Before(idNames.cache.expiresAt) {
		return idNames.cache
	}
	cache := &idNameCache{
		users:     map[int]string{},
		groups:    map[int]string{},
		expiresAt: time.Now().Add(60 * time.Second),
	}
	load := func(path string, into map[int]string) {
		raw, err := os.ReadFile(path)
		if err != nil {
			return
		}
		for _, line := range strings.Split(string(raw), "\n") {
			parts := strings.Split(line, ":")
			if len(parts) < 3 || parts[0] == "" {
				continue
			}
			if id, err := strconv.Atoi(parts[2]); err == nil {
				into[id] = parts[0]
			}
		}
	}
	load("/etc/passwd", cache.users)
	load("/etc/group", cache.groups)
	idNames.cache = cache
	return cache
}

func ownerName(uid int) string {
	if name, ok := loadIDNames().users[uid]; ok {
		return name
	}
	return strconv.Itoa(uid)
}

func groupName(gid int) string {
	if name, ok := loadIDNames().groups[gid]; ok {
		return name
	}
	return strconv.Itoa(gid)
}

// compareNames는 Intl.Collator("ko", {numeric:true, sensitivity:"base"})에
// 가깝게 숫자 구간을 수치로, 대소문자를 무시하고 비교한다.
func compareNames(a, b string) int {
	ra := []rune(strings.ToLower(a))
	rb := []rune(strings.ToLower(b))
	ia, ib := 0, 0
	for ia < len(ra) && ib < len(rb) {
		if unicode.IsDigit(ra[ia]) && unicode.IsDigit(rb[ib]) {
			startA, startB := ia, ib
			for ia < len(ra) && unicode.IsDigit(ra[ia]) {
				ia++
			}
			for ib < len(rb) && unicode.IsDigit(rb[ib]) {
				ib++
			}
			numA := strings.TrimLeft(string(ra[startA:ia]), "0")
			numB := strings.TrimLeft(string(rb[startB:ib]), "0")
			if len(numA) != len(numB) {
				if len(numA) < len(numB) {
					return -1
				}
				return 1
			}
			if numA != numB {
				return strings.Compare(numA, numB)
			}
			continue
		}
		if ra[ia] != rb[ib] {
			if ra[ia] < rb[ib] {
				return -1
			}
			return 1
		}
		ia++
		ib++
	}
	switch {
	case ia < len(ra):
		return 1
	case ib < len(rb):
		return -1
	}
	return 0
}
