/**
 * 统一响应与错误处理
 *
 * 约定：成功返回业务 JSON；失败返回 `{ error, code }` 加语义化 HTTP 状态码。
 */

import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AppBindings } from '../types';

export type AppContext = Context<AppBindings>;

/** 业务错误：由 onError 统一转成 JSON 响应 */
export class ApiError extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: string;
  readonly headers?: Record<string, string>;

  constructor(
    status: ContentfulStatusCode,
    code: string,
    message: string,
    headers?: Record<string, string>,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export const badRequest = (message: string, code = 'BAD_REQUEST') =>
  new ApiError(400, code, message);

export const unauthorized = (message = '请先登录', code = 'UNAUTHORIZED') =>
  new ApiError(401, code, message);

export const forbidden = (message = '需要管理员权限', code = 'FORBIDDEN') =>
  new ApiError(403, code, message);

export const notFound = (message = '资源不存在', code = 'NOT_FOUND') =>
  new ApiError(404, code, message);

export const RETRY_AFTER_SECONDS = 60;

export const tooManyRequests = (
  message = '请求过于频繁，请稍后再试',
  code = 'RATE_LIMITED',
  headers: Record<string, string> = { 'Retry-After': String(RETRY_AFTER_SECONDS) },
) => new ApiError(429, code, message, headers);

/** 统一 JSON 请求体字节上限（免费版 10ms CPU，避免大包解析拖垮 Worker） */
export const DEFAULT_MAX_JSON_BYTES = 512_000;

export const payloadTooLarge = (maxBytes = DEFAULT_MAX_JSON_BYTES) =>
  new ApiError(413, 'PAYLOAD_TOO_LARGE', `请求体超过 ${maxBytes} 字节上限`);

/** 成功响应 */
export function ok<T>(c: AppContext, data: T, status: ContentfulStatusCode = 200) {
  return c.json(data, status);
}

/**
 * 按实际字节数读取请求体，超限立刻停止读取并抛 413。
 *
 * Content-Length 缺失或伪造都不足以作为依据：它只用于提前拒绝明显超限的请求，
 * 真正的上限在读取流时逐块计数，超限即 cancel，避免大包进入 JSON 解析。
 */
export async function readRawBodyLimited(c: AppContext, maxBytes: number): Promise<string> {
  const declared = Number(c.req.header('Content-Length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw payloadTooLarge(maxBytes);

  const body = c.req.raw.body;
  if (!body) return '';

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw payloadTooLarge(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}

/**
 * 解析 JSON 请求体；为空或非法 JSON 时抛出 400，超过字节上限时抛出 413。
 */
export async function readJson<T = Record<string, unknown>>(
  c: AppContext,
  maxBytes = DEFAULT_MAX_JSON_BYTES,
): Promise<T> {
  const raw = await readRawBodyLimited(c, maxBytes);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw badRequest('请求体不是合法的 JSON', 'INVALID_JSON');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('请求体必须是 JSON 对象', 'INVALID_JSON');
  }
  return body as T;
}

/** 取正整数分页参数并做上限钳制 */
export function readPagination(
  c: AppContext,
  { defaultPerPage = 20, maxPerPage = 200 }: { defaultPerPage?: number; maxPerPage?: number } = {},
): { page: number; perPage: number; offset: number } {
  const rawPage = Number.parseInt(c.req.query('page') ?? '1', 10);
  const rawPer = Number.parseInt(c.req.query('per_page') ?? String(defaultPerPage), 10);

  const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
  const perPage = Number.isFinite(rawPer) && rawPer > 0 ? Math.min(rawPer, maxPerPage) : defaultPerPage;

  return { page, perPage, offset: (page - 1) * perPage };
}
