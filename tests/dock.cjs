// 小哆啦（收纳球、魔棒菜单编排，scripts/xiaoduola.js，酒馆助手脚本）、悬浮胶囊拖动上限的端到端测试。
// 环境与 e2e.cjs 相同（见 tests/README.md），不需要网易云替身的数据。脚本在页面加载后直接注入，相当于酒馆助手运行它。
const { chromium, devices } = require(process.env.PLAYWRIGHT || 'playwright');
const B = process.env.ST_URL || 'http://127.0.0.1:8123';
const OUT = process.env.OUT_DIR || __dirname;
const DOCK_SCRIPT = require('fs').readFileSync(require('path').join(__dirname, '../scripts/xiaoduola.js'), 'utf8');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (cond, msg) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${msg}`); if (!cond) failures++; };

// 模拟别的扩展的悬浮球：z-index 很高，点一下开关它自己的面板，点外面关掉面板
const FAKE_BALL = () => {
  const ball = document.createElement('div');
  ball.className = 'mcd-ball floating';
  ball.style.cssText = 'position:fixed;right:10px;top:300px;width:56px;height:56px;border-radius:50%;background:#fff;display:grid;place-items:center;z-index:9999';
  ball.innerHTML = '<i class="fa-solid fa-scissors"></i>';
  document.body.appendChild(ball);
  const pop = document.createElement('div');
  pop.id = 'mcd-pop';
  pop.style.cssText = 'position:fixed;left:20px;top:200px;width:200px;height:100px;background:#c33;display:none;z-index:9999';
  document.body.appendChild(pop);
  window.__ballClicks = 0;
  ball.addEventListener('click', () => { window.__ballClicks++; pop.style.display = pop.style.display === 'none' ? 'block' : 'none'; });
  document.addEventListener('click', (e) => { if (!ball.contains(e.target) && !pop.contains(e.target)) pop.style.display = 'none'; });
};

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ ...devices['iPhone 13'] });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => { if (!/Internal S/.test(e.message)) errors.push(e.message); });

  await page.goto(B + '/login');
  await page.evaluate(async () => {
    const t = (await (await fetch('/csrf-token')).json()).token;
    await fetch('/api/users/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': t }, body: JSON.stringify({ handle: 'default-user' }) });
  });
  const load = async () => {
    await page.goto(B + '/');
    await page.waitForFunction(() => window.neteasePlayer, null, { timeout: 60000 });
    await page.addScriptTag({ content: DOCK_SCRIPT });
    await page.waitForSelector('#kfc-handle', { timeout: 10000 });
    await sleep(2500);
    for (let k = 0; k < 5 && await page.$('dialog.popup[open]'); k++) {
      const btn = await page.$('dialog.popup[open] .popup-button-cancel:visible, dialog.popup[open] .popup-button-ok:visible, dialog.popup[open] .popup-button-close:visible');
      if (btn) await btn.click(); else await page.keyboard.press('Escape');
      await sleep(800);
    }
    await page.evaluate(FAKE_BALL);
  };
  await load();
  await page.evaluate(() => localStorage.removeItem('kfc:v1:dock'));
  await load();
  const state = () => page.evaluate(() => JSON.parse(localStorage.getItem('kfc:v1:dock') || '{}'));
  const topLine = () => page.$eval('#top-settings-holder', e => e.getBoundingClientRect().bottom);

  // 从浏览器读取实际注册选项，排除酒馆和其它扩展的事件。
  const cdp = await ctx.newCDPSession(page);
  const snapListeners = async () => {
    const { result } = await cdp.send('Runtime.evaluate', { expression: 'window', objectGroup: 'snap' });
    const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
    await cdp.send('Runtime.releaseObjectGroup', { objectGroup: 'snap' });
    return listeners.filter(l => l.useCapture && l.handler?.description?.includes('function onSnapPress('));
  };
  check((await snapListeners()).length === 0, '无吸附项时没有全局吸附监听');

  // ---------- 悬浮胶囊拖动上限 ----------
  const c = await page.$eval('#nep-float .nep-info', e => { const r = e.getBoundingClientRect(); return [r.left + 10, r.top + r.height / 2]; });
  await page.mouse.move(c[0], c[1]);
  await page.mouse.down();
  await page.mouse.move(c[0], 300, { steps: 5 });
  await page.mouse.move(c[0] - 40, 0, { steps: 8 });
  await page.mouse.up();
  await sleep(300);
  const capTop = await page.$eval('#nep-float', e => e.getBoundingClientRect().top);
  check(capTop >= await topLine(), `胶囊拖不到顶栏上面: 胶囊顶 ${capTop}，顶栏下沿 ${await topLine()}`);
  await page.addStyleTag({ content: '#top-settings-holder{height:90px!important}' });
  await page.setViewportSize({ width: 390, height: 660 });
  await sleep(400);
  const capTop2 = await page.$eval('#nep-float', e => e.getBoundingClientRect().top);
  check(capTop2 >= await topLine(), `主题加高顶栏后按新的下沿重算: 胶囊顶 ${capTop2}，顶栏下沿 ${await topLine()}`);

  // ---------- 魔棒菜单 ----------
  // 三种难拦的菜单项：按下即打开、抬手即打开、在文档捕获阶段接收点击
  await page.evaluate(() => {
    window.__wandOpened = { pd: 0, te: 0, dc: 0 };
    const mk = (id, text) => { const it = document.createElement('div'); it.id = id; it.className = 'list-group-item flex-container flexGap5'; it.innerHTML = `<div class="fa-solid fa-mobile extensionsMenuExtensionButton"></div><span>${text}</span>`; document.getElementById('extensionsMenu').appendChild(it); return it; };
    mk('x-pd', '按下即开').addEventListener('pointerdown', () => window.__wandOpened.pd++);
    mk('x-te', '抬手即开').addEventListener('touchend', () => window.__wandOpened.te++);
    mk('x-dc', '文档捕获点击');
    document.addEventListener('click', (e) => { if (e.target.closest('#x-dc')) window.__wandOpened.dc++; }, true);
  });
  await sleep(300);
  await page.tap('#extensionsMenuButton');
  await sleep(400);
  const menu = await page.$eval('#extensionsMenu', m => ({ layout: m.dataset.kfcLayout, display: getComputedStyle(m).display, items: m.querySelectorAll('.kfc-item').length }));
  check(menu.layout === 'list' && menu.display === 'flex' && menu.items > 3, `魔棒菜单保持单列: ${JSON.stringify(menu)}`);
  await page.tap('#extensionsMenu .kfc-ctrl-edit');
  await sleep(200);
  check(await page.$eval('#extensionsMenu', m => m.hasAttribute('data-kfc-edit') && m.style.display !== 'none'), '点「编排」进入编排状态，菜单不关');
  await page.tap('#nep-menu-item');
  await sleep(200);
  const firstKey = await page.$eval('#extensionsMenu .kfc-item:not(#nep-menu-item)', e => e.dataset.kfcKey);
  await page.tap(`#extensionsMenu .kfc-item[data-kfc-key="${firstKey}"]`);
  await page.tap(`#extensionsMenu .kfc-item[data-kfc-key="${firstKey}"]`);
  await sleep(200);
  for (const id of ['x-pd', 'x-te', 'x-dc']) { await page.tap('#' + id); await sleep(120); }
  const wand = await page.evaluate(() => ({ opened: window.__wandOpened, states: JSON.parse(localStorage.getItem('kfc:v1:dock')).menuStates }));
  check(wand.opened.pd + wand.opened.te + wand.opened.dc === 0 && ['#x-pd', '#x-te', '#x-dc'].every(k => wand.states[k] === 'pin'),
    `编排状态下按下即开、抬手即开、文档捕获点击的菜单项都不打开，且能切换: ${JSON.stringify(wand)}`);
  for (const id of ['x-pd', 'x-te', 'x-dc']) { await page.tap('#' + id); await page.tap('#' + id); await sleep(120); }
  const panelOpened = await page.$eval('#nep-panel', p => !p.hidden).catch(() => false);
  check(!panelOpened, '编排状态下点菜单项不执行原功能');
  check(JSON.stringify((await state()).menuStates) === JSON.stringify({ '#nep-menu-item': 'pin', [firstKey]: 'hide' }), `点一次置顶、点两次折叠: ${JSON.stringify((await state()).menuStates)}`);
  await page.tap('#extensionsMenu .kfc-ctrl-edit');
  await sleep(200);
  check(await page.evaluate(() => { document.getElementById('x-pd').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); return window.__wandOpened.pd; }) === 1, '退出编排后按下即开的菜单项恢复正常');
  const order = await page.$eval('#extensionsMenu', m => {
    const vis = [...m.querySelectorAll('.kfc-item')].filter(e => getComputedStyle(e).display !== 'none');
    vis.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top || a.getBoundingClientRect().left - b.getBoundingClientRect().left);
    return { first: vis[0]?.id, more: m.querySelector('.kfc-ctrl-more span').textContent };
  });
  check(order.first === 'nep-menu-item' && order.more === '更多（1）', `置顶项排第一，折叠项进「更多」: ${JSON.stringify(order)}`);
  await page.tap('#extensionsMenu .kfc-ctrl-more');
  await sleep(200);
  check(await page.$eval(`#extensionsMenu .kfc-item[data-kfc-key="${firstKey}"]`, e => getComputedStyle(e).display !== 'none'), '点「更多」显示折叠项');
  await page.screenshot({ path: OUT + '/dock-1-menu.png' });
  const mr = await page.$eval('#extensionsMenu', m => m.getBoundingClientRect().toJSON());
  const vw = page.viewportSize().width;
  await page.touchscreen.tap(mr.right + 10 < vw ? Math.round((mr.right + vw) / 2) : Math.round(vw / 2), mr.top > 120 ? Math.round(mr.top - 30) : Math.round(mr.bottom + 20));
  await sleep(600);
  check(await page.$eval('#extensionsMenu', m => getComputedStyle(m).display === 'none'), '点外面照常关菜单');
  await page.tap('#extensionsMenuButton');
  await sleep(400);
  await page.tap('#nep-menu-item');
  await page.waitForSelector('#nep-panel:not([hidden])', { timeout: 15000 }).catch(() => {});
  check(await page.$eval('#nep-panel', p => !p.hidden).catch(() => false), '退出编排后点菜单项照常执行原功能');
  await page.keyboard.press('Escape');
  await page.evaluate(() => document.querySelector('#nep-panel [data-act=close], #nep-panel .nep-close')?.click());
  await sleep(600);

  // ---------- 收纳球：点选收纳 ----------
  await page.tap('#kfc-handle');
  await sleep(200);
  const blur = await page.evaluate(() => {
    const { body } = document;
    const read = () => ['kfc-handle', 'kfc-panel'].map(id => getComputedStyle(document.getElementById(id)).backdropFilter);
    const fast = body.classList.contains('no-blur');
    body.classList.remove('no-blur');
    const normal = read();
    body.dataset.generating = 'true';
    const busy = read();
    delete body.dataset.generating;
    body.classList.add('no-blur');
    const quick = read();
    body.classList.toggle('no-blur', fast);
    return { normal, busy, quick };
  });
  check(blur.normal.every(v => v.includes('blur')) && [...blur.busy, ...blur.quick].every(v => v === 'none'),
    `生成与快速模式停用把手及面板毛玻璃 ${JSON.stringify(blur)}`);
  await page.tap('#kfc-panel [data-act=pick]');
  await sleep(200);
  const ball = await page.$eval('.mcd-ball', b => { const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  await page.tap('#kfc-pick', { position: ball });
  await sleep(200);
  await page.fill('#kfc-pick-bar input', '剪刀');
  await page.tap('#kfc-pick-bar [data-k=ok]');
  await sleep(300);
  const items = (await state()).items || [];
  check(items.length === 1 && items[0].name === '剪刀' && items[0].sel === 'body > div.mcd-ball.floating', `点选后收纳: ${JSON.stringify(items)}`);
  check(await page.$eval('.mcd-ball', b => getComputedStyle(b).visibility === 'hidden'), '收纳后原悬浮球隐去');
  await page.screenshot({ path: OUT + '/dock-2-panel.png' });
  await page.tap('#kfc-panel .kfc-cell');
  await sleep(300);
  const used = await page.evaluate(() => ({ clicks: window.__ballClicks, pop: document.getElementById('mcd-pop').style.display }));
  check(used.clicks === 1 && used.pop === 'block', `点收纳面板里的图标触发原悬浮球，弹出的面板不被关掉: ${JSON.stringify(used)}`);

  // 唤出模式
  await page.tap('#kfc-handle');
  await sleep(200);
  await page.tap('#kfc-panel [data-act=manage]');
  await sleep(200);
  await page.tap('#kfc-panel [data-mode="0"]');
  await page.tap('#kfc-panel [data-act=back]');
  await page.tap('#kfc-panel .kfc-cell');
  await sleep(200);
  check(await page.$eval('.mcd-ball', b => getComputedStyle(b).visibility === 'visible'), '「唤出」：点图标后原悬浮球原位浮现');
  await page.tap('#chat', { position: { x: 100, y: 450 } });
  await sleep(200);
  check(await page.$eval('.mcd-ball', b => getComputedStyle(b).visibility === 'hidden'), '「唤出」：点别处后自动隐去');

  // ---------- 吸附 ----------
  const setDisplay = async mode => {
    await page.tap('#kfc-handle');
    await page.tap('#kfc-panel [data-act=manage]');
    await page.tap(`#kfc-panel [data-i="0"][data-show="${mode}"]`);
    await page.keyboard.press('Escape');
    await sleep(400);
  };
  // 窄屏下把手也在右边中部，吸附前先错开两者的触摸区域。
  await page.$eval('.mcd-ball', el => { el.style.top = '210px'; });
  await setDisplay('snap');
  const active = await snapListeners();
  check(active.length === 10 && active.some(l => l.type === 'touchstart' && l.passive)
    && active.every(l => l.type === 'touchstart' || !l.passive), '吸附开启后仅 touchstart 使用被动捕获');
  const ballPoint = () => page.$eval('.mcd-ball', el => {
    const r = el.getBoundingClientRect();
    return [(Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2, r.top + r.height / 2];
  });
  const clicks = await page.evaluate(() => window.__ballClicks);
  await page.touchscreen.tap(...await ballPoint());
  await page.waitForSelector('.mcd-ball.kfc-snap-open');
  await sleep(350);
  check(await page.evaluate(() => window.__ballClicks) === clicks, '轻点吸附球只滑出，不误触原功能');
  await page.touchscreen.tap(...await ballPoint());
  check(await page.evaluate(() => window.__ballClicks) === clicks + 1, '滑出后再次点击触发原功能');
  await page.waitForSelector('.mcd-ball.kfc-snap-open', { state: 'detached', timeout: 6000 });
  await sleep(350);
  const [x, y] = await ballPoint();
  check(x > 350, '无操作 4 秒后自动缩回右侧');
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(45, 380, { steps: 12 });
  await page.mouse.up();
  await sleep(350);
  check((await state()).items[0].snap.side === 'left' && (await ballPoint())[0] < 30, '拖动吸附球换边');
  await setDisplay('stow');
  check((await snapListeners()).length === 0, '移除最后一个吸附项后卸载全局监听');

  // ---------- 拾取 z-index 最大、挂在 <html> 下、按下即打开的悬浮球 ----------
  await page.evaluate(() => {
    const ball = document.createElement('div');
    ball.id = 'jc-ball';
    ball.style.cssText = 'position:fixed;left:10px;top:420px;width:56px;height:56px;border-radius:50%;background:#fc0;z-index:2147483647';
    document.documentElement.appendChild(ball);
    window.__jcOpened = 0;
    ball.addEventListener('pointerdown', () => { window.__jcOpened++; });
    ball.addEventListener('touchstart', () => { window.__jcOpened++; });
    ball.addEventListener('click', () => { window.__jcOpened++; });
  });
  await page.tap('#kfc-handle');
  await sleep(200);
  await page.tap('#kfc-panel [data-act=pick]');
  await sleep(200);
  await page.touchscreen.tap(38, 448);
  await sleep(300);
  check(await page.evaluate(() => window.__jcOpened) === 0 && await page.$('#kfc-pick-bar [data-k=ok]') !== null, '拾取时点按 z-index 最大的悬浮球不会打开它，而是被选中');
  await page.tap('#kfc-pick-bar [data-k=ok]');
  await sleep(300);
  check((await state()).items.some(it => it.sel === '#jc-ball') && await page.$eval('#jc-ball', b => getComputedStyle(b).visibility === 'hidden'), '挂在 <html> 下的悬浮球也能收纳');
  await page.keyboard.press('Escape');
  await sleep(200);

  // ---------- 收纳播放胶囊 ----------
  await page.tap('#kfc-handle');
  await sleep(200);
  await page.tap('#kfc-panel [data-act=manage]');
  await sleep(300);
  const nepIdx = await page.$$eval('#kfc-panel [data-add]', bs => bs.findIndex(b => b.closest('.kfc-row').textContent.includes('网易云')));
  await page.tap(`#kfc-panel [data-add="${nepIdx}"]`);
  await sleep(200);
  check(await page.$eval('#nep-float', e => getComputedStyle(e).visibility === 'hidden'), '播放胶囊收纳后隐去');
  await page.tap('#kfc-panel [data-act=back]');
  await page.tap('#kfc-panel .kfc-cell[title="网易云（收纳）"]');
  await sleep(700);
  const card = await page.$eval('#nep-float', e => ({ vis: getComputedStyle(e).visibility, state: e.dataset.state }));
  check(card.vis === 'visible' && card.state === 'mid', `点收纳里的网易云，原地展开播放卡片: ${JSON.stringify(card)}`);
  await page.tap('#chat', { position: { x: 200, y: 560 } });
  await sleep(900);
  const back = await page.$eval('#nep-float', e => ({ vis: getComputedStyle(e).visibility, state: e.dataset.state }));
  check(back.vis === 'hidden' && back.state === 'compact', `卡片收回后胶囊随之隐去: ${JSON.stringify(back)}`);

  // ---------- 把手拖动 ----------
  const h = await page.$eval('#kfc-handle', b => { const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
  await page.mouse.move(h[0], h[1]);
  await page.mouse.down();
  await page.mouse.move(150, 200, { steps: 5 });
  await page.mouse.move(30, 0, { steps: 5 });
  await page.mouse.up();
  await sleep(400);
  const hr = await page.$eval('#kfc-handle', b => ({ left: b.getBoundingClientRect().left, top: b.getBoundingClientRect().top, side: b.dataset.side }));
  check(hr.side === 'left' && hr.left === 0 && hr.top >= await topLine(), `把手松手后贴左侧，不高过顶栏下沿: ${JSON.stringify(hr)}`);

  // ---------- 空闲时不空转 ----------
  const idleMut = await page.evaluate(() => new Promise((res) => {
    let n = 0;
    const ob = new MutationObserver((r) => { n += r.length; });
    ob.observe(document.getElementById('extensionsMenu'), { childList: true, subtree: true, characterData: true, attributes: true });
    setTimeout(() => { ob.disconnect(); res(n); }, 2000);
  }));
  check(idleMut === 0, `空闲 2 秒魔棒菜单没有任何改动（不空转）: ${idleMut}`);

  // ---------- 刷新后保持；关闭后恢复原样 ----------
  await load();
  check(await page.$eval('.mcd-ball', b => getComputedStyle(b).visibility === 'hidden'), '刷新后悬浮球仍隐去');
  check(await page.$eval('#kfc-handle', b => b.dataset.side) === 'left', '刷新后把手仍在左侧');
  await page.evaluate(() => window.__kfcDock.destroy());
  await sleep(300);
  const off = await page.evaluate(() => ({
    ball: getComputedStyle(document.querySelector('.mcd-ball')).visibility,
    handle: !!document.getElementById('kfc-handle'),
    layout: document.getElementById('extensionsMenu').dataset.kfcLayout || null,
    ctrls: document.querySelectorAll('#extensionsMenu .kfc-ctrl, #extensionsMenu .kfc-item').length,
  }));
  check(off.ball === 'visible' && !off.handle && !off.layout && !off.ctrls, `关掉脚本后页面恢复原样: ${JSON.stringify(off)}`);
  check(errors.length === 0, `页面没有报错 ${JSON.stringify(errors)}`);

  await browser.close();
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
