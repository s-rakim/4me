import type { Connection } from './storage';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Authenticated call to the Buddy server. */
export async function apiCall<T = any>(
  conn: Pick<Connection, 'serverUrl' | 'authKey'>,
  path: string,
  init?: RequestInit & { timeoutMs?: number },
): Promise<T> {
  const ctrl = new AbortController();
  const timer = init?.timeoutMs ? setTimeout(() => ctrl.abort(), init.timeoutMs) : null;
  try {
    const res = await fetch(`${conn.serverUrl}${path}`, {
      ...init,
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${conn.authKey}`,
        ...(init?.headers ?? {}),
      },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, body.detail ?? `HTTP ${res.status}`);
    return body as T;
  } catch (e: any) {
    if (e?.name === 'AbortError') throw new Error('Timed out');
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
