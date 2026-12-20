/* ============================================================
 * sw.js — Service Worker
 * 让「异动看板」可以添加到手机主屏幕当 App 用，并在弱网/断网时秒开。
 *
 * 缓存策略在 v25 做了根本性调整：**网络优先，缓存只做兜底**。
 * 原因（真实事故）：以前是 cache-first，APK 升级后 WebView 里
 * 仍然是上一版 index.html（版本戳一直停在 v18），用户完全没法
 * 判断自己装的是不是新包，网页更新也传不进去。
 * 现在：先请求网络（最多等 2.5 秒），拿到就顺手更新缓存；
 * 网络慢/断网才回退缓存 —— 既保证「打开就是最新版」，又不丢秒开。
 * ============================================================ */
const CACHE = 'macro-pulse-v807';
/* VER 从 CACHE 名推导，升版只改上面一行即可；
 * 必须保留 'macro-pulse-vNNN' 字面量 —— app.js 的 syncVerPill 用正则读它做版本校验。 */
const VER = CACHE.replace('macro-pulse-v', '');
/* v365：1200 → 4000。真实事故：手机网络到主站（CF 托管）TTFB 经常 >1.2s，
 * netFirst 频繁超时回退到**缓存的旧 index.html** —— 用户连续几个版本
 * 「改了还是有」（截图特征停在 v361/v362，线上早已 v363/v364）。
 * 多等 2.8s 换「打开就是新版」，弱网首屏慢一点可接受。 */
const NET_TIMEOUT = 4000;

const CORE = [
  './',
  './index.html',
  './manifest.webmanifest',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './assets/icons/apple-touch-icon.png',
  './assets/css/app.css',
  /* v614：主页面引用但 CORE 遗漏的资源——过去靠"用过一次后 SW 自动缓存"，
   * 新设备/清缓存后首次断网就缺（图表库 lightweight-charts 尤其关键，缺它整页图表空白）。 */
  './vendor/lightweight-charts.standalone.production.js',
  './assets/js/account.js',
  './assets/js/coverage-probe.js',
  './assets/js/hot-events.js',
  './assets/js/news-crypto.js',
  './assets/js/predict.js',
  './assets/js/cn-stocks.js',
  './assets/js/universe.js',
  './assets/js/session.js',
  './assets/js/topics.js',
  './assets/js/news-zh.js',
  './assets/js/pool.js',
  './assets/js/news-live-client.js',
  './assets/js/api.js',
  './assets/js/alert.js',
  './assets/js/indicator.js',
  './assets/js/drawing.js',
  './assets/js/charts.js',
  './assets/js/anomaly.js',
  './assets/js/news-spike.js',
  './assets/js/volprofile.js',
  './assets/js/verify.js',
  './assets/js/events.js',
  './assets/js/app.js',
  /* v614：子页骨架完整纳入预缓存——主站挂了 iframe 相对路径也能加载。
   * 数据(data 目录下的 json)走 GitHub 三源竞速、上节已单独绕过 SW，不受此影响。
   * v613 只加了 sse 的 index+app.js，漏了 style.css（断网页面没样式）；
   * breadth 页虽是历史入口，也一并补齐，做到「所有页面骨架都可离线」。 */
  './sse/index.html',
  './sse/assets/style.css',
  './sse/assets/app.js',
  './breadth/index.html',
  './breadth/assets/style.css',
  './breadth/assets/app.js'
];

/* v352【版本指纹必须生效】页面请求是 assets/js/app.js?v=352，
 * 而 install 预缓存的是无版本号的 ./assets/js/app.js。原来 matchCache 用
 * ignoreSearch:true 让 ?v=349 / ?v=351 / ?v=352 命中同一个键，
 * staleWhileRevalidate 立即回吐旧脚本，升版本号也换不掉 —— 用户实测
 * 「版本戳是新的，卡片内容还是旧的」「字体还是旧的」。
 * 这里把带版本号的 URL 也预缓存成**当前版本的内容**，
 * 配合下面的精确匹配：既秒开，又保证一定是新文件。 */
const VERSIONED = CORE.filter(p => /\.(js|css)$/.test(p)).map(p => p + '?v=' + VER);

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      /* 逐条 add，单个失败不影响其它条目；原 addAll 是原子的，
       * 一个 404 就整批失败并被 catch 吞掉，缓存里全是旧条目。
       * v785 P1-5：不再把 35 个 JS/CSS 的「无版本号 + 带 ?v=」各存一份（双份浪费
       * install 期 70 次 fetch）——JS/CSS 只缓存带 ?v= 的 VERSIONED；非 JS/CSS 核心
       * （HTML/图标/manifest）才缓存无版本号。 */
      .then(c => Promise.all(
        CORE.filter(p => !/\.(js|css)$/.test(p)).concat(VERSIONED)
          .map(p => c.add(p).catch(() => {}))
      ))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/* 缓存查找统一忽略 ?v= 指纹。
 * 关键事故：CORE 预缓存的是「无 ?v」的路径（./assets/js/app.js），
 * 而页面请求的是「带 ?v」的（assets/js/app.js?v=106）。caches.match 精确匹配
 * 永远 miss → 每个资源都走网络。20 个同步脚本（含 505KB 的 cn-stocks.js）
 * 在弱网下排队等网络，累积成「下拉后全屏空白 10 秒」。
 * ignoreSearch 让带 ?v 的请求命中预缓存；发版后 CACHE 名变化 + activate
 * 清旧缓存，保证不会读到上一版内容。 */
function matchCache(req) {
  return caches.match(req, { ignoreSearch: true });
}

/* 文档（index.html）网络优先，最多等 NET_TIMEOUT：保证「打开就是最新版」。
 * 超时/失败才回退缓存 —— 网络请求不取消，跑完仍写缓存，下次就新了。 */
function netFirst(req) {
  const cached = matchCache(req).then(hit => hit || caches.match('./index.html'));
  const net = fetch(req).then(res => {
    if (res && res.ok && res.type === 'basic') {
      const cp = res.clone();
      caches.open(CACHE).then(c => c.put(req, cp)).catch(() => {});
    }
    return res;
  });

  return Promise.race([
    net.catch(() => null),
    new Promise(resolve => setTimeout(() => resolve(null), NET_TIMEOUT))
  ]).then(res => {
    if (res) return res;
    /* v392【回滚不生效的真因】超时回退缓存前，先确认缓存里的 index 是不是当前版本。
     * 真实事故：v391 回滚到 v388 逻辑后，手机端仍显示 v390 的「多源合并 / 韩股排在
     * 美股后」。排查：服务器三源（主站/GitHub Pages/jsDelivr）都已是 v391，app.js 也
     * 不含 v389/v390 的新函数 —— 说明**回滚是成功的，问题在本地缓存**：
     * 手机网络到 CF 的 TTFB 常 >4s，netFirst 超时后回退到缓存的 v390 index，
     * 它引用 ?v=390，而旧 SW 缓存里恰好有 ?v=390 的脚本 → 整页 v390 逻辑。
     * 现在：缓存版本戳 != 当前 VER 时**不再当兜底**，宁可等真实网络跑完（慢但正确）；
     * 只有网络彻底失败才退回旧缓存（至少还能打开，不至于白屏）。 */
    return cached.then(hit => {
      if (!hit) return net.catch(() => new Response('', { status: 504 }));
      return hit.clone().text().then(txt => {
        const m = txt.match(/[?&]v=(\d+)/);
        if (m && m[1] !== VER) return net.catch(() => hit);
        return hit;
      }).catch(() => hit);
    });
  });
}

/* 资源（js/css/图标）stale-while-revalidate：有缓存立即返回（0 延迟），
 * 后台静默拉网络并更新缓存。这样整页重载不再逐个资源等网络。 */
function staleWhileRevalidate(req) {
  /* v352：带 ?v= 的静态资源**只认精确缓存键**，绝不再用 ignoreSearch
   * 回退到别的版本。精确命中 → 立即返回并后台更新；未命中 → 走网络拿新文件。
   * 只有网络也失败时才允许忽略版本号取预缓存，保证离线仍可秒开。 */
  const hasVer = new URL(req.url).search.indexOf('v=') >= 0;
  const cached = hasVer ? caches.match(req) : matchCache(req);
  const net = fetch(req).then(res => {
    if (res && res.ok && res.type === 'basic') {
      const cp = res.clone();
      caches.open(CACHE).then(c => c.put(req, cp)).catch(() => {});
    }
    return res;
  }).catch(() => null);
  return cached.then(hit => hit || net.then(res => res
    || matchCache(req)
    || new Response('', { status: 504 })));
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // 外部 API 与行情源一律直连，不缓存
  if (url.origin !== location.origin) return;
  /* 【备用源兼容】主站在域名根，GitHub Pages 备用源挂在项目子路径
   * （/macropulse-mirror/…）。原来一律按绝对路径判断会全部失配：
   * 404 被当静态资源缓存、/breadth/data/ 被 stale 缓存顶一天。
   * 改成相对 SW scope 判断，根部署与子路径部署都成立。 */
  let BASE = '/';
  try { BASE = new URL(self.registration.scope).pathname; } catch (e) {}
  const p = url.pathname.indexOf(BASE) === 0
    ? url.pathname.slice(BASE.length) : url.pathname.replace(/^\//, '');
  // 接口不缓存
  if (p.indexOf('api/') === 0) return;
  /* 原生同源代理必须绕过 SW！
   * APK 壳在 WebViewClient.shouldInterceptRequest 里拦 /__fetch，
   * 但 Service Worker 自己发出的 fetch 不走 WebViewClient ——
   * 一旦 SW 接管这个路径，请求会直接打到真实服务器，拿回 404，
   * 网页侧就以为「原生通道坏了」，好端端的代理被 SW 亲手废掉。
   * （财联社这类源看起来正常，是因为它们的请求从主线程发起，没被 SW 吃。） */
  if (p.indexOf('__fetch') === 0) return;
  /* 同源转发代理 /__proxy 必须绕过 SW！
   * 【真实事故】matchCache 用了 ignoreSearch:true（为了命中带 ?v= 的静态资源），
   * 于是 /__proxy?u=<财联社> 和 /__proxy?u=<格隆汇> 被当成同一个缓存键 ——
   * 第二个源直接拿到第一个源的响应。表现就是：格隆汇解析器读到财联社 JSON、
   * 抛「无有效条目」，源时通时断，标红忽有忽无。
   * 代理响应一律不进缓存，交给网络。 */
  if (p.indexOf('__proxy') === 0) return;
  /* 市场宽度页（/breadth/）：数据 JSON 每天收盘后重写，必须每次直连网络，
   * 不能被 staleWhileRevalidate 用旧缓存顶一天。 */
  if (p.indexOf('breadth/data/') === 0) return;
  /* 赚钱效应子页（/sse/）：数据 JSON 每天更新、且走 GitHub 三源竞速，
   * 必须直连网络（不能被旧缓存顶一天）——这条保留。 */
  if (p.indexOf('sse/data/') === 0) return;
  /* v613【修复断主站时赚钱效应打不开】v265 曾把 /sse/ 整条绕过 SW，
   * 根因是 matchCache ignoreSearch:true 让不同 ?v= 命中同一旧脚本。
   * 该根因在 v352 已修（staleWhileRevalidate 对带 ?v= 的资源改用精确匹配，
   * 见 130-131 行），整条绕过已过时：iframe 用相对路径 ./sse/index.html，
   * 主站挂了就取不到骨架 → 断网时赚钱效应空白。现在只让数据目录绕过，
   * 骨架（index/app.js）走缓存，断主站也能加载，数据仍走 GitHub 竞速。 */
  // sw.js 自身交给浏览器更新机制，别被自己的缓存锁住
  if (p === 'sw.js' || /\/sw\.js$/.test(p)) return;

  /* 文档导航走网络优先（拿新版），其余静态资源走 stale（秒开） */
  const isDoc = req.mode === 'navigate'
    || url.pathname === '/' || url.pathname.endsWith('/')
    || url.pathname.endsWith('/index.html');
  e.respondWith(isDoc ? netFirst(req) : staleWhileRevalidate(req));
});
