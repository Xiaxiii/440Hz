// 网易云接口封装：懒加载 @neteasecloudmusicapienhanced/api，只在第一次真正用到时才 require。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const PKG = '@neteasecloudmusicapienhanced/api';

let ncm = null;
let initPromise = null;

function anonymousTokenReady() {
    try {
        return fs.readFileSync(path.join(os.tmpdir(), 'anonymous_token'), 'utf8').trim().length > 0;
    } catch {
        return false;
    }
}

/**
 * 加载接口包并完成一次初始化（游客 token、加密公钥）。
 * 初始化里的错误由接口包自己打印，这里只保证不会重复初始化。
 */
export async function getNcm() {
    if (!ncm) {
        ncm = require(PKG);
    }
    if (!initPromise) {
        initPromise = (async () => {
            const generateConfig = require(`${PKG}/generateConfig.js`);
            await generateConfig();
            // 首次运行时游客注册早于公钥获取，会失败一次；公钥拿到后再来一遍即可。
            if (!global.deviceId || !anonymousTokenReady()) {
                await generateConfig();
            }
        })().catch((error) => {
            console.warn('[netease-player] 初始化失败，下次请求时重试：', error?.message || error);
            initPromise = null;
        });
    }
    await initPromise;
    return ncm;
}

export class NcmError extends Error {
    constructor(message, code) {
        super(message);
        this.code = code;
    }
}

function describeFailure(error) {
    const body = error?.body ?? {};
    const code = Number(body.code ?? error?.status ?? 0) || 0;
    let message = body.message || body.msg || error?.message || '未知错误';
    if (typeof message !== 'string') {
        message = String(message);
    }
    if (code === 460) {
        message = '网易云拦截了这次请求（460），稍后再试';
    } else if (code === 301) {
        message = '网易云登录已失效，请重新扫码登录。';
    } else if (code === 502 && /timeout|ECONN|ENOTFOUND|EAI_AGAIN/i.test(message)) {
        message = `连不上网易云服务器：${message}`;
    }
    return new NcmError(message, code);
}

/**
 * 调用一个接口模块。
 * @param {string} name 模块名，例如 'cloudsearch'
 * @param {object} params 参数
 * @param {{cookie?: object, realIP?: string}} ctx
 */
export async function callNcm(name, params, ctx = {}) {
    const api = await getNcm();
    const fn = api[name];
    if (typeof fn !== 'function') {
        throw new NcmError(`接口包里没有 ${name}，可能是版本不对`, 500);
    }
    const query = { ...params, cookie: ctx.cookie || {}, timestamp: Date.now() };
    if (ctx.realIP) {
        query.realIP = ctx.realIP;
    }
    try {
        const res = await fn(query);
        return res?.body ?? {};
    } catch (error) {
        throw describeFailure(error);
    }
}

const COOKIE_ATTRS = new Set(['path', 'domain', 'expires', 'max-age', 'httponly', 'secure', 'samesite']);

/** 把登录返回的 Set-Cookie 串（用 ; 拼接）解析成 {名: 值}，去掉 Path/Expires 这类属性。 */
export function parseCookieString(str) {
    const out = {};
    for (const part of String(str || '').split(';')) {
        const i = part.indexOf('=');
        if (i <= 0) continue;
        const key = part.slice(0, i).trim();
        if (!key || COOKIE_ATTRS.has(key.toLowerCase())) continue;
        out[key] = part.slice(i + 1).trim();
    }
    return out;
}

function artists(list) {
    return (Array.isArray(list) ? list : []).map(a => a?.name).filter(Boolean).join(' / ');
}

/** 把网易云的歌曲对象压缩成前端需要的几个字段。 */
export function mapTrack(song, privilege) {
    const p = privilege || song.privilege || {};
    const album = song.al || song.album || {};
    return {
        id: song.id,
        name: song.name || '',
        ar: artists(song.ar || song.artists),
        al: album.name || '',
        pic: album.picUrl || '',
        dt: song.dt || song.duration || 0,
        fee: song.fee ?? p.fee ?? 0,
        st: p.st ?? 0,
        pl: p.pl ?? null,
    };
}

export const LEVELS = ['standard', 'higher', 'exhigh', 'lossless', 'hires'];

/** 取播放地址；新接口失败时退回旧接口。 */
export async function getSongUrl(id, level, ctx) {
    let item = null;
    try {
        const body = await callNcm('song_url_v1', { id, level }, ctx);
        item = body?.data?.[0] ?? null;
    } catch (error) {
        if (error.code === 301) throw error;
        const brMap = { standard: 128000, higher: 192000, exhigh: 320000 };
        const body = await callNcm('song_url', { id, br: brMap[level] || 999000 }, ctx);
        item = body?.data?.[0] ?? null;
    }
    if (!item) {
        return { url: null, code: 404 };
    }
    return {
        url: item.url || null,
        br: item.br || 0,
        size: item.size || 0,
        type: item.type || '',
        level: item.level || level,
        expi: item.expi || 1200,
        trial: !!item.freeTrialInfo,
        fee: item.fee ?? 0,
        code: item.code ?? 200,
    };
}

// ---------- 歌词：把网易云的 LRC（和翻译）合成一行一句 ----------

const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;

/** 解析一段 LRC：返回 { lines: [{ t, x }], offset }，t 为秒。没有时间标签的文字行放进 plain。 */
export function parseLrc(text) {
    const timed = [];
    const plain = [];
    let offset = 0;
    for (const raw of String(text || '').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        // 网易云在开头放作词、作曲等信息，写成 {"t":0,"c":[{"tx":"作词: "},{"tx":"某某"}]}
        if (line.startsWith('{')) {
            try {
                const obj = JSON.parse(line);
                const x = (Array.isArray(obj.c) ? obj.c : []).map(c => c?.tx || '').join('').trim();
                if (x && Number.isFinite(obj.t)) timed.push({ t: obj.t / 1000, x });
            } catch {
                // 不是 JSON 就当普通文字
            }
            continue;
        }
        const off = /^\[offset:\s*([+-]?\d+)\s*\]$/i.exec(line);
        if (off) {
            offset = Number(off[1]) / 1000;
            continue;
        }
        if (/^\[[a-z]+:[^\]]*\]$/i.test(line)) continue; // [ar:] [ti:] [by:] 这类标签
        const times = [];
        let rest = line;
        TIME_TAG.lastIndex = 0;
        let m;
        let end = 0;
        while ((m = TIME_TAG.exec(line)) && m.index === end) {
            const frac = m[3] ? Number(m[3]) / 10 ** m[3].length : 0;
            times.push(Number(m[1]) * 60 + Number(m[2]) + frac);
            end = TIME_TAG.lastIndex;
        }
        rest = line.slice(end).trim();
        if (!times.length) {
            plain.push(line);
            continue;
        }
        if (!rest) continue; // 空行：间奏，上一句保持
        for (const t of times) timed.push({ t, x: rest });
    }
    // offset 为正表示歌词提前
    const lines = timed.map(l => ({ t: Math.max(0, l.t - offset), x: l.x })).sort((a, b) => a.t - b.t);
    return { lines, plain };
}

const round = (t) => Math.round(t * 100) / 100;

/** 原文和翻译按时间对齐；翻译的时间常常差几十毫秒，0.35 秒内都算同一句。 */
export function mergeLyric(lrc, tlyric) {
    const main = parseLrc(lrc);
    if (!main.lines.length) {
        return { synced: false, lines: main.plain.map(x => ({ t: null, x })) };
    }
    const trans = parseLrc(tlyric).lines;
    let j = 0;
    const lines = main.lines.map((l) => {
        while (j < trans.length && trans[j].t < l.t - 0.35) j++;
        const tr = j < trans.length && Math.abs(trans[j].t - l.t) <= 0.35 ? trans[j].x : '';
        return tr && tr !== l.x ? { t: round(l.t), x: l.x, tr } : { t: round(l.t), x: l.x };
    });
    return { synced: true, lines };
}

/** 取一首歌的歌词。pure：纯音乐；none：网易云没有收录。 */
export async function getLyric(id, ctx) {
    const body = await callNcm('lyric', { id }, ctx);
    if (body?.nolyric) return { pure: true, synced: false, lines: [] };
    const merged = mergeLyric(body?.lrc?.lyric, body?.tlyric?.lyric);
    if (!merged.lines.length) return { none: true, synced: false, lines: [] };
    // 整首只有一句「纯音乐，请欣赏」之类
    if (merged.lines.length <= 2 && merged.lines.some(l => /纯音乐/.test(l.x))) return { pure: true, synced: false, lines: [] };
    return merged;
}
