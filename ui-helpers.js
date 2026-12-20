// 首页状态只依赖歌单和本地偏好，按 ID 保存，避免刷新后指向另一张歌单。
export function normalizeHeroSlot(value) {
    return value === 'off' || (typeof value === 'string' && /^playlist:[1-9]\d*$/.test(value)) ? value : 'daily';
}

export function resolveHeroPlaylist(slot, playlists) {
    return playlists?.find(p => slot === 'playlist:' + p.id) ?? null;
}

export function applyPlaylistOrder(playlists, order) {
    if (!Array.isArray(order) || !order.length) return playlists.slice();
    const remaining = new Map(playlists.map(p => [String(p.id), p]));
    const sorted = [];
    for (const id of order) {
        const key = String(id);
        if (remaining.has(key)) sorted.push(remaining.get(key));
        remaining.delete(key);
    }
    return sorted.concat([...remaining.values()]);
}

export function movePlaylistInOrder(playlists, from, to) {
    if (![from, to].every(i => Number.isInteger(i) && i >= 0 && i < playlists.length) || from === to) return playlists;
    const moved = playlists.slice();
    moved.splice(to, 0, moved.splice(from, 1)[0]);
    return moved;
}

export function filterPlaylists(playlists, filter) {
    return playlists.map((p, i) => ({ p, i })).filter(({ p }) =>
        filter === 'mine' ? p.mine : filter === 'fav' ? !p.mine : true);
}

export function samePlaylists(prev, next) {
    return prev?.length === next.length && prev.every((p, i) => {
        const q = next[i];
        return p.id === q.id && p.updated === q.updated && p.count === q.count && p.name === q.name
            && p.cover === q.cover && p.mine === q.mine && p.liked === q.liked;
    });
}
