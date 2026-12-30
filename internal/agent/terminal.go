package agent

import (
	"crypto/rand"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
)

const (
	maxTerminalBufferBytes = 256 * 1024
	terminalIdleTimeout    = 10 * time.Minute
	maxTerminalInputBytes  = 64 * 1024
	// 멀티 탭 허용: 계정당 동시 세션 상한 (최소 5탭 보장).
	defaultMaxSessionsPerUser = 8
	defaultMaxSessions        = 50
)

type terminalOptions struct {
	mode string // "mock" | "host"
	// mockCwd는 mock 모드 기준 디렉터리다. 없으면 사용자별 임시 홈 대체
	// 디렉터리를 만든다.
	mockCwd            string
	maxSessions        int // 전체 동시 세션 상한
	maxSessionsPerUser int // 계정당 동시 세션 상한 (멀티 탭)
	idleTimeout        time.Duration
	disablePty         bool // 테스트용: PTY 사용 강제 끄기 (파이프 폴백 검증)
}

type terminalCreateOptions struct {
	cwd  string // 범위 기준 상대경로 ("" = 루트)
	cols *int
	rows *int
}

// terminalSessionInfo는 세션 생성 응답이다.
type terminalSessionInfo struct {
	ID       string `json:"id"`
	Username string `json:"username"`
	Cwd      string `json:"cwd"` // 범위 기준 상대경로. ""는 루트.
}

// terminalSessionDetail은 세션 상세 조회 응답이다.
type terminalSessionDetail struct {
	terminalSessionInfo
	Cols     int  `json:"cols"`
	Rows     int  `json:"rows"`
	Alive    bool `json:"alive"`
	ExitCode *int `json:"exitCode"`
	Pty      bool `json:"pty"` // true면 실제 PTY, false면 파이프 폴백
}

// terminalOutput은 출력 폴링 응답이다.
type terminalOutput struct {
	Data  string `json:"data"`
	Next  int64  `json:"next"`
	Alive bool   `json:"alive"`
	// ExitCode는 종료 전이면 null이다.
	ExitCode *int `json:"exitCode"`
	// DroppedBytes는 버퍼 상한으로 이미 버려져 읽을 수 없는 바이트 수다.
	DroppedBytes int64 `json:"droppedBytes"`
}

type terminalSession struct {
	id       string
	username string
	cwd      string // 범위 기준 상대경로 ("" = 루트)
	cols     int
	rows     int

	cmd      *exec.Cmd
	ptyFile  *os.File // PTY 마스터. nil이면 파이프 폴백.
	stdin    io.WriteCloser
	usesPty  bool
	inputMu  sync.Mutex
	pending  int64 // 파이프 stdin에 아직 쓰지 못한 바이트 수(근사)
	writeSeq chan struct{}

	mu           sync.Mutex
	chunks       [][]byte // 절대 오프셋 기준 청크 배열 버퍼
	bufferBytes  int
	baseOffset   int64
	totalWritten int64
	alive        bool
	exitCode     *int
	idleTimer    *time.Timer
}

// normalizeTerminalCwd는 상대경로 정규화 + 탈출 거부다.
// 절대경로/`..`/NUL은 거부한다.
func normalizeTerminalCwd(cwd string) (string, error) {
	if cwd == "" {
		return "", nil
	}
	if strings.ContainsRune(cwd, '\x00') || filepath.IsAbs(cwd) {
		return "", badRequest("터미널 시작 경로가 올바르지 않습니다.")
	}
	var segments []string
	for _, segment := range strings.Split(strings.ReplaceAll(cwd, "\\", "/"), "/") {
		switch segment {
		case "", ".":
			continue
		case "..":
			return "", badRequest("터미널 시작 경로가 허용 범위를 벗어났습니다.")
		default:
			segments = append(segments, segment)
		}
	}
	return strings.Join(segments, "/"), nil
}

func isWithin(root, target string) bool {
	return target == root || strings.HasPrefix(target, root+string(filepath.Separator))
}

// resolveSessionCwd는 기준 디렉터리(base) 아래 상대경로를 실제 작업
// 디렉터리로 매핑한다.
//   - 없으면 생성한다 (host+root면 대상 사용자 소유로 chown).
//   - realpath 기준으로 심볼릭 링크 탈출을 차단한다.
func resolveSessionCwd(base, relCwd string, ownerUID, ownerGID *int) (string, error) {
	if err := os.MkdirAll(base, 0o755); err != nil {
		return "", err
	}
	realBase, err := filepath.EvalSymlinks(base)
	if err != nil {
		return "", err
	}
	candidate := realBase
	if relCwd != "" {
		candidate = filepath.Join(realBase, filepath.FromSlash(relCwd))
	}
	if !isWithin(realBase, filepath.Clean(candidate)) {
		return "", badRequest("터미널 시작 경로가 허용 범위를 벗어났습니다.")
	}
	existing := candidate
	var rest []string
	for {
		if _, err := os.Lstat(existing); err == nil {
			break
		}
		rest = append([]string{filepath.Base(existing)}, rest...)
		parent := filepath.Dir(existing)
		if parent == existing {
			break
		}
		existing = parent
	}
	realExisting, err := filepath.EvalSymlinks(existing)
	if err != nil {
		return "", err
	}
	if !isWithin(realBase, realExisting) {
		return "", badRequest("터미널 시작 경로가 허용 범위를 벗어났습니다.")
	}
	target := realExisting
	if len(rest) > 0 {
		target = filepath.Join(append([]string{realExisting}, rest...)...)
	}
	if !isWithin(realBase, target) {
		return "", badRequest("터미널 시작 경로가 허용 범위를 벗어났습니다.")
	}
	if info, err := os.Stat(target); err == nil && !info.IsDir() {
		return "", badRequest("터미널 시작 경로가 디렉터리가 아닙니다.")
	}
	if err := os.MkdirAll(target, 0o755); err != nil {
		return "", err
	}
	if ownerUID != nil && ownerGID != nil {
		// chown 실패는 치명적이지 않다. 셸은 uid 강등 상태로 뜨고
		// 접근 불가면 셸이 알린다.
		_ = os.Chown(target, *ownerUID, *ownerGID)
	}
	realTarget, err := filepath.EvalSymlinks(target)
	if err != nil {
		return "", err
	}
	if !isWithin(realBase, realTarget) {
		return "", badRequest("터미널 시작 경로가 허용 범위를 벗어났습니다.")
	}
	return realTarget, nil
}

// incompleteUTF8Tail은 버퍼 끝의 불완전한 UTF-8 시퀀스 바이트 수다
// (다음 청크와 합쳐 디코딩하기 위해 보류).
func incompleteUTF8Tail(buf []byte) int {
	maxBack := len(buf)
	if maxBack > 3 {
		maxBack = 3
	}
	for back := 1; back <= maxBack; back++ {
		b := buf[len(buf)-back]
		if b&0x80 == 0 {
			return 0
		}
		if b&0xc0 == 0xc0 {
			needed := 4
			switch {
			case b&0xe0 == 0xc0:
				needed = 2
			case b&0xf0 == 0xe0:
				needed = 3
			}
			if back < needed {
				return back
			}
			return 0
		}
	}
	return 0
}

func newSessionID() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	raw[6] = (raw[6] & 0x0f) | 0x40 // version 4
	raw[8] = (raw[8] & 0x3f) | 0x80 // variant
	return fmt.Sprintf("%x-%x-%x-%x-%x", raw[0:4], raw[4:6], raw[6:8], raw[8:10], raw[10:16]), nil
}

// terminalManager는 웹 터미널 세션 관리자다. 실제 PTY(creack/pty)로 열고,
// PTY를 열 수 없으면 파이프 셸로 폴백한다.
//   - 인자 배열 + 셸 미경유, 환경변수 화이트리스트
//   - host 모드에서 에이전트가 root면 해당 사용자의 uid/gid로 강등 실행한다.
//   - 본인 Linux 계정 셸만 사용한다(서버가 linux_username으로만 세션을 만든다).
//   - 출력 버퍼 상한 256KB, 유휴 타임아웃, 전체/계정당 동시 세션 상한.
type terminalManager struct {
	mu       sync.Mutex
	sessions map[string]*terminalSession
	options  terminalOptions
}

func newTerminalManager(options terminalOptions) *terminalManager {
	if options.maxSessions == 0 {
		options.maxSessions = defaultMaxSessions
	}
	if options.maxSessionsPerUser == 0 {
		options.maxSessionsPerUser = defaultMaxSessionsPerUser
	}
	if options.idleTimeout == 0 {
		options.idleTimeout = terminalIdleTimeout
	}
	return &terminalManager{sessions: map[string]*terminalSession{}, options: options}
}

// usesPty는 PTY 사용 가능 여부다. Go판은 PTY가 정적 바이너리에 내장되므로
// disablePty(테스트 전용)가 아니면 항상 true다.
func (m *terminalManager) usesPty() bool { return !m.options.disablePty }

func (m *terminalManager) activeCountLocked() int {
	count := 0
	for _, s := range m.sessions {
		s.mu.Lock()
		if s.alive {
			count++
		}
		s.mu.Unlock()
	}
	return count
}

func (m *terminalManager) activeCountForLocked(username string) int {
	count := 0
	for _, s := range m.sessions {
		if s.username != username {
			continue
		}
		s.mu.Lock()
		if s.alive {
			count++
		}
		s.mu.Unlock()
	}
	return count
}

func (m *terminalManager) create(user *terminalUserInfo, createOptions terminalCreateOptions) (terminalSessionInfo, error) {
	m.mu.Lock()
	active := m.activeCountLocked()
	activeFor := m.activeCountForLocked(user.Username)
	m.mu.Unlock()
	if active >= m.options.maxSessions {
		return terminalSessionInfo{}, newAgentError(429, "TOO_MANY_SESSIONS",
			"동시 터미널 세션 상한에 도달했습니다.")
	}
	if activeFor >= m.options.maxSessionsPerUser {
		return terminalSessionInfo{}, newAgentError(429, "TOO_MANY_SESSIONS",
			"계정당 동시 터미널 세션 상한(%d개)에 도달했습니다. 사용하지 않는 탭을 종료해 주세요.",
			m.options.maxSessionsPerUser)
	}
	if !isAllowedShell(user.Shell) || user.Shell == "/usr/sbin/nologin" || user.Shell == "/bin/false" {
		return terminalSessionInfo{}, badRequest("이 계정은 로그인 셸이 없어 터미널을 사용할 수 없습니다.")
	}
	shellPath := user.Shell
	if m.options.mode == "mock" && user.Shell == "/bin/bash" {
		if _, err := os.Stat("/bin/bash"); err != nil {
			shellPath = "/bin/sh"
		}
	}

	relCwd, err := normalizeTerminalCwd(createOptions.cwd)
	if err != nil {
		return terminalSessionInfo{}, err
	}
	cols, rows := clampTerminalSize(createOptions.cols, createOptions.rows)
	isRootAgent := m.options.mode == "host" && os.Getuid() == 0 &&
		user.UID != nil && user.GID != nil

	if m.options.mode == "host" && os.Getuid() != 0 {
		// host 모드 에이전트는 root여야 사용자 uid로 강등할 수 있다.
		return terminalSessionInfo{}, forbidden("host 모드 에이전트는 root로 실행되어야 합니다.")
	}

	var cwd, home string
	if m.options.mode == "mock" {
		// mock 격리: 사용자별 전용 디렉터리(0700)를 홈으로 쓴다.
		// 공용 cwd를 공유하면 다른 사용자의 파일과 서버 데이터에 닿을 수 있다.
		var base string
		if m.options.mockCwd != "" {
			base = filepath.Join(m.options.mockCwd, user.Username)
		} else {
			base = filepath.Join(os.TempDir(), "slm-home-"+user.Username)
		}
		if err := os.MkdirAll(base, 0o700); err != nil {
			return terminalSessionInfo{}, err
		}
		_ = os.Chmod(base, 0o700) // 권한 설정 실패는 치명적이지 않다.
		cwd, err = resolveSessionCwd(base, relCwd, nil, nil)
		if err != nil {
			return terminalSessionInfo{}, err
		}
		home, err = filepath.EvalSymlinks(base)
		if err != nil {
			return terminalSessionInfo{}, err
		}
	} else {
		base := user.Home
		if _, err := os.Stat(base); err != nil {
			base = filepath.Join(os.TempDir(), "slm-home-"+user.Username)
		}
		var ownerUID, ownerGID *int
		if isRootAgent {
			ownerUID, ownerGID = user.UID, user.GID
		}
		cwd, err = resolveSessionCwd(base, relCwd, ownerUID, ownerGID)
		if err != nil {
			return terminalSessionInfo{}, err
		}
		home = user.Home
	}

	// 환경변수 화이트리스트: 에이전트 프로세스의 비밀값(토큰 등)은 상속하지 않는다.
	env := []string{
		"TERM=xterm-256color",
		"COLORTERM=truecolor",
		"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		"HOME=" + home,
		"USER=" + user.Username,
		"LOGNAME=" + user.Username,
		"SHELL=" + shellPath,
		"LANG=C.UTF-8",
	}
	if m.options.mode == "mock" {
		userTmp := filepath.Join(home, ".tmp")
		if err := os.MkdirAll(userTmp, 0o700); err != nil {
			return terminalSessionInfo{}, err
		}
		env = append(env, "TMPDIR="+userTmp)
	}

	// host+root: setpriv으로 uid/gid/보조 그룹을 정확히 대상 사용자로 맞춘다.
	// 자식 프로세스 uid/gid 옵션만으로는 에이전트(root)의 보조 그룹이
	// 자식에 남을 수 있어 --clear-groups/--groups로 명시 제거한다.
	command := shellPath
	commandArgs := []string{"-i"}
	if isRootAgent {
		var setprivPath string
		for _, candidate := range []string{"/usr/bin/setpriv", "/bin/setpriv"} {
			if _, err := os.Stat(candidate); err == nil {
				setprivPath = candidate
				break
			}
		}
		if setprivPath == "" {
			return terminalSessionInfo{}, newAgentError(500, "TERMINAL_START_FAILED",
				"setpriv를 찾을 수 없어 안전하게 터미널을 시작할 수 없습니다.")
		}
		var groupArg string
		if len(user.GroupIDs) > 0 {
			ids := make([]string, 0, len(user.GroupIDs))
			for _, gid := range dedupeInts(user.GroupIDs) {
				ids = append(ids, strconv.Itoa(gid))
			}
			groupArg = "--groups=" + strings.Join(ids, ",")
		} else {
			groupArg = "--clear-groups"
		}
		command = setprivPath
		commandArgs = []string{
			fmt.Sprintf("--reuid=%d", *user.UID),
			fmt.Sprintf("--regid=%d", *user.GID),
			groupArg,
			"--no-new-privs",
			"--",
			shellPath,
			"-i",
		}
	}

	id, err := newSessionID()
	if err != nil {
		return terminalSessionInfo{}, err
	}
	session := &terminalSession{
		id: id, username: user.Username, cwd: relCwd,
		cols: cols, rows: rows, alive: true,
		writeSeq: make(chan struct{}, 1),
	}
	session.writeSeq <- struct{}{}

	cmd := exec.Command(command, commandArgs...)
	cmd.Dir = cwd
	cmd.Env = env
	session.cmd = cmd

	if !m.options.disablePty {
		ptyFile, err := pty.StartWithSize(cmd, &pty.Winsize{
			Rows: uint16(rows), Cols: uint16(cols),
		})
		if err != nil {
			return terminalSessionInfo{}, newAgentError(500, "TERMINAL_START_FAILED",
				"터미널을 시작할 수 없습니다: %s", err.Error())
		}
		session.ptyFile = ptyFile
		session.stdin = ptyFile
		session.usesPty = true
		go m.pumpOutput(session, ptyFile)
	} else {
		// 파이프 폴백: PTY가 없어 stty size/작업 제어/전화면 앱은 동작하지 않는다.
		// resize는 크기 기록 + SIGWINCH 통지까지만 가능하다(한계).
		cmd.Env = append(append([]string{}, env...),
			"COLUMNS="+strconv.Itoa(cols), "LINES="+strconv.Itoa(rows))
		stdin, err := cmd.StdinPipe()
		if err != nil {
			return terminalSessionInfo{}, newAgentError(500, "TERMINAL_START_FAILED",
				"터미널을 시작할 수 없습니다: %s", err.Error())
		}
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			return terminalSessionInfo{}, newAgentError(500, "TERMINAL_START_FAILED",
				"터미널을 시작할 수 없습니다: %s", err.Error())
		}
		stderr, err := cmd.StderrPipe()
		if err != nil {
			return terminalSessionInfo{}, newAgentError(500, "TERMINAL_START_FAILED",
				"터미널을 시작할 수 없습니다: %s", err.Error())
		}
		session.stdin = stdin
		if err := cmd.Start(); err != nil {
			session.appendOutput([]byte(fmt.Sprintf("\r\n[터미널 시작 실패: %s]\r\n", err.Error())))
			session.mu.Lock()
			session.alive = false
			session.mu.Unlock()
			m.register(session)
			return terminalSessionInfo{ID: id, Username: user.Username, Cwd: relCwd}, nil
		}
		go m.pumpOutput(session, stdout)
		go m.pumpOutput(session, stderr)
	}
	go m.waitExit(session)
	m.register(session)
	return terminalSessionInfo{ID: id, Username: user.Username, Cwd: relCwd}, nil
}

func (m *terminalManager) register(session *terminalSession) {
	session.mu.Lock()
	session.idleTimer = time.AfterFunc(m.options.idleTimeout, func() { m.close(session.id) })
	session.mu.Unlock()
	m.mu.Lock()
	m.sessions[session.id] = session
	m.mu.Unlock()
}

// pumpOutput은 자식 출력을 세션 버퍼에 쌓는다.
func (m *terminalManager) pumpOutput(session *terminalSession, reader io.Reader) {
	buf := make([]byte, 32*1024)
	for {
		n, err := reader.Read(buf)
		if n > 0 {
			chunk := make([]byte, n)
			copy(chunk, buf[:n])
			session.appendOutput(chunk)
			m.touch(session)
		}
		if err != nil {
			return
		}
	}
}

func (s *terminalSession) appendOutput(chunk []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.totalWritten += int64(len(chunk))
	s.chunks = append(s.chunks, chunk)
	s.bufferBytes += len(chunk)
	for s.bufferBytes > maxTerminalBufferBytes && len(s.chunks) > 0 {
		drop := s.bufferBytes - maxTerminalBufferBytes
		first := s.chunks[0]
		if len(first) <= drop {
			s.chunks = s.chunks[1:]
			s.bufferBytes -= len(first)
			s.baseOffset += int64(len(first))
		} else {
			s.chunks[0] = first[drop:]
			s.bufferBytes -= drop
			s.baseOffset += int64(drop)
		}
	}
}

// waitExit는 자식 종료를 기록한다. 종료된 세션은 60초 뒤 제거된다.
func (m *terminalManager) waitExit(session *terminalSession) {
	err := session.cmd.Wait()
	var code *int
	if session.cmd.ProcessState != nil {
		exitCode := session.cmd.ProcessState.ExitCode()
		if exitCode >= 0 {
			code = &exitCode
		}
	} else if err == nil {
		zero := 0
		code = &zero
	}
	session.mu.Lock()
	wasAlive := session.alive
	session.alive = false
	if wasAlive {
		session.exitCode = code
	}
	if session.idleTimer != nil {
		session.idleTimer.Stop()
	}
	session.mu.Unlock()
	if session.ptyFile != nil {
		_ = session.ptyFile.Close()
	}
	time.AfterFunc(60*time.Second, func() {
		m.mu.Lock()
		delete(m.sessions, session.id)
		m.mu.Unlock()
	})
}

func (m *terminalManager) touch(session *terminalSession) {
	session.mu.Lock()
	defer session.mu.Unlock()
	if session.idleTimer != nil {
		session.idleTimer.Stop()
	}
	session.idleTimer = time.AfterFunc(m.options.idleTimeout, func() { m.close(session.id) })
}

func (m *terminalManager) get(id string) (*terminalSession, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	session, ok := m.sessions[id]
	if !ok {
		return nil, notFound("터미널 세션을 찾을 수 없습니다.")
	}
	return session, nil
}

func (m *terminalManager) info(id string) (terminalSessionDetail, error) {
	session, err := m.get(id)
	if err != nil {
		return terminalSessionDetail{}, err
	}
	session.mu.Lock()
	defer session.mu.Unlock()
	return terminalSessionDetail{
		terminalSessionInfo: terminalSessionInfo{
			ID: session.id, Username: session.username, Cwd: session.cwd,
		},
		Cols: session.cols, Rows: session.rows,
		Alive: session.alive, ExitCode: session.exitCode, Pty: session.usesPty,
	}, nil
}

func (m *terminalManager) input(id, data string) error {
	session, err := m.get(id)
	if err != nil {
		return err
	}
	session.mu.Lock()
	alive := session.alive
	session.mu.Unlock()
	if !alive {
		return badRequest("이미 종료된 터미널 세션입니다.")
	}
	if len(data) > maxTerminalInputBytes {
		return badRequest("입력 크기가 상한을 초과했습니다.")
	}
	session.inputMu.Lock()
	pending := session.pending
	session.inputMu.Unlock()
	if !session.usesPty && pending > maxTerminalInputBytes*4 {
		return newAgentError(429, "TOO_MANY_SESSIONS",
			"터미널 입력이 너무 빠릅니다. 잠시 후 다시 시도해 주세요.")
	}
	m.touch(session)
	// 입력 순서를 보장하면서 블로킹 쓰기가 HTTP 핸들러를 붙잡지 않게 한다.
	session.inputMu.Lock()
	session.pending += int64(len(data))
	session.inputMu.Unlock()
	go func() {
		<-session.writeSeq
		defer func() { session.writeSeq <- struct{}{} }()
		_, _ = io.WriteString(session.stdin, data)
		session.inputMu.Lock()
		session.pending -= int64(len(data))
		session.inputMu.Unlock()
	}()
	return nil
}

func (m *terminalManager) resize(id string, colsInput, rowsInput *int) (int, int, error) {
	session, err := m.get(id)
	if err != nil {
		return 0, 0, err
	}
	cols, rows := clampTerminalSize(colsInput, rowsInput)
	session.mu.Lock()
	session.cols = cols
	session.rows = rows
	alive := session.alive
	session.mu.Unlock()
	m.touch(session)
	if alive {
		if session.ptyFile != nil {
			// 종료 직후 경합이면 무시한다.
			_ = pty.Setsize(session.ptyFile, &pty.Winsize{
				Rows: uint16(rows), Cols: uint16(cols),
			})
		} else if session.cmd.Process != nil {
			_ = session.cmd.Process.Signal(syscall.SIGWINCH)
		}
	}
	return cols, rows, nil
}

func (m *terminalManager) output(id string, since int64) (terminalOutput, error) {
	session, err := m.get(id)
	if err != nil {
		return terminalOutput{}, err
	}
	session.mu.Lock()
	defer session.mu.Unlock()
	start := since
	if session.baseOffset > start {
		start = session.baseOffset
	}
	droppedBytes := session.baseOffset - since
	if droppedBytes < 0 {
		droppedBytes = 0
	}
	var slice []byte
	chunkStart := session.baseOffset
	for _, chunk := range session.chunks {
		chunkEnd := chunkStart + int64(len(chunk))
		if chunkEnd > start {
			offset := start - chunkStart
			if offset < 0 {
				offset = 0
			}
			slice = append(slice, chunk[offset:]...)
		}
		chunkStart = chunkEnd
	}
	var holdBack int
	if session.alive {
		holdBack = incompleteUTF8Tail(slice)
		if holdBack > 0 {
			slice = slice[:len(slice)-holdBack]
		}
	}
	return terminalOutput{
		Data:         string(slice),
		Next:         session.totalWritten - int64(holdBack),
		Alive:        session.alive,
		ExitCode:     session.exitCode,
		DroppedBytes: droppedBytes,
	}, nil
}

func (m *terminalManager) close(id string) {
	m.mu.Lock()
	session, ok := m.sessions[id]
	if ok {
		delete(m.sessions, id)
	}
	m.mu.Unlock()
	if !ok {
		return
	}
	session.mu.Lock()
	if session.idleTimer != nil {
		session.idleTimer.Stop()
	}
	alive := session.alive
	session.alive = false
	session.mu.Unlock()
	if alive && session.cmd.Process != nil {
		proc := session.cmd.Process
		_ = proc.Signal(syscall.SIGTERM)
		time.AfterFunc(2*time.Second, func() {
			// 이미 종료된 경우 무시된다.
			_ = proc.Signal(syscall.SIGKILL)
		})
	}
}

func (m *terminalManager) closeAll() {
	for {
		m.mu.Lock()
		var id string
		for key := range m.sessions {
			id = key
			break
		}
		m.mu.Unlock()
		if id == "" {
			return
		}
		m.close(id)
	}
}
