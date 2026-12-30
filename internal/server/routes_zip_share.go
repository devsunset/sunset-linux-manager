package server

import (
	"archive/zip"
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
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

// Node판 routes-files.ts의 zip 생성/해제, 체크섬, 속성, chmod,
// 다운로드/미리보기, 공유 링크 + 공개 공유 페이지.

type collectedEntry struct {
	arcName    string
	absPath    string
	typ        string // file | dir | link
	mode       uint32
	mtime      time.Time
	size       int64
	linkTarget string
}

func collectZipEntries(scope string, relPaths []string) ([]collectedEntry, error) {
	var collected []collectedEntry
	seenArcNames := map[string]bool{}
	var addRecursive func(absPath, arcName string) error
	addRecursive = func(absPath, arcName string) error {
		if len(collected) >= zipMaxEntries {
			return badRequest(fmt.Sprintf("zip 항목 수 상한(%d개)을 초과했습니다.", zipMaxEntries))
		}
		info, err := lstatOr404(absPath)
		if err != nil {
			return err
		}
		typ := "file"
		if info.Mode()&os.ModeSymlink != 0 {
			typ = "link"
		} else if info.IsDir() {
			typ = "dir"
		}
		entry := collectedEntry{
			arcName: arcName,
			absPath: absPath,
			typ:     typ,
			mode:    fileModeBits(info) & 0o7777,
			mtime:   info.ModTime(),
		}
		if typ == "file" {
			entry.size = info.Size()
		}
		if typ == "link" {
			target, err := os.Readlink(absPath)
			if err != nil {
				return err
			}
			entry.linkTarget = target
		}
		collected = append(collected, entry)
		if typ == "dir" {
			children, err := os.ReadDir(absPath)
			if err != nil {
				return err
			}
			names := make([]string, 0, len(children))
			for _, child := range children {
				names = append(names, child.Name())
			}
			sort.Slice(names, func(i, j int) bool { return compareNames(names[i], names[j]) < 0 })
			for _, child := range names {
				if err := addRecursive(filepath.Join(absPath, child), arcName+"/"+child); err != nil {
					return err
				}
			}
		}
		return nil
	}
	for _, relPath := range relPaths {
		normalized, err := normalizeRelPath(relPath)
		if err != nil {
			return nil, err
		}
		if normalized == "" {
			return nil, badRequest("압축할 경로가 필요합니다.")
		}
		arcName := filepath.Base(normalized)
		if seenArcNames[arcName] {
			return nil, badRequest("같은 이름이 중복되어 압축할 수 없습니다: " + arcName)
		}
		seenArcNames[arcName] = true
		absPath, err := resolveInScope(scope, normalized, false)
		if err != nil {
			return nil, err
		}
		if err := addRecursive(absPath, arcName); err != nil {
			return nil, err
		}
	}
	return collected, nil
}

func writeZipTo(entries []collectedEntry, out io.Writer) error {
	writer := zip.NewWriter(out)
	for _, entry := range entries {
		name := entry.arcName
		if entry.typ == "dir" && !strings.HasSuffix(name, "/") {
			name += "/"
		}
		mode := entry.mode
		if entry.typ == "link" {
			mode = 0o777
		} else if mode == 0 {
			if entry.typ == "dir" {
				mode = 0o755
			} else {
				mode = 0o644
			}
		}
		header := &zip.FileHeader{
			Name:     name,
			Method:   zip.Deflate,
			Modified: entry.mtime,
		}
		if entry.typ == "dir" {
			header.Method = zip.Store
			header.SetMode(os.ModeDir | os.FileMode(mode))
		} else if entry.typ == "link" {
			header.SetMode(os.ModeSymlink | os.FileMode(mode))
		} else {
			header.SetMode(os.FileMode(mode))
		}
		part, err := writer.CreateHeader(header)
		if err != nil {
			return err
		}
		switch entry.typ {
		case "file":
			file, err := os.Open(entry.absPath)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(part, file)
			file.Close()
			if copyErr != nil {
				return copyErr
			}
		case "link":
			if _, err := io.WriteString(part, entry.linkTarget); err != nil {
				return err
			}
		}
	}
	return writer.Close()
}

func (a *app) handleZipCreate(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	var body struct {
		Paths    []string `json:"paths"`
		DestPath string   `json:"destPath"`
	}
	if _, err := decodeBody(r, &body); err != nil {
		return err
	}
	if len(body.Paths) < 1 || len(body.Paths) > 200 {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	for _, path := range body.Paths {
		if err := validatePathField(path); err != nil {
			return err
		}
	}
	if err := validatePathField(body.DestPath); err != nil {
		return err
	}
	scope := a.scopeRootFor(account)
	destRel, err := normalizeRelPath(body.DestPath)
	if err != nil {
		return err
	}
	if destRel == "" {
		return badRequest("압축 파일 경로가 필요합니다.")
	}
	destAbs, err := resolveInScope(scope, destRel, false)
	if err != nil {
		return err
	}
	if err := assertNotExists(destAbs, destRel); err != nil {
		return err
	}
	entries, err := collectZipEntries(scope, body.Paths)
	if err != nil {
		return err
	}
	var totalSize int64
	for _, entry := range entries {
		totalSize += entry.size
	}
	if err := a.assertQuota(scope, totalSize); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(destAbs), 0o755); err != nil {
		return err
	}
	randomSuffix := make([]byte, 8)
	if _, err := rand.Read(randomSuffix); err != nil {
		return err
	}
	tmpAbs := filepath.Join(filepath.Dir(destAbs), ".zip-"+hex.EncodeToString(randomSuffix)+".tmp")
	tmpFile, err := os.OpenFile(tmpAbs, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return err
	}
	writeErr := writeZipTo(entries, tmpFile)
	if closeErr := tmpFile.Close(); writeErr == nil {
		writeErr = closeErr
	}
	if writeErr == nil {
		if err := os.Link(tmpAbs, destAbs); err != nil {
			if os.IsExist(err) {
				writeErr = conflict("이미 존재하는 경로입니다: " + destRel)
			} else {
				writeErr = err
			}
		} else {
			writeErr = os.Remove(tmpAbs)
		}
	}
	if writeErr != nil {
		_ = os.Remove(tmpAbs)
		return writeErr
	}
	info, err := os.Stat(destAbs)
	if err != nil {
		return err
	}
	a.invalidateScopeSize(scope)
	a.auditLog(r, account, "files.zip", destRel,
		fmt.Sprintf("entries=%d size=%d", len(entries), info.Size()))
	writeJSON(w, 200, map[string]any{
		"ok": true, "path": destRel, "size": info.Size(), "entries": len(entries),
	})
	return nil
}

func (a *app) handleUnzip(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	var body struct {
		Path    string  `json:"path"`
		DestDir *string `json:"destDir"`
	}
	if _, err := decodeBody(r, &body); err != nil {
		return err
	}
	if err := validatePathField(body.Path); err != nil {
		return err
	}
	if body.DestDir != nil {
		if err := validatePathField(*body.DestDir); err != nil {
			return err
		}
	}
	scope := a.scopeRootFor(account)
	zipRel, err := normalizeRelPath(body.Path)
	if err != nil {
		return err
	}
	if zipRel == "" {
		return badRequest("zip 파일 경로가 필요합니다.")
	}
	zipAbs, err := resolveInScope(scope, zipRel, true)
	if err != nil {
		return err
	}
	zipInfo, err := statOr404(zipAbs)
	if err != nil {
		return err
	}
	if !zipInfo.Mode().IsRegular() {
		return badRequest("zip 파일이 아닙니다.")
	}
	destRel := ""
	if body.DestDir != nil {
		normalized, err := normalizeRelPath(*body.DestDir)
		if err != nil {
			return err
		}
		destRel = normalized
	} else {
		parent, err := parentRelPath(zipRel)
		if err != nil {
			return err
		}
		if parent != nil {
			destRel = parent.(string)
		}
	}
	destAbs, err := resolveInScope(scope, destRel, true)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(destAbs, 0o755); err != nil {
		return err
	}
	destReal, err := filepath.EvalSymlinks(destAbs)
	if err != nil {
		return err
	}

	reader, err := zip.OpenReader(zipAbs)
	if err != nil {
		return badRequest("zip 파일 형식이 올바르지 않습니다.")
	}
	defer reader.Close()
	entries := reader.File
	if len(entries) > zipMaxEntries {
		return badRequest(fmt.Sprintf("zip 항목 수 상한(%d개)을 초과했습니다.", zipMaxEntries))
	}
	unzipMax := a.cfg.unzipMaxBytes
	var totalSize int64
	// 부분 적용 방지: 추출 전에 전 항목을 검증한다(zip slip/폭탄/충돌).
	type plannedEntry struct {
		entry    *zip.File
		segments []string
		destAbs  string
		isDir    bool
		isLink   bool
		mode     uint32
	}
	var planned []plannedEntry
	drivePattern := regexp.MustCompile(`^[A-Za-z]:`)
	for _, entry := range entries {
		rawName := strings.ReplaceAll(entry.Name, "\\", "/")
		if strings.HasPrefix(rawName, "/") || drivePattern.MatchString(rawName) ||
			strings.ContainsRune(rawName, '\x00') {
			return badRequest("zip 항목 경로가 올바르지 않습니다: " + entry.Name)
		}
		var segments []string
		for _, segment := range strings.Split(rawName, "/") {
			if segment == "" || segment == "." {
				continue
			}
			segments = append(segments, segment)
		}
		if len(segments) == 0 {
			continue
		}
		for _, segment := range segments {
			if segment == ".." {
				return badRequest("zip 항목이 대상 폴더를 벗어납니다(zip slip): " + entry.Name)
			}
		}
		if entry.Flags&0x1 != 0 {
			return badRequest("암호화된 zip 항목은 해제할 수 없습니다.")
		}
		if entry.Method != zip.Store && entry.Method != zip.Deflate {
			return badRequest(fmt.Sprintf("지원하지 않는 zip 압축 방식입니다: %d", entry.Method))
		}
		size := int64(entry.UncompressedSize64)
		totalSize += size
		if totalSize > unzipMax {
			return badRequest("zip 전개 크기가 상한을 초과했습니다(압축폭탄 의심).")
		}
		if size > 10*1024*1024 && entry.CompressedSize64 > 0 &&
			float64(size)/float64(entry.CompressedSize64) > 100 {
			return badRequest("zip 압축률이 비정상적으로 높습니다(압축폭탄 의심).")
		}
		entryDestAbs := filepath.Join(append([]string{destReal}, segments...)...)
		if !isWithin(destReal, entryDestAbs) {
			return badRequest("zip 항목이 대상 폴더를 벗어납니다(zip slip): " + entry.Name)
		}
		unixMode := entry.ExternalAttrs >> 16
		planned = append(planned, plannedEntry{
			entry:    entry,
			segments: segments,
			destAbs:  entryDestAbs,
			isDir:    strings.HasSuffix(rawName, "/") || unixMode&0o170000 == 0o040000,
			isLink:   unixMode&0o170000 == 0o120000,
			mode:     unixMode & 0o7777,
		})
	}
	if err := a.assertQuota(scope, totalSize); err != nil {
		return err
	}
	for _, plan := range planned {
		if plan.isDir {
			continue
		}
		if existsLstat(plan.destAbs) {
			return conflict("이미 존재하는 파일이 있어 해제할 수 없습니다: " + strings.Join(plan.segments, "/"))
		}
	}

	var created []string
	extracted := 0
	remaining := unzipMax
	extractErr := func() error {
		for _, plan := range planned {
			// 부모 성분에 심볼릭 링크가 있으면 그 너머로 쓰지 않는다.
			parentAbs := destReal
			for _, segment := range plan.segments[:len(plan.segments)-1] {
				parentAbs = filepath.Join(parentAbs, segment)
				parentInfo, err := os.Lstat(parentAbs)
				if err == nil && parentInfo.Mode()&os.ModeSymlink != 0 {
					return badRequest("zip 해제 경로에 심볼릭 링크가 있어 중단했습니다.")
				}
				if err != nil {
					if err := os.Mkdir(parentAbs, 0o755); err != nil {
						return err
					}
					created = append(created, parentAbs)
				}
			}
			if plan.isDir {
				if !existsLstat(plan.destAbs) {
					if err := os.MkdirAll(plan.destAbs, 0o755); err != nil {
						return err
					}
					created = append(created, plan.destAbs)
				}
				continue
			}
			if plan.isLink {
				target, err := readZipEntryText(plan.entry)
				if err != nil {
					return err
				}
				if strings.HasPrefix(target, "/") || strings.ContainsRune(target, '\x00') {
					return badRequest("zip 심볼릭 링크 대상이 올바르지 않습니다.")
				}
				resolvedTarget := filepath.Join(filepath.Dir(plan.destAbs), target)
				if !isWithin(destReal, resolvedTarget) {
					return badRequest("zip 심볼릭 링크가 대상 폴더를 벗어납니다.")
				}
				if err := os.Symlink(target, plan.destAbs); err != nil {
					return err
				}
				created = append(created, plan.destAbs)
				extracted++
				continue
			}
			written, err := extractZipEntryToFile(plan.entry, plan.destAbs, remaining)
			if err != nil {
				return err
			}
			remaining -= written
			created = append(created, plan.destAbs)
			mode := plan.mode & 0o777
			if mode == 0 {
				mode = 0o644
			}
			_ = os.Chmod(plan.destAbs, os.FileMode(mode))
			extracted++
		}
		return nil
	}()
	if extractErr != nil {
		// 실패 시 이번에 만든 것만 되돌린다.
		for i := len(created) - 1; i >= 0; i-- {
			_ = os.RemoveAll(created[i])
		}
		return extractErr
	}
	a.invalidateScopeSize(scope)
	destLabel := destRel
	if destLabel == "" {
		destLabel = "."
	}
	a.auditLog(r, account, "files.unzip", zipRel,
		fmt.Sprintf("dest=%s extracted=%d", destLabel, extracted))
	writeJSON(w, 200, map[string]any{"ok": true, "extracted": extracted, "destDir": destRel})
	return nil
}

// extractZipEntryToFile은 항목 하나를 파일로 추출한다. 전개 상한 초과/CRC
// 불일치 시 부분 파일을 지우고 실패한다.
func extractZipEntryToFile(entry *zip.File, destPath string, maxBytes int64) (int64, error) {
	source, err := entry.Open()
	if err != nil {
		return 0, badRequest("zip 항목을 열 수 없습니다.")
	}
	defer source.Close()
	dest, err := os.OpenFile(destPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return 0, err
	}
	written, copyErr := io.Copy(dest, io.LimitReader(source, maxBytes+1))
	closeErr := dest.Close()
	if copyErr == nil {
		copyErr = closeErr
	}
	if copyErr == nil && written > maxBytes {
		copyErr = badRequest("zip 전개 크기가 상한을 초과했습니다(압축폭탄 의심).")
	}
	if copyErr != nil {
		_ = os.Remove(destPath)
		if strings.Contains(copyErr.Error(), "checksum error") {
			return 0, badRequest("zip 항목 CRC가 일치하지 않습니다(파일 손상).")
		}
		return 0, copyErr
	}
	return written, nil
}

// readZipEntryText는 심볼릭 링크 항목의 대상 경로 문자열을 읽는다(상한 4KiB).
func readZipEntryText(entry *zip.File) (string, error) {
	source, err := entry.Open()
	if err != nil {
		return "", badRequest("zip 항목을 열 수 없습니다.")
	}
	defer source.Close()
	raw, err := io.ReadAll(io.LimitReader(source, 4097))
	if err != nil {
		return "", err
	}
	if len(raw) > 4096 {
		return "", badRequest("zip 심볼릭 링크 대상이 너무 깁니다.")
	}
	return string(raw), nil
}

func (a *app) handleChecksum(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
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
	file, err := os.Open(absPath)
	if err != nil {
		return err
	}
	defer file.Close()
	hash := sha256.New()
	size, err := io.Copy(hash, file)
	if err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{
		"path": relPath, "sha256": hex.EncodeToString(hash.Sum(nil)), "size": size,
	})
	return nil
}

func (a *app) handleProperties(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	relPath, err := normalizeRelPath(r.URL.Query().Get("path"))
	if err != nil {
		return err
	}
	absPath, err := resolveInScope(a.scopeRootFor(account), relPath, false)
	if err != nil {
		return err
	}
	info, err := lstatOr404(absPath)
	if err != nil {
		return err
	}
	typ := "file"
	if info.Mode()&os.ModeSymlink != 0 {
		typ = "link"
	} else if info.IsDir() {
		typ = "dir"
	}
	uid, gid := fileOwnerIDs(info)
	size := info.Size()
	if typ == "dir" {
		size = dirSize(absPath, 1<<62)
	}
	ext := ""
	if typ == "file" {
		ext = fileExt(relPath)
	}
	name := ""
	if relPath != "" {
		name = filepath.Base(relPath)
	}
	view := map[string]any{
		"path":  relPath,
		"name":  name,
		"type":  typ,
		"mode":  modeString(fileModeBits(info)),
		"owner": ownerName(uid),
		"group": groupName(gid),
		"size":  size,
		"mtime": formatISO(info.ModTime()),
		"ctime": formatISO(fileCTime(info)),
		"ext":   ext,
	}
	if typ == "link" {
		target, err := os.Readlink(absPath)
		if err != nil {
			return err
		}
		view["linkTarget"] = target
	}
	writeJSON(w, 200, view)
	return nil
}

func (a *app) handleChmod(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	var body struct {
		Path string `json:"path"`
		Mode any    `json:"mode"`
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
		return badRequest("루트 폴더의 권한은 변경할 수 없습니다.")
	}
	var bits int64
	switch mode := body.Mode.(type) {
	case string:
		if len(mode) > 8 || !regexp.MustCompile(`^[0-7]{3,4}$`).MatchString(mode) {
			return badRequest("권한은 8진 문자열(예: \"0644\")이어야 합니다.")
		}
		bits, _ = strconv.ParseInt(mode, 8, 64)
	case float64:
		if mode != float64(int64(mode)) {
			return badRequest("입력값이 올바르지 않습니다.")
		}
		bits = int64(mode)
	default:
		return badRequest("입력값이 올바르지 않습니다.")
	}
	if bits < 0 || bits > 0o777 {
		return badRequest("권한은 000~777 범위여야 합니다(setuid/setgid/sticky는 허용하지 않습니다).")
	}
	// 심볼릭 링크면 대상 파일에 적용되므로 jail 검사를 통과한 경로만 쓴다.
	absPath, err := resolveInScope(a.scopeRootFor(account), relPath, true)
	if err != nil {
		return err
	}
	if _, err := statOr404(absPath); err != nil {
		return err
	}
	if err := os.Chmod(absPath, os.FileMode(bits)); err != nil {
		return err
	}
	a.auditLog(r, account, "files.chmod", relPath, "mode="+modeString(uint32(bits)))
	writeJSON(w, 200, map[string]any{"ok": true, "mode": modeString(uint32(bits))})
	return nil
}

func (a *app) handleDownload(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	relPath, err := normalizeRelPath(r.URL.Query().Get("path"))
	if err != nil {
		return err
	}
	if relPath == "" {
		return badRequest("파일 경로가 필요합니다.")
	}
	scope := a.scopeRootFor(account)
	absPath, err := resolveInScope(scope, relPath, false)
	if err != nil {
		return err
	}
	info, err := lstatOr404(absPath)
	if err != nil {
		return err
	}
	if info.IsDir() {
		// 폴더는 zip 스트림으로 내려준다.
		entries, err := collectZipEntries(scope, []string{relPath})
		if err != nil {
			return err
		}
		w.Header().Set("content-type", "application/zip")
		w.Header().Set("content-disposition",
			contentDisposition("attachment", filepath.Base(relPath)+".zip"))
		w.WriteHeader(200)
		_ = writeZipTo(entries, w)
		return nil
	}
	// 파일/링크는 대상 파일 기준으로 jail 검사를 다시 통과해야 한다.
	followedAbs, err := resolveInScope(scope, relPath, true)
	if err != nil {
		return err
	}
	return streamFileResponse(w, r, followedAbs, filepath.Base(relPath), "attachment")
}

func (a *app) handlePreview(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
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
	if info.IsDir() {
		return badRequest("폴더는 미리볼 수 없습니다.")
	}
	if !strings.HasPrefix(mimeTypeFor(relPath), "image/") && !isTextLike(relPath) {
		return badRequest("미리보기를 지원하지 않는 파일 형식입니다.")
	}
	return streamFileResponse(w, r, absPath, filepath.Base(relPath), "inline")
}

// ---- 공유 링크 ----

func shareView(row shareRow, token string) map[string]any {
	var tokenValue, urlValue any
	if token != "" {
		tokenValue = token
		urlValue = "/s/" + token
	}
	return map[string]any{
		"id":          row.id,
		"path":        row.path,
		"token":       tokenValue,
		"expiresAt":   nullString(row.expiresAt),
		"hasPassword": row.passwordHash.Valid,
		"downloads":   row.downloads,
		"createdAt":   row.createdAt,
		"owner":       row.owner,
		"url":         urlValue,
	}
}

func scanShare(scanner interface{ Scan(...any) error }) (shareRow, error) {
	var row shareRow
	err := scanner.Scan(&row.id, &row.path, &row.tokenHash, &row.passwordHash,
		&row.expiresAt, &row.downloads, &row.createdAt, &row.owner)
	return row, err
}

const shareColumns = "id, path, token_hash, password_hash, expires_at, downloads, created_at, owner"

func (a *app) handleSharesList(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	query := "SELECT " + shareColumns + " FROM shares"
	var args []any
	if account.role != "admin" {
		query += " WHERE owner = ?"
		args = append(args, account.username)
	}
	query += " ORDER BY id DESC"
	rows, err := a.db.raw.Query(query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	items := []map[string]any{}
	for rows.Next() {
		row, err := scanShare(rows)
		if err != nil {
			return err
		}
		// 토큰 원문은 생성 응답에서만 보여준다. 목록에서는 해시만 있어 복원할 수 없다.
		items = append(items, shareView(row, ""))
	}
	if err := rows.Err(); err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{"items": items})
	return nil
}

func (a *app) handleShareCreate(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	var body struct {
		Path          string  `json:"path"`
		ExpiresInDays *int    `json:"expiresInDays"`
		Password      *string `json:"password"`
	}
	present, err := decodeBody(r, &body)
	if err != nil {
		return err
	}
	if (present["expiresInDays"] && body.ExpiresInDays == nil) ||
		(present["password"] && body.Password == nil) {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	if err := validatePathField(body.Path); err != nil {
		return err
	}
	if body.ExpiresInDays != nil && (*body.ExpiresInDays < 0 || *body.ExpiresInDays > 365) {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	if body.Password != nil {
		if len([]rune(*body.Password)) > 256 || validatePassword(*body.Password, 1) != "" {
			return badRequest("공유 비밀번호에 제어문자를 사용할 수 없고 UTF-8 72바이트 이하여야 합니다.")
		}
	}
	relPath, err := normalizeRelPath(body.Path)
	if err != nil {
		return err
	}
	if relPath == "" {
		return badRequest("공유할 파일 경로가 필요합니다.")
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
		return badRequest("파일만 공유할 수 있습니다.")
	}
	days := a.cfg.shareDefaultDays
	if body.ExpiresInDays != nil {
		days = *body.ExpiresInDays
	}
	var expiresAt any
	if days != 0 {
		expiresAt = formatISO(time.Now().Add(time.Duration(days) * 24 * time.Hour))
	}
	rawToken := make([]byte, 24)
	if _, err := rand.Read(rawToken); err != nil {
		return err
	}
	token := base64.RawURLEncoding.EncodeToString(rawToken)
	var passwordHash any
	if body.Password != nil && *body.Password != "" {
		hash, err := a.bcryptHash(*body.Password)
		if err != nil {
			return err
		}
		passwordHash = hash
	}
	result, err := a.db.raw.Exec(
		`INSERT INTO shares (path, token_hash, password_hash, expires_at, downloads, created_at, owner)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
		relPath, hashShareToken(token), passwordHash, expiresAt, nowISO(), account.username)
	if err != nil {
		return err
	}
	a.auditLog(r, account, "shares.create", relPath, fmt.Sprintf("expiresInDays=%d", days))
	createdID, _ := result.LastInsertId()
	created, err := scanShare(a.db.raw.QueryRow(
		"SELECT "+shareColumns+" FROM shares WHERE id = ?", createdID))
	if err != nil {
		return err
	}
	writeJSON(w, 201, map[string]any{"share": shareView(created, token)})
	return nil
}

func (a *app) handleShareDelete(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error {
	id := parseIDParam(params["id"])
	row, err := scanShare(a.db.raw.QueryRow(
		"SELECT "+shareColumns+" FROM shares WHERE id = ?", id))
	if err != nil || (account.role != "admin" && row.owner != account.username) {
		return notFound("공유 링크를 찾을 수 없습니다.")
	}
	_, _ = a.db.raw.Exec("DELETE FROM shares WHERE id = ?", id)
	a.auditLog(r, account, "shares.delete", row.path, "")
	writeJSON(w, 200, map[string]any{"ok": true})
	return nil
}

// ---- 공개 공유 페이지 ----

func (a *app) findShare(token string) (shareRow, error) {
	row, err := scanShare(a.db.raw.QueryRow(
		"SELECT "+shareColumns+" FROM shares WHERE token_hash = ?", hashShareToken(token)))
	if err != nil {
		return row, notFound("공유 링크를 찾을 수 없습니다.")
	}
	return row, nil
}

func shareExpired(row shareRow) bool {
	if !row.expiresAt.Valid {
		return false
	}
	expires, err := time.Parse("2006-01-02T15:04:05.000Z", row.expiresAt.String)
	if err != nil {
		expires, err = time.Parse(time.RFC3339, row.expiresAt.String)
		if err != nil {
			return false
		}
	}
	return !expires.After(time.Now())
}

func (a *app) handleSharePage(w http.ResponseWriter, r *http.Request, _ *accountRow, params map[string]string) error {
	token := params["token"]
	row, err := a.findShare(token)
	if err != nil {
		w.Header().Set("content-type", "text/html; charset=utf-8")
		w.WriteHeader(404)
		_, _ = io.WriteString(w, sharePageHTML("링크를 찾을 수 없습니다",
			"<p>공유 링크가 존재하지 않거나 삭제되었습니다.</p>"))
		return nil
	}
	if shareExpired(row) {
		w.Header().Set("content-type", "text/html; charset=utf-8")
		w.WriteHeader(410)
		_, _ = io.WriteString(w, sharePageHTML("만료된 링크입니다",
			"<p>이 공유 링크는 만료되었습니다. 공유한 사람에게 새 링크를 요청하세요.</p>"))
		return nil
	}
	filename := filepath.Base(row.path)
	passwordField := ""
	if row.passwordHash.Valid {
		passwordField = `<label>비밀번호<input type="password" name="password" required autocomplete="current-password"></label>`
	}
	w.Header().Set("content-type", "text/html; charset=utf-8")
	w.WriteHeader(200)
	_, _ = io.WriteString(w, sharePageHTML(escapeHTML(filename),
		fmt.Sprintf(`<p class="file">%s</p>
       <form method="post" action="/s/%s/download">
         %s
         <button type="submit">다운로드</button>
       </form>`, escapeHTML(filename), encodePathSegment(token), passwordField)))
	return nil
}

func (a *app) handleShareDownload(w http.ResponseWriter, r *http.Request, _ *accountRow, params map[string]string) error {
	token := params["token"]
	row, err := a.findShare(token)
	if err != nil {
		return err
	}
	if shareExpired(row) {
		return &apiError{status: 410, code: "SHARE_EXPIRED", message: "만료된 공유 링크입니다."}
	}
	password := ""
	contentType := r.Header.Get("content-type")
	if strings.HasPrefix(contentType, "application/x-www-form-urlencoded") {
		if err := r.ParseForm(); err == nil {
			password = r.PostForm.Get("password")
		}
	} else {
		var body struct {
			Password string `json:"password"`
		}
		raw, _ := io.ReadAll(io.LimitReader(r.Body, maxBodyBytes))
		if len(bytes.TrimSpace(raw)) > 0 {
			_, _ = decodeBodyBytes(raw, &body, map[string]bool{})
			password = body.Password
		}
	}
	ip := a.clientIP(r)
	if row.passwordHash.Valid {
		if a.shareLimiter.isBlocked(row.tokenHash, ip) {
			return &apiError{status: 429, code: "TOO_MANY_ATTEMPTS",
				message: "비밀번호 시도가 너무 많습니다. 10분 후 다시 시도해 주세요."}
		}
		if !bcryptCompare(password, row.passwordHash.String) {
			a.shareLimiter.recordFailure(row.tokenHash, ip)
			return &apiError{status: 401, code: "SHARE_PASSWORD", message: "공유 비밀번호가 올바르지 않습니다."}
		}
		a.shareLimiter.clear(row.tokenHash, ip)
	} else if password != "" {
		// 비밀번호 없는 링크에서도 비교 비용을 맞춰 타이밍 차이를 줄인다.
		_ = bcryptCompare(password, dummyPasswordHash)
	}
	absPath, err := resolveInScope(a.scopeRootForOwner(row.owner), row.path, true)
	if err != nil {
		return err
	}
	info, err := statOr404(absPath)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return notFound("공유 파일을 찾을 수 없습니다.")
	}
	_, _ = a.db.raw.Exec("UPDATE shares SET downloads = downloads + 1 WHERE id = ?", row.id)
	a.db.audit("public", "shares.download", row.path, "owner="+row.owner, ip)
	return streamFileResponse(w, r, absPath, filepath.Base(row.path), "attachment")
}

func sharePageHTML(title, bodyHTML string) string {
	return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>` + title + ` - SUNSET Linux Manager</title>
<style>
  body { font-family: system-ui, sans-serif; background: #101418; color: #e8edf2;
         display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  main { background: #171d24; border: 1px solid #2a333f; border-radius: 16px;
         padding: 32px; width: min(420px, calc(100vw - 48px)); box-shadow: 0 18px 48px rgba(0,0,0,.45); }
  h1 { font-size: 18px; margin: 0 0 8px; word-break: break-all; }
  .brand { color: #f5a623; font-size: 12px; letter-spacing: .14em; text-transform: uppercase; margin-bottom: 16px; }
  .file { color: #9fb0c1; word-break: break-all; }
  label { display: block; margin: 16px 0; font-size: 14px; }
  input { display: block; width: 100%; box-sizing: border-box; margin-top: 6px; padding: 10px 12px;
          border-radius: 8px; border: 1px solid #2a333f; background: #0d1117; color: inherit; }
  button { width: 100%; padding: 12px; border: 0; border-radius: 8px; cursor: pointer;
           background: #f5a623; color: #1a1206; font-weight: 700; font-size: 15px; }
</style>
</head>
<body>
<main>
  <div class="brand">SUNSET Linux Manager</div>
  <h1>` + title + `</h1>
  ` + bodyHTML + `
</main>
</body>
</html>`
}

var _ = sql.ErrNoRows
