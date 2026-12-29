/**
 * 测试环境 D1 资源可观测中间件。
 *
 * 仅在 ENVIRONMENT === 'test' 时启用：代理 c.env.DB，汇总每条查询与
 * db.batch() 逐语句的 rows_read / rows_written，写入响应头
 * X-D1-Rows-Read / X-D1-Rows-Written，供资源预算测试使用。
 * 生产环境直接 next()，零代理开销。
 */

import type { MiddlewareHandler } from 'hono';
import type { AppBindings } from '../types';

interface Accumulator {
  read: number;
  written: number;
}

function addMeta(meta: { rows_read?: number; rows_written?: number } | undefined, acc: Accumulator): void {
  acc.read += meta?.rows_read ?? 0;
  acc.written += meta?.rows_written ?? 0;
}

export const d1BudgetHeader: MiddlewareHandler<AppBindings> = async (c, next) => {
  if (c.env.ENVIRONMENT !== 'test') return next();

  const acc: Accumulator = { read: 0, written: 0 };
  const db = c.env.DB;

  const wrapStatement = (stmt: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop === 'bind') {
          return (...params: unknown[]) =>
            wrapStatement((value as (...p: unknown[]) => D1PreparedStatement).apply(target, params));
        }
        if (prop === 'run' || prop === 'all' || prop === 'first') {
          return async (...args: unknown[]) => {
            const res = (await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args)) as
              | { meta?: { rows_read?: number; rows_written?: number } }
              | null;
            if (res && typeof res === 'object') addMeta(res.meta, acc);
            return res;
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

  const tracked = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'prepare') {
        return (sql: string) => wrapStatement(target.prepare(sql));
      }
      if (prop === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          const results = await target.batch(statements);
          for (const res of results) addMeta(res.meta, acc);
          return results;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  // 注意：不能赋值 c.env.DB —— c.env 在 workerd 中可能是跨请求共享对象，
  // 会导致代理层层嵌套。替换请求自身的 c.env 引用即可。
  c.env = new Proxy(c.env, {
    get(target, prop, receiver) {
      if (prop === 'DB') return tracked;
      return Reflect.get(target, prop, receiver);
    },
  });
  await next();
  c.header('X-D1-Rows-Read', String(acc.read));
  c.header('X-D1-Rows-Written', String(acc.written));
};
