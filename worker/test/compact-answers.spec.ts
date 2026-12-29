/**
 * 紧凑作答存储验收（迁移 0006）：
 *   - 新交卷只写 practice_sessions.answers_json，不写 practice_answers
 *   - 会话 JSON 保留提交顺序，回顾页与旧结构输出一致
 *   - 历史会话（answers_json 为 NULL，明细在 practice_answers）仍可读取
 */

import { describe, it, expect } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { BASE, loginAs, nextTestIp, seedLargeBank } from './helpers';

describe('紧凑作答存储', () => {
    it('300 题交卷不写 practice_answers，Rows Written 较逐题明细显著下降', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { byType } = await seedLargeBank(env.DB, 500);
        const ids = byType.single!.slice(0, 300);
        const answers = ids.map((qid, i) => ({ question_id: qid, selected: i < 30 ? 1 : 0 }));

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
        const body = (await res.json()) as { session_id: number };
        const rowsWritten = Number(res.headers.get('X-D1-Rows-Written') ?? 0);

        // 逐题明细方案同样的 300 题约 1824 rows written；紧凑方案省 3 rows/题
        expect(rowsWritten).toBeLessThan(1100);
        const legacy = await env.DB.prepare('SELECT COUNT(*) AS n FROM practice_answers')
            .first<{ n: number }>();
        expect(legacy?.n).toBe(0);

        const session = await env.DB.prepare('SELECT answers_json FROM practice_sessions WHERE id = ?')
            .bind(body.session_id)
            .first<{ answers_json: string }>();
        const parsed = JSON.parse(session!.answers_json) as {
            version: number;
            answers: Array<{ question_id: number; selected_answer: string; is_correct: number }>;
        };
        expect(parsed.version).toBe(1);
        expect(parsed.answers.map((a) => a.question_id)).toEqual(ids);

        // 回顾接口输出顺序与判分保持一致
        const detail = await SELF.fetch(BASE + `/api/sessions/${body.session_id}`, {
            headers: { Cookie: cookie, 'CF-Connecting-IP': nextTestIp() },
        });
        expect(detail.status).toBe(200);
        const detailBody = (await detail.json()) as { answers: Array<{ question_id: number }> };
        expect(detailBody.answers.map((a) => a.question_id)).toEqual(ids);
    });

    it('历史会话（answers_json 为 NULL）仍能从 practice_answers 回退读取', async () => {
        const { cookie, userId } = await loginAs('u1', 'pass1234');
        const { bankId, questionIds } = await (async () => {
            const helper = await import('./helpers');
            return helper.createBankWithQuestions(helper.SAMPLE_QUESTIONS);
        })();

        const inserted = await env.DB.prepare(
            `INSERT INTO practice_sessions
               (user_id, bank_id, mode, total_count, correct_count, wrong_count,
                unanswered_count, submitted_at, answers_json)
             VALUES (?, ?, 'random', 1, 1, 0, 0, '2026-01-01 00:00:00', NULL)`,
        )
            .bind(userId, bankId)
            .run();
        await env.DB.prepare(
            `INSERT INTO practice_answers
               (session_id, question_id, selected_answer, correct_answer, is_correct)
             VALUES (?, ?, '1', '1', 1)`,
        )
            .bind(inserted.meta.last_row_id, questionIds[0]!)
            .run();

        const detail = await SELF.fetch(BASE + `/api/sessions/${inserted.meta.last_row_id}`, {
            headers: { Cookie: cookie, 'CF-Connecting-IP': nextTestIp() },
        });
        expect(detail.status).toBe(200);
        const body = (await detail.json()) as {
            answers: Array<{ question_id: number; selected_answer: number; correct_answer: number }>;
        };
        expect(body.answers).toHaveLength(1);
        expect(body.answers[0]!.selected_answer).toBe(1);
        expect(body.answers[0]!.correct_answer).toBe(1);
    });
});
