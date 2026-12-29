/**
 * 练习 API
 *
 *   POST /api/practice/pick        按题型抽题（only_unanswered=true 时只抽未答过的题）
 *   POST /api/practice/pick-wrong  从错题本抽题
 *   POST /api/practice/submit      提交并服务端判分（作答过的题记入答题状态）
 *   GET  /api/practice/state       答题状态：?bank_id=N 查单库明细（含各题型），缺省查全库汇总
 *   POST /api/practice/state/clear 清空某库的答题状态
 *
 * 重要契约变更：抽题接口**不再返回 answer / explanation**。
 * 旧实现把正确答案随题下发（因为判分在前端），任何人打开开发者工具即可看到答案。
 * 现在判分在服务端，复习时才通过 /api/sessions/:id 返回答案与解析。
 */

import { Hono } from 'hono';
import type { AppBindings, QuestionType } from '../types';
import { ApiError, badRequest, readJson } from '../lib/json';
import {
  digestSubmit,
  generateAttemptToken,
  isAttemptConflict,
  verifyAttemptToken,
} from '../lib/attempt';
import {
  gradeAnswer,
  isUnanswered,
  normalizeSelected,
  parseCorrectAnswer,
  serializeSelected,
} from '../lib/grade';
import { applyPermutation, shuffleIndices, signPermutation, unmapSelection, verifyPermutation } from '../lib/shuffle';
import { QUESTION_TYPES } from '../lib/validate';
import { toBeijingStamp } from '../lib/time';
import { parseIntId } from '../lib/ids';
import { loadPoolIds, sampleDistinct } from '../lib/question-pool';
import { requireKdfSecret } from '../lib/password';
import { currentAuth, csrfGuard, requireLogin } from '../middleware/auth';
import { chargeWeighted } from '../middleware/rate-limit';

export const practiceRoutes = new Hono<AppBindings>();

/**
 * D1 单条 SQL 最多 100 个绑定参数（见 D1 Limits），IN (...) 与多值写入必须分片。
 * db.batch() 中每条语句仍受此限制，但整个 batch 只占 1 次 subrequest，
 * 且在一个 SQLite 事务内原子提交/回滚。
 */
const IN_CHUNK_SIZE = 100;
/** 带固定参数的 IN 查询分片大小（N + 2 <= 100） */
const IN_CHUNK_WITH_USER = 99;
/** user_question_state：每条占 4 个参数，25 行 = 100 */
const STATE_PER_STATEMENT = 25;
/** wrong_book UPSERT：每条占 5 个参数（含历史 correct_count），20 行 = 100 */
const WRONG_UPSERT_PER_STATEMENT = 20;

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
/**
 * 置换签名密钥。与 KDF 密钥复用同一个 secret，用途已由消息前缀区分；
 * 缺失时同样直接报错，不做静默降级（见 requireKdfSecret）。
 */
function shuffleSecret(env: AppBindings['Bindings']): string {
  return requireKdfSecret(env) + ':shuffle';
}

/** 抽题时下发的题目形状：不含答案与解析 */
interface PickedQuestion {
  id: number;
  bank_id: number;
  type: QuestionType;
  stem: string;
  options: string[];
  shuffle_token?: string;
}

interface RawQuestion {
  id: number;
  bank_id: number;
  type: QuestionType;
  stem: string;
  options: string;
  answer: string;
  explanation: string | null;
}

interface AttemptSessionRow {
  id: number;
  total_count: number;
  correct_count: number;
  wrong_count: number;
  unanswered_count: number;
  submitted_at: string;
  submit_digest: string | null;
}

function shapeSubmitResult(row: AttemptSessionRow) {
  return {
    session_id: row.id,
    total_count: row.total_count,
    correct_count: row.correct_count,
    wrong_count: row.wrong_count,
    unanswered_count: row.unanswered_count,
    accuracy: row.total_count > 0 ? row.correct_count / row.total_count : 0,
    submitted_at: row.submitted_at,
  };
}

function parseCount(raw: unknown, fallback = 0): number {
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

/** 构造下发给客户端的题目；shuffle 时重排选项并附签名置换 token */
async function toPickedQuestion(
  q: RawQuestion,
  secret: string,
  shuffle: boolean,
): Promise<PickedQuestion> {
  let options: string[];
  try {
    const parsed = JSON.parse(q.options);
    options = Array.isArray(parsed) ? (parsed as string[]) : [];
  } catch {
    options = [];
  }

  const base: PickedQuestion = {
    id: q.id,
    bank_id: q.bank_id,
    type: q.type,
    stem: q.stem,
    options,
  };

  if (!shuffle || options.length < 2) return base;

  const perm = shuffleIndices(options.length);
  base.options = applyPermutation(options, perm);
  base.shuffle_token = await signPermutation(secret, q.id, perm);

  return base;
}

// ── 抽题 ─────────────────────────────────────────────────────
practiceRoutes.post('/pick', csrfGuard, requireLogin, async (c) => {
  const { user } = currentAuth(c);
  const body = await readJson<Record<string, unknown>>(c);

  const bankId = parseIntId(String(body.bank_id ?? ''));
  if (bankId === null) throw badRequest('缺少题库 ID');

  const bank = await c.env.DB.prepare('SELECT id FROM question_banks WHERE id = ?')
    .bind(bankId)
    .first();
  if (!bank) throw badRequest('题库不存在', 'BANK_NOT_FOUND');

  const wanted: Array<{ type: QuestionType; count: number }> = QUESTION_TYPES.map((type) => ({
    type,
    count: parseCount(body[`${type}_count`], 0),
  }));

  const totalWanted = wanted.reduce((sum, w) => sum + w.count, 0);
  if (totalWanted <= 0) throw badRequest('请至少选择一道题目');
  await chargeWeighted(c, 'practice:pick', totalWanted);

  // 仅未答：排除该用户已作答过的题目（子查询不占绑定参数名额）
  const onlyUnanswered = body.only_unanswered === true;
  const shuffle = body.shuffle_options === true;
  const secret = shuffleSecret(c.env);
  const questions: PickedQuestion[] = [];

  // 优先从维护好的候选 ID 池无偏取样，按主键取题（只读实际抽到的行）；
  // 池缺失（如直接写库尚未刷新）时回退到旧查询，保证行为不退化。
  const answeredIds = onlyUnanswered
    ? new Set(
        (
          await c.env.DB.prepare('SELECT question_id FROM user_question_state WHERE user_id = ?')
            .bind(user.id)
            .all<{ question_id: number }>()
        ).results?.map((r) => r.question_id) ?? [],
      )
    : null;

  for (const { type, count } of wanted) {
    if (count === 0) continue;

    const poolIds = await loadPoolIds(c.env.DB, bankId, type);
    if (poolIds !== null) {
      const candidates = answeredIds ? poolIds.filter((id) => !answeredIds.has(id)) : poolIds;
      const chosen = sampleDistinct(candidates, count);
      for (const idChunk of chunk(chosen, IN_CHUNK_SIZE)) {
        const placeholders = idChunk.map(() => '?').join(',');
        const { results } = await c.env.DB.prepare(
          `SELECT * FROM questions WHERE id IN (${placeholders})`,
        )
          .bind(...idChunk)
          .all<RawQuestion>();
        for (const row of results ?? []) {
          questions.push(await toPickedQuestion(row, secret, shuffle));
        }
      }
      continue;
    }

    // 回退路径：ORDER BY RANDOM() 会扫描该题型全部行，仅作兜底
    const sql = onlyUnanswered
      ? `SELECT * FROM questions
          WHERE bank_id = ? AND type = ?
            AND id NOT IN (SELECT question_id FROM user_question_state WHERE user_id = ?)
          ORDER BY RANDOM() LIMIT ?`
      : 'SELECT * FROM questions WHERE bank_id = ? AND type = ? ORDER BY RANDOM() LIMIT ?';
    const binds = onlyUnanswered ? [bankId, type, user.id, count] : [bankId, type, count];

    const { results } = await c.env.DB.prepare(sql).bind(...binds).all<RawQuestion>();

    for (const row of results ?? []) {
      questions.push(await toPickedQuestion(row, secret, shuffle));
    }
  }

  if ((body.mode ?? 'random') === 'random') {
    for (let i = questions.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = questions[i]!;
      questions[i] = questions[j]!;
      questions[j] = tmp;
    }
  }

  return c.json({
    bank_id: bankId,
    questions,
    total: questions.length,
    mode: (body.mode ?? 'random') === 'random' ? 'random' : 'sequential',
    attempt_token: await generateAttemptToken(user.id, c.env),
  });
});

// ── 从错题本抽题 ─────────────────────────────────────────────
practiceRoutes.post('/pick-wrong', csrfGuard, requireLogin, async (c) => {
  const { user } = currentAuth(c);
  const body = await readJson<Record<string, unknown>>(c);

  const count = Math.max(parseCount(body.count, 10) || 10, 1);
  await chargeWeighted(c, 'practice:pick-wrong', count);

  // 旧实现用 `if ($bankId)` 判断，使 bank_id=0 被当作「未提供」而静默忽略；
  // 这里显式区分 undefined 与非法值。
  const conditions = ["wb.user_id = ?", "wb.status = 'active'"];
  const params: unknown[] = [user.id];

  if (body.bank_id !== undefined && body.bank_id !== null) {
    const bankId = parseIntId(String(body.bank_id));
    if (bankId === null) throw badRequest('bank_id 不合法');
    conditions.push('wb.bank_id = ?');
    params.push(bankId);
  }

  // 错题候选集是用户维度动态的，不能复用题库池；
  // 先只取 active 的 question_id（命中索引），无偏取样后再按主键取题。
  const { results: candidates } = await c.env.DB.prepare(
    `SELECT wb.question_id FROM wrong_book wb
     WHERE ${conditions.join(' AND ')}`,
  )
    .bind(...params)
    .all<{ question_id: number }>();

  const chosen = sampleDistinct(
    candidates?.map((r) => r.question_id) ?? [],
    count,
  );

  const secret = shuffleSecret(c.env);
  const questions: PickedQuestion[] = [];
  for (const idChunk of chunk(chosen, IN_CHUNK_SIZE)) {
    const placeholders = idChunk.map(() => '?').join(',');
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM questions WHERE id IN (${placeholders})`,
    )
      .bind(...idChunk)
      .all<RawQuestion>();
    for (const row of results ?? []) {
      questions.push(await toPickedQuestion(row, secret, false));
    }
  }

  return c.json({
    questions,
    total: questions.length,
    mode: 'wrongbook',
    attempt_token: await generateAttemptToken(user.id, c.env),
  });
});

// ── 提交 ─────────────────────────────────────────────────────
//
// 契约：{ mode, answers: [{ question_id, selected, shuffle_token? }] }
// 不再接受 bank_id 与 is_correct —— bank 由题目自行推导，对错由服务端裁定。
practiceRoutes.post('/submit', csrfGuard, requireLogin, async (c) => {
  const { user } = currentAuth(c);
  const body = await readJson<Record<string, unknown>>(c);

  const rawAnswers = body.answers;
  if (!Array.isArray(rawAnswers) || rawAnswers.length === 0) {
    throw badRequest('缺少作答数据');
  }

  const modeRaw = typeof body.mode === 'string' ? body.mode : 'random';
  const mode = ['random', 'wrongbook', 'sequential'].includes(modeRaw) ? modeRaw : 'random';

  // 解析作答项，收集题目 ID
  const parsed = rawAnswers.map((raw) => {
    const a = (raw ?? {}) as Record<string, unknown>;
    const qid = parseIntId(String(a.question_id ?? ''));
    if (qid === null) throw badRequest('question_id 不合法');
    return {
      questionId: qid,
      selected: normalizeSelected(a.selected),
      shuffleToken: typeof a.shuffle_token === 'string' ? a.shuffle_token : null,
    };
  });

  // 入口按题去重：同题同答案可折叠（网络重试），同题不同答案拒绝 400，
  // 既修复 SQLite `ON CONFLICT DO UPDATE ... a second time`，也不静默吞掉冲突答案。
  // 必须在判分与所有写入之前完成。
  const byQuestion = new Map<
    number,
    { selected: number | number[] | null; shuffleToken: string | null; key: string }
  >();
  for (const item of parsed) {
    const canonical =
      Array.isArray(item.selected)
        ? [...new Set(item.selected)].sort((a, b) => a - b)
        : item.selected;
    const key = JSON.stringify([canonical, item.shuffleToken]);
    const prev = byQuestion.get(item.questionId);
    if (prev) {
      if (prev.key !== key) throw badRequest('同一题出现冲突答案', 'DUPLICATE_CONFLICT');
      continue;
    }
    byQuestion.set(item.questionId, {
      selected: item.selected,
      shuffleToken: item.shuffleToken,
      key,
    });
  }
  const items = [...byQuestion.entries()].map(([questionId, { selected, shuffleToken }]) => ({
    questionId,
    selected,
    shuffleToken,
  }));
  await chargeWeighted(c, 'practice:submit', items.length);

  // attempt 令牌：客户端可传入抽题时签发的 token 以支持幂等重放；
  // 老客户端不传时由服务端临时签发，同样享受原子 batch 与幂等保护。
  const nowMs = Date.now();
  const submittedAt = toBeijingStamp(nowMs);
  const providedAttempt =
    typeof body.attempt_token === 'string' && body.attempt_token.length > 0
      ? body.attempt_token
      : null;
  let attemptExpired = false;
  if (providedAttempt) {
    const check = await verifyAttemptToken(providedAttempt, user.id, c.env, nowMs);
    if (!check.valid) throw badRequest('attempt 凭证不合法', 'BAD_ATTEMPT_TOKEN');
    attemptExpired = check.expired;
  }
  const digest = await digestSubmit(mode, items);

  // 过期 attempt 只允许取回已成功提交的历史结果，不允许创建新会话
  if (attemptExpired && providedAttempt) {
    const existing = await c.env.DB.prepare(
      `SELECT id, total_count, correct_count, wrong_count, unanswered_count,
              submitted_at, submit_digest
       FROM practice_sessions WHERE user_id = ? AND attempt_id = ?`,
    )
      .bind(user.id, providedAttempt)
      .first<AttemptSessionRow>();
    if (!existing) throw badRequest('attempt 已过期，请重新抽题', 'ATTEMPT_EXPIRED');
    if (existing.submit_digest !== digest) {
      throw new ApiError(409, 'ATTEMPT_CONFLICT', '同一 attempt 的提交内容不一致');
    }
    return c.json(shapeSubmitResult(existing));
  }

  // 按题目 ID 取回题目：D1 单条查询最多 100 个绑定参数，
  // 超过 100 题时必须分片查询（旧的 100 题上限正好卡在这个边界上）。
  const uniqueIds = [...new Set(items.map((i) => i.questionId))];
  const questionById = new Map<number, RawQuestion>();
  for (const idChunk of chunk(uniqueIds, IN_CHUNK_SIZE)) {
    const placeholders = idChunk.map(() => '?').join(',');
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM questions WHERE id IN (${placeholders})`,
    )
      .bind(...idChunk)
      .all<RawQuestion>();
    for (const q of results ?? []) questionById.set(q.id, q);
  }

  const secret = shuffleSecret(c.env);

  let correctCount = 0;
  let wrongCount = 0;
  let unansweredCount = 0;

  // 先算出每题的判定结果与收敛后的「原始下标答案」
  const graded: Array<{
    questionId: number;
    selectedJson: string | null;
    correctJson: string;
    isCorrect: number | null;
    answered: boolean;
    bankId: number;
  }> = [];

  for (const item of items) {
    const q = questionById.get(item.questionId);
    if (!q) continue; // 题目已被删除，跳过

    const correct = parseCorrectAnswer(q.answer);
    if (correct === null) continue;

    let selected = item.selected;

    // 若抽题时打乱了选项，先把选择映射回原始下标
    if (item.shuffleToken) {
      let optionCount = 0;
      try {
        const parsed = JSON.parse(q.options);
        optionCount = Array.isArray(parsed) ? parsed.length : 0;
      } catch {
        optionCount = 0;
      }
      const perm = await verifyPermutation(secret, q.id, item.shuffleToken, optionCount);
      if (!perm) throw badRequest('选项乱序凭证不合法', 'BAD_SHUFFLE_TOKEN');
      if (!isUnanswered(selected)) {
        selected = unmapSelection(selected as number | number[], perm);
      }
    }

    const answered = !isUnanswered(selected);
    const isCorrect = gradeAnswer(q.type, correct, selected);

    // 未作答按答错处理：计入 wrong_count，并进入错题本。
    // unansweredCount 仍单独统计 —— 它现在是「错误」的子集（其中几道是没答的），
    // 所以「正确 + 错误 = 总题数」依然成立，界面把它显示为「其中未答」。
    if (!answered) unansweredCount++;
    if (answered && isCorrect) correctCount++;
    else wrongCount++;

    graded.push({
      questionId: q.id,
      selectedJson: serializeSelected(selected),
      correctJson: JSON.stringify(correct),
      // 未作答也记 0（旧实现记 null）。历史数据里的 null 仍按「未作答」读，
      // 详情页因此改为依据 selected_answer 是否为空来判断，不再依赖 is_correct。
      isCorrect: answered && isCorrect ? 1 : 0,
      answered,
      bankId: q.bank_id,
    });
  }

  if (graded.length === 0) throw badRequest('没有可判分的题目');

  const total = graded.length;

  // 会话归属题库：单一题库则记该库；跨题库错题练习则记 NULL
  const bankIds = [...new Set(graded.map((g) => g.bankId))];
  const sessionBankId = bankIds.length === 1 ? bankIds[0]! : null;

  const attemptToken = providedAttempt ?? (await generateAttemptToken(user.id, c.env, nowMs));

  // 紧凑作答明细：按提交顺序存进会话 JSON（含 version），
  // 不再逐题写 practice_answers（每题省 3 rows written 的表+索引开销）。
  const answersJson = JSON.stringify({
    version: 1,
    answers: graded.map((g) => ({
      question_id: g.questionId,
      selected_answer: g.selectedJson,
      correct_answer: g.correctJson,
      is_correct: g.isCorrect,
    })),
  });

  // ── 单次原子 batch 写入 ──
  // session(JSON 明细) / 错题汇总 / streak 移出 / 答题状态在同一事务内提交。
  const statements: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `INSERT INTO practice_sessions
         (user_id, bank_id, mode, total_count, correct_count, wrong_count,
          unanswered_count, submitted_at, attempt_id, submit_digest, answers_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      user.id,
      sessionBankId,
      mode,
      total,
      correctCount,
      wrongCount,
      unansweredCount,
      submittedAt,
      attemptToken,
      digest,
      answersJson,
    ),
  ];

  // 答错 → UPSERT 加入/重新激活错题本并累加错误数、归零 streak
  const wrongQuestions = graded.filter((g) => g.isCorrect === 0);

  // 首次插入错题本时 correct_count 不能写死 0：用户此前可能已答对过该题。
  // 0006 迁移已把全部历史（含 practice_answers 回填）收进 answers_json，
  // 这里按题目 ID 一次批量聚合历史正确次数，避免逐题查询。
  // 本次会话在 batch 执行时才写入，聚合不会把本次作答算进去。
  const historyCorrect = new Map<number, number>();
  const wrongIds = [...new Set(wrongQuestions.map((w) => w.questionId))];
  for (const idChunk of chunk(wrongIds, IN_CHUNK_WITH_USER)) {
    const inList = idChunk.map(() => '?').join(',');
    const { results } = await c.env.DB.prepare(
      `SELECT CAST(je.value->>'$.question_id' AS INTEGER) AS question_id,
              COUNT(*) AS n
         FROM practice_sessions ps,
              json_each(ps.answers_json, '$.answers') je
        WHERE ps.user_id = ?
          AND ps.answers_json IS NOT NULL
          AND CAST(je.value->>'$.question_id' AS INTEGER) IN (${inList})
        GROUP BY 1`,
    )
      .bind(user.id, ...idChunk)
      .all<{ question_id: number; n: number }>();
    for (const r of results ?? []) historyCorrect.set(r.question_id, r.n);
  }

  for (const wChunk of chunk(wrongQuestions, WRONG_UPSERT_PER_STATEMENT)) {
    const values = wChunk
      .map(() => "(?, ?, ?, 'active', ?, NULL, 1, ?, 0)")
      .join(',');
    const binds: unknown[] = [];
    for (const g of wChunk)
      binds.push(user.id, g.questionId, g.bankId, submittedAt, historyCorrect.get(g.questionId) ?? 0);
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO wrong_book
           (user_id, question_id, bank_id, status, added_at, removed_at,
            error_count, correct_count, streak)
         VALUES ${values}
         ON CONFLICT (user_id, question_id, bank_id)
         DO UPDATE SET status = 'active', added_at = excluded.added_at, removed_at = NULL,
                       error_count = wrong_book.error_count + 1, streak = 0`,
      ).bind(...binds),
    );
  }

  // 答对 → 在已有错题记录上累加正确数与当前连续答对数（按题库分组，IN <= 98 + 2 参数）
  const correctByBank = new Map<number, number[]>();
  for (const g of graded) {
    if (g.isCorrect === 1) {
      const list = correctByBank.get(g.bankId) ?? [];
      list.push(g.questionId);
      correctByBank.set(g.bankId, list);
    }
  }
  for (const [bid, qids] of correctByBank) {
    for (const idChunk of chunk(qids, IN_CHUNK_WITH_USER - 1)) {
      const inList = idChunk.map(() => '?').join(',');
      statements.push(
        c.env.DB.prepare(
          `UPDATE wrong_book
              SET correct_count = correct_count + 1, streak = streak + 1
            WHERE user_id = ? AND bank_id = ? AND question_id IN (${inList})`,
        ).bind(user.id, bid, ...idChunk),
      );
    }
  }

  // 连续答对 5 次 → 自动移出（streak 已在事务内更新完毕，单条语句完成）
  if (correctByBank.size > 0) {
    statements.push(
      c.env.DB.prepare(
        `UPDATE wrong_book SET status = 'removed', removed_at = ?
         WHERE user_id = ? AND status = 'active' AND streak >= 5`,
      ).bind(submittedAt, user.id),
    );
  }

  // 真正给出选项的作答记为「已答」（selected_answer 为 NULL 或 '[]' 的不记）
  const answered = graded.filter(
    (g) => g.selectedJson !== null && g.selectedJson !== '[]',
  );
  for (const sChunk of chunk(answered, STATE_PER_STATEMENT)) {
    const values = sChunk.map(() => '(?, ?, ?, ?)').join(',');
    const binds: unknown[] = [];
    for (const g of sChunk) binds.push(user.id, g.questionId, g.bankId, submittedAt);
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO user_question_state (user_id, question_id, bank_id, answered_at)
         VALUES ${values}
         ON CONFLICT (user_id, question_id)
         DO UPDATE SET bank_id = excluded.bank_id, answered_at = excluded.answered_at`,
      ).bind(...binds),
    );
  }

  let batchResults: D1Result[];
  try {
    batchResults = await c.env.DB.batch(statements);
  } catch (err) {
    // 唯一约束冲突：同一 attempt 已有成功提交。摘要一致返回原结果，否则 409。
    if (isAttemptConflict(err)) {
      const existing = await c.env.DB.prepare(
        `SELECT id, total_count, correct_count, wrong_count, unanswered_count,
                submitted_at, submit_digest
         FROM practice_sessions WHERE user_id = ? AND attempt_id = ?`,
      )
        .bind(user.id, attemptToken)
        .first<AttemptSessionRow>();
      if (existing && existing.submit_digest === digest) {
        return c.json(shapeSubmitResult(existing));
      }
      throw new ApiError(409, 'ATTEMPT_CONFLICT', '同一 attempt 的提交内容不一致');
    }
    throw err;
  }

  const sessionId = batchResults[0]?.meta?.last_row_id;
  if (typeof sessionId !== 'number') {
    throw new Error('交卷事务未返回会话 ID');
  }

  return c.json({
    session_id: sessionId,
    total_count: total,
    correct_count: correctCount,
    wrong_count: wrongCount,
    unanswered_count: unansweredCount,
    accuracy: total > 0 ? correctCount / total : 0,
    submitted_at: submittedAt,
    attempt_token: attemptToken,
  });
});

// ── 答题状态查询 ─────────────────────────────────────────────
//
//   GET /api/practice/state?bank_id=N  单库明细：
//     { bank_id, total, answered, unanswered,
//       by_type: { single: { total, answered, unanswered }, ... } }
//   GET /api/practice/state            全库汇总（题库列表页用）：
//     { banks: [{ bank_id, answered }] }，未答数由前端按 total - answered 推导
practiceRoutes.get('/state', requireLogin, async (c) => {
  const { user } = currentAuth(c);
  const bankIdRaw = c.req.query('bank_id');

  // 全库汇总：每个库一行已答数
  if (bankIdRaw === undefined || bankIdRaw === '') {
    const { results } = await c.env.DB.prepare(
      'SELECT bank_id, COUNT(*) AS n FROM user_question_state WHERE user_id = ? GROUP BY bank_id',
    )
      .bind(user.id)
      .all<{ bank_id: number; n: number }>();
    return c.json({
      banks: (results ?? []).map((r) => ({ bank_id: r.bank_id, answered: r.n })),
    });
  }

  const bankId = parseIntId(bankIdRaw);
  if (bankId === null) throw badRequest('bank_id 不合法');

  const bank = await c.env.DB.prepare(
    'SELECT question_count, single_count, multiple_count, truefalse_count FROM question_banks WHERE id = ?',
  )
    .bind(bankId)
    .first<{
      question_count: number;
      single_count: number;
      multiple_count: number;
      truefalse_count: number;
    }>();
  if (!bank) throw badRequest('题库不存在', 'BANK_NOT_FOUND');

  const { results } = await c.env.DB.prepare(
    `SELECT q.type AS type, COUNT(*) AS n
     FROM user_question_state s
     JOIN questions q ON q.id = s.question_id
     WHERE s.user_id = ? AND s.bank_id = ?
     GROUP BY q.type`,
  )
    .bind(user.id, bankId)
    .all<{ type: string; n: number }>();

  const answeredByType: Record<QuestionType, number> = { single: 0, multiple: 0, truefalse: 0 };
  for (const r of results ?? []) {
    if ((QUESTION_TYPES as readonly string[]).includes(r.type)) {
      answeredByType[r.type as QuestionType] = r.n;
    }
  }

  const byType = {} as Record<QuestionType, { total: number; answered: number; unanswered: number }>;
  let answered = 0;
  for (const type of QUESTION_TYPES) {
    const total = bank[`${type}_count`] ?? 0;
    const a = answeredByType[type];
    answered += a;
    byType[type] = { total, answered: a, unanswered: Math.max(0, total - a) };
  }

  const total = bank.question_count ?? 0;
  return c.json({
    bank_id: bankId,
    total,
    answered,
    unanswered: Math.max(0, total - answered),
    by_type: byType,
  });
});

// ── 清空答题状态 ─────────────────────────────────────────────
practiceRoutes.post('/state/clear', csrfGuard, requireLogin, async (c) => {
  const { user } = currentAuth(c);
  const body = await readJson<Record<string, unknown>>(c);

  const bankId = parseIntId(String(body.bank_id ?? ''));
  if (bankId === null) throw badRequest('缺少题库 ID');

  const bank = await c.env.DB.prepare('SELECT id FROM question_banks WHERE id = ?')
    .bind(bankId)
    .first();
  if (!bank) throw badRequest('题库不存在', 'BANK_NOT_FOUND');

  const res = await c.env.DB.prepare(
    'DELETE FROM user_question_state WHERE user_id = ? AND bank_id = ?',
  )
    .bind(user.id, bankId)
    .run();

  return c.json({ ok: true, deleted: res.meta.changes ?? 0 });
});
