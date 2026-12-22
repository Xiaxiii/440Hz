# 测试

不连网易云，只测本项目自己的代码：用 `fake-ncm/` 代替网易云接口包，在真实的 SillyTavern 1.19.0 里跑。

```bash
# 1. 准备 SillyTavern 1.19.0
git clone --depth 1 --branch 1.19.0 https://github.com/SillyTavern/SillyTavern.git st && cd st
npm ci --omit=dev
cp default/config.yaml config.yaml
sed -i 's/^enableServerPlugins: false/enableServerPlugins: true/; s/^enableServerPluginsAutoUpdate: true/enableServerPluginsAutoUpdate: false/; s/^enableUserAccounts: false/enableUserAccounts: true/; s/^whitelistMode: true/whitelistMode: false/; s/^port: 8000/port: 8123/' config.yaml

# 2. 装插件和扩展，用替身代替接口包
mkdir -p plugins/netease-player/node_modules/@neteasecloudmusicapienhanced
cp ../server/netease-player/* plugins/netease-player/
cp -r ../tests/fake-ncm plugins/netease-player/node_modules/@neteasecloudmusicapienhanced/api
mkdir -p public/scripts/extensions/third-party/netease-player
cp ../manifest.json ../index.js ../engine.js ../panel.js ../ui-helpers.js public/scripts/extensions/third-party/netease-player/
# 也可以测「安装扩展」的 Git 安装：酒馆启动后 POST /api/extensions/install {"url": "<仓库地址>"}，
# 本地仓库需要用 smart HTTP 提供（酒馆用 --depth=1 克隆，dumb HTTP 不支持）

# 3. 测试音频（3 秒正弦波），放在 8124 端口
mkdir -p /tmp/songs && (cd /tmp/songs && python3 /path/to/repo/tests/make-songs.py && python3 -m http.server 8124 &)

# 4. 启动酒馆，再跑测试。NEP_FAKE_STATE 是替身和测试共用的文件，测试往里写数字来模拟「在网易云 App 里改了歌单」
export NEP_FAKE_STATE=/tmp/nep-fake-state
node server.js &
node --test ../tests/ui-helpers.test.mjs
PLAYWRIGHT=/path/to/playwright node ../tests/gallery.cjs  # 多歌单、排序与顶部卡片、浅深色、生成状态、模拟更新
PLAYWRIGHT=/path/to/playwright node ../tests/e2e.cjs
PLAYWRIGHT=/path/to/playwright node ../tests/dock.cjs   # 收纳球、魔棒菜单编排（脚本由测试注入）、胶囊拖动上限
```

覆盖：首页静音保活、外部暂停恢复、手动暂停、心动推荐、漫游去重及相似歌曲续播、推荐耗尽、随机播放去重、单曲循环手动切歌、启动阶段的请求数、面板懒加载、搜索播放、换歌（胶囊下一首键、底部条左滑、「正在播放」的列表键进播放队列点歌、歌单行尾直接播放）、Media Session metadata、生成状态（事件和 `data-generating` 备用信号）、
扫码登录流程、歌单播放全部、预取下一首后无静音直接切歌、取不到地址时跳过、暂停/继续/下一首、刷新后恢复队列，显示「暂停中」并可继续播放、
悬浮胶囊（默认位置、鼠标和触摸拖动、位置保存、拖动不误触、轻点展开成播放卡片、卡片上的播放键和红心、点外面收回原位、卡片上打开完整面板、面板开着时让位）、扩展设置面板条目、常驻入口「关闭」和「停止并关闭」真正收起胶囊、首页（未登录提示登录，登录后的横排账号栏、每日推荐和歌单画廊）、「正在播放」（只有封面和五个键、一屏放得下、顶栏静音键；歌词按时间高亮、封面下同一句、点封面切歌词页并居中当前句、「译」键、点歌词回封面；服务端歌词接口合并翻译、纯音乐、未收录）、手动安装时重启接口拒绝且不报成 Git 安装、触摸事件被拦时迷你播放条仍可点、操作单红心、收藏到歌单和从歌单删除（替身按真实接口包返回多包一层的结果；含重复收藏提示和真实失败）、歌单「刷新」跳过插件缓存、打开面板自动检查歌单更新、
常驻入口三种设置的切换和保存、500 首大歌单分批渲染和滑到底自动加载。每次跑之前删掉酒馆 `plugins/netease-player/data/` 并重启酒馆（清掉上次的登录和缓存）。

`e2e.cjs` 还覆盖 quiet 与界面标记并存、独立界面备用信号、消息迟到和手动停止。独立页面用可控时钟模拟后台停表 9 秒、前台峰值和嵌套收尾回调，检查计时器只累计一次。

`dock.cjs` 用 Chromium 的 DevTools 协议读取小哆啦的实际监听选项，检查无吸附项时卸载监听、有吸附项时 touchstart 被动捕获，以及滑出、二次触发、自动缩回、拖动换边和生成期间关闭毛玻璃。

iOS 后台行为（锁屏连续播放、锁屏刷新 metadata、提示音是否打断）只能在 iPhone 上实测，见根目录 README 的测试清单。

`dock.cjs` 在页面加载后注入 `scripts/xiaoduola.js`（相当于酒馆助手运行它），覆盖：胶囊拖不到顶栏上面、顶栏变高后按新下沿重算、魔棒菜单保持单列、编排状态（含按下即开、抬手即开、文档捕获点击的菜单项均不执行原功能、不关菜单、置顶和折叠、「更多」）、退出编排后原功能照常、点外面关菜单、拾取收纳别的扩展的悬浮球（含 z-index 取最大值、挂在 <html> 下、按下即打开的悬浮球，拾取时不被触发）、点图标触发原悬浮球且其弹出面板不被关掉、「唤出」模式、吸附（贴边藏起一半、轻点滑出不触发原功能、滑出后再点触发、自动缩回、拖到另一边并记住、改回原位恢复原位置）、收纳播放胶囊后原地展开与随卡片收回、把手贴边与上限、空闲时菜单无改动（不空转）、刷新后保持、关掉脚本后恢复原样。

「重启酒馆并更新」要 pm2 和 Git 安装，e2e 里不跑。手动验证方法：用 pm2 以 `start` 为名运行测试酒馆，前端扩展用 `git clone` 一个本地裸仓库，
执行 README「服务端改成自动更新」的命令（把 `/root/SillyTavern` 指向测试酒馆），再往裸仓库推一个提高了 `server/netease-player/package.json` 版本号的提交、
在扩展目录 `git pull`，然后在扩展设置条目或「账号与设置」里点「重启酒馆并更新」。把裸仓库临时改名可以模拟连不上 GitHub。
