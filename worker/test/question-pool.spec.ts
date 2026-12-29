/**
 * 候选 ID 池验收：无重复抽题、仅未答过滤、题目增删改后池同步。
 */

import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { createBankWithQuestions, loginAs, post, SAMPLE_QUESTIONS } from './helpers';
import { loadPoolIds, sampleDistinct } from '../src/lib/question-pool';
import { recountBank } from '../src/lib/banks';

describe('候选 ID 池', () => {
    it('sampleDistinct 不重复、保留无偏 size', () => {
        const ids = Array.from({ length: 100 }, (_, i) => i);
        for (let round = 0; round < 20; round++) {
            const picked = sampleDistinct(ids, 20);
            expect(picked).toHaveLength(20);
            expect(new Set(picked).size).toBe(20);
        }
        expect(sampleDistinct(ids, 200)).toHaveLength(100);
    });

    it('刷新后池与题目集合一致，抽题无重复', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { bankId, questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        const singles = await loadPoolIds(env.DB, bankId, 'single');
        expect(singles).toEqual([questionIds[0]]);

        const res = await post('/api/practice/pick', { bank_id: bankId, single_count: 1 }, cookie);
        expect(res.status).toBe(200);
        expect(res.data.questions).toHaveLength(1);
        expect(res.data.questions[0].id).toBe(questionIds[0]);
    });

    it('题目删除后池立即同步，不再抽到已删除题目', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { bankId, questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        await env.DB.prepare('DELETE FROM questions WHERE id = ?').bind(questionIds[0]!).run();
        await recountBank(env.DB, bankId);

        expect(await loadPoolIds(env.DB, bankId, 'single')).toEqual([]);
        const res = await post('/api/practice/pick', { bank_id: bankId, single_count: 1 }, cookie);
        expect(res.status).toBe(200);
        expect(res.data.questions).toEqual([]);
    });

    it('仅未答过滤与抽题池协同工作', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { bankId, questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        await post(
            '/api/practice/submit',
            {
                mode: 'random',
                answers: [
                    { question_id: questionIds[0]!, selected: 1 },
                    { question_id: questionIds[1]!, selected: [0, 2] },
                    { question_id: questionIds[2]!, selected: 0 },
                ],
            },
            cookie,
        );

        const res = await post(
            '/api/practice/pick',
            { bank_id: bankId, single_count: 1, only_unanswered: true },
            cookie,
        );
        expect(res.status).toBe(200);
        expect(res.data.questions).toEqual([]);
    });
});
