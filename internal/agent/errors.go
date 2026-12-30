package agent

import "fmt"

// agentError는 HTTP 상태/코드와 함께 응답되는 에이전트 오류다.
// 응답 본문은 {"error": 메시지, "code": 코드} 형식이다.
type agentError struct {
	status  int
	code    string
	message string
}

func (e *agentError) Error() string { return e.message }

func newAgentError(status int, code, format string, args ...any) *agentError {
	return &agentError{status: status, code: code, message: fmt.Sprintf(format, args...)}
}

func badRequest(format string, args ...any) *agentError {
	return newAgentError(400, "VALIDATION", format, args...)
}

func notFound(format string, args ...any) *agentError {
	return newAgentError(404, "NOT_FOUND", format, args...)
}

func conflict(format string, args ...any) *agentError {
	return newAgentError(409, "CONFLICT", format, args...)
}

func forbidden(format string, args ...any) *agentError {
	return newAgentError(403, "FORBIDDEN", format, args...)
}
