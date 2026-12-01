// Threads 发帖桥（nuojiji-relay 钩子）—— 糯叽机角色发帖到 Threads。
//
// 用法（见 RELAY_DEPLOY.md）：
//   1. 把本文件放进中继仓库的 src/ai/threadsPostBridge.js；
//   2. 在中继拿到 runGeneration() 的 content 后、写进 outbox 之前调一次
//      applyThreadsPostBridge(env, content)
//      （1.2.0 改 src/app.js 的 /generate，见 app-patch-1.2.0.md；
//       1.3.1 改 src/ai/generateJob.js，见 generateJob-patch.md）；
//   3. 在 Cloudflare Worker 里加两个变量：
//      THREADS_BOT_URL（机器人地址，默认已填好可不加）、
//      THREADS_POST_SECRET（和机器人 Railway 里 POST_SECRET 填同一个值）。
//
// 触发规则（机械检测，不做任何语义判断）：
//   回复里有一行以【发帖】开头（容错半角 [发帖]、以及“发帖：”开头），
//   标记后面跟的帖子正文 = 该行剩余文字 + 后面连续的非空行（到第一个空行为止）。
//   只有用户在糯叽机里明确让角色发帖、角色按设定写出这个格式时才会触发。
//   一条回复最多触发一次（只处理第一个标记）。
//
// 安全保证：
//   - 不写 KV、不碰 RELAY_SECRET、不改任何原有逻辑；
//   - 没有标记的回复原样返回，零行为变化；
//   - 发帖失败（机器人挂了、401、超时…）时保留原文、只记一条日志，
//     绝不破坏正常回复；
//   - 没配 THREADS_POST_SECRET 时直接跳过（不发请求、不报错）。
//   - 正文截断到 500 字符以内再发（Threads 上限；机器人那边超了会 400）。

export const DEFAULT_BOT_URL = 'https://threads-character-bot-production.up.railway.app';
export const MAX_POST_CHARS = 500;
export const POSTED_NOTE = '（已发到 Threads）';

// 标记行：行首（忽略前导空白）是【发帖】/ [发帖] / 发帖：/ 发帖:
// 注意：全角括号不用字面量写，用 \u3010（【）和 \u3011（】）转义，
// 避免某些编辑器/传输环节丢掉全角括号导致正则变成“匹配空串”（那样会误发）。
const MARKER_RE = /^(?:\u3010发帖\u3011|\[发帖\]|发帖[：:])\s*/;

// 从环境里读一个变量：Workers 传进来的 env 优先，Node 下回落到 process.env。
function readVar(env, name) {
    if (env && typeof env[name] === 'string' && env[name].trim()) return env[name].trim();
    try {
        if (typeof process !== 'undefined' && process.env && typeof process.env[name] === 'string' && process.env[name].trim()) {
            return process.env[name].trim();
        }
    } catch { /* Workers 下没有 process，直接忽略 */ }
    return '';
}

/**
 * 在回复文本里找第一个【发帖】标记，取出帖子正文。
 * @param {string} content 模型回复全文
 * @returns {{ text: string, startLine: number, endLine: number } | null}
 *   text 是去标记、trim 后的正文；startLine/endLine 是被标记段占的行号
 *   （含标记行；调用方用这两行定位要替换的范围）。正文为空时返回 null。
 */
export function extractPostText(content) {
    if (typeof content !== 'string' || !content) return null;
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trimStart();
        const m = line.match(MARKER_RE);
        if (!m) continue;
        // 正文 = 标记行剩余文字 + 后面连续的非空行（到第一个空行为止 = 一段）。
        const parts = [];
        const rest = line.slice(m[0].length).trim();
        if (rest) parts.push(rest);
        let j = i;
        for (let k = i + 1; k < lines.length; k++) {
            if (!lines[k].trim()) break;
            parts.push(lines[k].trim());
            j = k;
        }
        const text = parts.join('\n').trim();
        if (!text) return null; // 只有个光秃秃的标记、没有正文：不触发
        return { text, startLine: i, endLine: j };
    }
    return null;
}

/**
 * 对一次生成的回复做发帖桥接。
 * @param {object} env Worker/Node 环境（THREADS_BOT_URL、THREADS_POST_SECRET）
 * @param {string} content 模型回复全文
 * @param {function} [fetchImpl] 可注入的 fetch（默认全局 fetch；测试时传 stub）
 * @returns {Promise<{ content: string, posted: boolean, text?: string, error?: string, skipped?: string }>}
 *   posted=true 时 content 里的标记段已被替换成“（已发到 Threads）”；
 *   其他情况 content 都是原文。
 */
export async function applyThreadsPostBridge(env, content, fetchImpl) {
    if (typeof content !== 'string' || !content) return { content, posted: false };
    const found = extractPostText(content);
    if (!found) return { content, posted: false };

    const botUrl = (readVar(env, 'THREADS_BOT_URL') || DEFAULT_BOT_URL).replace(/\/+$/, '');
    const secret = readVar(env, 'THREADS_POST_SECRET');
    if (!secret) {
        console.warn('[threads-bridge] post marker found but THREADS_POST_SECRET is not set; skipping');
        return { content, posted: false, skipped: 'no-secret' };
    }

    const text = found.text.length > MAX_POST_CHARS
        ? found.text.slice(0, MAX_POST_CHARS).trimEnd()
        : found.text;

    const doFetch = fetchImpl || globalThis.fetch;
    let res;
    try {
        res = await doFetch(`${botUrl}/post-text`, {
            method: 'POST',
            signal: AbortSignal.timeout(30000),
            headers: { 'Content-Type': 'application/json', 'x-post-secret': secret },
            body: JSON.stringify({ text }),
        });
    } catch (e) {
        console.warn('[threads-bridge] post to bot failed:', e?.message || e);
        return { content, posted: false, error: String(e?.message || e) };
    }
    if (!res || !res.ok) {
        let detail = '';
        try { detail = (await res.text()).slice(0, 200); } catch { /* ignore */ }
        console.warn(`[threads-bridge] bot returned ${res?.status || '?'}:`, detail);
        return { content, posted: false, error: `bot HTTP ${res?.status || '?'}` };
    }

    // 成功：把标记段整段换成已发送提示，其余文字不动。
    const lines = content.split('\n');
    const next = [...lines.slice(0, found.startLine), POSTED_NOTE, ...lines.slice(found.endLine + 1)].join('\n');
    console.log('[threads-bridge] posted to Threads:', text.slice(0, 60));
    return { content: next, posted: true, text };
}
