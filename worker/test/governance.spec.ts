/**
 * 请求治理与快速止血验收：no-store、请求体字节上限、交卷去重、
 * last_seen_at 降频、匿名限流 key、加权限流与 D1 meta 汇总。
 */

import { describe, it, expect } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { BASE, api, createBankWithQuestions, loginAs, nextTestIp, post, SAMPLE_QUESTIONS } from './helpers';
import { sumD1Meta } from '../src/lib/metrics';
import {
    anonymousRateLimitKey,
    chargeWithLimiter,
    weightedDelta,
} from '../src/middleware/rate-limit';
describe('API 响应缓存头', () => {
    it('/api/* 一律 no-store，健康检查无需登录', async () => {
        const health = await SELF.fetch(BASE + '/api/health');
        expect(health.status).toBe(200);
        expect(health.headers.get('Cache-Control')).toBe('no-store');

        const { cookie } = await loginAs('u1', 'pass1234');
        const res = await SELF.fetch(BASE + '/api/auth/me', {
            headers: { Cookie: cookie, 'CF-Connecting-IP': nextTestIp() },
        });
        expect(res.status).toBe(200);
        expect(res.headers.get('Cache-Control')).toBe('no-store');
    });
});

describe('统一请求体字节上限', () => {
    it('显式超长请求体返回 413，不进入业务逻辑', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const res = await api('POST', '/api/auth/challenge', {
            body: { username: 'x'.repeat(600_000) },
            cookie,
        });
        expect(res.status).toBe(413);
        expect(res.data.code).toBe('PAYLOAD_TOO_LARGE');
    });

    it('无 Content-Length 的流式请求体同样按实际字节数拦截', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const chunk = new TextEncoder().encode('x'.repeat(64 * 1024));
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                for (let i = 0; i < 10; i++) controller.enqueue(chunk);
                controller.close();
            },
        });
        const res = await SELF.fetch(BASE + '/api/auth/challenge', {
            method: 'POST',
            headers: { Origin: BASE, 'Content-Type': 'application/json', Cookie: cookie },
            body: stream,
            duplex: 'half',
        } as RequestInit & { duplex: 'half' });
        expect(res.status).toBe(413);
        const body = (await res.json()) as { code?: string };
        expect(body.code).toBe('PAYLOAD_TOO_LARGE');
    });
});

describe('交卷入口去重', () => {
    it('同题同答案折叠为一条明细', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        const qid = questionIds[0]!;

        const res = await post(
            '/api/practice/submit',
            {
                mode: 'random',
                answers: [
                    { question_id: qid, selected: 1 },
                    { question_id: qid, selected: 1 },
                ],
            },
            cookie,
        );
        expect(res.status).toBe(200);
        expect(res.data.total_count).toBe(1);
        const row = await env.DB.prepare('SELECT answers_json FROM practice_sessions')
            .first<{ answers_json: string }>();
        const parsed = JSON.parse(row!.answers_json) as { answers: unknown[] };
        expect(parsed.answers).toHaveLength(1);
    });

    it('同题不同答案返回 400，且不写入任何数据', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        const qid = questionIds[0]!;

        const res = await post(
            '/api/practice/submit',
            {
                mode: 'random',
                answers: [
                    { question_id: qid, selected: 1 },
                    { question_id: qid, selected: 0 },
                ],
            },
            cookie,
        );
        expect(res.status).toBe(400);
        expect(res.data.code).toBe('DUPLICATE_CONFLICT');
        const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM practice_sessions')
            .first<{ n: number }>();
        expect(count?.n).toBe(0);
    });
});

describe('last_seen_at 降频', () => {
    it('十分钟内重复请求不重复写入会话表', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const before = await env.DB.prepare('SELECT id, last_seen_at FROM sessions')
            .first<{ id: string; last_seen_at: string }>();
        expect(before).not.toBeNull();

        // 人为把活跃时间推到「刚刚」，模拟 10 分钟内的第二次请求
        await env.DB.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?')
            .bind(before!.last_seen_at, before!.id)
            .run();
        await api('GET', '/api/auth/me', { cookie });
        const after = await env.DB.prepare('SELECT last_seen_at FROM sessions WHERE id = ?')
            .bind(before!.id)
            .first<{ last_seen_at: string }>();
        expect(after?.last_seen_at).toBe(before!.last_seen_at);

        // 超过 10 分钟后仍会刷新一次
        await env.DB.prepare("UPDATE sessions SET last_seen_at = '2020-01-01 00:00:00' WHERE id = ?")
            .bind(before!.id)
            .run();
        await api('GET', '/api/auth/me', { cookie });
        const refreshed = await env.DB.prepare('SELECT last_seen_at FROM sessions WHERE id = ?')
            .bind(before!.id)
            .first<{ last_seen_at: string }>();
        expect(refreshed?.last_seen_at).not.toBe('2020-01-01 00:00:00');
    });
});

describe('匿名限流与权重', () => {
    it('只信任 CF-Connecting-IP，不回退 X-Forwarded-For', () => {
        expect(anonymousRateLimitKey({ req: { header: (n) => (n === 'CF-Connecting-IP' ? '203.0.113.9' : undefined) } }))
            .toBe('anonymous:203.0.113.9');
        expect(anonymousRateLimitKey({ req: { header: (n) => (n === 'X-Forwarded-For' ? '1.2.3.4' : undefined) } }))
            .toBe('anonymous:missing-ip');
    });

    it('权重按题量计权并钳制到 [1, 40]', () => {
        expect(weightedDelta(0)).toBe(1);
        expect(weightedDelta(1)).toBe(1);
        expect(weightedDelta(50)).toBe(1);
        expect(weightedDelta(51)).toBe(2);
        expect(weightedDelta(1376)).toBe(28);
        expect(weightedDelta(2000)).toBe(40);
        expect(weightedDelta(100000)).toBe(40);
    });

    it('超限抛 429 且带 Retry-After；不支持 delta 时降级多次计数', async () => {
        let calls = 0;
        const mock: RateLimit = {
            async limit(opts) {
                calls++;
                if ('delta' in opts) throw new Error('bad rate limit options: [delta]');
                return { success: calls < 5 };
            },
        };
        await chargeWithLimiter(mock, 'user:1:practice:submit', 3);
        // 1 次 delta 探测失败 + 3 次降级计数
        expect(calls).toBe(4);
        await expect(chargeWithLimiter(mock, 'user:1:practice:submit', 3)).rejects.toMatchObject({
            status: 429,
            headers: { 'Retry-After': '60' },
        });
    });

    it('同一匿名 IP 高频访问认证入口触发 429', async () => {
        const ip = nextTestIp();
        let limited = false;
        for (let i = 0; i < 15; i++) {
            const res = await api('POST', '/api/auth/challenge', {
                body: { username: `no-such-user-${i}` },
                cfConnectingIp: ip,
            });
            if (res.status === 429) {
                limited = true;
                expect(res.data.code).toBe('RATE_LIMITED');
                break;
            }
        }
        expect(limited).toBe(true);
    });
});

describe('D1 meta 汇总', () => {
    it('逐语句求和 rows_read / rows_written，不遗漏任何一条', () => {
        const totals = sumD1Meta([
            { meta: { rows_read: 3, rows_written: 1, duration: 0.2 } },
            { meta: { rows_read: 12, rows_written: 4, duration: 0.3 } },
            { meta: { rows_read: 0, rows_written: 0, duration: 0.1 } },
        ]);
        expect(totals).toEqual({ rowsRead: 15, rowsWritten: 5, duration: expect.any(Number), statements: 3 });
    });
});
