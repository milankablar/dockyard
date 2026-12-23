import type { CliConfig, FetchFn } from "./types.ts";

export class DockyardApiError extends Error {
  public readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "DockyardApiError";
    this.status = status;
  }
}

export class DockyardApiClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly fetchFn: FetchFn;

  constructor(config: Pick<CliConfig, "hqUrl" | "token">, fetchFn: FetchFn) {
    this.baseUrl = config.hqUrl.replace(/\/+$/, "");
    this.token = config.token;
    this.fetchFn = fetchFn;
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...extra,
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  async requestJson<T>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
    const headers = this.buildHeaders(
      opts.body !== undefined ? { "Content-Type": "application/json" } : undefined,
    );
    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });

    const text = await res.text();
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }

    if (!res.ok) {
      const errMsg =
        parsed &&
        typeof parsed === "object" &&
        "error" in parsed &&
        typeof (parsed as { error: unknown }).error === "string"
          ? (parsed as { error: string }).error
          : `HTTP ${res.status} ${res.statusText}`;
      throw new DockyardApiError(res.status, errMsg);
    }

    return parsed as T;
  }

  async requestRaw(
    path: string,
    opts: { method?: string; accept?: string } = {},
  ): Promise<Response> {
    return this.fetchFn(`${this.baseUrl}${path}`, {
      method: opts.method ?? "GET",
      headers: this.buildHeaders(opts.accept ? { Accept: opts.accept } : undefined),
    });
  }
}
