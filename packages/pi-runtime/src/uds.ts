import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { request as httpRequest, type IncomingMessage } from 'node:http';

export const CONTROL_SESSION_PATTERN = '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$';

export function validateSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!new RegExp(CONTROL_SESSION_PATTERN).test(trimmed)) {
    throw new Error('sessionId 限 1–48 位英文、数字、_ 或 -，且须以英文或数字开头');
  }
  return trimmed;
}

export function resolveSocketPath(dir: string, name: string, prefix: string, key = name): string {
  const preferred = join(dir, `${name}.sock`);
  if (Buffer.byteLength(preferred) <= 96) return preferred;
  const hash = createHash('sha256').update(dir).digest('hex').slice(0, 12);
  return join('/tmp', `${prefix}-${key}-${hash}.sock`);
}

export function resolveControlSocketPath(dir: string, id: string) {
  return resolveSocketPath(dir, 'control', 'pi-warp-ctl', id.slice(0, 12));
}

export async function readBody(req: IncomingMessage) {
  let text = '';
  req.setEncoding('utf8');
  for await (const chunk of req) text += chunk;
  return text;
}

export async function readJsonBody(req: IncomingMessage) {
  const s = await readBody(req);
  const obj: Record<string, unknown> = JSON.parse(s || '{}');
  if (!obj || Array.isArray(obj) || typeof obj !== 'object') throw Error('需要 JSON 对象');
  return obj;
}

interface RequestOptions {
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  timeoutMs?: number;
  timeoutMessage?: string;
  raw?: { message?: string; refused(text: string): Error };
}

export function udsRequest<T = Record<string, unknown>>(socketPath: string, opts: RequestOptions): Promise<T> {
  const { method, path, body, raw, timeoutMs = 5000 } = opts;
  const payload = raw ? raw.message : body !== undefined ? JSON.stringify(body) : undefined;
  return new Promise<T>((resolvePromise, reject) => {
    const req = httpRequest(
      {
        socketPath,
        path,
        method,
        headers: !raw && payload !== undefined
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : undefined,
        agent: false,
      },
      res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => {
          if (raw) return res.statusCode === 200 ? resolvePromise(text as T) : reject(raw.refused(text));
          let parsed: unknown;
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            if ((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300) {
              return resolvePromise(text as T);
            }
            return reject(new Error(`HTTP ${res.statusCode}: ${text}`));
          }
          if ((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300) {
            return resolvePromise(parsed as T);
          }
          const errMsg = parsed && typeof parsed === 'object' && 'error' in parsed
            ? String((parsed as { error?: unknown }).error)
            : `HTTP ${res.statusCode}`;
          reject(new Error(errMsg));
        });
        res.on('error', reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(opts.timeoutMessage ?? `控制面请求超时：${method} ${path}`)));
    req.on('error', reject);
    req.end(payload);
  });
}

export async function controlRequest<T = Record<string, unknown>>(
  socketPath: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  timeoutMs = 5000,
): Promise<T> {
  return udsRequest<T>(socketPath, { method, path, body, timeoutMs });
}
