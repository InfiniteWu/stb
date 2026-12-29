/**
 * 交卷幂等与原子事务验收：
 *   - attempt 令牌签名、用户归属、有效期
 *   - 同内容重放返回原会话，不同内容返回 409
 *   - 过期后允许查回已有结果，不允许新建
 *   - batch 冲突时整批回滚，不留下部分写入
 */

import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { createBankWithQuestions, loginAs, post, SAMPLE_QUESTIONS } from './helpers';
import { digestSubmit, generateAttemptToken } from '../src/lib/attempt';

const SECRET = 'test-kdf-secret-with-enough-length';

describe('attempt 幂等', () => {
    it('同一 attempt 同内容重放返回原会话，不产生重复明细', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { bankId, questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        const answers = [
            { question_id: questionIds[0]!, selected: 1 },
            { question_id: questionIds[1]!, selected: [0, 2] },
        ];

        const pick = await post(
            '/api/practice/pick',
            { bank_id: bankId, single_count: 1, multiple_count: 1 },
            cookie,
        );
        expect(pick.status).toBe(200);
        const token = pick.data.attempt_token as string;
        expect(token.split('.')).toHaveLength(3);

        const first = await post('/api/practice/submit', { mode: 'random', answers, attempt_token: token }, cookie);
        expect(first.status).toBe(200);
        const replay = await post('/api/practice/submit', { mode: 'random', answers, attempt_token: token }, cookie);
        expect(replay.status).toBe(200);
        expect(replay.data.session_id).toBe(first.data.session_id);
        expect(replay.data.submitted_at).toBe(first.data.submitted_at);

        const sessions = await env.DB.prepare('SELECT COUNT(*) AS n FROM practice_sessions').first<{ n: number }>();
        const row = await env.DB.prepare('SELECT answers_json FROM practice_sessions')
            .first<{ answers_json: string }>();
        expect(sessions?.n).toBe(1);
        expect((JSON.parse(row!.answers_json) as { answers: unknown[] }).answers).toHaveLength(2);
    });

    it('同一 attempt 不同内容返回 409，不写入新会话', async () => {
        const { cookie, userId } = await loginAs('u1', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        const token = await generateAttemptToken(userId, { SERVER_KDF_SECRET: SECRET });

        const first = await post(
            '/api/practice/submit',
            { mode: 'random', answers: [{ question_id: questionIds[0]!, selected: 1 }], attempt_token: token },
            cookie,
        );
        expect(first.status).toBe(200);

        const conflict = await post(
            '/api/practice/submit',
            { mode: 'random', answers: [{ question_id: questionIds[0]!, selected: 0 }], attempt_token: token },
            cookie,
        );
        expect(conflict.status).toBe(409);
        expect(conflict.data.code).toBe('ATTEMPT_CONFLICT');

        const sessions = await env.DB.prepare('SELECT COUNT(*) AS n FROM practice_sessions').first<{ n: number }>();
        expect(sessions?.n).toBe(1);
    });

    it('伪造或他人 attempt 令牌被拒绝', async () => {
        const { cookie, userId } = await loginAs('u1', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        const otherUserToken = await generateAttemptToken(userId + 99, { SERVER_KDF_SECRET: SECRET });

        const res = await post(
            '/api/practice/submit',
            {
                mode: 'random',
                answers: [{ question_id: questionIds[0]!, selected: 1 }],
                attempt_token: otherUserToken,
            },
            cookie,
        );
        expect(res.status).toBe(400);
        expect(res.data.code).toBe('BAD_ATTEMPT_TOKEN');
    });

    it('过期 attempt 可查回已有结果，但不能新建会话', async () => {
        const { cookie, userId } = await loginAs('u1', 'pass1234');
        const { bankId, questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        // 签发 25 小时前已过期的令牌（TTL 为 24 小时）
        const expired = await generateAttemptToken(userId, { SERVER_KDF_SECRET: SECRET }, Date.now() - 25 * 3_600_000);
        const answers = [{ question_id: questionIds[0]!, selected: 1 }];

        const rejected = await post(
            '/api/practice/submit',
            { mode: 'random', answers, attempt_token: expired },
            cookie,
        );
        expect(rejected.status).toBe(400);
        expect(rejected.data.code).toBe('ATTEMPT_EXPIRED');

        // 预置一条已成功提交的同 attempt 会话，过期重试应返回该结果
        const digest = await digestSubmit('random', [
            { questionId: questionIds[0]!, selected: 1, shuffleToken: null },
        ]);
        const inserted = await env.DB.prepare(
            `INSERT INTO practice_sessions
               (user_id, bank_id, mode, total_count, correct_count, wrong_count,
                unanswered_count, submitted_at, attempt_id, submit_digest)
             VALUES (?, ?, 'random', 1, 1, 0, 0, '2026-01-01 00:00:00', ?, ?)`,
        )
            .bind(userId, bankId, expired, digest)
            .run();

        const replay = await post(
            '/api/practice/submit',
            { mode: 'random', answers, attempt_token: expired },
            cookie,
        );
        expect(replay.status).toBe(200);
        expect(replay.data.session_id).toBe(inserted.meta.last_row_id);
    });

    it('长时间练习（23 小时后）仍可正常交卷', async () => {
        const { cookie, userId } = await loginAs('u1', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        const token = await generateAttemptToken(
            userId,
            { SERVER_KDF_SECRET: SECRET },
            Date.now() - 23 * 3_600_000,
        );

        const res = await post(
            '/api/practice/submit',
            {
                mode: 'random',
                answers: [{ question_id: questionIds[0]!, selected: 1 }],
                attempt_token: token,
            },
            cookie,
        );
        expect(res.status).toBe(200);
        expect(res.data.total_count).toBe(1);
    });

    it('唯一约束冲突时整批原子回滚，不产生部分答案写入', async () => {
        const { cookie, userId } = await loginAs('u1', 'pass1234');
        const { bankId, questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        const token = await generateAttemptToken(userId, { SERVER_KDF_SECRET: SECRET });
        const answers = [{ question_id: questionIds[0]!, selected: 1 }];
        const digest = await digestSubmit('random', [
            { questionId: questionIds[0]!, selected: 1, shuffleToken: null },
        ]);

        // 模拟并发已完成提交：先占住 attempt_id
        await env.DB.prepare(
            `INSERT INTO practice_sessions
               (user_id, bank_id, mode, total_count, correct_count, wrong_count,
                unanswered_count, submitted_at, attempt_id, submit_digest)
             VALUES (?, ?, 'random', 1, 1, 0, 0, '2026-01-01 00:00:00', ?, ?)`,
        )
            .bind(userId, bankId, token, digest)
            .run();

        const res = await post('/api/practice/submit', { mode: 'random', answers, attempt_token: token }, cookie);
        expect(res.status).toBe(200);
        expect(res.data.submitted_at).toBe('2026-01-01 00:00:00');

        // batch 的首条 INSERT 失败后，后续错题/状态写入全部回滚
        const wb = await env.DB.prepare('SELECT COUNT(*) AS n FROM wrong_book').first<{ n: number }>();
        expect(wb?.n).toBe(0);
    });
});
