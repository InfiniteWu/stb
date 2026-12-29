/**
 * D1 资源消耗统计辅助。
 *
 * `db.batch()` 返回逐语句的 `D1Result`，每条都有自己的 `meta.rows_read /
 * rows_written / duration`。资源预算测试与后续线上观测必须遍历全部结果求和，
 * 不能只取其中某一条语句的 meta（否则会严重低估批量写入的真实开销）。
 */

export interface D1MetaLike {
  rows_read?: number;
  rows_written?: number;
  duration?: number;
}

export interface D1ResultLike {
  meta?: D1MetaLike;
}

export interface D1Totals {
  rowsRead: number;
  rowsWritten: number;
  duration: number;
  statements: number;
}

/** 汇总一次 batch（或单条查询数组）的 D1 资源消耗 */
export function sumD1Meta(results: readonly D1ResultLike[]): D1Totals {
  let rowsRead = 0;
  let rowsWritten = 0;
  let duration = 0;

  for (const item of results) {
    rowsRead += item.meta?.rows_read ?? 0;
    rowsWritten += item.meta?.rows_written ?? 0;
    duration += item.meta?.duration ?? 0;
  }

  return { rowsRead, rowsWritten, duration, statements: results.length };
}
