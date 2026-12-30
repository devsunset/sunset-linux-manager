import { request as httpRequest } from "node:http";
import { ApiError } from "./errors.js";

export interface AgentClientOptions {
  socketPath: string;
  tcpUrl?: string;
  token: string;
  timeoutMs?: number;
}

export class AgentUnavailableError extends ApiError {
  constructor() {
    super(503, "AGENT_UNAVAILABLE", "특권 에이전트에 연결할 수 없습니다. 에이전트 실행 상태를 확인해 주세요.");
  }
}

/**
 * 에이전트 클라이언트. Unix 소켓(node http socketPath)이 기본이고,
 * AGENT_TCP_URL이 있으면 127.0.0.1 TCP로 호출한다(로컬 개발/테스트용).
 * 에이전트가 죽어 있으면 503 AGENT_UNAVAILABLE로 우아하게 실패한다.
 */
export class AgentClient {
  private readonly options: Required<Omit<AgentClientOptions, "tcpUrl">> & { tcpUrl?: string };

  constructor(options: AgentClientOptions) {
    this.options = { timeoutMs: 10000, ...options };
  }

  async call<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = { "x-agent-token": this.options.token };
    if (payload !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(payload));
    }

    const requestOptions = this.options.tcpUrl
      ? (() => {
          const url = new URL(path, this.options.tcpUrl);
          return {
            hostname: url.hostname,
            port: Number(url.port || "80"),
            path: url.pathname + url.search,
            method,
            headers,
            timeout: this.options.timeoutMs,
          };
        })()
      : {
          socketPath: this.options.socketPath,
          path,
          method,
          headers,
          timeout: this.options.timeoutMs,
        };

    return new Promise<T>((resolve, reject) => {
      const req = httpRequest(requestOptions, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = null;
          try {
            parsed = text ? (JSON.parse(text) as unknown) : null;
          } catch {
            parsed = null;
          }
          const status = res.statusCode ?? 500;
          if (status >= 200 && status < 300) {
            resolve(parsed as T);
          } else {
            const bodyObj = (parsed ?? {}) as { error?: string; code?: string };
            reject(
              new ApiError(
                status,
                bodyObj.code ?? "AGENT_ERROR",
                bodyObj.error ?? "에이전트 요청이 실패했습니다.",
              ),
            );
          }
        });
      });
      req.on("timeout", () => {
        req.destroy(new Error("agent timeout"));
      });
      req.on("error", () => {
        reject(new AgentUnavailableError());
      });
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  async health(): Promise<{ ok: boolean; mode: string; version: string; pty?: boolean } | null> {
    try {
      return await this.call("GET", "/health");
    } catch {
      return null;
    }
  }
}
