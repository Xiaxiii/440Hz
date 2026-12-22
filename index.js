// 网易云播放器 —— 启动时只运行这个文件：注册菜单项、监听生成事件、
// 显示常驻入口（悬浮胶囊或迷你播放条）、在扩展设置面板里加一个条目。不调用服务端插件接口。
// 播放逻辑（engine.js）和界面（panel.js）在用户点开后才加载。

const API_BASE = '/api/plugins/netease-player/';
const KEYS = {
    now: 'nep:v1:now',
    queue: 'nep:v1:queue',
    settings: 'nep:v1:settings',
    log: 'nep:v1:log',
    silent: 'nep:v1:silent',
    floatPos: 'nep:v1:float-pos',
    dismissed: 'nep:v1:dismissed',
    life: 'nep:v1:life',
    loads: 'nep:v1:loads',
};
const DEFAULT_SETTINGS = {
    homeHero: 'daily',
    skipTrial: true,
    statusMinutes: 3,
    autoResume: true,
    level: 'standard',
    entry: 'float', // float 悬浮胶囊 | bar 输入框上方的迷你播放条 | off 只从魔法棒菜单或扩展设置打开
    glass: 'auto', // auto 跟随主题 | light 浅色玻璃 | dark 深色玻璃
    glassFx: 'clear', // clear 通透（背景模糊） | solid 不透明
};

// ---------- localStorage（读写都可能抛错） ----------

export const store = {
    get(key, fallback = null) {
        try {
            const raw = localStorage.getItem(key);
            return raw == null ? fallback : JSON.parse(raw);
        } catch {
            return fallback;
        }
    },
    set(key, value) {
        try {
            localStorage.setItem(key, JSON.stringify(value));
        } catch {
            // 存储不可用时只是记不住状态
        }
    },
    remove(key) {
        try {
            localStorage.removeItem(key);
        } catch {
            // 同上
        }
    },
};

export const settings = { ...DEFAULT_SETTINGS, ...(store.get(KEYS.settings) || {}) };

export function saveSettings() {
    store.set(KEYS.settings, settings);
}

// ---------- 事件日志（用来在 iPhone 上确认事件到底有没有触发） ----------

// 只留最近 10 条
const LOG_LIMIT = 10;
const logEntries = (store.get(KEYS.log, []) || []).slice(-LOG_LIMIT);
let logSaveTimer = null;

export function log(name, detail = '') {
    logEntries.push({ t: Date.now(), name, detail: String(detail || '') });
    if (logEntries.length > LOG_LIMIT) {
        logEntries.splice(0, logEntries.length - LOG_LIMIT);
    }
    if (!logSaveTimer) {
        logSaveTimer = setTimeout(timed(() => {
            logSaveTimer = null;
            store.set(KEYS.log, logEntries);
        }), 2000);
    }
}

export function getLog() {
    return logEntries.slice();
}

export function clearLog() {
    logEntries.length = 0;
    store.remove(KEYS.log);
}

// ---------- 请求服务端插件 ----------

export async function api(path, body = {}) {
    const { getRequestHeaders } = SillyTavern.getContext();
    let res;
    try {
        res = await fetch(API_BASE + path, {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify(body),
        });
    } catch (error) {
        throw new Error(`连不上酒馆服务器：${error?.message || error}`);
    }
    if (res.status === 404 && path === 'radio') throw new Error('请将服务端插件更新到 0.8.0 或更高版本并重启酒馆');
    if (res.status === 404) throw new Error('服务端插件没有加载（404），请检查安装');
    if (res.status === 403 || res.status === 401) throw new Error('酒馆登录已失效，请刷新页面');
    if (!res.ok) throw new Error(`请求失败（HTTP ${res.status}）`);
    const data = await res.json();
    if (!data.ok) {
        const error = new Error(data.error || '请求失败');
        error.needLogin = !!data.needLogin;
        throw error;
    }
    return data;
}

// ---------- 唯一的 <audio> 元素 ----------

let audio = null;
let silenceUrl = null;
let unlocked = false;

export function getAudio() {
    if (!audio) {
        audio = document.createElement('audio');
        audio.id = 'nep-audio';
        audio.preload = 'auto';
        audio.setAttribute('playsinline', '');
        audio.setAttribute('webkit-playsinline', '');
        document.body.appendChild(audio);
    }
    return audio;
}

// 30 秒的静音 WAV，在本地生成，不用请求文件
function getSilenceUrl() {
    if (!silenceUrl) {
        const rate = 8000;
        const n = rate * 30;
        const buf = new ArrayBuffer(44 + n);
        const v = new DataView(buf);
        const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
        w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVE');
        w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
        v.setUint32(24, rate, true); v.setUint32(28, rate, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
        w(36, 'data'); v.setUint32(40, n, true);
        new Uint8Array(buf, 44).fill(128);
        silenceUrl = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
    }
    return silenceUrl;
}

export function isSilence() {
    return !!audio && audio.dataset.silent === '1';
}

/** 播放静音：切歌取地址的空档里、或者开着「静音播放」时，保持页面不被挂起。 */
export function playSilence(onError = () => {}) {
    const a = getAudio();
    if (isSilence() && !a.paused && !a.error) return;
    a.dataset.silent = '1';
    a.loop = true;
    if (a.src !== getSilenceUrl() || a.error) a.src = getSilenceUrl();
    a.play().catch(onError);
}

/**
 * 必须在用户点击的同步流程里调用：iOS 只允许用户手势触发第一次播放，
 * 之后同一个元素换 src 再 play() 就不用手势了。
 */
export function unlock(onError) {
    if (unlocked) return;
    unlocked = true;
    playSilence(onError);
}

export function isUnlocked() {
    return unlocked;
}

// ---------- 生成状态（显示在锁屏的副标题上） ----------

export const gen = {
    state: 'idle',
    label: null,
    lastEventAt: 0,
    listeners: new Set(),
};

let ignoredGen = false;
let lastFinishKind = '';
let genEndTimer = null;
let genRevertTimer = null;
let genWatchdog = 0;
const GEN_SILENCE_MS = 20000;

// 个别后端断流时没有结束事件。长时间没收到 token 且酒馆也已退出生成，才恢复面板。
function checkGeneration() {
    if (gen.state !== 'generating') return;
    const remaining = GEN_SILENCE_MS - (Date.now() - gen.lastEventAt);
    if (remaining <= 0 && document.body.dataset.generating !== 'true' && !document.getElementById('mes_stop')?.getClientRects().length) {
        genFinish('ended');
        return;
    }
    genWatchdog = setTimeout(timed(checkGeneration), remaining > 0 ? remaining : GEN_SILENCE_MS);
}

// ---------- 卡顿自检：生成期间页面最长停顿多久、其中本扩展自己的代码占了多少 ----------

const perf = {
    own: 0, depth: 0, callbackAt: 0, stall: 0, stallAt: 0,
    wasHidden: false, bg: false, last: 0, timer: 0, startedAt: 0,
};
const STALL_TICK = 200;

/** 只累计最外层回调的同步部分。 */
export function timed(fn) {
    return function (...args) {
        if (perf.depth === 0) perf.callbackAt = performance.now();
        perf.depth++;
        try {
            return fn.apply(this, args);
        } finally {
            perf.depth--;
            if (!perf.depth && perf.timer) perf.own += performance.now() - perf.callbackAt;
        }
    };
}

function perfStart() {
    perf.own = 0;
    perf.stall = 0;
    perf.stallAt = 0;
    perf.wasHidden = document.hidden;
    perf.bg = document.hidden;
    perf.startedAt = perf.last = performance.now();
    if (perf.depth) perf.callbackAt = perf.startedAt;
    clearInterval(perf.timer);
    perf.timer = setInterval(perfSample, STALL_TICK);
}

function perfSample() {
    const now = performance.now();
    const hidden = document.hidden;
    if (!hidden && !perf.wasHidden) {
        const gap = now - perf.last - STALL_TICK;
        if (gap > perf.stall) {
            perf.stall = gap;
            perf.stallAt = now - perf.startedAt;
        }
    }
    if (hidden) perf.bg = true;
    perf.wasHidden = hidden;
    perf.last = now;
}

function perfStop() {
    if (!perf.timer) return '';
    clearInterval(perf.timer);
    perf.timer = 0;
    perfSample();
    // 结算时最外层事件尚未返回，补上这一段，避免漏掉收尾刷新。
    if (perf.depth) perf.own += perf.last - perf.callbackAt;
    const seconds = ((perf.last - perf.startedAt) / 1000).toFixed(1);
    const stall = Math.round(perf.stall);
    const peak = stall ? `（约 ${(perf.stallAt / 1000).toFixed(1)}s 处）` : '';
    perf.startedAt = 0;
    return `${seconds} 秒，页面最长停顿 ${stall} ms${peak}，本扩展占用 ${Math.round(perf.own)} ms${perf.bg ? '，含后台切换' : ''}`;
}

/** 生成期间停用背景模糊：聊天文字每来一个字，模糊层就要整块重算一次。 */
export function applyBusy() {
    const busy = gen.state === 'generating';
    for (const id of ['nep-float', 'nep-bar', 'nep-panel', 'nep-settings']) {
        document.getElementById(id)?.toggleAttribute('data-nep-busy', busy);
    }
}

function notifyGen() {
    applyBusy();
    for (const fn of gen.listeners) {
        try {
            fn();
        } catch (error) {
            console.error('[netease-player]', error);
        }
    }
    miniBar.render();
}

function setGenLabel(label, revertMs = 0) {
    gen.label = label;
    clearTimeout(genRevertTimer);
    if (label && revertMs > 0) {
        genRevertTimer = setTimeout(timed(() => setGenLabel(null)), revertMs);
    }
    notifyGen();
}

function genStart(source) {
    gen.lastEventAt = Date.now();
    clearTimeout(genEndTimer);
    if (gen.state === 'generating') return;
    lastFinishKind = '';
    gen.state = 'generating';
    genWatchdog = setTimeout(timed(checkGeneration), GEN_SILENCE_MS);
    perfStart();
    log('开始生成', source);
    setGenLabel('酒馆 · 正在生成…');
}

const showFinish = timed((kind) => {
    const labels = {
        done: '酒馆 · 回复已完成',
        stopped: '酒馆 · 已停止生成',
        ended: '酒馆 · 生成已结束',
    };
    const visible = document.visibilityState === 'visible';
    const revertMs = visible ? 8000 : Math.max(1, Number(settings.statusMinutes) || 3) * 60 * 1000;
    lastFinishKind = kind;
    setGenLabel(labels[kind] || labels.ended, revertMs);
});

function genFinish(kind) {
    gen.lastEventAt = Date.now();
    clearTimeout(genEndTimer);
    if (gen.state === 'idle') return;
    clearTimeout(genWatchdog);
    gen.state = 'idle';
    showFinish(kind);
    log('生成结束', [kind, perfStop()].filter(Boolean).join(' · '));
}

/** 最近一段时间内有没有生成相关的动静（用于判断音乐是不是被提示音打断）。 */
export function genRecentlyActive(ms) {
    return gen.state === 'generating' || Date.now() - gen.lastEventAt < ms;
}

function bindGenerationEvents() {
    const { eventSource, eventTypes } = SillyTavern.getContext();
    const ignoredTypes = new Set(['quiet']);

    eventSource.on(eventTypes.GENERATION_STARTED, timed((type, _options, dryRun) => {
        if (dryRun) return;
        ignoredGen = ignoredTypes.has(type);
        if (ignoredGen) return;
        genStart(`事件 ${type || 'normal'}`);
    }));

    let tokenLogged = false;
    eventSource.on(eventTypes.STREAM_TOKEN_RECEIVED, timed(() => {
        if (ignoredGen) return;
        gen.lastEventAt = Date.now();
        if (gen.state !== 'generating') {
            tokenLogged = false;
            return;
        }
        if (!tokenLogged) {
            tokenLogged = true;
            log('收到流式 token');
        }
    }));

    eventSource.on(eventTypes.MESSAGE_RECEIVED, timed((messageId, type) => {
        if (ignoredGen || type === 'quiet' || type === 'impersonate' || type === 'first_message') return;
        log('新消息', `#${messageId} ${type || ''}`);
        tokenLogged = false;
        if (gen.state === 'generating') {
            genFinish('done');
        } else if (lastFinishKind === 'ended' && Date.now() - gen.lastEventAt < 5000) {
            // 消息迟到只更新文案，不重复结算，也不覆盖手动停止。
            showFinish('done');
        }
    }));

    eventSource.on(eventTypes.GENERATION_ENDED, timed(() => {
        ignoredGen = false;
        log('事件 generation_ended');
        if (gen.state !== 'generating') return;
        // 流式生成时 ENDED 会早于 MESSAGE_RECEIVED，稍等一下再判断
        clearTimeout(genEndTimer);
        genEndTimer = setTimeout(timed(() => {
            if (gen.state === 'generating') genFinish('ended');
        }), 600);
    }));

    eventSource.on(eventTypes.GENERATION_STOPPED, timed(() => {
        ignoredGen = false;
        log('事件 generation_stopped');
        genFinish('stopped');
    }));

    // 备用信号：酒馆在生成期间会给 body 加 data-generating
    new MutationObserver(timed(() => {
        const generating = document.body.dataset.generating === 'true';
        if (generating) {
            if (!ignoredGen && gen.state === 'idle') genStart('界面状态');
            return;
        }
        ignoredGen = false;
        if (gen.state === 'generating') {
            clearTimeout(genEndTimer);
            genEndTimer = setTimeout(timed(() => {
                if (gen.state === 'generating' && document.body.dataset.generating !== 'true') {
                    genFinish('ended');
                }
            }), 600);
        }
    })).observe(document.body, { attributes: true, attributeFilter: ['data-generating'] });

    document.addEventListener('visibilitychange', timed(() => {
        if (perf.timer) {
            if (document.hidden) perfSample();
            else {
                // 后台可能完全不触发定时器，从切回前台的时刻重新采样。
                perf.last = performance.now();
                perf.wasHidden = false;
            }
        }
        log(document.visibilityState === 'visible' ? '回到页面' : '离开页面');
        if (document.visibilityState === 'visible' && gen.label && gen.state === 'idle') {
            setGenLabel(gen.label, 3000);
        }
    }));
    window.addEventListener('pageshow', (e) => {
        if (e.persisted) log('页面从缓存恢复');
    });
}

// ---------- 懒加载 ----------

let enginePromise = null;
let panelPromise = null;
let engineModule = null;

export function loadEngine() {
    if (!enginePromise) {
        enginePromise = import('./engine.js').then((m) => {
            m.init();
            engineModule = m;
            return m;
        });
        enginePromise.catch(() => {
            enginePromise = null;
        });
    }
    return enginePromise;
}

export function loadPanel() {
    if (!panelPromise) {
        panelPromise = Promise.all([loadEngine(), import('./panel.js')]).then(([, m]) => m);
        panelPromise.catch(() => {
            panelPromise = null;
        });
    }
    return panelPromise;
}

function reportLoadError(error) {
    console.error('[netease-player]', error);
    globalThis.toastr?.error(`播放器加载失败：${error?.message || error}`);
}

let panelModule = null;

/** 打开完整面板；view 给出时直接进那一页（如 'now'：正在播放和接下来播放）。 */
export async function openPanel(view) {
    miniBar.show();
    collapseFloat();
    try {
        const panel = await loadPanel();
        panelModule = panel;
        panel.open(typeof view === 'string' ? view : undefined);
        miniBar.setAway(true);
    } catch (error) {
        reportLoadError(error);
    }
}

// ---------- 液态玻璃 ----------

// 悬浮胶囊、迷你播放条和展开面板共用。
// - 颜色：按主题文字颜色判断深浅（文字深 → 浅色玻璃），设置里可以手动指定。
// - 质感：默认「通透」，用背景模糊 + 提高饱和度，底色半透明；「不透明」不做模糊，底色接近实色。
//   模糊只在胶囊（很小）和面板（打开时背后的聊天基本不动）上，滑动聊天记录时每帧重算的面积很小。
// - 立体感：顶部高光点、上沿亮边、下沿暗边、内侧厚度阴影、斜向边缘反光（::before）。
const CSS = `
#nep-float,#nep-bar,#nep-panel{
--nep-glass:rgba(250,250,252,.96);--nep-sheen:rgba(255,255,255,.85);--nep-rim:rgba(255,255,255,1);--nep-rim-2:rgba(255,255,255,.35);
--nep-glint:rgba(255,255,255,.8);--nep-depth:rgba(0,0,0,.07);--nep-blur:16px;
--nep-ink:#1d1d1f;--nep-ink-2:rgba(60,60,67,.7);--nep-raise:rgba(118,118,128,.12);--nep-raise-2:rgba(118,118,128,.2);
--nep-raise-3:rgba(118,118,128,.3);--nep-seg:#fff;--nep-paper:#fff;--nep-accent:#d33a31;--nep-on-accent:#fff;
--nep-tint:#fbe9e7;--nep-tint-2:#f6d3cf;--nep-tint-ink:#8a1f19;--nep-ok:#1d8a3a;--nep-busy:#b35c00;
--nep-shadow:0 12px 32px rgba(0,0,0,.16),0 2px 6px rgba(0,0,0,.08);--nep-spring:cubic-bezier(.32,1.28,.48,1);
font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif;
-webkit-font-smoothing:antialiased;
/* 酒馆主题会给 body 加文字阴影、字距、斜体等，这里一律不继承 */
font-style:normal;font-weight:400;letter-spacing:0;word-spacing:0;text-shadow:none;text-transform:none;text-indent:0;text-align:left}
:root[data-nep-glass=dark] #nep-float,:root[data-nep-glass=dark] #nep-bar,:root[data-nep-glass=dark] #nep-panel{
--nep-glass:rgba(34,34,36,.96);--nep-sheen:rgba(255,255,255,.13);--nep-rim:rgba(255,255,255,.42);--nep-rim-2:rgba(255,255,255,.08);
--nep-glint:rgba(255,255,255,.16);--nep-depth:rgba(0,0,0,.4);
--nep-ink:#fff;--nep-ink-2:rgba(235,235,245,.66);--nep-raise:rgba(118,118,128,.24);--nep-raise-2:rgba(118,118,128,.34);
--nep-raise-3:rgba(118,118,128,.46);--nep-seg:rgba(99,99,102,.95);--nep-paper:#2c2c2e;--nep-accent:#ff5c52;--nep-on-accent:#fff;
--nep-tint:rgba(255,92,82,.14);--nep-tint-2:rgba(255,92,82,.24);--nep-tint-ink:#ffb4ae;--nep-ok:#30d158;--nep-busy:#ff9f0a;
--nep-shadow:0 12px 32px rgba(0,0,0,.4),0 2px 6px rgba(0,0,0,.25)}
/* 酒馆快速模式会强制禁用背景模糊。面板和抽屉只在允许模糊且空闲时用半透明底。 */
#nep-panel{--nep-base:#f8f9fb;--nep-glass:var(--nep-base);--nep-clear:rgba(249,250,252,.90);
--nep-ink:#1c202a;--nep-ink-2:#656b79;--nep-raise:rgba(68,76,96,.075);--nep-raise-2:rgba(68,76,96,.14);
--nep-line:rgba(32,39,59,.06);--nep-hover:#f3f4f8;--nep-accent:#cf3446;--nep-tint:#fce9ec;
background:var(--nep-glass);box-shadow:0 20px 64px rgba(16,22,35,.22),0 2px 10px rgba(16,22,35,.09),inset 0 0 0 1px var(--nep-line)}
#nep-panel::before{display:none}
:root[data-nep-glass=dark] #nep-panel{--nep-base:#141519;--nep-glass:var(--nep-base);--nep-clear:rgba(20,21,25,.92);
--nep-paper:#202228;--nep-ink:#f6f7fa;--nep-ink-2:#adb1be;--nep-raise:rgba(224,230,255,.085);
--nep-raise-2:rgba(224,230,255,.16);--nep-line:rgba(255,255,255,.06);--nep-hover:#292b33;--nep-accent:#ff7080;--nep-on-accent:#221319}

/* 液态玻璃是用户指定的样式 */
.nep-glass{color:var(--nep-ink);
/* taste-skill-ignore: 玻璃高光 */background:radial-gradient(130% 100% at 18% -24%,var(--nep-glint),rgba(255,255,255,0) 52%),
/* taste-skill-ignore: 玻璃高光 */linear-gradient(180deg,var(--nep-sheen),rgba(255,255,255,0) 60%),var(--nep-glass);
box-shadow:inset 0 1px 1px var(--nep-rim),inset 0 -1px 1px var(--nep-rim-2),inset 0 14px 22px -18px var(--nep-rim),
inset 0 -14px 24px -18px var(--nep-depth),var(--nep-shadow)}
.nep-glass::before{content:"";position:absolute;inset:0;z-index:0;padding:1px;border-radius:inherit;pointer-events:none;
/* taste-skill-ignore: 玻璃边缘反光 */background:linear-gradient(135deg,var(--nep-rim),var(--nep-rim-2) 30%,rgba(255,255,255,0) 50%,var(--nep-rim-2) 70%,var(--nep-rim));
/* taste-skill-ignore: 玻璃边缘反光 */-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;
/* taste-skill-ignore: 玻璃边缘反光 */mask:linear-gradient(#000 0 0) content-box exclude,linear-gradient(#000 0 0)}
@supports ((-webkit-backdrop-filter:blur(1px)) or (backdrop-filter:blur(1px))){
/* taste-skill-ignore: 用户指定的通透玻璃 */:root[data-nep-glassfx=clear] .nep-glass{-webkit-backdrop-filter:blur(var(--nep-blur)) saturate(1.9);backdrop-filter:blur(var(--nep-blur)) saturate(1.9)}
:root[data-nep-glassfx=clear] #nep-float,:root[data-nep-glassfx=clear] #nep-bar{--nep-glass:rgba(255,255,255,.52);--nep-sheen:rgba(255,255,255,.6)}
:root[data-nep-glassfx=clear] body:not(.no-blur) #nep-panel:not([data-nep-busy]){--nep-glass:var(--nep-clear);--nep-blur:20px}
:root[data-nep-glassfx=clear][data-nep-glass=dark] #nep-float,:root[data-nep-glassfx=clear][data-nep-glass=dark] #nep-bar{
--nep-glass:rgba(40,40,44,.52);--nep-sheen:rgba(255,255,255,.1)}
}
/* 生成期间（[data-nep-busy]）停用背景模糊，换成实色的底：聊天文字逐字刷新时不必每帧重算模糊 */
:root :is(#nep-float,#nep-bar,#nep-panel)[data-nep-busy]{-webkit-backdrop-filter:none;backdrop-filter:none}
:root[data-nep-glassfx=clear] :is(#nep-float,#nep-bar)[data-nep-busy]{--nep-glass:#f8f8fa;--nep-sheen:rgba(255,255,255,.85)}
:root[data-nep-glassfx=clear][data-nep-glass=dark] :is(#nep-float,#nep-bar)[data-nep-busy]{--nep-glass:#222224;--nep-sheen:rgba(255,255,255,.13)}
#nep-bar[hidden],#nep-float[hidden]{display:none!important}
.nep-art{flex:none;position:relative;display:grid;place-items:center;overflow:hidden;background:var(--nep-raise-2);color:var(--nep-ink-2)}
/* 没有封面时不占位 */
.nep-art:not(.nep-has-img){display:none!important}
.nep-art img{display:block;width:100%;height:100%;object-fit:cover}
[data-nep-tone=gen]{color:var(--nep-busy)!important}
[data-nep-tone=done]{color:var(--nep-ok)!important}
[data-nep-tone]::before{content:"";display:inline-block;width:6px;height:6px;margin:0 5px 1px 0;border-radius:50%;
background:currentColor;vertical-align:middle}

#nep-float{position:fixed;z-index:2910;left:0;top:0;box-sizing:border-box;border-radius:24px;overflow:hidden;
font-size:13px;line-height:1.25;white-space:nowrap;will-change:transform;contain:layout style;
transition:opacity .2s ease,scale .3s var(--nep-spring),visibility 0s;
touch-action:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent}
/* 展开、收回：元素直接取卡片大小，只对 clip-path 做弹性过渡，形变期间不重排 */
#nep-float.nep-morph{transition:opacity .2s ease,scale .3s var(--nep-spring),visibility 0s,clip-path .46s var(--nep-spring)}
#nep-float[data-state=compact]:active:not(.nep-dragging,.nep-card){scale:.96}
/* 卡片是纯黑的，背后的模糊看不见：关掉背景模糊和玻璃描边，形变时每帧只画一块黑底 */
#nep-float.nep-card{border-radius:32px;touch-action:manipulation;background:#000;box-shadow:none;
-webkit-backdrop-filter:none;backdrop-filter:none}
#nep-float.nep-card::before{display:none}
#nep-float.nep-away{opacity:0;visibility:hidden;pointer-events:none;transition:opacity .2s ease,visibility 0s .2s}
#nep-float.nep-dragging{scale:1.04}
#nep-float button{flex:none;border:0;border-radius:50%;padding:0;background:transparent;color:inherit;cursor:pointer;
display:grid;place-items:center;-webkit-tap-highlight-color:transparent;transition:background-color .15s ease,scale .15s ease}
#nep-float button:active{background:var(--nep-raise-2);scale:.92}
#nep-float :is(button,[role=button]):focus-visible{outline:2px solid var(--nep-accent);outline-offset:1px}
.nep-compact{position:relative;z-index:1;display:flex;align-items:center;gap:6px;width:max-content;max-width:min(268px,74vw);
box-sizing:border-box;padding:4px 3px 4px 5px;transition:opacity .2s ease}
#nep-float.nep-card .nep-compact{opacity:0;pointer-events:none;transition-duration:.1s}
#nep-float .nep-info{display:flex;align-items:center;gap:8px;min-width:0;margin-right:2px;cursor:pointer;outline:0;border-radius:17px}
#nep-float .nep-compact .nep-art{width:30px;height:30px;border-radius:50%;font-size:12px}
/* 没有封面时文字离左边缘太近，左右留白对不上：补到和右侧按键的留白相当 */
#nep-float.nep-noart .nep-compact{padding-left:15px}
#nep-float .nep-text{display:flex;flex-direction:column;justify-content:center;min-width:56px;max-width:10.5em;height:32px}
#nep-float .nep-title,#nep-float .nep-sub{overflow:hidden;text-overflow:ellipsis}
#nep-float .nep-title{font-size:13px;font-weight:600;line-height:16px}
#nep-float .nep-sub{font-size:11px;line-height:14px;color:var(--nep-ink-2)}
#nep-float .nep-play{width:32px;height:32px;font-size:14px}
#nep-float .nep-next{width:30px;height:32px;font-size:13px;color:var(--nep-ink-2)}

/* 中间态：仿灵动岛展开后的音乐卡片，始终纯黑，不跟玻璃颜色走 */
#nep-float .nep-mid{position:absolute;z-index:1;inset:0;border-radius:inherit;background:#000;color:#fff;opacity:0;pointer-events:none;
transition:opacity .2s ease}
#nep-float.nep-card .nep-mid{opacity:1;transition-duration:0s}
#nep-float[data-state=mid] .nep-mid{pointer-events:auto}
.nep-mid-inner{position:absolute;left:0;top:0;width:var(--nep-mid-w,384px);height:var(--nep-mid-h,200px);box-sizing:border-box;
padding:18px 20px 10px;display:flex;flex-direction:column;white-space:nowrap;opacity:0;transform:scale(.96);transform-origin:50% 0;
transition:opacity .12s ease,transform .4s var(--nep-spring)}
#nep-float[data-state=mid] .nep-mid-inner{opacity:1;transform:none;transition:opacity .22s ease .05s,transform .46s var(--nep-spring)}
.nep-wave{display:flex;align-items:center;gap:2px;flex:none;height:16px;align-self:flex-start;margin-top:4px}
.nep-wave i{width:3px;height:16px;border-radius:2px;background:#ff6b81;transform:scaleY(.3);
animation:nep-wave .9s ease-in-out infinite alternate;animation-play-state:paused}
.nep-wave i:nth-child(2){animation-duration:.62s;animation-delay:-.2s}
.nep-wave i:nth-child(3){animation-duration:.78s;animation-delay:-.45s}
.nep-wave i:nth-child(4){animation-duration:.55s;animation-delay:-.1s}
@keyframes nep-wave{to{transform:scaleY(1)}}
#nep-float[data-playing][data-state=mid] .nep-wave i{animation-play-state:running}
.nep-mid-head{display:flex;align-items:center;gap:14px}
.nep-mid-head .nep-art{width:56px;height:56px;border-radius:12px;cursor:pointer}
.nep-mid-text{flex:1;min-width:0;cursor:pointer;outline:0;border-radius:8px}
.nep-mid-title,.nep-mid-sub{overflow:hidden;text-overflow:ellipsis}
.nep-mid-title{font-size:17px;font-weight:600;line-height:1.3;color:#fff}
.nep-mid-sub{margin-top:2px;font-size:14px;color:rgba(235,235,245,.6)}
.nep-mid-track{height:4px;margin-top:16px;border-radius:2px;background:rgba(255,255,255,.22);overflow:hidden}
.nep-mid-track i{display:block;height:100%;border-radius:2px;background:#fff;transform-origin:0 50%;transform:scaleX(0);transition:transform .9s linear}
.nep-mid-times{display:flex;justify-content:space-between;margin-top:6px;font-size:12px;color:rgba(235,235,245,.6);font-variant-numeric:tabular-nums}
.nep-mid-main{flex:none;display:flex;flex-direction:column;height:172px}
.nep-mid-controls{display:flex;align-items:center;justify-content:space-between;margin:auto -8px 0}
/* 卡片下半：接下来的几首，点一下直接换歌 */
.nep-mid-list{flex:none;margin-top:10px;padding-top:8px;border-top:1px solid rgba(255,255,255,.12)}
.nep-mid-list:empty{display:none}
.nep-mid-label{height:16px;font-size:11px;font-weight:600;line-height:16px;color:rgba(235,235,245,.45)}
.nep-mid-row{display:flex;align-items:center;gap:10px;height:44px;margin:0 -8px;padding:0 8px;border-radius:10px;cursor:pointer;outline:0;
transition:background-color .15s ease}
.nep-mid-row:active{background:rgba(255,255,255,.14)}
.nep-mid-row img{flex:none;width:30px;height:30px;border-radius:7px;object-fit:cover;background:rgba(255,255,255,.12)}
.nep-mid-row b{flex:0 1 auto;min-width:0;font-size:14px;font-weight:500;color:#fff;overflow:hidden;text-overflow:ellipsis}
.nep-mid-row span{flex:1 1 0;min-width:2.5em;font-size:12px;color:rgba(235,235,245,.5);overflow:hidden;text-overflow:ellipsis}
#nep-float .nep-mid-controls button{width:50px;height:50px;font-size:22px;color:#fff}
#nep-float .nep-mid-controls button:active{background:rgba(255,255,255,.14)}
#nep-float .nep-mid-controls .nep-mid-play{width:58px;height:58px;font-size:30px}
#nep-float .nep-mid-controls .nep-mid-full{font-size:19px}
#nep-float .nep-mid-like{font-size:22px}
#nep-float .nep-mid-like.nep-on{color:#ff453a}
.nep-mid-like:not(.nep-on) i{color:transparent;-webkit-text-stroke:1.8px #fff}
#nep-float [data-nep-tone=gen]{color:#ff9f0a!important}
#nep-float [data-nep-tone=done]{color:#30d158!important}

/* 主题或别的扩展可能给输入区的子元素关掉指针事件、盖上别的层：这里明确写回来 */
#nep-bar{position:relative;z-index:2;display:flex;align-items:center;gap:6px;width:100%;box-sizing:border-box;margin:0 0 4px;
padding:3px 4px 3px 5px;border-radius:22px;font-size:14px;white-space:nowrap;pointer-events:auto;
touch-action:manipulation;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}
#nep-bar>*{position:relative;z-index:1}
#nep-bar .nep-art{width:30px;height:30px;border-radius:50%;font-size:12px}
#nep-bar .nep-info{flex:1;min-width:0;overflow:hidden;line-height:1.25;cursor:pointer}
#nep-bar .nep-title,#nep-bar .nep-sub{overflow:hidden;text-overflow:ellipsis}
#nep-bar .nep-title{font-weight:600}
#nep-bar .nep-sub{color:var(--nep-ink-2);font-size:12px}
#nep-bar button{flex:none;width:36px;height:36px;border:0;border-radius:50%;background:transparent;color:inherit;
font-size:15px;cursor:pointer;pointer-events:auto;touch-action:manipulation;-webkit-tap-highlight-color:transparent;
transition:background-color .15s ease,scale .15s ease}
#nep-bar button:active{background:var(--nep-raise-2);scale:.92}
#nep-bar .nep-resume{width:auto;padding:0 14px;border-radius:18px;background:var(--nep-raise-2);font:600 13px/1 inherit}
/* 外层标题、箭头和开合动画由酒馆控制。按扩展栏的实际宽度排版。 */
#nep-settings{--nep-s-bg:#f8f9fb;--nep-s-clear:rgba(249,250,252,.94);--nep-s-text:#21232b;--nep-s-sub:#545a65;
--nep-s-fill:#eaecef;--nep-s-selected:white;--nep-s-line:rgba(28,32,42,.09);--nep-s-accent:#d72c40;--nep-s-focus:#c72f43}
:root[data-nep-glass=dark] #nep-settings{--nep-s-bg:#141519;--nep-s-clear:rgba(20,21,25,.94);--nep-s-text:#f6f6fa;--nep-s-sub:#c2c5d0;
--nep-s-fill:#25272e;--nep-s-selected:#424550;--nep-s-line:rgba(255,255,255,.1);--nep-s-focus:#ff8090}
#nep-settings .nep-s-body{container-type:inline-size;margin:0 0 6px;padding:0 16px;background:var(--nep-s-bg);border-radius:16px;
color:var(--nep-s-text);font:14px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;
text-align:left;text-indent:0;word-spacing:normal}
@supports ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){
:root[data-nep-glassfx=clear] body:not(.no-blur) #nep-settings:not([data-nep-busy]) .nep-s-body{background:var(--nep-s-clear);
-webkit-backdrop-filter:blur(16px) saturate(1.4);backdrop-filter:blur(16px) saturate(1.4)}}
#nep-settings .nep-s-body *{box-sizing:border-box;letter-spacing:normal;text-shadow:none;text-transform:none}
#nep-settings .nep-s-body button{display:inline-flex;align-items:center;justify-content:center;gap:7px;cursor:pointer;color:inherit;
background:none;border:0;box-shadow:none;filter:none;font:inherit;min-height:36px;min-width:0;margin:0;padding:0;border-radius:9px;
touch-action:manipulation;-webkit-tap-highlight-color:transparent}
#nep-settings .nep-s-body button:focus-visible{outline:2px solid var(--nep-s-focus);outline-offset:2px}
#nep-settings .nep-s-body button:disabled{opacity:.45;cursor:default}
#nep-settings .nep-s-body button:active:not(:disabled){opacity:.8}
#nep-settings .nep-s-icon{display:block;flex:none;width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.75;
stroke-linecap:round;stroke-linejoin:round;pointer-events:none}
#nep-settings :is(.nep-s-actions,.nep-s-row){display:flex;align-items:center;justify-content:space-between;gap:10px}
#nep-settings .nep-s-actions{padding:14px 0;color:var(--nep-s-sub);font-size:13px}
#nep-settings .nep-s-actions [data-act=open]{background:var(--nep-s-accent);color:white;font-weight:600;font-size:14px;
padding:0 18px;min-height:38px;border-radius:22px}
#nep-settings [data-act=open] .nep-s-icon{width:14px;fill:currentColor}
#nep-settings .nep-s-rows{padding:5px 0;border-block:1px solid var(--nep-s-line)}
#nep-settings .nep-s-row{min-height:55px}
#nep-settings .nep-s-label{display:flex;align-items:center;gap:9px;font-weight:550;white-space:nowrap}
#nep-settings .nep-s-label .nep-s-icon{color:var(--nep-s-sub)}
#nep-settings .nep-s-seg{display:flex;flex:0 1 260px;padding:3px;border-radius:12px;background:var(--nep-s-fill)}
#nep-settings .nep-s-seg button{flex:1;min-height:34px;font-size:13px;gap:5px;color:var(--nep-s-sub);white-space:nowrap}
#nep-settings .nep-s-seg .nep-s-icon{width:15px;height:15px}
#nep-settings .nep-s-seg button[aria-pressed=true]{color:var(--nep-s-text);font-weight:600;background:var(--nep-s-selected);
box-shadow:0 1px 4px rgba(0,0,0,.11),0 0 0 1px rgba(0,0,0,.02)}
#nep-settings .nep-s-body .nep-s-versions{width:100%;min-height:50px;font-size:13px;color:var(--nep-s-sub)}
#nep-settings .nep-s-version{margin-left:auto;font:500 12px system-ui,sans-serif}
#nep-settings .nep-s-versions[aria-expanded=true] .nep-s-icon:last-child{transform:rotate(90deg)}
#nep-settings .nep-updates{padding-bottom:14px}
#nep-settings .nep-updates button{background:var(--nep-s-fill);padding:0 12px}
#nep-settings .nep-s-body [hidden]{display:none!important}
@media (hover:hover){
#nep-settings .nep-s-body button:hover:not(:disabled,[aria-pressed=true],[data-act=open]){color:var(--nep-s-focus)}
#nep-settings .nep-s-actions [data-act=open]:hover{filter:brightness(1.08)}}
@container(max-width:340px){
#nep-settings .nep-s-label{font-size:13px;gap:6px}
#nep-settings .nep-s-seg .nep-s-icon{display:none}
#nep-settings .nep-s-seg button{font-size:12px}}
@container(max-width:274px){
#nep-settings .nep-s-label .nep-s-icon{display:none}
#nep-settings .nep-s-actions [data-act=open]{padding:0 12px;font-size:13px}}
@container(max-width:229px){
#nep-settings .nep-s-row{flex-direction:column;align-items:stretch;gap:5px;padding:6px 0}
#nep-settings .nep-s-seg{flex-basis:auto}
#nep-settings .nep-s-actions{flex-wrap:wrap}}
.nep-update-actions{display:flex;gap:8px;flex-wrap:wrap}
.nep-updates{font-size:13px;color:var(--nep-s-sub,var(--nep-ink-2));overflow-wrap:anywhere}
.nep-updates [hidden]{display:none!important}
.nep-update-actions,.nep-update-msg:not([hidden]){margin-top:10px}
.nep-update-msg button{margin-top:6px!important;margin-right:6px!important}

@media (prefers-reduced-motion:reduce){
.nep-wave i{animation:none!important}
#nep-float,#nep-float.nep-morph,.nep-compact,#nep-float .nep-mid,.nep-mid-inner{transition-duration:.01s!important}}
`;

// 默认在顶栏下方居中；y 为 null 表示「贴着顶栏」，按顶栏实际高度算
const FLOAT_MARGIN = 6;
const FLOAT_DEFAULT_POS = { x: 0.5, y: null };
const ART = '<span class="nep-art"><img alt=""></span>';
const WAVE = '<span class="nep-wave" aria-hidden="true"><i></i><i></i><i></i><i></i></span>';
// 中间态（播放卡片）的大小：固定，内容不在形变动画里重排
const MID_NEXT_MAX = 3;
let midRows = 0; // 卡片下半当前列了几首
const midSize = () => ({ w: Math.round(Math.min(384, window.innerWidth - 24)), h: 200 + (midRows ? 35 + 44 * midRows : 0) });
const MID_RADIUS = 32;
const MORPH_MS = 460;

const fmtTime = (sec) => {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    return `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
};

// 播放类按钮：播放逻辑已加载就同步调用（保持在用户手势里）；
// 没加载时先同步解锁音频，再去加载
const withEngine = (fn) => () => {
    if (engineModule) {
        fn(engineModule);
        return;
    }
    unlock();
    loadEngine().then(fn).catch(reportLoadError);
};

function injectStyle() {
    if (document.getElementById('nep-style')) return;
    const style = document.createElement('style');
    style.id = 'nep-style';
    style.textContent = CSS;
    document.head.appendChild(style);
}

/** rgb()/rgba()/#rgb/#rrggbb 转亮度（0 暗 ~ 1 亮），认不出返回 null。 */
function luminanceOf(color) {
    let rgb = null;
    const fn = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(color);
    if (fn) {
        rgb = fn.slice(1, 4).map(Number);
    } else {
        const hex = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(color)?.[1];
        if (hex) {
            const full = hex.length === 3 ? [...hex].map(c => c + c).join('') : hex;
            rgb = [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16));
        }
    }
    if (!rgb || rgb.some(n => !Number.isFinite(n))) return null;
    return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
}

// 酒馆改 <html>/<body> 的样式或 class 很频繁，主题颜色没变时直接用上次的结果，不插探测节点、不重算整页样式
let inkCache = { raw: null, lum: 1 };

/** 主题文字颜色的亮度（0 暗 ~ 1 亮）；取不到时按深色主题处理。 */
function themeInkLuminance() {
    const raw = getComputedStyle(document.body).getPropertyValue('--SmartThemeBodyColor').trim();
    if (raw === inkCache.raw) return inkCache.lum;
    let lum = luminanceOf(raw);
    if (lum == null) {
        // 变量写成颜色名等少见格式时，才让浏览器换算一次
        const probe = document.createElement('span');
        probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--SmartThemeBodyColor)';
        document.body.appendChild(probe);
        lum = luminanceOf(getComputedStyle(probe).color) ?? 1;
        probe.remove();
    }
    inkCache = { raw, lum };
    return lum;
}

/** 按设置或主题决定浅色 / 深色玻璃、通透 / 不透明，写在 <html data-nep-glass data-nep-glassfx>。 */
export function applyGlass() {
    const root = document.documentElement;
    const mode = settings.glass === 'light' || settings.glass === 'dark'
        ? settings.glass
        : (themeInkLuminance() < 0.5 ? 'light' : 'dark');
    if (root.dataset.nepGlass !== mode) root.dataset.nepGlass = mode;
    const fx = settings.glassFx === 'solid' ? 'solid' : 'clear';
    if (root.dataset.nepGlassfx !== fx) root.dataset.nepGlassfx = fx;
}

function watchTheme() {
    // 酒馆换主题时改的是 <html> / <body> 上的样式变量和 class。读一次主题色要浏览器先把整页样式算完，
    // 所以攒 400ms 只查一次；生成期间不查（聊天在逐字刷新），等生成结束再补
    // 换主题也可能改了顶栏高度：同一时机重量顶栏下沿，胶囊重新贴位
    let timer = 0;
    let dirty = false;
    const recheck = () => {
        dirty = true;
        if (timer || gen.state === 'generating') return;
        timer = setTimeout(timed(() => {
            timer = 0;
            if (gen.state === 'generating') return;
            dirty = false;
            if (!settings.glass || settings.glass === 'auto') applyGlass();
            resetTopLine();
            const el = miniBar.float;
            if (el && !el.hidden && !el.classList.contains('nep-dragging')) placeFloat(el);
        }), 400);
    };
    gen.listeners.add(() => { if (dirty && gen.state === 'idle') recheck(); });
    const observer = new MutationObserver(recheck);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
    observer.observe(document.body, { attributes: true, attributeFilter: ['style', 'class'] });
}

// ---------- 点按 ----------

// 触屏上的点按由指针事件直接判定，不等浏览器合成 click：页面上别的脚本拦下触摸事件、
// 或刚拖动过，click 都可能不来。抬手后补来的那次 click 在捕获阶段丢弃，
// 否则它会落到刚展开、正好在手指下面的卡片上。
const TAP_SLOP = 8;
let ghost = null; // { x, y, until }

function swallowGhostClick(e) {
    if (!ghost || performance.now() > ghost.until) return;
    if (Math.hypot(e.clientX - ghost.x, e.clientY - ghost.y) > 30) return;
    ghost = null;
    e.stopPropagation();
    e.preventDefault();
}

export function onTap(node, fn) {
    let down = null;
    node.addEventListener('pointerdown', (e) => {
        down = e.pointerType === 'mouse' ? null : { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp };
    });
    node.addEventListener('pointercancel', () => {
        down = null;
    });
    node.addEventListener('pointerup', (e) => {
        const d = down;
        down = null;
        if (!d || e.pointerId !== d.id || e.timeStamp - d.t > 700) return;
        if (Math.hypot(e.clientX - d.x, e.clientY - d.y) >= TAP_SLOP) return;
        ghost = { x: e.clientX, y: e.clientY, until: performance.now() + 500 };
        fn(e);
    });
    // 鼠标、键盘和读屏软件走 click
    node.addEventListener('click', fn);
}

function createBar() {
    const el = document.createElement('div');
    el.id = 'nep-bar';
    el.className = 'nep-glass';
    el.hidden = true;
    el.innerHTML = `${ART}
        <div class="nep-info" title="展开播放器"><div class="nep-title"></div><div class="nep-sub"></div></div>
        <button type="button" class="nep-resume" hidden>继续播放</button>
        <button type="button" class="nep-play" aria-label="播放/暂停"><i class="nep-glyph fa-solid fa-play"></i></button>
        <button type="button" class="nep-next" aria-label="下一首"><i class="fa-solid fa-forward-step"></i></button>
        <button type="button" class="nep-open" aria-label="展开播放器"><i class="fa-solid fa-chevron-up"></i></button>`;
    const form = document.getElementById('send_form');
    if (form?.parentElement) {
        form.parentElement.insertBefore(el, form);
    } else {
        document.body.appendChild(el);
    }
    onTap(el.querySelector('.nep-play'), withEngine(e => e.toggle()));
    onTap(el.querySelector('.nep-resume'), withEngine(e => e.resume()));
    onTap(el.querySelector('.nep-next'), withEngine(e => e.next()));
    onTap(el.querySelector('.nep-open'), () => openPanel());
    onTap(el.querySelector('.nep-info'), () => openPanel());
    return el;
}

/**
 * 悬浮胶囊有两层：收起时的胶囊（.nep-compact），轻点后原地展开的播放卡片（.nep-mid）。
 * 卡片上点列表键、封面或歌名才打开完整面板。
 */
function createFloat() {
    const el = document.createElement('div');
    el.id = 'nep-float';
    el.className = 'nep-glass';
    el.hidden = true;
    el.dataset.state = 'compact';
    el.innerHTML = `
        <div class="nep-compact">
            <div class="nep-info" role="button" tabindex="0" aria-label="展开播放卡片（按住可拖动）">
                ${ART}<div class="nep-text"><div class="nep-title"></div><div class="nep-sub"></div></div>
            </div>
            <button type="button" class="nep-play" aria-label="播放/暂停"><i class="nep-glyph fa-solid fa-play"></i></button>
            <button type="button" class="nep-next" aria-label="下一首"><i class="fa-solid fa-forward"></i></button>
        </div>
        <div class="nep-mid" aria-hidden="true"><div class="nep-mid-inner"><div class="nep-mid-main">
            <div class="nep-mid-head">${ART}
                <div class="nep-mid-text" role="button" tabindex="-1" aria-label="打开正在播放">
                    <div class="nep-mid-title"></div><div class="nep-mid-sub"></div></div>
                ${WAVE}
            </div>
            <div class="nep-mid-track"><i></i></div>
            <div class="nep-mid-times"><span class="nep-mid-cur">0:00</span><span class="nep-mid-dur">0:00</span></div>
            <div class="nep-mid-controls">
                <button type="button" class="nep-mid-full" tabindex="-1" aria-label="打开播放队列"><i class="fa-solid fa-list-ul"></i></button>
                <button type="button" class="nep-mid-prev" tabindex="-1" aria-label="上一首"><i class="fa-solid fa-backward"></i></button>
                <button type="button" class="nep-mid-play" tabindex="-1" aria-label="播放/暂停"><i class="nep-glyph fa-solid fa-play"></i></button>
                <button type="button" class="nep-mid-next" tabindex="-1" aria-label="下一首"><i class="fa-solid fa-forward"></i></button>
                <button type="button" class="nep-mid-like" tabindex="-1" aria-label="红心"><i class="fa-solid fa-heart"></i></button>
            </div></div>
            <div class="nep-mid-list"></div>
        </div></div>`;
    document.body.appendChild(el);
    const on = (sel, fn) => onTap(el.querySelector(sel), fn);
    on('.nep-play', withEngine(e => e.toggle()));
    on('.nep-next', withEngine(e => e.next()));
    on('.nep-info', (e) => expandFloat(e.type === 'click' && e.detail === 0));
    on('.nep-mid-play', withEngine(e => e.toggle()));
    on('.nep-mid-prev', withEngine(e => e.prev()));
    on('.nep-mid-next', withEngine(e => e.next()));
    on('.nep-mid-like', () => toggleCurrentLike());
    // 卡片上的列表键、封面、歌名直接进「正在播放」（下面就是接下来播放的歌），点一下就能换歌
    for (const sel of ['.nep-mid-full', '.nep-mid-text', '.nep-mid-head .nep-art']) on(sel, () => openPanel('now'));
    on('.nep-mid-list', (e) => {
        const row = e.target.closest('.nep-mid-row');
        if (row && engineModule) engineModule.playIndex(Number(row.dataset.i));
    });
    el.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            collapseFloat();
            el.querySelector('.nep-info').focus({ preventScroll: true });
        } else if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[role=button]')) {
            e.preventDefault();
            e.target.click();
        }
    });
    bindDrag(el);
    // 胶囊宽度随歌名变。由浏览器在排版完成后把新尺寸报过来再挪位置，不在改文字的当口强制整页重排
    if ('ResizeObserver' in window) {
        new ResizeObserver(timed((entries) => {
            const box = entries[entries.length - 1].borderBoxSize?.[0];
            const w = Math.round(box?.inlineSize || 0);
            const h = Math.round(box?.blockSize || 0);
            if (!w || !h) return;
            const changed = !compactCache || compactCache.w !== w || compactCache.h !== h;
            compactCache = { w, h };
            if (changed && !el.classList.contains('nep-dragging')) placeFloat(el);
        })).observe(el.querySelector('.nep-compact'));
    }
    // iOS 滑动时地址栏收起也会触发 resize，合并到下一帧只算一次
    let resizeFrame = 0;
    window.addEventListener('resize', () => {
        if (resizeFrame) return;
        resizeFrame = requestAnimationFrame(() => {
            resizeFrame = 0;
            resetTopLine();
            if (el.dataset.state === 'mid') layoutMid(el);
            else placeFloat(el);
        });
    });
    return el;
}

let compactCache = null; // ResizeObserver 报来的胶囊尺寸
let floatPos = null;
let floatRect = null; // 收起时的位置和大小，展开时以它为锚点

function savedFloatPos() {
    floatPos ??= store.get(KEYS.floatPos) || FLOAT_DEFAULT_POS;
    return floatPos;
}

const clamp01 = (v) => Math.min(1, Math.max(0, Number(v) || 0));

/** 收起状态的胶囊大小：按内容算，不受展开时写在元素上的宽高影响。 */
function compactSize(el) {
    if (compactCache) return compactCache;
    const c = el.querySelector('.nep-compact');
    return { w: c.offsetWidth, h: c.offsetHeight };
}

/**
 * 位置按「可移动范围里的比例」保存，转屏或窗口变化后还在同一侧。
 * 用 transform 移动：不触发页面重排，胶囊自己一个图层。
 */
function compactRect(el, pos = savedFloatPos()) {
    const { w, h } = compactSize(el);
    const { minY, maxY } = floatYRange(h);
    const maxX = Math.max(0, window.innerWidth - w - FLOAT_MARGIN * 2);
    const x = Math.round(FLOAT_MARGIN + clamp01(pos.x) * maxX);
    // 没拖过时贴在顶栏下沿
    const y = Math.round(minY + (pos.y == null ? 0 : clamp01(pos.y)) * maxY);
    return { x, y, w, h };
}

/** 竖直方向的可移动范围：上限是顶栏下沿，胶囊不会被拖到顶栏上面。 */
function floatYRange(h) {
    const line = topLine();
    let minY = Math.max(FLOAT_MARGIN, line ? line + FLOAT_MARGIN : 0);
    // 屏幕太矮放不下时退回到只留边距
    if (minY + h + FLOAT_MARGIN > window.innerHeight) minY = FLOAT_MARGIN;
    return { minY, maxY: Math.max(0, window.innerHeight - h - FLOAT_MARGIN - minY) };
}

// ---------- 顶栏下沿 ----------

let topLineCache = null;

/**
 * 顶栏下沿离屏幕顶端多少像素。各美化主题的顶栏高度不同，按实际排版量：
 * 取 #top-settings-holder 和 #top-bar 中可见者的最低处，最多算到屏幕高度的四成。
 * 结果缓存，窗口尺寸或主题变化时作废；拖动途中不重复量。
 */
export function topLine() {
    if (topLineCache != null) return topLineCache;
    let bottom = 0;
    for (const id of ['top-settings-holder', 'top-bar']) {
        const node = document.getElementById(id);
        if (!node) continue;
        const r = node.getBoundingClientRect();
        if (r.width < 1 || r.height < 1 || r.top > window.innerHeight * 0.3) continue;
        const cs = getComputedStyle(node);
        if (cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
        bottom = Math.max(bottom, r.bottom);
    }
    topLineCache = Math.round(Math.max(0, Math.min(bottom, window.innerHeight * 0.4)));
    return topLineCache;
}

export function resetTopLine() {
    topLineCache = null;
}

function placeFloat(el, pos = savedFloatPos()) {
    // 卡片大小时（展开中、展开后、收回动画中）位置由形变逻辑管
    if (el.hidden || el.classList.contains('nep-card')) return;
    floatRect = compactRect(el, pos);
    el.style.transform = `translate3d(${floatRect.x}px,${floatRect.y}px,0)`;
}

function moveFloat(el, left, top) {
    const { w, h } = compactSize(el);
    const { minY, maxY } = floatYRange(h);
    const maxX = Math.max(0, window.innerWidth - w - FLOAT_MARGIN * 2);
    const x = maxX ? clamp01((left - FLOAT_MARGIN) / maxX) : 0;
    const y = maxY ? clamp01((top - minY) / maxY) : 0;
    placeFloat(el, { x, y });
    return { x, y };
}

export function resetFloatPosition() {
    store.remove(KEYS.floatPos);
    floatPos = null;
    if (miniBar.float) placeFloat(miniBar.float);
}

/** 播放卡片的位置：以胶囊中心为准横向展开，上半屏往下长、下半屏往上长，不出屏幕。 */
function layoutMid(el) {
    const c = floatRect || { x: FLOAT_MARGIN, y: FLOAT_MARGIN, ...compactSize(el) };
    const { w, h } = midSize();
    const x = Math.round(Math.max(FLOAT_MARGIN, Math.min(window.innerWidth - w - FLOAT_MARGIN, c.x + c.w / 2 - w / 2)));
    const down = c.y + c.h / 2 < window.innerHeight / 2;
    const line = topLine() + FLOAT_MARGIN;
    const minY = line + h + FLOAT_MARGIN <= window.innerHeight ? Math.max(FLOAT_MARGIN, line) : FLOAT_MARGIN;
    const y = Math.round(Math.max(minY, Math.min(window.innerHeight - h - FLOAT_MARGIN, down ? c.y : c.y + c.h - h)));
    el.style.setProperty('--nep-mid-w', `${w}px`);
    el.style.setProperty('--nep-mid-h', `${h}px`);
    el.style.width = `${w}px`;
    el.style.height = `${h}px`;
    el.style.transform = `translate3d(${x}px,${y}px,0)`;
    cardRect = { x, y, w, h };
    return cardRect;
}

/** 在卡片坐标里裁出胶囊那一块（圆角取胶囊高度的一半）。 */
function clipTo(c, m) {
    return `inset(${c.y - m.y}px ${m.x + m.w - c.x - c.w}px ${m.y + m.h - c.y - c.h}px ${c.x - m.x}px round ${c.h / 2}px)`;
}

let midTimer = 0;
let morphEnd = null;
let cardRect = null;

function onOutsidePointer(e) {
    if (miniBar.float && !miniBar.float.contains(e.target)) collapseFloat();
}

function setMidFocusable(el, on) {
    el.querySelector('.nep-mid').setAttribute('aria-hidden', on ? 'false' : 'true');
    for (const b of el.querySelectorAll('.nep-mid [tabindex]')) b.tabIndex = on ? 0 : -1;
}

/**
 * 胶囊 → 播放卡片。元素一步换成卡片的大小和位置，再用 clip-path 把可见部分裁回胶囊那一块，
 * 下一帧把裁切放开到整张卡片：只有 clip-path 在过渡，宽高不动，形变期间不触发重排；
 * 卡片是纯黑底、不做背景模糊，每帧重画的成本很低。
 */
export function expandFloat(focus = false) {
    const el = miniBar.float;
    if (!el || el.hidden || el.dataset.state === 'mid') return;
    clearTimeout(morphEnd);
    if (!el.classList.contains('nep-card')) {
        const c = floatRect || compactRect(el);
        el.classList.remove('nep-morph');
        el.classList.add('nep-card');
        renderMidNext(el);
        const m = layoutMid(el);
        el.style.clipPath = clipTo(c, m);
        void el.offsetWidth;
    } else {
        // 收回动画还没播完又点开：从当前的裁切接着放开
        renderMidNext(el);
        layoutMid(el);
    }
    el.classList.add('nep-morph');
    el.dataset.state = 'mid';
    el.style.clipPath = `inset(0px round ${MID_RADIUS}px)`;
    setMidFocusable(el, true);
    miniBar.render();
    renderMidProgress();
    clearInterval(midTimer);
    midTimer = setInterval(timed(renderMidProgress), 1000);
    document.addEventListener('pointerdown', onOutsidePointer, true);
    if (focus) el.querySelector('.nep-mid-play').focus({ preventScroll: true });
}

/**
 * 播放卡片 → 胶囊：黑色卡片先收拢成胶囊的形状，动画结束后元素换回胶囊大小，
 * 黑底淡出、玻璃胶囊淡入（这时才恢复背景模糊，模糊只在最终大小上算一次）。
 */
export function collapseFloat() {
    const el = miniBar.float;
    if (!el || el.dataset.state !== 'mid') return;
    clearInterval(midTimer);
    document.removeEventListener('pointerdown', onOutsidePointer, true);
    setMidFocusable(el, false);
    el.dataset.state = 'compact';
    const c = compactRect(el);
    el.style.clipPath = clipTo(c, cardRect || layoutMid(el));
    clearTimeout(morphEnd);
    morphEnd = setTimeout(timed(() => {
        if (el.dataset.state !== 'compact') return;
        el.classList.remove('nep-morph', 'nep-card');
        el.style.width = '';
        el.style.height = '';
        placeFloat(el);
        // 裁切是按卡片大小写的，残留在胶囊大小上时整个元素都落在裁切范围之外：看不见、也点不到
        // （手机上收回后胶囊变空白、点不动，与此相符）。先换成对胶囊无效果的裁切，隔两帧再去掉：即使浏览器没重画，留下的也是无害的那一个
        el.style.clipPath = 'inset(0px round 24px)';
        requestAnimationFrame(() => requestAnimationFrame(() => {
            if (!el.classList.contains('nep-card')) el.style.clipPath = '';
        }));
    }), MORPH_MS);
}

const escHtml = (t) => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
let midSig = null;

/**
 * 卡片下半列出接下来的几首（列表循环到头后从第一首接上），点一下直接换歌，不用进完整面板。
 * 返回行数有没有变：变了要重新定卡片的大小。
 */
function renderMidNext(el) {
    const s = engineModule?.getState();
    const picks = [];
    if (s && !s.silent && s.index >= 0) {
        const n = s.queue.length;
        for (let k = 1; k <= MID_NEXT_MAX && k < n; k++) picks.push((s.index + k) % n);
    }
    const sig = picks.map(i => `${i}:${s.queue[i].id}`).join(',');
    if (sig === midSig) return false;
    midSig = sig;
    const tab = el.dataset.state === 'mid' ? 0 : -1;
    el.querySelector('.nep-mid-list').innerHTML = picks.length
        ? `<div class="nep-mid-label">接下来播放</div>${picks.map((i) => {
            const t = s.queue[i];
            return `<div class="nep-mid-row" role="button" tabindex="${tab}" data-i="${i}" aria-label="播放：${escHtml(t.name)}">`
                + `<img alt="" ${t.pic ? `src="${escHtml(t.pic)}?param=96y96"` : ''}><b>${escHtml(t.name)}</b><span>${escHtml(t.ar)}</span></div>`;
        }).join('')}`
        : '';
    const changed = midRows !== picks.length;
    midRows = picks.length;
    return changed;
}

/** 卡片开着时队列变了：换掉列表；行数变了就把卡片改到新的高度。 */
function syncMidNext(el) {
    if (el.dataset.state !== 'mid' || !renderMidNext(el)) return;
    layoutMid(el);
    el.style.clipPath = `inset(0px round ${MID_RADIUS}px)`;
}

function renderMidProgress() {
    const el = miniBar.float;
    if (!el || el.dataset.state !== 'mid') return;
    syncMidNext(el);
    const s = engineModule?.getState();
    const silent = !!s?.silent;
    const dur = s && !silent ? (s.duration || (s.track?.dt || 0) / 1000) : 0;
    const cur = s && !silent ? s.currentTime : 0;
    el.querySelector('.nep-mid-cur').textContent = fmtTime(cur);
    el.querySelector('.nep-mid-dur').textContent = dur ? fmtTime(dur) : '–:––';
    if (s && !silent && s.track && !likes.ids) likes.load();
    el.querySelector('.nep-mid-track i').style.transform = `scaleX(${dur ? Math.min(1, cur / dur) : 0})`;
}

/**
 * 按住移动超过几像素算拖动；拖动结束后吞掉随之而来的那次点击。
 * 移动和抬起在 window 上监听：手指移出胶囊后它本身收不到事件。
 * 不用 setPointerCapture，否则点击会落到外层而不是播放键上。展开成卡片时不能拖。
 */
function bindDrag(el) {
    let start = null;
    let dragged = false;
    let pos = null;
    const onMove = (e) => {
        if (!start || e.pointerId !== start.id) return;
        const dx = e.clientX - start.x;
        const dy = e.clientY - start.y;
        if (!dragged) {
            if (Math.hypot(dx, dy) < 8) return;
            dragged = true;
            el.classList.add('nep-dragging');
        }
        e.preventDefault();
        pos = moveFloat(el, start.left + dx, start.top + dy);
    };
    const onEnd = (e) => {
        if (!start || e.pointerId !== start.id) return;
        start = null;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onEnd);
        window.removeEventListener('pointercancel', onEnd);
        if (dragged) {
            el.classList.remove('nep-dragging');
            if (pos) {
                floatPos = pos;
                store.set(KEYS.floatPos, pos);
            }
        }
    };
    el.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (el.dataset.state === 'mid' || el.classList.contains('nep-morph')) return;
        // 主题可能刚换过：按下时重量一次顶栏下沿，拖动途中沿用
        resetTopLine();
        start = { id: e.pointerId, x: e.clientX, y: e.clientY, left: floatRect?.x ?? 0, top: floatRect?.y ?? 0 };
        dragged = false;
        pos = null;
        window.addEventListener('pointermove', onMove, { passive: false });
        window.addEventListener('pointerup', onEnd);
        window.addEventListener('pointercancel', onEnd);
    });
    el.addEventListener('click', (e) => {
        if (!dragged) return;
        dragged = false;
        e.preventDefault();
        e.stopPropagation();
    }, true);
}

function setArt(root, pic) {
    const src = pic ? `${pic}?param=120y120` : '';
    for (const art of root.querySelectorAll('.nep-art')) {
        const img = art.querySelector('img');
        if (img.dataset.src === src) continue;
        img.dataset.src = src;
        if (src) img.src = src;
        else img.removeAttribute('src');
        art.classList.toggle('nep-has-img', !!src);
    }
    if (root.id === 'nep-float') root.classList.toggle('nep-noart', !src);
}

function toneOf(label) {
    if (!label) return '';
    if (gen.state === 'generating') return 'gen';
    return label.includes('已完成') ? 'done' : '';
}

const setTone = (node, tone) => {
    if (tone) node.dataset.nepTone = tone;
    else delete node.dataset.nepTone;
};

// ---------- 红心：胶囊卡片和完整面板共用一份 ----------

export const likes = {
    ids: null, // Set<number>；没登录或还没取到时为 null
    loading: null,
    listeners: new Set(),

    has(id) {
        return !!this.ids?.has(Number(id));
    },

    failedAt: 0,

    /** 取红心列表；没登录时静默失败，5 分钟内不再自动重试。 */
    load(force = false) {
        if (this.loading) return this.loading;
        if (!force && (this.ids || Date.now() - this.failedAt < 5 * 60 * 1000)) return Promise.resolve();
        this.loading = api('likes')
            .then((data) => {
                this.ids = new Set((data.ids || []).map(Number));
                this.failedAt = 0;
                this.notify();
            })
            .catch(() => {
                this.failedAt = Date.now();
            })
            .finally(() => {
                this.loading = null;
            });
        return this.loading;
    },

    /** 红心 / 取消红心，先改界面，失败再改回来并抛出错误。 */
    async toggle(track) {
        const id = Number(track.id);
        const like = !this.has(id);
        this.ids ??= new Set();
        if (like) this.ids.add(id);
        else this.ids.delete(id);
        this.notify();
        try {
            await api('like', { id, like });
        } catch (error) {
            if (like) this.ids.delete(id);
            else this.ids.add(id);
            this.notify();
            throw error;
        }
        return like;
    },

    reset() {
        this.ids = null;
        this.failedAt = 0;
        this.notify();
    },

    notify() {
        for (const fn of this.listeners) {
            try {
                fn();
            } catch (error) {
                console.error('[netease-player]', error);
            }
        }
    },
};

async function toggleCurrentLike() {
    const id = miniBar.id;
    if (id == null) return;
    try {
        const like = await likes.toggle({ id });
        globalThis.toastr?.success(`${like ? '已红心' : '已取消红心'}：${miniBar.title}`, '', { timeOut: 1500 });
    } catch (error) {
        const text = error.needLogin ? '先在播放器的「账号与设置」里扫码登录网易云' : error.message;
        globalThis.toastr?.warning(text, '', { timeOut: 3000 });
    }
}

function floatSubtitle({ playing, note, artist }) {
    if (gen.state === 'generating') return { text: '生成中', tone: 'gen' };
    if (!playing) return { text: '暂停中', tone: '' };
    return { text: gen.label || note || artist || '轻点展开', tone: toneOf(gen.label) };
}

/**
 * 迷你播放条和悬浮胶囊共用一份状态（engine.js 只调 set/show/hide）。
 * - entry=float：显示悬浮胶囊
 * - entry=bar：显示输入框上方的迷你播放条
 * - entry=off：都不显示，只从魔法棒菜单或扩展设置打开
 * 「停止并关闭」（hide）把常驻入口一起收起，记在本地；下次从菜单打开播放器（show）再出现。
 */
export const miniBar = {
    bar: null,
    float: null,
    dismissed: !!store.get(KEYS.dismissed),
    away: false, // 展开面板开着时胶囊让位
    title: '',
    artist: '',
    album: '',
    id: null,
    pic: '',
    playing: false,
    needTap: false,
    note: '',

    show() {
        if (this.dismissed) {
            this.dismissed = false;
            store.remove(KEYS.dismissed);
        }
        this.apply();
    },

    hide() {
        this.dismissed = true;
        store.set(KEYS.dismissed, true);
        this.apply();
    },

    setAway(away) {
        this.away = away;
        if (away) collapseFloat();
        this.float?.classList.toggle('nep-away', away);
    },

    /** 按设置决定显示哪个入口；改了设置后也调用这个。 */
    apply() {
        const showBar = settings.entry === 'bar' && !this.dismissed;
        const showFloat = settings.entry === 'float' && !this.dismissed;
        if (showBar && !this.bar) this.bar = createBar();
        if (showFloat && !this.float) this.float = createFloat();
        if (this.bar) this.bar.hidden = !showBar;
        if (this.float) {
            if (!showFloat) collapseFloat();
            this.float.hidden = !showFloat;
            this.float.classList.toggle('nep-away', this.away);
        }
        syncDrawer();
        applyBusy();
        this.render();
        if (showFloat) placeFloat(this.float);
    },

    set(patch) {
        Object.assign(this, patch);
        this.render();
    },

    render() {
        const label = gen.label;
        const tone = toneOf(label);
        const title = this.title || '网易云音乐';
        let floatResized = false;
        for (const el of [this.bar, this.float]) {
            if (!el || el.hidden) continue;
            const isFloat = el === this.float;
            const { text: subText, tone: subTone } = isFloat ? floatSubtitle(this)
                : { text: label || this.note || this.artist || '点歌名打开播放器', tone };
            const titleEl = el.querySelector('.nep-title');
            const sub = el.querySelector('.nep-sub');
            // 文字没变就不碰 DOM
            if (titleEl.textContent !== title || sub.textContent !== subText) {
                titleEl.textContent = title;
                sub.textContent = subText;
                if (isFloat) floatResized = true;
            }
            setTone(sub, subTone);
            setArt(el, this.pic);
            for (const glyph of el.querySelectorAll('.nep-glyph')) {
                glyph.classList.toggle('fa-play', !this.playing);
                glyph.classList.toggle('fa-pause', !!this.playing);
            }
            const resume = el.querySelector('.nep-resume');
            if (resume) resume.hidden = !this.needTap;
        }
        const float = this.float;
        if (float && !float.hidden) {
            float.toggleAttribute('data-playing', !!this.playing);
            const midTitle = float.querySelector('.nep-mid-title');
            if (midTitle.textContent !== title) midTitle.textContent = title;
            const midSub = float.querySelector('.nep-mid-sub');
            const byline = [this.artist, this.album].filter(Boolean).join(' / ');
            const midText = label || this.note || byline || '去完整播放器里挑一个歌单';
            const like = float.querySelector('.nep-mid-like');
            const liked = this.id != null && likes.has(this.id);
            like.classList.toggle('nep-on', liked);
            like.disabled = this.id == null;
            like.setAttribute('aria-label', liked ? '取消红心' : '红心');
            if (midSub.textContent !== midText) midSub.textContent = midText;
            setTone(midSub, tone);
            syncMidNext(float);
            // 刚显示出来时摆一次。之后文字变了宽度会变：有 ResizeObserver 时由它在排版后重新贴边，没有才在这里现量
            const measureNow = !float.style.transform || (floatResized && !('ResizeObserver' in window));
            if (measureNow && !float.classList.contains('nep-dragging')) placeFloat(float);
        }
    },
};

// ---------- 扩展设置面板里的条目 ----------

export const ENTRY_OPTIONS = [['float', '悬浮胶囊（可拖动）'], ['bar', '输入框上方的迷你播放条'], ['off', '关闭']];
export const GLASS_OPTIONS = [['auto', '跟随主题'], ['light', '浅色'], ['dark', '深色']];
export const GLASSFX_OPTIONS = [['clear', '通透（毛玻璃）'], ['solid', '不透明']];

// 小图标沿用文字颜色，无需加载封面、字体或其他外部资源。
const drawerPaths = {
    play: 'M5 4Q5 2 7 3L21 11Q23 12 21 13L7 21Q5 22 5 20Z',
    reset: 'M12 4.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 1 0 0-15M12 2v4m0 12v4M2 12h4m12 0h4M12 11v2',
    entry: 'M6 4h12q4 0 4 4v8q0 4-4 4H6q-4 0-4-4V8q0-4 4-4ZM10 8h4a2 2 0 0 1 0 4h-4a2 2 0 0 1 0-4Z',
    glass: 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18ZM12 3v18',
    glassFx: 'm2 8 10-5 10 5-10 5zM2.5 12l9.5 5 9.5-5m-19 4 9.5 5 9.5-5',
    light: 'M12 8a4 4 0 1 0 0 8 4 4 0 1 0 0-8M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
    dark: 'M21 14A9 9 0 0 1 10 3a9.2 9.2 0 1 0 11 11Z',
    update: 'M20 5v5h-5m-11 9v-5h5M20 10A8.2 8.2 0 0 0 5 7M4 14a8.2 8.2 0 0 0 15 3',
    next: 'm9 5 7 7-7 7',
};

function drawerIcon(key) {
    return drawerPaths[key] ? `<svg class="nep-s-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="${drawerPaths[key]}"/></svg>` : '';
}

const drawerOptions = {
    entry: { label: '常驻入口', items: ENTRY_OPTIONS, names: ['悬浮胶囊', '迷你条', '关闭'], set: setEntry },
    glass: { label: '外观模式', items: GLASS_OPTIONS, names: ['跟随', '浅色', '深色'], set: setGlass },
    glassFx: { label: '背景质感', items: GLASSFX_OPTIONS, names: ['通透', '不透明'], set: setGlassFx },
};

function syncDrawer() {
    const el = document.getElementById('nep-settings');
    if (!el) return;
    el.querySelector('[data-act=reset]').disabled = settings.entry !== 'float';
    for (const group of el.querySelectorAll('.nep-s-seg')) {
        const value = settings[group.dataset.key];
        group.querySelector('select').value = value;
        for (const button of group.querySelectorAll('button')) {
            button.setAttribute('aria-pressed', String(button.value === value));
        }
    }
}

function drawerRow([key, { label, items, names }]) {
    return `<div class="nep-s-row">
        <div class="nep-s-label">${drawerIcon(key)}${label}</div>
        <div class="nep-s-seg" role="group" aria-label="${label}" data-key="${key}">
            ${items.map(([value, title], i) => `<button type="button" value="${value}" title="${title}">${drawerIcon(value)}${names[i]}</button>`).join('')}
            <select hidden id="nep-settings-${key.toLowerCase()}" aria-label="${label}">
                ${items.map(([value, text]) => `<option value="${value}">${text}</option>`).join('')}
            </select>
        </div>
    </div>`;
}

function addSettingsDrawer() {
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host || document.getElementById('nep-settings')) return;
    const el = document.createElement('div');
    el.id = 'nep-settings';
    el.className = 'inline-drawer';
    el.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>网易云播放器</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content"><div class="nep-s-body">
            <div class="nep-s-actions">
                <button type="button" data-act="open">${drawerIcon('play')}打开播放器</button>
                <button type="button" data-act="reset" title="悬浮胶囊回到顶部居中">${drawerIcon('reset')}胶囊归位</button>
            </div>
            <div class="nep-s-rows">${Object.entries(drawerOptions).map(drawerRow).join('')}</div>
            <button type="button" class="nep-s-versions" aria-expanded="false" aria-controls="nep-drawer-updates">
                ${drawerIcon('update')}版本与更新<span class="nep-s-version"></span>${drawerIcon('next')}
            </button>
            ${updateControls()}
        </div></div>`;
    const versions = el.querySelector('.nep-s-versions');
    const updates = el.querySelector('.nep-updates');
    updates.id = versions.getAttribute('aria-controls');
    updates.hidden = true;
    versions.addEventListener('click', () => {
        updates.hidden = !updates.hidden;
        versions.setAttribute('aria-expanded', String(!updates.hidden));
        if (!updates.hidden) updates.scrollIntoView({ block: 'nearest' });
    });
    host.appendChild(el);
    syncDrawer();
    for (const group of el.querySelectorAll('.nep-s-seg')) {
        const { set } = drawerOptions[group.dataset.key];
        group.addEventListener('click', e => {
            const button = e.target.closest('button');
            if (button) set(button.value);
        });
        group.querySelector('select').addEventListener('change', e => set(e.target.value));
    }
    el.querySelector('[data-act=open]').addEventListener('click', () => {
        // 酒馆顶栏的扩展列表会盖住播放器，使用原生开关收起未固定的列表。
        const list = el.closest('#rm_extensions_block.openDrawer:not(.pinnedOpen)');
        list?.parentElement.querySelector(':scope > .drawer-toggle')?.click();
        openPanel();
    });
    el.querySelector('[data-act=reset]').addEventListener('click', resetFloatPosition);
    bindUpdater(updates, el.querySelector('.inline-drawer-toggle'));
}

// ---------- 检查更新 / 更新（用酒馆自带的扩展更新接口，和「管理扩展」里的更新按钮效果相同） ----------

// 扩展目录名随安装方式不同（Git 安装时是仓库名），从本文件的地址里取
const EXT_DIR = (() => {
    try {
        return (/\/third-party\/([^/?#]+)\//.exec(decodeURIComponent(import.meta.url)) || [])[1] || null;
    } catch {
        return null;
    }
})();
const EXT_URL = (file) => new URL(file, import.meta.url).href;
// 这一版前端需要的服务端插件最低版本
export const SERVER_MIN = '0.6.1';
let runningVersion = '';

async function manifestVersion(url) {
    try {
        const r = await fetch(url, { cache: 'no-store' });
        return r.ok ? String((await r.json())?.version || '') : '';
    } catch {
        return '';
    }
}

export function versionLess(a, b) {
    const pa = String(a).split('.').map(Number);
    const pb = String(b).split('.').map(Number);
    for (let i = 0; i < 3; i++) {
        if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
    }
    return false;
}

async function extensionType() {
    try {
        const { getRequestHeaders } = SillyTavern.getContext();
        const r = await fetch('/api/extensions/discover', { headers: getRequestHeaders() });
        const list = r.ok ? await r.json() : [];
        return list.find(x => x.name === `third-party/${EXT_DIR}`)?.type || 'local';
    } catch {
        return 'local';
    }
}

async function extApi(path) {
    const { getRequestHeaders } = SillyTavern.getContext();
    const r = await fetch(`/api/extensions/${path}`, {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ extensionName: EXT_DIR, global: await extensionType() === 'global' }),
    });
    if (!r.ok) throw new Error((await r.text().catch(() => '')) || `HTTP ${r.status}`);
    return r.json();
}

// ---------- 服务端插件的更新 ----------
// 服务端插件和前端在同一个仓库里。前端目录里那份 server/netease-player/package.json 的版本，
// 就是这一版前端配套的服务端版本；服务器上跑的插件低于它，就是该更新了。

let bundledServerPromise = null;
export function bundledServerVersion() {
    bundledServerPromise ??= manifestVersion(EXT_URL('server/netease-player/package.json'));
    return bundledServerPromise;
}

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * 服务器上的插件要不要更新、在这里能不能一键更新。
 * how：restart 点按钮重启即可；migrate 还是手动装的，要在服务器上改成 Git 安装一次；
 * enable-auto 酒馆关了插件自动更新；manual-restart 不是 pm2 运行；need-admin 不是管理员。
 */
export async function serverUpdateStatus() {
    const [status, latest] = await Promise.all([api('status').catch(() => null), bundledServerVersion()]);
    const sv = status?.pluginVersion || '';
    const u = status?.update || null;
    let how = 'migrate';
    if (u?.git) {
        if (!u.autoUpdate) how = 'enable-auto';
        else if (!u.pm2) how = 'manual-restart';
        else if (!u.admin) how = 'need-admin';
        else how = 'restart';
    }
    return { reachable: !!status, sv, latest, behind: !!sv && !!latest && versionLess(sv, latest), how, update: u };
}

/** 一句话说明服务端该怎么更新（HTML 已转义）。 */
export function serverUpdateText(st) {
    const e = (t) => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const head = `服务端插件有新版（${e(st.sv)} → ${e(st.latest)}）。`;
    switch (st.how) {
        case 'restart': return `${head}重启酒馆后自动更新，一般十几秒。正在放的歌不受影响，正在生成的回复会中断。`;
        case 'enable-auto': return `${head}酒馆的 config.yaml 里 enableServerPluginsAutoUpdate 是 false，改成 true 后重启酒馆就会自动更新。`;
        case 'manual-restart': return `${head}酒馆不是用 pm2 运行的，没法从这里重启；在服务器上重启酒馆，启动时会自动更新。`;
        case 'need-admin': return `${head}用管理员账号登录酒馆后，可以在这里一键重启更新。`;
        default: return `${head}现在的插件是手动放进去的，需要在服务器上按 README「服务端改成自动更新」执行一次；以后在这里点一下就能更新。`;
    }
}

/**
 * 重启酒馆来更新服务端插件，等它重新起来。onProgress(秒) 每次轮询前调用。
 * 返回 { ok, version, commit } | { ok: true, relogin } | { ok: false, reason }。
 */
export async function restartServer(onProgress) {
    if (gen.state === 'generating') throw new Error('酒馆正在生成回复，等它写完再重启');
    const r = await api('restart');
    log('重启酒馆', `更新服务端，当前 ${r.from}`);
    const t0 = Date.now();
    let missingSince = 0;
    await wait(2500);
    while (Date.now() - t0 < 180 * 1000) {
        onProgress?.(Math.round((Date.now() - t0) / 1000));
        try {
            const s = await api('status');
            if (s.update?.started && s.update.started !== r.started) {
                log('酒馆已重启', `服务端 ${s.pluginVersion}${s.update.commit ? ` (${s.update.commit})` : ''}`);
                return { ok: true, version: s.pluginVersion, commit: s.update.commit || '' };
            }
        } catch (error) {
            const m = String(error?.message || '');
            if (/登录已失效/.test(m)) return { ok: true, relogin: true };
            // 酒馆回来了但插件没加载上：多半是新版需要的依赖没装
            if (/404/.test(m)) {
                missingSince ||= Date.now();
                if (Date.now() - missingSince > 12 * 1000) return { ok: false, reason: 'not-loaded' };
            } else {
                missingSince = 0;
            }
        }
        await wait(1500);
    }
    return { ok: false, reason: 'timeout' };
}

/** 重启结果说成一句话。latest：前端配套的服务端版本。 */
export function restartResultText(res, latest) {
    if (res.relogin) return '酒馆已重启，刷新页面后重新登录即可。';
    if (res.ok) {
        const v = `${res.version}${res.commit ? `（${res.commit}）` : ''}`;
        return latest && versionLess(res.version, latest)
            ? `酒馆已重启，但服务端还是 ${v}：这次多半没连上 GitHub，过一会儿再重启一次试试。`
            : `服务端已更新到 ${v}。`;
    }
    if (res.reason === 'not-loaded') return '酒馆已重启，但服务端插件没有加载上。请在服务器上执行 pm2 logs start 看报错（新版可能需要重新 npm install）。';
    return '等了 3 分钟酒馆还没回来。请在服务器上执行 pm2 status、pm2 logs start 看看。';
}

// 两处设置共用更新进度，切换页面不会丢掉更新结果或重复发起重启。
let updateMessage = '';
let updateBusy = false;
let serverLabel = '读取中…';
let frontVersion;

export function updateControls() {
    return `<div class="nep-updates">
        <div>前端 <span class="nep-ver"></span>　服务端 <span class="nep-server-ver"></span></div>
        <div class="nep-update-actions">
            <button type="button" class="nep-btn nep-btn-sm" data-act="check" ${EXT_DIR ? '' : 'hidden'}>检查更新</button>
            <button type="button" class="nep-btn nep-btn-sm" data-act="reload">刷新页面</button>
        </div>
        <div class="nep-update-msg" role="status" hidden></div>
    </div>`;
}

function syncUpdates() {
    const version = document.querySelector('#nep-settings .nep-s-version');
    if (version) version.textContent = runningVersion ? 'v' + runningVersion : '';
    for (const el of document.querySelectorAll('.nep-updates')) {
        el.querySelector('.nep-ver').textContent = runningVersion || '未知';
        el.querySelector('.nep-server-ver').textContent = serverLabel;
        const msg = el.querySelector('.nep-update-msg');
        msg.hidden = !updateMessage;
        msg.innerHTML = updateMessage;
    }
}

const updateButton = (act, text) => `<button type="button" class="nep-btn nep-btn-sm" data-act="${act}">${text}</button>`;

function serverNotice(st) {
    serverLabel = st.sv || (st.reachable ? '版本未知' : '未连接');
    if (st.behind) return serverUpdateText(st) + (st.how === 'restart' ? updateButton('restart-server', '重启酒馆并更新') : '');
    if (st.reachable && (!st.sv || versionLess(st.sv, SERVER_MIN))) return `请将服务端插件更新到 ${SERVER_MIN} 或以上版本。`;
    return '';
}

export function bindUpdater(el, toggle) {
    frontVersion ??= manifestVersion(EXT_URL('manifest.json')).then(v => { runningVersion = v; });
    frontVersion.then(syncUpdates);
    const inspect = async () => {
        if (updateBusy) return;
        const st = await serverUpdateStatus();
        if (updateBusy || !el.isConnected) return;
        const note = serverNotice(st);
        if (!updateMessage) updateMessage = note;
        syncUpdates();
    };
    if (toggle) toggle.addEventListener('click', inspect, { once: true });
    else inspect();
    el.addEventListener('click', async e => {
        const act = e.target.closest('button')?.dataset.act;
        if (!act || updateBusy) return;
        if (act === 'reload') {
            if (gen.state !== 'generating' || window.confirm('正在生成回复，刷新页面会中断生成。确定刷新吗？')) location.reload();
            return;
        }
        const say = html => { updateMessage = html; syncUpdates(); };
        if (act === 'restart-server') {
            say('重启会中断所有人正在生成的回复。' + updateButton('restart-confirm', '确认重启') + updateButton('restart-cancel', '取消'));
            return;
        }
        updateBusy = true;
        try {
            if (act === 'restart-cancel') {
                say(serverNotice(await serverUpdateStatus()));
            } else if (act === 'restart-confirm') {
                say('正在重启酒馆…');
                const res = await restartServer(sec => say(`正在等待酒馆重启（${sec} 秒）`));
                if (res.version) serverLabel = res.version;
                say(escHtml(restartResultText(res, await bundledServerVersion())));
            } else if (act === 'check' || act === 'update') {
                say(act === 'check' ? '正在检查更新…' : '正在更新…');
                const v = await extApi(act === 'check' ? 'version' : 'update');
                const disk = await manifestVersion(EXT_URL('manifest.json'));
                let text;
                if (act === 'check' && !v.isUpToDate) {
                    text = '有可用的前端更新。' + updateButton('update', '更新');
                } else if ((disk && disk !== runningVersion) || !v.isUpToDate) {
                    text = `前端已更新${disk ? '到 ' + escHtml(disk) : ''}，刷新页面后生效。`;
                } else text = '前端已是最新版本。';
                bundledServerPromise = null;
                say(text + serverNotice(await serverUpdateStatus()));
            }
        } catch (error) {
            say(`操作失败：${escHtml(String(error.message).slice(0, 200))}。可在「管理扩展」里更新。`);
        } finally {
            updateBusy = false;
        }
    });
}

/** 换常驻入口。主动选了一个入口，就撤销「停止并关闭」的收起。 */
export function setEntry(value) {
    settings.entry = value;
    saveSettings();
    if (value === 'off') miniBar.apply();
    else miniBar.show();
}

export function setGlass(value) {
    settings.glass = value;
    saveSettings();
    applyGlass();
    syncDrawer();
}

export function setGlassFx(value) {
    settings.glassFx = value;
    saveSettings();
    applyGlass();
    syncDrawer();
}

export { KEYS };

// ---------- 启动 ----------

function addMenuItem() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu || document.getElementById('nep-menu-item')) return;
    const item = document.createElement('div');
    item.id = 'nep-menu-item';
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.tabIndex = 0;
    item.innerHTML = '<div class="fa-solid fa-music extensionsMenuExtensionButton"></div><span>网易云音乐</span>';
    item.addEventListener('click', () => openPanel());
    menu.appendChild(item);
}

/** 恢复迷你播放条；返回一句说明，写进「页面加载」那条日志。 */
function restoreMiniBar() {
    if (store.get(KEYS.silent)) {
        miniBar.set({ title: '静音播放', artist: '', needTap: true, note: '' });
        return '上次在静音播放';
    }
    const now = store.get(KEYS.now);
    if (!now || !now.title) return '';
    miniBar.set({ title: now.title, artist: now.artist || '', needTap: true, note: '' });
    return `播放进度保存于 ${minutesAgo(now.savedAt)}`;
}

// ---------- 页面为什么重新加载 ----------
// 正常离开（手动刷新、关标签页、跳走）浏览器会发 pagehide，这时记下「正常关闭」；
// 页面被 iOS 结束（多半是内存不够）时什么事件都来不及发。所以下次加载时，没有「正常关闭」记录的，
// 也可能是崩溃或多个标签页交替写入。页面开着时每分钟记一次心跳，用来估计是什么时候被结束的。

const LIFE_BEAT = 60000;

function minutesAgo(t) {
    const m = Math.round((Date.now() - (t || 0)) / 60000);
    if (!t || m < 0) return '时间不明';
    if (m < 1) return '不到 1 分钟前';
    if (m < 120) return `${m} 分钟前`;
    return `${Math.round(m / 60)} 小时前`;
}

function loadReason(prev) {
    let nav = '';
    try {
        nav = performance.getEntriesByType('navigation')[0]?.type || '';
    } catch {
        // 老浏览器没有这个接口
    }
    if (document.wasDiscarded) return '浏览器回收了标签页，现已重新加载';
    const kind = { reload: '页面刷新', back_forward: '前进或后退', navigate: '打开页面' }[nav] || '页面加载';
    if (!prev || prev.closed) return kind;
    const when = minutesAgo(prev.beat);
    return `${kind} · 上次未记录正常离开（${when}，${prev.hidden ? '后台' : '前台'}），原因未知`;
}

/** 最近 5 次页面加载的原因，单独保存：事件日志只留 10 条，来回切换几次就会把它挤掉。 */
export function getLoads() {
    return store.get(KEYS.loads, []) || [];
}

export function clearLoads() {
    store.remove(KEYS.loads);
}

function trackLife() {
    const prev = store.get(KEYS.life);
    const reason = loadReason(prev);
    store.set(KEYS.loads, [...getLoads(), { t: Date.now(), reason, killed: !!document.wasDiscarded || (!!prev && !prev.closed) }].slice(-5));
    const life = { start: Date.now(), beat: Date.now(), hidden: document.hidden, hiddenAt: document.hidden ? Date.now() : 0, closed: false };
    const save = () => store.set(KEYS.life, life);
    save();
    setInterval(timed(() => {
        life.beat = Date.now();
        save();
    }), LIFE_BEAT);
    document.addEventListener('visibilitychange', timed(() => {
        if (document.hidden) flushLog();
        life.hidden = document.hidden;
        life.hiddenAt = document.hidden ? Date.now() : 0;
        life.beat = Date.now();
        save();
    }));
    const flushLog = () => {
        if (!logSaveTimer) return;
        clearTimeout(logSaveTimer);
        logSaveTimer = null;
        store.set(KEYS.log, logEntries);
    };
    document.addEventListener('freeze', flushLog);
    window.addEventListener('pagehide', () => {
        flushLog();
        life.closed = true;
        save();
    });
    // 从往返缓存里恢复时页面没有重新加载，接着算这一次
    window.addEventListener('pageshow', (e) => {
        if (!e.persisted) return;
        life.closed = false;
        life.beat = Date.now();
        save();
    });
    return reason;
}

/** 给收纳球等独立脚本用的接口：它们不在扩展里，拿不到模块导出。 */
function exposeApi() {
    globalThis.neteasePlayer = Object.freeze({
        get float() {
            return miniBar.float;
        },
        expandFloat,
        openPanel,
    });
}

// 手动装过一份、又用「安装扩展」装了一份时，只让先加载的那份运行
if (globalThis.__neteasePlayerLoaded) {
    console.warn('[netease-player] 检测到重复安装，这一份不启动');
    globalThis.toastr?.warning('网易云播放器装了两份，请在扩展管理里删掉其中一份', '', { timeOut: 10000 });
} else {
    globalThis.__neteasePlayerLoaded = true;
    injectStyle();
    document.addEventListener('click', swallowGhostClick, true);
    applyGlass();
    watchTheme();
    likes.listeners.add(() => miniBar.render());
    addMenuItem();
    addSettingsDrawer();
    bindGenerationEvents();
    const reason = trackLife();
    const last = restoreMiniBar();
    log('页面加载', last ? `${reason}；${last}` : reason);
    miniBar.apply();
    exposeApi();
}
