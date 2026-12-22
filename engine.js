// 播放引擎：队列、取地址、预取下一首、Media Session、状态记忆。
// 只用一个 <audio>，不经过 Web Audio（AudioContext 在 iOS 后台会被挂起）。
import {
    api, getAudio, unlock, isUnlocked, playSilence, isSilence,
    store, settings, KEYS, log, timed, gen, genRecentlyActive, miniBar,
} from './index.js';

const MAX_FAIL_STREAK = 5;
const PAGE_SIZE = 200;

const state = {
    queue: [],
    index: -1,
    mode: 'loop', // loop 列表循环 | one 单曲循环 | shuffle 随机
    source: null, // { type: 'playlist', id, name, offset, hasMore }
};

let audio = null;
let current = null; // { track, info }
let prefetched = null; // { index, id, info, at }
let plannedNext = null; // { from, to }
let prefetching = false;
let loadingMore = false;
let playToken = 0;
let failStreak = 0;
let retriedCurrent = false;
let userPaused = false;
let pendingSeek = 0;
let savedPosition = 0;
let lastPositionSave = 0;
let lastPositionState = 0;
let lastSrcSetAt = 0;
let lastPrefetchAt = 0;
let autoResumes = [];
let history = [];
const shuffled = new Set();
let prefetchVersion = 0;
let silentMode = false; // 「静音播放」：不放歌，只循环静音保持页面不被挂起
let silentActive = false; // 静音播放是不是在放（unlock() 放的那段静音不算）
const listeners = new Set();

// ---------- 对外接口 ----------

export function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

export function getState() {
    return {
        queue: state.queue,
        index: state.index,
        mode: state.mode,
        source: state.source,
        track: state.queue[state.index] || null,
        playing: isPlaying(),
        currentTime: current && !isSilence() ? audio.currentTime : savedPosition,
        duration: current && !isSilence() ? audio.duration : 0,
        trial: !!current?.info?.trial,
        silent: silentMode,
        silentPlaying: silentMode && silentActive && isSilence() && !audio.paused && !audio.error,
    };
}

export function isPlaying() {
    return !!audio && !!current && !isSilence() && !audio.paused;
}

export function isSilentMode() {
    return silentMode;
}

// 静音没有生成时间窗口限制。限次退避，用户暂停、换源或系统要求手势时停止。
let recoveryTimer = null;
let recoveryTimes = [];
let needsGesture = false;

function silentError(error) {
    if (!silentMode || !silentActive || userPaused || !isSilence() || !audio.paused) return;
    log('静音保活中断', error?.message || error?.name || '播放中断');
    if (error?.name === 'NotAllowedError') needsGesture = true;
    recoverSilent();
}

function recoverSilent() {
    if (!silentMode || !silentActive || userPaused || !isSilence() || (!audio.paused && !audio.error)) return;
    const now = Date.now();
    recoveryTimes = recoveryTimes.filter(t => now - t < 30000);
    if (!settings.autoResume || needsGesture || recoveryTimes.length >= 3) {
        clearTimeout(recoveryTimer);
        recoveryTimer = null;
        miniBar.set({ playing: false, needTap: true, note: '静音保活中断，点继续播放' });
        emit();
        return;
    }
    if (recoveryTimer) return;
    recoveryTimer = setTimeout(timed(() => {
        recoveryTimer = null;
        if (!silentMode || !silentActive || !settings.autoResume || userPaused || needsGesture
            || !isSilence() || (!audio.paused && !audio.error)) return;
        recoveryTimes.push(Date.now());
        log('尝试恢复静音保活');
        playSilence(silentError);
    }), [800, 2000, 5000][recoveryTimes.length]);
}

function resetRecovery() {
    clearTimeout(recoveryTimer);
    recoveryTimer = null;
    recoveryTimes = [];
    needsGesture = false;
}

/** 开始静音播放：停掉正在放的歌（记住位置），改为循环播放静音。 */
export function startSilent() {
    radioRequest++;
    resetRecovery();
    userPaused = false;
    silentActive = true;
    if (!silentMode) {
        savePosition(true);
        playToken++;
        current = null;
        silentMode = true;
        store.set(KEYS.silent, true);
        log('静音播放', '开始');
    }
    if (isUnlocked()) playSilence(silentError);
    else unlock(silentError);
    miniBar.set({ title: '静音播放', artist: '静音保活', album: '', id: null, pic: '', playing: !audio.paused, needTap: false, note: '' });
    updateMetadata();
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
    emit();
}

/** 结束静音播放；队列里有歌就从刚才的位置接着放。 */
export function stopSilent() {
    if (!silentMode) return;
    leaveSilent();
    log('静音播放', '结束');
    if (state.queue.length) {
        startIndex(Math.max(0, state.index), { startAt: savedPosition, reason: '结束静音播放' });
        return;
    }
    audio.pause();
    miniBar.set({ title: '', artist: '', album: '', id: null, pic: '', playing: false, note: '' });
    if ('mediaSession' in navigator) {
        navigator.mediaSession.metadata = null;
        navigator.mediaSession.playbackState = 'none';
    }
    emit();
}

function leaveSilent() {
    resetRecovery();
    silentMode = false;
    silentActive = false;
    store.remove(KEYS.silent);
}

/** 用一组歌替换队列并从 startIndex 开始播放。 */
export function playTracks(tracks, start = 0, source = null) {
    unlock();
    shuffled.clear();
    state.queue = tracks.slice();
    state.source = source;
    history = [];
    resetPrefetch();
    saveQueue();
    startIndex(Math.max(0, Math.min(start, state.queue.length - 1)), { reason: '点播' });
}

/** 插到当前曲目后面并立刻播放。 */
export function playNow(track) {
    unlock();
    const at = state.index >= 0 ? state.index + 1 : 0;
    state.queue.splice(at, 0, track);
    resetPrefetch();
    saveQueue();
    startIndex(at, { reason: '点播' });
}

/** 插到当前曲目后面，不打断正在放的歌；什么都没在放时直接开始播放。 */
export function insertNext(tracks) {
    if (state.index < 0 || !state.queue.length) {
        playTracks(tracks, 0, null);
        return;
    }
    state.queue.splice(state.index + 1, 0, ...tracks);
    // 「上一首」记录里排在插入点之后的位置都往后挪
    history = history.map(h => (h > state.index ? h + tracks.length : h));
    resetPrefetch();
    saveQueue();
    emit();
    if (current) schedulePrefetch();
}

export function enqueue(tracks) {
    state.queue.push(...tracks);
    resetPrefetch();
    saveQueue();
    emit();
    if (current) schedulePrefetch();
}

export function removeAt(i) {
    if (i < 0 || i >= state.queue.length || i === state.index) return;
    state.queue.splice(i, 1);
    if (i < state.index) state.index--;
    history = [];
    resetPrefetch();
    saveQueue();
    savePosition(true);
    emit();
    if (current) schedulePrefetch();
}

export function playIndex(i) {
    unlock();
    if (i < 0 || i >= state.queue.length) return;
    if (state.index >= 0) history.push(state.index);
    if (history.length > 100) history.shift();
    startIndex(i, { reason: '点播' });
}

export function toggle() {
    if (isPlaying() || getState().silentPlaying) {
        pause();
    } else {
        resume();
    }
}

export function pause() {
    radioRequest++;
    resetRecovery();
    userPaused = true;
    silentActive = false;
    if (audio && !audio.paused) audio.pause();
    savePosition(true);
    miniBar.set({ playing: false });
    if (silentMode && 'mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
    emit();
}

export function resume() {
    if (silentMode) {
        startSilent();
        return;
    }
    unlock();
    userPaused = false;
    if (!state.queue.length) {
        if (isSilence()) audio.pause();
        miniBar.set({ needTap: false, note: '队列是空的，先去点首歌' });
        return;
    }
    if (current && !isSilence() && audio.src) {
        audio.play().catch(onPlayRejected);
        return;
    }
    const i = state.index >= 0 ? state.index : 0;
    startIndex(i, { startAt: savedPosition, reason: '继续播放' });
}

let radioRequest = 0;
let refill = null;

async function radioBatch(src, queue) {
    const { tracks } = await api('radio', {
        kind: src.kind, pid: src.pid, id: queue.at(-1)?.id,
        exclude: queue.slice(-200).map(t => t.id),
    });
    return tracks;
}

/** 首批成功后才替换队列。等待期间用户换歌、暂停或关闭时作废。 */
export async function startRadio(kind, pid) {
    const request = ++radioRequest;
    const token = playToken;
    const src = { type: 'radio', kind, pid, name: kind === 'heart' ? '心动模式' : '漫游模式' };
    const unlocking = !isUnlocked();
    unlock();
    try {
        const tracks = await radioBatch(src, []);
        if (request !== radioRequest || token !== playToken) return;
        if (!tracks.length) throw new Error('暂时没有推荐歌曲，请稍后再试');
        state.mode = 'loop';
        playTracks(tracks, 0, src);
    } catch (error) {
        if (request !== radioRequest || token !== playToken) return;
        if (unlocking && isSilence()) audio.pause();
        throw error;
    }
}

function refillRadio(src) {
    if (refill?.src === src) return refill.promise;
    const promise = radioBatch(src, state.queue).then(tracks => {
        if (state.source !== src) return;
        const seen = new Set(state.queue.map(t => String(t.id)));
        const fresh = tracks.filter(t => !seen.has(String(t.id)));
        if (!fresh.length) throw new Error('暂时没有新歌');
        // 只裁剪已经播放过的部分，保持当前歌曲和历史索引一致。
        const drop = Math.min(state.index, Math.max(0, state.queue.length + fresh.length - 200));
        state.queue = state.queue.slice(drop).concat(fresh);
        state.index -= drop;
        history = history.filter(i => i >= drop).map(i => i - drop);
        resetPrefetch();
        saveQueue();
        savePosition(true);
        emit();
    }).catch(error => {
        if (state.source === src) log('推荐续播失败', error.message);
        return error.message;
    }).finally(() => {
        if (refill?.src === src) refill = null;
    });
    refill = { src, promise };
    return promise;
}

async function advance(reason) {
    const src = state.source;
    if (src?.type === 'radio' && state.index === state.queue.length - 1) {
        const token = playToken;
        const error = await refillRadio(src);
        if (token !== playToken || state.source !== src || userPaused) return;
        if (state.index === state.queue.length - 1) {
            pause();
            const note = `${error || '没有新歌'}，点下一首重试`;
            miniBar.set({ note });
            globalThis.toastr?.warning(note);
            return;
        }
    }
    const to = consumePlannedNext() ?? computeNext(state.index);
    if (state.index >= 0) history.push(state.index);
    if (history.length > 100) history.shift();
    startIndex(to, { reason });
}

export function next() {
    unlock();
    userPaused = false;
    if (!state.queue.length) return;
    return advance('下一首');
}

/** 上一首；restart 为真时（默认，按键行为）放过 5 秒的先回到本首开头，滑动切歌时传 false。 */
export function prev(restart = true) {
    unlock();
    userPaused = false;
    if (!state.queue.length) return;
    if (restart && current && !isSilence() && audio.currentTime > 5) {
        audio.currentTime = 0;
        return;
    }
    const to = history.length ? history.pop() : (state.index - 1 + state.queue.length) % state.queue.length;
    startIndex(to, { reason: '上一首' });
}

export function seek(seconds) {
    if (!current || isSilence() || !Number.isFinite(seconds)) return;
    audio.currentTime = Math.max(0, seconds);
    updatePositionState(true);
}

export function setMode(mode) {
    if (!['loop', 'one', 'shuffle'].includes(mode)) return;
    radioRequest++;
    if (state.source?.type === 'radio') state.source = null;
    shuffled.clear();
    state.mode = mode;
    if (mode === 'shuffle' && state.queue[state.index]) shuffled.add(state.queue[state.index].id);
    if (audio && current && !isSilence()) audio.loop = mode === 'one';
    resetPrefetch();
    saveQueue();
    emit();
    if (current) schedulePrefetch();
}

/** 关闭播放器：停止播放、清空记忆。 */
export function stopAndClear() {
    playToken++;
    userPaused = true;
    if (audio) {
        audio.pause();
        audio.removeAttribute('src');
        audio.dataset.silent = '0';
        audio.load();
    }
    current = null;
    leaveSilent();
    history = [];
    shuffled.clear();
    state.queue = [];
    state.index = -1;
    state.source = null;
    resetPrefetch();
    store.remove(KEYS.queue);
    store.remove(KEYS.now);
    if ('mediaSession' in navigator) {
        navigator.mediaSession.metadata = null;
        navigator.mediaSession.playbackState = 'none';
    }
    miniBar.set({ title: '', artist: '', album: '', id: null, pic: '', playing: false, needTap: false, note: '' });
    miniBar.hide();
    emit();
}

export function refreshMetadata() {
    updateMetadata();
}

// ---------- 播放流程 ----------

async function startIndex(i, { startAt = 0, reason = '' } = {}) {
    const token = ++playToken;
    const track = state.queue[i];
    if (!track) return;
    // 点了歌、上一首/下一首，就退出静音播放
    if (silentMode) leaveSilent();
    userPaused = false;
    state.index = i;
    if (state.mode === 'shuffle') {
        if (shuffled.has(track.id) && state.queue.every(t => shuffled.has(t.id))) shuffled.clear();
        shuffled.add(track.id);
    }
    savedPosition = startAt;
    retriedCurrent = false;
    current = null;
    // 只记当前是第几首（写在 now 里），不重写整个队列：大歌单的队列有几百 KB
    savePosition(true, track, startAt);
    miniBar.set({ title: track.name, artist: track.ar, album: track.al || '', id: track.id, pic: track.pic || '', needTap: false, note: '' });
    updateMetadata(track);
    emit();

    let info = takePrefetched(i, track.id);
    if (!info) {
        // 取地址期间放静音，避免没声音时页面被挂起
        playSilence();
        try {
            info = await fetchUrl(track);
        } catch (error) {
            info = { url: null, error: error.message };
        }
        if (token !== playToken) return;
    }

    if (!info.url || (info.trial && settings.skipTrial)) {
        skipBroken(i, track, info);
        return;
    }

    current = { track, info };
    log('播放', `${track.name}${reason ? `（${reason}）` : ''}`);
    pendingSeek = startAt > 0 ? startAt : 0;
    setSource(info.url);
    // 取地址期间用户按了暂停，就只装好歌不播放
    if (!userPaused) {
        audio.play().catch(onPlayRejected);
    }
    emit();
}

function setSource(url) {
    lastSrcSetAt = Date.now();
    audio.dataset.silent = '0';
    audio.loop = state.mode === 'one';
    audio.src = url;
}

function onPlayRejected(error) {
    if (error?.name === 'AbortError') return;
    if (error?.name === 'NotAllowedError') {
        log('播放被系统拦截', '需要点一下');
        miniBar.set({ needTap: true, playing: false, note: '' });
        emit();
        return;
    }
    log('播放失败', error?.message || error);
}

function skipBroken(i, track, info) {
    failStreak++;
    const why = !info.url
        ? (info.error || (track.st < 0 ? '无版权' : (track.fee === 1 ? '需要 VIP' : '取不到播放地址')))
        : '只有试听片段';
    log('跳过', `${track.name}：${why}`);
    if (document.visibilityState === 'visible') {
        globalThis.toastr?.warning(`${track.name}：${why}，已跳过`, '', { timeOut: 2500 });
    }
    if (failStreak >= Math.min(MAX_FAIL_STREAK, state.queue.length)) {
        failStreak = 0;
        audio.pause();
        log('停止', '连续多首无法播放');
        miniBar.set({ playing: false, note: '连续几首都放不了，已停止' });
        emit();
        return;
    }
    if (userPaused) return;
    if (state.source?.type === 'radio') return void advance('跳过后');
    const to = computeNext(i);
    history.push(i);
    startIndex(to, { reason: '跳过后' });
}

async function fetchUrl(track) {
    const data = await api('url', { id: track.id, level: settings.level });
    return { url: data.url, trial: data.trial, expi: data.expi || 1200, br: data.br, code: data.code, at: Date.now() };
}

function isFresh(info, marginSec = 90) {
    return !!info?.url && Date.now() - info.at < Math.max(60, (info.expi || 1200) - marginSec) * 1000;
}

function takePrefetched(i, id) {
    const p = prefetched;
    prefetched = null;
    if (p && p.index === i && p.id === id && isFresh(p.info)) return p.info;
    return null;
}

function resetPrefetch() {
    prefetchVersion++;
    prefetched = null;
    plannedNext = null;
}

function computeNext(from) {
    const n = state.queue.length;
    if (n <= 1) return 0;
    if (state.mode === 'shuffle') {
        const available = [];
        for (let i = 0; i < n; i++) {
            if (i !== from && !shuffled.has(state.queue[i].id)) available.push(i);
        }
        if (available.length) return available[Math.floor(Math.random() * available.length)];
        // 预取不能提前清空已播记录，在下一轮真正开始时再清空。
        return (from + 1 + Math.floor(Math.random() * (n - 1))) % n;
    }
    // 单曲循环由 audio.loop 负责，手动下一首仍向前走。
    return (from + 1) % n;
}

function consumePlannedNext() {
    const p = plannedNext;
    plannedNext = null;
    return p && p.from === state.index && p.to < state.queue.length ? p.to : null;
}

let prefetchTimer;
function schedulePrefetch() {
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(timed(() => prefetch().catch(() => { })), 1500);
}

/** 当前曲目开始后预取下一首的地址；遇到放不了的往后再找几首。 */
async function prefetch() {
    if (!current || userPaused || prefetching) return;
    lastPrefetchAt = Date.now();
    if (state.source?.type === 'radio') {
        const before = playToken;
        if (state.queue.length - state.index <= 4) await refillRadio(state.source);
        if (playToken !== before || state.index >= state.queue.length - 1) return;
    } else {
        maybeLoadMore();
    }
    if (prefetching || state.mode === 'one' || state.queue.length < 2) return;
    prefetching = true;
    const version = prefetchVersion;
    const token = playToken;
    try {
        let from = state.index;
        let to = plannedNext?.from === state.index ? plannedNext.to : computeNext(from);
        if (prefetched && prefetched.index === to && isFresh(prefetched.info, 120)) return;
        for (let tries = 0; tries < 4; tries++) {
            const track = state.queue[to];
            if (!track) return;
            let info;
            try {
                info = await fetchUrl(track);
            } catch {
                return;
            }
            if (token !== playToken || version !== prefetchVersion) return;
            if (info.url && !(info.trial && settings.skipTrial)) {
                plannedNext = { from: state.index, to };
                prefetched = { index: to, id: track.id, info, at: Date.now() };
                return;
            }
            log('预取时跳过', `${track.name}：${info.url ? '只有试听片段' : '取不到地址'}`);
            if (state.source?.type === 'radio' && to === state.queue.length - 1) return;
            if (state.mode === 'shuffle') shuffled.add(track.id);
            from = to;
            to = computeNext(from);
            if (to === state.index) return;
        }
    } finally {
        prefetching = false;
    }
}

/** 队列来自歌单且快放完时，接着加载下一页。 */
async function maybeLoadMore() {
    const src = state.source;
    if (!src || src.type !== 'playlist' || !src.hasMore || loadingMore) return;
    if (state.queue.length - state.index > 5 && state.mode !== 'shuffle') return;
    loadingMore = true;
    try {
        const data = await api('playlist/tracks', { id: src.id, offset: src.offset, limit: PAGE_SIZE });
        if (state.source !== src) return;
        state.queue.push(...data.tracks);
        src.offset += data.tracks.length;
        src.hasMore = data.hasMore && data.tracks.length > 0;
        saveQueue();
        emit();
    } catch (error) {
        log('加载歌单下一页失败', error.message);
    } finally {
        loadingMore = false;
    }
}

// ---------- <audio> 事件 ----------

function bindAudio() {
    audio.addEventListener('loadedmetadata', timed(() => {
        if (isSilence()) return;
        if (pendingSeek > 0 && Number.isFinite(audio.duration) && pendingSeek < audio.duration - 2) {
            audio.currentTime = pendingSeek;
        }
        pendingSeek = 0;
        updatePositionState(true);
    }));

    audio.addEventListener('playing', timed(() => {
        if (silentMode && isSilence()) {
            if (userPaused) return void audio.pause();
            if (!silentActive) return;
            miniBar.set({ playing: true, needTap: false, note: '' });
            if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
            emit();
            return;
        }
        if (isSilence() || !current) return;
        failStreak = 0;
        userPaused = false;
        miniBar.set({ playing: true, needTap: false, note: current.info.trial ? '试听片段' : '' });
        if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
        updatePositionState(true);
        emit();
        schedulePrefetch();
    }));

    audio.addEventListener('pause', timed(() => {
        if (silentMode && isSilence()) {
            if (!audio.paused) return;
            miniBar.set({ playing: false });
            emit();
            if (!userPaused) {
                log('暂停', '静音播放被系统或其他声音打断');
                recoverSilent();
            }
            return;
        }
        // 换 src 时浏览器也可能发 pause，忽略
        if (isSilence() || !current || Date.now() - lastSrcSetAt < 1000) return;
        miniBar.set({ playing: false });
        if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
        savePosition(true);
        emit();
        if (audio.ended) return;
        log('暂停', userPaused ? '手动' : '被系统或其他声音打断');
        maybeAutoResume();
    }));

    audio.addEventListener('ended', timed(() => {
        if (silentMode) return void recoverSilent();
        if (isSilence() || !current) return;
        log('播完', current.track.name);
        if (state.mode === 'one') startIndex(state.index, { reason: '单曲循环' });
        else advance('自动');
    }));

    audio.addEventListener('timeupdate', timed(() => {
        if (isSilence() || !current) return;
        savePosition(false);
        updatePositionState(false);
        const left = audio.duration - audio.currentTime;
        if (left < 30 && state.mode !== 'one' && !prefetching && Date.now() - lastPrefetchAt > 10000
            && !(prefetched && isFresh(prefetched.info, 60))) {
            prefetch().catch(() => { });
        }
    }));

    audio.addEventListener('error', timed(() => {
        if (silentMode) return void recoverSilent();
        if (isSilence() || !current) return;
        const track = current.track;
        const position = audio.currentTime || 0;
        const message = audio.error?.message || `code ${audio.error?.code}`;
        if (!retriedCurrent) {
            retriedCurrent = true;
            log('加载失败，重新取地址', `${track.name}：${message}`);
            const token = playToken;
            playSilence();
            fetchUrl(track).then((info) => {
                if (token !== playToken) return;
                if (!info.url || (info.trial && settings.skipTrial)) {
                    skipBroken(state.index, track, info);
                    return;
                }
                current = { track, info };
                pendingSeek = position;
                setSource(info.url);
                if (!userPaused) audio.play().catch(onPlayRejected);
            }).catch((error) => {
                if (token === playToken) skipBroken(state.index, track, { url: null, error: error.message });
            });
            return;
        }
        skipBroken(state.index, track, { url: null, error: `播放出错（${message}）` });
    }));
}

/** 生成完成前后被提示音之类打断时，自动接着放（20 秒内最多 2 次，避免和别的声音来回抢）。 */
function maybeAutoResume() {
    if (userPaused || !settings.autoResume || !genRecentlyActive(20000)) return;
    const now = Date.now();
    autoResumes = autoResumes.filter(t => now - t < 20000);
    if (autoResumes.length >= 2) return;
    autoResumes.push(now);
    setTimeout(timed(() => {
        if (!audio.paused || userPaused) return;
        if (!silentMode && current && !isSilence()) {
            log('自动恢复播放');
            audio.play().catch(onPlayRejected);
        }
    }), 800);
}

// ---------- Media Session（锁屏 / 控制中心） ----------

function updateMetadata(track = state.queue[state.index]) {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    const label = gen.label;
    if (silentMode) {
        try {
            navigator.mediaSession.metadata = new MediaMetadata({ title: '静音播放', artist: label || '酒馆', album: '' });
        } catch (error) {
            console.warn('[netease-player] metadata', error);
        }
        return;
    }
    if (!track) return;
    const artwork = track.pic
        ? [{ src: `${track.pic}?param=512y512`, sizes: '512x512', type: 'image/jpeg' }]
        : [];
    try {
        navigator.mediaSession.metadata = new MediaMetadata({
            title: track.name,
            artist: label || track.ar,
            album: label ? track.ar : track.al,
            artwork,
        });
    } catch (error) {
        console.warn('[netease-player] metadata', error);
    }
}

function updatePositionState(force) {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    const now = Date.now();
    if (!force && now - lastPositionState < 5000) return;
    lastPositionState = now;
    const duration = audio.duration;
    if (!Number.isFinite(duration) || duration <= 0) return;
    try {
        navigator.mediaSession.setPositionState({
            duration,
            playbackRate: audio.playbackRate || 1,
            position: Math.min(audio.currentTime, duration),
        });
    } catch {
        // 有些系统版本不支持
    }
}

function bindMediaSession() {
    if (!('mediaSession' in navigator)) {
        log('Media Session 不可用');
        return;
    }
    const handlers = {
        play: () => resume(),
        pause: () => pause(),
        stop: () => pause(),
        nexttrack: () => next(),
        previoustrack: () => prev(),
        seekto: (details) => seek(details.seekTime),
    };
    for (const [action, handler] of Object.entries(handlers)) {
        try {
            navigator.mediaSession.setActionHandler(action, handler);
        } catch {
            // 不支持的动作忽略
        }
    }
}

// ---------- 记忆状态 ----------

function saveQueue() {
    store.set(KEYS.queue, {
        queue: state.queue,
        index: state.index,
        mode: state.mode,
        source: state.source,
    });
}

function savePosition(force, track = state.queue[state.index], position = null) {
    const now = Date.now();
    if (!force && now - lastPositionSave < 5000) return;
    lastPositionSave = now;
    if (!track) return;
    const pos = position ?? (current && !isSilence() ? audio.currentTime : savedPosition);
    savedPosition = pos || 0;
    store.set(KEYS.now, {
        id: track.id,
        index: state.index,
        title: track.name,
        artist: track.ar,
        position: savedPosition,
        savedAt: now,
    });
}

function restore() {
    const saved = store.get(KEYS.queue);
    if (saved && Array.isArray(saved.queue)) {
        state.queue = saved.queue.filter(t => t && t.id);
        state.index = Math.min(Number(saved.index) || 0, state.queue.length - 1);
        state.mode = ['loop', 'one', 'shuffle'].includes(saved.mode) ? saved.mode : 'loop';
        state.source = saved.source || null;
    }
    const now = store.get(KEYS.now);
    // 切歌时只更新 now，所以当前第几首以 now 为准
    const nowIndex = Number(now?.index);
    if (now && Number.isInteger(nowIndex) && state.queue[nowIndex]?.id === now.id) {
        state.index = nowIndex;
    }
    if (now && state.queue[state.index]?.id === now.id) {
        savedPosition = Number(now.position) || 0;
    }
}

function emit() {
    const snapshot = getState();
    for (const fn of listeners) {
        try {
            fn(snapshot);
        } catch (error) {
            console.error('[netease-player]', error);
        }
    }
}

let initialized = false;

export function init() {
    if (initialized) return;
    initialized = true;
    audio = getAudio();
    restore();
    if (state.mode === 'shuffle' && state.queue[state.index]) shuffled.add(state.queue[state.index].id);
    bindAudio();
    bindMediaSession();
    gen.listeners.add(() => updateMetadata(current?.track));
    silentMode = !!store.get(KEYS.silent);
    const persist = () => savePosition(true);
    window.addEventListener('pagehide', persist);
    window.addEventListener('pageshow', recoverSilent);
    document.addEventListener('resume', recoverSilent);
    document.addEventListener('freeze', persist);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') persist();
        else recoverSilent();
    });
    if (silentMode && !isUnlocked()) {
        miniBar.set({ title: '静音播放', artist: '', album: '', id: null, pic: '', needTap: true });
    } else if (state.queue.length && !isUnlocked()) {
        const track = state.queue[state.index];
        miniBar.set({ title: track?.name || '', artist: track?.ar || '', album: track?.al || '', id: track?.id ?? null, pic: track?.pic || '', needTap: true });
    }
}
