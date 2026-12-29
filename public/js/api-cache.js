/**
 * 轻量 API 缓存与请求去重。
 *
 * 只解决两类真实问题：
 *   1. 同一时刻并发的相同 GET 请求共享一个 Promise（去重）；
 *   2. 低基数只读数据（题库列表、Dashboard、答题状态、题目分页）短时复用。
 *
 * 不引入 IndexedDB 与题库版本号：当前主要成本在抽题与 D1 写入，
 * 缓存随机抽题没有命中率，过度分层反而增加一致性风险。
 * 缓存键包含用户身份，登出 / 切换账号时整体清空，避免跨账号串读。
 */
const APICache = {
    /** 在途请求：key -> Promise */
    pending: new Map(),
    /** 已完成的缓存：key -> { expiresAt, value } */
    store: new Map(),
    userId: null,

    /** 账号变化时必须整体清空，确保不串读上一个用户的数据 */
    setUser(userId) {
        if (this.userId === userId) return;
        this.userId = userId ?? null;
        this.clear();
    },

    clear() {
        this.pending.clear();
        this.store.clear();
    },

    /** 哪些 GET 值得短时缓存（毫秒）；其余只做在途去重 */
    ttlFor(path) {
        if (/^\/banks(?:\?|$)/.test(path)) return 5 * 60 * 1000;
        if (/^\/dashboard(?:\?|$)/.test(path)) return 60 * 1000;
        if (/^\/practice\/state(?:\?|$)/.test(path)) return 60 * 1000;
        if (/^\/questions(?:\?|$)/.test(path)) return 10 * 60 * 1000;
        if (/^\/sessions(?:\?|$)/.test(path)) return 30 * 1000;
        if (/^\/wrongbook(?:\?|$)/.test(path)) return 30 * 1000;
        return 0;
    },

    keyFor(path) {
        return `${this.userId ?? 'anon'}|${path}`;
    },

    /** 写操作成功后使相关缓存失效 */
    invalidate(prefixes) {
        for (const key of [...this.store.keys()]) {
            const path = key.slice(key.indexOf('|') + 1);
            if (prefixes.some((p) => path === p || path.startsWith(p + '?'))) {
                this.store.delete(key);
            }
        }
    },

    onWrite(method, path) {
        if (method === 'GET') return;
        if (path === '/auth/logout' || path === '/auth/change-password') {
            this.clear();
        } else if (path.startsWith('/practice/submit') || path.startsWith('/practice/state/clear')) {
            this.invalidate(['/dashboard', '/wrongbook', '/practice/state', '/sessions']);
        } else if (path.startsWith('/banks') || path.startsWith('/questions') || path.startsWith('/import')) {
            this.invalidate(['/banks', '/questions', '/dashboard', '/practice/state']);
        } else if (path.startsWith('/wrongbook')) {
            this.invalidate(['/wrongbook', '/dashboard', '/sessions']);
        }
    },

    /**
     * 在途去重 + 可选 TTL 缓存。
     * 返回副本，防止调用方修改缓存中的对象影响后续读取。
     */
    async getOrFetch(path, ttlMs, fetcher) {
        const key = this.keyFor(path);
        const hit = this.store.get(key);
        if (hit && hit.expiresAt > Date.now()) {
            return clone(hit.value);
        }
        if (this.pending.has(key)) return this.pending.get(key);

        const promise = Promise.resolve()
            .then(fetcher)
            .then((value) => {
                if (ttlMs > 0) this.store.set(key, { expiresAt: Date.now() + ttlMs, value });
                return clone(value);
            })
            .finally(() => {
                // 只删除自己这一轮的在途请求，避免误删账号切换后的新请求
                if (this.pending.get(key) === promise) this.pending.delete(key);
            });

        this.pending.set(key, promise);
        return promise;
    },
};

function clone(value) {
    if (value === null || value === undefined) return value;
    if (typeof structuredClone === 'function') return structuredClone(value);
    return JSON.parse(JSON.stringify(value));
}
