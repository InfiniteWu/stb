/**
 * 练习 attempt 令牌与提交内容摘要。
 *
 * 无状态幂等：令牌由 HMAC 签名绑定 (user_id, nonce, expires_at)，
 * 不需要新增 attempt 状态表或定时清理任务。过期但已成功创建的会话仍可
 * 凭摘要取回历史结果，避免网络超时重试导致客户端丢失提交结果。
 */

import { bytesToBase64, timingSafeEqual } from './password';
import { requireKdfSecret } from './password';
import type { AppBindings } from '../types';

/**
 * attempt 有效期（毫秒）：24 小时。
 * 练习已取消单次 100 题上限、支持整库交卷，正常作答可能持续数小时，
 * 30 分钟会让慢速用户交卷时被判过期而无法创建新会话。
 */
export const ATTEMPT_TTL_MS = 24 * 60 * 60_000;

const enc = new TextEncoder();

async function hmacBase64Url(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return bytesToBase64(new Uint8Array(sig)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function attemptSecret(env: { SERVER_KDF_SECRET?: string }): string {
  return requireKdfSecret(env) + ':attempt';
}

/** 生成 `<nonce>.<expSeconds>.<sig>` 形式的 attempt 令牌 */
export async function generateAttemptToken(
  userId: number,
  env: { SERVER_KDF_SECRET?: string },
  nowMs: number = Date.now(),
): Promise<string> {
  const nonce = bytesToBase64(crypto.getRandomValues(new Uint8Array(18)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const exp = Math.floor((nowMs + ATTEMPT_TTL_MS) / 1000);
  const sig = await hmacBase64Url(attemptSecret(env), `${userId}.${nonce}.${exp}`);
  return `${nonce}.${exp}.${sig}`;
}

export interface AttemptCheck {
  /** 签名与用户归属是否合法 */
  valid: boolean;
  /** 签名合法但已过期（仅允许查询已有结果，不允许创建新会话） */
  expired: boolean;
}

/** 校验签名、用户归属与有效期 */
export async function verifyAttemptToken(
  token: string,
  userId: number,
  env: { SERVER_KDF_SECRET?: string },
  nowMs: number = Date.now(),
): Promise<AttemptCheck> {
  const parts = token.split('.');
  if (parts.length !== 3) return { valid: false, expired: false };
  const [nonce, expStr, sig] = parts as [string, string, string];
  if (!/^[A-Za-z0-9_-]{20,32}$/.test(nonce)) return { valid: false, expired: false };
  if (!/^\d{10,12}$/.test(expStr)) return { valid: false, expired: false };

  const expected = await hmacBase64Url(attemptSecret(env), `${userId}.${nonce}.${expStr}`);
  if (!timingSafeEqual(expected, sig)) return { valid: false, expired: false };

  return { valid: true, expired: Math.floor(nowMs / 1000) > Number(expStr) };
}

export interface DigestAnswer {
  questionId: number;
  selected: number | number[] | null;
  shuffleToken: string | null;
}

/**
 * 规范化提交内容摘要：
 *   - 保留 answers 数组顺序（提交顺序具有语义）；
 *   - 多选 selected 内部排序去重（选项集合顺序无语义）；
 *   - 覆盖 mode、question_id、selected、shuffle_token。
 */
export async function digestSubmit(mode: string, answers: readonly DigestAnswer[]): Promise<string> {
  const canonical = answers.map((a) => [
    a.questionId,
    Array.isArray(a.selected) ? [...new Set(a.selected)].sort((x, y) => x - y) : a.selected,
    a.shuffleToken,
  ]);
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(`${mode}|${JSON.stringify(canonical)}`));
  return bytesToBase64(new Uint8Array(digest));
}

/** 判断 batch 失败是否来自 attempt_id 唯一约束冲突 */
export function isAttemptConflict(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('UNIQUE constraint failed') && msg.includes('attempt_id');
}

export type AttemptBindings = Pick<AppBindings['Bindings'], 'SERVER_KDF_SECRET'>;
