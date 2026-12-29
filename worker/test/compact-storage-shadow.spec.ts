/**
 * practice_answers 紧凑存储的影子计算（不改生产结构）。
 *
 * 目的：用真实 D1 meta 数据核算「逐题明细」与「会话 JSON」两种结构的
 * 净写入节省量与读取/解析代价，为是否投入迁移提供数据依据。
 *
 * 净节省 = 原明细表写入 - 替代结构新增写入；
 * 注意 user_question_state、wrong_book 在两种方案中仍然存在，不能把所有
 * 写入都算成可消除。
 */

import { describe, it, expect } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { BASE, loginAs, nextTestIp, seedLargeBank } from './helpers';
import { sumD1Meta } from '../src/lib/metrics';

interface ShadowInput {
    questionCount: number;
    wrongCount: number;
    rowsWrittenCurrent: number;
    rowsReadCurrent: number;
    jsonBytes: number;
}

/** 影子估算：基于 D1 写入按「表行 + 索引行」计费的实测口径 */
function estimateCompact(input: ShadowInput) {
    const { questionCount: n, wrongCount: w, rowsWrittenCurrent, jsonBytes } = input;

    // 现有写入构成（按实际 schema 的索引数量）：
    //   practice_answers: 1 表行 + 2 索引行 = 3n
    //   user_question_state: 1 主键行 + 1 索引行 = 2n（两方案均需保留）
    //   practice_sessions: 1 表行 + 1 attempt 唯一索引行 = 2
    //   wrong_book UPSERT: 1 表行 + 3 索引/唯一行 = 4w（两方案均需，紧凑方案可汇总 streak）
    //   sessions.last_seen_at: 1（两方案相同）
    const practiceAnswersRows = 3 * n;
    const sharedRows = rowsWrittenCurrent - practiceAnswersRows;

    // 紧凑方案：作答明细合并进 practice_sessions 的一个 JSON 列，
    // 不新增行数，只增大单行体积；其余共享写入不变。
    const rowsWrittenCompact = sharedRows;
    const savedRows = practiceAnswersRows;

    // 读侧代价：streak/错题统计改为读取最近 K 条会话 JSON 并解析
    // （保留提交顺序，跨会话以 id 为第一排序、submitted_at 为时间维度）
    const estimatedStreakSessions = 5;
    return {
        rowsWrittenCurrent,
        rowsWrittenCompact,
        savedRows,
        savedPercent: rowsWrittenCurrent > 0 ? Math.round((savedRows / rowsWrittenCurrent) * 100) : 0,
        jsonBytes,
        estimatedStreakSessions,
        estimatedStreakParseBytes: Math.round((jsonBytes / n) * estimatedStreakSessions),
        sharedRows,
        wrongBookRows: 4 * w,
    };
}

describe('紧凑存储影子计算', () => {
    it('300 题交卷：核算净写入节省与 JSON 解析代价', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { byType } = await seedLargeBank(env.DB, 500);
        const ids = byType.single!.slice(0, 300);
        // 前 30 题答错，检验错题写入在两方案中共享
        const answers = ids.map((qid, i) => ({
            question_id: qid,
            selected: i < 30 ? 1 : 0,
        }));

        const res = await SELF.fetch(BASE + '/api/practice/submit', {
            method: 'POST',
            headers: {
                Origin: BASE,
                'Content-Type': 'application/json',
                'CF-Connecting-IP': nextTestIp(),
                Cookie: cookie,
            },
            body: JSON.stringify({ mode: 'random', answers }),
        });
        expect(res.status).toBe(200);
        const rowsWrittenCurrent = Number(res.headers.get('X-D1-Rows-Written') ?? 0);
        expect(rowsWrittenCurrent).toBeGreaterThan(900);

        // 模拟 session JSON 行（version + 有序 answers），测量实际字节数
        const sessionJson = JSON.stringify({
            version: 1,
            answers: answers.map((a) => ({
                question_id: a.question_id,
                selected: a.selected,
                is_correct: a.selected === 0,
            })),
        });
        const jsonBytes = new TextEncoder().encode(sessionJson).length;

        const estimate = estimateCompact({
            questionCount: 300,
            wrongCount: 30,
            rowsWrittenCurrent,
            rowsReadCurrent: Number(res.headers.get('X-D1-Rows-Read') ?? 0),
            jsonBytes,
        });

        // 报告：供人工决策是否迁移（本用例不修改生产 schema）
        console.info('[shadow] 300 题交卷紧凑存储估算:', estimate);

        expect(estimate.savedRows).toBe(900);
        expect(estimate.rowsWrittenCompact).toBe(rowsWrittenCurrent - 900);
        expect(estimate.savedPercent).toBeGreaterThan(40);
        expect(estimate.estimatedStreakParseBytes).toBeLessThan(jsonBytes);
    });

    it('逐语句汇总工具与实际写入一致', async () => {
        const results = await env.DB.batch([
            env.DB.prepare('SELECT COUNT(*) AS n FROM practice_answers'),
            env.DB.prepare('SELECT COUNT(*) AS n FROM user_question_state'),
        ]);
        const totals = sumD1Meta(results);
        expect(totals.statements).toBe(2);
        expect(totals.rowsWritten).toBe(0);
        expect(totals.rowsRead).toBeGreaterThanOrEqual(0);
    });
});
