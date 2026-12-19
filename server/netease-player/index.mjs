// SillyTavern 服务端插件：给页面内的网易云播放器提供接口。
// 路由挂在 /api/plugins/netease-player/ 下，位于酒馆的登录验证和 CSRF 校验之后；
// 全部使用 POST，这样每个请求都要带酒馆的 CSRF token。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { callNcm, getSongUrl, getLyric, mapTrack, parseCookieString, LEVELS } from './lib.mjs';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(PLUGIN_DIR, 'data');
const PLUGIN_VERSION = (() => {
    try {
        return JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8')).version || '';
    } catch {
        return '';
    }
})();

// 这次启动的时间：前端点「重启」后据此判断酒馆是不是已经重新起来了
const STARTED_AT = Date.now();

// ---------- 自动更新：整个仓库用 Git 克隆在 plugins/ 下时，酒馆每次启动会自己 git pull ----------

const REPO_ROOT = path.resolve(PLUGIN_DIR, '..', '..');

function readCommit() {
    try {
        const gitDir = path.join(REPO_ROOT, '.git');
        const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
        if (!head.startsWith('ref: ')) return head.slice(0, 7);
        const ref = head.slice(5);
        const loose = path.join(gitDir, ref);
        if (fs.existsSync(loose)) return fs.readFileSync(loose, 'utf8').trim().slice(0, 7);
        const packed = fs.readFileSync(path.join(gitDir, 'packed-refs'), 'utf8');
        return (packed.split('\n').find(l => l.endsWith(` ${ref}`)) || '').slice(0, 7);
    } catch {
        return '';
    }
}

/** 酒馆的 enableServerPluginsAutoUpdate（默认开）。环境变量优先，和酒馆读配置的顺序一致。 */
function autoUpdateEnabled() {
    const env = process.env.SILLYTAVERN_ENABLESERVERPLUGINSAUTOUPDATE;
    if (env != null) return env !== 'false';
    try {
        const text = fs.readFileSync(path.join(process.cwd(), 'config.yaml'), 'utf8');
        const m = /^enableServerPluginsAutoUpdate:\s*(\S+)/m.exec(text);
        return !m || m[1] !== 'false';
    } catch {
        return true;
    }
}

/**
 * 是不是整个仓库克隆在 plugins/ 下：仓库根目录要有 .git，且根目录 package.json 的 main 指向本文件。
 * 只看 .git 不够：手动安装时插件在 plugins/netease-player/，往上两级正好是酒馆自己的 Git 仓库。
 */
function isGitInstall() {
    try {
        if (!fs.existsSync(path.join(REPO_ROOT, '.git'))) return false;
        const main = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).main;
        return !!main && path.resolve(REPO_ROOT, main) === fileURLToPath(import.meta.url);
    } catch {
        return false;
    }
}

function updateInfo(req) {
    const git = isGitInstall();
    const pm2 = process.env.pm_id != null;
    const autoUpdate = autoUpdateEnabled();
    const admin = !!req.user?.profile?.admin;
    return { git, pm2, autoUpdate, admin, canRestart: git && pm2 && autoUpdate && admin, commit: git ? readCommit() : '', started: STARTED_AT };
}

export const info = {
    id: 'netease-player',
    name: 'NetEase Player',
    description: 'NetEase Cloud Music search, playlists, recommendations, likes, playlist edits, play URLs, lyrics and QR login for the in-page player.',
};

// ---------- 登录 cookie：只存在服务器本地，按酒馆用户分开 ----------

function userHandle(req) {
    const handle = String(req.user?.profile?.handle || 'default-user');
    return handle.replace(/[^a-zA-Z0-9_-]/g, '_') || 'default-user';
}

function cookiePath(req) {
    return path.join(DATA_DIR, `cookie-${userHandle(req)}.json`);
}

function readCookie(req) {
    try {
        const data = JSON.parse(fs.readFileSync(cookiePath(req), 'utf8'));
        return data && typeof data === 'object' && data.MUSIC_U ? data : null;
    } catch {
        return null;
    }
}

function writeCookie(req, cookie) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    fs.chmodSync(DATA_DIR, 0o700);
    const file = cookiePath(req);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cookie), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
}

function deleteCookie(req) {
    fs.rmSync(cookiePath(req), { force: true });
}

// ---------- 手机的 IP：作为 realIP 传给网易云，避免服务器 IP 被拦 ----------

function normalizeIp(ip) {
    ip = String(ip || '').trim();
    if (ip.startsWith('::ffff:')) ip = ip.slice(7);
    return ip;
}

function isLocalIp(ip) {
    return !ip
        || ip === '::1'
        || /^127\./.test(ip)
        || /^10\./.test(ip)
        || /^192\.168\./.test(ip)
        || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
        || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)
        || /^f[cd]/i.test(ip)
        || /^fe80:/i.test(ip);
}

function clientIp(req) {
    const socketIp = normalizeIp(req.socket?.remoteAddress);
    if (!isLocalIp(socketIp)) {
        return socketIp;
    }
    // 前面有反向代理时，才看转发头
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map(normalizeIp).find(ip => !isLocalIp(ip));
    const realIp = normalizeIp(req.headers['x-real-ip']);
    return forwarded || (!isLocalIp(realIp) ? realIp : undefined);
}

function ctxOf(req, { auth = true } = {}) {
    return {
        cookie: auth ? (readCookie(req) || {}) : {},
        realIP: clientIp(req),
    };
}

// ---------- 短时缓存（歌单类数据），播放地址不缓存 ----------

const cache = new Map();
const CACHE_MAX = 200;

function cacheGet(key) {
    const hit = cache.get(key);
    if (!hit) return undefined;
    if (hit.expires < Date.now()) {
        cache.delete(key);
        return undefined;
    }
    return hit.value;
}

function cacheSet(key, value, ttlMs) {
    if (cache.size >= CACHE_MAX) {
        cache.delete(cache.keys().next().value);
    }
    cache.set(key, { value, expires: Date.now() + ttlMs });
}

function cacheClearPrefix(prefix) {
    for (const key of [...cache.keys()]) {
        if (key.startsWith(prefix)) cache.delete(key);
    }
}

function cacheClearUser(req) {
    cacheClearPrefix(`${userHandle(req)}:`);
}

// ---------- 路由 ----------

function route(router, url, handler) {
    router.post(url, async (req, res) => {
        try {
            const result = await handler(req, req.body || {});
            res.json({ ok: true, ...result });
        } catch (error) {
            const code = error?.code;
            if (code !== 301) {
                console.warn(`[netease-player] ${url} 失败：`, error?.message || error);
            }
            // 业务错误用 200 返回，避免其他扩展对 4xx/5xx 做额外处理
            res.json({ ok: false, error: error?.message || String(error), code: code ?? null, needLogin: code === 301 });
        }
    });
}

function badRequest(message) {
    const error = new Error(message);
    error.code = 400;
    return error;
}

function needLogin() {
    const error = new Error('需要先扫码登录网易云');
    error.code = 301;
    return error;
}

function toInt(value, def, min, max) {
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, n));
}

function toId(value) {
    const s = String(value ?? '');
    if (!/^\d{1,20}$/.test(s)) throw badRequest('id 不正确');
    return s;
}

async function fetchAccount(req) {
    if (!readCookie(req)) return null;
    const key = `${userHandle(req)}:account`;
    const cached = cacheGet(key);
    if (cached) return cached;
    const body = await callNcm('login_status', {}, ctxOf(req));
    const data = body?.data || body || {};
    const profile = data.profile;
    if (!profile) {
        return null;
    }
    const account = {
        uid: profile.userId,
        nickname: profile.nickname || '',
        avatar: profile.avatarUrl || '',
        vipType: data.account?.vipType ?? profile.vipType ?? 0,
        // 首页个人资料用：简介、地区（网易云的行政区划编码，前端换成名称）
        signature: String(profile.signature || '').slice(0, 300),
        province: Number(profile.province) || 0,
        city: Number(profile.city) || 0,
    };
    cacheSet(key, account, 10 * 60 * 1000);
    return account;
}

export async function init(router) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

    route(router, '/status', async (req) => {
        const account = await fetchAccount(req);
        return { pluginVersion: PLUGIN_VERSION, update: updateInfo(req), ...(account ? { loggedIn: true, ...account } : { loggedIn: false }) };
    });

    route(router, '/qr/start', async (req) => {
        const keyBody = await callNcm('login_qr_key', {}, ctxOf(req, { auth: false }));
        const key = keyBody?.data?.unikey;
        if (!key) throw new Error('没拿到登录二维码，请稍后再试');
        const qrBody = await callNcm('login_qr_create', { key, qrimg: true }, ctxOf(req, { auth: false }));
        return { key, qrurl: qrBody?.data?.qrurl || '', qrimg: qrBody?.data?.qrimg || '' };
    });

    route(router, '/qr/check', async (req, body) => {
        const key = String(body.key || '');
        if (!/^[\w-]{1,64}$/.test(key)) throw badRequest('key 不正确');
        const result = await callNcm('login_qr_check', { key }, ctxOf(req, { auth: false }));
        const code = Number(result?.code) || 0;
        if (code === 803) {
            const cookie = parseCookieString(result.cookie);
            if (!cookie.MUSIC_U) throw new Error('登录成功但没拿到登录凭据，请重试');
            writeCookie(req, cookie);
            cacheClearUser(req);
        }
        // 只返回状态码和提示，不返回 cookie
        return { status: code, message: result?.message || '' };
    });

    // 重启酒馆：pm2 会把它拉起来，启动时酒馆 git pull 本插件，于是服务端就更新了。
    // 只给管理员；只在 Git 安装、pm2 运行、自动更新开着时可用（否则重启了也不会更新）
    route(router, '/restart', async (req) => {
        const u = updateInfo(req);
        const refuse = (message) => {
            const error = new Error(message);
            error.code = 403;
            return error;
        };
        if (!u.admin) throw refuse('只有管理员账号可以重启酒馆');
        if (!u.git) throw refuse('服务端插件不是用 Git 装的，重启不会更新它。按 README「服务端改成自动更新」在服务器上执行一次');
        if (!u.autoUpdate) throw refuse('config.yaml 里 enableServerPluginsAutoUpdate 是 false，重启不会更新插件');
        if (!u.pm2) throw refuse('酒馆不是用 pm2 运行的，从这里重启后不会自己起来。请在服务器上手动重启酒馆');
        console.log(`[netease-player] 管理员 ${userHandle(req)} 请求重启酒馆以更新服务端插件（当前 ${PLUGIN_VERSION}）`);
        // 先把回复发出去再退出；SIGINT 走酒馆自己的正常关闭流程
        setTimeout(() => process.kill(process.pid, 'SIGINT'), 500);
        return { restarting: true, from: PLUGIN_VERSION, started: STARTED_AT };
    });

    route(router, '/logout', async (req) => {
        if (readCookie(req)) {
            try {
                await callNcm('logout', {}, ctxOf(req));
            } catch {
                // 网易云那边退出失败不影响本地删除
            }
        }
        deleteCookie(req);
        cacheClearUser(req);
        return {};
    });

    route(router, '/search', async (req, body) => {
        const keywords = String(body.keywords || '').trim().slice(0, 100);
        if (!keywords) throw badRequest('请输入关键词');
        const limit = toInt(body.limit, 30, 1, 100);
        const offset = toInt(body.offset, 0, 0, 2000);
        const result = await callNcm('cloudsearch', { keywords, type: 1, limit, offset }, ctxOf(req));
        const songs = result?.result?.songs || [];
        const total = result?.result?.songCount || 0;
        return { tracks: songs.map(s => mapTrack(s)), total, hasMore: offset + songs.length < total };
    });

    // fresh: true 时跳过缓存直接问网易云，并清掉这个用户所有歌单曲目的缓存
    route(router, '/playlists', async (req, body) => {
        const account = await fetchAccount(req);
        if (!account) throw needLogin();
        const key = `${userHandle(req)}:playlists`;
        if (body.fresh) cacheClearPrefix(`${userHandle(req)}:pl:`);
        let list = body.fresh ? undefined : cacheGet(key);
        if (!list) {
            const result = await callNcm('user_playlist', { uid: account.uid, limit: 200, offset: 0 }, ctxOf(req));
            list = (result?.playlist || []).map(p => ({
                id: p.id,
                name: p.name || '',
                cover: p.coverImgUrl || '',
                count: p.trackCount || 0,
                liked: p.specialType === 5,
                mine: p.creator?.userId === account.uid,
                updated: p.trackUpdateTime || p.updateTime || 0,
            }));
            cacheSet(key, list, 2 * 60 * 1000);
        }
        return { playlists: list };
    });

    route(router, '/playlist/tracks', async (req, body) => {
        const id = toId(body.id);
        const limit = toInt(body.limit, 200, 1, 500);
        const offset = toInt(body.offset, 0, 0, 100000);
        const key = `${userHandle(req)}:pl:${id}:${offset}:${limit}`;
        // 从头重新拉时，后面几页的缓存也作废
        if (body.fresh && offset === 0) cacheClearPrefix(`${userHandle(req)}:pl:${id}:`);
        let page = body.fresh ? undefined : cacheGet(key);
        if (!page) {
            const result = await callNcm('playlist_track_all', { id, limit, offset }, ctxOf(req));
            const privileges = new Map((result?.privileges || []).map(p => [p.id, p]));
            const songs = result?.songs || [];
            page = { tracks: songs.map(s => mapTrack(s, privileges.get(s.id))), hasMore: songs.length >= limit };
            cacheSet(key, page, 5 * 60 * 1000);
        }
        return page;
    });

    // ---------- 首页：每日推荐、推荐歌单、排行榜 ----------
    // 每次取新一批，不缓存。私人 FM 可能连续返回同一组，用尾曲的相似歌曲补充。
    route(router, '/radio', async (req, body) => {
        if (!readCookie(req)) throw needLogin();
        const ctx = ctxOf(req);
        const seen = new Set(Array.isArray(body.exclude) ? body.exclude.slice(-200).map(toId) : []);
        const tracks = [];
        function append(songs) {
            for (const song of songs || []) {
                if (!song?.id || seen.has(String(song.id)) || song.privilege?.st < 0) continue;
                seen.add(String(song.id));
                tracks.push(mapTrack(song));
            }
        }
        let id = body.id ? toId(body.id) : null;
        if (body.kind === 'heart') {
            const pid = toId(body.pid);
            if (!id) {
                const page = await callNcm('playlist_track_all', { id: pid, limit: 20, offset: 0 }, ctx);
                const songs = page.songs || [];
                if (!songs.length) throw badRequest('先在「我喜欢的音乐」里收藏几首歌');
                id = songs[Math.floor(Math.random() * songs.length)].id;
            }
            const result = await callNcm('playmode_intelligence_list', { id, pid, count: 20 }, ctx);
            append(result.data?.map(item => item.songInfo));
        } else if (body.kind === 'roam') {
            const result = await callNcm('personal_fm', {}, ctx);
            append(result.data);
        } else {
            throw badRequest('未知推荐模式');
        }
        if (!tracks.length && id) {
            const result = await callNcm('simi_song', { id, limit: 20 }, ctx);
            append(result.songs);
        }
        return { tracks: tracks.slice(0, 20) };
    });


    // 每日推荐（需要登录）。网易云每天 6 点（北京时间）换一批，缓存按这个日期分开
    route(router, '/home/daily', async (req) => {
        if (!readCookie(req)) throw needLogin();
        const day = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const key = `${userHandle(req)}:daily:${day}`;
        let page = cacheGet(key);
        if (!page) {
            const result = await callNcm('recommend_songs', {}, ctxOf(req));
            const songs = result?.data?.dailySongs || [];
            const privileges = new Map((result?.data?.privileges || []).map(p => [p.id, p]));
            page = { tracks: songs.map(s => mapTrack(s, privileges.get(s.id))), day };
            cacheSet(key, page, 30 * 60 * 1000);
        }
        return page;
    });

    // 推荐歌单：登录后用「每日推荐歌单」，未登录或失败时用公共推荐
    route(router, '/home/playlists', async (req) => {
        const loggedIn = !!readCookie(req);
        const key = loggedIn ? `${userHandle(req)}:rec-playlists` : 'rec-playlists';
        let list = cacheGet(key);
        if (!list) {
            let items = [];
            if (loggedIn) {
                try {
                    items = (await callNcm('recommend_resource', {}, ctxOf(req)))?.recommend || [];
                } catch (error) {
                    if (error.code === 301) throw error;
                }
            }
            if (!items.length) {
                items = (await callNcm('personalized', { limit: 12 }, ctxOf(req, { auth: false })))?.result || [];
            }
            list = items.slice(0, 12).map(p => ({
                id: p.id,
                name: p.name || '',
                cover: p.picUrl || p.coverImgUrl || '',
                count: p.trackCount || 0,
                plays: p.playcount ?? p.playCount ?? 0,
            }));
            cacheSet(key, list, 30 * 60 * 1000);
        }
        return { playlists: list };
    });

    // 排行榜：官方榜单的前 4 个，各带前三首的歌名
    route(router, '/home/toplists', async (req) => {
        let list = cacheGet('toplists');
        if (!list) {
            const result = await callNcm('toplist_detail', {}, ctxOf(req, { auth: false }));
            list = (result?.list || [])
                .filter(t => Array.isArray(t.tracks) && t.tracks.length)
                .slice(0, 4)
                .map(t => ({
                    id: t.id,
                    name: t.name || '',
                    cover: t.coverImgUrl || '',
                    update: t.updateFrequency || '',
                    top: t.tracks.slice(0, 3).map(x => ({ name: x.first || '', ar: x.second || '' })),
                }));
            cacheSet('toplists', list, 30 * 60 * 1000);
        }
        return { toplists: list };
    });

    // ---------- 红心、收藏到歌单：写回网易云账号 ----------

    // 写操作后清掉这个用户的歌单缓存，下次读到的就是网易云上的最新内容
    const clearUserLists = (req) => {
        const user = userHandle(req);
        cacheClearPrefix(`${user}:pl:`);
        cacheClearPrefix(`${user}:playlists`);
        cacheClearPrefix(`${user}:likes`);
    };

    // 接口包的 playlist_tracks 在成功（以及 502 重复）时把整个请求结果再包一层：
    // { status, body: { code, ... }, cookie }。按外层取 code 会取不到，误判为失败。
    const unwrap = (result) => (result && result.code == null && result.body && typeof result.body === 'object' && result.body.code != null
        ? result.body
        : result);

    const checkWrite = (raw, fallback) => {
        const result = unwrap(raw);
        const code = Number(result?.code) || 0;
        if (code === 200) return;
        if (code === 301) throw needLogin();
        const message = code === 502 ? '歌单里已经有这首歌' : (result?.message || result?.msg || fallback);
        const error = new Error(message);
        error.code = code || 500;
        throw error;
    };

    route(router, '/likes', async (req) => {
        const account = await fetchAccount(req);
        if (!account) throw needLogin();
        const key = `${userHandle(req)}:likes`;
        let ids = cacheGet(key);
        if (!ids) {
            const result = await callNcm('likelist', { uid: account.uid }, ctxOf(req));
            ids = (result?.ids || []).map(Number).filter(Number.isFinite);
            cacheSet(key, ids, 2 * 60 * 1000);
        }
        return { ids };
    });

    route(router, '/like', async (req, body) => {
        if (!readCookie(req)) throw needLogin();
        const id = toId(body.id);
        const like = body.like !== false;
        const result = await callNcm('like', { id, like: like ? 'true' : 'false' }, ctxOf(req));
        checkWrite(result, like ? '红心失败' : '取消红心失败');
        clearUserLists(req);
        return { id: Number(id), like };
    });

    const editPlaylist = (op) => async (req, body) => {
        if (!readCookie(req)) throw needLogin();
        const pid = toId(body.pid);
        const ids = (Array.isArray(body.ids) ? body.ids : [body.ids]).slice(0, 100).map(toId);
        if (!ids.length) throw badRequest('没有要处理的歌');
        const result = await callNcm('playlist_tracks', { op, pid, tracks: ids.join(',') }, ctxOf(req));
        checkWrite(result, op === 'add' ? '收藏到歌单失败' : '从歌单删除失败');
        clearUserLists(req);
        return { pid: Number(pid), count: ids.length };
    };

    route(router, '/playlist/add', editPlaylist('add'));
    route(router, '/playlist/remove', editPlaylist('del'));

    route(router, '/url', async (req, body) => {
        const id = toId(body.id);
        const level = LEVELS.includes(body.level) ? body.level : 'standard';
        return await getSongUrl(id, level, ctxOf(req));
    });

    // 歌词和登录无关，所有人共用一份缓存；单独存放，免得挤掉歌单缓存
    const lyrics = new Map();
    route(router, '/lyric', async (req, body) => {
        const id = toId(body.id);
        const hit = lyrics.get(id);
        if (hit && hit.expires > Date.now()) return hit.value;
        const value = await getLyric(id, ctxOf(req, { auth: false }));
        if (lyrics.size >= 120) lyrics.delete(lyrics.keys().next().value);
        lyrics.set(id, { value, expires: Date.now() + 6 * 60 * 60 * 1000 });
        return value;
    });

    console.log('[netease-player] loaded（接口包会在第一次使用时才载入）');
}

export async function exit() {
    cache.clear();
}

export default { info, init, exit };
