import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeHeroSlot, resolveHeroPlaylist, applyPlaylistOrder, movePlaylistInOrder, filterPlaylists, samePlaylists } from '../ui-helpers.js';

const lists = [{ id: 9, mine: true, name: 'A' }, { id: 3, mine: false }, { id: 6, mine: true }];
const ids = items => items.map(p => p.id);

test('顶部卡片按歌单 ID 定位，失效值回到每日推荐', () => {
    for (const bad of [undefined, 'playlist:', 'playlist:0', 'playlist:1x', {}, 'daily']) assert.equal(normalizeHeroSlot(bad), 'daily');
    assert.equal(normalizeHeroSlot('off'), 'off');
    assert.equal(resolveHeroPlaylist(normalizeHeroSlot('playlist:3'), lists), lists[1]);
    assert.equal(resolveHeroPlaylist('playlist:8', lists), null);
    assert.equal(resolveHeroPlaylist('daily', null), null);
});

test('本地顺序去掉过期和重复 ID，新歌单按原顺序追加', () => {
    assert.deepEqual(ids(applyPlaylistOrder(lists, [8, '6', 6])), [6, 9, 3]);
    assert.deepEqual(ids(applyPlaylistOrder(lists, null)), [9, 3, 6]);
    assert.deepEqual(ids(movePlaylistInOrder(lists, 0, 2)), [3, 6, 9]);
    assert.deepEqual(ids(movePlaylistInOrder(lists, 2, 0)), [6, 9, 3]);
    assert.equal(movePlaylistInOrder(lists, 1, -1), lists);
    assert.deepEqual(ids(lists), [9, 3, 6]);
});

test('筛选保留原下标，静默比较识别改名和封面变化', () => {
    assert.deepEqual(filterPlaylists(lists, 'mine').map(x => x.i), [0, 2]);
    assert.deepEqual(filterPlaylists(lists, 'fav'), [{ p: lists[1], i: 1 }]);
    assert.equal(filterPlaylists(lists, 'all').length, 3);
    assert.ok(samePlaylists(lists, structuredClone(lists)));
    for (const change of [{ name: 'B' }, { cover: 'new' }, { count: 2 }, { updated: 123 }, { mine: false }]) {
        assert.ok(!samePlaylists(lists, [{ ...lists[0], ...change }, ...lists.slice(1)]));
    }
});
