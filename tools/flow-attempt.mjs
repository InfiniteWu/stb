#!/usr/bin/env node
/**
 * 桌面端 / 移动端真实 UI 流程测试：交卷响应丢失后的幂等重放。
 *
 * 用本机 Chrome 的 DevTools Protocol 驱动真实前端 JS（不新增 npm 依赖）：
 *   1. 打开登录页，通过表单登录；
 *   2. 通过管理 API 准备 2 道单选题；
 *   3. 进入答题页，逐题点选选项；
 *   4. 点「提交试卷」：真实发出第一次请求，但人为丢弃响应（模拟网络超时）；
 *   5. 再次点「提交试卷」：前端用同一个 attempt_token 重放；
 *   6. 断言服务端只有 1 条 practice_sessions，且明细恰好 2 条、无重复。
 *
 * 用法：node tools/flow-attempt.mjs [baseUrl] [username] [password]
 * 默认连接本地 `wrangler dev` 的 http://127.0.0.1:8787。
 */

import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8787';
const USER = process.argv[3] ?? 'admin';
const PASS = process.argv[4] ?? 'test1234';
const CDP_PORT = 9223;
const PROFILE = '/tmp/opencode/chrome-stb-flow';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assert(cond, msg) {
    if (!cond) throw new Error('✘ ' + msg);
    console.log('  ✔ ' + msg);
}

async function waitForHttp(url, timeoutMs = 15000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        try {
            const res = await fetch(url);
            if (res.ok) return res;
        } catch {
            // 还没起来
        }
        await sleep(150);
    }
    throw new Error(`等待 ${url} 超时`);
}

class CDP {
    constructor(ws) {
        this.ws = ws;
        this.id = 0;
        this.pending = new Map();
        ws.addEventListener('message', (ev) => {
            const msg = JSON.parse(ev.data);
            if (msg.method === 'Page.javascriptDialogOpening') {
                this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
                return;
            }
            if (msg.id && this.pending.has(msg.id)) {
                const { resolve, reject } = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                if (msg.error) reject(new Error(msg.error.message));
                else resolve(msg.result);
            }
        });
    }

    send(method, params = {}) {
        const id = ++this.id;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`CDP ${method} 超时`));
            }, 20000);
            this.pending.set(id, {
                resolve: (value) => { clearTimeout(timer); resolve(value); },
                reject: (err) => { clearTimeout(timer); reject(err); },
            });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    async eval(expression) {
        const res = await this.send('Runtime.evaluate', {
            expression,
            awaitPromise: true,
            returnByValue: true,
        });
        if (res.exceptionDetails) {
            throw new Error('页面脚本异常: ' + JSON.stringify(res.exceptionDetails));
        }
        return res.result?.value;
    }

    async waitFor(expression, label, timeoutMs = 15000) {
        const end = Date.now() + timeoutMs;
        while (Date.now() < end) {
            if (await this.eval(expression)) return;
            await sleep(120);
        }
        throw new Error(`等待「${label}」超时`);
    }

    async navigate(url) {
        await this.send('Page.navigate', { url });
        await this.waitFor('document.readyState === "complete"', '页面加载完成');
    }
}

async function main() {
    await waitForHttp(BASE + '/api/health');

    mkdirSync(PROFILE, { recursive: true });
    const chrome = spawn('google-chrome', [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${PROFILE}`,
        'about:blank',
    ], { stdio: 'ignore' });

    let ws;
    try {
        await waitForHttp(`http://127.0.0.1:${CDP_PORT}/json/version`);
        const target = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, {
            method: 'PUT',
        })).json();
        ws = new WebSocket(target.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
            ws.addEventListener('open', resolve, { once: true });
            ws.addEventListener('error', reject, { once: true });
        });

        const cdp = new CDP(ws);
        await cdp.send('Page.enable');
        await cdp.send('Runtime.enable');
        await cdp.send('Network.enable');
        // 本地 wrangler dev 不注入 CF-Connecting-IP；为每轮测试分配固定测试 IP，
        // 避免多次运行共享 anonymous:missing-ip 桶触发认证限流。
        await cdp.send('Network.setExtraHTTPHeaders', {
            headers: { 'CF-Connecting-IP': `198.51.100.${Math.floor(Math.random() * 200) + 20}` },
        });

        // 准备两道单选题（用管理员接口，不依赖种子数据）
        await cdp.navigate(BASE + '/');
        await cdp.eval(`(() => {
            const u = document.getElementById('username');
            const p = document.getElementById('password');
            u.value = ${JSON.stringify(USER)}; p.value = ${JSON.stringify(PASS)};
            u.dispatchEvent(new Event('input')); p.dispatchEvent(new Event('input'));
            document.getElementById('login-form').requestSubmit();
        })()`);
        await cdp.waitFor('!document.getElementById("main-app").classList.contains("hidden")', '桌面端登录完成');
        const bankId = await cdp.eval(`(async () => {
            const bank = await API.createBank({ name: 'flow-attempt-' + Date.now(), description: '' });
            for (let i = 0; i < 2; i++) {
                await API.createQuestion({
                    bank_id: bank.id, type: 'single', stem: '流程测试题 ' + i,
                    options: ['正确', '错误'], answer: 0, explanation: ''
                });
            }
            return bank.id;
        })()`);
        assert(Number.isInteger(bankId), '已创建 2 道单选题的流程测试题库');

        for (const target of [
            { name: '桌面端', url: BASE + '/', mobile: false },
            { name: '移动端', url: BASE + '/mobile/', mobile: true },
        ]) {
            console.log(`\n[${target.name}] 真实流程测试`);
            if (target.mobile) {
                // 清掉桌面端遗留会话，确保移动端也走真实登录表单
                await cdp.eval('API.logout()');
            }
            await cdp.navigate(target.url);
            await cdp.eval('window.alert = () => {}; window.confirm = () => true;');

            if (target.mobile) {
                await cdp.waitFor('!!document.getElementById("login-user")', '移动端登录表单渲染完成');
                await cdp.eval(`(() => {
                    const u = document.getElementById('login-user');
                    const p = document.getElementById('login-pass');
                    u.value = ${JSON.stringify(USER)}; p.value = ${JSON.stringify(PASS)};
                    u.dispatchEvent(new Event('input')); p.dispatchEvent(new Event('input'));
                    document.getElementById('login-form').requestSubmit();
                })()`);
                await cdp.waitFor('typeof App !== "undefined" && App.currentUser', '移动端登录完成');
            } else {
                await cdp.eval(`(() => {
                    const u = document.getElementById('username');
                    const p = document.getElementById('password');
                    u.value = ${JSON.stringify(USER)}; p.value = ${JSON.stringify(PASS)};
                    u.dispatchEvent(new Event('input')); p.dispatchEvent(new Event('input'));
                    document.getElementById('login-form').requestSubmit();
                })()`);
                await cdp.waitFor(
                    '!document.getElementById("main-app").classList.contains("hidden") && window.location.hash === "#/"',
                    '桌面端登录完成',
                );
            }

            const beforeCount = await cdp.eval(
                '(async () => (await API.getSessions({ page: 1, per_page: 50 })).total)()',
            );

            const token = await cdp.eval(`(async () => {
                const res = await API.pickQuestions({ bank_id: ${bankId}, single_count: 2, shuffle_options: false });
                ${target.mobile ? 'App.practiceData = res;' : 'window.practiceData = res;'}
                return res.attempt_token;
            })()`);
            assert(typeof token === 'string' && token.split('.').length === 3, '抽题返回 attempt_token');

            // 在页面内挂钩 fetch：第一次交卷真实发给服务端，但丢弃响应
            await cdp.eval(`(() => {
                const orig = window.fetch;
                let dropped = false;
                window.__dropped = () => dropped;
                window.fetch = async (...args) => {
                    const url = typeof args[0] === 'string' ? args[0] : args[0].url;
                    const res = await orig(...args);
                    if (!dropped && url.includes('/api/practice/submit')) {
                        dropped = true;
                        throw new Error('模拟响应丢失');
                    }
                    return res;
                };
            })()`);

            await cdp.eval('window.location.hash = "#/practice/do"');
            await cdp.waitFor('!!document.getElementById("btn-submit")', '进入答题页');
            await cdp.eval(`(() => {
                for (let i = 0; i < 2; i++) {
                    const opt = document.querySelector('.option-item, .m-option');
                    if (opt) opt.click();
                    if (i < 1) document.getElementById('btn-next')?.click();
                }
            })()`);

            // 第一次提交：服务端已落库，响应被丢弃
            await cdp.waitFor('!!document.getElementById("btn-submit")', '提交按钮就绪');
            await cdp.eval('document.getElementById("btn-submit").click()');
            await cdp.waitFor('window.__dropped() === true', '第一次提交已发出并模拟响应丢失');

            // 第二次提交：前端应携带同一 attempt_token 重放
            await cdp.waitFor('!!document.getElementById("btn-submit")', '重放时提交按钮就绪');
            await cdp.eval('document.getElementById("btn-submit").click()');
            await cdp.waitFor(
                target.mobile
                    ? '!!App.practiceResult'
                    : 'window.location.hash === "#/practice/result" && !!window.practiceResult',
                '第二次提交成功进入结果页',
            );

            const check = await cdp.eval(`(async () => {
                const list = await API.getSessions({ page: 1, per_page: 50 });
                const mine = list.sessions.filter(s => s.bank_id === ${bankId} && s.total_count === 2);
                const latest = mine[0];
                const detail = latest ? await API.getSession(latest.id) : null;
                return { total: list.total, answers: detail ? detail.answers.length : -1 };
            })()`);
            assert(check.total === beforeCount + 1, '本轮仅新增 1 条练习会话');
            assert(check.answers === 2, '明细恰好 2 条，无重复');
        }

        console.log('\n✔ 桌面端与移动端真实流程测试全部通过');
    } finally {
        if (ws) ws.close();
        chrome.kill('SIGTERM');
    }
}

main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
});
