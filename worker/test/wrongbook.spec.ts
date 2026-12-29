/**
 * 错题本回归测试
 *
 * 重点：移出后能重新进入（旧实现因 INSERT OR IGNORE 与唯一约束冲突
 * 而永远加不回来）、按用户隔离计数（旧实现会统计到他人的作答）。
 */

import { describe, it, expect } from 'vitest';
import { loginAs, createBankWithQuestions, post, get, put, SAMPLE_QUESTIONS } from './helpers';

/** 读取错题本当前页条目 */
async function getWrongItems(cookie: string) {
    const res = await get('/api/wrongbook', cookie);
    return res.data.items as any[];
}

/** 提交单题作答 */
async function answerOne(cookie: string, questionId: number, selected: unknown) {
    return post(
        '/api/practice/submit',
        { mode: 'random', answers: [{ question_id: questionId, selected }] },
        cookie,
    );
}

describe('错题本', () => {
    it('答错自动进入错题本', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);

        await answerOne(cookie, questionIds[0]!, 0); // 正确答案是 1

        const wb = await getWrongItems(cookie);
        expect(wb).toHaveLength(1);
        expect(wb[0].question_id).toBe(questionIds[0]!);
        expect(wb[0].status).toBe('active');
    });

    it('首次入错题本时 correct_count 补算历史正确次数', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        const qid = questionIds[0]!;

        // 先在其他会话里答对 2 次（此时还没有 wrong_book 记录）
        await answerOne(cookie, qid, 1);
        await answerOne(cookie, qid, 1);
        expect(await getWrongItems(cookie)).toHaveLength(0);

        // 第一次答错入错题本：correct_count 应补算为 2，而不是 0
        await answerOne(cookie, qid, 0);
        const wb = await getWrongItems(cookie);
        expect(wb).toHaveLength(1);
        expect(wb[0].error_count).toBe(1);
        expect(wb[0].correct_count).toBe(2);
        expect(wb[0].streak).toBe(0);

        // 再答对一次：增量路径正常累加
        await answerOne(cookie, qid, 1);
        const after = (await getWrongItems(cookie))[0];
        expect(after.correct_count).toBe(3);
        expect(after.streak).toBe(1);
    });

    it('从未答对过的题首次入错题本 correct_count 为 0', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);

        await answerOne(cookie, questionIds[0]!, 0);
        const wb = await getWrongItems(cookie);
        expect(wb[0].correct_count).toBe(0);
        expect(wb[0].error_count).toBe(1);
    });

    it('移出后再次答错能重新进入（旧实现永远加不回来）', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        const qid = questionIds[0]!;

        // 1) 答错 → 进入错题本
        await answerOne(cookie, qid, 0);
        const wb1 = await getWrongItems(cookie);
        expect(wb1).toHaveLength(1);
        const entryId = wb1[0].id;

        // 2) 手动移出
        const removed = await put(`/api/wrongbook/${entryId}/remove`, {}, cookie);
        expect(removed.status).toBe(200);
        const wb2 = await getWrongItems(cookie);
        expect(wb2).toHaveLength(0);

        // 3) 再次答错 → 必须重新出现
        await answerOne(cookie, qid, 0);
        const wb3 = await getWrongItems(cookie);
        expect(wb3).toHaveLength(1);
        expect(wb3[0].question_id).toBe(qid);
        expect(wb3[0].status).toBe('active');
    });

    it('连续答对 5 次自动移出错题本', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        const qid = questionIds[0]!;

        // 该题正确答案是 1，先答 0 制造一次错误
        await answerOne(cookie, qid, 0);
        expect(await getWrongItems(cookie)).toHaveLength(1);

        // 连续答对 5 次
        for (let i = 0; i < 5; i++) {
            const r = await answerOne(cookie, qid, 1);
            expect(r.status).toBe(200);
        }

        const wb = await getWrongItems(cookie);
        expect(wb).toHaveLength(0);
    });

    it('中间夹一次答错则不满足连续 5 次', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        const qid = questionIds[0]!;

        await answerOne(cookie, qid, 0); // 错
        for (let i = 0; i < 3; i++) await answerOne(cookie, qid, 1); // 对对对
        await answerOne(cookie, qid, 0); // 错 —— 打断连续
        for (let i = 0; i < 3; i++) await answerOne(cookie, qid, 1); // 对对对

        // 最近 5 次里含有一次错误，不应被移出
        const wb = await getWrongItems(cookie);
        expect(wb).toHaveLength(1);
    });

    it('连续答对不足 5 次不移出', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        const qid = questionIds[0]!;

        await answerOne(cookie, qid, 0);
        for (let i = 0; i < 4; i++) {
            await answerOne(cookie, qid, 1);
        }

        const wb = await getWrongItems(cookie);
        expect(wb).toHaveLength(1);
    });

    it('界面显示的「连续正确」是当前连续数，答错即归零（此前显示的是历史累计）', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        const qid = questionIds[0]!;

        await answerOne(cookie, qid, 0); // 错
        for (let i = 0; i < 3; i++) await answerOne(cookie, qid, 1); // 对对对
        expect((await getWrongItems(cookie))[0].streak).toBe(3);

        // 又答错 → 当前连续数归零；历史累计仍是 3（这正是之前界面显示错的地方）
        await answerOne(cookie, qid, 0);
        const after = (await getWrongItems(cookie))[0];
        expect(after.streak).toBe(0);
        expect(after.correct_count).toBe(3);

        // 必须重新连对 5 次才会移出：4 次还不够
        for (let i = 0; i < 4; i++) await answerOne(cookie, qid, 1);
        expect(await getWrongItems(cookie)).toHaveLength(1);

        await answerOne(cookie, qid, 1); // 第 5 次
        expect(await getWrongItems(cookie)).toHaveLength(0);
    });

    it('未作答会打断连续数（与服务端「最近 5 次全对」的口径一致）', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        const qid = questionIds[0]!;

        await answerOne(cookie, qid, 0);
        for (let i = 0; i < 3; i++) await answerOne(cookie, qid, 1);
        await answerOne(cookie, qid, null); // 跳过不算答对，连续中断
        expect((await getWrongItems(cookie))[0].streak).toBe(0);
    });

    it('error_count / correct_count 按用户隔离（旧实现会串到他人数据）', async () => {
        const alice = await loginAs('alice', 'pass1234');
        const bob = await loginAs('bob', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        const qid = questionIds[0]!;

        // Alice 答错 3 次
        for (let i = 0; i < 3; i++) await answerOne(alice.cookie, qid, 0);

        // Bob 只答错 1 次
        await answerOne(bob.cookie, qid, 0);

        const aliceWb = await getWrongItems(alice.cookie);
        const bobWb = await getWrongItems(bob.cookie);

        expect(aliceWb[0].error_count).toBe(3);
        expect(bobWb[0].error_count).toBe(1);
    });

    it('列表分页与总数正确，per_page 上限钳制', async () => {
        const { cookie } = await loginAs('u1', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);
        const { questionIds: moreIds } = await createBankWithQuestions(
            Array.from({ length: 6 }, () => SAMPLE_QUESTIONS[0]!),
            '分页题库',
        );
        for (const qid of [...questionIds.slice(0, 1), ...moreIds]) {
            await answerOne(cookie, qid, 0);
        }

        const p1 = await get('/api/wrongbook?page=1&per_page=3', cookie);
        expect(p1.data.total).toBe(7);
        expect(p1.data.page).toBe(1);
        expect(p1.data.per_page).toBe(3);
        expect(p1.data.items).toHaveLength(3);

        const p3 = await get('/api/wrongbook?page=3&per_page=3', cookie);
        expect(p3.data.items).toHaveLength(1);
        const seen = [...p1.data.items, ...p3.data.items].map((r: any) => r.id);
        expect(new Set(seen).size).toBe(4);

        const capped = await get('/api/wrongbook?page=1&per_page=999', cookie);
        expect(capped.data.per_page).toBe(100);
    });

    it('看不到他人的错题', async () => {
        const alice = await loginAs('alice', 'pass1234');
        const bob = await loginAs('bob', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);

        await answerOne(alice.cookie, questionIds[0]!, 0);

        const bobWb = await getWrongItems(bob.cookie);
        expect(bobWb).toHaveLength(0);
    });

    it('取单条错题时不能越权访问他人的记录', async () => {
        const alice = await loginAs('alice', 'pass1234');
        const bob = await loginAs('bob', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);

        await answerOne(alice.cookie, questionIds[0]!, 0);
        const aliceWb = await getWrongItems(alice.cookie);
        const entryId = aliceWb[0].id;

        const res = await get(`/api/wrongbook/${entryId}`, bob.cookie);
        expect(res.status).toBe(404);
    });

    it('移出他人的错题返回 404', async () => {
        const alice = await loginAs('alice', 'pass1234');
        const bob = await loginAs('bob', 'pass1234');
        const { questionIds } = await createBankWithQuestions(SAMPLE_QUESTIONS);

        await answerOne(alice.cookie, questionIds[0]!, 0);
        const entryId = (await getWrongItems(alice.cookie))[0].id;

        const res = await put(`/api/wrongbook/${entryId}/remove`, {}, bob.cookie);
        expect(res.status).toBe(404);

        // Alice 的记录应仍然存在
        expect((await getWrongItems(alice.cookie))).toHaveLength(1);
    });
});
