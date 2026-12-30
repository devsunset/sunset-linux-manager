package server

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Node판 routes-files.ts: 목록/검색/편집/이동/휴지통/업로드.

const (
	maxTextBytes     = 1024 * 1024
	searchMaxDepth   = 12
	searchMaxResults = 200
	searchMaxScanned = 50_000
	zipMaxEntries    = 10_000
)

func lstatOr404(absPath string) (os.FileInfo, error) {
	info, err := os.Lstat(absPath)
	if err != nil {
		return nil, notFound("파일 또는 폴더를 찾을 수 없습니다.")
	}
	return info, nil
}

func statOr404(absPath string) (os.FileInfo, error) {
	info, err := os.Stat(absPath)
	if err != nil {
		return nil, notFound("파일 또는 폴더를 찾을 수 없습니다.")
	}
	return info, nil
}

func existsLstat(absPath string) bool {
	_, err := os.Lstat(absPath)
	return err == nil
}

func assertNotExists(absPath, relPath string) error {
	if existsLstat(absPath) {
		return conflict("이미 존재하는 경로입니다: " + relPath)
	}
	return nil
}

// movePath는 rename, 파일시스템이 다르면(EXDEV) 복사 후 삭제한다.
// 심볼릭 링크는 링크 자체를 옮긴다.
func movePath(sourceAbs, destAbs string) error {
	if err := os.Rename(sourceAbs, destAbs); err == nil {
		return nil
	} else if !isCrossDevice(err) {
		return err
	}
	info, err := os.Lstat(sourceAbs)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		target, err := os.Readlink(sourceAbs)
		if err != nil {
			return err
		}
		if err := os.Symlink(target, destAbs); err != nil {
			return err
		}
	} else if err := copyRecursive(sourceAbs, destAbs); err != nil {
		return err
	}
	return os.RemoveAll(sourceAbs)
}

func isCrossDevice(err error) bool {
	return strings.Contains(err.Error(), "invalid cross-device link") ||
		strings.Contains(err.Error(), "EXDEV")
}

// copyRecursive는 심볼릭 링크를 따라가지 않고 복사한다(대상 존재 시 실패).
func copyRecursive(sourceAbs, destAbs string) error {
	info, err := os.Lstat(sourceAbs)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		target, err := os.Readlink(sourceAbs)
		if err != nil {
			return err
		}
		return os.Symlink(target, destAbs)
	}
	if info.IsDir() {
		if err := os.Mkdir(destAbs, info.Mode().Perm()); err != nil {
			return err
		}
		entries, err := os.ReadDir(sourceAbs)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if err := copyRecursive(filepath.Join(sourceAbs, entry.Name()),
				filepath.Join(destAbs, entry.Name())); err != nil {
				return err
			}
		}
		return os.Chmod(destAbs, info.Mode().Perm())
	}
	source, err := os.Open(sourceAbs)
	if err != nil {
		return err
	}
	defer source.Close()
	dest, err := os.OpenFile(destAbs, os.O_WRONLY|os.O_CREATE|os.O_EXCL, info.Mode().Perm())
	if err != nil {
		return err
	}
	if _, err := io.Copy(dest, source); err != nil {
		dest.Close()
		return err
	}
	if err := dest.Close(); err != nil {
		return err
	}
	return os.Chmod(destAbs, info.Mode().Perm())
}

// dirSize는 디렉터리 총 크기다. cap을 넘으면 그 이상 세지 않는다.
func dirSize(rootAbs string, cap int64) int64 {
	var total int64
	stack := []string{rootAbs}
	for len(stack) > 0 {
		current := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		info, err := os.Lstat(current)
		if err != nil {
			continue
		}
		if info.IsDir() {
			entries, err := os.ReadDir(current)
			if err != nil {
				continue
			}
			for _, entry := range entries {
				stack = append(stack, filepath.Join(current, entry.Name()))
			}
		} else {
			total += info.Size()
			if total > cap {
				return total
			}
		}
	}
	return total
}

func (a *app) scopeSize(scopeRoot string, cap int64) int64 {
	a.scopeSizeMu.Lock()
	if cached, ok := a.scopeSizeCache[scopeRoot]; ok && time.Now().Before(cached.expiresAt) {
		a.scopeSizeMu.Unlock()
		return cached.size
	}
	a.scopeSizeMu.Unlock()
	size := dirSize(scopeRoot, cap)
	a.scopeSizeMu.Lock()
	a.scopeSizeCache[scopeRoot] = scopeSizeEntry{size: size, expiresAt: time.Now().Add(5 * time.Second)}
	a.scopeSizeMu.Unlock()
	return size
}

func (a *app) invalidateScopeSize(scopeRoot string) {
	a.scopeSizeMu.Lock()
	delete(a.scopeSizeCache, scopeRoot)
	a.scopeSizeMu.Unlock()
}

func (a *app) assertQuota(scopeRoot string, additionalBytes int64) error {
	quota := a.uploadQuotaBytes()
	if quota <= 0 {
		return nil
	}
	current := a.scopeSize(scopeRoot, quota)
	if current+additionalBytes > quota {
		return &apiError{status: 413, code: "QUOTA_EXCEEDED",
			message: fmt.Sprintf("파일 공간 쿼터(%dMB)를 초과합니다. 불필요한 파일을 정리해 주세요.",
				(quota+512*1024)/(1024*1024))}
	}
	return nil
}

func escapeHTML(value string) string {
	replacer := strings.NewReplacer(
		"&", "&amp;", "<", "&lt;", ">", "&gt;", "\"", "&quot;")
	return replacer.Replace(value)
}

type entryMeta struct {
	typ       string
	size      int64
	mtime     string
	mode      string
	owner     string
	isSymlink bool
}

// entryMetaFor는 목록 항목 메타데이터다. 깨진 링크도 lstat 기준으로 표시한다.
func entryMetaFor(absPath string) (entryMeta, error) {
	linkInfo, err := os.Lstat(absPath)
	if err != nil {
		return entryMeta{}, err
	}
	isSymlink := linkInfo.Mode()&os.ModeSymlink != 0
	info := linkInfo
	if isSymlink {
		if followed, err := os.Stat(absPath); err == nil {
			info = followed
		}
	}
	isDir := info.IsDir()
	size := info.Size()
	if isDir {
		size = 0
	}
	uid, _ := fileOwnerIDs(info)
	typ := "file"
	if isDir {
		typ = "dir"
	}
	return entryMeta{
		typ:       typ,
		size:      size,
		mtime:     formatISO(info.ModTime()),
		mode:      modeString(fileModeBits(info)),
		owner:     ownerName(uid),
		isSymlink: isSymlink,
	}, nil
}

func toFileEntry(name, relPath string, meta entryMeta) map[string]any {
	ext := ""
	if meta.typ != "dir" {
		ext = fileExt(name)
	}
	entry := map[string]any{
		"name":  name,
		"path":  relPath,
		"type":  meta.typ,
		"size":  meta.size,
		"mtime": meta.mtime,
		"ext":   ext,
		"mode":  meta.mode,
		"owner": meta.owner,
	}
	if meta.isSymlink {
		entry["isSymlink"] = true
	}
	return entry
}

// streamFileResponse는 Range(단일 구간)/ETag/If-None-Match를 지원한다.
// 미리보기(inline)는 CSP sandbox로 저장형 XSS를 막는다.
func streamFileResponse(w http.ResponseWriter, r *http.Request, absPath, filename, disposition string) error {
	info, err := statOr404(absPath)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return badRequest("파일이 아닙니다.")
	}
	etag := fmt.Sprintf("W/\"%d-%d\"", info.Size(), info.ModTime().UnixMilli())
	header := w.Header()
	header.Set("content-type", mimeTypeFor(filename))
	header.Set("content-disposition", contentDisposition(disposition, filename))
	header.Set("etag", etag)
	header.Set("accept-ranges", "bytes")
	header.Set("x-content-type-options", "nosniff")
	if disposition == "inline" {
		// 업로드된 HTML/SVG가 콘솔 출처에서 스크립트를 실행하지 못하게 격리한다.
		header.Set("content-security-policy",
			"sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:")
	}
	if ifNoneMatch := r.Header.Get("if-none-match"); ifNoneMatch != "" {
		for _, candidate := range strings.Split(ifNoneMatch, ",") {
			if strings.TrimSpace(candidate) == etag {
				w.WriteHeader(304)
				return nil
			}
		}
	}
	file, err := os.Open(absPath)
	if err != nil {
		return notFound("파일 또는 폴더를 찾을 수 없습니다.")
	}
	defer file.Close()

	if rangeHeader := r.Header.Get("range"); rangeHeader != "" && disposition == "attachment" {
		match := regexp.MustCompile(`^bytes=(\d*)-(\d*)$`).FindStringSubmatch(strings.TrimSpace(rangeHeader))
		rangeError := func() error {
			header.Set("content-range", fmt.Sprintf("bytes */%d", info.Size()))
			header.Set("content-type", "application/json; charset=utf-8")
			writeJSON(w, 416, map[string]any{
				"error": "요청한 구간이 올바르지 않습니다.", "code": "RANGE_NOT_SATISFIABLE"})
			return nil
		}
		if match == nil || (match[1] == "" && match[2] == "") {
			return rangeError()
		}
		var start, end int64
		if match[1] == "" {
			suffix, _ := strconv.ParseInt(match[2], 10, 64)
			start = info.Size() - suffix
			if start < 0 {
				start = 0
			}
			end = info.Size() - 1
		} else {
			start, _ = strconv.ParseInt(match[1], 10, 64)
			if match[2] == "" {
				end = info.Size() - 1
			} else {
				end, _ = strconv.ParseInt(match[2], 10, 64)
				if end > info.Size()-1 {
					end = info.Size() - 1
				}
			}
		}
		if start > end || start >= info.Size() {
			return rangeError()
		}
		header.Set("content-range", fmt.Sprintf("bytes %d-%d/%d", start, end, info.Size()))
		header.Set("content-length", strconv.FormatInt(end-start+1, 10))
		w.WriteHeader(206)
		if r.Method != http.MethodHead {
			_, _ = io.CopyN(w, io.NewSectionReader(file, start, end-start+1), end-start+1)
		}
		return nil
	}
	header.Set("content-length", strconv.FormatInt(info.Size(), 10))
	w.WriteHeader(200)
	if r.Method != http.MethodHead {
		_, _ = io.Copy(w, file)
	}
	return nil
}

func (a *app) trashRoot() string {
	return filepath.Join(a.cfg.dataDir, "trash")
}

// moveToTrash는 파일을 휴지통으로 이동하고 trash id를 돌려준다.
func (a *app) moveToTrash(account *accountRow, relPath string) (string, error) {
	scope := a.scopeRootFor(account)
	absPath, err := resolveInScope(scope, relPath, false)
	if err != nil {
		return "", err
	}
	info, err := lstatOr404(absPath)
	if err != nil {
		return "", err
	}
	typ := "file"
	if info.Mode()&os.ModeSymlink != 0 {
		typ = "link"
	} else if info.IsDir() {
		typ = "dir"
	}
	size := info.Size()
	if typ == "dir" {
		size = dirSize(absPath, 1<<62)
	}
	id := newUUID()
	if err := os.MkdirAll(a.trashRoot(), 0o700); err != nil {
		return "", err
	}
	if _, err := a.db.raw.Exec(
		"INSERT INTO trash (id, owner, original_path, deleted_at, size, type) VALUES (?, ?, ?, ?, ?, ?)",
		id, account.username, relPath, nowISO(), size, typ); err != nil {
		return "", err
	}
	if err := movePath(absPath, filepath.Join(a.trashRoot(), id)); err != nil {
		_, _ = a.db.raw.Exec("DELETE FROM trash WHERE id = ?", id)
		return "", err
	}
	a.invalidateScopeSize(scope)
	return id, nil
}

func (a *app) handleFilesList(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	scope := a.scopeRootFor(account)
	relPath, err := normalizeRelPath(r.URL.Query().Get("path"))
	if err != nil {
		return err
	}
	absPath, err := resolveInScope(scope, relPath, true)
	if err != nil {
		return err
	}
	info, err := statOr404(absPath)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return badRequest("폴더가 아닙니다.")
	}
	query := r.URL.Query()
	q := strings.ToLower(query.Get("q"))
	sortKey := query.Get("sort")
	if sortKey == "" {
		sortKey = "name"
	}
	order := 1
	if query.Get("order") == "desc" {
		order = -1
	}
	page := parsePagination(query)

	dirEntries, err := os.ReadDir(absPath)
	if err != nil {
		return err
	}
	var entries []os.DirEntry
	for _, entry := range dirEntries {
		if q == "" || strings.Contains(strings.ToLower(entry.Name()), q) {
			entries = append(entries, entry)
		}
	}
	total := len(entries)
	childRel := func(name string) string {
		if relPath != "" {
			return relPath + "/" + name
		}
		return name
	}

	items := []map[string]any{}
	if sortKey == "size" || sortKey == "mtime" {
		type withMeta struct {
			entry map[string]any
			meta  entryMeta
		}
		var all []withMeta
		for _, entry := range entries {
			meta, err := entryMetaFor(filepath.Join(absPath, entry.Name()))
			if err != nil {
				continue
			}
			all = append(all, withMeta{toFileEntry(entry.Name(), childRel(entry.Name()), meta), meta})
		}
		sort.SliceStable(all, func(i, j int) bool {
			if sortKey == "size" {
				return (all[i].meta.size-all[j].meta.size)*int64(order) < 0
			}
			return strings.Compare(all[i].meta.mtime, all[j].meta.mtime)*order < 0
		})
		for _, item := range slicePage(all, page) {
			items = append(items, item.entry)
		}
	} else {
		// 이름순은 정렬 후 페이지 분량만 stat한다(1만 파일에서도 빠르다).
		sort.SliceStable(entries, func(i, j int) bool {
			aDir, bDir := entries[i].IsDir(), entries[j].IsDir()
			if aDir != bDir {
				return aDir
			}
			return compareNames(entries[i].Name(), entries[j].Name())*order < 0
		})
		for _, entry := range slicePage(entries, page) {
			meta, err := entryMetaFor(filepath.Join(absPath, entry.Name()))
			if err != nil {
				continue
			}
			items = append(items, toFileEntry(entry.Name(), childRel(entry.Name()), meta))
		}
	}
	parent, err := parentRelPath(relPath)
	if err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{
		"path": relPath, "parent": parent, "total": total, "items": items,
	})
	return nil
}

func slicePage[T any](items []T, page pagination) []T {
	if page.offset >= len(items) {
		return nil
	}
	end := page.offset + page.pageSize
	if end > len(items) {
		end = len(items)
	}
	return items[page.offset:end]
}

// handleFilesSearch는 재귀 이름 검색이다. 심볼릭 링크 디렉터리는 따라가지 않는다.
func (a *app) handleFilesSearch(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	scope := a.scopeRootFor(account)
	baseRel, err := normalizeRelPath(r.URL.Query().Get("path"))
	if err != nil {
		return err
	}
	rawQ := r.URL.Query().Get("q")
	q := strings.ToLower(strings.TrimSpace(rawQ))
	if q == "" {
		return badRequest("검색어를 입력해 주세요.")
	}
	baseAbs, err := resolveInScope(scope, baseRel, true)
	if err != nil {
		return err
	}
	baseInfo, err := statOr404(baseAbs)
	if err != nil {
		return err
	}
	if !baseInfo.IsDir() {
		return badRequest("폴더가 아닙니다.")
	}

	type match struct{ name, rel, abs string }
	var matches []match
	visitedRealDirs := map[string]bool{}
	scanned := 0
	truncated := false
	type stackItem struct {
		abs, rel string
		depth    int
	}
	stack := []stackItem{{baseAbs, baseRel, 0}}
	for len(stack) > 0 {
		current := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		realDir, err := filepath.EvalSymlinks(current.abs)
		if err != nil || visitedRealDirs[realDir] {
			continue
		}
		visitedRealDirs[realDir] = true
		entries, err := os.ReadDir(current.abs)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			scanned++
			if scanned > searchMaxScanned {
				truncated = true
				break
			}
			childRel := entry.Name()
			if current.rel != "" {
				childRel = current.rel + "/" + entry.Name()
			}
			childAbs := filepath.Join(current.abs, entry.Name())
			if strings.Contains(strings.ToLower(entry.Name()), q) {
				if len(matches) >= searchMaxResults {
					truncated = true
				} else {
					matches = append(matches, match{entry.Name(), childRel, childAbs})
				}
			}
			if entry.IsDir() && current.depth < searchMaxDepth {
				stack = append(stack, stackItem{childAbs, childRel, current.depth + 1})
			}
		}
		if truncated && len(matches) >= searchMaxResults {
			break
		}
	}
	sort.SliceStable(matches, func(i, j int) bool {
		return compareNames(matches[i].rel, matches[j].rel) < 0
	})
	items := []map[string]any{}
	for _, found := range matches {
		meta, err := entryMetaFor(found.abs)
		if err != nil {
			continue
		}
		items = append(items, toFileEntry(found.name, found.rel, meta))
	}
	writeJSON(w, 200, map[string]any{
		"q": rawQ, "path": baseRel, "total": len(items), "truncated": truncated, "items": items,
	})
	return nil
}

func (a *app) handleFileContentGet(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	relPath, err := normalizeRelPath(r.URL.Query().Get("path"))
	if err != nil {
		return err
	}
	if relPath == "" {
		return badRequest("파일 경로가 필요합니다.")
	}
	absPath, err := resolveInScope(a.scopeRootFor(account), relPath, true)
	if err != nil {
		return err
	}
	info, err := statOr404(absPath)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return badRequest("파일이 아닙니다.")
	}
	if info.Size() > maxTextBytes {
		return badRequest("텍스트 편집은 1MB 이하 파일만 가능합니다.")
	}
	content, err := os.ReadFile(absPath)
	if err != nil {
		return err
	}
	if bytes.Contains(content, []byte{0}) {
		return badRequest("바이너리 파일은 텍스트로 열 수 없습니다.")
	}
	writeJSON(w, 200, map[string]any{
		"path": relPath, "content": string(content), "size": info.Size(),
	})
	return nil
}

func validatePathField(value string) error {
	if len([]rune(value)) > 1024 {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	return nil
}

func (a *app) handleFileContentPut(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	var body struct {
		Path    string `json:"path"`
		Content string `json:"content"`
	}
	present, err := decodeBody(r, &body)
	if err != nil {
		return err
	}
	if !present["path"] || !present["content"] {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	if err := validatePathField(body.Path); err != nil {
		return err
	}
	if len([]rune(body.Content)) > maxTextBytes {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	relPath, err := normalizeRelPath(body.Path)
	if err != nil {
		return err
	}
	if relPath == "" {
		return badRequest("파일 경로가 필요합니다.")
	}
	scope := a.scopeRootFor(account)
	absPath, err := resolveInScope(scope, relPath, true)
	if err != nil {
		return err
	}
	var existingSize int64
	if info, err := os.Stat(absPath); err == nil {
		if !info.Mode().IsRegular() {
			return badRequest("파일이 아닙니다.")
		}
		existingSize = info.Size()
	} else {
		if err := os.MkdirAll(filepath.Dir(absPath), 0o755); err != nil {
			return err
		}
	}
	if err := a.assertQuota(scope, int64(len(body.Content))-existingSize); err != nil {
		return err
	}
	if err := os.WriteFile(absPath, []byte(body.Content), 0o644); err != nil {
		return err
	}
	a.invalidateScopeSize(scope)
	a.auditLog(r, account, "files.write", relPath, "")
	writeJSON(w, 200, map[string]any{"ok": true})
	return nil
}

func (a *app) handleMkdir(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	var body struct {
		Path string `json:"path"`
	}
	if _, err := decodeBody(r, &body); err != nil {
		return err
	}
	if err := validatePathField(body.Path); err != nil {
		return err
	}
	relPath, err := normalizeRelPath(body.Path)
	if err != nil {
		return err
	}
	if relPath == "" {
		return badRequest("폴더 경로가 필요합니다.")
	}
	absPath, err := resolveInScope(a.scopeRootFor(account), relPath, false)
	if err != nil {
		return err
	}
	if err := assertNotExists(absPath, relPath); err != nil {
		return err
	}
	if err := os.MkdirAll(absPath, 0o755); err != nil {
		return err
	}
	a.auditLog(r, account, "files.mkdir", relPath, "")
	writeJSON(w, 200, map[string]any{"ok": true})
	return nil
}

func (a *app) moveLike(action string) handlerFunc {
	return func(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
		var body struct {
			From string `json:"from"`
			To   string `json:"to"`
		}
		if _, err := decodeBody(r, &body); err != nil {
			return err
		}
		if err := validatePathField(body.From); err != nil {
			return err
		}
		if err := validatePathField(body.To); err != nil {
			return err
		}
		fromRel, err := normalizeRelPath(body.From)
		if err != nil {
			return err
		}
		toRel, err := normalizeRelPath(body.To)
		if err != nil {
			return err
		}
		if fromRel == "" || toRel == "" {
			return badRequest("원본과 대상 경로가 필요합니다.")
		}
		if toRel == fromRel || strings.HasPrefix(toRel, fromRel+"/") {
			return badRequest("자기 자신 안으로 이동/복사할 수 없습니다.")
		}
		scope := a.scopeRootFor(account)
		// 원본이 심볼릭 링크면 링크 자체를 대상으로 한다.
		fromAbs, err := resolveInScope(scope, fromRel, false)
		if err != nil {
			return err
		}
		toAbs, err := resolveInScope(scope, toRel, false)
		if err != nil {
			return err
		}
		if _, err := lstatOr404(fromAbs); err != nil {
			return err
		}
		if err := assertNotExists(toAbs, toRel); err != nil {
			return err
		}
		if action == "copy" {
			if err := a.assertQuota(scope, dirSize(fromAbs, 1<<62)); err != nil {
				return err
			}
		}
		if err := os.MkdirAll(filepath.Dir(toAbs), 0o755); err != nil {
			return err
		}
		if action == "copy" {
			if err := copyRecursive(fromAbs, toAbs); err != nil {
				return err
			}
		} else if err := movePath(fromAbs, toAbs); err != nil {
			return err
		}
		a.invalidateScopeSize(scope)
		a.auditLog(r, account, "files."+action, fromRel, "to="+toRel)
		writeJSON(w, 200, map[string]any{"ok": true})
		return nil
	}
}

// handleFileDelete: 삭제는 영구 삭제가 아니라 휴지통 이동이다.
func (a *app) handleFileDelete(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	relPath, err := normalizeRelPath(r.URL.Query().Get("path"))
	if err != nil {
		return err
	}
	if relPath == "" {
		return badRequest("루트 폴더는 삭제할 수 없습니다.")
	}
	trashID, err := a.moveToTrash(account, relPath)
	if err != nil {
		return err
	}
	a.auditLog(r, account, "files.delete", relPath, "trashId="+trashID)
	writeJSON(w, 200, map[string]any{"ok": true, "trashId": trashID})
	return nil
}

// handleFilesBulk는 일괄 작업으로 항목별 부분 실패를 보고한다.
func (a *app) handleFilesBulk(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	var body struct {
		Action string   `json:"action"`
		Paths  []string `json:"paths"`
		To     *string  `json:"to"`
	}
	if _, err := decodeBody(r, &body); err != nil {
		return err
	}
	if body.Action != "delete" && body.Action != "move" && body.Action != "copy" {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	if len(body.Paths) < 1 || len(body.Paths) > 200 {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	for _, path := range body.Paths {
		if err := validatePathField(path); err != nil {
			return err
		}
	}
	scope := a.scopeRootFor(account)
	destRel := ""
	if body.To != nil {
		if err := validatePathField(*body.To); err != nil {
			return err
		}
		normalized, err := normalizeRelPath(*body.To)
		if err != nil {
			return err
		}
		destRel = normalized
	}
	if (body.Action == "move" || body.Action == "copy") && body.To == nil {
		return badRequest("대상 폴더(to)가 필요합니다.")
	}
	results := []map[string]any{}
	for _, rawPath := range body.Paths {
		err := func() error {
			relPath, err := normalizeRelPath(rawPath)
			if err != nil {
				return err
			}
			if relPath == "" {
				return badRequest("루트 폴더는 대상으로 할 수 없습니다.")
			}
			if body.Action == "delete" {
				_, err := a.moveToTrash(account, relPath)
				return err
			}
			targetRel := filepath.Base(relPath)
			if destRel != "" {
				targetRel = destRel + "/" + filepath.Base(relPath)
			}
			if targetRel == relPath || strings.HasPrefix(targetRel, relPath+"/") {
				return badRequest("자기 자신 안으로 이동/복사할 수 없습니다.")
			}
			fromAbs, err := resolveInScope(scope, relPath, false)
			if err != nil {
				return err
			}
			toAbs, err := resolveInScope(scope, targetRel, false)
			if err != nil {
				return err
			}
			if _, err := lstatOr404(fromAbs); err != nil {
				return err
			}
			if err := assertNotExists(toAbs, targetRel); err != nil {
				return err
			}
			if err := os.MkdirAll(filepath.Dir(toAbs), 0o755); err != nil {
				return err
			}
			if body.Action == "copy" {
				return copyRecursive(fromAbs, toAbs)
			}
			return movePath(fromAbs, toAbs)
		}()
		if err != nil {
			results = append(results, map[string]any{
				"path": rawPath, "ok": false, "error": err.Error(),
			})
		} else {
			results = append(results, map[string]any{"path": rawPath, "ok": true})
		}
	}
	a.invalidateScopeSize(scope)
	succeeded := 0
	for _, result := range results {
		if result["ok"] == true {
			succeeded++
		}
	}
	target := destRel
	if target == "" {
		target = "."
	}
	a.auditLog(r, account, "files.bulk_"+body.Action, target,
		fmt.Sprintf("total=%d succeeded=%d failed=%d", len(results), succeeded, len(results)-succeeded))
	writeJSON(w, 200, map[string]any{
		"ok": succeeded == len(results), "succeeded": succeeded,
		"failed": len(results) - succeeded, "results": results,
	})
	return nil
}

// ---- 휴지통 ----

func trashView(row trashRow) map[string]any {
	return map[string]any{
		"id":           row.id,
		"name":         filepath.Base(row.originalPath),
		"originalPath": row.originalPath,
		"deletedAt":    row.deletedAt,
		"owner":        row.owner,
		"size":         row.size,
		"type":         row.typ,
	}
}

func (a *app) findTrashItem(account *accountRow, id string) (trashRow, error) {
	var row trashRow
	err := a.db.raw.QueryRow(
		"SELECT id, owner, original_path, deleted_at, size, type FROM trash WHERE id = ?", id).
		Scan(&row.id, &row.owner, &row.originalPath, &row.deletedAt, &row.size, &row.typ)
	if err != nil || (account.role != "admin" && row.owner != account.username) {
		return row, notFound("휴지통 항목을 찾을 수 없습니다.")
	}
	return row, nil
}

func (a *app) trashRows(account *accountRow, order bool) ([]trashRow, error) {
	query := "SELECT id, owner, original_path, deleted_at, size, type FROM trash"
	var args []any
	if account.role != "admin" {
		query += " WHERE owner = ?"
		args = append(args, account.username)
	}
	if order {
		query += " ORDER BY deleted_at DESC"
	}
	rows, err := a.db.raw.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []trashRow
	for rows.Next() {
		var row trashRow
		if err := rows.Scan(&row.id, &row.owner, &row.originalPath, &row.deletedAt, &row.size, &row.typ); err != nil {
			return nil, err
		}
		result = append(result, row)
	}
	return result, rows.Err()
}

func (a *app) handleTrashList(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	rows, err := a.trashRows(account, true)
	if err != nil {
		return err
	}
	items := []map[string]any{}
	for _, row := range rows {
		items = append(items, trashView(row))
	}
	writeJSON(w, 200, map[string]any{"items": items})
	return nil
}

func (a *app) handleTrashRestore(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error {
	row, err := a.findTrashItem(account, params["id"])
	if err != nil {
		return err
	}
	storedAbs := filepath.Join(a.trashRoot(), row.id)
	if _, err := lstatOr404(storedAbs); err != nil {
		return err
	}
	ownerScope := a.scopeRootForOwner(row.owner)
	destAbs, err := resolveInScope(ownerScope, row.originalPath, false)
	if err != nil {
		return err
	}
	if existsLstat(destAbs) {
		return conflict("원래 위치에 이미 같은 이름이 있어 복원할 수 없습니다: " + row.originalPath)
	}
	if err := os.MkdirAll(filepath.Dir(destAbs), 0o755); err != nil {
		return err
	}
	// 부모가 심볼릭 링크로 바뀌어 범위 밖을 가리키면 resolveInScope가 이미 거부했다.
	if err := movePath(storedAbs, destAbs); err != nil {
		return err
	}
	_, _ = a.db.raw.Exec("DELETE FROM trash WHERE id = ?", row.id)
	a.invalidateScopeSize(ownerScope)
	a.auditLog(r, account, "trash.restore", row.originalPath, "owner="+row.owner)
	writeJSON(w, 200, map[string]any{"ok": true, "path": row.originalPath})
	return nil
}

func (a *app) handleTrashDelete(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error {
	row, err := a.findTrashItem(account, params["id"])
	if err != nil {
		return err
	}
	_ = os.RemoveAll(filepath.Join(a.trashRoot(), row.id))
	_, _ = a.db.raw.Exec("DELETE FROM trash WHERE id = ?", row.id)
	a.auditLog(r, account, "trash.delete", row.originalPath, "owner="+row.owner)
	writeJSON(w, 200, map[string]any{"ok": true})
	return nil
}

func (a *app) handleTrashEmpty(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	rows, err := a.trashRows(account, false)
	if err != nil {
		return err
	}
	for _, row := range rows {
		_ = os.RemoveAll(filepath.Join(a.trashRoot(), row.id))
	}
	if account.role == "admin" {
		_, _ = a.db.raw.Exec("DELETE FROM trash")
	} else {
		_, _ = a.db.raw.Exec("DELETE FROM trash WHERE owner = ?", account.username)
	}
	a.auditLog(r, account, "trash.empty", account.username, fmt.Sprintf("count=%d", len(rows)))
	writeJSON(w, 200, map[string]any{"ok": true, "count": len(rows)})
	return nil
}

// ---- 업로드: 스트리밍 + 덮어쓰기 409 + 쿼터 ----

func (a *app) handleUpload(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	relDir, err := normalizeRelPath(r.URL.Query().Get("path"))
	if err != nil {
		return err
	}
	overwrite := r.URL.Query().Get("overwrite") == "1"
	scope := a.scopeRootFor(account)
	absDir, err := resolveInScope(scope, relDir, true)
	if err != nil {
		return err
	}
	dirInfo, err := statOr404(absDir)
	if err != nil {
		return err
	}
	if !dirInfo.IsDir() {
		return badRequest("업로드 대상이 폴더가 아닙니다.")
	}

	reader, err := r.MultipartReader()
	if err != nil {
		return badRequest("업로드할 파일이 없습니다.")
	}
	for {
		part, err := reader.NextPart()
		if err == io.EOF {
			return badRequest("업로드할 파일이 없습니다.")
		}
		if err != nil {
			return badRequest("업로드할 파일이 없습니다.")
		}
		if part.FileName() == "" {
			continue
		}
		return a.receiveUpload(w, r, account, part, scope, absDir, relDir, overwrite)
	}
}

func (a *app) receiveUpload(
	w http.ResponseWriter, r *http.Request, account *accountRow,
	part io.Reader, scope, absDir, relDir string, overwrite bool,
) error {
	// part의 파일명은 호출자가 검증한 multipart 헤더에서 온다.
	filename := partFilename(part)
	name, err := sanitizeFileName(filename)
	if err != nil {
		return err
	}
	targetRel := name
	if relDir != "" {
		targetRel = relDir + "/" + name
	}
	// 링크를 따라가지 않는 해석으로 대상 자체를 검사한다.
	targetAbs, err := resolveInScope(scope, targetRel, false)
	if err != nil {
		return err
	}
	existing, _ := os.Lstat(targetAbs)
	if existing != nil && !overwrite {
		// 본문을 소비하지 않고 즉시 거부한다.
		return conflict("이미 존재하는 파일입니다: " + targetRel + " (덮어쓰려면 overwrite=1)")
	}
	if existing != nil && existing.IsDir() {
		return badRequest("같은 이름의 폴더가 있어 업로드할 수 없습니다.")
	}
	if existing != nil && existing.Mode()&os.ModeSymlink != 0 {
		// 링크 위에 쓰면 대상 파일을 바꾸게 되므로 링크 자체를 교체한다.
		if err := os.Remove(targetAbs); err != nil {
			return err
		}
	}
	quota := a.uploadQuotaBytes()
	var currentSize int64
	if quota > 0 {
		currentSize = a.scopeSize(scope, quota)
	}
	var existingSize int64
	if existing != nil && existing.Mode()&os.ModeSymlink == 0 {
		existingSize = existing.Size()
	}

	randomSuffix := make([]byte, 8)
	if _, err := rand.Read(randomSuffix); err != nil {
		return err
	}
	tmpAbs := filepath.Join(absDir, ".upload-"+hex.EncodeToString(randomSuffix)+".tmp")
	tmpFile, err := os.OpenFile(tmpAbs, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return err
	}
	var written int64
	buffer := make([]byte, 64*1024)
	var uploadErr error
	for {
		n, readErr := part.Read(buffer)
		if n > 0 {
			written += int64(n)
			if written > a.cfg.maxUploadBytes {
				uploadErr = &apiError{status: 413, code: "TOO_LARGE",
					message: "파일 크기가 업로드 상한을 초과했습니다."}
				break
			}
			if quota > 0 && currentSize-existingSize+written > quota {
				uploadErr = &apiError{status: 413, code: "QUOTA_EXCEEDED",
					message: fmt.Sprintf("파일 공간 쿼터(%dMB)를 초과합니다.",
						(quota+512*1024)/(1024*1024))}
				break
			}
			if _, err := tmpFile.Write(buffer[:n]); err != nil {
				uploadErr = err
				break
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			uploadErr = readErr
			break
		}
	}
	if closeErr := tmpFile.Close(); uploadErr == nil {
		uploadErr = closeErr
	}
	if uploadErr == nil {
		if overwrite {
			uploadErr = os.Rename(tmpAbs, targetAbs)
		} else {
			// link+unlink로 경합 상황에서도 기존 파일을 덮지 않는다.
			if err := os.Link(tmpAbs, targetAbs); err != nil {
				if os.IsExist(err) {
					uploadErr = conflict("이미 존재하는 파일입니다: " + targetRel + " (덮어쓰려면 overwrite=1)")
				} else {
					uploadErr = err
				}
			} else {
				uploadErr = os.Remove(tmpAbs)
			}
		}
	}
	if uploadErr != nil {
		_ = os.Remove(tmpAbs)
		return uploadErr
	}
	a.invalidateScopeSize(scope)
	a.auditLog(r, account, "files.upload", targetRel, fmt.Sprintf("size=%d", written))
	writeJSON(w, 200, map[string]any{"ok": true, "name": name, "size": written})
	return nil
}

func partFilename(part io.Reader) string {
	if named, ok := part.(interface{ FileName() string }); ok {
		return named.FileName()
	}
	return ""
}
