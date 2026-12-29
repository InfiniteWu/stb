/**
 * 资源预算回归测试。
 *
 * 使用规模化题库夹具 + 测试环境 D1 计数响应头，按接口断言 rows_read /
 * rows_written 的合理上限（非精确值），防止后续改动悄悄放大资源消耗。
 */

import { describe, it, expect } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { BASE, loginAs, nextTestIp, seedLargeBank } from './helpers';

interface BudgetResult<T = any> {
    status: number;
    data: T;
    rowsRead: number;
    rowsWritten: number;
}

async function budgetRequest<T = any>(
    method: string,
    path: string,
    body?: unknown,
    cookie?: string,
): Promise<BudgetResult<T>> {
    const res = await SELF.fetch(BASE + path, {
        method,
        headers: {
            Origin: BASE,
            'Content-Type': 'application/json',
            'CF-Connecting-IP': nextTestIp(),
            ...(cookie ? { Cookie: cookie } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data: any = null;
    if (text) {
        try {
            data = JSON.parse(text);
        } catch {
            data = text;
        }
    }
    return {
        status: res.status,
        data: data as T,
        rowsRead: Number(res.headers.get('X-D1-Rows-Read') ?? 0),
        rowsWritten: Number(res.headers.get('X-D1-Rows-Written') ?? 0),
    };
}

describe('资源预算', () => {
    it('可观测头能正确统计 D1 读写行数', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const res = await budgetRequest('GET', '/api/auth/me', undefined, cookie);
        expect(res.status).toBe(200);
        expect(res.rowsRead).toBeGreaterThan(0);
    });

    it('从 700 题题库随机抽 20 题：Rows Read 上限', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { bankId } = await seedLargeBank(env.DB, 700);
        const res = await budgetRequest(
            'POST',
            '/api/practice/pick',
            { bank_id: bankId, single_count: 20, shuffle_options: true },
            cookie,
        );
        expect(res.status).toBe(200);
        expect(res.data.questions).toHaveLength(20);
        expect(res.rowsRead).toBeLessThanOrEqual(80);
    });

    it('小批量交卷（20 题）：Rows Written 上限', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { byType } = await seedLargeBank(env.DB, 100);
        const answers = byType.single!.slice(0, 20).map((qid) => ({ question_id: qid, selected: 0 }));
        const res = await budgetRequest('POST', '/api/practice/submit', { mode: 'random', answers }, cookie);
        expect(res.status).toBe(200);
        expect(res.rowsWritten).toBeLessThanOrEqual(150);
    });

    it('大批量交卷（300 题）：单次 batch 与 Rows Written 上限', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { byType } = await seedLargeBank(env.DB, 500);
        const answers = byType.single!.slice(0, 300).map((qid) => ({ question_id: qid, selected: 0 }));
        const res = await budgetRequest('POST', '/api/practice/submit', { mode: 'random', answers }, cookie);
        expect(res.status).toBe(200);
        expect(res.data.total_count).toBe(300);
        // 实测约 6 rows/题：practice_answers 表+2 索引、user_question_state
        // 主键+索引、以及会话活跃时间更新；留一定余量作为回退预算上限
        expect(res.rowsWritten).toBeLessThanOrEqual(2000);
    });

    it('Dashboard 聚合查询：一次 batch 完成，Rows Read 有界', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { byType } = await seedLargeBank(env.DB, 100);
        const answers = byType.single!.slice(0, 10).map((qid, i) => ({
            question_id: qid,
            selected: i === 0 ? 1 : 0,
        }));
        expect((await budgetRequest('POST', '/api/practice/submit', { mode: 'random', answers }, cookie)).status).toBe(200);
        const res = await budgetRequest('GET', '/api/dashboard', undefined, cookie);
        expect(res.status).toBe(200);
        expect(res.rowsRead).toBeLessThanOrEqual(120);
    });
});
