import { Agent, request as httpRequest } from "node:http";
import { assertLoopbackAgentUrl } from "./config.js";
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

/** 에이전트 응답 상한. 목록/터미널 출력(256KiB)보다 충분히 크고, 폭주는 막는다. */
const MAX_AGENT_RESPONSE_BYTES = 8 * 1024 * 1024;
const HEALTH_CACHE_MS = 2000;

export interface AgentHealth {
  ok: boolean;
  mode: string;
  version: string;
  pty?: boolean;
}

/**
 * 에이전트 클라이언트. Unix 소켓(node http socketPath)이 기본이고,
 * AGENT_TCP_URL이 있으면 loopback TCP로 호출한다(로컬 개발/테스트용).
 * keep-alive 에이전트로 연결을 재사용하고, 응답 크기에 상한을 둔다.
 * 에이전트가 죽어 있으면 503 AGENT_UNAVAILABLE로 우아하게 실패한다.
 */
export class AgentClient {
  private readonly options: Required<Omit<AgentClientOptions, "tcpUrl">> & { tcpUrl?: string };
  private readonly httpAgent: Agent;
  private healthCache: { value: AgentHealth | null; expiresAt: number } | null = null;
  private healthInFlight: Promise<AgentHealth | null> | null = null;

  constructor(options: AgentClientOptions) {
    if (options.tcpUrl) assertLoopbackAgentUrl(options.tcpUrl);
    this.options = { timeoutMs: 10000, ...options };
    this.httpAgent = new Agent({ keepAlive: true, maxSockets: 16, timeout: this.options.timeoutMs });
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
            agent: this.httpAgent,
          };
        })()
      : {
          socketPath: this.options.socketPath,
          path,
          method,
          headers,
          timeout: this.options.timeoutMs,
          agent: this.httpAgent,
        };

    return new Promise<T>((resolve, reject) => {
      const req = httpRequest(requestOptions, (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_AGENT_RESPONSE_BYTES) {
            req.destroy(new Error("agent response too large"));
            reject(new ApiError(502, "AGENT_ERROR", "에이전트 응답이 상한을 초과했습니다."));
            return;
          }
          chunks.push(chunk);
        });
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

  /** health는 짧게 캐싱하고 동시 호출을 하나로 합친다(대시보드/me 폴링 부하 절감). */
  async health(): Promise<AgentHealth | null> {
    if (this.healthCache && this.healthCache.expiresAt > Date.now()) {
      return this.healthCache.value;
    }
    if (!this.healthInFlight) {
      this.healthInFlight = this.call<AgentHealth>("GET", "/health")
        .catch(() => null)
        .then((value) => {
          this.healthCache = { value, expiresAt: Date.now() + HEALTH_CACHE_MS };
          this.healthInFlight = null;
          return value;
        });
    }
    return this.healthInFlight;
  }

  close(): void {
    this.httpAgent.destroy();
  }
}
