/**
 * 测试辅助：真实 HTTP 调用 + 会话管理 + 数据夹具。
 */

import { SELF, env } from 'cloudflare:test';
import { recountBank } from '../src/lib/banks';

export const BASE = 'https://example.com';

/** 一次 API 调用 */
export interface ApiResult<T = any> {
    status: number;
    data: T;
    setCookie: string | null;
}

let testIpSeq = 0;

/** 生成测试用 CF-Connecting-IP：默认每次请求不同，避免匿名限流串扰用例 */
export function nextTestIp(): string {
    testIpSeq += 1;
    return `198.51.100.${(testIpSeq % 250) + 1}`;
}

/** 用真实 HTTP 请求打整个 Worker（含中间件链） */
export async function api<T = any>(
    method: string,
    path: string,
    options: {
        body?: unknown;
        cookie?: string;
        origin?: string | null;
        contentType?: string;
        cfConnectingIp?: string;
    } = {},
): Promise<ApiResult<T>> {
    const headers: Record<string, string> = {
        'CF-Connecting-IP': options.cfConnectingIp ?? nextTestIp(),
    };

    // origin 显式传 null 表示「不带 Origin 头」；默认同源
    const origin = options.origin === undefined ? BASE : options.origin;
    if (origin) headers['Origin'] = origin;

    if (options.contentType) {
        headers['Content-Type'] = options.contentType;
    } else if (options.body !== undefined) {
        headers['Content-Type'] = 'application/json';
    }
    if (options.cookie) headers['Cookie'] = options.cookie;

    // 必须走 SELF：它才会把请求派发给被测 Worker。
    // 直接用全局 fetch 会落到静态资源层，POST/DELETE 会得到 405。
    const res = await SELF.fetch(BASE + path, {
        method,
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });

    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    let sid: string | null = null;
    for (const c of setCookies) {
        const m = /^__Host-sid=([^;]*)/.exec(c);
        if (m) sid = m[1] ? `__Host-sid=${m[1]}` : null;
    }

    const text = await res.text();
    let data: any = null;
    if (text) {
        try {
            data = JSON.parse(text);
        } catch {
            data = text;
        }
    }

    return { status: res.status, data, setCookie: sid };
}

export const get = <T = any>(path: string, cookie?: string) => api<T>('GET', path, { cookie });
export const post = <T = any>(path: string, body?: unknown, cookie?: string) =>
    api<T>('POST', path, { body: body ?? {}, cookie });
export const put = <T = any>(path: string, body: unknown, cookie?: string) =>
    api<T>('PUT', path, { body, cookie });
export const del = <T = any>(path: string, cookie?: string) => api<T>('DELETE', path, { cookie });

/**
 * 按前端的真实流程拉伸口令：
 * 取挑战 → PBKDF2 → 提交 verifier。
 */
export async function stretch(password: string, saltB64: string, iterations: number): Promise<string> {
    const salt = Uint8Array.from(atob(saltB64), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(password),
        'PBKDF2',
        false,
        ['deriveBits'],
    );
    const bits = await crypto.subtle.deriveBits(
        { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
        key,
        256,
    );
    return btoa(String.fromCharCode(...new Uint8Array(bits)));
}

function randomSalt(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return btoa(String.fromCharCode(...bytes));
}

/**
 * 直接写库创建用户（比走接口快，且不受管理员权限约束）。
 *
 * 幂等：用户名已存在时改为更新其凭据并复用原 id。
 * 这样「先 createUserRow 再 loginAs」或同名的多步用例都不会撞唯一约束 ——
 * 这是写测试时极易犯的错误，与其在每个用例里小心翼翼，不如让辅助函数容错。
 */
export async function createUserRow(
    username: string,
    password: string,
    role: 'admin' | 'user' = 'user',
): Promise<number> {
    const salt = randomSalt();
    const iterations = 100_000; // 测试用低轮数，保持用例快速；服务端下限即为 100000
    const verifier = await stretch(password, salt, iterations);

    // 服务端存的是 HMAC(salt, stretched)
    const { deriveVerifier } = await import('../src/lib/password');
    const hash = await deriveVerifier(salt, verifier);

    const existing = await env.DB.prepare('SELECT id FROM users WHERE username = ?')
        .bind(username)
        .first<{ id: number }>();

    if (existing) {
        await env.DB.prepare(
            `UPDATE users
                SET display_name = ?, role = ?, password_hash = ?,
                    password_algo = 'stretch-pbkdf2-sha256', kdf_salt = ?, kdf_iterations = ?,
                    legacy_password_hash = NULL
              WHERE id = ?`,
        )
            .bind(username, role, hash, salt, iterations, existing.id)
            .run();
        return existing.id;
    }

    const res = await env.DB.prepare(
        `INSERT INTO users (username, display_name, role, password_hash, password_algo, kdf_salt, kdf_iterations)
         VALUES (?, ?, ?, ?, 'stretch-pbkdf2-sha256', ?, ?)`,
    )
        .bind(username, username, role, hash, salt, iterations)
        .run();

    return res.meta.last_row_id;
}

/** 创建用户并登录，返回 Cookie */
export async function loginAs(
    username: string,
    password: string,
    role: 'admin' | 'user' = 'user',
): Promise<{ userId: number; cookie: string }> {
    const userId = await createUserRow(username, password, role);

    const ch = await post('/api/auth/challenge', { username });
    const verifier = await stretch(password, ch.data.salt, ch.data.iterations);
    const res = await post('/api/auth/login', { username, verifier });

    if (res.status !== 200 || !res.setCookie) {
        throw new Error(`登录失败: ${res.status} ${JSON.stringify(res.data)}`);
    }
    return { userId, cookie: res.setCookie };
}

/** 建题库 + 题目，返回 id */
export async function createBankWithQuestions(
    questions: Array<{
        type: 'single' | 'multiple' | 'truefalse';
        stem: string;
        options: string[];
        answer: number | number[];
    }>,
    bankName = '测试题库',
): Promise<{ bankId: number; questionIds: number[] }> {
    const bank = await env.DB.prepare('INSERT INTO question_banks (name) VALUES (?)')
        .bind(bankName)
        .run();
    const bankId = bank.meta.last_row_id;

    const ids: number[] = [];
    for (const q of questions) {
        const r = await env.DB.prepare(
            `INSERT INTO questions (bank_id, type, stem, options, answer, explanation)
             VALUES (?, ?, ?, ?, ?, '')`,
        )
            .bind(bankId, q.type, q.stem, JSON.stringify(q.options), JSON.stringify(q.answer))
            .run();
        ids.push(r.meta.last_row_id);
    }

    await recountBank(env.DB, bankId);

    return { bankId, questionIds: ids };
}

/**
 * 规模化题库夹具：用多值 INSERT 快速造出接近生产体量的题库，
 * 供资源预算测试使用（vitest.config.ts 不加载 1569 题种子数据）。
 */
export async function seedLargeBank(
    db: D1Database,
    total: number,
): Promise<{ bankId: number; ids: number[]; byType: Record<string, number[]> }> {
    const bank = await db.prepare('INSERT INTO question_banks (name) VALUES (?)')
        .bind(`规模化题库-${total}`)
        .run();
    const bankId = bank.meta.last_row_id;

    const statements: D1PreparedStatement[] = [];
    for (let base = 0; base < total; base += 20) {
        const rows = Math.min(20, total - base);
        const values = Array.from({ length: rows }, () => "(?, ?, ?, ?, ?, '')").join(',');
        const binds: unknown[] = [];
        for (let j = 0; j < rows; j++) {
            const n = base + j;
            const mod = n % 10;
            const type = mod < 7 ? 'single' : mod < 9 ? 'multiple' : 'truefalse';
            const answer = type === 'multiple' ? '[0,1]' : '0';
            binds.push(bankId, type, `规模化题干 ${n}`, JSON.stringify(['A', 'B', 'C', 'D']), answer);
        }
        statements.push(
            db.prepare(
                `INSERT INTO questions (bank_id, type, stem, options, answer, explanation)
                 VALUES ${values}`,
            ).bind(...binds),
        );
    }
    for (let i = 0; i < statements.length; i += 10) {
        await db.batch(statements.slice(i, i + 10));
    }

    const { results } = await db.prepare(
        'SELECT id, type FROM questions WHERE bank_id = ? ORDER BY id',
    )
        .bind(bankId)
        .all<{ id: number; type: string }>();
    const ids: number[] = [];
    const byType: Record<string, number[]> = { single: [], multiple: [], truefalse: [] };
    for (const row of results ?? []) {
        ids.push(row.id);
        byType[row.type]?.push(row.id);
    }
    await recountBank(db, bankId);
    return { bankId, ids, byType };
}

/** 常用夹具：单选/多选/判断各一题 */
export const SAMPLE_QUESTIONS = [
    { type: 'single' as const, stem: '单选题干', options: ['甲', '乙', '丙'], answer: 1 },
    { type: 'multiple' as const, stem: '多选题干', options: ['A', 'B', 'C', 'D'], answer: [0, 2] },
    { type: 'truefalse' as const, stem: '判断题干', options: ['对', '错'], answer: 0 },
];
