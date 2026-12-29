/**
 * 请求级资源治理。
 *
 * 使用 Cloudflare Workers Rate Limiting binding（免费版可用）：
 *   - 近似、按 Cloudflare location 分别计数，只挡滥用，不做精确配额账本；
 *   - key 必须稳定：已登录用 user:<id>:<资源类别>，匿名仅用 CF-Connecting-IP；
 *     题量/答案数通过 delta 计权，绝不拼进 key（避免 key 基数膨胀）；
 *   - 生产通过 wrangler.jsonc 的 ratelimits 注入；本地/测试缺省时跳过检查。
 */

import type { MiddlewareHandler } from 'hono';
import type { AppContext } from '../lib/json';
import { tooManyRequests } from '../lib/json';
import type { AppBindings } from '../types';
import { currentAuth } from './auth';

/** 匿名来源 key：绝不回退到客户端可伪造的 X-Forwarded-For */
export function anonymousRateLimitKey(c: {
  req: { header: (name: string) => string | undefined };
}): string {
  const ip = c.req.header('CF-Connecting-IP')?.trim();
  return ip ? `anonymous:${ip}` : 'anonymous:missing-ip';
}

/**
 * 按题量/答案数计算权重，上限 40。
 * 线上最大题库约 2000 题（≈40 单位），正常整库交卷不被截断；
 * 结合 512KB 请求体上限，防止超大异常请求把单次权重推到不可控。
 */
export function weightedDelta(count: number): number {
  return Math.min(40, Math.max(1, Math.ceil(count / 50)));
}

/** 供单元测试直接注入 mock limiter 使用 */
export async function chargeWithLimiter(
  limiter: RateLimit | undefined,
  key: string,
  delta = 1,
): Promise<void> {
  if (!limiter) return;
  const weight = Math.max(1, Math.floor(delta));

  if (weight === 1) {
    const { success } = await limiter.limit({ key });
    if (!success) throw tooManyRequests();
    return;
  }

  try {
    const { success } = await limiter.limit({ key, delta: weight });
    if (!success) throw tooManyRequests();
  } catch (err) {
    // 部分本地运行时（如 vitest-pool-workers 捆绑的 workerd 1.20260815）
    // 尚未支持 delta 选项；降级为多次计数，语义一致但只发生在旧运行时。
    if (err instanceof Error && !err.message.includes('delta')) throw err;
    for (let i = 0; i < weight; i++) {
      const { success } = await limiter.limit({ key });
      if (!success) throw tooManyRequests();
    }
  }
}

async function charge(limiter: RateLimit | undefined, key: string, delta = 1): Promise<void> {
  return chargeWithLimiter(limiter, key, delta);
}

/** 认证入口（challenge / login）：按匿名来源限流 */
export const authRateLimit: MiddlewareHandler<AppBindings> = async (c, next) => {
  await charge(c.env.AUTH_LIMITER, anonymousRateLimitKey(c));
  await next();
};

function resourceOf(c: AppContext, pathname: string): string {
  if (pathname.startsWith('/api/dashboard')) return 'dashboard';
  if (pathname.startsWith('/api/wrongbook')) return 'wrongbook';
  if (pathname.startsWith('/api/sessions')) return 'sessions';
  if (
    pathname.startsWith('/api/banks') ||
    pathname.startsWith('/api/questions') ||
    pathname.startsWith('/api/import') ||
    pathname.startsWith('/api/users')
  ) {
    // 管理类接口区分读写操作，避免写操作与读操作互相挤占额度
    return `admin:${c.req.method}`;
  }
  return `other:${c.req.method}`;
}

/** 默认限流：普通读取与管理接口，按用户 + 资源类别 */
export const apiRateLimit: MiddlewareHandler<AppBindings> = async (c, next) => {
  const pathname = new URL(c.req.url).pathname;
  if (pathname === '/api/health') return next();
  // 认证入口由 authRateLimit 处理；练习重操作由路由内按题量计权
  if (pathname === '/api/auth/challenge' || pathname === '/api/auth/login') return next();
  if (pathname.startsWith('/api/practice/pick') || pathname === '/api/practice/submit') {
    return next();
  }
  const auth = c.get('auth');
  if (auth) {
    await charge(c.env.API_LIMITER, `user:${auth.user.id}:${resourceOf(c, pathname)}`);
  }
  await next();
};

/** 在已解析请求体后，按题量计权扣减练习额度 */
export async function chargeWeighted(
  c: AppContext,
  resource: string,
  count: number,
): Promise<void> {
  const { user } = currentAuth(c);
  await charge(c.env.API_LIMITER, `user:${user.id}:${resource}`, weightedDelta(count));
}
