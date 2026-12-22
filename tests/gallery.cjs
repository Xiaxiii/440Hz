// 使用测试酒馆的背景图片作封面。拦截网易云请求，无需登录网易云。
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright');
const assert = require('node:assert/strict');
const base = process.env.ST_URL || 'http://127.0.0.1:8123';
const out = process.env.OUT_DIR;
const images = ['landscape beach night', 'landscape mountain lake', 'cityscape medieval night',
    'japan path cherry blossom', 'landscape autumn great tree', 'landscape winter lake house'];
const playlists = ['我喜欢的音乐', '湖畔散步', '夜行电台', '春日序曲', '午后民谣', '冬日钢琴曲'].map((name, i) => ({
    name, id: 20 + i, mine: i % 2 === 0, liked: !i, count: 12 + 5 * i, cover: '/backgrounds/' + encodeURIComponent(images[i]) + '.jpg',
}));

(async () => {
    const browser = await chromium.launch();
    try {
        const page = await browser.newPage({ viewport: { width: 1024, height: 880 } });
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        await page.goto(base + '/login');
        await page.evaluate(async () => {
            const { token } = await (await fetch('/csrf-token')).json();
            await fetch('/api/users/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token }, body: JSON.stringify({ handle: 'default-user' }) });
        });
        // 酒馆首页会查询外部 Horde 服务。离线测试返回空列表。
        await page.route('**/api/horde/status', route => route.fulfill({ json: { ok: false } }));
        await page.route('**/api/horde/text-models', route => route.fulfill({ json: [] }));
        await page.route('**/api/extensions/version', route => route.fulfill({ json: { isUpToDate: false } }));
        await page.route('**/api/extensions/update', route => route.fulfill({ json: { isUpToDate: false } }));
        let requested;
        await page.route('**/api/plugins/netease-player/**', async route => {
            const api = route.request().url().split('/netease-player/')[1];
            if (api === 'playlist/tracks') requested = route.request().postDataJSON().id;
            const data = {
                status: { loggedIn: true, nickname: '听风', signature: '在路上听歌', vipType: 11, pluginVersion: '0.8.0' },
                playlists: { playlists }, 'home/daily': { tracks: [{ name: '海岸线' }, { name: '微光' }, { name: '林间' }] },
                'playlist/tracks': { tracks: [] },
            };
            await route.fulfill({ json: { ok: true, ids: [], ...data[api] } });
        });
        const open = async (fromDrawer = false) => {
            await page.goto(base + '/');
            await page.waitForFunction(() => window.neteasePlayer, null, { timeout: 60000 });
            if (fromDrawer) {
                const drawer = page.locator('#nep-settings');
                await page.locator('#extensions-settings-button .drawer-toggle').click();
                await drawer.locator('.inline-drawer-header').click();
                await drawer.locator('.nep-s-body').waitFor();
                assert.equal(await drawer.locator('img').count(), 0);
                assert.ok(await drawer.locator('.nep-updates').isHidden());
                await drawer.locator('.nep-s-versions').click();
                assert.ok(await drawer.locator('[data-act=check]').isVisible());
                await drawer.locator('.nep-s-versions').click();
                await drawer.locator('button[value=bar]').click();
                assert.ok(await drawer.locator('[data-act=reset]').isDisabled());
                await drawer.locator('button[value=float]').click();
                await drawer.locator('[data-act=reset]').click();
                await drawer.locator('[data-act=open]').click();
                await page.locator('#rm_extensions_block.openDrawer').waitFor({ state: 'detached' });
                console.log('PASS 扩展列表原生折叠、版本展开、入口切换和打开播放器');
            } else await page.evaluate(() => window.neteasePlayer.openPanel());
            await page.waitForSelector('.nep-g-card[data-pid]');
            await page.waitForTimeout(500);
        };
        const ids = () => page.locator('.nep-g-grid .nep-g-card').evaluateAll(rows => rows.map(row => Number(row.dataset.pid)));
        const click = selector => page.locator('#nep-panel ' + selector).click();
        const act = name => click(`[data-act="${name}"]`);
        const menu = async name => { await act('home-more'); await act(name); };
        const screenshot = async name => {
            await page.locator('.nep-leaving').last().waitFor({ state: 'detached' });
            if (out) await page.locator('#nep-panel').screenshot({ path: out + '/gallery-' + name + '.png' });
        };
        const setColor = color => page.locator(`#nep-settings [data-key=glass] button[value=${color}]`).evaluate(el => el.click());
        await open(true);
        assert.equal(await page.locator('#nep-settings .nep-s-seg').count(), 3);
        await setColor('light');
        await page.evaluate(() => document.body.classList.add('no-blur'));
        assert.equal(await page.$eval('#nep-panel', el => getComputedStyle(el).backgroundColor), 'rgb(248, 249, 251)');
        await page.evaluate(() => document.body.classList.remove('no-blur'));
        for (const [color, rgb] of [['light', 'rgb(248, 249, 251)'], ['dark', 'rgb(20, 21, 25)']]) {
            await setColor(color);
            assert.equal(await page.locator('#nep-settings-glass').inputValue(), color);
            await screenshot(color);
            await page.evaluate(() => SillyTavern.getContext().eventSource.emit('generation_started', 'normal', {}, false));
            assert.equal(await page.locator('#nep-float .nep-sub').textContent(), '生成中');
            for (const selector of ['#nep-panel', '#nep-settings .nep-s-body']) {
                const css = await page.$eval(selector, el => [getComputedStyle(el).backgroundColor, getComputedStyle(el).backdropFilter]);
                assert.deepEqual(css, [rgb, 'none']);
            }
            await page.evaluate(() => SillyTavern.getContext().eventSource.emit('generation_stopped'));
            assert.equal(await page.locator('#nep-float .nep-sub').textContent(), '暂停中');
            assert.match(await page.$eval('#nep-panel', el => getComputedStyle(el).backdropFilter), /blur/);
        }
        console.log('PASS 浅深配色、生成期间停用模糊和状态文案');
        const columns = () => page.$eval('.nep-g-grid', el => getComputedStyle(el).gridTemplateColumns.split(' ').length);
        assert.equal(await columns(), 2);
        await setColor('light');
        await click('[data-filter=fav]');
        assert.deepEqual(await ids(), [21, 23, 25]);
        await click('[data-pid="23"] [data-act=play-mine]');
        await page.waitForSelector('.nep-g-card .fa-circle-notch', { state: 'detached' });
        assert.equal(requested, 23);
        await click('[data-filter=all]');
        await menu('hero');
        await click('[data-slot="playlist:23"]');
        await menu('sort-toggle');
        assert.equal(await columns(), 1);
        const card = await page.$('.nep-g-card[data-pid="23"]');
        await click('[data-pid="23"] [data-act=sort-top]');
        assert.equal(await card.evaluate(el => el.isConnected), true);
        assert.deepEqual(await ids(), [23, 20, 21, 22, 24, 25]);
        await page.dragAndDrop('.nep-g-card[data-pid="20"]', '.nep-g-card[data-pid="22"]');
        assert.deepEqual(await ids(), [23, 21, 22, 20, 24, 25]);
        await click('[data-pid="23"] [data-act=sort-down]');
        await menu('sort-toggle');
        await open();
        assert.deepEqual(await ids(), [21, 23, 22, 20, 24, 25]);
        assert.equal(await page.locator('.nep-g-hero').getAttribute('data-pid'), '23');
        await menu('sort-reset');
        assert.deepEqual(await ids(), [20, 21, 22, 23, 24, 25]);
        await page.setViewportSize({ width: 390, height: 844 });
        assert.equal(await columns(), 1);
        await screenshot('mobile');
        await click('.nep-g-mast');
        assert.equal(await page.locator('.nep-diag').evaluate(el => el.open), false);
        await screenshot('settings');
        await act('check');
        await act('update');
        await page.waitForFunction(() => document.querySelector('#nep-settings .nep-update-msg').textContent.includes('刷新页面后生效'));
        assert.equal(await page.locator('#nep-panel .nep-server-ver').textContent(), '0.8.0');
        await click('.nep-diag summary');
        await act('log-refresh');
        assert.equal(await page.locator('.nep-diag').evaluate(el => el.open), true);
        await page.evaluate(() => SillyTavern.getContext().eventSource.emit('generation_started', 'normal', {}, false));
        const dialog = page.waitForEvent('dialog');
        const pending = act('reload');
        const prompt = await dialog;
        assert.match(prompt.message(), /中断生成/);
        await prompt.dismiss();
        await pending;
        await page.evaluate(() => SillyTavern.getContext().eventSource.emit('generation_stopped'));
        await act('hero');
        await click('[data-slot=off]');
        await click('.nep-back');
        assert.equal(await page.locator('.nep-g-hero').count(), 0);
        await page.evaluate(() => window.neteasePlayer.openPanel('now'));
        assert.equal(await page.$eval('.nep-np-toggle', el => getComputedStyle(el).backgroundColor), 'rgb(28, 32, 42)');
        await page.evaluate(() => SillyTavern.getContext().eventSource.emit('generation_started', 'normal', {}, false));
        await page.waitForSelector('#nep-panel[data-nep-busy]');
        await page.waitForSelector('#nep-panel[data-nep-busy]', { state: 'detached', timeout: 25000 });
        console.log('PASS 模拟更新、刷新拦截和缺失结束事件后的自动恢复');
        assert.deepEqual(errors, []);
        console.log('PASS 筛选、快捷播放、置顶、拖拽、顺序持久化与重置、单列和顶部卡片');
    } finally {
        await browser.close();
    }
})().catch(e => { console.error(e); process.exitCode = 1; });
