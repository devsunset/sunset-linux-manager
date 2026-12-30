package agent

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

type passwdEntry struct {
	username string
	uid      int
	gid      int
	home     string
	shell    string
}

type groupEntry struct {
	name    string
	gid     int
	members []string
}

func parsePasswd(content string) []passwdEntry {
	var entries []passwdEntry
	for _, line := range strings.Split(content, "\n") {
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		parts := strings.Split(line, ":")
		if len(parts) < 7 {
			continue
		}
		uid, errUID := strconv.Atoi(parts[2])
		gid, errGID := strconv.Atoi(parts[3])
		if errUID != nil || errGID != nil {
			continue
		}
		entries = append(entries, passwdEntry{
			username: parts[0], uid: uid, gid: gid, home: parts[5], shell: parts[6],
		})
	}
	return entries
}

func parseGroup(content string) []groupEntry {
	var entries []groupEntry
	for _, line := range strings.Split(content, "\n") {
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		parts := strings.Split(line, ":")
		if len(parts) < 4 {
			continue
		}
		gid, err := strconv.Atoi(parts[2])
		if err != nil {
			continue
		}
		members := []string{}
		if parts[3] != "" {
			for _, member := range strings.Split(parts[3], ",") {
				if member != "" {
					members = append(members, member)
				}
			}
		}
		entries = append(entries, groupEntry{name: parts[0], gid: gid, members: members})
	}
	return entries
}

// lockedUsers는 /etc/shadow를 읽을 수 있을 때만 잠금 여부를 안다.
// 못 읽으면 빈 집합(false)으로 둔다.
func lockedUsers() map[string]bool {
	locked := map[string]bool{}
	content, err := os.ReadFile("/etc/shadow")
	if err != nil {
		return locked
	}
	for _, line := range strings.Split(string(content), "\n") {
		parts := strings.SplitN(line, ":", 3)
		if len(parts) >= 2 && parts[0] != "" && parts[1] != "" &&
			(strings.HasPrefix(parts[1], "!") || strings.HasPrefix(parts[1], "*")) {
			locked[parts[0]] = true
		}
	}
	return locked
}

// commandPaths는 실행 허용 명령과 절대경로 후보다. PATH 검색에 의존하지 않고
// 허용목록에 있는 명령만 절대경로로 실행한다.
var commandPaths = map[string][]string{
	"useradd":    {"/usr/sbin/useradd", "/sbin/useradd"},
	"usermod":    {"/usr/sbin/usermod", "/sbin/usermod"},
	"userdel":    {"/usr/sbin/userdel", "/sbin/userdel"},
	"chpasswd":   {"/usr/sbin/chpasswd", "/sbin/chpasswd"},
	"groupadd":   {"/usr/sbin/groupadd", "/sbin/groupadd"},
	"groupdel":   {"/usr/sbin/groupdel", "/sbin/groupdel"},
	"gpasswd":    {"/usr/bin/gpasswd", "/bin/gpasswd"},
	"systemctl":  {"/usr/bin/systemctl", "/bin/systemctl"},
	"journalctl": {"/usr/bin/journalctl", "/bin/journalctl"},
}

func resolveCommandPath(command string) (string, error) {
	candidates, ok := commandPaths[command]
	if !ok {
		return "", newAgentError(500, "COMMAND_NOT_ALLOWED", "허용되지 않은 명령입니다: %s", command)
	}
	for _, candidate := range candidates {
		if _, err := os.Stat(candidate); err == nil {
			return candidate, nil
		}
	}
	return "", newAgentError(500, "COMMAND_FAILED", "명령을 찾을 수 없습니다: %s", command)
}

const maxCommandOutputBytes = 4 * 1024 * 1024

type runOptions struct {
	timeoutMs      int
	maxOutputBytes int
}

// cappedBuffer는 상한을 넘는 출력을 버리고 초과 여부를 기록한다.
type cappedBuffer struct {
	buf      bytes.Buffer
	limit    int
	overflow bool
	onOver   func()
}

func (c *cappedBuffer) Write(p []byte) (int, error) {
	if c.buf.Len()+len(p) > c.limit {
		if !c.overflow {
			c.overflow = true
			if c.onOver != nil {
				c.onOver()
			}
		}
		return len(p), nil
	}
	return c.buf.Write(p)
}

// runCommand는 외부 명령 실행의 유일한 통로다.
//   - 셸을 거치지 않고 인자 배열만 사용한다. 셸 문자열 조립은 존재하지 않는다.
//   - 허용목록 명령을 절대경로로만 실행하고, 환경변수는 최소로 정리한다.
//   - 출력 상한을 넘으면 죽인다. 비밀번호 등 민감값은 stdin으로만 전달한다.
func runCommand(command string, args []string, stdinData *string, options runOptions) (string, string, error) {
	commandPath, err := resolveCommandPath(command)
	if err != nil {
		return "", "", err
	}
	maxOutput := options.maxOutputBytes
	if maxOutput == 0 {
		maxOutput = maxCommandOutputBytes
	}
	timeout := time.Duration(options.timeoutMs) * time.Millisecond
	if timeout == 0 {
		timeout = 15 * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, commandPath, args...)
	cmd.Env = []string{
		"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		"LANG=C.UTF-8",
		"LC_ALL=C.UTF-8",
	}
	if stdinData != nil {
		cmd.Stdin = strings.NewReader(*stdinData)
	}
	stdout := &cappedBuffer{limit: maxOutput, onOver: func() { cancel() }}
	stderr := &cappedBuffer{limit: maxOutput, onOver: func() { cancel() }}
	cmd.Stdout = stdout
	cmd.Stderr = stderr

	runErr := cmd.Run()
	if stdout.overflow || stderr.overflow {
		return "", "", newAgentError(500, "COMMAND_FAILED", "%s 출력이 상한을 초과했습니다.", command)
	}
	if runErr == nil {
		return stdout.buf.String(), stderr.buf.String(), nil
	}
	var exitErr *exec.ExitError
	if errors.As(runErr, &exitErr) {
		detail := strings.TrimSpace(stderr.buf.String())
		lines := strings.Split(detail, "\n")
		if len(lines) > 2 {
			lines = lines[len(lines)-2:]
		}
		detail = strings.Join(lines, " ")
		if len(detail) > 300 {
			detail = detail[:300]
		}
		message := fmt.Sprintf("%s 실패 (종료 코드 %d)", command, exitErr.ExitCode())
		if detail != "" {
			message += ": " + detail
		}
		return "", "", newAgentError(400, "COMMAND_FAILED", "%s", message)
	}
	return "", "", newAgentError(500, "COMMAND_FAILED", "명령 실행 실패: %s (%s)", command, runErr.Error())
}

func assertPasswordPolicy(password string) error {
	if problem := validatePassword(password); problem != "" {
		return badRequest("%s", problem)
	}
	return nil
}

// protectedUnits는 중지하면 시스템이 망가지는 핵심 유닛이다.
// start는 허용하고 stop/restart만 막는다.
var protectedUnits = map[string]bool{
	"systemd-journald.service": true,
	"systemd-logind.service":   true,
	"systemd-udevd.service":    true,
	"dbus.service":             true,
	"systemd-networkd.service": true,
	"systemd-resolved.service": true,
	"init.scope":               true,
	"-.mount":                  true,
}

// hostBackend는 host 모드다: 실제 리눅스 계정을 관리한다. 에이전트는
// 호스트에서 root로 실행되는 것을 전제한다. 조회는 /etc/passwd·/etc/group
// 파싱, 변경은 허용목록 명령을 인자 배열로만 실행한다.
type hostBackend struct {
	mu            sync.Mutex
	processSample *processSample
}

type processSample struct {
	at      time.Time
	jiffies map[int]int64
}

func newHostBackend() *hostBackend { return &hostBackend{} }

func (h *hostBackend) Mode() string { return "host" }

func (h *hostBackend) passwd() ([]passwdEntry, error) {
	content, err := os.ReadFile("/etc/passwd")
	if err != nil {
		return nil, err
	}
	return parsePasswd(string(content)), nil
}

func (h *hostBackend) groups() ([]groupEntry, error) {
	content, err := os.ReadFile("/etc/group")
	if err != nil {
		return nil, err
	}
	return parseGroup(string(content)), nil
}

func (h *hostBackend) toUser(entry passwdEntry, groups []groupEntry, locked map[string]bool) LinuxUser {
	var memberOf []string
	for _, g := range groups {
		if g.gid == entry.gid || containsString(g.members, entry.username) {
			memberOf = append(memberOf, g.name)
		}
	}
	memberOf = dedupeStrings(memberOf)
	if memberOf == nil {
		memberOf = []string{}
	}
	return LinuxUser{
		Username: entry.username, UID: entry.uid, GID: entry.gid,
		Home: entry.home, Shell: entry.shell, Groups: memberOf,
		Locked: locked[entry.username],
	}
}

func (h *hostBackend) findEntry(name string) (passwdEntry, error) {
	entries, err := h.passwd()
	if err != nil {
		return passwdEntry{}, err
	}
	for _, entry := range entries {
		if entry.username == name {
			return entry, nil
		}
	}
	return passwdEntry{}, notFound("리눅스 사용자 '%s'을(를) 찾을 수 없습니다.", name)
}

// assertManageable: 시스템 계정(uid<1000 또는 >=65534, 예약 이름)은
// 어떤 변경도 거부한다.
func (h *hostBackend) assertManageable(name string) (passwdEntry, error) {
	entry, err := h.findEntry(name)
	if err != nil {
		return passwdEntry{}, err
	}
	if entry.uid < 1000 || entry.uid >= 65534 || isReservedName(name) {
		return passwdEntry{}, forbidden("시스템 계정은 관리 대상이 아닙니다.")
	}
	return entry, nil
}

func (h *hostBackend) assertGroupsExist(groupNames []string) error {
	groups, err := h.groups()
	if err != nil {
		return err
	}
	known := make(map[string]bool, len(groups))
	for _, g := range groups {
		known[g.name] = true
	}
	for _, groupName := range groupNames {
		if !known[groupName] {
			return badRequest("존재하지 않는 그룹입니다: %s", groupName)
		}
	}
	return nil
}

func (h *hostBackend) ListUsers() ([]LinuxUser, error) {
	entries, err := h.passwd()
	if err != nil {
		return nil, err
	}
	groups, err := h.groups()
	if err != nil {
		return nil, err
	}
	locked := lockedUsers()
	users := []LinuxUser{}
	for _, entry := range entries {
		if entry.uid >= 1000 && entry.uid < 65534 {
			users = append(users, h.toUser(entry, groups, locked))
		}
	}
	sort.Slice(users, func(i, j int) bool { return users[i].UID < users[j].UID })
	return users, nil
}

func (h *hostBackend) CreateUser(input createUserInput) (LinuxUser, error) {
	// 부분 적용 방지: 실행 전에 전부 검증한다.
	if input.Password != nil {
		if err := assertPasswordPolicy(*input.Password); err != nil {
			return LinuxUser{}, err
		}
	}
	entries, err := h.passwd()
	if err != nil {
		return LinuxUser{}, err
	}
	for _, entry := range entries {
		if entry.username == input.Username {
			return LinuxUser{}, conflict("이미 존재하는 사용자입니다: %s", input.Username)
		}
	}
	if err := h.assertGroupsExist(input.Groups); err != nil {
		return LinuxUser{}, err
	}
	args := []string{"-m", "-d", homeDirFor(input.Username), "-s", input.Shell}
	if len(input.Groups) > 0 {
		args = append(args, "-G", strings.Join(input.Groups, ","))
	}
	args = append(args, input.Username)
	if _, _, err := runCommand("useradd", args, nil, runOptions{}); err != nil {
		return LinuxUser{}, err
	}
	if input.Password != nil && *input.Password != "" {
		if err := h.SetPassword(input.Username, *input.Password); err != nil {
			// 비밀번호 설정 실패 시 방금 만든 계정을 되돌린다.
			_, _, _ = runCommand("userdel", []string{"-r", input.Username}, nil, runOptions{})
			return LinuxUser{}, err
		}
	}
	entry, err := h.findEntry(input.Username)
	if err != nil {
		return LinuxUser{}, err
	}
	groups, err := h.groups()
	if err != nil {
		return LinuxUser{}, err
	}
	return h.toUser(entry, groups, lockedUsers()), nil
}

func (h *hostBackend) PatchUser(name string, patch patchUserInput) (LinuxUser, error) {
	if _, err := h.assertManageable(name); err != nil {
		return LinuxUser{}, err
	}
	// 검증 선행: 그룹이 없으면 셸 변경 같은 앞 단계도 적용하지 않는다.
	if patch.Groups != nil {
		if err := h.assertGroupsExist(patch.Groups); err != nil {
			return LinuxUser{}, err
		}
	}
	if patch.Shell != nil {
		if _, _, err := runCommand("usermod", []string{"-s", *patch.Shell, name}, nil, runOptions{}); err != nil {
			return LinuxUser{}, err
		}
	}
	if patch.Groups != nil {
		// 개인 기본 그룹은 보조 그룹 목록에서 제외한다(usermod -G는 보조 그룹만 바꾼다).
		var supplementary []string
		for _, g := range patch.Groups {
			if g != name {
				supplementary = append(supplementary, g)
			}
		}
		if _, _, err := runCommand("usermod",
			[]string{"-G", strings.Join(supplementary, ","), name}, nil, runOptions{}); err != nil {
			return LinuxUser{}, err
		}
	}
	if patch.Locked != nil {
		flag := "-U"
		if *patch.Locked {
			flag = "-L"
		}
		if _, _, err := runCommand("usermod", []string{flag, name}, nil, runOptions{}); err != nil {
			return LinuxUser{}, err
		}
	}
	entry, err := h.findEntry(name)
	if err != nil {
		return LinuxUser{}, err
	}
	groups, err := h.groups()
	if err != nil {
		return LinuxUser{}, err
	}
	return h.toUser(entry, groups, lockedUsers()), nil
}

func (h *hostBackend) DeleteUser(name string, removeHome bool) error {
	if _, err := h.assertManageable(name); err != nil {
		return err
	}
	args := []string{name}
	if removeHome {
		args = []string{"-r", name}
	}
	_, _, err := runCommand("userdel", args, nil, runOptions{})
	return err
}

func (h *hostBackend) SetPassword(name, password string) error {
	// 개행 주입 차단: chpasswd stdin에 두 줄이 들어가 root 비밀번호를
	// 바꾸는 것을 막는다.
	if err := assertPasswordPolicy(password); err != nil {
		return err
	}
	if _, err := h.assertManageable(name); err != nil {
		return err
	}
	// 비밀번호는 argv가 아닌 stdin으로만 전달한다(프로세스 목록/로그 노출 방지).
	stdin := name + ":" + password + "\n"
	_, _, err := runCommand("chpasswd", []string{}, &stdin, runOptions{})
	return err
}

func (h *hostBackend) ListGroups() ([]LinuxGroup, error) {
	users, err := h.passwd()
	if err != nil {
		return nil, err
	}
	groups, err := h.groups()
	if err != nil {
		return nil, err
	}
	out := []LinuxGroup{}
	for _, g := range groups {
		var members []string
		for _, u := range users {
			if u.gid == g.gid {
				members = append(members, u.username)
			}
		}
		members = dedupeStrings(append(members, g.members...))
		if members == nil {
			members = []string{}
		}
		out = append(out, LinuxGroup{Name: g.name, GID: g.gid, Members: members})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].GID < out[j].GID })
	return out, nil
}

func (h *hostBackend) CreateGroup(name string) (LinuxGroup, error) {
	groups, err := h.groups()
	if err != nil {
		return LinuxGroup{}, err
	}
	for _, g := range groups {
		if g.name == name {
			return LinuxGroup{}, conflict("이미 존재하는 그룹입니다: %s", name)
		}
	}
	if _, _, err := runCommand("groupadd", []string{name}, nil, runOptions{}); err != nil {
		return LinuxGroup{}, err
	}
	all, err := h.ListGroups()
	if err != nil {
		return LinuxGroup{}, err
	}
	for _, g := range all {
		if g.Name == name {
			return g, nil
		}
	}
	return LinuxGroup{}, newAgentError(500, "COMMAND_FAILED", "그룹 생성 결과를 확인할 수 없습니다.")
}

func (h *hostBackend) DeleteGroup(name string) error {
	groups, err := h.groups()
	if err != nil {
		return err
	}
	var found *groupEntry
	for i := range groups {
		if groups[i].name == name {
			found = &groups[i]
			break
		}
	}
	if found == nil {
		return notFound("그룹 '%s'을(를) 찾을 수 없습니다.", name)
	}
	if found.gid < 1000 || isReservedName(name) {
		return forbidden("시스템 그룹은 삭제할 수 없습니다.")
	}
	_, _, err = runCommand("groupdel", []string{name}, nil, runOptions{})
	return err
}

func (h *hostBackend) AddMember(groupName, username string) (LinuxGroup, error) {
	return h.changeMember(groupName, username, "-a")
}

func (h *hostBackend) RemoveMember(groupName, username string) (LinuxGroup, error) {
	return h.changeMember(groupName, username, "-d")
}

func (h *hostBackend) changeMember(groupName, username, flag string) (LinuxGroup, error) {
	groups, err := h.groups()
	if err != nil {
		return LinuxGroup{}, err
	}
	exists := false
	for _, g := range groups {
		if g.name == groupName {
			exists = true
			break
		}
	}
	if !exists {
		return LinuxGroup{}, notFound("그룹 '%s'을(를) 찾을 수 없습니다.", groupName)
	}
	if _, err := h.assertManageable(username); err != nil {
		return LinuxGroup{}, err
	}
	if _, _, err := runCommand("gpasswd", []string{flag, username, groupName}, nil, runOptions{}); err != nil {
		return LinuxGroup{}, err
	}
	all, err := h.ListGroups()
	if err != nil {
		return LinuxGroup{}, err
	}
	for _, g := range all {
		if g.Name == groupName {
			return g, nil
		}
	}
	return LinuxGroup{}, notFound("그룹 '%s'을(를) 찾을 수 없습니다.", groupName)
}

func (h *hostBackend) TerminalUser(username string) (*terminalUserInfo, error) {
	entries, err := h.passwd()
	if err != nil {
		return nil, err
	}
	var entry *passwdEntry
	for i := range entries {
		if entries[i].username == username {
			entry = &entries[i]
			break
		}
	}
	if entry == nil {
		return nil, nil
	}
	// 시스템/잠긴 계정은 터미널 대상이 아니다(root 포함).
	if entry.uid < 1000 || entry.uid >= 65534 || isReservedName(username) {
		return nil, forbidden("시스템 계정으로는 터미널을 열 수 없습니다.")
	}
	if lockedUsers()[username] {
		return nil, forbidden("잠긴 계정으로는 터미널을 열 수 없습니다.")
	}
	groups, err := h.groups()
	if err != nil {
		return nil, err
	}
	var groupIDs []int
	for _, g := range groups {
		if g.gid == entry.gid || containsString(g.members, username) {
			groupIDs = append(groupIDs, g.gid)
		}
	}
	return &terminalUserInfo{
		Username: entry.username, Shell: entry.shell, Home: entry.home,
		UID: intPtr(entry.uid), GID: intPtr(entry.gid),
		GroupIDs: dedupeInts(groupIDs), Locked: false,
	}, nil
}

func dedupeInts(list []int) []int {
	seen := make(map[int]bool, len(list))
	out := make([]int, 0, len(list))
	for _, item := range list {
		if !seen[item] {
			seen[item] = true
			out = append(out, item)
		}
	}
	return out
}

// ---- 서비스 (systemctl/journalctl 허용목록) ----

func (h *hostBackend) ListServices() ([]ServiceInfo, error) {
	type result struct {
		stdout string
		err    error
	}
	unitsCh := make(chan result, 1)
	filesCh := make(chan result, 1)
	go func() {
		stdout, _, err := runCommand("systemctl", []string{
			"list-units", "--type=service", "--all", "--no-legend", "--no-pager", "--plain",
		}, nil, runOptions{})
		unitsCh <- result{stdout, err}
	}()
	go func() {
		stdout, _, err := runCommand("systemctl", []string{
			"list-unit-files", "--type=service", "--no-legend", "--no-pager",
		}, nil, runOptions{})
		if err != nil {
			stdout = ""
		}
		filesCh <- result{stdout, nil}
	}()
	unitsResult := <-unitsCh
	filesResult := <-filesCh
	if unitsResult.err != nil {
		return nil, unitsResult.err
	}

	enabledByUnit := map[string]bool{}
	var enabledOrder []string
	for _, line := range strings.Split(filesResult.stdout, "\n") {
		parts := strings.Fields(strings.TrimSpace(line))
		if len(parts) >= 2 && parts[0] != "" {
			if _, seen := enabledByUnit[parts[0]]; !seen {
				enabledOrder = append(enabledOrder, parts[0])
			}
			enabledByUnit[parts[0]] = parts[1] == "enabled" || parts[1] == "enabled-runtime"
		}
	}
	services := []ServiceInfo{}
	for _, line := range strings.Split(unitsResult.stdout, "\n") {
		trimmed := strings.TrimSpace(line)
		trimmed = strings.TrimSpace(strings.TrimPrefix(trimmed, "●"))
		if trimmed == "" {
			continue
		}
		parts := strings.Fields(trimmed)
		if len(parts) < 4 || !strings.HasSuffix(parts[0], ".service") {
			continue
		}
		var enabled *bool
		if value, ok := enabledByUnit[parts[0]]; ok {
			enabled = boolPtr(value)
		}
		services = append(services, ServiceInfo{
			Unit: parts[0], Description: strings.Join(parts[4:], " "),
			ActiveState: parts[2], SubState: parts[3], Enabled: enabled,
		})
	}
	// 로드되지 않은 unit 파일도 목록에 포함한다.
	seen := make(map[string]bool, len(services))
	for _, s := range services {
		seen[s.Unit] = true
	}
	for _, unit := range enabledOrder {
		if !seen[unit] && strings.HasSuffix(unit, ".service") && !strings.Contains(unit, "@") {
			services = append(services, ServiceInfo{
				Unit: unit, Description: "", ActiveState: "inactive", SubState: "dead",
				Enabled: boolPtr(enabledByUnit[unit]),
			})
		}
	}
	sort.Slice(services, func(i, j int) bool { return services[i].Unit < services[j].Unit })
	return services, nil
}

func (h *hostBackend) ServiceAction(unit string, action serviceAction) (ServiceInfo, error) {
	if problem := validateServiceUnit(unit); problem != "" {
		return ServiceInfo{}, badRequest("%s", problem)
	}
	normalized := normalizeUnitName(unit)
	if action != serviceStart && protectedUnits[normalized] {
		return ServiceInfo{}, forbidden("핵심 시스템 서비스는 중지/재시작할 수 없습니다: %s", normalized)
	}
	if _, _, err := runCommand("systemctl", []string{string(action), normalized},
		nil, runOptions{timeoutMs: 60000}); err != nil {
		return ServiceInfo{}, err
	}
	services, err := h.ListServices()
	if err != nil {
		return ServiceInfo{}, err
	}
	for _, s := range services {
		if s.Unit == normalized {
			return s, nil
		}
	}
	activeState, subState := "active", "running"
	if action == serviceStop {
		activeState, subState = "inactive", "dead"
	}
	return ServiceInfo{
		Unit: normalized, Description: "", ActiveState: activeState,
		SubState: subState, Enabled: nil,
	}, nil
}

func (h *hostBackend) ServiceLogs(unit string, lines int) ([]string, error) {
	if problem := validateServiceUnit(unit); problem != "" {
		return nil, badRequest("%s", problem)
	}
	clamped := lines
	if clamped <= 0 {
		clamped = 200
	}
	if clamped > 1000 {
		clamped = 1000
	}
	stdout, _, err := runCommand("journalctl", []string{
		"-u", normalizeUnitName(unit), "-n", strconv.Itoa(clamped),
		"--no-pager", "-o", "short-iso",
	}, nil, runOptions{maxOutputBytes: 1024 * 1024})
	if err != nil {
		return nil, err
	}
	out := []string{}
	for _, line := range strings.Split(stdout, "\n") {
		if line != "" {
			out = append(out, line)
		}
	}
	return out, nil
}

// ---- 프로세스 (/proc) ----

func (h *hostBackend) ListProcesses() ([]ProcessInfo, error) {
	entries, err := h.passwd()
	if err != nil {
		return nil, err
	}
	passwdByUID := make(map[int]string, len(entries))
	for _, e := range entries {
		passwdByUID[e.uid] = e.username
	}
	const pageSize = 4096
	const clockTicks = 100
	var uptimeSec float64
	if raw, err := os.ReadFile("/proc/uptime"); err == nil {
		uptimeSec, _ = strconv.ParseFloat(strings.SplitN(string(raw), " ", 2)[0], 64)
	}
	now := time.Now()
	h.mu.Lock()
	previous := h.processSample
	h.mu.Unlock()
	currentJiffies := map[int]int64{}
	processes := []ProcessInfo{}

	dirEntries, err := os.ReadDir("/proc")
	if err != nil {
		return []ProcessInfo{}, nil
	}
	for _, dirEntry := range dirEntries {
		pid, err := strconv.Atoi(dirEntry.Name())
		if err != nil {
			continue
		}
		proc, jiffies, ok := readProcess(pid, passwdByUID, previous, now, uptimeSec, pageSize, clockTicks)
		if !ok {
			continue
		}
		currentJiffies[pid] = jiffies
		processes = append(processes, proc)
	}
	h.mu.Lock()
	h.processSample = &processSample{at: now, jiffies: currentJiffies}
	h.mu.Unlock()
	return processes, nil
}

func readProcess(pid int, passwdByUID map[int]string, previous *processSample,
	now time.Time, uptimeSec float64, pageSize, clockTicks int64) (ProcessInfo, int64, bool) {
	statRaw, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return ProcessInfo{}, 0, false
	}
	statContent := string(statRaw)
	commStart := strings.Index(statContent, "(")
	commEnd := strings.LastIndex(statContent, ")")
	if commStart == -1 || commEnd == -1 || commEnd+2 > len(statContent) {
		return ProcessInfo{}, 0, false
	}
	comm := statContent[commStart+1 : commEnd]
	rest := strings.Split(statContent[commEnd+2:], " ")
	// rest[0]=state(field3) 기준: utime=field14, stime=field15,
	// starttime=field22, rss=field24
	field := func(index int) int64 {
		if index >= len(rest) {
			return 0
		}
		value, _ := strconv.ParseInt(rest[index], 10, 64)
		return value
	}
	totalJiffies := field(11) + field(12)
	startTime := field(19)
	rssPages := field(21)

	var cpuPercent float64
	prevJiffies, hasPrev := int64(0), false
	if previous != nil {
		prevJiffies, hasPrev = previous.jiffies[pid]
	}
	if hasPrev && now.After(previous.at) {
		deltaJiffies := totalJiffies - prevJiffies
		cpuPercent = math.Max(0,
			math.Round((float64(deltaJiffies)/float64(clockTicks))/now.Sub(previous.at).Seconds()*1000)/10)
	} else if uptimeSec > 0 {
		ageSec := math.Max(1, uptimeSec-float64(startTime)/float64(clockTicks))
		cpuPercent = math.Round((float64(totalJiffies)/float64(clockTicks))/ageSec*1000) / 10
	}

	uid := -1
	if statusRaw, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", pid)); err == nil {
		for _, line := range strings.Split(string(statusRaw), "\n") {
			if strings.HasPrefix(line, "Uid:") {
				fields := strings.Fields(line)
				if len(fields) >= 2 {
					uid, _ = strconv.Atoi(fields[1])
				}
				break
			}
		}
	}
	command := comm
	if cmdlineRaw, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid)); err == nil {
		var parts []string
		for _, part := range strings.Split(string(cmdlineRaw), "\x00") {
			if part != "" {
				parts = append(parts, part)
			}
		}
		if cmdline := strings.TrimSpace(strings.Join(parts, " ")); cmdline != "" {
			if len(cmdline) > 512 {
				cmdline = cmdline[:512]
			}
			command = cmdline
		}
	}
	user, ok := passwdByUID[uid]
	if !ok {
		if uid >= 0 {
			user = strconv.Itoa(uid)
		} else {
			user = ""
		}
	}
	memoryBytes := rssPages * pageSize
	if memoryBytes < 0 {
		memoryBytes = 0
	}
	return ProcessInfo{
		PID: pid, User: user, CPUPercent: cpuPercent,
		MemoryBytes: memoryBytes, Command: command,
	}, totalJiffies, true
}

func (h *hostBackend) KillProcess(pid int) error {
	if pid <= 1 {
		return badRequest("프로세스 번호가 올바르지 않습니다.")
	}
	if pid == os.Getpid() || pid == os.Getppid() {
		return forbidden("에이전트 자신/부모 프로세스는 종료할 수 없습니다.")
	}
	// 커널 스레드(cmdline 비어 있고 ppid 0)는 보호한다.
	statRaw, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return notFound("프로세스 %d을(를) 찾을 수 없습니다.", pid)
	}
	statContent := string(statRaw)
	commEnd := strings.LastIndex(statContent, ")")
	if commEnd == -1 || commEnd+2 > len(statContent) {
		return notFound("프로세스 %d을(를) 찾을 수 없습니다.", pid)
	}
	rest := strings.Split(statContent[commEnd+2:], " ")
	var ppid int
	if len(rest) >= 2 {
		ppid, _ = strconv.Atoi(rest[1])
	}
	cmdline, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid))
	if err != nil {
		return notFound("프로세스 %d을(를) 찾을 수 없습니다.", pid)
	}
	if ppid == 0 && len(cmdline) == 0 {
		return forbidden("커널 프로세스는 종료할 수 없습니다.")
	}
	err = syscall.Kill(pid, syscall.SIGTERM)
	switch {
	case err == nil:
		return nil
	case errors.Is(err, syscall.ESRCH):
		return notFound("프로세스 %d을(를) 찾을 수 없습니다.", pid)
	case errors.Is(err, syscall.EPERM):
		return forbidden("이 프로세스를 종료할 권한이 없습니다.")
	default:
		return err
	}
}
