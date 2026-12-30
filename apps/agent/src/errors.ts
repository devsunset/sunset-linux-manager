export class AgentError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (message: string): AgentError =>
  new AgentError(400, "VALIDATION", message);
export const notFound = (message: string): AgentError => new AgentError(404, "NOT_FOUND", message);
export const conflict = (message: string): AgentError => new AgentError(409, "CONFLICT", message);
export const forbidden = (message: string): AgentError => new AgentError(403, "FORBIDDEN", message);
