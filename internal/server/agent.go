package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// Node판 agent-client.ts와 동일한 내부 API 계약:
// Unix 소켓 HTTP(기본) 또는 loopback TCP, x-agent-token 헤더.

const maxAgentResponseBytes = 8 * 1024 * 1024
const healthCacheTTL = 2 * time.Second

type agentHealth struct {
	OK      bool   `json:"ok"`
	Mode    string `json:"mode"`
	Version string `json:"version"`
	PTY     bool   `json:"pty"`
}

type agentClient struct {
	socketPath string
	tcpURL     string
	token      string
	httpClient *http.Client

	healthMu       sync.Mutex
	healthCache    *agentHealth
	healthCachedAt time.Time
	healthHasCache bool
}

func newAgentClient(socketPath, tcpURL, token string) (*agentClient, error) {
	if tcpURL != "" {
		if _, err := assertLoopbackAgentURL(tcpURL); err != nil {
			return nil, err
		}
	}
	transport := &http.Transport{
		MaxIdleConnsPerHost: 16,
		IdleConnTimeout:     90 * time.Second,
	}
	if tcpURL == "" {
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			var dialer net.Dialer
			return dialer.DialContext(ctx, "unix", socketPath)
		}
	}
	return &agentClient{
		socketPath: socketPath,
		tcpURL:     tcpURL,
		token:      token,
		httpClient: &http.Client{
			Transport: transport,
			Timeout:   10 * time.Second,
		},
	}, nil
}

func agentUnavailable() *apiError {
	return &apiError{status: 503, code: "AGENT_UNAVAILABLE",
		message: "특권 에이전트에 연결할 수 없습니다. 에이전트 실행 상태를 확인해 주세요."}
}

// call은 에이전트 내부 API를 호출하고 원본 JSON 본문과 상태 코드를 돌려준다.
// 에이전트 오류 본문({error, code})은 그대로 apiError로 전파한다.
func (c *agentClient) call(ctx context.Context, method, path string, body any) (json.RawMessage, int, error) {
	var payload []byte
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return nil, 0, err
		}
		payload = encoded
	}
	requestURL := "http://agent.local" + path
	if c.tcpURL != "" {
		base, err := url.Parse(c.tcpURL)
		if err != nil {
			return nil, 0, agentUnavailable()
		}
		rel, err := url.Parse(path)
		if err != nil {
			return nil, 0, err
		}
		requestURL = base.ResolveReference(rel).String()
	}
	var reader io.Reader
	if payload != nil {
		reader = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(ctx, method, requestURL, reader)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("x-agent-token", c.token)
	if payload != nil {
		req.Header.Set("content-type", "application/json")
		req.ContentLength = int64(len(payload))
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, 0, agentUnavailable()
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxAgentResponseBytes+1))
	if err != nil {
		return nil, 0, agentUnavailable()
	}
	if len(raw) > maxAgentResponseBytes {
		return nil, 0, &apiError{status: 502, code: "AGENT_ERROR", message: "에이전트 응답이 상한을 초과했습니다."}
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		if len(bytes.TrimSpace(raw)) == 0 {
			raw = []byte("null")
		}
		return json.RawMessage(raw), resp.StatusCode, nil
	}
	var bodyObj struct {
		Error string `json:"error"`
		Code  string `json:"code"`
	}
	_ = json.Unmarshal(raw, &bodyObj)
	code := bodyObj.Code
	if code == "" {
		code = "AGENT_ERROR"
	}
	message := bodyObj.Error
	if message == "" {
		message = "에이전트 요청이 실패했습니다."
	}
	return nil, resp.StatusCode, &apiError{status: resp.StatusCode, code: code, message: message}
}

// callJSON은 응답을 구조체로 디코딩하는 편의 함수다.
func (c *agentClient) callJSON(ctx context.Context, method, path string, body, out any) error {
	raw, _, err := c.call(ctx, method, path, body)
	if err != nil {
		return err
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return &apiError{status: 502, code: "AGENT_ERROR", message: "에이전트 응답을 해석할 수 없습니다."}
	}
	return nil
}

// health는 짧게 캐싱한다(대시보드/me 폴링 부하 절감). 실패하면 nil.
func (c *agentClient) health(ctx context.Context) *agentHealth {
	c.healthMu.Lock()
	defer c.healthMu.Unlock()
	if c.healthHasCache && time.Since(c.healthCachedAt) < healthCacheTTL {
		return c.healthCache
	}
	var health agentHealth
	var result *agentHealth
	if err := c.callJSON(ctx, http.MethodGet, "/health", nil, &health); err == nil {
		result = &health
	}
	c.healthCache = result
	c.healthCachedAt = time.Now()
	c.healthHasCache = true
	return result
}

func (c *agentClient) close() {
	c.httpClient.CloseIdleConnections()
}

// encodePathSegment는 encodeURIComponent와 같은 인코딩이다.
func encodePathSegment(value string) string {
	var builder strings.Builder
	for _, b := range []byte(value) {
		if (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') ||
			b == '-' || b == '_' || b == '.' || b == '!' || b == '~' || b == '*' || b == '\'' || b == '(' || b == ')' {
			builder.WriteByte(b)
		} else {
			fmt.Fprintf(&builder, "%%%02X", b)
		}
	}
	return builder.String()
}
