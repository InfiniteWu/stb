/**
 * 按题库与题型维护的有序候选 ID 池。
 *
 * 抽题时从池中无偏取样（部分 Fisher-Yates），再用主键 IN (...) 取题，
 * 避免 `ORDER BY RANDOM() LIMIT ?` 每次扫描整个题型的所有行。
 * 池缺失时调用方回退到旧查询，保证测试夹具或直接写库的数据仍可用。
 */

import type { QuestionType } from '../types';

const COLUMNS: Record<QuestionType, string> = {
  single: 'single_ids',
  multiple: 'multiple_ids',
  truefalse: 'truefalse_ids',
};

/** 在写路径（recountBank）同步刷新某题库的 ID 池 */
export async function refreshQuestionPool(db: D1Database, bankId: number): Promise<void> {
  const { results } = await db
    .prepare('SELECT id, type FROM questions WHERE bank_id = ? ORDER BY id')
    .bind(bankId)
    .all<{ id: number; type: QuestionType }>();

  const byType: Record<QuestionType, number[]> = {
    single: [],
    multiple: [],
    truefalse: [],
  };
  for (const row of results ?? []) {
    byType[row.type]?.push(row.id);
  }

  await db
    .prepare(
      `INSERT INTO question_pools (bank_id, single_ids, multiple_ids, truefalse_ids)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (bank_id) DO UPDATE SET
         single_ids = excluded.single_ids,
         multiple_ids = excluded.multiple_ids,
         truefalse_ids = excluded.truefalse_ids`,
    )
    .bind(
      bankId,
      JSON.stringify(byType.single),
      JSON.stringify(byType.multiple),
      JSON.stringify(byType.truefalse),
    )
    .run();
}

/** 读取某题库某题型的候选 ID；池不存在时返回 null（触发回退） */
export async function loadPoolIds(
  db: D1Database,
  bankId: number,
  type: QuestionType,
): Promise<number[] | null> {
  const col = COLUMNS[type];
  const row = await db
    .prepare(`SELECT ${col} AS ids FROM question_pools WHERE bank_id = ?`)
    .bind(bankId)
    .first<{ ids: string }>();
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.ids);
    return Array.isArray(parsed) ? (parsed as number[]) : null;
  } catch {
    return null;
  }
}

/**
 * 无偏取样：对数组副本做部分 Fisher-Yates，保留每个位置相同的入选概率，
 * 不重复抽题；count 超过可用数量时返回全部可用项。
 */
export function sampleDistinct(ids: readonly number[], count: number): number[] {
  if (count <= 0 || ids.length === 0) return [];
  const pool = [...ids];
  const take = Math.min(count, pool.length);
  for (let i = 0; i < take; i++) {
    const j = i + Math.floor(Math.random() * (pool.length - i));
    const tmp = pool[i]!;
    pool[i] = pool[j]!;
    pool[j] = tmp;
  }
  return pool.slice(0, take);
}
