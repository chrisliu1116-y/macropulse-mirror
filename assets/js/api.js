/* ============================================================
 * api.js — 行情数据适配层
 * 真实数据源（均开放 CORS，浏览器可直连）：
 *   1) 东财 push2     — 批量快照（一次请求拿全部品种的价格/涨跌幅）
 *   2) 东财 push2his  — K线 / 分时
 *   3) 币安 open API  — BTC/ETH/SOL 分钟级 K 线
 *   4) DexScreener    — 链上池子价格（非交易时段 / CEX-DEX 基差）
 * v284：取不到数时**不再降级为合成的「演示数据」**。假曲线一旦画上去，
 *       就会和顶部的真实报价同时出现（用户 11-12 截图：报价 7634，分时却写着
 *       昨收 3793 的假数字），比空着更误导。现在如实返回 failed + 原因，
 *       由图表显示「取数失败」。
 * ============================================================ */
(function (w) {
  'use strict';

  /* 主站（WorkBuddy）带 server.py，提供 /api/news、/__proxy、/__fetch 三个同源后端通道。
   * GitHub Pages 备用源是纯静态、没有后端，这些路径必然 404。
   * 非主站时直接跳过它们，走浏览器直连 / 第三方中转，别每次都先打一个注定 404 的请求。 */
  const HAS_BACKEND = (typeof location !== 'undefined') && /workbuddy\.host$/.test(location.hostname);

  const U = w.UNIVERSE;

  /* v284【历史接口多宿主】2026-11-12 01:5x 实测（IPv4 直连、带 Referer/UA）：
   *   · push2.eastmoney.com/api/qt/ulist.np/get  → HTTP 200，正常返回 JSON；
   *   · push2his.eastmoney.com/api/qt/stock/trends2/get → TLS 握手成功后
   *     **0 字节直接断开**；同一秒内的同一台机器上两个域名表现完全不同。
   *   连续请求若干次后整站开始回 403（openresty 风控页）。
   *   设备侧的表现正是「顶部报价是真的、点进分时全是假的」——因为报价走 push2，
   *   分时/K线走 push2his，两个域名是两条独立的命。
   * 所以历史接口不再绑死一个域名，按顺序试：
   *   ① push2his（首选）② push2（同款 API 路径）
   *   ③ 同源 /__proxy（服务端取数，换出口 IP 绕开对客户端的限流；file:// 下不可用）
   * 三条都失败才算失败，并把每一步的原因拼起来交给 UI 显示。 */
  const EM_HIS_HOSTS = ['https://push2his.eastmoney.com', 'https://push2.eastmoney.com'];
  const EM_KLINE_PATH = '/api/qt/stock/kline/get';
  const EM_TREND_PATH = '/api/qt/stock/trends2/get';
  const EM_LIST = 'https://push2.eastmoney.com/api/qt/ulist.np/get';
  const EM_GET = 'https://push2.eastmoney.com/api/qt/stock/get';
  const EM_UT = 'fa5fd1943c7b386f172d6893dbfba10b';
  /* v338【东财静默开关】家里宽带 IP 仍在冷却期，用户要求日常看盘对东财零请求，
   * 让 IP 彻底静默解封。置 true 后所有东财请求在发网络之前直接失败（不产生
   * 任何 TCP/TLS 连接），自动走腾讯/新浪/Yahoo/CNBC/币安兜底；需要恢复东财时改成 false。
   *
   * v353（2026-11-15 13:3x）：换 IPv4 后端点复测全部放行 —— 浏览器/WebView 口径
   * stock/get、ulist.np/get、trends2/get、kline/get、searchapi、clist 全部 HTTP 200，
   * 故改回 false，并按 emFirstKey() 白名单把东财实时品种接回第一优先。
   * 回滚只需把本行改回 true（其余优先逻辑会自动短路，零东财请求）。 */
  const EM_QUIET = false;
  /* 【红线加固 v727 · 2026-12-11 事故固化】非浏览器环境（Node/测试脚本加载本文件）
   * 禁止一切东财直连。历史事故：取证脚本在 Node vm 加载 api.js，location 未定义
   * → proxyFetch 网关分支跳过 → getJSON 直连 push2his/push2.eastmoney.com，
   * 本机出口 IP 暴露（东财对此类接口为接口级+出口 IP 级封禁，见 v366）。
   * APP 壳(file:)与浏览器(https:)不受影响——产品功能照常；只有纯 Node 环境
   * 加载本文件时，东财请求一律拒绝（测试请走 em_safe_run.py 或 mock）。 */
  function emDirectBlocked(url) {
    if (typeof location !== 'undefined') return false;          // 浏览器/壳：放行
    return /eastmoney\.com/.test(String(url || ''));            // 纯 Node + 东财 URL：拦
  }
  const BN_BASE = 'https://api.binance.com/api/v3';

  /* 币安系多域名：主站在国内网络经常 DNS 污染 / 连接重置，
   * data-api.binance.vision 是官方给公开行情用的只读域名，通常能通。 */
  const BN_HOSTS = [
    'https://api.binance.com/api/v3',
    'https://api-gcp.binance.com/api/v3',   /* v312：官方高可用镜像（实测 200） */
    'https://data-api.binance.vision/api/v3',
    'https://api1.binance.com/api/v3',
    'https://api2.binance.com/api/v3',
    'https://api3.binance.com/api/v3',
    'https://api4.binance.com/api/v3',
  ];
  let bnHost = 0;
  const DEX_BASE = 'https://api.dexscreener.com/latest/dex';

  const cache = new Map();
  const status = { em: 'unknown', emHis: 'unknown', binance: 'unknown', dex: 'unknown', ext: 'unknown', hl: 'unknown', cboe: 'unknown', lastErr: '', lastOk: 0, emHistFails: 0, emHistCool: 0 };

  /* ---------------- 基础工具 ---------------- */

  /* v753【P0f Intl 实例缓存】Intl.DateTimeFormat 构造极耗主线程（每品种分时/竞速校验
   * 都会 new），这里按时区+locale+选项串缓存，禁止重复构造（session.js 已有 fmtCache，
   * 此处补 api.js 侧散落的 5 处）。 */
  const _intlFmtCache = {};
  function fmtOf(locale, tz, opts) {
    const key = locale + '|' + (tz || '') + '|' + JSON.stringify(opts || {});
    let f = _intlFmtCache[key];
    if (!f) {
      f = _intlFmtCache[key] = new Intl.DateTimeFormat(locale,
        Object.assign({ timeZone: tz }, opts || {}));
    }
    return f;
  }

  /* v301【代理双通道】线上静态托管没有 server.py，同源 /__proxy 恒 404；
   * 这里统一封装：先试同源，失败再试 Cloudflare Worker 的 /__proxy。
   * Worker 已加同路由（白名单放行行情源），两条路任一可用即可。 */
  const WORKER_BASE = 'https://macropulse-edge.mp-7962af18.workers.dev';
  /* v303【Worker 熔断】workers.dev 在国内被网络封锁，实测连接超时 12s。
   * 若每次请求都去等它，手机端每个数据请求白卡 12 秒 —— 这是比数据缺失更糟的体验。
   * 策略：① 只用 1500ms 超时探测；② 探测失败后全局熔断，本次会话不再尝试；
   * ③ 熔断后所有代理请求只走同源（同源 404 就直接失败，由调用方切腾讯/新浪直连）。 */
  let _workerDead = false;
  function _workerTry(q) {
    if (_workerDead) return Promise.reject(new Error('worker circuit open'));
    return new Promise((resolve, reject) => {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = setTimeout(() => {
        if (ctrl) { try { ctrl.abort(); } catch (e) {} }
        _workerDead = true;                 // 一旦超时，本次会话永久跳过
        reject(new Error('worker timeout'));
      }, 1500);
      fetch(WORKER_BASE + '/__proxy?u=' + q, ctrl ? { cache: 'no-store', signal: ctrl.signal } : { cache: 'no-store' })
        .then(r => { clearTimeout(timer); if (r.ok) return resolve(r); _workerDead = true; reject(new Error('worker HTTP ' + r.status)); })
        .catch(e => { clearTimeout(timer); _workerDead = true; reject(e); });
    });
  }
  /* v743 诊断：记录每次取数通道/耗时/状态，供壳内诊断条真机定位「A股 WiFi 拿不到」 */
  w.__mpDiagFetch = {
    list: [],
    push(o) { this.list.push(o); if (this.list.length > 60) this.list.shift(); },
    lastA() {
      for (let i = this.list.length - 1; i >= 0; i--) {
        const x = this.list[i];
        if (/AX|gtimg|ifzq|sh000001|sz399|hs300|kc50|cyb/i.test(x.url || '')) return x;
      }
      return null;
    }
  };

  /* v748：同源 /__proxy 存活状态跟踪——冷启动时 server.py 可能 >5~9s 才醒，
   * 首轮批量取数全失败并进退避冷却；server.py 唤醒后同源恢复成功的第一次，
   * 广播 mp_proxy_recovered，让缩略图队列清冷却全量补拉（否则失败品种
   * 要等 12s~120s 退避才重试，用户看到的就是「一批品种一直黑」）。 */
  w.__mpProxyState = { down: false };
  async function proxyFetch(target, opts) {
    const q = encodeURIComponent(target);
    const o = Object.assign({ cache: 'no-store' }, opts || {});
    let firstErr = null;
    try {
      const r = await fetch('/__proxy?u=' + q, o);
      if (r.ok) {
        if (w.__mpProxyState.down) {
          w.__mpProxyState.down = false;
          try { w.dispatchEvent(new Event('mp_proxy_recovered')); } catch (e) {}
        }
        return r;
      }
      w.__mpProxyState.down = true;
      firstErr = new Error('same-origin HTTP ' + r.status);
    } catch (e) { w.__mpProxyState.down = true; firstErr = e; }
    /* v573【Pages 网关代理·国内可达】workers.dev 被污染（v303：12s 超时+熔断），
     * 同源又是静态 404 —— 无 CORS 头的源（韩股盘后分时 Naver fchart 实测无 ACAO）
     * 在国内两条路全断。pages.dev 与卡片接口同域名、国内可达，这里插一条：
     * 同源 → pages /__px → worker。韩股盘后分时"暂未取到"即由此修复。 */
    try {
      const r2 = await fetch('https://macropulse-api.pages.dev/__px?u=' + q, o);
      if (r2.ok) return r2;
      if (!firstErr) firstErr = new Error('pages px HTTP ' + r2.status);
    } catch (e3) { if (!firstErr) firstErr = e3; }
    try {
      return await _workerTry(q);
    } catch (e2) {
      throw firstErr || e2;
    }
  }

  async function getJSON(url, ttl, tag) {
    if (emDirectBlocked(url)) throw new Error('em direct blocked (non-browser env, red line)');
    if (EM_QUIET && /eastmoney\.com/.test(String(url))) throw new Error('em quiet (IP cooldown)');
    const hit = cache.get(url);
    const now = Date.now();
    if (hit && now - hit.t < ttl) return hit.d;
    const ctrl = new AbortController();
    /* v379：腾讯分时（tag='tx'）正常 ~200ms，9s 等待太长 → 3.5s；其余源维持 9s */
    /* v747：撤销 v743/v745 壳内 /__proxy 优先——真机实证壳内直连 gtimg 64ms
     * HTTP200、同源 /__proxy 反而 9001ms 超时。壳内与浏览器一致：直连优先，
     * 失败再走 proxyText/proxyFetch 代理链。 */
    const timer = setTimeout(() => ctrl.abort(), tag === 'tx' ? 5000 : 9000);  /* v384: 3.5s→5s 弱网容错 */
    /* v820：_t1 提到 try 外（catch 里引用它时不再抛 ReferenceError: _t1 is not defined） */
    const _t1 = Date.now();
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store',
        headers: { 'User-Agent': (w.navigator && w.navigator.userAgent) || 'Mozilla/5.0' } });
      if (!res.ok) { w.__mpDiagFetch.push({ url, ch: 'direct', ms: Date.now() - _t1, ok: false, code: res.status }); throw new Error('HTTP ' + res.status); }
      const d = await res.json();
      cache.set(url, { t: now, d });
      if (cache.size > 400) { // 批量报价的 URL 带时间戳，避免缓存无限膨胀
        /* v820：淘汰 URL 缓存时跳过 q: 报价缓存（否则 cachedQuote 被误删 → 矩阵退化成较开盘） */
        let i = 0;
        for (const k of Array.from(cache.keys())) {
          if (typeof k === 'string' && k.indexOf('q:') === 0) continue;
          cache.delete(k);
          if (++i > 120) break;
        }
      }
      if (tag) status[tag] = 'ok';
      status.lastOk = now;
      w.__mpDiagFetch.push({ url, ch: 'direct', ms: Date.now() - _t1, ok: true, code: res.status });
      return d;
    } catch (e) {
      w.__mpDiagFetch.push({ url, ch: 'direct', ms: Date.now() - (_t1 || 0), ok: false, err: String((e && e.message) || e) });
      if (tag) status[tag] = 'fail';
      status.lastErr = (e && e.message) || 'network';
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 东财「历史类」接口（K线 / 分时）统一入口：多宿主 + 同源代理兜底。
   *  路径参数里已经带好 query string。全部失败时抛出集合后的原因。 */
  /* v367【东财历史接口全局限速】实测（2026-11-15 22:2x，playwright 拦截统计）：
   * 打开 H5 后 45 秒内发出 **135 个东财请求，同一秒 103 个**（86 次 trends2 +
   * 42 次 kline）——首屏几十个品种的缩略图分时 + 日K 瞬间并发打出去。
   * 东财对这种爆发直接判定为「采集客户端」并打标限流，这才是用户
   * 「换 IP 后什么都没做又被封」的真因：换任何出口，打开一次 APP 就再爆发一次。
   * 这里做全局串行限速：任意两次东财历史请求间隔 ≥280ms（峰值 ≤3.6 req/s），
   * 86 个缩略图摊到约 20 秒逐个出现（观感等同懒加载），换取不再被大规模打标。 */
  const EM_HIST_GAP = 0;   // v370：用户要求恢复原并发，闸门仅保留结构（0=不节流）
  let _emHistChain = Promise.resolve();
  /* v369：所有东财历史请求（api 前台/后台 + volprofile 筹码分布）共用同一个
   * 闸门时间戳，避免多个独立队列各自计时、叠加出 50+/s 的峰值。 */
  const _EM_GATE = (w.__mpEmGate = w.__mpEmGate || { t: 0 });
  /* 供 volprofile.js 复用同一把锁 */
  w.__mpEmGateWait = () => _emWaitGapRef();
  /* v368【两级优先级】v367 的全局串行有个副作用：用户点开详情页要排在
   * 首屏 86 个缩略图预热后面（最坏 24 秒才出图）—— 比封 IP 更难用。
   * 现在分两级：后台（缩略图 / 异动预热，用 bgBegin/bgEnd 标记）走串行队列，
   * 前台（用户主动点开的详情页分时/日K）直接插队，只保证全局最小间隔 280ms。 */
  let _bgDepth = 0;
  function bgBegin() { _bgDepth++; }
  function bgEnd() { _bgDepth = Math.max(0, _bgDepth - 1); }
  function isBg() { return _bgDepth > 0; }
  /* v369：互斥锁版闸门。之前多个前台请求同时读同一个 GATE.t → 等完一起发，
   * 实测峰值仍 33/s。改成排队取锁：同一时刻只有一个请求在等/发，
   * 前台仍只等「当前这一个槽位」，不会被后台 80 个预热堵住。 */
  let _gateLock = Promise.resolve();
  async function _emWaitGap() {
    let release;
    const mine = new Promise(r => { release = r; });
    const prev = _gateLock;
    _gateLock = mine;
    await prev;
    try {
      const wait = _EM_GATE.t + EM_HIST_GAP - Date.now();
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
      _EM_GATE.t = Date.now();
    } finally { release(); }
  }
  function _emWaitGapRef() { return _emWaitGap(); }
  function emHistSlot(bg) {
    if (!bg) return _emWaitGap();          // 前台：插队，不等后台长队
    const p = _emHistChain.then(_emWaitGap, _emWaitGap);
    _emHistChain = p.catch(() => {});
    return p;
  }

  /* v382：firstSuccess —— 多个源并行竞速、取第一个成功者（Promise.any 的
   * 手写等价物，兼容旧 Android WebView；全部失败才 reject）。 */
  function _firstSuccess(ps) {
    return new Promise((resolve, reject) => {
      let pend = ps.length, done = false;
      if (!pend) { reject(new Error('no racer')); return; }
      ps.forEach(p => Promise.resolve(p).then(
        v => { if (!done) { done = true; resolve(v); } },
        () => { if (--pend === 0 && !done) reject(new Error('all fail')); }
      ));
    });
  }

  async function emHistJSON(pathQuery, ttl, bgOpt) {
    if (EM_QUIET) throw new Error('em quiet (IP cooldown)');
    /* v366【历史接口失败熔断】2026-11-15 22:1x 实测（本机宽带出口）：
     * 东财对 clist / trends2 / kline 三类「批量取数」接口直接 RemoteDisconnected
     * （~110ms 主动掐 TCP），而同一台 push2 上的单票快照 stock/get 仍 200 ——
     * 是**接口级 + 出口 IP 级**封禁，不是网络故障、也不是整站封 IP。
     * 被限期间每点一次 K 线 / 分时都要打 2 个 host + 1 次代理 = 3 个无效请求，
     * 既拖慢兜底也让风控更难解除。连续 3 次全挂 → 冷却 6 分钟，期间直接抛错，
     * 调用方立刻落腾讯 / Yahoo；任一成功即清零重置。 */
    if (status.emHistCool > Date.now()) {
      status.emHis = 'cooldown';
      throw new Error('em history cooldown '
        + Math.ceil((status.emHistCool - Date.now()) / 1000) + 's (IP 限流，稍后自动重试)');
    }
    const errs = [];
    /* v793：后台标记支持显式参数（opts.bg）——不再依赖全局 _bgDepth 竞态 */
    const _bg = (bgOpt != null) ? !!bgOpt : isBg();
    for (const host of EM_HIS_HOSTS) {
      await emHistSlot(_bg);       // v367 全局限速；v368 前台插队、后台排队
      try {
        const d = await getJSON(host + pathQuery, ttl);
        status.emHis = 'ok';
        status.emHistFails = 0; status.emHistCool = 0;
        return d;
      } catch (e) {
        errs.push(host.replace(/^https:\/\//, '').replace(/\.eastmoney\.com$/, '')
          + ':' + ((e && e.message) || 'net'));
      }
    }
    /* 直连两个域名都挂 → 让服务端再试一次（出口 IP 不同，能绕开对客户端的限流） */
    if (typeof location !== 'undefined' && location.protocol !== 'file:') {
      await emHistSlot(_bg);
      try {
        const r = await proxyFetch(EM_HIS_HOSTS[0] + pathQuery);
        if (r.ok) {
          const d = await r.json();
          if (d && d.data) {
            status.emHis = 'ok-proxy';
            status.emHistFails = 0; status.emHistCool = 0;
            return d;
          }
          errs.push('proxy:empty');
        } else {
          errs.push('proxy:HTTP ' + r.status);
        }
      } catch (e) {
        errs.push('proxy:' + ((e && e.message) || 'net'));
      }
    }
    status.emHis = 'fail';
    status.emHistFails = (status.emHistFails || 0) + 1;
    if (status.emHistFails >= 3) {
      status.emHistCool = Date.now() + 15 * 60e3;  /* v379: 6min→15min（与 CF 兜底轮一致） */
      status.emHistFails = 0;
    }
    const msg = errs.join(' / ') || 'em history fail';
    status.lastErr = msg;
    throw new Error(msg);
  }

  // '2026-11-03 09:30' → unix seconds（按 UTC 分量对齐，使坐标轴直接显示北京时间）
  function tMin(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(s);
    if (!m) return null;
    return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000;
  }
  /* v597【盘中陈旧数据识别】市场处于盘中(reg/regular/pre/post)时，若序列末点的
   * 交易所当地日期 ≠ 今天，说明源给的是上一交易日整场（东财 trends2 在开盘
   * 窗口期常如此：昨天满场 240/390 根远超竞速门槛，旧代码直接放行冒充实时）。
   * 抽成公共函数供：①美股指数东财分支(stale 时不 return，落 CNBC 实时兜底)
   * ②intraday 出口总防线(stale 时标 failed→缓存)。收盘时段返回 false（显示
   * 上一交易日本就正确）；24h 品种当地日期恒今天，天然不受影响。 */
  function isStaleSessionPts(key, a, pts) {
    try {
      const _st = (w.Session && w.Session.state) ? w.Session.state(key) : null;
      /* v654【盘前/盘后应显示上一场完整分时】v596 把 pre/post 也算「盘中」，
       * 导致盘前拿到昨天的完整 391 根时被判 stale(prev day) → failed →
       * 缩略图落旧缓存、只画一小段（12-04 18:25 用户截图：标普/纳指/SK海力士/
       * 台积电全都中招）。盘前/盘后允许「上一交易日整场」，但绝不接受未来日期
       * （CNBC 源实测盘前会吐 12-05 01:00 的错位短序列 82 根 → 缩略图只画一小段）。
       * regular（真正在交易）仍要求末点=今天（v596 原本要修的场景不变）。 */
      /* v788【中债现券按 cn 场次】CN10Y/CN30Y 挂在 rate 组（美债 23h 场次），
       * 中债实际是 A 股白天场：夜/收盘后美债场次仍判 regular → 昨日整场被
       * 当「盘中陈旧」误拦。改按 A 股 cn 场次判决：收盘放行上一交易日，
       * 盘中仍要求今天（CN30Y 换源另案，本轮只修判定口径）。 */
      const _isCnBond = !!(a && (a.cnbc === 'CN10Y' || a.cnbc === 'CN30Y'));
      let _ph;
      if (_isCnBond) {
        try { _ph = (w.Session && w.Session.judge) ? ((w.Session.judge('cn', new Date()) || {}).phase) : ''; }
        catch (eCb) { _ph = ''; }
      } else {
        _ph = _st && _st.phase;
      }
      /* v656：用 dayEnded 区分「真收盘」与「午休」——午休 phase 也是 closed，
       * 但本场未结束，必须要求末点是今天（否则昨天数据冒充午休进度）。 */
      let _ended = false;
      try { _ended = _isCnBond ? (_ph === 'closed') : ((w.Session && w.Session.dayEnded) ? !!w.Session.dayEnded(key) : false); } catch (eD) {}
      const _inPlay = (_ph === 'reg' || _ph === 'regular' || _ph === 'pre' || _ph === 'post') || !_ended;
      if (!_inPlay || !a || !pts || pts.length < 2) return false;
      const _type = _isCnBond ? 'cn' : (a.sess || (U.GROUPS[a.grp] && U.GROUPS[a.grp].session) || 'cn');
      const _cfg = (w.Session && w.Session.SESSIONS) ? w.Session.SESSIONS[_type] : null;
      /* v749【24×5 连续品种休市降闸】外汇(fx)/商品(cmdty)/美债(rate)/VIX 的
       * dayEnded 恒为 false（无「交易日结束」概念），周末/结算暂停时 phase=closed、
       * 源只给上一交易日完整序列 —— 旧逻辑被 !_ended 逼成「在玩」，末点日期
       * ≠今天 → 判 stale(prev day) → 详情/缩略图黑屏（黄金/外汇/美债实测）。
       * 修：连续品种只要不是真正交易(regular)，休市/周末就放行上一交易日数据。 */
      if (_cfg && (_cfg.weekly || _cfg.cme || _cfg.vix24 || _cfg.always)) {
        if (_ph !== 'regular' && _ph !== 'reg') return false;
      }
      const _tz = (_cfg && _cfg.tz) || 'America/New_York';
      const _fmt = fmtOf('en-CA', _tz, { year: 'numeric', month: '2-digit', day: '2-digit' });
      const _today = _fmt.format(new Date());
      /* 【v713 reg段当日性】用户 12-10 00:17 截图（v712）：美股盘中，NVDA/MU/ASML/
       * AMD/TSM/SKHY/ANT 等缩列图全部"铺满"（冷门票正常短曲线）。根因=源在盘中
       * 返回「昨日 reg 整场(391根) + 今日盘前段」：总末点=今天（盘前）→ v596 只查
       * 总末点 → 漏网通过 → loadMkSpark 的 reg 过滤后 pts=昨日整场 391 根
       * ≈ fullN=390 → 铺满。v654 放开 pre/post 允许上一场，混串数据恰好穿过两道闸。
       * 修：盘中(regular/午休)时 **reg 段末点**也必须=今天（无 seg 标记的源退化
       * 回总末点检查，行为不变）。pre/post 时段仍允许上一场（v654 设计不变）。 */
      const _regPts = pts.filter(function (p) { return p && p.seg === 'reg'; });
      /* 盘中(regular/午休)：reg 段末点必须=今天（v713 混串防线，见上注释）；
       *   无 seg 标记或 reg<4 根时退回总末点（行为与 v596 一致）。
       * pre/post：沿用**总末点**（v654 允许上一场整场+今日延展段；周一盘前
       *   reg=周五整场，若用 reg 末点会把正常盘前误拒 3 天）。 */
      if (_ph === 'regular' || _ph === 'reg' || !_ended) {
        const _chkPts = (_regPts.length > 3) ? _regPts : pts;
        const _lastReg = _chkPts[_chkPts.length - 1].time;
        if (!(_lastReg > 0)) return false;
        const _lastRegDay = _fmt.format(new Date(_lastReg * 1000 - 8 * 3600e3));
        return _lastRegDay !== _today;   // 盘中/午休必须今天
      }
      /* 盘前/盘后：今天或昨天都可（显示上一场），未来日期一律判 stale */
      const _last = pts[pts.length - 1].time;
      if (!(_last > 0)) return false;
      const _lastDay = _fmt.format(new Date(_last * 1000 - 8 * 3600e3));
      const _todayMs = Date.parse(_today + 'T00:00:00Z');
      const _lastMs = Date.parse(_lastDay + 'T00:00:00Z');
      if (_lastMs > _todayMs) return true;      // 未来 → 拒绝
      /* v791【盘前/盘后容差收紧为上一交易日】旧口径「超过前天才拒」把 SPX 12-15
       * （距周四 12-17 正好 2 天）放进来。收紧：周一允许上周五（3 天），其余仅 1 天；
       * 节假日顺延的罕见情形（节后首日盘前若被拒）按 v654 落上一场整场，不会黑屏。 */
      return (_todayMs - _lastMs) > staleAllowMs(_today);
    } catch (e) { return false; }
  }
  /* v791：盘前/盘后 stale 容差（毫秒）——周一允许上周五（3 天），其余 1 天。 */
  function staleAllowMs(todayDayStr) {
    const dow = new Date(String(todayDayStr) + 'T00:00:00Z').getUTCDay();   // 0=周日 … 1=周一
    return (dow === 1) ? 3 * 86400000 : 86400000;
  }
  /* v820【盘中末根年龄闸】isStaleSessionPts 只比「日期」，拦不住「今天但截断」的序列
   * （实测 SPX 周一盘中 emTrend/分钟只到 09:48，日期=今天却被当新鲜）。
   * 规则：常规交易时段(regular/reg) 若末根时刻距当前 > max(5min, 步长×2) 判陈旧。
   * 时间戳兼容两套口径：东财「北京墙钟当 UTC」(+8h) 与 CNBC/Yahoo 真 UTC，
   * 取离当前更近的候选，避免把真 UTC 再减 8h 误判。 */
  /* v823【P0-A 口径修正】「取离当前更近」是错的：墙钟口径 raw(=真UTC+8h) 对真实年龄
   * 4h–8h 的末根落在「未来」，|raw-now| 更小却被选中 → 年龄为负截 0 → 休市品种整夜
   * 「刚成交」（周一 16:00 ET 收盘 20:00 ET 起 ageMin 恒 0，费半误报警实锤）。
   * 正确规则 = 取「不晚于当前」的候选（最多放 120 秒时钟漂移容差）：
   * ① 两者都 ≤ now+120 → 取较大者（更接近当前的真实过去时刻）；
   * ② 仅 skew ≤ now+120 → 取 skew（raw 在未来，必为墙钟口径）；
   * ③ 仅 raw ≤ now+120（真 UTC 超前源）→ 取 raw；
   * ④ 都超前（时钟回拨）→ 取较小者兜底。 */
  function _pastEpochSec(t, nowSec) {
    const a = t, b = t - 8 * 3600;
    const pa = a <= nowSec + 120, pb = b <= nowSec + 120;
    if (pa && pb) return Math.max(a, b);
    if (pb) return b;
    if (pa) return a;
    return Math.min(a, b);
  }
  function isStaleByAgePts(key, a, pts) {
    try {
      const st = (w.Session && w.Session.state) ? w.Session.state(key) : null;
      const ph = st && st.phase;
      if (ph !== 'regular' && ph !== 'reg') return false;
      if (!pts || pts.length < 2) return false;
      const nowSec = Date.now() / 1000;
      const lastE = _pastEpochSec(pts[pts.length - 1].time, nowSec);
      const diffs = [];
      for (let i = pts.length - 1; i > Math.max(1, pts.length - 16); i--) {
        const d = Math.round(pts[i].time - pts[i - 1].time);
        if (d >= 30 && d <= 3600) diffs.push(d);
      }
      diffs.sort((x, y) => x - y);
      const step = diffs.length ? diffs[Math.floor(diffs.length / 2)] : 60;
      return (nowSec - lastE) > Math.max(300, step * 2);
    } catch (e) { return false; }
  }
  function tDay(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (!m) return null;
    return Date.UTC(+m[1], +m[2] - 1, +m[3]) / 1000;
  }

  /** 日线 → 周/月线。CBOE 只吐日线，周K月K在客户端聚合，不再打接口。 */
  /* v332：直达源（新浪期货/腾讯/新浪外汇/CNBC/期权）只给日线，之前无论点
   * 日K/周K/月K 都原样返回 —— 用户看到的周K月K其实是日线（外汇实测完全一致）。
   * 统一按请求周期在客户端聚合，保证三类周期各有其形。 */
  function toMode(pts, mode, m) {
    const arr = (mode === 'd') ? pts : aggregate(pts, mode);
    return arr.slice(-(m || 260));
  }

  /* v579【长历史补全不得吞掉主源当日K】
   * SOX/PLTR 这类东财日K很短（SOX 89 根），原逻辑用 Nasdaq/Yahoo 的 8000+ 根
   * **整段替换**，而 Nasdaq historical 最新只到上一交易日 → 用户看到的最后一根
   * 是昨天（截图 11/23 收 9588.05），东财 APP 的 11/24 当日K被吃掉了。
   * 正确语义：长历史只负责补「主源没有的旧段」，重叠/更新的周期一律以主源为准。 */
  function klineSeriesKey(p, mode) {
    const ms = p.time * 1000;
    const d = new Date(ms);
    if (mode === 'm') return d.getUTCFullYear() + '-' + (d.getUTCMonth() + 1);
    if (mode === 'w') {
      const wd = (d.getUTCDay() + 6) % 7;   // 周一=0
      return new Date(ms - wd * 86400000).toISOString().slice(0, 10);
    }
    return d.toISOString().slice(0, 10);
  }
  function mergeKlineHistory(primary, longHist, mode) {
    const map = new Map();
    for (const p of (longHist || [])) map.set(klineSeriesKey(p, mode), p);
    for (const p of (primary || [])) map.set(klineSeriesKey(p, mode), p);  // 主源最新值覆盖长历史
    return Array.from(map.values()).sort((a, b) => a.time - b.time);
  }

  function aggregate(pts, mode) {
    const out = [];
    let cur = null, curKey = '';
    for (const p of pts) {
      const ms = p.time * 1000;
      const dt = new Date(ms);
      let key;
      if (mode === 'm') {
        key = dt.getUTCFullYear() + '-' + (dt.getUTCMonth() + 1);
      } else {
        const wd = (dt.getUTCDay() + 6) % 7;             // 周一 = 0
        const mon = new Date(ms - wd * 86400000);
        key = mon.getUTCFullYear() + '-' + (mon.getUTCMonth() + 1) + '-' + mon.getUTCDate();
      }
      if (key !== curKey) {
        if (cur) out.push(cur);
        cur = { time: p.time, open: p.open, high: p.high, low: p.low, close: p.close, volume: p.volume || 0 };
        curKey = key;
      } else {
        cur.high = Math.max(cur.high, p.high);
        cur.low = Math.min(cur.low, p.low);
        cur.close = p.close;
        cur.volume = (cur.volume || 0) + (p.volume || 0);
      }
    }
    if (cur) out.push(cur);
    return out;
  }

  /* ---------------- 失败的统一返回形状 ----------------
   * v284：原来这里有一条 synth()（随机游走 + base 3600 之类），任何品种取数失败
   * 都会画出一条「长得像行情」的假曲线，图例只挂一个 8px 的「演示数据」小字。
   * 用户 11-12 的截图就是三种品种（标普/KOSPI/SK海力士）同时命中它：
   * 假昨收 3793.71 / 3806.28 / 3702.95 全落在 3600–3900（正是上证的量级），
   * 而顶部报价是真实的 —— 两套数字差一倍。
   * 现在**不再合成**，统一返回 failed + 原因，让界面直接说「取数失败」。 */
  function failedRes(reason) {
    return { points: [], preClose: 0, synthetic: false, failed: true, error: String(reason || 'net') };
  }

  /* v286【行情可信白名单 / API 出口硬闸】--------------------------------------
   * 11-12 事故复盘：intradayRaw 的 catch(e) 无条件调用 synth() 生成随机游走，
   * 上游 push2his 一挂就把 240 个假点当成真分时画出去（假昨收 3793.71…）。
   * 现在除删除 synth() 外，再加一道出口校验：只有「未失败 + 非合成 + src 属于
   * 下列真实数据源」的序列才允许离开 API 层。所有调用方（charts.render、
   * app.js 的缩略图 loadMkSpark、quote、雷达）都只能拿到真数据或 failedRes。
   * 这样即便将来有人误加一条无源 / 合成的返回，也会在这里被改写成空 failed。
   * 与 charts.js 的 SRC_NAME 白名单保持一致。 */
  const REAL_SOURCES = Object.freeze([
    'em', 'tencent', 'sina', 'cboe', 'cnbc', 'yahoo', 'binance',
    'nasdaq', 'naver', 'mixed', 'tx', 'tv', 'jp-pts', 'twse',
    /* v310：财政部官方日频收益率 / 新浪 ETF 期权 / CBOE 期权链 */
    /* v398：cache=分时本地缓存兜底（实时源全挂时用，图例明确显示「缓存」不冒充实时） */
    'treasury', 'sinaopt', 'cboeopt', 'okx', 'ths', 'cache',
    /* v774：终极兜底三源（所有现有源全挂时才触发；kzg=kzgbubble聚合、coingecko、frankfurter） */
    'kzg', 'coingecko', 'frankfurter'
  ]);
  function trusted(res) {
    if (!res || res.failed || res.synthetic) return false;
    if (!res.points || !res.points.length) return false;
    return REAL_SOURCES.indexOf(res.src) >= 0;
  }
  function finalize(res, reason) {
    return trusted(res) ? res : failedRes((res && res.error) || reason || 'untrusted series');
  }

  /* ---------------- 东财封装 ---------------- */

  async function emKline(secid, klt, lmt, fqt) {
    const q = `${EM_KLINE_PATH}?secid=${encodeURIComponent(secid)}&fields1=f1,f2,f3,f4,f5,f6`
      + `&fields2=f51,f52,f53,f54,f55,f56,f57&klt=${klt}&fqt=${fqt === 0 ? 0 : 1}&end=20500101&lmt=${lmt}`;
    let d = await emHistJSON(q, 30000);
    let rows = (d && d.data && d.data.klines) || [];
    /* v603【em kline empty 真因修复】东财对部分出口 IP 的 kline 接口回
     * `200 + data.klines=[]`（空包）——emHistJSON 视 200 为成功、直接 return，
     * 不会再走它内部的代理兜底；空包到本函数才被发现，代理通道已没机会重试。
     * 实测 pages 网关（macropulse-api.pages.dev/__px，出口 IP 不同）能拿到
     * 2.H30184 完整 3251 根日K。这里空包时主动走一次 proxyFetch 重取真实数据，
     * 仍无数据才抛错——全程不合成，守住「宁缺勿假」。 */
    if (!rows.length && typeof location !== 'undefined' && location.protocol !== 'file:') {
      try {
        const r = await proxyFetch(EM_HIS_HOSTS[0] + q);
        if (r.ok) {
          const pd = await r.json();
          const pr = (pd && pd.data && pd.data.klines) || [];
          if (pr.length) { rows = pr; status.emHis = 'ok-proxy-kline'; }
        }
      } catch (eP) { /* 代理也失败 → 照旧抛空包错误 */ }
    }
    /* 空包也必须当失败抛出：以前这里返回 []，上层再兜底到合成曲线，
     * 结果「接口回了 200 但没有 klines」= 一张假 K 线。 */
    if (!rows.length) throw new Error('em kline empty');
    return rows.map(r => {
      const p = r.split(',');
      return {
        time: klt === 1 || klt === 5 || klt === 15 || klt === 30 || klt === 60 ? tMin(p[0]) : tDay(p[0]),
        open: +p[1], close: +p[2], high: +p[3], low: +p[4],
        volume: +p[5] || 0,
        /* v169：f57 = 成交额（本币）。实测 94 个品种里 64 个有真实值；
         * 指数/汇率/美债/台日韩本地个股为 0，副图会自动退回成交量。 */
        amount: +p[6] || 0
      };
    }).filter(x => x.time && isFinite(x.close));
  }

  // 前复权在「高分红 + 长历史」时会算出负数价格（东财的已知副作用），
  // 一旦发现就改用不复权（fqt=0），宁可有个除权缺口也不能出现负价。
  function klineValid(pts) {
    return pts.every(p => p.close > 0 && p.low > 0 && p.high > 0);
  }

  async function emTrend(secid, ndays, bgOpt) {
    /* 【v714 根治·美股盘中缩列图铺满】参数对照实验（2026-12-10 01:57 经 pages 网关实测）：
     *   iscr=0&iscca=0（原写法） → 美股 105.NVDA/MU/AMD 返回「上一交易日整场 391 根」
     *   只 iscr=0 / 只 iscca=0 / 都不带 → 返回「今日盘中」208~209 根
     * 两个参数**同时出现**时东财对美股走另一数据分支，盘中给的是昨日整场 →
     * 被 v596 判 stale(prev day) → 缩列图一直回落旧缓存（昨日整场=铺满），永不好转。
     * 这是「盘中铺满反复修不好」的真正根因，历次修复都在判定/缓存层，没查到请求参数。
     * 去掉 iscca=0：A 股/港股/指数实测无副作用（恒指原参还会被截断成 151 根，去后完整 331 根）。 */
    const q = `${EM_TREND_PATH}?secid=${encodeURIComponent(secid)}&fields1=f1,f2,f3,f4,f5,f6,f7,f8`
      + `&fields2=f51,f52,f53,f54,f55,f56,f57,f58&ndays=${ndays || 1}&iscr=0`;
    const d = await emHistJSON(q, 15000, bgOpt);
    const data = (d && d.data) || {};
    const rows = data.trends || [];
    const pts = rows.map(r => {
      const p = r.split(',');
      return { time: tMin(p[0]), open: +p[1], close: +p[2], high: +p[3], low: +p[4], volume: +p[5] || 0, avg: +p[7] || +p[2] };
    }).filter(x => x.time && isFinite(x.close));
    return { points: pts, preClose: +data.preClose || (pts[0] && pts[0].close) || 0, name: data.name || '' };
  }

  /* ---------------- 外盘商品实时源（新浪分时 + 腾讯报价） ----------------
   * 【为什么非加不可】东财对 CME / ICE 商品是**延时 10 分钟**的源：
   * 实测 WTI / 布伦特 / 白银 / 铜 / 天然气 的分时末点、1 分钟 K 最后一根、
   * 报价 f86 时间戳全都停在同一个时刻，比当前时间早 600 秒。
   * TradingView scanner 对这些合约的 update_mode 同样是 delayed_streaming_600，
   * 所以这是「源」的问题，不是抓取姿势的问题，只能换源。
   *
   * 【实测可用的两个通道】
   *   · 新浪 GlobalFuturesService（jsonp.php）→ 分钟分时，**真实时**
   *     （末点就是当前分钟），响应 Content-Type 是 application/javascript，
   *     不会触发 ORB 拦截，也不校验 Referer；
   *   · 腾讯 qt.gtimg.cn → 报价，真实时，且 Access-Control-Allow-Origin: *，
   *     可以普通 fetch（响应是 GBK，用 TextDecoder 解码）。
   *
   * 【代价】两家都不提供成交量 —— 这几个品种的分时副图会显示「量 --」，
   * 与其混一条延时 10 分钟的柱子，不如老实留空。
   */

  const SINA_FUT = 'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20__CB__=/'
    + 'GlobalFuturesService.getGlobalFuturesMinLine?symbol=';
  const TX_Q = 'https://qt.gtimg.cn/q=';
  let sinaSeq = 0;
  const sinaCache = new Map();
  const txCache = new Map();

  /** JSONP：新浪这条通道没有 CORS 头，只能挂 <script>。
   *  【关键】新浪的 jsonp.php 不是「回调函数」形态，而是**变量赋值**：
   *    var __sina_cb_1=({"minLine_1d":[...]});
   *  所以不能挂一个函数等它调用（会被赋值直接覆盖掉，回调永远不触发），
   *  必须在 onload 之后去读同名全局变量。回调名带自增序号避免并发覆盖。 */
  function sinaJSONP(url, timeout) {
    return new Promise((resolve, reject) => {
      const g = '__sina_cb_' + (++sinaSeq);
      const s = document.createElement('script');
      let done = false;
      const fin = (err) => {
        if (done) return;
        done = true;
        const got = window[g];
        try { delete window[g]; } catch (e) { /* var 声明的全局属性删不掉 */ }
        window[g] = undefined;
        if (s.parentNode) s.parentNode.removeChild(s);
        if (err) reject(err);
        else if (!got) reject(new Error('sina empty'));
        else resolve(got);
      };
      const timer = setTimeout(() => fin(new Error('sina timeout')), timeout || 12000);
      s.charset = 'gbk';
      s.onload = () => { clearTimeout(timer); fin(null); };
      s.onerror = () => { clearTimeout(timer); fin(new Error('sina net')); };
      s.src = url.replace('__CB__', g);
      document.head.appendChild(s);
    });
  }

  /* ---------------- 腾讯分时 / 日K（A股 · 港股） ----------------
   * 2026-11-12 实测（本机；响应带 Access-Control-Allow-Origin: *，浏览器可直连）：
   *   sh000001 / sz399001 / sh000300 → 242 根 09:30–15:00（逐分钟，date=20261111）
   *   sh600519 / sz300750            → 267 根（含集合竞价时段，已按时段过滤）
   *   hkHSI / hkHSTECH / hk00700     → 332 根，末根 16:08/18:31 是收盘快照（已过滤到 16:00）
   *   usINX / usAAPL / kr000660      → **只回 1 个当前 tick**，不能当分时（所以不接）
   * 东财 trends2 整站挂掉时，这是 A股/港股分时唯一可用的浏览器直连源。
   * 解构：`data[code].data.data` = ["0930 3655.66 累计量 累计额", ...]，
   *       量/额是**当日累计**，要按分钟差分；`data[code].qt[4]` 是昨收。
   */
  const TX_MIN = 'https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=';
  const TX_KLINE = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=';
  const txMinCache = new Map();

  /** 由 secid 推导腾讯代码：1.600519→sh600519；0.000001→sz000001；
   *  港股 100.HSI→hkHSI、124.HSTECH→hkHSTECH、116.00700→hk00700；
   *  v291：美股 105/106/107.GM→usGM（实测 usAAPL/usGM 等 27 只全部返回），
   *  指数 100.DJIA→usDJI、100.NDX→usIXIC（实测 52486/25466 与东财同量级，
   *  且 100.NDX＝纳斯达克综合，与腾讯 usIXIC 同口径）。其余返回 null。 */
  function txStockCode(key) {
    const a = U.get(key);
    if (!a || !a.secid) return null;
    const s = String(a.secid);
    if (/^1\.\d{6}$/.test(s)) return 'sh' + s.slice(2);
    if (/^0\.\d{6}$/.test(s)) return 'sz' + s.slice(2);
    if ((/^100\.|^124\.|^116\./.test(s)) && (a.sess === 'hk' || a.grp === 'hkstock')) {
      return 'hk' + s.split('.')[1];
    }
    if (/^(105|106|107)\./.test(s)) return 'us' + s.split('.')[1];
    if (s === '100.DJIA') return 'usDJI';
    if (s === '100.NDX') return 'usIXIC';
    return null;
  }

  /* ================= v309 品类精准主源直达 =================
   * 用户口径：不许「所有品种先撞东财、超时后再串行试别的源」。
   * 本机实测（Chrome UA + Referer，单次低频）：
   *   腾讯 qt/minute/fqkline 200 且 CORS:*；新浪 nf_IF0 / fx_susdcnh 200；
   *   CNBC US2Y 返回 last:"4.867%"；Yahoo 2330.TW 5m/5d 239 点。
   * 这些品类直接打主源，东财只作兜底。 */
  function directKind(a, key) {
    const g = (a && a.grp) || '';
    /* v311：RT_OVERRIDE 里的品种（SPX/HSI/WTI/GOLD/NG/COPPER/A50）必须进入直达分流，
     * 否则 grp 不在映射里会落回 TV / 东财兜底。 */
    const ov0 = key && RT_OVERRIDE[key];
    if (ov0) return ov0.t === 'sinag' ? 'sinag' : ov0.t;
    /* v310：动态注册的期权合约（新浪 CON_OP / CBOE OCC）也要直达主源 */
    if (a && a.src === 'sinaopt') return 'sinaopt';
    if (a && a.src === 'yahoo' && g === 'option') return 'yahoo';
    /* v310：src:yahoo 的指数（IXIC ^IXIC）也要直达实时 Yahoo，不落 TV 延时源 */
    if (g === 'us' && a && a.src === 'yahoo') return 'yahoo';
    if (g === 'cffex' || g === 'bondfut') return 'sinafut';
    if (g === 'fx') return 'sinafx';
    if (g === 'rate') return 'cnbc';
    if (g === 'twstock' || g === 'jpstock' || g === 'krstock' || g === 'glbfut') return 'yahoo';
    if (g === 'cn' || g === 'cnstock' || g === 'hkstock' || g === 'usstock') return 'tencent';
    return null;
  }
  async function sinaFxQuote(key, a) {
    const sym = (a && a.fxSym) || ('fx_s' + String(key).toLowerCase().replace(/^\w+?_?/, ''));
    const map = { USDCNH: 'fx_susdcnh', USDJPY: 'fx_susdjpy', EURUSD: 'fx_seurusd' };
    const code = map[key] || 'fx_s' + String(key).toLowerCase();
    const txt = await proxyText('https://hq.sinajs.cn/list=' + code,
      'https://finance.sina.com.cn/');
    const m = /="([^"]*)"/.exec(String(txt || ''));
    if (!m || !m[1]) return null;
    const f = m[1].split(',');
    const price = +f[1];            // 买价/最新价
    /* v858【外汇涨跌幅恒 0% 根因】新浪外汇报价格式（本机实测 2026-12-31）：
     *   f[1]=最新价  f[3]=昨收  f[8]=现价(恒等于 f[1]，不是昨收)  f[10]=涨跌幅%  f[11]=涨跌额
     * 旧写法 +f[8] || +f[3] 取到的是现价 → prev ≡ price → 涨跌幅恒为 0.00%。
     * 昨收优先取 f[3]；f[3] 缺失时用 f[11] 涨跌额反推 price - f[11]，均无效则 0（P1：pct 走 null→'--'）。 */
    const prev = +f[3] || (f[11] !== '' && isFinite(+f[11]) ? price - (+f[11]) : 0);    // 昨收
    if (!isFinite(price) || price <= 0) return null;
    return { price, prev, src: 'sina' };
  }
  /* v309【外汇日K】Yahoo 的 CNH=X 日线只有 1 根，本机实测新浪
   * NewForexService.getDayKLine?symbol=fx_susdcnh 返回 2014 年至今的日线字符串。 */
  async function sinaFxDaily(key, a, n) {
    const map = { USDCNH: 'fx_susdcnh', USDJPY: 'fx_susdjpy', EURUSD: 'fx_seurusd' };
    const code = map[key] || 'fx_s' + String(key).toLowerCase();
    const url = 'https://vip.stock.finance.sina.com.cn/forex/api/jsonp.php/var%20_=/NewForexService.getDayKLine?symbol=' + code;
    const txt = await proxyText(url, 'https://finance.sina.com.cn/');
    const m = /\("([^"]*)"\)/.exec(String(txt || ''));
    if (!m || !m[1]) return [];
    const out = [];
    m[1].split('|').forEach(seg => {
      const f = seg.split(',');
      if (f.length < 5) return;
      const t = tDay(f[0]);
      const o = +f[1], lo = +f[2], hi = +f[3], c = +f[4];
      if (!t || !(c > 0)) return;
      out.push({ time: t, open: o || c, high: hi || c, low: lo || c, close: c, volume: 0 });
    });
    return out.slice(-(n || 200));
  }

  /* v782：新浪外汇分钟线（NewForexService.getMinKLine），USDCNH/USDJPY/EURUSD
   * 分时兜底源。东财外汇分时（secid 119/133 段）偶回 0 点/超时 → USDCNH 缩略图
   * 缺失（详情有分时、列表无缩略图的根因）。scale=5 五分钟粒度、datalen=240
   * 约 20 小时；d 为北京字面量「YYYY-MM-DD HH:MM:SS」，直接装 UTC 分量（tMin）。
   * 严禁碰东财——本函数只打新浪。 */
  async function sinaFxMin(key, a) {
    const map = { USDCNH: 'fx_susdcnh', USDJPY: 'fx_susdjpy', EURUSD: 'fx_seurusd' };
    const code = map[key] || 'fx_s' + String(key).toLowerCase();
    const url = 'https://vip.stock.finance.sina.com.cn/forex/api/jsonp.php/var%20_=/NewForexService.getMinKLine?symbol='
      + code + '&scale=5&datalen=240';
    const txt = String(await proxyText(url, 'https://finance.sina.com.cn/') || '');
    const m = /\((\[[\s\S]*\])\)/.exec(txt);
    if (!m || !m[1]) return null;
    let arr;
    try { arr = JSON.parse(m[1]); } catch (e) { return null; }
    if (!Array.isArray(arr) || !arr.length) return null;
    const pts = [];
    for (const x of arr) {
      const t = tMin(x && x.d);
      const c = +(x && x.c);
      if (!t || !isFinite(c) || c <= 0) continue;
      pts.push({ time: t, open: +(x.o) || c, high: +(x.h) || c, low: +(x.l) || c, close: c, volume: 0 });
    }
    if (pts.length < 4) return null;
    /* 昨收：新浪分钟线无昨收字段，preClose 留 0 交由上层 cachedQuote.prev 兜底 */
    return { points: pts, preClose: 0, synthetic: false, src: 'sina' };
  }

  async function cnbcRateQuote(key, a) {
    const sym = (a && a.cnbc) || key;
    const url = 'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol'
      + '?symbols=' + encodeURIComponent(sym)
      + '&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json';
    let txt = '';
    try { txt = await fastText(url, 'https://www.cnbc.com/', 2500); }
    catch (e0) { txt = await fastText(url, 'https://www.cnbc.com/', 2500); }
    const cut = String(txt || '').indexOf('{');
    if (cut < 0) return null;
    const d = JSON.parse(String(txt).slice(cut));
    const q = (((d.FormattedQuoteResult || {}).FormattedQuote) || [])[0];
    if (!q) return null;
    const price = parseFloat(String(q.last || '').replace('%', ''));
    if (!isFinite(price) || price <= 0) return null;
    const chg = parseFloat(String(q.change || '0').replace('%', '')) || 0;
    return { price, prev: price - chg, src: 'cnbc' };
  }
  async function txQuoteOne(key, a) {
    const code = txStockCode(key);
    if (!code) return null;
    const txt = await proxyText('https://qt.gtimg.cn/q=' + code, 'https://gu.qq.com/');
    const m = /="([^"]*)"/.exec(String(txt || ''));
    if (!m || !m[1]) return null;
    const f = m[1].split('~');
    const price = +f[3], prev = +f[4];
    if (!isFinite(price) || price <= 0) return null;
    return { price, prev, src: 'tencent' };
  }
  /* 直达报价：按品类一次命中，不经过东财批次 */
  async function directQuote(key, a, out) {
    const kind = directKind(a, key);
    try {
      let r = null;
      /* v311：SPX/HSI/WTI/GOLD/NG/COPPER/A50 顶部报价 0 延时源优先，彻底剔除 TV */
      const ov = RT_OVERRIDE[key];
      if (ov) {
        if (ov.t === 'sinag') {
          /* v399：sinaGlobalQuote 内部 proxyText 的代理链全挂时会**抛异常**
           * （不是返回 null），若不在此就地接住，会直接跳到 directQuote 外层
           * catch，下面的腾讯回落永远执行不到。这里先吞掉异常置 r=null。 */
          try { r = await sinaGlobalQuote(ov.sym); } catch (eSina) { r = null; }
          if (r && a && a.pxScale) { r.price *= a.pxScale; if (r.prev) r.prev *= a.pxScale; }
          /* v399【铜竖线根因】新浪 hq.sinajs.cn 在浏览器/PWA 下被 CORS/Referer 拦
           * （实测直接 fetch = Failed to fetch），sinaGlobalQuote 静默返回 null →
           * directQuote 失败 → 报价落到补漏链的 TV（COMEX:HG1!，官方延 600 秒）。
           * 于是顶部价 6.04（TV 延价）、分时线 6.15（新浪实时），补点时偏差 1.75%
           * 卡在 2% 阈值内没拦住 → 分时尾被拉成一根 90° 竖线。
           * 回落通道用腾讯 qt.gtimg.cn/q=hf_HG：同一外盘合约、浏览器 CORS 开放、
           * 真实时（实测与新浪同秒），且 txQuote() 早有成熟解析（美分→美元 pxScale）。
           * 这样顶部报价与分时线同源同口径，竖线根除；TV 仅作最后兜底。 */
          if (!r) {
            try {
              const txt = String(await proxyText('https://qt.gtimg.cn/q=' + ov.sym, 'https://gu.qq.com/') || '');
              /* 必须匹配具体代码的 v_hf_XXX 引号串：腾讯无此代码时返回
               * v_pv_none_match="1"，用宽松的 /="..."/ 会误把占位 1 当价格
               * （A50 实测中招）。代码部分转义 ov.sym 里的 . 等正则元字符。 */
              const symEsc = String(ov.sym).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              const m = new RegExp('v_' + symEsc + '="([^"]*)"').exec(txt);
              if (m && m[1]) {
                const f = m[1].split(',');
                const px = +f[0], prev0 = +f[7];
                if (px > 0) {
                  const sc = (a && a.pxScale) || 1;
                  r = { price: px * sc, prev: prev0 > 0 ? prev0 * sc : 0, src: 'tencent' };
                }
              }
            } catch (eTx) { /* 腾讯也挂 → 落原链路 TV 兜底 */ }
          }
        }
        else if (ov.t === 'tencent') {
          const txt = String(await proxyText('https://qt.gtimg.cn/q=' + ov.sym, 'https://gu.qq.com/') || '');
          const m = /="([^"]*)"/.exec(txt);
          if (m && m[1]) {
            const f = m[1].split('~');
            const price = +f[3], prev = +f[4];
            if (price > 0) r = { price, prev, src: 'tencent' };
          }
        } else if (ov.t === 'yahoo') {
          const hd = await yahooChart(ov.sym, '1m', '1d');
          const m = (((hd.chart || {}).result || [])[0] || {}).meta || {};
          if (m.regularMarketPrice > 0) {
            r = { price: m.regularMarketPrice,
              prev: m.chartPreviousClose || m.previousClose || m.regularMarketPrice, src: 'yahoo' };
          }
        }
      }
      if (kind === 'sinafut') r = await sinaFutQuote(key, a);
      else if (kind === 'sinafx') r = await sinaFxQuote(key, a);
      else if (kind === 'cnbc') r = await cnbcRateQuote(key, a);
      else if (kind === 'tencent') r = await txQuoteOne(key, a);
      else if (kind === 'sinaopt') r = await sinaOptionQuote((a && a.opSina) || key);
      else if (kind === 'yahoo') {
        /* v310：台股第一主源用 TWSE 官方实时（非延时 TV） */
        if (a && a.grp === 'twstock') {
          try {
            const q = await twseQuote(key);
            if (q && q.price > 0) r = { price: q.price, prev: q.prev, src: 'twse' };
          } catch (e) { /* 落 Yahoo */ }
        }
        if (!r) {
          /* v310：不再依赖 a.sym（7203/005930/2330 此前因此落回 TV 延时源），
           * 用 yahooSymbolFor 统一映射，并打 1m/1d 的实时 meta.regularMarketPrice。 */
          const ys = (a && a.sym && a.src === 'yahoo') ? a.sym : yahooSymbolFor(key, a);
          if (ys) {
            const hd = await yahooChart(ys, '1m', '1d');
            const m = (((hd.chart || {}).result || [])[0] || {}).meta || {};
            if (m.regularMarketPrice > 0) {
              const price = m.regularMarketPrice;
              const prev = m.chartPreviousClose || m.previousClose || price;
              r = { price, prev, src: 'yahoo' };
            }
          }
        }
      }
      if (r && r.price > 0) {
        const prev = r.prev || 0;
        out[key] = { price: r.price, prev, chg: prev ? r.price - prev : 0,
          pct: prev > 0 ? (r.price - prev) / prev * 100 : null,
          at: Date.now(), src: r.src };
        return true;
      }
    } catch (e) { /* 落原链路 */ }
    return false;
  }

  /* ================== v310 真实源补齐（本机实测 2026-11-13） ==================
   * 用户指定 CNBC `ts-api` bars 为首选；本机 4 个路径实测 404，因此同时接入
   * 已实测可用的美国财政部官方日频收益率曲线（真实 2Y/10Y/30Y）。
   * 期权：国内走新浪 OP_UP/OP_DOWN + CON_OP 分钟线；美股走 CBOE 官方 CDN
   *   （SPY.json / NVDA.json / _SPX.json 实测 200，_SPY 403 → 双前缀自动试）+
   *   Yahoo OCC 合约分时/日K（实测 79 点 / 154 根）。全程不合成、不冒充。 */
  const CNBC_BARS = 'https://ts-api.cnbc.com/harmony/app/bars/';
  const TREASURY_CSV = 'https://home.treasury.gov/resource-center/data-chart-center/interest-rates/'
    + 'daily-treasury-rates.csv/2026/all?type=daily_treasury_yield_curve&field_tdr_date_value=2026&page&_format=csv';
  const SINA_OPT_LIST = 'https://hq.sinajs.cn/list=';
  const SINA_OPT_API = 'https://stock.finance.sina.com.cn/futures/api/openapi.php/StockOptionDaylineService.';
  const CBOE_OPT = 'https://cdn.cboe.com/api/global/delayed_quotes/options/';
  const SINA_REF = 'https://finance.sina.com.cn/';

  /* CNBC bars：用户给的 1M/1D、1D/1Y 路径。返回 barData.priceBars。 */
  async function cnbcBars(sym, iv, rg) {
    const url = CNBC_BARS + encodeURIComponent(sym) + '/' + iv + '/' + rg + '.json';
    const txt = await proxyText(url, 'https://www.cnbc.com/');
    const d = JSON.parse(String(txt || '').slice(String(txt || '').indexOf('{')));
    const bars = ((d.barData || {}).priceBars) || ((d.data || {}).priceBars) || [];
    return bars.map(b => ({
      time: Math.floor((+(b.tradeTimeinMills || b.tradeTime || 0)) / 1000),
      open: +(b.open || 0), high: +(b.high || 0), low: +(b.low || 0),
      close: +(b.close || 0), volume: +(b.volume || 0)
    })).filter(p => p.time > 0 && p.close > 0);
  }

  /* 美国财政部官方日频收益率曲线（CSV 真实值，含 2 Yr / 10 Yr / 30 Yr 列） */
  async function treasuryDaily(key, n) {
    const txt = String(await proxyText(TREASURY_CSV, 'https://home.treasury.gov/') || '');
    const lines = txt.trim().split(/\r?\n/);
    if (lines.length < 3) return [];
    const head = lines[0].split(',').map(x => x.replace(/"/g, '').trim());
    const want = key === 'US30Y' ? '30 Yr' : '10 Yr';   /* v357：US2Y 品种已剔除 */
    const col = head.indexOf(want);
    if (col < 0) return [];
    const out = [];
    for (let i = 1; i < lines.length; i++) {
      const f = lines[i].split(',');
      const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec((f[0] || '').trim());
      const v = +f[col];
      if (!m || !(v > 0)) continue;
      out.push({ time: Math.floor(Date.UTC(+m[3], +m[1] - 1, +m[2]) / 1000),
        open: v, high: v, low: v, close: v, volume: 0 });
    }
    out.sort((a, b) => a.time - b.time);
    return out.slice(-(n || 200));
  }

  /* ---- 新浪 ETF 期权：OP_UP/OP_DOWN 拿合约码，CON_OP 拿报价，getOptionMinline 拿分时 ---- */
  const SINA_OPT_UND = [
    { re: /50ETF期权|510050期权|50etf/i, und: '510050', label: '50ETF期权' },
    { re: /300ETF期权|510300期权|300etf/i, und: '510300', label: '300ETF期权' },
    { re: /科创50期权|588000期权/i, und: '588000', label: '科创50ETF期权' },
    /* 中金所 IO 股指期权本机无免风控源；这里明确以「300ETF 期权（沪深300 系列）」呈现，
     * 名称已标注，绝不冒充 IO 合约。 */
    { re: /沪深300期权|IO期权|io期权/i, und: '510300', label: '300ETF期权(沪深300系列)' }
  ];
  function optMonths() {
    const d = new Date(), y = String(d.getFullYear()).slice(2), m = d.getMonth() + 1;
    const n2 = m + 1 > 12 ? 1 : m + 1, y2 = m + 1 > 12 ? String(d.getFullYear() + 1).slice(2) : y;
    return [y + String(m).padStart(2, '0'), y2 + String(n2).padStart(2, '0')];
  }
  async function sinaOptionChain(q) {
    const hit = SINA_OPT_UND.filter(x => x.re.test(String(q || '')))[0];
    if (!hit) return [];
    const codes = [];
    optMonths().forEach(mo => codes.push('OP_UP_' + hit.und + mo, 'OP_DOWN_' + hit.und + mo));
    const txt = String(await proxyText(SINA_OPT_LIST + codes.join(','), SINA_REF) || '');
    const re = /hq_str_OP_(UP|DOWN)_\d+="([^"]*)"/g;
    const out = []; let m;
    while ((m = re.exec(txt))) {
      (m[2] || '').split(',').filter(x => /^CON_OP_\d+$/.test(x)).slice(0, 8).forEach(code => {
        out.push({ code: code, name: hit.label + ' ' + (m[1] === 'UP' ? '购' : '沽') + ' ' + code.slice(-5),
          secid: '', opSina: code, grp: 'option', type: hit.label });
      });
    }
    return out.slice(0, 20);
  }
  /* 新浪期权分时（真实分钟序列，i=HH:MM:SS, p=价格, v=量, d=日期） */
  async function sinaOptionMin(code) {
    const txt = String(await proxyText(SINA_OPT_API + 'getOptionMinline?symbol=' + code, SINA_REF) || '');
    const cut = txt.indexOf('{'); if (cut < 0) return [];
    const d = JSON.parse(txt.slice(cut));
    const arr = (((d.result || {}).data) || []);
    const out = [];
    /* v310【实测字段】新浪 getOptionMinline 只有第一条带 d（日期），其余 N 条
     * 只有 i/p/v——旧版按 d 过滤把 119/120 个点全丢了。日期沿用首条。 */
    const firstD = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String((arr[0] || {}).d || ''));
    if (!firstD) return [];
    arr.forEach(r => {
      const p = +r.p, mm = /^(\d{2}):(\d{2})/.exec(String(r.i || ''));
      if (!(p > 0) || !mm) return;
      out.push({ time: Math.floor(Date.UTC(+firstD[1], +firstD[2] - 1, +firstD[3], +mm[1], +mm[2]) / 1000),
        open: p, high: p, low: p, close: p, volume: +r.v || 0 });
    });
    return out;
  }
  /* v311【期权日K】用户修正：symbol 去掉 CON_OP_ 前缀只传 8 位数字。
   * 本机实测仍 data:null（多合约多参数），保留该路径 + 东财 10. 段兜底。 */
  async function sinaOptionDaily(code, n) {
    const num = String(code || '').replace(/^CON_OP_/, '');
    const txt = String(await proxyText(SINA_OPT_API + 'getOptionDayline?symbol=' + num, SINA_REF) || '');
    const cut = txt.indexOf('{'); if (cut < 0) return [];
    const d = JSON.parse(txt.slice(cut));
    const arr = (((d.result || {}).data) || []);
    if (!Array.isArray(arr)) return [];
    const out = [];
    arr.forEach(r => {
      const t = tDay(r.d || r.date), c = +(r.c || r.close);
      if (!t || !(c > 0)) return;
      out.push({ time: t, open: +(r.o || r.open) || c, high: +(r.h || r.high) || c,
        low: +(r.l || r.low) || c, close: c, volume: +(r.v || r.volume) || 0 });
    });
    return out.slice(-(n || 60));
  }
  /* 报价用分时尾点（同源，避免顶部价和图尾不一致）；首点作日内基准 */
  async function sinaOptionQuote(code) {
    const pts = await sinaOptionMin(code);
    if (!pts.length) return null;
    return { price: pts[pts.length - 1].close, prev: pts[0].close, src: 'sinaopt' };
  }

  /* ---- 美股期权：CBOE CDN 期权链（免 Key、无 429），OCC 代码走 Yahoo 三图 ---- */
  async function cboeOptionChain(ticker) {
    const t = String(ticker || '').toUpperCase().replace(/[^A-Z.\-]/g, '');
    if (!/^[A-Z.\-]{1,6}$/.test(t)) return [];
    let d = null;
    for (const pre of [t, '_' + t]) {
      try {
        const txt = String(await fastText(CBOE_OPT + pre + '.json', 'https://www.cboe.com/', 2500) || '');
        const cut = txt.indexOf('{'); if (cut < 0) continue;
        const j = JSON.parse(txt.slice(cut));
        if (j && j.data && j.data.options && j.data.options.length) { d = j; break; }
      } catch (e) { /* 试下一个前缀 */ }
    }
    if (!d) return [];
    const _today = (() => { const d = new Date();
      return String(d.getFullYear()).slice(2) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0'); })();
    const rows = d.data.options
      .filter(o => o && /^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(String(o.option || '')))
      /* v311：剔除已到期合约（OCC 的 6 位日期 < 今天），否则抽样到昨日到期合约只有 1 根日K */
      .filter(o => { const m = /^[A-Z]{1,6}(\d{6})[CP]\d{8}$/.exec(String(o.option)); return m && m[1] >= _today; })
      .sort((a, b) => (+b.volume || 0) - (+a.volume || 0))
      .slice(0, 20);
    return rows.map(o => ({
      code: String(o.option), name: t + ' ' + String(o.option),
      secid: '', yh: String(o.option), grp: 'option',
      type: '美股期权(延15m)', px: o.last_trade_price || ((+o.bid + +o.ask) / 2) || 0,
      bid: o.bid, ask: o.ask, vol: o.volume
    }));
  }

  /* ================== v311 新浪外盘（本机实测 2026-11-13） ================== */
  const SINA_GF = 'https://stock2.finance.sina.com.cn/futures/api/';
  async function sinaGlobalQuote(sym) {
    const txt = String(await proxyText('https://hq.sinajs.cn/list=' + sym, SINA_REF) || '');
    const m = /="([^"]*)"/.exec(txt);
    if (!m || !m[1]) return null;
    const f = m[1].split(',');
    const price = +f[0], prev = +f[7] || +f[8] || +f[3];
    if (!isFinite(price) || price <= 0) return null;
    return { price, prev: isFinite(prev) && prev > 0 ? prev : price, src: 'sina' };
  }
  async function sinaGlobalMin(sym) {
    const txt = String(await proxyText(SINA_GF + 'openapi.php/GlobalFuturesService.getGlobalFuturesMinLine?symbol='
      + sym + '&callback=var%20_m=', SINA_REF) || '');
    const mm = /var _m=\(([\s\S]*)\);?\s*$/.exec(txt);
    if (!mm) return [];
    const d = JSON.parse(mm[1]);
    const arr = (((d.result || {}).data || {}).minLine_1d) || [];
    const out = [];
    arr.forEach(x => {
      if (!Array.isArray(x) || /^\d{4}-\d{2}-\d{2}$/.test(String(x[0]))) return;
      const p = +x[1], ts = String(x[5] || '');
      const m2 = /^(\d{4})-(\d{2})-(\d{2})[ ](\d{2}):(\d{2})/.exec(ts);
      if (!(p > 0) || !m2) return;
      out.push({ time: Math.floor(Date.UTC(+m2[1], +m2[2] - 1, +m2[3], +m2[4], +m2[5]) / 1000),
        open: p, high: p, low: p, close: p, volume: +x[2] || 0 });
    });
    return out;
  }
  async function sinaGlobalDaily(sym, n) {
    const txt = String(await proxyText(SINA_GF + 'jsonp.php/var%20_k=/GlobalFuturesService.getGlobalFuturesDailyKLine?symbol='
      + sym + '&_=1', SINA_REF) || '');
    const mm = /var _k=\(([\s\S]*)\);?\s*$/.exec(txt);
    if (!mm) return [];
    const arr = JSON.parse(mm[1]) || [];
    const out = [];
    arr.forEach(r => {
      const t = tDay(r.date), c = +r.close;
      if (!t || !(c > 0)) return;
      out.push({ time: t, open: +r.open || c, high: +r.high || c, low: +r.low || c, close: c, volume: +r.volume || 0 });
    });
    return out.slice(-(n || 200));
  }
  /* ================== v312 OKX 兜底 + 中金所期权链（本机实测 2026-11-13） ==================
   * OKX 公共接口免 Key、带 CORS：BTC/SOL 日K 200 根、1m 300 根、ticker 实时。
   * 币安全部镜像都挂时 OKX 保底，加密永不掉线。 */
  async function okxCandles(instId, bar, limit) {
    const txt = String(await proxyText('https://www.okx.com/api/v5/market/candles?instId='
      + encodeURIComponent(instId) + '&bar=' + bar + '&limit=' + (limit || 200), 'https://www.okx.com/') || '');
    const cut = txt.indexOf('{'); if (cut < 0) return [];
    const d = JSON.parse(txt.slice(cut));
    const rows = (d && d.data) || [];
    return rows.map(r => ({ time: Math.floor(+r[0] / 1000),
      open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5] || 0 })).reverse();
  }
  /* 中金所股指期权（IO/MO/HO）：新浪 OptionService 完整报价链（实测 io2611/io2612 全 200）。
   * data.up / data.down 数组字段：[?, 买, 卖, 最新, 量, 持仓, 涨幅%, 行权价, 合约代码]。
   * 合约代码如 io2612C3550，按东财 8. 段注册（东财可用时三图自动生效）。 */
  async function cffexOptionChain(product, label) {
    const months = optMonths();
    const pin = product + (months[1] || months[0]);
    let txt = '';
    try {
      txt = String(await fastText('https://stock.finance.sina.com.cn/futures/api/openapi.php/OptionService.getOptionData?type=futures&product='
        + product + '&exchange=cffex&pinzhong=' + pin, SINA_REF, 2500) || '');
    } catch (e) { return []; }
    const cut = txt.indexOf('{'); if (cut < 0) return [];
    let d; try { d = JSON.parse(txt.slice(cut)); } catch (e) { return []; }
    const data = (((d.result || {}).data) || {});
    const out = [];
    const push = (arr, side) => {
      (arr || []).slice(0, 10).forEach(x => {
        if (!Array.isArray(x) || !x[8]) return;
        const px = +x[3];
        out.push({ code: String(x[8]),
          name: label + ' ' + (side === 'up' ? '购' : '沽') + ' ' + x[7],
          secid: '8.' + String(x[8]), type: label, grp: 'option',
          px: px > 0 ? px : 0, pct: x[6] });
      });
    };
    push(data.up, 'up'); push(data.down, 'down');
    return out.slice(0, 20);
  }

  /* v370【SPX 改东财优先】原来 SPX 被这里强制顶到 Yahoo（^GSPC），用户反馈
   * Yahoo 质量差、且东财 100.SPX 分时/日K 都完整。移除后 SPX 与 NDX/SOX/DJI
   * 一致：东财优先；东财挂时自动落 CNBC 指数分钟 / Yahoo（两条兜底都已存在）。 */
  const RT_OVERRIDE = {
    HSI:    { t: 'tencent', sym: 'r_hkHSI' },
    WTI:    { t: 'sinag',   sym: 'hf_CL' },
    GOLD:   { t: 'sinag',   sym: 'hf_GC' },
    /* v315：NG 不再用 RT_OVERRIDE 直达 `hf_NG`——它是远月口径，会跟东财主力
     * 拼成两套合约导致分时尾端垂直断崖。改走 universe.rt='tx' + sinaRoll(NG2612)。 */
    COPPER: { t: 'sinag',   sym: 'hf_HG' },
    A50:    { t: 'sinag',   sym: 'hf_CHA50CFD' }
  };

  /* ---------------- 期权主力合约链（v303） ----------------
   * 用户要求：搜「50ETF期权 / 300ETF期权 / 沪深300期权 / 黄金期权 / NVDA期权」
   * → 出最活跃的主力认购/认沽合约 → 点任意合约直接看报价+分时+K线。
   * 国内走东财 clist（按成交额 f6 降序，fs=m:10 上交所期权 / m:8 中金所 / m:113~115 商品），
   * 合约 secid 原样用东财返回的 f13.f12（10.xxx / 8.xxx / 113.xxx），
   * 注册后现有 em 报价/分时/K线链路自动生效。
   * 东财不可达时如实返回空（不编合约代码）。 */
  const EM_CLIST = 'https://push2.eastmoney.com/api/qt/clist/get';
  const OPT_MARKETS = [
    { re: /50ETF期权|510050期权|50etf/i, fs: 'm:10', label: '50ETF期权' },
    { re: /300ETF期权|510300期权|300etf/i, fs: 'm:10', label: '300ETF期权' },
    { re: /科创50期权|588000期权/i, fs: 'm:10', label: '科创50ETF期权' },
    { re: /IO期权|沪深300期权/i, fs: 'm:8', label: '沪深300股指期权' },
    { re: /MO期权|中证1000期权/i, fs: 'm:8', label: '中证1000股指期权' },
    { re: /HO期权|上证50期权/i, fs: 'm:8', label: '上证50股指期权' },
    { re: /黄金期权|沪金期权|au期权/i, fs: 'm:113', label: '沪金期权' },
    { re: /铜期权|沪铜期权|cu期权/i, fs: 'm:114', label: '沪铜期权' },
    { re: /原油期权|sc期权/i, fs: 'm:115', label: '原油期权' }
  ];
  const fastText = (url, ref, ms) => {
    if (emDirectBlocked(url)) return Promise.reject(new Error('em direct blocked (non-browser env, red line)'));
    if (EM_QUIET && /eastmoney\.com/.test(String(url))) return Promise.reject(new Error('em quiet (IP cooldown)'));
    return Promise.race([
    proxyText(url, ref),
    new Promise((_, rej) => setTimeout(() => rej(new Error('option source timeout')), ms || 2500))
  ]);
  };
  async function optionChain(q) {
    const qs = String(q || '');
    /* v354【国内期权搜索列表：东财 clist 第一优先，新浪链并列/兜底】
     * 台账：东财 clist 的 m:10（50/300/科创50 ETF 期权）与 m:8（IO/MO/HO 中金所
     * 股指期权）给出带 f13.f12 的官方 secid；经 synthSecid 注册后，报价 / 分时 /
     * 日 K 全部同源，日 K 更是唯一有效源（新浪官方恒 data:null）。
     * 两条链并行竞速：东财 1.2s 内有结果就用东财，否则用新浪，避免串行白等（v398 2.5s→1.2s 快速降级）。
     * 美股期权不走这里（usOptionChain 保持 CBOE + Yahoo）。 */
    const emTask = (async () => {
      const hit = OPT_MARKETS.filter(x => x.re.test(qs))[0];
      if (!hit) return [];
      const url = EM_CLIST + '?pn=1&pz=30&po=1&np=1&fltt=2&invt=2&fid=f6&fs='
        + encodeURIComponent(hit.fs) + '&fields=f12,f13,f14,f2,f3,f6';
      const txt = await fastText(url, 'https://quote.eastmoney.com/', 1200);
      const cut = String(txt || '').indexOf('{');
      if (cut < 0) return [];
      const d = JSON.parse(String(txt).slice(cut));
      const rows = ((d.data || {}).diff) || [];
      return rows.filter(r => r && r.f12 && r.f13 != null).slice(0, 20).map(r => ({
        code: String(r.f12), name: String(r.f14 || r.f12),
        secid: String(r.f13) + '.' + String(r.f12),
        type: hit.label, grp: 'option', px: r.f2, pct: r.f3
      }));
    })().catch(() => []);
    const sinaTask = (async () => {
      /* v312：中金所 IO/MO/HO 的新浪 OptionService 报价链（10 合约实时） */
      if (/IO期权|io期权/i.test(qs)) return cffexOptionChain('io', 'IO沪深300股指期权');
      if (/MO期权|mo期权/i.test(qs)) return cffexOptionChain('mo', 'MO中证1000股指期权');
      if (/HO期权|ho期权/i.test(qs)) return cffexOptionChain('ho', 'HO上证50股指期权');
      return sinaOptionChain(qs);
    })().catch(() => []);
    const [emRows, sinaRows] = await Promise.all([emTask, sinaTask]);
    return emRows.length ? emRows : (sinaRows || []);
  }

  /* ---------------- 美股期权链（v304 · Yahoo v7） ----------------
   * 搜「SPY期权 / NVDA期权」→ 最近到期日的 Call/Put 主力合约 →
   * 点任一合约看报价 + 分时 + K线。Yahoo 返回 contractSymbol（SPY260116C00500000），
   * 用 regYahooSym 注册（src='yahoo'），三条链路自动可用；Yahoo 限流时如实返回空。 */
  const YAHOO_OPT = 'https://query2.finance.yahoo.com/v7/finance/options/';
  async function usOptionChain(ticker) {
    const t = String(ticker || '').toUpperCase().replace(/[^A-Z.\-]/g, '');
    if (!/^[A-Z.\-]{1,6}$/.test(t)) return [];
    /* v310：CBOE 官方 CDN 主源（本机 SPY/QQQ/NVDA/TSLA/_SPX 实测 200、无 429） */
    try {
      const cr = await cboeOptionChain(t);
      if (cr.length) return cr;
    } catch (e) { /* 落 Yahoo v7 兜底 */ }
    let txt = '';
    try {
      txt = await fastText(YAHOO_OPT + encodeURIComponent(t),
        'https://finance.yahoo.com/quote/' + t + '/options', 2500);
    } catch (e) { return []; }
    const cut = String(txt || '').indexOf('{');
    if (cut < 0) return [];
    let d;
    try { d = JSON.parse(String(txt).slice(cut)); } catch (e) { return []; }
    const res = (((d.optionChain || {}).result || [])[0]) || {};
    const opt = ((res.options || [])[0]) || {};
    const exp = (res.expirationDates && res.expirationDates[0])
      ? new Date(res.expirationDates[0] * 1000).toISOString().slice(0, 10) : '';
    const rows = [];
    const pushRows = (list, side) => {
      (list || []).slice(0, 10).forEach(o => {
        const cs = String(o.contractSymbol || '');
        if (!cs) return;
        rows.push({ code: cs, name: t + ' ' + exp + ' ' + side + ' ' + (o.strike != null ? o.strike : ''),
          secid: '', yh: cs, grp: 'option', type: '美股期权', px: o.lastPrice, pct: o.percentChange });
      });
    };
    pushRows(opt.calls, 'C'); pushRows(opt.puts, 'P');
    return rows;
  }

  /* ---------------- 新浪国内期货（v302） ----------------
   * 用户点名：IF/IH/IC/IM、TL/T/TF/TS 此前只挂了东财 8. 段，东财一断全瞎。
   * 新浪这三条接口免费、无需 key、字段稳定：
   *   实时  hq.sinajs.cn/list=nf_IF0        （GBK，逗号分隔：名,开,高,低,最新,...）
   *   分时  stock2.finance.sina.com.cn/futures/api/jsonp.php/.../getFewMinLine?symbol=IF0&type=5
   *   日K   .../InnerFuturesNewService.getDailyKLine?symbol=IF0
   */
  const SINA_NF = 'https://hq.sinajs.cn/list=nf_';
  /* 取文本的统一入口：APP 内 nativeFetch 直连（最快、无 CORS）；PWA 走代理池。 */
  async function proxyText(target, ref) {
    try {
      const np = w.NativePulse;
      if (np && typeof np.nativeFetch === 'function') {
        const t = np.nativeFetch(target);
        if (t) return String(t).replace(/^\s*HTTP\s*\d+\s*/, '');
      }
    } catch (e) { /* 落代理 */ }
    /* 【v747 撤销 v742 壳内 /__proxy 优先】真机诊断证伪：壳内直连 gtimg 仅 64ms
     * HTTP200，而同源 /__proxy 反而 9001ms 超时（且 ~80 品种全堵在主站同源连接池）
     * → 壳内与浏览器保持一致：直连优先，失败再走代理池。 */
    /* v311【关键回退】原生桥（curl/Java）返回空或失败时，**先尝试直连**：
     * Node 无 CORS、腾讯/币安等浏览器 CORS:* 都可直接 fetch；此前直接落代理，
     * 导致本机 Yahoo/CBOE 在桥失败时整体挂掉（商品/期权分时回归的根因）。 */
    try {
      const r0 = await fetch(target, { cache: 'no-store' });
      if (r0.ok) return await r0.text();
    } catch (e) { /* 再落代理 */ }
    const P = w.LiveNews && w.LiveNews.proxy;
    if (typeof P === 'function') {
      try { return await P(target, { timeout: 12000, raw: true }); } catch (e) { /* 落 proxyFetch */ }
    }
    const r = await proxyFetch(target);
    return await r.text();
  }
  const SINA_FUT_API = 'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_nf=/InnerFuturesNewService.';
  function sinafOf(key, a) { return (a && a.sinaf) || null; }

  async function sinaFutQuote(key, a) {
    const sym = sinafOf(key, a);
    if (!sym) return null;
    const txt = await proxyText(SINA_NF + sym, 'https://finance.sina.com.cn/futures/quotes/' + sym + '.shtml');
    const m = /="([^"]*)"/.exec(String(txt || ''));
    if (!m || !m[1]) return null;
    const f = m[1].split(',');
    if (f.length < 6) return null;
    /* v309【本机实测修正】nf_IF0 = "4011,4023,4000,4004(最新),23696(量),...,4002.4(昨结),..."
     * 旧代码取 f[4] 把成交量当价格、f[10] 把跌停价当昨结 —— 全错。 */
    const price = +f[3];
    const prev = +f[13] || +f[0];
    if (!isFinite(price) || price <= 0) return null;
    return { price: price, prev: isFinite(prev) && prev > 0 ? prev : null, src: 'sina' };
  }

  async function sinaFutDaily(key, a, n) {
    const sym = sinafOf(key, a);
    if (!sym) return [];
    const txt = await proxyText(SINA_FUT_API + 'getDailyKLine?symbol=' + sym,
      'https://finance.sina.com.cn/futures/quotes/' + sym + '.shtml');
    const cut = String(txt || '').indexOf('[');
    if (cut < 0) return [];
    let arr;
    try { arr = JSON.parse(String(txt).slice(cut).replace(/\);\s*$/, '')); } catch (e) { return []; }
    const out = [];
    (arr || []).forEach(r => {
      const d = String(r.d || r.date || '');
      const t = tDay(d);
      const c = +r.c || +r.close;
      if (!t || !(c > 0)) return;
      out.push({ time: t, open: +r.o || c, close: c, high: +r.h || c, low: +r.l || c, volume: +r.v || 0 });
    });
    return out.slice(-(n || 200));
  }

  async function sinaFutMin(key, a) {
    const sym = sinafOf(key, a);
    if (!sym) return [];
    const txt = await proxyText(SINA_FUT_API + 'getFewMinLine?symbol=' + sym + '&type=5',
      'https://finance.sina.com.cn/futures/quotes/' + sym + '.shtml');
    const cut = String(txt || '').indexOf('[');
    if (cut < 0) return [];
    let arr;
    try { arr = JSON.parse(String(txt).slice(cut).replace(/\);\s*$/, '')); } catch (e) { return []; }
    const out = [];
    (arr || []).forEach(r => {
      const tm = String(r.d || r.time || '');           // 2026-11-13 09:01:00
      const mm = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(tm);
      if (!mm) return;
      /* v309：新浪分钟线 p=持仓量，价格必须用 c */
      const c = +r.c || +r.close || +r.price;
      if (!(c > 0)) return;
      out.push({
        time: Math.floor(Date.UTC(+mm[1], +mm[2] - 1, +mm[3], +mm[4], +mm[5]) / 1000),
        open: c, high: c, low: c, close: c, volume: +r.v || 0
      });
    });
    return out;
  }

  async function txMinute(code, sess) {
    const hit = txMinCache.get(code);
    if (hit && Date.now() - hit.t < 20000) return hit.d;
    const d = await getJSON(TX_MIN + encodeURIComponent(code), 0, 'tx');
    const inner = ((d && d.data) || {})[code] || {};
    const box = inner.data || {};
    const rows = box.data || [];
    const md = /^(\d{4})(\d{2})(\d{2})$/.exec(String(box.date || ''));
    if (rows.length < 30 || !md) throw new Error('tx min empty');
    const y = +md[1], mo = +md[2], dd = +md[3];
    const qt = ((inner.qt || {})[code]) || [];
    const prev = +qt[4] || 0;
    let prevCum = 0;
    const pts = [];
    for (const row of rows) {
      const f = String(row).split(' ');
      const hm = f[0];
      if (!/^\d{4}$/.test(hm)) continue;
      const hh = +hm.slice(0, 2), mi = +hm.slice(2);
      const t = hh * 60 + mi;
      /* 只留常规时段：A股 09:30-11:30 / 13:00-15:00；港股 09:30-16:00。
       * 腾讯把集合竞价和收盘快照也塞在同一数组里，不过滤会把线拉到 18:31。 */
      if (sess === 'cn' && !((t >= 570 && t <= 690) || (t >= 780 && t <= 900))) continue;
      if (sess === 'hk' && !(t >= 570 && t <= 960)) continue;
      const c = +f[1];
      if (!(c > 0)) continue;
      const cum = +f[2] || 0;
      const vol = cum > prevCum ? cum - prevCum : 0;
      if (cum) prevCum = cum;
      pts.push({
        time: Math.floor(Date.UTC(y, mo - 1, dd, hh, mi) / 1000),
        open: c, high: c, low: c, close: c, volume: vol
      });
    }
    if (pts.length < 30) throw new Error('tx min empty');
    const out = { points: pts, prev: prev || 0, date: box.date };
    txMinCache.set(code, { t: Date.now(), d: out });
    return out;
  }



  /** v339：新浪 A股分钟线（JSONP，走浏览器原生网络栈，零 CORS、零东财）。
   * 仅在腾讯 minute/mkline 都失败时兜底 —— 家庭宽带下腾讯域名不通时仍能出分时。 */
  let sinaMinSeq = 0;
  function sinaCnMinute(txCode, scale) {
    return new Promise((resolve, reject) => {
      if (typeof document === 'undefined') return reject(new Error('no document'));
      const v = '__sm' + (++sinaMinSeq) + '_' + Date.now().toString(36);
      const url = 'https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20' + v +
        '=/CN_MarketDataService.getKLineData?symbol=' + encodeURIComponent(txCode) +
        '&scale=' + (scale || 5) + '&ma=no&datalen=1023';
      const sc = document.createElement('script');
      sc.async = true;
      let done = false;
      const clean = () => { try { sc.remove(); } catch (e) { } try { delete w[v]; } catch (e) { } };
      const timer = setTimeout(() => { if (done) return; done = true; clean(); reject(new Error('sina min timeout')); }, 4000);  /* v384: 2.5s→4s 弱网容错 */
      sc.onload = () => {
        if (done) return; done = true; clearTimeout(timer);
        try {
          const arr = w[v] || [];
          clean();
          const rows = [];
          (arr || []).forEach(r => {
            const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(r.day || ''));
            if (!m) return;
            const c = +r.close;
            if (!(c > 0)) return;
            rows.push({
              date: m[1] + '-' + m[2] + '-' + m[3],
              time: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000,
              open: +r.open || c, high: +r.high || c, low: +r.low || c, close: c, volume: +r.volume || 0
            });
          });
          if (rows.length < 10) return reject(new Error('sina min empty'));
          rows.sort((a, b) => a.time - b.time);
          const last = rows[rows.length - 1].date;
          const pts = rows.filter(x => x.date === last);
          if (pts.length < 10) return reject(new Error('sina min empty'));
          resolve({ points: pts.map(x => ({ time: x.time, open: x.open, high: x.high, low: x.low, close: x.close, volume: x.volume })), prev: 0, date: last, srcTag: 'sina' });
        } catch (e) { reject(e); }
      };
      sc.onerror = () => { if (done) return; done = true; clearTimeout(timer); clean(); reject(new Error('sina min error')); };
      sc.src = url;
      (document.head || document.documentElement).appendChild(sc);
    });
  }

  /** v339：腾讯「历史分钟线」兜底（mkline）。休市/收盘后 minute/query 常只回
   * 很少几行（<30），旧逻辑直接判失败并落到东财兜底；东财静默期就报 em quiet。
   * mkline 给多日 1 分钟序列，裁到最近交易日即可，仍然零东财请求。 */
  async function txMkMinute(code, sess) {
    const url = 'https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=' +
      encodeURIComponent(code + ',m1,,320');
    const d = await getJSON(url, 0, 'tx');
    const box = ((d && d.data) || {})[code] || {};
    const arr = box.m1 || box.m5 || [];
    const rows = [];
    for (const r of arr) {
      if (!Array.isArray(r) || r.length < 6) continue;
      const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(r[0]));
      if (!m) continue;
      const t = (+m[4]) * 60 + (+m[5]);
      if (sess === 'cn' && !((t >= 570 && t <= 690) || (t >= 780 && t <= 900))) continue;
      if (sess === 'hk' && !(t >= 570 && t <= 960)) continue;
      const c = +r[2];
      if (!(c > 0)) continue;
      rows.push({
        date: m[1] + '-' + m[2] + '-' + m[3],
        time: Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000),
        open: +r[1] || c, high: +r[3] || c, low: +r[4] || c, close: c, volume: +r[5] || 0
      });
    }
    if (rows.length < 20) throw new Error('tx mkline empty');
    rows.sort((a, b) => a.time - b.time);
    const lastDay = rows[rows.length - 1].date;
    const pts = rows.filter(x => x.date === lastDay).map(x => ({
      time: x.time, open: x.open, high: x.high, low: x.low, close: x.close, volume: x.volume
    }));
    if (pts.length < 20) throw new Error('tx mkline empty');
    return { points: pts, prev: 0, date: lastDay };
  }

  /** 腾讯日K（前复权）。实测：A股/港股给满 320 天，美股/韩股只给**当日 1 根**。
   *  数组格式：[日期, 开, 收, 高, 低, 量]。
   *  【上限 1200】实测 count=9000 时腾讯返回的是 data:[]（数组而不是对象），
   *  解析会炸；640/1200 都正常，1200 约 4.7 年，够画长周期。 */
  async function txDaily(code, n) {
    const cnt = Math.max(20, Math.min(1200, n || 320));
    /* v302【美股/港股日K 打错接口】腾讯分市场三个 endpoint：
     *   A股 fqkline / 港股 hkfqkline / 美股 usfqkline。此前一律打 fqkline，
     *   美股自然拿不到 → 误判「腾讯只给 1 根」。字段兼容也一并放宽到 hfqday。 */
    const c = String(code || '');
    const base = /^[a-z]{2}/i.test(c)
      ? (/^us/i.test(c) ? 'https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get?param='
        : (/^hk/i.test(c) ? 'https://web.ifzq.gtimg.cn/appstock/app/hkfqkline/get?param='
          : TX_KLINE))
      : TX_KLINE;
    const d = await getJSON(base + encodeURIComponent(code) + ',day,,,' + cnt + ',qfq', 120000, 'tx');
    const box = ((d && d.data) || {})[code];
    if (!box || typeof box !== 'object') throw new Error('tx kline empty');
    const rows = box.qfqday || box.day || box.hfqday || [];
    const pts = [];
    for (const r of rows) {
      if (!Array.isArray(r) || r.length < 5) continue;
      const t = tDay(r[0]);
      const o = +r[1], c = +r[2], hi = +r[3], lo = +r[4];
      if (!t || !(c > 0)) continue;
      pts.push({ time: t, open: o || c, close: c, high: hi || c, low: lo || c, volume: +r[5] || 0 });
    }
    return pts;
  }

  /** 新浪外盘分时（1 分钟）。首行是「日线头」，带昨收，字段比正文多。
   *  正文：['07:01', 价, 0, 0, 均价, '2026-11-09 07:01:00']
   *  首行：['2026-11-09', 昨收, 'cme', '', '07:00', 首分钟价, 0, 0, 均价, '2026-11-09 07:00:00'] */
  async function sinaFut(sym, scale) {
    if (!sym) throw new Error('no sina sym');
    const sc = scale || 1;
    const ck = sym + '|' + sc;
    const hit = sinaCache.get(ck);
    if (hit && Date.now() - hit.t < 15000) return hit.d;
    const d = await sinaJSONP(SINA_FUT + encodeURIComponent(sym), 12000);
    const rows = (d && d.minLine_1d) || [];
    let prev = 0;
    const pts = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!r || !r.length) continue;
      const wide = r.length >= 10;
      if (wide) prev = +r[1] || prev;
      const t = tMin(wide ? r[9] : r[5]);
      const c = +(wide ? r[5] : r[1]);
      if (!t || !isFinite(c)) continue;
      const avg = +(wide ? r[8] : r[4]);
      pts.push({
        time: t,
        open: c * sc, high: c * sc, low: c * sc, close: c * sc,
        volume: 0,
        avg: (isFinite(avg) ? avg : c) * sc
      });
    }
    const out = {
      points: pts,
      preClose: prev ? prev * sc : ((pts[0] && pts[0].close) || 0)
    };
    sinaCache.set(ck, { t: Date.now(), d: out });
    return out;
  }

  /** 腾讯外盘报价（一次请求覆盖多个符号）。
   *  响应形如 v_hf_CL="87.51,-3.66,87.66,87.68,91.42,86.19,01:49:03,90.83,90.83,0,5,9,2026-11-10,纽约原油";
   *  字段：0 现价 / 1 涨跌幅% / 2 买 / 3 卖 / 4 最高 / 5 最低 / 6 时间 / 7 昨收 / 8 今开 */
  async function txQuote(keys) {
    const map = {};
    const syms = [];
    keys.forEach(k => {
      const a = U.get(k);
      if (!a) return;
      /* v292：没有显式 txSym 时按 secid 推导（105/106/107→usXXX、116→hkXXX、
       * 100.HSI→hkHSI 等，见 txStockCode）。美股 27 只 / 港股全部实测命中。 */
      const sym = a.txSym || txStockCode(k);
      if (!sym) return;
      map[sym] = k;
      syms.push(sym);
    });
    if (!syms.length) return {};
    const ck = syms.join(',');
    const hit = txCache.get(ck);
    if (hit && Date.now() - hit.t < 8000) return hit.d;
    const r = await fetch(TX_Q + syms.join(','), { cache: 'no-store' });
    if (!r.ok) throw new Error('tx ' + r.status);
    const buf = await r.arrayBuffer();
    let txt;
    try { txt = new TextDecoder('gbk').decode(buf); }
    catch (e) { txt = new TextDecoder().decode(buf); }
    const out = {};
    const re = /v_([A-Za-z0-9_]+)="([^"]*)"/g;
    let m;
    while ((m = re.exec(txt))) {
      const k = map[m[1]];
      if (!k) continue;
      /* v274：日/韩股（jp/kr 前缀）—— 腾讯返回 ~ 分隔、f[3]=现价 f[4]=昨收，
       * 与商品的逗号格式完全不同。东财对 176/177 市场行情滞后 20 分钟
       * （实测海力士：东财 13:52:54 报 1278000，腾讯同刻 1280000 且仍在跳），
       * 所以这批品种 rt:'tx' 走腾讯实时，东财只当锚点。 */
      if (m[2].indexOf('~') >= 0) {
        const f2 = m[2].split('~');
        const price2 = +f2[3], prev2 = +f2[4];
        if (!(price2 > 0)) continue;
        const pct2 = prev2 ? (price2 - prev2) / prev2 * 100 : 0;
        out[k] = {
          price: price2, pct: pct2,
          chg: prev2 ? price2 - prev2 : null,
          prev: prev2 || null,
          high: null, low: null, open: null,
          at: Date.now(), src: 'tx'
        };
        continue;
      }
      const f = m[2].split(',');
      const price = +f[0];
      if (!(price > 0)) continue;
      const a = U.get(k);
      const sc = a.pxScale || 1;
      const prev = +f[7] || 0;
      const pct = isFinite(+f[1]) ? +f[1] : (prev ? (price - prev) / prev * 100 : 0);
      out[k] = {
        price: price * sc,
        pct: pct,
        chg: prev ? (price - prev) * sc : null,
        prev: prev ? prev * sc : null,
        high: +f[4] ? +f[4] * sc : null,
        low: +f[5] ? +f[5] * sc : null,
        open: +f[8] ? +f[8] * sc : null,
        at: Date.now(),
        src: 'tx'
      };
    }
    txCache.set(ck, { t: Date.now(), d: out });
    return out;
  }

  /* v287：东财批量报价失败时的腾讯兜底。
   * 背景：em 组约 79 个品种原本只有东财一个报价源，getJSON 抛错时
   * `catch(e){}` 什么都不做 → 缓存里的旧价继续被当成实时价显示，
   * 活线还每 8 秒用这个旧价续点，看起来「价格在走」其实根本没刷新。
   * 这里只对**能由 secid 推导腾讯代码**的品种（A股/港股，实测 31 个）
   * 补一次真实报价，带 at=Date.now()、src='tx'；拿不到的品种绝不编数，
   * 由 status 明确报失败，界面显示「上次更新」。
   * 不复制 txQuote：那个依赖 universe 的 txSym 字段，em 组没有。 */
  async function emFallbackTx(keys, out) {
    const map = {}, syms = [];
    keys.forEach(k => {
      if (out[k]) return;
      const code = txStockCode(k);
      if (!code) return;
      map[code] = k;
      syms.push(code);
    });
    if (!syms.length) return 0;
    const r = await fetch(TX_Q + syms.join(','), { cache: 'no-store' });
    if (!r.ok) throw new Error('tx-fallback HTTP ' + r.status);
    const buf = await r.arrayBuffer();
    let txt;
    try { txt = new TextDecoder('gbk').decode(buf); }
    catch (e) { txt = new TextDecoder().decode(buf); }
    const re = /v_([a-zA-Z0-9._]+)="([^"]*)"/g;
    let m, n = 0;
    while ((m = re.exec(txt))) {
      const k = map[m[1]];
      if (!k) continue;
      const f = m[2].split('~');
      if (f.length < 5) continue;              // 逗号格式是商品，这里不处理
      const price = +f[3], prev = +f[4];
      if (!(price > 0)) continue;
      out[k] = {
        price: price,
        pct: prev ? (price - prev) / prev * 100 : 0,
        chg: prev ? price - prev : null,
        prev: prev || null,
        high: null, low: null, open: null,
        at: Date.now(), src: 'tx'
      };
      n++;
    }
    return n;
  }

  /* v291：东财批量报价失败时的第三/四级兜底（第一级是 emFallbackTx 腾讯）。
   * 背景：东财 push2 间歇故障（实测 http=000/连接直接断），此时 A股/美股/港股
   * 有腾讯兜底，但美债/外汇/商品/亚太指数/台股原本无路可走。
   * 穷举实测（tools/test_quote_coverage.py，95 品种 × 7 源）确认：
   *   · TV scanner 对 94 个 tv 符号一次 POST 全部返回（唯一例外 TVC:TWII，
   *     已实测确认该符号在 scanner 不存在）→ 批量兜底首选，CORS 开放；
   *   · 延迟口径由 update_mode 给出：streaming=真实时，delayed_streaming_600/
   *     900/1200 = 官方延迟 10/15/20 分钟，报价对象上带 delayed 秒数；
   *   · 台湾加权（TWII）腾讯/新浪/TV 全无免费符号，只有 Yahoo ^TWII 可用
     *     （实测 2340），走 yahooBars 末点兜底。
   * 两级都只填 out 里还缺的 key，绝不覆盖腾讯已拿到的实时价。 */
  async function tvScanFallback(keys, out) {
    const want = keys.filter(k => !out[k] && U.get(k) && U.get(k).tv);
    if (!want.length) return 0;
    const body = JSON.stringify({
      symbols: { tickers: want.map(k => U.get(k).tv), query: { types: [] } },
      columns: ['close', 'change', 'update_mode']
    });
    const res = await fetch(TV_SCAN, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' },
      body: body, cache: 'no-store'
    });
    if (!res.ok) throw new Error('TV fallback HTTP ' + res.status);
    const d = await res.json();
    const byTv = {};
    (d.data || []).forEach(it => { if (it && it.s) byTv[it.s] = it.d; });
    let n = 0;
    want.forEach(k => {
      const a = U.get(k);
      const arr = byTv[a.tv];
      if (!arr || !isFinite(Number(arr[0])) || !(Number(arr[0]) > 0)) return;
      const price = Number(arr[0]);
      const pct = isFinite(Number(arr[1])) ? Number(arr[1]) : 0;
      const dm = /_(\d+)$/.exec(String(arr[2] || ''));
      out[k] = {
        price: price,
        pct: pct,
        chg: null, prev: null, high: null, low: null, open: null,
        at: Date.now(), src: 'tv',
        delayed: dm ? +dm[1] : 0        // 官方延迟口径（秒）；streaming 为 0
      };
      n++;
    });
    return n;
  }

  async function yahooQuoteFallback(keys, out) {
    const want = keys.filter(k => !out[k] && U.get(k) && U.get(k).yh);
    if (!want.length) return 0;
    let n = 0;
    for (const k of want) {
      try {
        const y = await yahooBars(U.get(k).yh, '5m', '1d');
        if (!y.points.length) continue;
        const last = y.points[y.points.length - 1];
        const prev = y.prevClose || y.points[0].close;
        if (!(last.close > 0)) continue;
        out[k] = {
          price: last.close,
          pct: prev ? (last.close - prev) / prev * 100 : 0,
          chg: prev ? last.close - prev : null,
          prev: prev || null,
          high: null, low: null, open: null,
          at: Date.now(), src: 'yahoo'
        };
        n++;
      } catch (e) { /* Yahoo 偶发 429，不重试，宁缺毋假 */ }
    }
    return n;
  }

  /* ---------------- CNBC（VIX 实时源 + 1 分钟线） ----------------
   * VIX 这个指数很特殊：CBOE 官方 cdn-api 的路径本身就叫 delayed_quotes（延 15 分钟），
   * Yahoo ^VIX 实测滞后 912 秒，TradingView CBOE:VIX 是 delayed_streaming_900 ——
   * 免费源里只有 CNBC 是真实时的（quote.cnbc.com 的 last_time 与当前时刻一致），
   * 而且它 CORS 全开、图表接口还给 1 分钟线，所以报价和分时都换过来。
   * 日 K 继续用 CBOE（cboeDaily），那边日线是准的、历史也长。 */
  const CNBC_QUICK = 'https://quote.cnbc.com/quote-html-webservice/quote.htm'
    + '?symbols=__SYM__&requestMethod=quick&noform=1&partnerId=2&fund=1&exthrs=1&output=json';
  const CNBC_CHART = 'https://ts-api.cnbc.com/harmony/app/charts/1D.json'
    + '?symbol=__SYM__&events=1&lang=en-US';
  /* v359：VIX 日K 主源。CBOE historical 在浏览器里被 CORS 拦（实测
   * Failed to fetch），同源代理 404 / workers.dev 国内不可达 → 日K 一直空白。
   * CNBC 1Y 直连 200、CORS 全开、514 根日线（2024-11 起），够日/周/月K 用。 */
  const CNBC_DAILY = 'https://ts-api.cnbc.com/harmony/app/charts/1Y.json'
    + '?symbol=__SYM__&events=1&lang=en-US';
  const cnbcCache = new Map();
  const cnbcDailyCache = new Map();
  const usMinCache = new Map();   /* v791：cnbcUsMinutes 30s 缓存 */
  const cnbc5dCache = new Map();  /* v814：CNBC 5D 端口载荷缓存（6h，night-only 补回常规段用） */

  /** CNBC 1D 会跨日：休市时常见「上一交易日几百根完整曲线 + 最新日几根孤立平点」。
   *  v227 的老逻辑只取「日期最大」那一天 —— 2026-11-15 实测返回
   *  11-13 共 703 根 + 11-14 只有 3 根且全是一个价 → 图上就剩一条横线。
   *  改为：最新日 ≥30 根用它（正常盘中/收盘），否则取根数最多的那一天
   *  （最近一个完整交易日），保证周末休市也能看到完整走势。 */
  /* v374【按「场次」而不是「日期」切分】原来按 tradeTime 的日期分组、只留最新日 ——
   * 但**美股一场横跨北京两个日期**（22:30–23:59 属于 D，00:00–05:00 属于 D+1），
   * 只留最新日就把前半段整段切掉：用户实测纳指分时首点 00:34、末点 05:00，
   * 只有 266 分钟，而轴按 390 分钟（22:30→05:00）铺 → 右侧留白一大截。
   * 改成按「相邻点间隔 >30 分钟视为换场」切段，取点数最多的一段：
   *   · 美股一场（22:30→05:00 连续）完整保留；
   *   · VIX 周末那 3 个孤立平点与主段断开，自动被排除（v359 的坑同样覆盖）。 */
  function pickDayBars(bars, preferLatest) {
    const rows = [];
    for (const b of bars) {
      let abs = 0;
      /* v398【美债 charts/1D 无 tradeTime 字符串】VIX 的 charts/1D 带
       * tradeTime='YYYYMMDDHHMMSS'，但美债 US5Y/10Y/30Y 只给 tradeTimeinMills
       * （毫秒时间戳），旧代码只认 tradeTime → 全被过滤 → pickDayBars 返回空
       * → cnbcIntraday 抛 'cnbc empty' → 落 Yahoo 周五旧线（用户截图根因）。
       * 两种字段都兼容：优先 tradeTimeinMills，回退 tradeTime 字符串。 */
      const ms = +(b.tradeTimeinMills || 0);
      if (ms > 0) {
        abs = Math.floor(ms / 60000);
      } else {
        const s = String(b.tradeTime || '');
        if (s.length < 12) continue;
        const y = +s.slice(0, 4), mo = +s.slice(4, 6), d = +s.slice(6, 8);
        const hh = +s.slice(8, 10), mi = +s.slice(10, 12);
        if (!y || !mo || !d || !isFinite(hh) || !isFinite(mi)) continue;
        abs = Date.UTC(y, mo - 1, d, hh, mi) / 60000;
      }
      rows.push({ abs: abs, b: b });
    }
    if (!rows.length) return [];
    rows.sort((a, z) => a.abs - z.abs);
    const segs = [];
    let cur = [rows[0]];
    for (let i = 1; i < rows.length; i++) {
      if (rows[i].abs - rows[i - 1].abs <= 30) cur.push(rows[i]);
      else { segs.push(cur); cur = [rows[i]]; }
    }
    segs.push(cur);
    /* v598/v791【盘中选最新段而非最长段 + 忽略单点杂段】
     * v598 旧逻辑只看「最后一段」cur：若最新尾段是 1 根单点杂点（CNBC .SPX 实测
     * 12-16 18:35 / 12-15 18:35 各带 1 根），<5 → 回退「最长段 best」；而 12-15 与
     * 12-16 都是 412 根打平，`>` 不替换 → 选到 12-15（两天前）→ SPX 盘前显示旧场次。
     * v791：preferLatest=true 时从后往前找「≥5 根」的最后一个有效段（忽略单点尾段）；
     * 并列（同长）一律取靠后的交易日（>=）。preferLatest 省略/false（美债 24h）仍取最长段。 */
    if (preferLatest) {
      for (let i = segs.length - 1; i >= 0; i--) {
        if (segs[i].length >= 5) return segs[i].map(x => x.b);
      }
    }
    let best = segs[0];
    for (let i = 1; i < segs.length; i++) {
      if (segs[i].length >= best.length) best = segs[i];
    }
    return best.map(x => x.b);
  }

  /** CNBC 1Y 日线：tradeTime = YYYYMMDD000000（美东日），转成站内 tDay 口径。 */
  async function cnbcDaily(sym) {
    const ck = 'd:' + sym;
    const hit = cnbcDailyCache.get(ck);
    if (hit && Date.now() - hit.t < 6 * 3600e3) return hit.d;
    const url = CNBC_DAILY.replace('__SYM__', encodeURIComponent(sym));
    const rows = await cnbcRetry(async () => {
      const d = await cnbcJSON(url);
      const bars = ((d && d.barData) || {}).priceBars || [];
      const out = [];
      for (const b of bars) {
        const s = String(b.tradeTime || '');
        if (s.length < 8) continue;
        const c = +b.close;
        if (!(c > 0)) continue;
        const iso = s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8);
        out.push({ time: tDay(iso), open: +b.open || c, high: +b.high || c,
                   low: +b.low || c, close: c, volume: +b.volume || 0 });
      }
      out.sort((x, y) => x.time - y.time);
      if (out.length < 20) throw new Error('cnbc daily too few');
      return dedupe(out);
    }, 2);
    cnbcDailyCache.set(ck, { t: Date.now(), d: rows });
    return rows;
  }

  /** CNBC 有两个坑（实测）：
   *  ① 首次冷启动要 10 秒左右，偶尔直接回 **HTTP 200 但 priceBars 为空**；
   *  ② 偶发 SSL 断流。
   *  两者都会让 VIX 退回 15 分钟延时的 CBOE，所以把「取数 + 校验」整体放进重试，
   *  空包也要重试（只包 fetch 是不够的 —— 空包不抛异常）。
   *  v358：冷启动慢的主体是 CNBC 服务端，不是本站；这里把重试间隔压到
   *  250/600ms，并给每次直连加 4.5s 硬闸（见 cnbcJSON），避免「3 次 × 无限等」
   *  叠加成详情页十几秒白屏。另在 boot() 后后台预热，点进去直接命中缓存。 */
  async function cnbcRetry(fn, tries) {
    const n = tries || 3;
    let lastErr = null;
    for (let i = 0; i < n; i++) {
      try { return await fn(); }
      catch (e) {
        lastErr = e;
        if (i < n - 1) await new Promise(r => setTimeout(r, 250 + i * 350));
      }
    }
    throw lastErr || new Error('cnbc fail');
  }

  async function cnbcQuoteOne(sym) {
    const ck = 'q:' + sym;
    const hit = cnbcCache.get(ck);
    /* v358：报价缓存 8s→20s，配合后台预热让详情头部秒出；
     * 实时性由 withLiveTip / 下一轮刷新保证，20s 内不会有过期价混进图里。 */
    if (hit && Date.now() - hit.t < 20000) return hit.d;
    const url = CNBC_QUICK.replace('__SYM__', encodeURIComponent(sym));
    const x = await cnbcRetry(async () => {
      const d = await cnbcJSON(url);
      const arr = ((d && d.QuickQuoteResult) || {}).QuickQuote || [];
      const y = arr[0];
      if (!y) throw new Error('cnbc no quote');
      if (!(cnbcNum(y.last) > 0)) throw new Error('cnbc bad price');
      return y;
    });
    const price = cnbcNum(x.last);
    const chg = cnbcNum(x.change);
    const pct = cnbcNum(x.change_pct);
    const prev = (chg != null) ? price - chg : (pct != null ? price / (1 + pct / 100) : null);
    const out = {
      price: price,
      prev: prev,
      chg: chg,
      pct: pct != null ? pct : (prev ? (price - prev) / prev * 100 : 0),
      open: cnbcNum(x.open),
      high: cnbcNum(x.high),
      low: cnbcNum(x.low),
      at: Date.now(),
      src: 'cnbc'
    };
    cnbcCache.set(ck, { t: Date.now(), d: out });
    return out;
  }

  /** CNBC 1D 分钟线：bar 的 tradeTimeinMills 是**真实 epoch**，
   *  而全站时间轴约定是「北京时间墙上时间装进 UTC 分量」，所以要 +8h。 */
  /* v598：preferLatest=true 时 pickDayBars 取「最新一段」而非「最长一段」。
   * 盘中品种（VIX/美股指数/OTC ADR）今天只走半场必然短于昨天整场，
   * 旧的最长段策略在盘中永远选到昨天 → 被新鲜度防线拦 → 全显示缓存。
   * 默认 true；唯一例外是美债（rate, 24h）：它的既有行为就是显示
   * 「上一场完整分时」（24h 品种收盘后才换场），两处调用显式传 false 保持不变。 */
  async function cnbcIntraday(sym, preferLatest) {
    const _pl = preferLatest !== false;
    const ck = 'm:' + sym + (_pl ? '|L' : '');
    const hit = cnbcCache.get(ck);
    /* v358：1D 分钟线缓存 15s→45s（分钟线本身天然慢 0~1 分钟，
     * 线尾由 withLiveTip 用实时报价补点，45s 复用不会造成价格滞后）。 */
    if (hit && Date.now() - hit.t < 45000) return hit.d;
    const url = CNBC_CHART.replace('__SYM__', encodeURIComponent(sym));
    const pts = await cnbcRetry(async () => {
      const d = await cnbcJSON(url);
      const bars = ((d && d.barData) || {}).priceBars || [];
      if (!bars.length) throw new Error('cnbc no bars');   // 空包 → 重试
      /* 1D 会把「上一场收盘那一根」也带上（VIX 实测首根是前一天 15:18），
       * 只留最后一个交易日的，否则分时图左端会挂一个孤零零的点。 */
      /* v359：不再按「日期最大」硬切，改选最近一个完整交易日（见 pickDayBars） */
      const acc = [];
      for (const b of pickDayBars(bars, _pl)) {
        const ms = +b.tradeTimeinMills;
        if (!(ms > 0)) continue;
        const c = +b.close;
        if (!(c > 0)) continue;
        const t = Math.floor((ms + 8 * 3600e3) / 60000) * 60;
        acc.push({
          time: t,
          open: +b.open || c, high: +b.high || c, low: +b.low || c, close: c,
          volume: +b.volume || 0
        });
      }
      if (!acc.length) throw new Error('cnbc empty');
      acc.sort((x, y) => x.time - y.time);
      return acc;
    });
    const out = { points: pts };
    cnbcCache.set(ck, { t: Date.now(), d: out });
    return out;
  }

  /* ============ v791【美股个股/ETF 分时：CNBC 同源分段·第一优先】============
   * v790 尽调实锤：手机端 api.nasdaq.com 四通道全灭（直连 CORS、线上 /__proxy→
   * nasdaq 403、jina 401、代理池挂）；CNBC 1D 兜底又无 seg → ①v727 拿不更新的
   * 腾讯昨收报价误杀（盘前涨跌>2% 必判 preflight mixed series）②无 seg 杂段
   * （隔夜/纯盘前）被当常规分时画进缩略图。改：同源一次取 CNBC 1D 原始 bars，
   * 按美东墙上时钟直接切段（不跨源拼接、不走 pickDayBars）：
   *   04:00 ≤ etMin < 09:30 → pre ；09:30 ≤ etMin < 16:00 → reg ；
   *   16:00 ≤ etMin < 20:00 → post ；20:00–04:00 隔夜点剔除（不混入普通盘前段）。
   * 段选取（today=美东当前日，regDay=最新含 reg 点的美东交易日）：
   *   today >  regDay（盘前/开盘前）→ regDay 的 reg + today 的 pre
   *   today === regDay（盘中/盘后）  → today 的 pre + reg + post
   * time 统一站内口径 floor((ms + 8h)/60s)*60（北京墙上时间装进 UTC）。
   * 返回 { points, preClose, regClose, ext:true, src:'cnbc' }。 */
  /* v792【五槽分类 + 按时段精确组装 + 夜盘】21:00–23:59 ET → nightEve（当日），
   * 00:00–03:59 ET → nightMorn（当日）；两者 seg 均记 'pre' 但 etMin 保留真值供
   * charts.js isNightPt 区分「夜盘 / 盘前 / 盘后」。20:00–20:59 ET 清算窗口剔除。
   * 组装（nowEtMin=当前美东分钟；wd 由 today 推当前美东星期；周末强制回看）：
   *   夜盘（周日21:00–周四23:59 / 周一至周五00:00–03:59，非周五晚/周六全天）：
   *     nowEtMin >= 1260 → regDay.reg + today.nightEve
   *     nowEtMin <  240  → regDay.reg + prevDay(today).nightEve + today.nightMorn
   *   盘前 240≤nowEtMin<570  → regDay.reg + prevDay.nightEve + today.nightMorn + today.pre（v826：并入隔夜）
   *   盘中 570≤nowEtMin<960  → today.reg（尚无则 regDay.reg）
   *   盘后/清算/休市回看      → regDay.reg + regDay.post
   * ext = 实际输出点集是否含 pre/post（OTC ADR 如 KXIAY 无延展数据 → false）。 */
  function cnbcUsSegments(bars, today, nowEtMin, fallbackRegClose) {
    try {
      const arr = Array.isArray(bars) ? bars : [];
      if (!arr.length) return null;
      const dayFmt = fmtOf('en-CA', 'America/New_York', { year: 'numeric', month: '2-digit', day: '2-digit' });
      const hmFmt = fmtOf('en-GB', 'America/New_York', { hour: '2-digit', minute: '2-digit', hour12: false });
      const nowD = (nowEtMin == null || !isFinite(+nowEtMin)) ? new Date() : null;
      if (!today && nowD) today = dayFmt.format(nowD);
      /* v793：部分旧安卓 WebView ICU 会把 00:00–00:59 格式化成 "24:xx" → 小时 24 归一为 0，
       * 否则 24*60+xx 落到 1440+ 被当隔夜/剔除（夜盘丢段）。 */
      const _hh24 = (h) => { const x = +h; return x === 24 ? 0 : x; };
      if (nowEtMin == null || !isFinite(+nowEtMin)) {
        const hmN = hmFmt.format(nowD);
        nowEtMin = _hh24(hmN.slice(0, 2)) * 60 + (+hmN.slice(3, 5));
      }
      nowEtMin = +nowEtMin;
      const byDay = new Map();
      for (const b of arr) {
        const ms = +((b && b.tradeTimeinMills) || 0);
        const c = +((b && b.close) || 0);
        if (!(ms > 0) || !(c > 0)) continue;
        const dt = new Date(ms);
        const day = dayFmt.format(dt);
        const hm = hmFmt.format(dt);
        const etMin = _hh24(hm.slice(0, 2)) * 60 + (+hm.slice(3, 5));
        let slot = '';
        if (etMin >= 1260) slot = 'nightEve';                      /* 21:00–23:59 ET */
        else if (etMin < 240) slot = 'nightMorn';                  /* 00:00–03:59 ET */
        else if (etMin >= 240 && etMin < 570) slot = 'pre';        /* 04:00–09:30 ET */
        else if (etMin >= 570 && etMin < 960) slot = 'reg';        /* 09:30–16:00 ET */
        else if (etMin >= 960 && etMin < 1200) slot = 'post';      /* 16:00–20:00 ET */
        else continue;                        /* 20:00–20:59 ET 清算窗口剔除 */
        let g = byDay.get(day);
        if (!g) { g = { pre: [], reg: [], post: [], nightEve: [], nightMorn: [] }; byDay.set(day, g); }
        const seg = slot === 'reg' ? 'reg' : (slot === 'post' ? 'post' : 'pre');
        g[slot].push({
          time: Math.floor((ms + 8 * 3600e3) / 60000) * 60,
          open: +(b.open || c), high: +(b.high || c), low: +(b.low || c), close: c,
          volume: +(b.volume || 0), seg: seg, etMin: etMin
        });
      }
      let regDay = '';
      byDay.forEach((g, day) => { if (g.reg.length && day > regDay) regDay = day; });
      /* v813【周一纯夜盘】CNBC 1D 滚动窗口周一（美东周日晚~周一凌晨）会把上周五
       * 常规段挤出去（reg 0 根、只剩 200+ 根夜盘点）——旧逻辑在此直接返回 null，
       * 详情降级 Yahoo 旧常规场、「夜盘分时」按钮消失，与列表夜盘价割裂（12-21 用户截图实测）。
       * 修复：无 reg 段但夜盘点非空、且调用方给了 fallbackRegClose（报价缓存里的
       * 最近常规收盘价）时，返回纯夜盘结构：全部夜盘点 seg='pre'，regClose/prevClose
       * 都=fallbackRegClose，ext=true、nightOnly=true、mode='night-only' ——
       * 详情夜盘涨跌幅与列表口径一致（以上周五常规收盘为基准）。
       * 未传 fallback 仍返回 null（绝不编造基准价）。 */
      if (!regDay) {
        if (!(fallbackRegClose > 0)) return null;
        const nightPts = [];
        /* v815【周一/长假后首个交易日 04:00–09:30 ET 盘前不丢点】1D 窗口无任何 reg 点
         * 时（周一 00:00–09:30 ET，周五常规段已滚出 24h 窗口、当天 reg 尚未出现）走本
         * 降级分支。原只收 nightEve+nightMorn（止于 03:59 ET）→ 今晨 04:00 ET 起的 99 个
         * 盘前实时点被整段丢弃，v814 的 5D 拼接又只补 reg 段 → 末点停在凌晨 03:5x →
         * cnbcUsExtOf 判 night=true+staleMin≈120 → 列表「夜盘 xxx · N小时前」（12-21 真机
         * 截图）。并入 g.pre（04:00–09:30 ET 槽）：末点回到盘前实时点（night=false,
         * staleMin≈0）→ 列表切「盘前 xxx · +X.XX%」。爆炸半径仅周一盘前：夜盘场内
         * g.pre 为空不受影响；09:30 后当日 reg 点出现 regDay 非空自动走正常分支。 */
        byDay.forEach((g) => { nightPts.push.apply(nightPts, g.nightEve.concat(g.nightMorn, g.pre)); });
        nightPts.sort((x, y) => x.time - y.time);
        if (nightPts.length < 2) return null;
        return { pts: nightPts, regDay: '', regClose: fallbackRegClose,
          prevClose: fallbackRegClose, ext: true, nightOnly: true, mode: 'night-only' };
      }
      const g0 = byDay.get(regDay);
      const todayStr = String(today);
      const gt = byDay.get(todayStr);
      const wd = new Date(todayStr + 'T12:00:00Z').getUTCDay();   /* 0=周日 … 6=周六 */
      const isNightWin = (wd === 0 && nowEtMin >= 1260)
        || (wd >= 1 && wd <= 4 && (nowEtMin >= 1260 || nowEtMin < 240))
        || (wd === 5 && nowEtMin < 240);
      const prevDate = (ds) => { const d = new Date(ds + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); };
      let pts = [];
      let mode = '';
      if (isNightWin) {
        if (nowEtMin >= 1260) {
          pts = g0.reg.concat(gt ? gt.nightEve : []);
          mode = 'night-eve';
        } else {
          const gp = byDay.get(prevDate(todayStr));
          pts = g0.reg.concat(gp ? gp.nightEve : [], gt ? gt.nightMorn : []);
          mode = 'night-morn';
        }
      } else if (wd === 0 || wd === 6) {
        pts = g0.reg.concat(g0.post);
        mode = 'post';
      } else if (nowEtMin >= 240 && nowEtMin < 570) {
        /* v826【盘前并入隔夜】04:00 ET 从夜盘窗口切到盘前时，原实现只拼 reg + today.pre
         * → 隔夜段（prevDay.nightEve 21:00–23:59 + today.nightMorn 00:00–03:59 ET）
         * 被整段丢弃：黄线从北京 17:00（04:00 ET）才起画，与按钮文案「隔夜/盘前分时」
         * 不符（12-22 ASML 实测丢 193 个隔夜点）。把隔夜两段拼在 gt.pre 之前，
         * 与 night-morn 分支（00:00–04:00 ET）在 04:00 边界前后连续。 */
        const gpPre = byDay.get(prevDate(todayStr));
        pts = g0.reg.concat(gpPre ? gpPre.nightEve : [], gt ? gt.nightMorn : [], gt ? gt.pre : []);
        mode = 'pre';
      } else if (nowEtMin >= 570 && nowEtMin < 960) {
        if (gt && gt.reg.length) { pts = gt.reg; mode = 'regular'; }
        else { pts = g0.reg.concat(g0.post); mode = 'post'; }   /* 节假日无 reg → 回看上一交易日 */
      } else {
        pts = g0.reg.concat(g0.post);
        mode = 'post';
      }
      if (!pts.length) return null;
      pts.sort((x, y) => x.time - y.time);
      let prevDay = '';
      byDay.forEach((g, day) => { if (g.reg.length && day < regDay && day > prevDay) prevDay = day; });
      const prevClose = prevDay ? byDay.get(prevDay).reg[byDay.get(prevDay).reg.length - 1].close : 0;
      const regClose = g0.reg[g0.reg.length - 1].close;
      const hasExt = pts.some(p => p.seg === 'pre' || p.seg === 'post');
      return { pts: pts, regDay: regDay, regClose: regClose, prevClose: prevClose, ext: hasExt, mode: mode };
    } catch (e) { return null; }
  }
  async function cnbcUsMinutes(sym, key) {
    const symU = String(sym || '').toUpperCase();
    if (!symU) return null;
    const ck = 'us:' + symU;
    const hit = usMinCache.get(ck);
    if (hit && Date.now() - hit.t < 30000) return hit.d;
    const url = CNBC_CHART.replace('__SYM__', encodeURIComponent(symU));
    const d = await cnbcJSON(url);
    const bars = ((d && d.barData) || {}).priceBars || [];
    if (!bars.length) throw new Error('cnbc-us no bars');
    const _nowD = new Date();
    const today = fmtOf('en-CA', 'America/New_York', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(_nowD);
    const _hmN = fmtOf('en-GB', 'America/New_York', { hour: '2-digit', minute: '2-digit', hour12: false }).format(_nowD);
    const _hhN = (+_hmN.slice(0, 2) === 24) ? 0 : (+_hmN.slice(0, 2));   /* v793：24:xx → 00:xx */
    const _nowEtMin = _hhN * 60 + (+_hmN.slice(3, 5));
    /* v813：纯夜盘兜底基准 —— 报价缓存里的最近常规收盘价（休市时即上一场收盘，
     * 如周一凌晨 MU=806.37）；缓存缺失再退 CNBC 载荷自带的 previous_day_closing。 */
    /* v814：静态常规收盘字段优先 —— q.regClose/q.prevClose/q.prev 均为「昨收」
     * 语义的静态字段（腾讯链 f[7] 周一夜盘=上周五收盘），不会被 v310 同源校准
     * 反写；q.price 是动态字段，夜盘场景曾被 v310 反写成夜盘尾点（v813 列表
     * +0.00% 根因），现只作最后兜底。 */
    let _fbReg = 0;
    try {
      const _q0 = cachedQuote(key);
      if (_q0) {
        if (_q0.regClose > 0) _fbReg = _q0.regClose;
        else if (_q0.prevClose > 0) _fbReg = _q0.prevClose;
        else if (_q0.prev > 0) _fbReg = _q0.prev;
        else if (_q0.price > 0) _fbReg = _q0.price;
      }
    } catch (eFb0) {}
    if (!(_fbReg > 0)) {
      try {
        const _pdcRaw = (d && d.previous_day_closing != null) ? d.previous_day_closing
          : ((d && d.barData && d.barData.previous_day_closing) || 0);
        const _pdc = parseFloat(_pdcRaw);
        if (isFinite(_pdc) && _pdc > 0) _fbReg = _pdc;
      } catch (eFb1) {}
    }
    let sgm = cnbcUsSegments(bars, today, _nowEtMin, _fbReg);
    /* v814【5D 补回周一常规分时】night-only 命中（CNBC 1D 载荷周一凌晨只剩周日夜盘场，
     * 上周五常规段被源端滚出）时，补拉一次 CNBC 5D 端口（5 分钟粒度、实测 200 OK
     * 1650 根含完整上周五 reg 段，2026-12-21 探测），复用 cnbcUsSegments 喂 5D bars
     * 得到「周五 reg + 夜盘」结构，把其中 reg 段拼回夜盘段之前；regClose/prevClose
     * 升级为真实收盘末点（比 fallback 更准）。6h 缓存避免重复拉取 248KB 载荷。
     * 补拉失败维持 v813 纯夜盘降级不变。 */
    if (sgm && sgm.nightOnly) {
      try {
        const ck5 = '5d:' + symU;
        const hit5 = cnbc5dCache.get(ck5);
        let bars5 = (hit5 && Date.now() - hit5.t < 6 * 3600e3) ? hit5.d : null;
        if (!bars5) {
          const url5 = CNBC_CHART.replace('1D.json', '5D.json').replace('__SYM__', encodeURIComponent(symU));
          const d5 = await cnbcJSON(url5);
          bars5 = ((d5 && d5.barData) || {}).priceBars || [];
          cnbc5dCache.set(ck5, { t: Date.now(), d: bars5 });
        }
        if (bars5.length) {
          const sgm5 = cnbcUsSegments(bars5, today, _nowEtMin, _fbReg);
          if (sgm5 && sgm5.regDay && sgm5.regClose > 0) {
            const regPts = sgm5.pts.filter(function (p) { return p.seg === 'reg'; });
            if (regPts.length >= 2) {
              sgm = {
                pts: regPts.concat(sgm.pts),
                regDay: sgm5.regDay,
                regClose: sgm5.regClose,
                prevClose: (sgm5.prevClose > 0) ? sgm5.prevClose : sgm.prevClose,
                ext: sgm.ext, nightOnly: false, mode: 'night-restored'
              };
            }
          }
        }
      } catch (e5d) { /* 补拉失败维持纯夜盘降级 */ }
    }
    if (!sgm || sgm.pts.length < 2) throw new Error('cnbc-us no session');
    let preClose = sgm.prevClose;
    if (!(preClose > 0)) {
      try { preClose = sanePrev(key, (cachedQuote(key) || {}).prev, sgm.regClose) || sgm.regClose; }
      catch (e) { preClose = sgm.regClose; }
    }
    /* v792：ext 不再无条件 true —— 严格按实际输出点集判定（KXIAY 0 延展点 → false，
     * 不亮「盘前/盘后/夜盘分时」按钮、不切零轴）。 */
    /* v794b【最近延展末点兜底】夜盘/清算窗口（nowEtMin≥1260 或 <240）下
     * cnbcUsSegments 走 night-eve/night-morn 视角，同日盘后点（16:00–20:00）会被
     * 剔除 → sgm.ext=false → 无夜盘成交品种连「最近盘后价」都拿不到（gateRec 的
     * stale 回落收不到数据）。这里不改详情主链 points，只额外用「盘后回看视角」
     * （nowEtMin=1000 → mode=post）再切一次，附在 extPts 上，供 cnbcUsExtOf 在
     * expectSeg=null（closed / 夜盘窗口）时回落取最近延展末点。 */
    let extPts = null;
    if (!sgm.ext) {
      try {
        const sg2 = cnbcUsSegments(bars, today, 1000);
        if (sg2 && sg2.ext && sg2.pts.length) extPts = sg2.pts;
      } catch (eX2) { /* 回看兜底失败不影响主链 */ }
    }
    const out = { points: sgm.pts, preClose: preClose || sgm.regClose, regClose: sgm.regClose,
      ext: !!sgm.ext, src: 'cnbc', regSrc: 'cnbc',
      nightOnly: !!sgm.nightOnly, mode: sgm.mode || '' };
    if (extPts) out.extPts = extPts;
    /* v793/v794【夜盘能力补记】返回点集里含夜盘点（21:00–23:59 / 00:00–03:59 ET）且 key 非空
     * → markUsNightCap 标记夜盘能力（不进列表、从搜索/快讯直接进详情时按钮也正确）；
     * v794 再补 noteUsNightData（末点 ET 日期+分钟），恢复 judgeUsNight 第三层
     * 「20 分钟无成交 → 无成交」判定——此前只有已死的 nasdaqMinutes 在记，
     * _us235Data 恒空 → 薄品种夜盘停成交仍恒显「隔夜」。 */
    try {
      const _np = key ? sgm.pts.filter(p => p.seg === 'pre' && (+p.etMin >= 1260 || +p.etMin < 240)).pop() : null;
      if (_np && w.Session) {
        if (w.Session.markUsNightCap) w.Session.markUsNightCap(key);
        if (w.Session.noteUsNightData) {
          const _nd = new Date(_np.time * 1000 - 8 * 3600e3);
          w.Session.noteUsNightData(key,
            new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(_nd),
            _np.etMin);
        }
      }
    } catch (eNc) { /* 标记失败不影响分时返回 */ }
    usMinCache.set(ck, { t: Date.now(), d: out });
    return out;
  }
  /* v791：列表延展报价（盘前/盘后价）改用 cnbcUsMinutes 同源末点；不再打
   * 已失效的 nasdaqExtOf（线上 403 每次白等 5s）。expectSeg=本场时段，非本场残留拒。 */
  async function cnbcUsExtOf(sym, expectSeg, key) {
    try {
    const c = await cnbcUsMinutes(sym, key);
    let pts = (c && c.points) || [];
    /* v794b：expectSeg=null（closed 清算窗口 / 夜盘窗口回看）且主链点集末点是 reg
     * （夜盘视角剔掉了同日盘后点）→ 回落 extPts（盘后回看视角）取最近延展末点。 */
    if (expectSeg == null && c && c.extPts && c.extPts.length
      && (!pts.length || !pts[pts.length - 1].seg || pts[pts.length - 1].seg === 'reg')) {
      pts = c.extPts;
    }
    if (!pts.length) return null;
      const last = pts[pts.length - 1];
      if (!last.seg || last.seg === 'reg') return null;
      if (expectSeg && last.seg !== expectSeg) return null;
      /* v792：夜盘末点（21:00–23:59 / 00:00–03:59 ET）统一标 night:true（文案 夜盘） */
      const night = !!(last.seg === 'pre' && (+last.etMin >= 1260 || +last.etMin < 240));
      /* v791b：盘前/盘后涨跌基准 = 最近一次常规收盘 regClose（regDay 的 reg 末点）；
       * c.preClose 是「上一场常规分时」自身的昨收，拿它算盘前会多算一天的涨幅
       * （实测 ASML 盘前 +8.03% 应为 +3.36%）。 */
      const base = c.regClose || c.preClose;
      if (!(base > 0) || !(last.close > 0)) return null;
      /* v794：末点距当前分钟数（pts.time = 真实epoch秒 + 8h 北京偏移）——
       * 清算窗口/休市回看的最近延展价供 extLabel 追加时间标注，不误导为实时。 */
      const staleMin = Math.max(0, Math.round((Date.now() / 1000 + 8 * 3600 - last.time) / 60));
      return {
        phase: last.seg, night: night, price: last.close,
        pct: (last.close - base) / base * 100, chg: last.close - base, base: base,
        prevClose: c.preClose,
        regularPct: c.preClose ? (base - c.preClose) / c.preClose * 100 : null,
        staleMin: staleMin,
        src: 'cnbc', at: Date.now()
      };
    } catch (e) { return null; }
  }

  /* v284：美股**指数**分时改用 CNBC 1D 分钟线。
   * 2026-11-12 实测：`.SPX` 当日 09:30→13:07 ET 共 218 根，逐分钟、价格量级与报价一致
   * （last=7631.83，图末 7631.74）；而东财 push2his 当天 0 字节断连 / 403。
   * 只取最后一日的常规时段（09:30–16:00 ET）：1D 序列里还混着盘前盘后，
   * 指数分时按 390 格铺 X 轴，混进延展段会让「线只走一半」。
   * `tradeTime` 对美股指数是**美东墙上时间**（20261111093000 = 09:30 ET），
   * 可直接按 0930–1600 切片；时间戳换成全站的「北京墙上时间装进 UTC」口径（+8h）。 */
  const idxMinCache = new Map();
  async function cnbcIdxIntraday(sym) {
    const ck = 'i:' + sym;
    const hit = idxMinCache.get(ck);
    if (hit && Date.now() - hit.t < 15000) return hit.d;
    const url = CNBC_CHART.replace('__SYM__', encodeURIComponent(sym));
    const pts = await cnbcRetry(async () => {
      const d = await cnbcJSON(url);
      const bars = ((d && d.barData) || {}).priceBars || [];
      if (!bars.length) throw new Error('cnbc no bars');
      /* v359：同 cnbcIntraday，选最近一个完整交易日，避免周末只剩几根平点。
       * v598：美股指数永远取最新段（盘中今天半场短于昨天整场，最长段必选错）。 */
      const acc = [];
      for (const b of pickDayBars(bars, true)) {
        const s = String(b.tradeTime || '');
        const hm = +s.slice(8, 12);
        if (!(hm >= 930 && hm <= 1600)) continue;
        const ms = +b.tradeTimeinMills;
        const c = +b.close;
        if (!(ms > 0) || !(c > 0)) continue;
        acc.push({
          time: Math.floor((ms + 8 * 3600e3) / 60000) * 60,
          open: +b.open || c, high: +b.high || c, low: +b.low || c, close: c,
          volume: 0            // CNBC 指数分时不给成交量 → 副图显示「量 --」，比编一根柱子好
        });
      }
      if (!acc.length) throw new Error('cnbc empty');
      acc.sort((x, y) => x.time - y.time);
      return acc;
    });
    const out = { points: pts, preClose: 0 };
    idxMinCache.set(ck, { t: Date.now(), d: out });
    return out;
  }

  /* 新浪「带年月」符号的换月自愈：
   * 天然气这类合约符号是 NG2612（12 月合约），换月后旧符号会跑到远月、
   * 价格和主力差十几个百分点。用东财的连续合约价当锚点（它的**合约口径是对的**，
   * 只是晚 10 分钟），逐月试一遍，取最接近的那个月，存 localStorage 下次直接用。 */
  const SINA_SYM_KEY = 'mm_sinasym_v1';
  const sinaRollBusy = {};

  function sinaStore() {
    try { return JSON.parse(localStorage.getItem(SINA_SYM_KEY) || '{}') || {}; }
    catch (e) { return {}; }
  }
  function sinaSymOf(key) {
    const a = U.get(key);
    if (!a) return null;
    if (!a.sinaRoll) return a.sinaSym || null;
    return sinaStore()[key] || a.sinaSym || null;
  }
  async function resolveSinaRoll(key, anchor) {
    const a = U.get(key);
    if (!a || !a.sinaRoll || !anchor) return null;
    if (sinaRollBusy[key]) return null;   // 正在推导，调用方稍后重试/兜底
    sinaRollBusy[key] = true;
    let best = null, bestErr = 0.02;
    try {
      const now = new Date();
      const cands = [];
      for (let i = 0; i < 5; i++) {
        const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
        cands.push(a.sinaRoll + String(d.getUTCFullYear()).slice(2)
          + String(d.getUTCMonth() + 1).padStart(2, '0'));
      }
      for (const s of cands) {
        try {
          const r = await sinaFut(s, a.pxScale || 1);
          const last = r.points[r.points.length - 1];
          if (!last) continue;
          const err = Math.abs(last.close - anchor) / anchor;
          if (err < bestErr) { bestErr = err; best = s; }
        } catch (e) { /* 该月没挂牌 */ }
      }
      if (best) {
        const st = sinaStore();
        st[key] = best;
        try { localStorage.setItem(SINA_SYM_KEY, JSON.stringify(st)); } catch (e) {}
        sinaCache.clear();
      }
    } finally { sinaRollBusy[key] = false; }
    return best;
  }

  /* v855【P0 NG 同源 + 换月自愈】新浪外盘期货取数统一入口：符号失效（空 points）或
   * 与东财连续价偏差 >2.5% 时，用东财连续价当锚点推导主力月并立即重取。
   * 报价链（tx 批次兜底）与分时链（intradayRaw / minutes）都走这里，保证 NG 报价
   * 与分时同月同源，杜绝 TV NYMEX:NG1! 换月拼接出 -7% 假跌。 */
  async function sinaFutAuto(key, a) {
    const anc = (cache.get('anc:' + key) || {}).d;
    let r = await sinaFut(sinaSymOf(key), a.pxScale || 1);
    if (a.sinaRoll && anc && anc.price) {
      const last = r.points[r.points.length - 1];
      if (!last || Math.abs(last.close - anc.price) / anc.price > 0.025) {
        const fixed = await resolveSinaRoll(key, anc.price);
        if (fixed) r = await sinaFut(fixed, a.pxScale || 1);
      }
    }
    return r;
  }

  /* ---------------- TWSE 证交所官方实时（台股加权 + 台股个股） ----------------
   * v292：TWII/台股个股此前只有东财（延 20 分钟）与 Yahoo ^TWII 兜底。
   * 攻坚实测（2026-11-12）：证交所 mis.twse.com.tw 的 getStockInfo.jsp 是官方
   * **实时**接口 —— tse_t00.tw 返回 z=43091.87 / y=44257.15 / t=13:33（台北收盘），
   * 与 Yahoo ^TWII 快照全等；tse_2330.tw 返回 z=2340.00、五档、量全有。
   * 多符号逗号分隔实测无效，只能一符号一请求（4 个台股品种可接受，15s 缓存）。
   * 【CORS】该接口不回 Access-Control-Allow-Origin —— 浏览器直连必被拦：
   *   · APK 壳内：LiveNews.proxy → NativePulse.nativeFetch（Java 直连无 CORS）；
   *   · 主站 H5：LiveNews.proxy → 同源 /__proxy（服务端转发）；
   *   · 都不行时补漏链走 TV（TWSE:2330，延 20 分钟）/ Yahoo ^TWII。 */
  const TWSE_API = 'https://mis.twse.com.tw/stock/api/getStockInfo.jsp';
  const twseCache = new Map();

  function twseSymOf(key) {
    const a = U.get(key);
    if (!a) return null;
    if (a.twse) return a.twse;
    /* 动态合成的台股：secid 178.XXXX → tse_XXXX.tw */
    const m = /^178\.(\d{4})$/.exec(String(a.secid || ''));
    return m ? 'tse_' + m[1] + '.tw' : null;
  }

  async function twseJSON(sym) {
    const url = TWSE_API + '?ex_ch=' + encodeURIComponent(sym) + '&json=1&delay=0&_=' + Date.now();
    try {
      const r = await fetch(url, { cache: 'no-store' });
      if (!r.ok) throw new Error('twse HTTP ' + r.status);
      return await r.json();
    } catch (e) {
      /* 直连失败（浏览器 CORS / 区域墙）→ 统一代理池 */
      const P = w.LiveNews && w.LiveNews.proxy;
      if (typeof P !== 'function') throw e;
      const t = await P(url, { timeout: 14000, check: b => String(b).indexOf('msgArray') >= 0 });
      const i = String(t).indexOf('{');
      if (i < 0) throw new Error('twse bad payload');
      return JSON.parse(String(t).slice(i));
    }
  }

  /** 字段（实测）：z=成交价 / y=昨收 / o,h,l=开高低 / t=时间 / n=名称。
   *  收盘后 z 停在最后一笔成交 —— 与腾讯/东财收盘快照同口径。 */
  async function twseQuote(key) {
    const sym = twseSymOf(key);
    if (!sym) throw new Error('no twse sym');
    const hit = twseCache.get(sym);
    if (hit && Date.now() - hit.t < 15000) return hit.d;
    const d = await twseJSON(sym);
    const r = ((d && d.msgArray) || [])[0] || {};
    const price = +r.z;
    if (!(price > 0)) throw new Error('twse empty');
    const prev = +r.y || 0;
    const out = {
      price: price,
      pct: prev ? (price - prev) / prev * 100 : 0,
      chg: prev ? price - prev : null,
      prev: prev || null,
      high: +r.h || null, low: +r.l || null, open: +r.o || null,
      at: Date.now(), src: 'twse'
    };
    twseCache.set(sym, { t: Date.now(), d: out });
    return out;
  }

  /* ---------------- 批量报价（一次请求覆盖全部东财品种） ---------------- */

  let batchSeq = 0;

  /** v292：东财批量报价的「纯取数」部分（不含兜底链）。
   *  主链（em 组）与 tvq/补漏的降级路径共用这一份，返回填充的品种数。 */
  async function emQuoteBatch(keys, out) {
    if (EM_QUIET) return 0;
    const list = keys.filter(k => U.get(k) && U.get(k).secid);
    if (!list.length) return 0;
    const secids = list.map(k => U.get(k).secid);
    const url = `${EM_LIST}?fltt=2&secids=${secids.map(encodeURIComponent).join(',')}`
      /* v167：多带 f15/f16/f17（最高/最低/今开）—— 股价预警的「创新高/创新低」
       * 要用当日高低，同一个请求里就有，不用额外再打一次接口。 */
      + `&fields=f2,f3,f4,f12,f13,f14,f15,f16,f17&ut=${EM_UT}&_=${++batchSeq}`;
    const d = await getJSON(url, 0, 'em');
    const diff = (d && d.data && d.data.diff) || [];
    const byId = {};
    diff.forEach(r => { byId[r.f13 + '.' + r.f12] = r; });
    let n = 0;
    list.forEach(k => {
      const a = U.get(k);
      const r = byId[a.secid];
      if (!r) return;
      const price = typeof r.f2 === 'number' ? r.f2 : null;
      const pct = typeof r.f3 === 'number' ? r.f3 : null;
      if (price == null) return;
      /* 只做锚点、不进 out（东财这 5 个商品延 10 分钟，不能用它显示） */
      if (a.rt === 'tx') {
        cache.set('anc:' + k, { t: Date.now(), d: { price: price } });
        return;
      }
      /* v563：收益率品种的东财 f3 偶发异常（美债5Y 曾给 -34% → prev 反算成 7.19，
       * 真实昨收约 4.74）。pct 本身不可信时也别拿它反算 prev —— 直接置 null，
       * 让下游（图例/异动矩阵）回退到分时前一日收盘或 TV 的实时 pct。 */
      let emPrev = pct != null ? price / (1 + pct / 100) : null;
      emPrev = sanePrev(k, emPrev, price) || null;
      out[k] = {
        price: price,
        pct: pct == null ? 0 : pct,
        chg: typeof r.f4 === 'number' ? r.f4 : null,
        prev: emPrev,
        high: typeof r.f15 === 'number' ? r.f15 : null,
        low: typeof r.f16 === 'number' ? r.f16 : null,
        open: typeof r.f17 === 'number' ? r.f17 : null,
        at: Date.now(),
        src: 'em'
      };
      n++;
    });
    return n;
  }

  /* v353【东财实时品种白名单】换 IPv4 解封后接回第一优先。
   * 依据历史功课（v225 全品种延时审计 / v226 商品换源 / v228 逐只审计 /
   * 11-09 台股填充序列取证 / 11-10 日韩报价延时取证）：
   *  · 东财实时（0~18 秒）：A股、港股、亚太指数、美股指数与个股、外汇、
   *    美债、黄金/美元、国内期货 —— 这些有 secid 且 src:'em'，接回第一优先。
   *  · 明确不是东财实时源的，一律留在现有实时源，绝不接回：
   *      ✗ energy / metal / sinaRoll —— WTI、布伦特、天然气、白银、铜延 600 秒；
   *        黄金/美元虽实测实时，但 v226 起整组统一换新浪+腾讯同源实时源，保持不接回
   *      ✗ twstock / TWII     —— 东财 trends2 是「全昨收 + 收盘价」填充序列
   *      ✗ jpstock / krstock  —— 东财报价延 15~20 分钟（分时准，报价不准）
   *      ✗ VIX / cboe / binance / sinaopt —— 无东财现货或口径不同
   * 失败一律静默回落 v352 已验证的实时源链，不因东财抖动丢报价。
   *
   * v354 三处查漏补缺（用户对照测试台账指出）：
   *  ① rt:'tx' 不能一刀切：国债 ETF 511260 / 511090 也标了 rt:'tx'（腾讯实时源），
   *     但东财对它们是实时的，必须接回；延时商品只按 grp energy/metal 排除。
   *  ② 国内期权不排除：东财 10. 段 ETF 期权 / 8. 段中金所股指期权是日 K 唯一
   *     有效源（新浪官方恒 data:null）。只有美股期权（secid 非 10./8.）保持
   *     CBOE + Yahoo，不接东财。
   *  ③ ETF 全包含：本函数不看 kind，凡 src:'em' 且有 secid（0./1./116./107.）
   *     的 ETF 一律接回；美股 ETF 只在分时层另排除（保盘前盘后）。 */
  function emFirstKey(key, a) {
    if (!a || a.src !== 'em' || !a.secid) return false;
    /* v378【市场维度口径】排除 = CME/ICE 商品期货段（101.SI/HG、102.CL/NG、112.B，
     * 东财授权延 600 秒，v225/v226 双重取证）+ 新浪换月锚点品种；
     * **黄金现货 122.XAU 东财实时**（v225 实测 0~18s，非 CME 授权），
     * 用户 2026-11-16 指令接回优先（报价+分时）。 */
    if (a.sinaRoll) return false;
    if (a.grp === 'energy' || a.grp === 'metal') {
      if (/^(101|102|112)\./.test(String(a.secid))) return false;
    }
    if (a.rt === 'cnbc' || key === 'VIX') return false;
    /* v783【外汇分时换源·USDCNH 缩略图缺失根因】东财外汇分时（133/119 段）是
     * 填充序列（末端与上一条报价拼出竖线），通过后台链门槛后返回 src='em'，
     * 被 degenerateSpark 拦截 → 缩略图占位。实测 sinaFxMin（新浪分钟线）对
     * USDCNH/EURUSD/USDJPY 有效（240/241/242 根）、对 DXY 无效（fx_sdxy 0 根）。
     * 所以只排除「有新浪分钟线兜底」的三货币对，DXY 保留东财（100.UDI 数据正常）。 */
    if (a.grp === 'fx' && key !== 'DXY') return false;
    /* v385：TWII（100.TWII 指数）接回东财优先——排除它是按台股组的推断
     * （填充取证只测过个股 2330，指数管道不同），用户 2026-11-16 指令接回。
     * 个股 178.xxxx 的填充实测维持排除；若 TWII 也填充，顺位 1 的
     * 「>3 个不同价位」护栏会自动挡掉回落 Yahoo，安全。 */
    if (a.grp === 'twstock') return false;
    if (a.grp === 'jpstock' || a.grp === 'krstock') return false;
    /* 国内期权 10./8. 段接回；美股期权（无东财 secid 或 secid 非 10./8.）不接 */
    if (a.grp === 'option' && !/^(10|8)\./.test(String(a.secid))) return false;
    return true;
  }
  /* 分时额外限制。v378【用户口径：常规时段优先东财、延展段保持】不再一刀切排除美股：
   * - us 指数维持排除（v374 的专门分支已无条件东财优先，避免双重东财调用）；
   * - usstock 个股按**当前时段**选源：regular → 东财（常规段完整实时）；
   *   pre/post/closed → Nasdaq/Yahoo（唯一有盘前盘后时序的源，v335 教训）。
   * 不做跨源拼接（时间轴/昨收校准风险），按时段切换选源即可满足两个诉求。 */
  function emFirstMinKey(key, a) {
    if (!emFirstKey(key, a)) return false;
    if (a.grp === 'us') return false;
    /* v793【usstock 永久排除东财分时】v378 曾按时段放行 usstock（regular→东财），
     * 导致盘中 31 只美股个股缩略图撞东财/走残缺后台链；且即便东财通，无 seg 的
     * 序列也会被 app.js v791 守门闸拒画。现与 us 指数一致直接 false：
     * 所有时段（盘中/盘前/盘后/夜盘/休市）统一走带 seg 的 cnbcUsMinutes（主链）。 */
    if (a.grp === 'usstock') return false;
    return true;
  }

  async function batchQuote(keys) {
    keys = keys.filter(k => U.get(k));
    /* v353【报价第一优先】白名单品种先整批打一次 ulist.np/get；拿到的从后面
     * 各分组剔除，避免并行链覆盖；整批失败则原链照常跑（东财仍可作补漏）。 */
    const emFirstKeys = keys.filter(k => emFirstKey(k, U.get(k)));
    const emFirstOut = {};
    if (emFirstKeys.length) {
      try { await emQuoteBatch(emFirstKeys, emFirstOut); }
      catch (e) { /* 整批回落原链 */ }
    }
    const emFirstDone = Object.keys(emFirstOut);
    if (emFirstDone.length) {
      const doneSet = new Set(emFirstDone);
      keys = keys.filter(k => !doneSet.has(k));
    }
    /* v309：按品类分流，直达主源与原链路并行，东财只兜底 */
    const directKeys = keys.filter(k => directKind(U.get(k), k));
    const restKeys = keys.filter(k => !directKind(U.get(k), k));
    /* v292【按分组接实时源优先链】各组的「实时源在前、延迟源在后」：
     *   us(美股指数 5 只)  → CNBC 官方实时（realTime:true，实测 .VIX 盘外仍在跳）
     *   usstock/hkstock/HSI/HSTECH → 腾讯（us/hk 前缀实测实时，27 只美股全命中）
     *   twstock/TWII       → TWSE 证交所官方实时（mis.twse.com.tw）
     *   fx/rate/N225/KS11  → TV scanner（官方 streaming 实时，实测逐秒跳）
     *   energy/metal(除NG) → 腾讯 hf_（与 CNBC 主力合约昨收逐一吻合，实时）
     *   crypto             → 币安（实时）
     *   cn/cnstock         → 东财批量（A股官方实时）→ 挂时腾讯兜底（实时）
     *   NG                 → 东财（主力口径只有延迟源，见 universe.js v292 注）
     * 各组没拿到的，最后统一「补漏」：TV → 东财 → Yahoo。 */
    const em = [], bn = [], yh = [], cb = [], tx = [], cn = [], tvq = [], tw = [];
    restKeys.forEach(k => {
      const a = U.get(k);
      const s = a.src;
      if (a.rt === 'cnbc' || a.grp === 'us') cn.push(k);
      else if (a.rt === 'tx'
        || a.grp === 'usstock' || a.grp === 'hkstock'
        || (a.grp === 'apac' && (k === 'HSI' || k === 'HSTECH'))) {
        tx.push(k);
        /* 天然气这类新浪符号带年月、会换月，需要东财的连续合约价当锚点，
         * 所以它仍然进 em 批次 —— 但只用来做锚点，不写进 out。 */
        if (a.sinaRoll) em.push(k);
      }
      else if (a.grp === 'twstock' || k === 'TWII') tw.push(k);
      else if (a.grp === 'fx' || a.grp === 'rate'
        || (a.grp === 'apac' && (k === 'N225' || k === 'KS11'))) tvq.push(k);
      else if (s === 'binance') bn.push(k);
      else if (s === 'yahoo') yh.push(k);
      // cboe 必须单独拎出来：它既没有 secid（进 em 会让东财整批请求失败），
      // 也不该走 yahoo 的 5m 序列（国内根本连不上）。
      else if (s === 'cboe') cb.push(k);
      else em.push(k);
    });
    /* v353：东财第一优先已拿到的报价直接带入结果，缺的再由各分组补齐 */
    const out = Object.assign({}, emFirstOut);
    const jobs = [];
    /* 直达主源并行（腾讯 qt / 新浪期货 / 新浪外汇 / CNBC / Yahoo meta） */
    if (directKeys.length) {
      jobs.push(Promise.all(directKeys.map(k => directQuote(k, U.get(k), out))));
    }

    if (em.length) {
      jobs.push((async () => {
        try {
          await emQuoteBatch(em, out);
        } catch (e) {
          /* v287：东财挂了不能只「保留缓存」——那会让旧价被当成实时价。
           * ① 记下失败原因供设置页/顶栏显示；② 对能映射腾讯代码的品种补真实报价；
           * ③ 补不到的绝不编数，交给 UI 明确标「延迟」。
           * v291：兜底升级为三级链（穷举实测覆盖 95/95，见 tools/test_quote_coverage.py）：
           *   一级 腾讯（真实时）：A股/港股/美股个股/美股指数/商品/日韩股
           *   二级 TV scanner 批量（一次 POST）：美债/外汇/商品/亚太指数/台股等
           *        全部 tv 符号（带官方延迟口径 update_mode）
           *   三级 Yahoo 末点：TWII 等腾讯/TV 都没有符号的品种 */
          status.em = 'fail';
          status.lastErr = '东财批量报价失败：' + ((e && e.message) || e);
          try {
            const n = await emFallbackTx(em, out);
            if (n > 0) {
              status.emFallback = 'tx:' + n;
              status.lastOk = Date.now();
            }
          } catch (e2) { /* 二级继续 */ }
          try {
            const n2 = await tvScanFallback(em, out);
            if (n2 > 0) {
              status.tvFallback = 'tv:' + n2;
              status.lastOk = Date.now();
            }
          } catch (e3) { /* 三级继续 */ }
          try {
            const n3 = await yahooQuoteFallback(em, out);
            if (n3 > 0) status.yhFallback = 'yh:' + n3;
          } catch (e4) { /* 全挂，交给 UI 报失败 */ }
        }
      })());
    }

    if (cn.length) {
      jobs.push((async () => {
        for (const k of cn) {
          try {
            const a = U.get(k);
            const sym = a.cnbcSym || cnbcSym(k, a);
            if (!sym) continue;
            out[k] = await cnbcQuoteOne(sym);
          } catch (e) {
            /* v292：只有 VIX（src=cboe）退回 CBOE（延 15 分钟，但仍是真价）。
             * SPX/NDX/SOX/DJI 的 src 是 em —— 绝不能退 CBOE，那会把 VIX 的价
             * 错填给标普（旧代码在 CNBC 失败时会把 cboeQuote 写进任意 key）。
             * 指数这边交给后面的补漏链：TV（延 15 分钟）→ 东财。 */
            const a2 = U.get(k);
            if (a2 && a2.src === 'cboe') {
              try {
                const q = await cboeQuote();
                out[k] = Object.assign({}, q, { src: 'cboe' });
              } catch (e2) { /* 补漏继续 */ }
            }
          }
        }
      })());
    }

    if (tvq.length) {
      jobs.push((async () => {
        /* TV scanner：外汇/美债/日经/KOSPI 全是官方 streaming 实时（实测），
         * 一次 POST 拿全部。挂了退东财（延 15 分钟级），再挂交给补漏。 */
        try { await tvScanFallback(tvq, out); }
        catch (e) { /* 退东财 */ }
        const miss = tvq.filter(k => !out[k]);
        if (miss.length) {
          try { await emQuoteBatch(miss, out); } catch (e) { /* 补漏继续 */ }
        }
      })());
    }

    if (tw.length) {
      jobs.push((async () => {
        /* TWSE 官方实时（一符号一请求，15s 缓存）。挂了交给补漏：
         * TV（台股延 20 分钟）→ Yahoo ^TWII。 */
        for (const k of tw) {
          try { out[k] = await twseQuote(k); }
          catch (e) { /* 补漏继续 */ }
        }
      })());
    }

    if (tx.length) {
      jobs.push((async () => {
        /* ① 腾讯批量报价（真实时、CORS 开放，一个请求拿全部有符号的） */
        try {
          const tq = await txQuote(tx);
          Object.keys(tq).forEach(k => { out[k] = tq[k]; });
        } catch (e) { /* 下面用新浪分时末点兜底 */ }
        /* ② 腾讯没有对应符号的（天然气）用新浪分时末点当报价（v855 换 sinaFutAuto 同源自愈） */
        for (const k of tx) {
          if (out[k]) continue;
          const a = U.get(k);
          if (!a || a.txSym) continue;
          try {
            const r = await sinaFutAuto(k, a);
            const last = r.points[r.points.length - 1];
            if (!last) continue;
            const prev = r.preClose || last.close;
            out[k] = {
              price: last.close, prev,
              chg: prev ? last.close - prev : null,
              pct: prev ? (last.close - prev) / prev * 100 : 0,
              at: Date.now(), src: 'sina'
            };
          } catch (e) { /* ignore */ }
        }
      })());
    }

    if (bn.length) {
      jobs.push((async () => {
        try {
          const syms = bn.map(k => U.get(k).sym);
          let arr = [];
          try {
            const d = await bnJSON('/ticker/24hr?symbols=' + encodeURIComponent(JSON.stringify(syms)));
            arr = Array.isArray(d) ? d : (d ? [d] : []);
          } catch (e) {
            // 币安全线不通 → OKX / 火币兜底，保证加密面板不空
            arr = await altTickers(syms);
            if (arr.length) status.binance = 'ok';
            status.bnAlt = arr.length ? 'okx/htx' : 'fail';
          }
          arr.forEach(r => {
            const k = bn.find(x => U.get(x).sym === r.symbol);
            if (!k) return;
            const price = +r.lastPrice;
            const pct = +r.priceChangePercent;
            out[k] = { price, pct, chg: price - price / (1 + pct / 100), prev: price / (1 + pct / 100), at: Date.now(), src: 'binance' };
          });
        } catch (e) { /* ignore */ }
      })());
    }

    if (cb.length) {
      jobs.push((async () => {
        try {
          const q = await cboeQuote();
          cb.forEach(k => { out[k] = Object.assign({}, q); });
        } catch (e) { /* ignore */ }
      })());
    }

    if (yh.length) {
      jobs.push((async () => {
        for (const k of yh) {
          try {
            /* v307：先用 1d 轻量 chart 的 meta 取实时价（一个请求、几百字节），
             * 比 5m/5d 序列快得多；拿不到再走原序列。 */
            const a0 = U.get(k);
            try {
              const hd = await yahooChart(a0.sym, '1d', '1d');
              const m = (((hd.chart || {}).result || [])[0] || {}).meta || {};
              if (m && m.regularMarketPrice > 0) {
                const price = m.regularMarketPrice;
                const prev = m.chartPreviousClose || m.previousClose || price;
                out[k] = { price, prev, chg: price - prev,
                  pct: prev ? (price - prev) / prev * 100 : 0,
                  at: Date.now(), src: 'yahoo' };
                continue;
              }
            } catch (e0) { /* 落序列 */ }
            const y = await yahooBars(a0.sym, '5m', '5d');
            if (!y.points.length) continue;
            const price = y.points[y.points.length - 1].close;
            const prev = y.prevClose || y.points[0].close;
            if (!price || !prev) continue;
            out[k] = {
              price, prev, chg: price - prev,
              pct: (price - prev) / prev * 100,
              at: Date.now(), src: 'yahoo'
            };
          } catch (e) { /* ignore */ }
        }
      })());
    }

    await Promise.all(jobs);
    /* v292【补漏】：各分组实时源都没拿到的品种，按「实时优先的兜底」再过一遍。
     * 覆盖：CNBC 挂的美股指数（TV→东财）、腾讯挂的美股/港股（TV→东财）、
     * TWSE 挂的台股（TV 延 20min → Yahoo ^TWII）、TV 挂的外汇美债（东财）。 */
    const missing = keys.filter(k => !out[k]);
    if (missing.length) {
      /* v307【新浪期货报价补漏】v302 写了 sinaFutQuote 却从未接进 batchQuote，
       * 导致东财 8. 段一断 IF/TL 等 8 个品种顶部价全空（手机矩阵已证实）。 */
      await Promise.all(missing.filter(k => (U.get(k) || {}).sinaf).map(async k => {
        try {
          const r = await sinaFutQuote(k, U.get(k));
          if (r && r.price > 0) {
            const prev = r.prev || 0;
            out[k] = { price: r.price, prev: prev, chg: prev ? r.price - prev : 0,
              pct: prev > 0 ? (r.price - prev) / prev * 100 : null,
              at: Date.now(), src: 'sina' };
          }
        } catch (e) { /* 下一级 */ }
      }));
      const miss0 = missing.filter(k => !out[k]);
      if (miss0.length) {
        try { await tvScanFallback(miss0, out); } catch (e) { /* 下一级 */ }
      }
      const miss2 = miss0.filter(k => !out[k]);
      if (miss2.length) {
        try { await emQuoteBatch(miss2, out); } catch (e) { /* 下一级 */ }
      }
      const miss3 = miss2.filter(k => !out[k]);
      if (miss3.length) {
        try { await yahooQuoteFallback(miss3, out); } catch (e) { /* 下一级 */ }
        /* v773【终极兜底】Yahoo 也挂 → kzgbubble(美股/外汇) → Frankfurter(外汇) → CoinGecko/kzgbubble(加密)。
         * 只在「所有现有源全挂」（missing 非空）时触发，失败静默，绝不进主链、不覆盖已有数据、不缓存失败。 */
        const miss4 = miss3.filter(k => !out[k]);
        if (miss4.length) {
          try { await ultimateFallback(miss4, out); } catch (e) { /* 全挂，如实报失败 */ }
        }
      }
    }
    /* v796【新美股 ETF 常规收盘价 -- 兜底】LYTE 等新 ETF：腾讯无码 / Yahoo 国内不通
     * → batchQuote 全链拿不到常规报价，列表与详情右上角大数字恒 `--`（12-18 用户
     * 截图实锤：暗盘/夜盘行都有、常规收盘 `--`）。而 extQuotes 的 cnbcUsExtOf 已拿到
     * regClose（=rec.base，最近常规收盘）与 prevClose（上一场常规昨收）→
     * regularPct=(regClose-preClose)/preClose 正是「最近常规收盘 + 全天涨幅」，
     * 与列表大数字口径一致。常规报价缺失的 usstock 用它补漏（先查 extCache 命中，
     * 未命中限 8 只现拉），regFallback 标记如实标注来源。 */
    try {
      const _qfNeed = keys.filter(k => {
        if (out[k]) return false;
        const a = U.get(k);
        return !!(a && a.grp === 'usstock');
      });
      if (_qfNeed.length) {
        const _qfLive = [];
        _qfNeed.forEach(k => {
          const rec = (extCache.get(k) || {}).d;
          if (rec && rec.base > 0 && rec.prevClose > 0) {
            out[k] = { price: rec.base, prev: rec.prevClose, chg: rec.base - rec.prevClose,
              pct: rec.regularPct, prevClose: rec.prevClose, regFallback: true, src: 'cnbc', at: Date.now() };
          } else if (_qfLive.length < 8) _qfLive.push(k);
        });
        await Promise.all(_qfLive.map(async k => {
          try {
            const a = U.get(k);
            if (!a.extSym) return;
            const rec = await cnbcUsExtOf(a.extSym, null, k);
            if (rec && rec.base > 0 && rec.prevClose > 0) {
              out[k] = { price: rec.base, prev: rec.prevClose, chg: rec.base - rec.prevClose,
                pct: rec.regularPct, prevClose: rec.prevClose, regFallback: true, src: 'cnbc', at: Date.now() };
            }
          } catch (eQ3) { /* 单只失败不影响整批 */ }
        }));
      }
    } catch (eQF2) { /* 回填失败不影响主链 */ }
    /* v820【P1-1 报价 prev 兜底】TV scanner 等渠道只给 price + pct（prev:null）：
     * 按 prev = price / (1 + pct/100) 反推补齐；Frankfurter 等显式 prev:0
     * （日频无昨收、宁缺勿假）不在此列（prev == null 才补）。 */
    try {
      Object.keys(out).forEach(k => {
        const q = out[k];
        if (!q || q.prev != null) return;
        if (!(q.price > 0) || q.pct == null || !isFinite(q.pct)) return;
        const d = 1 + Number(q.pct) / 100;
        if (d > 0) q.prev = q.price / d;
      });
    } catch (ePrev) { /* 不影响主链 */ }
    Object.keys(out).forEach(k => { cache.set('q:' + k, { t: Date.now(), d: out[k] }); });
    return out;
  }

  /* ============ v773【终极兜底】所有现有源全挂后的最后一道 ============
   * 第三方聚合 kzgbubble.com（含站长付费 massiveStocks 美股专线）+ CoinGecko + Frankfurter。
   * 严格原则（用户口径「失效也不影响 APP 流畅性」）：
   *   ① 只在 batchQuote 补漏链跑完仍有 missing 时触发，正常情况零请求；
   *   ② 失败全静默，不 throw、不写 status 红灯、不覆盖已有数据；
   *   ③ 只覆盖 kzgbubble/CoinGecko/Frankfurter 真有的品类——
   *      美股个股(usstock)/外汇(fx)/加密现货(crypto)；A股/港股/台股/韩股/日股/美债/商品一并跳过。 */
  const CG_IDS = { BTC: 'bitcoin', ETH: 'ethereum', SOL: 'solana' };
  /* Frankfurter 以 USD 为基准：1 USD = v CUR → USDCNH≈CNY(在岸近似) / USDJPY=JPY / EURUSD=1/EUR */
  const FX_FRANK = { USDCNH: 'CNY', USDJPY: 'JPY', EURUSD: 'EUR' };
  function _applyFrankFx(k, rates, out) {
    const cur = FX_FRANK[k];
    const v = rates ? +rates[cur] : 0;
    if (!(v > 0)) return;
    const price = (k === 'EURUSD') ? (1 / v) : v;
    /* 日频汇率无当日涨跌：prev 留 0，UI 显示 --，绝不伪造成 0% 平盘 */
    out[k] = { price, prev: 0, chg: 0, pct: null, at: Date.now(), src: 'frankfurter' };
  }
  async function ultimateFallback(keys, out) {
    if (!keys || !keys.length) return;
    const grp = k => String((U.get(k) || {}).grp || '');
    const usKeys = keys.filter(k => grp(k) === 'usstock');
    const fxKeys = keys.filter(k => grp(k) === 'fx' && FX_FRANK[k]);
    const crKeys = keys.filter(k => grp(k) === 'crypto' && CG_IDS[k]);
    if (!usKeys.length && !fxKeys.length && !crKeys.length) return;

    /* ① kzgbubble /api/multi-asset：一次拿 massiveStocks(美股100只) + frankfurter(外汇) */
    if (usKeys.length || fxKeys.length) {
      try {
        const d = await getJSON('https://kzgbubble.com/api/multi-asset', 15000, null);
        const ms = (d && d.massiveStocks) || {};
        usKeys.forEach(k => {
          const a = U.get(k) || {};
          const r = ms[String(a.extSym || k).toUpperCase()] || ms[k];
          const px = r ? +r.price : 0;
          if (px > 0) {
            const prev = +r.prevClose || px;
            out[k] = { price: px, prev, chg: prev ? px - prev : 0,
              pct: prev ? (px - prev) / prev * 100 : 0, at: Date.now(), src: 'kzg' };
          }
        });
        const fo = (d && d.frankfurter) || {};
        const ds = Object.keys(fo).sort();
        if (ds.length) {
          const last = fo[ds[ds.length - 1]] || {};
          fxKeys.forEach(k => { if (!out[k]) _applyFrankFx(k, last, out); });
        }
      } catch (e) { /* 静默 */ }
    }
    /* ② 外汇：kzgbubble 没兜住的 → Frankfurter 直连（ECB 日频） */
    const fxLeft = fxKeys.filter(k => !out[k]);
    if (fxLeft.length) {
      try {
        const d = await getJSON('https://api.frankfurter.dev/v1/latest?from=USD&to=CNY,JPY,EUR', 60000, null);
        const rates = (d && d.rates) || {};
        fxLeft.forEach(k => _applyFrankFx(k, rates, out));
      } catch (e) { /* 静默 */ }
    }
    /* ③ 加密现货：CoinGecko 优先（体积小、字段全） */
    const crLeft = crKeys.filter(k => !out[k]);
    if (crLeft.length) {
      try {
        const ids = crLeft.map(k => CG_IDS[k]).join(',');
        const arr = await getJSON('https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids='
          + ids + '&price_change_percentage=24h', 15000, null);
        if (Array.isArray(arr)) {
          const byId = {}; arr.forEach(c => { if (c && c.id) byId[c.id] = c; });
          crLeft.forEach(k => {
            const c = byId[CG_IDS[k]];
            const px = c ? +c.current_price : 0;
            if (px > 0) {
              const pct = +(c.price_change_percentage_24h || 0);
              const prev = pct ? px / (1 + pct / 100) : px;
              out[k] = { price: px, prev, chg: px - prev, pct, at: Date.now(), src: 'coingecko' };
            }
          });
        }
      } catch (e) { /* 静默 */ }
    }
    /* ④ 加密再兜：kzgbubble /api/market（最后一道；体积 848KB，仅前三级全挂时） */
    const crLeft2 = crKeys.filter(k => !out[k]);
    if (crLeft2.length) {
      try {
        const d = await getJSON('https://kzgbubble.com/api/market', 30000, null);
        const coins = (d && d.coins) || [];
        const bySym = {}; coins.forEach(c => { if (c && c.symbol) bySym[String(c.symbol).toUpperCase()] = c; });
        crLeft2.forEach(k => {
          const a = U.get(k) || {};
          const sym = String(a.sym || k).toUpperCase().replace(/USDT$/, '');
          const c = bySym[sym];
          const px = c ? +c.current_price : 0;
          if (px > 0) {
            const pct = +(c.price_change_percentage_24h_in_currency || 0);
            const prev = pct ? px / (1 + pct / 100) : px;
            out[k] = { price: px, prev, chg: px - prev, pct, at: Date.now(), src: 'kzg' };
          }
        });
      } catch (e) { /* 静默 */ }
    }
  }

  /* v535【美元→港元换算】港元品种的链上/暗盘价以美元计价，直接拿去和主板港元价
   * 比对会得 -87% 这种假偏离。港元是联系汇率（长期7.75-7.85），这里用 7.8 做
   * 量级对齐近似——仅用于「是否同一标的」的校验与显示可比性，非实时汇率报价，
   * 7.75~7.85 的波动对 87%→3% 这个判断毫无影响。ADR 先按 ratio 折成每股再换算。
   * 例：腾讯 wTCENTx $42.55×7.8≈332HKD（主板344）；阿里 BABA $82÷8×7.8≈80HKD（主板83）。 */
  const HKD_PER_USD = 7.8;
  function altLocalPrice(key, usdPx, adr) {
    const a = U.get(key);
    if (!a || !/^(HKD|港元)$/i.test(String(a.unit || ''))) return { price: usdPx, fxNote: '' };
    const ratio = (adr && adr.ratio > 0) ? adr.ratio : 1;
    const px = usdPx / ratio * HKD_PER_USD;
    const fxNote = ratio > 1
      ? `美元÷${ratio}×7.8→港元等价` : '美元×7.8→港元等价';
    return { price: px, fxNote, usdPx, ratio };
  }

  /* ---------------- 链上价格（DexScreener，CORS 开放） ---------------- */

  async function dexQuote(key) {
    const a = U.get(key);
    if (!a) throw new Error('no dex');
    /* v150：美股个股在链上有同名 RWA 代币（实测 MU 691.91 / SKHY 129.06，
     * 流动性 80 万美元级，与正股价格同量级）。没配 dex 时用代码搜一次。
     * 韩股/台股/A股/港股没有整齐对应关系，乱搜会把毫不相干的小币当成
     * 「链上价」摆上去，所以只放开美股。 */
    const guess = (!a.dex && (a.grp === 'usstock' || a.grp === 'us')) ? key : null;
    if (!a.dex && !guess) throw new Error('no dex');
    /* v534【USDG 纳入稳定币白名单】实测 robinhood RWA 主报价是 USDG 池：
     * AAPL/USDG=$349.71(真价) vs AAPL/WETH=$162.21(错一半)、
     * NVDA/USDG=$129.60(真价) vs NVDA/WETH=$109.17。旧正则不含 USDG，
     * 无 USDC 池时回退取 WETH 池 → 抓到陈旧/错误价。USDG 是合规稳定币，纳入。 */
    const STABLE = /^(USDC|USDT|DAI|USDC\.E|FDUSD|TUSD|USDD|PYUSD|USDG)$/i;
    const q0 = a.dex || guess;
    // 优先按合约地址取（结果集干净），否则退回关键词搜索
    const url = a.dexAddr
      ? `${DEX_BASE}/tokens/${encodeURIComponent(a.dexAddr)}`
      : `${DEX_BASE}/search?q=${encodeURIComponent(q0)}`;
    const d = await getJSON(url, 120000, 'dex');
    let pairs = (d && d.pairs) || [];
    if (a.dexAddr) {
      const addr = a.dexAddr.toLowerCase();
      const hit = pairs.filter(p => p && p.baseToken && String(p.baseToken.address).toLowerCase() === addr);
      if (hit.length) pairs = hit;
    } else {
      const want = String(q0).toUpperCase();
      pairs = pairs.filter(p => p && p.baseToken && String(p.baseToken.symbol).toUpperCase() === want
        /* 搜索式取数会混进同名垃圾币（SKHY 有个 $0.0000273 的），
         * 股票代币价格与正股同量级，低于 1 美元的直接排除。 */
        && (!guess || +p.priceUsd >= 1));
    }
    const pick = (arr) => arr.slice().sort((x, y) =>
      ((y.liquidity && y.liquidity.usd) || 0) - ((x.liquidity && x.liquidity.usd) || 0))[0];
    const best = pick(pairs.filter(p => p.quoteToken && STABLE.test(p.quoteToken.symbol))) || pick(pairs);
    if (!best || !best.priceUsd) throw new Error('no pair');
    /* v535：港元品种（腾讯 wTCENTx）把美元价换算成港元等价，off校验/显示自动对齐主板 */
    const local = altLocalPrice(key, +best.priceUsd, null);
    /* v813【收盘锚点】DexScreener latest 无 OHLCV → 借 GeckoTerminal 的池子
     * OHLCV（同一条池、同源口径）取「最近一次美股常规收盘时刻」的池子自身价；
     * 网络映射缺失 / GT 失败限流 → sinceClose 缺省，展示回退 24h（绝不跨源相减）。 */
    let sinceClose = null;
    try {
      const _ts = lastUsRegCloseTs();
      const _pairAddr = best.pairAddress || best.pair_address || '';
      const _rc = await dexRefClose(_pairAddr, best.chainId, _ts);
      const _pxUsd = +best.priceUsd;
      if (_rc > 0 && _pxUsd > 0) sinceClose = (_pxUsd - _rc) / _rc * 100;
    } catch (eSc2) { /* 锚点失败 → 回退 24h */ }
    return {
      price: local.price,
      fxNote: local.fxNote,
      usdPx: local.usdPx,
      liq: (best.liquidity && best.liquidity.usd) || 0,
      dex: best.dexId,
      chain: best.chainId,
      pair: (best.baseToken.symbol || '') + '/' + (best.quoteToken.symbol || ''),
      pairAddr: best.pairAddress || best.pair_address || '',
      at: Date.now(),
      /* v528：链上 DEX 池自身24h涨跌（DexScreener priceChange.h24）——
       * 市场判断涨跌的标准口径；与相对现货的基差是两回事。 */
      chg24h: (best.priceChange && isFinite(+best.priceChange.h24)) ? +best.priceChange.h24 : null,
      sinceClose: sinceClose
    };
  }

  /* ---------------- 延展时段价（需要服务端代理，file:// 下自动跳过） ---------------- */

  async function extQuote(key) {
    if (location.protocol === 'file:') return null;
    const a = U.get(key);
    if (!a || !a.extSym) return null;
    try {
      const r = await fetch('/api/ext?symbol=' + encodeURIComponent(a.extSym), { cache: 'no-store' });
      if (!r.ok) return null;
      const d = await r.json();
      if (!d || d.price == null) return null;
      status.ext = 'ok';
      return d;
    } catch (e) {
      status.ext = 'fail';
      return null;
    }
  }

  /* ---------------- CNBC 延展时段报价（盘前 / 盘后） ----------------
   * 用户口径：「盘前走势和盘后走势，点进去能看到分时图但没有涨跌幅；
   *            行情页可以像暗盘那样写上盘前/盘后涨跌幅」。
   *
   * 为什么必须单开一路：
   *   东财批量报价（batchQuote 的 f2/f3）只有**常规时段**口径。美股一进盘前/盘后，
   *   f2 就停在上一交易日收盘价、f3 就是那一整天的涨跌 —— 于是「盘前」标签旁边
   *   的百分比永远是昨天的数，盘前真正走了多少完全看不到。
   *
   * quote.cnbc.com 的 restQuote 带 exthrs=1，回包里直接给 ExtendedMktQuote：
   *   {"type":"PRE_MKT"|"POST_MKT","last":"342.65","change":"+0.28","change_pct":"+0.08%"}
   * 一次可批量（symbols 用 | 分隔），指数(.SPX/.IXIC/.DJI/.SOX/.VIX)与个股通吃，
   * 国内实测可直连；它不回 CORS 头，浏览器侧自动回落 LiveNews.proxy 同源转发。
   * ---------------------------------------------------------------- */
  const CNBC_Q = 'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol';
  /* universe 里的美股指数 → CNBC 代码（前缀 . 表示指数）。
   * 注意 NDX 这项在东财是 100.NDX＝纳斯达克综合(IXIC)，不是纳指100，别改成 .NDX */
  const CNBC_IDX = { SPX: '.SPX', NDX: '.IXIC', SOX: '.SOX', DJI: '.DJI', VIX: '.VIX' };
  const extCache = new Map();   // key -> { at, d }

  /* v795【全品种 CNBC 日K符号映射】供 candles 补长/兜底（cnbcDaily）。2026-12-18
   * 全量实测（charts/1Y.json≈501 根/2 年日线）：美股指数 .XXXX、美股个股/ADR/ETF
   * 纯 ticker（=extSym）、港股 XXXX.HK（≥4 位）、韩股 XXXXXX.KS、日股 XXXX.T
   * （兼容 4 位纯数字与 JPX 新式 3位+字母如 285A.T）、台股 XXXX.TW、
   * 港/韩/日/台指数 .HSI/.HSTECH/.KS11/.N225/.TWII；A股/商品/外汇/加密
   * CNBC 该端点无数据（200 空包实测）→ 返回 null 不接入。 */
  function cnbcDailySym(key, a) {
    if (!a || !key) return null;
    const s = String(key);
    if (a.grp === 'us') return (a.kind === 'index' && CNBC_IDX[s]) || null;
    if (a.grp === 'usstock') return a.extSym ? String(a.extSym).toUpperCase() : null;
    if (a.grp === 'hkstock') return /^\d{1,5}$/.test(s) ? ('0000' + s).slice(-4) + '.HK' : null;
    if (a.grp === 'krstock') return /^\d{6}$/.test(s) ? s + '.KS' : null;
    if (a.grp === 'jpstock') return (/^\d{4}$/.test(s) || /^\d{3}[0-9A-Z]$/.test(s)) ? s + '.T' : null;
    if (a.grp === 'twstock') return /^\d{4}$/.test(s) ? s + '.TW' : null;
    if (a.grp === 'apac') {
      if (s === 'HSI') return '.HSI';
      if (s === 'HSTECH') return '.HSTECH';
      if (s === 'KS11') return '.KS11';
      if (s === 'N225') return '.N225';
      if (s === 'TWII') return '.TWII';
      return null;
    }
    return null;
  }

  function cnbcSym(key, a) {
    if (!a) return '';
    if (a.grp === 'usstock') return a.extSym || '';
    if (a.grp === 'us') return CNBC_IDX[key] || '';
    return '';
  }

  async function cnbcJSON(url) {
    try {
      /* v358/v359：直连 CNBC（CORS 全开）加硬闸。以前这里没有超时，
       * 上游挂起时 cnbcRetry 会把「一次挂死」放大成 3 次长等 —— 这正是
       * 「VIX 进去半天显示不出来」的主因。v358 给 4.5s，实测端点常态
       * 1~2s 没问题，但日志里记录过偶发 10s 冷启动，会被误砍；v359 放宽到 8s。 */
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (e2) {} }, 8000) : null;
      let r;
      try {
        r = await fetch(url, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) {
      const P = w.LiveNews && w.LiveNews.proxy;
      if (typeof P !== 'function') throw e;
      const t = await P(url, { timeout: 14000, check: b => String(b).indexOf('FormattedQuote') >= 0 });
      const i = String(t).indexOf('{');
      if (i < 0) throw new Error('bad proxy payload');
      return JSON.parse(String(t).slice(i));
    }
  }

  const cnbcNum = (s) => {
    const v = Number(String(s == null ? '' : s).replace(/[$,%\s]/g, ''));
    return isFinite(v) ? v : null;
  };

  /** 解析单条 CNBC 报价里的延展时段部分；没有盘前/盘后成交就返回 null */
  function parseCnbcExt(x) {
    if (!x) return null;
    const ex = x.ExtendedMktQuote;
    if (!ex || !ex.last) return null;
    const t = String(ex.type || '').toUpperCase();
    const phase = t.indexOf('PRE') === 0 ? 'pre' : t.indexOf('POST') >= 0 ? 'post' : '';
    if (!phase) return null;
    const price = cnbcNum(ex.last);
    if (price == null || price <= 0) return null;
    const chg = cnbcNum(ex.change);
    /* 基准必须是「常规收盘价」而不是更早的 previous_day_closing：
     * CNBC 的 ExtendedMktQuote.change 是相对**当日常规收盘**算的
     * （实测 TSLA 盘后 359.40、change +1.18 → 收盘 358.22，涨幅 0.33%；
     *   拿 previous_day_closing 343.69 去比会算成 +4.6%，差一个量级）。 */
    const regularClose = (chg != null) ? price - chg : cnbcNum(x.previous_day_closing);
    let pct = cnbcNum(ex.change_pct);
    if (pct == null) {
      if (chg != null && regularClose) pct = chg / regularClose * 100;
    }
    return {
      phase,
      price,
      pct,                                  // 盘前/盘后相对常规收盘的涨跌幅
      chg,
      base: regularClose,                   // 常规收盘价（延展时段的比较基准）
      prevClose: cnbcNum(x.previous_day_closing),  // 再往前一天的收盘（对照用，不参与计算）
      regularPct: cnbcNum(x.change_pct),    // 常规时段那一整天的涨跌
      at: Date.now()
    };
  }

  /* ---------------- TradingView 盘前/盘后（覆盖 CNBC 够不到的动态/海外品种） ----------
   * 用户口径：盘前盘后价不光美股要有，韩股/台股也要；而且像 SK 海力士（美股 OTC 代码
   * SKHY）这种「动态合成」品种没有 CNBC extSym，CNBC 取不到盘后价。TradingView 的
   * scanner 按 tv 符号取数（NASDAQ:SKHY / KRX:000660 / TWSE:2330），一次 POST 把整个
   * watchlist 的盘前盘后全拿回来，正好补上 CNBC 的盲区。
   *
   * 接口：POST https://scanner.tradingview.com/global/scan
   *   body {"symbols":{"tickers":[...],"query":{"types":[]}},"columns":[...]}
   *   CORS：用 text/plain 作为 content-type 走 simple request（免预检）；Origin:null（file://）
   *        也回 200。返回 d.data[].d 是列值数组，顺序与 columns 一致。
   *   列：close / premarket_close / postmarket_close（价格，本币）/ currency
   *   —— 涨跌幅不依赖 TV 给的 change 字段，直接用 (price/close-1)*100 算，避免口径歧义。
   * ------------------------------------------------------------------------------ */
  const TV_SCAN = 'https://scanner.tradingview.com/global/scan';
  const TV_EXT_GRPS = ['usstock', 'us', 'krstock', 'twstock'];

  async function tvExtFetch(tvKeys) {
    const cols = ['close', 'premarket_close', 'postmarket_close', 'currency'];
    const tickers = tvKeys.map(k => U.get(k).tv);
    const body = JSON.stringify({ symbols: { tickers: tickers, query: { types: [] } }, columns: cols });
    const res = await fetch(TV_SCAN, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: body,
      cache: 'no-store'
    });
    if (!res.ok) throw new Error('TV HTTP ' + res.status);
    const d = await res.json();
    const byTv = {};
    (d.data || []).forEach(it => { if (it && it.s) byTv[it.s] = it.d; });
    const out = {};
    tvKeys.forEach(k => {
      const a = U.get(k);
      const arr = byTv[a.tv];
      if (!arr || arr[0] == null) return;            // close 都没有 → TV 也不覆盖这个品种
      const close = Number(arr[0]);
      if (!isFinite(close) || close <= 0) return;
      const preC = Number(arr[1]);
      const postC = Number(arr[2]);
      /* v61：台股没有连续盘后（14:00–14:30 定盘，单一价），TV 的 postmarket_close
       * 恒等于常规收盘。照它显示会得到「盘后 2,135.00 +0.00%」这种假读数，
       * 所以与收盘差 <0.05% 的台股 pre/post 一律当没有（与 tvRawExt 同口径）。 */
      const eps = close * 0.0005;
      const isTw = a.grp === 'twstock';
      const preOk = isFinite(preC) && preC > 0 && (!isTw || Math.abs(preC - close) >= eps);
      const postOk = isFinite(postC) && postC > 0 && (!isTw || Math.abs(postC - close) >= eps);
      const st = w.Session && w.Session.state ? w.Session.state(k) : null;
      const usePost = (st && (st.phase === 'post' || st.phase === 'closed'));
      const isPre = !!(st && st.phase === 'pre');
      let phase = null, price = null;
      if (usePost && postOk) { phase = 'post'; price = postC; }
      else if (preOk) { phase = 'pre'; price = preC; }
      /* v200：盘前时段不认残留的 postmarket_close（上一场盘后价），
       * 否则行情页会在 04:00–09:30 ET 误标成「盘后」。宁可不显示，不造假。 */
      else if (postOk && !isPre) { phase = 'post'; price = postC; }
      if (!phase) return;
      out[k] = {
        phase: phase, price: price, pct: (price / close - 1) * 100,
        chg: price - close, base: close, prevClose: close,
        regularPct: null, src: 'tv', at: Date.now()
      };
    });
    return out;
  }

  /** 返回 TV 的 pre/post 收盘原始值（不按当前时段 gating），供韩股/台股合成延展段。
   *  与 tvExtFetch 不同：这里把 premarket_close / postmarket_close 都返回，
   *  由调用方按「是否有差值」自行决定画不画盘前/盘后段，从而做到
   *  「开关只是显示/隐藏，段始终合成」——与美股 Nasdaq 那套逻辑一致。
   *  实测 KRX:000660 盘后 1,176,000 vs 常规 1,132,000（+3.89%）有真实盘后数据。 */
  async function tvRawExt(tvKeys) {
    if (!tvKeys || !tvKeys.length) return {};
    const cols = ['close', 'premarket_close', 'postmarket_close', 'currency'];
    const tickers = tvKeys.map(k => U.get(k).tv);
    const body = JSON.stringify({ symbols: { tickers: tickers, query: { types: [] } }, columns: cols });
    const res = await fetch(TV_SCAN, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: body, cache: 'no-store'
    });
    if (!res.ok) throw new Error('TV HTTP ' + res.status);
    const d = await res.json();
    const byTv = {};
    (d.data || []).forEach(it => { if (it && it.s) byTv[it.s] = it.d; });
    const out = {};
    tvKeys.forEach(k => {
      const a = U.get(k);
      const arr = byTv[a.tv];
      if (!arr || arr[0] == null) return;
      const close = Number(arr[0]);
      if (!isFinite(close) || close <= 0) return;
      const pre = Number(arr[1]);
      const post = Number(arr[2]);
      /* v61：台股没有连续盘后交易（只有 14:00–14:30 的盘后定盘，单一价），
       * TV 回包的 postmarket_close 恒等于常规收盘。这不是「盘后价」，
       * 照着显示会得到「盘后 2,135.00 +0.00%」这种误导性读数，
       * 分时图上也会多接一段平线。台股这边只要与收盘差 <0.05% 就当没有。 */
      const eps = close * 0.0005;
      const realPre = (isFinite(pre) && pre > 0 && (a.grp !== 'twstock' || Math.abs(pre - close) >= eps)) ? pre : null;
      const realPost = (isFinite(post) && post > 0 && (a.grp !== 'twstock' || Math.abs(post - close) >= eps)) ? post : null;
      out[k] = {
        close: close,
        pre: realPre,
        post: realPost
      };
    });
    return out;
  }

  /** 批量取延展时段报价 → { [key]: {phase,price,pct,...} }
   *  45 秒缓存；取不到就返回空对象（行情页不显示这一行，不会造假）
   *
   *  v146：先跑 TradingView（覆盖 SKHY / KRX / TWSE 这类 CNBC 取不到的动态/海外品种），
   *  再跑 CNBC 补美股常规路径；两条都拿不到才不显示。两条源并存，互不删除对方的命中。 */
  async function extQuotes(keys) {
    const want = (keys || []).filter(Boolean);
    if (!want.length) return {};
    const now = Date.now();

    /* ---- ⓪ v570【Nasdaq 同源第一优先】用户实测（11-24 17:07）英伟达列表
     * 「盘前 167.04 · +1.21%」vs 详情盘前分时 159.33 -3.47%，详情是对的。
     * 根因：盘前刚开始、本时段成交稀少时，TV premarket_close / CNBC ext 是
     * 「上一场对应时段的残留价」，被当成今天的盘前现价透出。
     * 修法：pre/post 时段的美股个股一律先用 Nasdaq 官方分时末点（与详情页
     * 盘前分时**完全同源**，nasdaqMinutes 60s 缓存与详情共享，点过详情的品种
     * 零额外请求）；TV/CNBC 仅对 Nasdaq 失败的品种兜底（下面各阶段跳过
     * 已有结果的 key）。查不到/非本场 → 不显示，宁缺勿假。 */
    /* v794【_syncT 提升到函数顶】v765 曾把它声明在 if(nqKeys.length) 块内，而块外
     * ext:tv / ext:cnbc / ext:fallback 三处引用（其中 fallback 无 try/catch）——
     * 只要批里有任何一只拿不到延展价的品种（无夜盘成交的 KXIAY/DIS/GM/QCOM/XOM 等）
     * 就 ReferenceError 直接炸掉整个 extQuotes → refreshExt 整轮失败 → 全列表
     * 盘前/盘后/夜盘行消失（12-18 三张截图实锤），TV/CNBC 兜底也从此恒失效
     * （韩股/台股列表盘后价静默丢失）。提升后全部恢复。 */
    const _syncT = (name, fn) => (typeof w.__mpSyncTimed === 'function' ? w.__mpSyncTimed(name, fn) : fn());
    const nqKeys = want.filter(k => {
      const a = U.get(k);
      /* v588【美股ETF盘前】LYTE(Roundhill Photonics & Optics ETF)等美股 ETF
       * 同样有 Nasdaq 盘前盘后交易；旧门控 kind!=='stock' 把 ETF 全挡在
       * 盘前价/盘前分时之外。这里与详情分支一致，放行 usstock 的 stock/etf。
       * v794：放行 closed（20:00–21:00 ET 清算窗口 / 周末休市回看）——取最近一场
       * 延展末点附 staleMin，清算窗口列表不再全灭（用户口径：至少显示盘后价）；
       * 并移除 slice(0,12) 硬截断，覆盖 want 内全部美股个股/ETF。 */
      if (!a || a.grp !== 'usstock' || (a.kind !== 'stock' && a.kind !== 'etf') || !a.extSym) return false;
      const st = w.Session && w.Session.state ? w.Session.state(k) : null;
      return !!(st && (st.phase === 'pre' || st.phase === 'post' || st.phase === 'closed'));
    });
    const nqMap = {};   // v570：Nasdaq 同源结果（TV/CNBC 都不得覆盖）
    if (nqKeys.length) {
      /* v765：并发改分批 + 批间 setTimeout(0) 让出——防止多个大响应同时返回
       * 连成单个超长微任务链（真机 16.5s 阻塞）。v794：批量 4→6（覆盖全量，
       * cnbcUsMinutes 30s 缓存命中几乎零额外网络开销）。 */
      const got = [];
      const BATCH = 6;
      for (let bi = 0; bi < nqKeys.length; bi += BATCH) {
        const chunk = nqKeys.slice(bi, bi + BATCH);
        const part = await Promise.all(chunk.map(async k => {
          const st = w.Session.state(k);
          /* v791：Nasdaq 同源（线上 403 已死）→ 改 CNBC 分段同源末点（cnbcUsMinutes）。
           * v794：closed 态 expectSeg=null → 最近一场延展末点（盘后/夜盘旧点 + staleMin）。
           * v794b：夜盘窗口（st.night）同样 expectSeg=null——若在此处仍传 'pre'，
           * 无夜盘成交品种的「最近盘后末点」会在 cnbcUsExtOf 内被 expectSeg 过滤掉，
           * gateRec 的 stale 回落永远收不到数据（清单位置形同虚设）。
           * 放行后由 gateRec 统一裁决：night=true 保留 / post 打 stale / 其余留空。 */
          return [k, await cnbcUsExtOf(U.get(k).extSym, (st.night === true || st.phase === 'closed') ? null : st.phase, k)];
        }));
        got.push.apply(got, part);
        if (bi + BATCH < nqKeys.length) await new Promise(r => setTimeout(r, 0));  // 批间让出主线程
      }
      let okN = 0;
      _syncT('ext:nq', () => {
        got.forEach(([k, rec]) => {
          if (rec) { nqMap[k] = rec; extCache.set(k, { at: now, d: rec }); okN++; }
          else extCache.delete(k);   // Nasdaq 失败：清缓存让下一轮重试，不用残留值
        });
      });
      status.nq = okN ? 'ok' : 'fail';
    }

    // ---- ① TradingView：盘前/盘后（覆盖 CNBC 盲区）----
    const tvKeys = want.filter(k => {
      if (nqMap[k]) return false;                     // v570：Nasdaq 已命中，不再让 TV 覆盖
      const a = U.get(k);
      return a && a.tv && TV_EXT_GRPS.indexOf(a.grp) >= 0
        && (!extCache.get(k) || now - extCache.get(k).at > 45000);
    });
    if (tvKeys.length) {
      try {
        const tvMap = await tvExtFetch(tvKeys);
        _syncT('ext:tv', () => {
          tvKeys.forEach(k => {
            if (tvMap[k]) extCache.set(k, { at: now, d: tvMap[k] });
            else extCache.delete(k);
          });
        });
        status.tv = 'ok';
      } catch (e) { status.tv = 'fail'; }
    }

    const byKey = new Map();
    want.forEach(k => {
      const s = cnbcSym(k, U.get(k));
      if (s) byKey.set(k, s);
    });
    const stale = want.filter(k => {
      if (nqMap[k]) return false;                     // v570：Nasdaq 已命中，不让 CNBC 覆盖
      const h = extCache.get(k);
      return !h || now - h.at > 45000;
    });
    const syms = [];
    stale.forEach(k => {
      const s = byKey.get(k);
      if (s && syms.indexOf(s) < 0) syms.push(s);
    });
    if (syms.length) {
      const url = `${CNBC_Q}?symbols=${encodeURIComponent(syms.join('|'))}`
        + '&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1';
      try {
        const d = await cnbcJSON(url);
        const raw = d && d.FormattedQuoteResult && d.FormattedQuoteResult.FormattedQuote;
        _syncT('ext:cnbc', () => {
          const arr = Array.isArray(raw) ? raw : (raw ? [raw] : []);
          const bySym = {};
          arr.forEach(x => { if (x && x.symbol) bySym[String(x.symbol).toUpperCase()] = x; });
          byKey.forEach((sym, k) => {
            if (nqMap[k]) return;                 // v570：Nasdaq 已命中，CNBC 不得覆盖缓存
            const rec = parseCnbcExt(bySym[String(sym).toUpperCase()]);
            // TV 已经给了这个品种就别删（CNBC 偶发抽风返回空时，保留 TV 的命中）
            const tvHit = extCache.get(k) && extCache.get(k).d && extCache.get(k).d.src === 'tv';
            if (rec) extCache.set(k, { at: now, d: rec });
            else if (!tvHit) extCache.delete(k);
          });
        });
        status.ext = 'ok';
      } catch (e) {
        status.ext = 'fail';   // 失败保留旧值（45 秒内仍可用），不抛给调用方
      }
    }
    /* v794：出口守门抽成公共函数——want 缓存路径与 nqMap 覆盖路径共用同一规则，
     * 否则 nqMap 末尾覆盖会把夜盘过滤绕过去。 */
    const gateRec = (k, rec) => {
      if (!rec) return null;
      const stp = w.Session && w.Session.state ? w.Session.state(k) : null;
      /* 夜盘窗口（stp.night，phase 仍是 pre）只认实时夜盘价 rec.night——TV/CNBC
       * 上一场盘后/盘前残留价绝不冒充夜盘价；无夜盘成交的品种回落「最近盘后价 +
       * stale 标注」（清算/休市回看口径），两者都无 → 留空。 */
      if (stp && stp.night === true) {
        if (rec.night === true) return rec;
        if (rec.phase === 'post') return Object.assign({}, rec, { stale: true });
        return null;
      }
      /* v200：盘前时段不认「上一场残留的盘后价」。
       * TV / CNBC 在 04:00–09:30 ET 有时还挂着上一交易日的 postmarket_close，
       * 若原样透出，行情页会在盘前时段误标成「盘后 xxx」——用户问的就是这个。
       * 盘前只认真实盘前价（phase=pre）；拿不到就留空，绝不拿旧盘后价冒充。 */
      if (stp && stp.phase === 'pre' && rec.phase === 'post') return null;
      return rec;
    };
    const out = {};
    want.forEach(k => {
      const rec = gateRec(k, (extCache.get(k) || {}).d);
      if (rec) out[k] = rec;
    });
    /* v570：Nasdaq 同源结果最后覆盖一遍——它的 phase/price 与详情页盘前分时
     * 完全同源同口径，任何 TV/CNBC 缓存残留都不得抢在它前面。 */
    Object.keys(nqMap).forEach(k => {
      const r = gateRec(k, nqMap[k]);
      if (r) out[k] = r; else delete out[k];
    });

    /* 【兜底】CNBC 偶发抽风（限流 / 该时段不给 ExtendedMktQuote）时，个股改用
     * 纳斯达克官方分时推一条盘前/盘后价 —— 那份数据本来就要抓来画分时图，
     * 命中 60 秒缓存就是零成本，不会额外多打请求。
     * 用户口径里「美光没有显示盘后价」就是这么暴露出来的：数据源在、只是
     * 单一路径失败时整行都不见了。 */
    const miss = want.filter(k => {
      if (out[k]) return false;
      const a = U.get(k);
      return !!(a && a.grp === 'usstock' && (a.kind === 'stock' || a.kind === 'etf') && a.extSym);
    }).slice(0, 8);
    if (miss.length) {
      /* v765：fallback 也分批并发（每批 4）+ 批间让出 */
      const got = [];
      const BATCH2 = 4;
      for (let bi = 0; bi < miss.length; bi += BATCH2) {
        const chunk = miss.slice(bi, bi + BATCH2);
        const part = await Promise.all(chunk.map(async k => [k, await cnbcUsExtOf(U.get(k).extSym, null, k)]));
        got.push.apply(got, part);
        if (bi + BATCH2 < miss.length) await new Promise(r => setTimeout(r, 0));
      }
      _syncT('ext:fallback', () => {
        got.forEach(([k, rec]) => {
          if (!rec) return;
          /* v794：fallback 通道同样过 gateRec——夜盘窗口不得让旧盘后价绕闸冒充实时价 */
          const gr = gateRec(k, rec);
          if (!gr) return;
          extCache.set(k, { at: now, d: gr });
          out[k] = gr;
        });
      });
    }
    /* v796【新美股 ETF 常规收盘价 -- 兜底】LYTE 等新 ETF：腾讯无码 / Yahoo 国内不通
     * → 常规报价缺失，列表与详情右上角大数字恒 `--`（12-18 用户截图实锤：暗盘/夜盘
     * 行都有、常规收盘 `--`）。而 cnbcUsExtOf 已拿到 regClose（=rec.base，12-17 收盘）
     * 与 prevClose（上一场常规昨收）→ regularPct=(regClose-preClose)/preClose——语义
     * 就是「最近常规收盘 + 全天涨幅」，与列表大数字口径一致。这里对常规报价缺失的
     * usstock 用它回填 'q:' 报价缓存（regFallback 标记），消除空白。 */
    try {
      want.forEach(k => {
        const a = U.get(k);
        const rec = out[k];
        if (!a || a.grp !== 'usstock' || !rec) return;
        const q0 = cachedQuote(k);
        if (q0 && q0.price > 0) return;                       // 已有常规报价，不覆盖
        if (!(rec.base > 0) || !(rec.prevClose > 0)) return;  // 无有效常规收盘基准
        cache.set('q:' + k, { t: now, d: {
          price: rec.base, prev: rec.prevClose,
          chg: rec.base - rec.prevClose, pct: rec.regularPct,
          prevClose: rec.prevClose, regFallback: true, src: 'cnbc', at: now
        } });
      });
    } catch (eQF) { /* 回填失败不影响延展价 */ }
    return out;
  }

  /** 用纳斯达克分时末点推一份延展时段报价（v570 起升为第一优先，CNBC 失败时兜底）。
   *  expectSeg：当前时段（pre/post）。 Nasdaq 的 chart 有时还是「上一交易日」的
   *  序列（今天盘前尚无成交时），末点 seg 是昨天 reg/post——不按本场时段过滤的话，
   *  昨晚盘后价会被当成今天的盘前价透出（与 tvExtFetch 的 v200 残留防御同款）。 */
  async function nasdaqExtOf(sym, expectSeg, key) {
    try {
      const n = await nasdaqMinutes(sym, key);
      const pts = (n && n.points) || [];
      if (!pts.length) return null;
      const last = pts[pts.length - 1];
      if (!last.seg || last.seg === 'reg') return null;   // 还在常规时段，没有「盘后价」可说
      if (expectSeg && last.seg !== expectSeg) return null;  // v570：非本场时段的点=残留，宁缺勿假
      const isNight = !!(last.etMin >= 1260 || last.etMin < 240);
      let base = n.regClose || n.preClose || pts[0].close;

      /* v688【隔夜涨跌幅基准修正】用户实测「列表英伟达夜盘 +0.81% vs 富途 -1.19%」，
       * 价格几乎相同（137.15 vs 137.16），错在分母：Nasdaq chart 在隔夜段 netChange=UNCH
       * → preClose=0，且隔夜点无 reg 段 → 回退到 `pts[0].close`（隔夜首点 136.05）
       * （隔夜开盘价），算出 +0.81%。正确的隔夜涨跌基准是**常规收盘价**（富途用 138.81）。
       * Nasdaq 免费接口拿不到它（previousClose=150.57 是前前日），但腾讯报价的 price
       * 字段在盘后/隔夜就是常规收盘（实测 usNVDA=138.81，与富途一致）。隔夜时取它作分母。
       * 取不到则退回原逻辑，绝不伪造。 */
      if (isNight && key) {
        try {
          const a = U.get(key);
          const tq = await txQuoteOne(key, a);
          if (tq && isFinite(tq.price) && tq.price > 0) base = tq.price;
        } catch (e) { /* 腾讯失败 → 保留原基准 */ }
      }
      if (!base || !last.close) return null;
      /* v690：多轮实测隔夜分钟序列冻结(末点停22:02/仅1根点)，lastSalePrice 实时。隔夜优先用它。 */
      const price = (isNight && isFinite(n.lastSale) && n.lastSale > 0) ? n.lastSale : last.close;
      return {
        phase: last.seg,
        /* v616/v680：隔夜点归入次日盘前，但对外标 night 供文案写「隔夜」 */
        night: isNight,
        price: price,
        pct: (price - base) / base * 100,
        chg: price - base,
        base: base,
        prevClose: n.preClose,
        regularPct: n.preClose ? (base - n.preClose) / n.preClose * 100 : null,
        src: 'nasdaq',
        at: Date.now()
      };
    } catch (e) { return null; }
  }

  /* ---------------- 链上 RWA 永续（Hyperliquid xyz 子 DEX） ----------------
   * 用户口径：「原油周末要标出暗盘价格，其他商品如果有暗盘或链上价格同理」。
   *
   * 为什么是它：
   *   CME / ICE 周末关门，原油、黄金、股指、个股都没有连续报价。
   *   链上的 RWA 永续合约 7×24 交易，周末和节假日照样成交，
   *   报价对「周末出了什么事」反应最快 —— 这正是「暗盘」想知道的东西。
   *
   * 接口：POST https://api.hyperliquid.xyz/info
   *   body {"type":"allMids","dex":"xyz"}  → 一次返回 142 个标的的最新中间价
   *   回包 {"xyz:CL":"60.21", "xyz:GOLD":"4040.9", ...}（价格是字符串）
   *   CORS：access-control-allow-origin: * ，file:// 下也能直连。
   *
   * 一次请求拿全池，本地按 hl 字段映射，30 秒缓存 —— 开销可以忽略。
   * ------------------------------------------------------------------ */
  const HL_API = 'https://api.hyperliquid.xyz/info';
  const HL_TTL = 30000;
  let hlCache = { at: 0, map: null, chg: null, vol: null, busy: null };

  /* v528：改用 metaAndAssetCtxs 一次拿全池 markPx + prevDayPx（仍是1个请求，
   * 取代原 allMids），直接算「暗盘相对自身24h前」的涨跌——这才是市场判断
   * 暗盘涨/跌的标准口径（非相对现货的基差）。失败回退 allMids 保留价格。 */
  async function hlMids() {
    const now = Date.now();
    if (hlCache.map && now - hlCache.at < HL_TTL) return hlCache.map;
    if (hlCache.busy) return hlCache.busy;
    hlCache.busy = (async () => {
      const fetchBody = async (body) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        try {
          const res = await fetch(HL_API, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body), signal: ctrl.signal, cache: 'no-store'
          });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return await res.json();
        } finally { clearTimeout(timer); }
      };
      try {
        const d = await fetchBody({ type: 'metaAndAssetCtxs', dex: 'xyz' });
        const map = {}, chg = {}, vol = {};
        const uni = (d && d[0] && d[0].universe) || [];
        const ctxs = (d && d[1]) || [];
        const full = {};
        uni.forEach((u, i) => {
          /* v534【排除退市合约】实测 CATL/TENCENT/INNOLIGHT/IBIDEN 的 isDelisted=true、
           * midPx=null、markPx==prevDayPx==冻结价——旧代码用 markPx 当活价展示，
           * 还会算出假「24h 0.00%」。退市合约一律跳过，宁可不显示暗盘。 */
          if (u.isDelisted) return;
          const name = String(u.name || '').split(':').pop().toUpperCase();
          const c = ctxs[i] || {};
          // 优先 midPx（真实中间价）；无 midPx 时不用 markPx（可能是结算冻结价）
          const px = parseFloat(c.midPx ?? c.markPx);
          if (!name || !isFinite(px) || px <= 0) return;
          map[name] = px;
          full[name] = String(u.name || name);   // v813：candleSnapshot 需要 coin 全名
          const prev = parseFloat(c.prevDayPx);
          if (isFinite(prev) && prev > 0) chg[name] = (px - prev) / prev * 100;
          /* v535：24h名义成交量，用于低流动性提示（薄池一笔散户单就能砸波动）。
           * 同一响应里的 dayNtlVlm，零额外请求。 */
          if (isFinite(c.dayNtlVlm) && c.dayNtlVlm > 0) vol[name] = c.dayNtlVlm;
        });
        if (!Object.keys(map).length) throw new Error('meta empty');
        status.hl = 'ok';
        hlCache = { at: Date.now(), map, chg, vol, full, busy: null };
        return map;
      } catch (e) {
        // 回退：仍用 allMids 拿价格（无24h涨跌），不让暗盘价整体消失
        try {
          const d = await fetchBody({ type: 'allMids', dex: 'xyz' });
          const map = {};
          Object.keys(d || {}).forEach(k => {
            const name = k.indexOf(':') >= 0 ? k.split(':').pop() : k;
            const v = parseFloat(d[k]);
            if (name && isFinite(v) && v > 0) map[name.toUpperCase()] = v;
          });
          status.hl = Object.keys(map).length ? 'ok' : 'fail';
          hlCache = { at: Date.now(), map, chg: null, vol: null, full: {}, busy: null };
          return map;
        } catch (e2) {
          status.hl = 'fail'; hlCache.busy = null;
          return hlCache.map || {};
        }
      }
    })();
    return hlCache.busy;
  }

  /** 单个品种的链上价；该品种没配 hl 或取不到时返回 null */
  async function hlQuote(key) {
    const a = U.get(key);
    if (!a) return null;
    /* 用户后续自己添加的品种不一定配过 hl。
     * 美股个股在链上是同名挂牌（NVDA / TSLA / AAPL…），直接用代码试一次；
     * A股/港股没有这么整齐的对应关系，乱猜会把「-90%」的假基差摆到页面上，
     * 所以只对美股个股做这个兜底。
     *
     * v64：日股/韩股/台股改走「同公司海外挂牌」映射（universe 的 ADR_MAP），
     * 例如 000660→SKHX、2330→TSM。这类价格是美元计价的 ADR/GDR，
     * 与本地价格不同币种、还可能不同换算比例，因此**只当参考价**，
     * 由调用方按 adr 标记决定不计算基差。 */
    const adr = (!a.hl && w.UNIVERSE && w.UNIVERSE.adrOf) ? w.UNIVERSE.adrOf(key) : null;
    const sym = a.hl || (adr && adr.sym)
      || ((a.grp === 'usstock' || (a.kind === 'stock' && a.secid && /^105\./.test(a.secid))) ? key : null);
    if (!sym) return null;
    const map = await hlMids();
    const p = map[String(sym).toUpperCase()];
    if (!p) return null;
    const symKey = String(sym).toUpperCase();
    /* v535：港元品种（阿里 BABA ADR 1:8）先折每股再换算港元等价 */
    const local = altLocalPrice(key, p, adr);
    /* v813【收盘锚点】Hyperliquid candleSnapshot 取该合约自身在「最近一次已结束的
     * 美股常规收盘时刻（美东 16:00）」的价格 → sinceClose=（现价-锚点价)/锚点价。
     * 周末/周一夜盘即相对上周五收盘，消除「24h 前已是休市价」的失真；同源相减
     * 不受链上基差干扰。拿不到锚点价 → sinceClose 缺省，展示回退 24h。 */
    let sinceClose = null;
    try {
      const _ts = lastUsRegCloseTs();
      const _full = (hlCache.full && hlCache.full[symKey]) || '';
      const _rc = await hlRefClose(_full, symKey, _ts);
      if (_rc > 0 && p > 0) sinceClose = (p - _rc) / _rc * 100;
    } catch (eSc) { /* 锚点失败 → 回退 24h */ }
    return { price: local.price, sym: sym, at: hlCache.at, adr: adr || null,
             fxNote: local.fxNote, usdPx: local.usdPx,
             fullSym: (hlCache.full && hlCache.full[symKey]) || '',
             sinceClose: sinceClose,
             chg24h: (hlCache.chg && isFinite(hlCache.chg[symKey])) ? hlCache.chg[symKey] : null,
             vol24h: (hlCache.vol && isFinite(hlCache.vol[symKey])) ? hlCache.vol[symKey] : null };
  }

  /* ================= v813【收盘锚点】暗盘/链上双源统一基准 =================
   * 口径：最近一次「已结束」的美股常规收盘（美东 16:00）时刻。
   *   · 周末 / 周一 16:00 前的全部时段（含周日夜盘、周一凌晨）→ 上周五 16:00 ET；
   *   · 交易日 16:00 之后（盘后/夜盘）→ 当日 16:00 ET；
   *   · 交易日盘中 → 上一交易日 16:00 ET（alt 行本就只在休市时展示，此处仅兜底）。
   * 双源各自取「自己在该时刻的价格」再相减（严禁跨源/与正股收盘相减）：
   *   · 暗盘 HL：candleSnapshot 1h K 线；
   *   · 链上 DEX：DexScreener latest 无 OHLCV → 借 GeckoTerminal 池子 OHLCV；
   *     网络映射缺失 / GT 失败 → 回退原有 24h 涨跌，绝不显示假数据。
   * 锚点每 60s 重算；每 (源, 标的, 锚点) 只拉一次 → 同一收盘期内零额外轮询压力。 */
  let _altAnchor = { ts: 0, at: 0, key: '' };
  function _etWallToTs(y, mo, dd, hh, mm) {
    let ts = Date.UTC(y, mo - 1, dd, hh, mm) + 5 * 3600e3;   // 先按 EST(UTC-5)
    try {
      const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false });
      let h = +f.format(new Date(ts)); if (h === 24) h = 0;
      const diff = hh - h;
      if (diff) ts += diff * 3600e3;   // DST 修正（夏令时 ET=UTC-4）
    } catch (e) {}
    return ts;
  }
  function _prevTradingDay(y, mo, dd) {
    let t = Date.UTC(y, mo - 1, dd);
    for (;;) {
      t -= 86400000;
      const wd = new Date(t).getUTCDay();
      if (wd >= 1 && wd <= 5) break;
    }
    const d = new Date(t);
    return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
  }
  function lastUsRegCloseTs(now) {
    const n = now || new Date();
    if (_altAnchor.at && Date.now() - _altAnchor.at < 60000) return _altAnchor.ts;
    const f = (opts) => new Intl.DateTimeFormat('en-CA', Object.assign({ timeZone: 'America/New_York' }, opts));
    const y = +f({ year: 'numeric' }).format(n);
    const mo = +f({ month: '2-digit' }).format(n);
    const dd = +f({ day: '2-digit' }).format(n);
    const hm = f({ hour: '2-digit', minute: '2-digit', hour12: false }).format(n).split(':');
    const hh = (+hm[0] === 24) ? 0 : +hm[0];
    const mi = +hm[1];
    const wd = new Date(Date.UTC(y, mo - 1, dd)).getUTCDay();   // 0=周日 … 6=周六
    let p;
    if (wd === 0 || wd === 6 || (hh * 60 + mi) < 960) p = _prevTradingDay(y, mo, dd);
    else p = [y, mo, dd];
    const ts = _etWallToTs(p[0], p[1], p[2], 16, 0);
    _altAnchor = { ts: ts, at: Date.now(), key: p.join('-') };
    return ts;
  }
  const _hlRefCache = new Map();   // key: COIN|anchorTs → { px, at }
  /* v814：HIP-3 builder-market 合约名（如暗盘 xyz:MU / xyz:TSM）大小写敏感——
   * HL 主市场 coin 可全大写，但带 'dex:' 前缀的必须保持前缀小写（实测 'XYZ:MU'
   * 返回 null、'xyz:MU' 返回 K 线）。冒号前缀原样保留，冒号后才放大写。 */
  function _hlCoinNorm(x) {
    const s = String(x || '');
    const i = s.indexOf(':');
    return i > 0 ? s.slice(0, i + 1) + s.slice(i + 1).toUpperCase() : s.toUpperCase();
  }
  async function hlRefClose(symFull, symShort, anchorTs) {
    if (!(anchorTs > 0)) return 0;
    const key = _hlCoinNorm(String(symFull || symShort || '')) + '|' + anchorTs;
    const hit = _hlRefCache.get(key);
    if (hit) return hit.px;
    const reqs = [symFull, symShort].map(_hlCoinNorm)
      .filter((x, i, arr) => x && arr.indexOf(x) === i);
    for (const coin of reqs) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        let arr;
        try {
          const res = await fetch(HL_API, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'candleSnapshot', req: { coin: coin, interval: '1h',
              startTime: anchorTs - 2 * 3600e3, endTime: anchorTs + 3600e3 } }),
            signal: ctrl.signal, cache: 'no-store'
          });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          arr = await res.json();
        } finally { clearTimeout(timer); }
        if (!Array.isArray(arr) || !arr.length) continue;
        /* 行格式两态（v814 实测）：主市场=数组 [timeMs, open, high, low, close, …]；
         * HIP-3 builder-market（xyz: 前缀）=对象 {t,T,s,i,o,c,h,l,v,n}。
         * 取锚点时刻的合约自身价：优先「收盘时刻 ≤ 锚点」的最后一根 1h K 的 close；
         * 锚点落在未收 K 内用其 open。 */
        const rows = arr.map(r => Array.isArray(r)
          ? { t: +r[0], o: parseFloat(r[1]), c: parseFloat(r[4]) }
          : { t: +(r && r.t), o: parseFloat(r && r.o), c: parseFloat(r && r.c) })
          .filter(r => isFinite(r.t) && r.t > 0 && isFinite(r.o) && r.o > 0)
          .sort((a, b) => a.t - b.t);
        let px = 0;
        for (const r of rows) { if (r.t + 3600e3 <= anchorTs && isFinite(r.c) && r.c > 0) px = r.c; }
        if (!(px > 0)) {
          for (const r of rows) { if (r.t <= anchorTs && isFinite(r.o) && r.o > 0) { px = r.o; break; } }
        }
        if (px > 0) { _hlRefCache.set(key, { px: px, at: Date.now() }); return px; }
      } catch (eHl) { /* 下一个候选 coin 名重试 */ }
    }
    return 0;
  }
  const GT_API = 'https://api.geckoterminal.com/api/v2';
  const GT_NET = { ethereum: 'eth', eth: 'eth', solana: 'sol', base: 'base', polygon: 'polygon_pos',
    arbitrum: 'arbitrum', optimism: 'optimism', bsc: 'bsc', avax: 'avax', avalanche: 'avax',
    sui: 'sui', linea: 'linea', zksync: 'zksync', blast: 'blast', matic: 'polygon_pos' };
  const _dexRefCache = new Map();  // key: pairAddr|anchorTs → { px, at }
  async function dexRefClose(pairAddr, chain, anchorTs) {
    if (!(anchorTs > 0) || !pairAddr || !chain) return 0;
    const net = GT_NET[String(chain).toLowerCase()];
    if (!net) return 0;                        // 网络映射缺失 → 调用方回退 24h
    const key = String(pairAddr).toLowerCase() + '|' + anchorTs;
    const hit = _dexRefCache.get(key);
    if (hit) return hit.px;
    const url = GT_API + '/networks/' + net + '/pools/' + encodeURIComponent(pairAddr)
      /* v814：minute15 limit=200 只回溯 50h，周一凌晨回不到上周五收盘锚点（距今
       * 约 66h）→ px 恒 0 → 链上行恒回退 24h。改 hour K（120 根=120h 窗口，
       * 锚点必在窗内），收盘判定同步改 60min。 */
      + '/ohlcv/hour?aggregate=60&limit=120&currency=usd&token=base';
    try {
      const d = await getJSON(url, 120000, 'gt');
      const list = (((d || {}).data || {}).attributes || {}).ohlcv_list || [];
      const rows = list.map(r => ({ t: +r[0] * 1000, o: parseFloat(r[1]), c: parseFloat(r[4]) }))
        .filter(r => isFinite(r.t) && r.t > 0 && isFinite(r.o) && r.o > 0)
        .sort((a, b) => a.t - b.t);
      let px = 0;
      for (const r of rows) { if (r.t + 3600e3 <= anchorTs && isFinite(r.c) && r.c > 0) px = r.c; }
      if (!(px > 0)) {
        for (const r of rows) { if (r.t <= anchorTs && isFinite(r.o) && r.o > 0) { px = r.o; break; } }
      }
      if (px > 0) { _dexRefCache.set(key, { px: px, at: Date.now() }); return px; }
    } catch (eGt) { /* GT 失败/限流 → 调用方回退 24h */ }
    return 0;
  }

  /* ---------------- 韩股：常规 + 盘后（Nextrade 애프터마켓）分钟线 ----------------
   * 用户口径：「韩股 15:40–16:00 定价，16:00–20:00 连续盘后，源可以是 KIS / yfinance」。
   * 实测结论（2026-11-08）：
   *   · yfinance 就是 Yahoo 的封装，Yahoo 对 000660.KS 用 includePrePost=true
   *     在 5天/1分钟、1个月/5分钟两个区间里 **15:30 之后一个点都没有** —— 走不通；
   *   · TradingView 没有 NXT 交易所符号（NXT:000660 查无此标的）；
   *   · Nextrade 官网行情在会员门户后面，无公开接口；네이버/다음/토스 也没有 NXT 字段；
   *   · **Naver 的 fchart 分钟接口**（fchart.stock.naver.com/sise.nhn）却完整覆盖了：
   *       15:40–15:59 单一价（收盘定价，实测 11-06 全天恒为 1,132,000）
   *       16:00–19:59 连续成交（实测逐分钟变化，18:00 之后只有 Nextrade 在交易）
   *     即 Nextrade 애프터마켓 15:40–20:00 的分钟序列。**盘前 08:00–08:50 该源没有**。
   * 所以：韩股盘后分时用这个源，盘前仍然没有（不编）。
   * 返回的 volume 是**当日累计量**，这里按日切差分还原成每分钟量，否则量能柱会一路爬升。
   */
  const KR_MIN_TTL = 45000;
  const krMinCache = new Map();

  async function krNaverMinutes(key) {
    const a = U.get(key);
    if (!a || a.grp !== 'krstock' || !a.tv) return null;
    const code = String(a.tv).split(':')[1] || String(key);
    if (!/^\d{6}$/.test(code)) return null;
    const hit = krMinCache.get(code);
    if (hit && Date.now() - hit.at < KR_MIN_TTL) return hit.d;
    if (typeof location !== 'undefined' && location.protocol === 'file:') return null;
    const target = 'https://fchart.stock.naver.com/sise.nhn?symbol=' + code
      + '&timeframe=minute&count=700&requestType=0';
    let txt = '';
    /* v574【可观测】把失败阶段记到 window.__krMinDbg，详情页 note 会带出来，
     * 下次「没有盘后按钮」时能一眼看出断在代理还是解析，不再靠猜。 */
    const dbg = (err, extra) => {
      try { w.__krMinDbg = Object.assign({ code: code, err: String(err || ''), at: Date.now() }, extra || {}); } catch (e) {}
    };
    try {
      /* v574：先试直连（个别 WebView/原生通道会放行），失败再走代理。 */
      try {
        const rd = await fetch(target, { cache: 'no-store' });
        if (rd.ok) {
          const td = await rd.text();
          if (td && td.indexOf('data="') >= 0) txt = td;
        }
      } catch (e0) { /* 预期内：无 CORS 头 */ }
      if (!txt) {
        const r = await proxyFetch(target);
        if (r.ok) {
          const t = await r.text();
          if (t && t.indexOf('data="') >= 0) txt = t;
          else dbg('proxy body no data attr', { len: t ? t.length : 0, head: t ? String(t).slice(0, 60) : '' });
        } else dbg('proxy HTTP ' + r.status);
      } else dbg('', { via: 'direct' });
    } catch (e) { dbg('proxyFetch ' + (e && e.name || 'err') + ': ' + String(e && e.message || e).slice(0, 60)); }
    if (!txt) {
      const P = w.LiveNews && w.LiveNews.proxy;
      if (typeof P !== 'function') { dbg('no proxy channel'); return null; }
      try {
        /* v573：check 从 `data="` 放宽到 `data=` —— 代理池通道（allorigins 等）会把
         * 引号转义成 data=&quot; / data=\"，原校验直接判假 200 → 韩股盘后分时永远拿不到。 */
        txt = String(await P(target, { timeout: 15000, raw: true, check: b => String(b).indexOf('data=') >= 0 }));
      } catch (e) { dbg('live proxy ' + (e && e.name || 'err')); return null; }
    }
    /* v573：统一还原被包装通道转义的引号，否则下面的 data="..." 正则匹配不到。 */
    txt = String(txt).replace(/&quot;/g, '"').replace(/\\"/g, '"');
    const raw = [];
    const re = /data="([^"]+)"/g;
    let m;
    while ((m = re.exec(txt))) raw.push(m[1]);
    if (!raw.length) return null;
    const lastDay = raw[raw.length - 1].slice(0, 8);
    const pts = [];
    let prevCum = 0;
    for (const line of raw) {
      const f = line.split('|');
      if (!f[0] || f[0].slice(0, 8) !== lastDay) continue;
      const close = +f[4];
      if (!isFinite(close) || close <= 0) continue;
      const y = +f[0].slice(0, 4), mo = +f[0].slice(4, 6), dd = +f[0].slice(6, 8);
      const hh = +f[0].slice(8, 10), mi = +f[0].slice(10, 12);
      const hm = hh * 60 + mi;
      const cum = +f[5] || 0;
      const vol = cum > prevCum ? cum - prevCum : 0;
      if (cum) prevCum = cum;
      const seg = hm < 540 ? 'pre' : (hm <= 930 ? 'reg' : 'post');
      pts.push({
        /* v274：Naver 分钟的时间是 KST，东财常规段是北京时间 —— 直接当 UTC 装
         * 桶会出现「左上角 16:08」（KST）与顶部/图轴（北京）差一小时的两套钟。
         * 统一换算成北京时间（-1h），Date.UTC 负小时自动跨日进位。 */
        time: Math.floor(Date.UTC(y, mo - 1, dd, hh - 1, mi) / 1000),
        open: close, high: close, low: close, close: close,
        volume: vol, seg: seg,
        auction: (seg === 'post' && hm < 960) ? true : undefined
      });
    }
    if (pts.length < 20) return null;
    const d = { points: pts, day: lastDay };
    krMinCache.set(code, { at: Date.now(), d: d });
    return d;
  }

  /* ---------------- 日股 夜間PTS（Japannext J-Market） ----------------
   * 用户口径：「日股有 PTS 盘前盘后，你要想办法揭露」。
   * 事实：东证主板没有美股式盘前盘后；Japannext 的 J-Market 提供 17:00–次日 06:00
   * 的夜间连续交易（Yahoo!ファイナンス 页面明确写着数据来自 ジャパンネクスト証券，
   * 并给「東証終値比」）。免费可得的入口就是这个页面。
   * 实测 6758：夜間PTS 4,255，东证终值比 +2.73%。
   * 注意：YJ 没有公开的分时接口 —— 所以只报「最新价 + 相对东证收盘涨跌幅」，
   * 不画曲线（画就是编）。
   */
  const JP_PTS_TTL = 60000;
  const jpPtsCache = new Map();

  async function jpPtsQuote(key) {
    const a = U.get(key);
    if (!a || a.grp !== 'jpstock' || !a.tv) return null;
    const code = String(a.tv).split(':')[1];
    if (!/^\d{4}$/.test(code)) return null;
    const hit = jpPtsCache.get(code);
    if (hit && Date.now() - hit.at < JP_PTS_TTL) return hit.d;
    if (typeof location !== 'undefined' && location.protocol === 'file:') return null;
    const url = 'https://finance.yahoo.co.jp/quote/' + code + '.T';
    /* 取原文优先走**同源 /__proxy**：部署环境自带，返回的是原始 HTML，不会被限流。
     * 代理池（含 jina 镜像）作为兜底 —— 但 jina 会把页面转成 Markdown，
     * `夜間PTS</span>` 这种标记就没了，所以下面两种形态都要能解析。 */
    let html = '';
    try {
      if (typeof location !== 'undefined' && location.protocol.indexOf('http') === 0) {
        const r = await fetch('/__proxy?u=' + encodeURIComponent(url), { cache: 'no-store' });
        if (r.ok) {
          const t = await r.text();
          if (t && t.indexOf('夜間PTS') >= 0) html = t;
        }
      }
    } catch (e) { /* 走兜底 */ }
    if (!html) {
      const P = w.LiveNews && w.LiveNews.proxy;
      if (typeof P !== 'function') return null;
      try {
        html = String(await P(url, { timeout: 18000, raw: true, check: b => String(b).indexOf('夜間PTS') >= 0 }));
      } catch (e) { return null; }
    }
    let price = 0, pct = null;
    const s = html.indexOf('夜間PTS</span>');
    if (s >= 0) {
      const seg = html.slice(s, s + 1500);
      const pm = /_StyledNumber__value_[^"]*">\s*([\d,]+(?:\.\d+)?)\s*</.exec(seg);
      if (pm) price = +pm[1].replace(/,/g, '');
      const cm = /東証終値比[\s\S]{0,300}?_StyledNumber__value_[^"]*">\s*([+-]?[\d.]+)\s*</.exec(seg);
      if (cm) pct = +cm[1];
    }
    if (!price) {
      /* Markdown 形态：夜間PTS 4,255 … 東証終値比 +2.73% */
      const mp = /夜間PTS\s*\|?\s*([\d,]+(?:\.\d+)?)/.exec(html);
      if (mp) price = +mp[1].replace(/,/g, '');
      const mc = /東証終値比\s*\|?\s*([+-]?[\d.]+)\s*%?/.exec(html);
      if (mc) pct = +mc[1];
    }
    if (!isFinite(price) || price <= 0) return null;
    const d = { price: price, pct: pct, code: code, at: Date.now(), src: 'jp-pts' };
    jpPtsCache.set(code, { at: Date.now(), d: d });
    return d;
  }

  /* ---------------- 币安封装 ---------------- */

  /** 依次试币安各域名，第一个成功的记住，下次直接用 */
  async function bnJSON(path) {
    const errs = [];
    for (let n = 0; n < BN_HOSTS.length; n++) {
      const i = (bnHost + n) % BN_HOSTS.length;
      try {
        const d = await getJSON(BN_HOSTS[i] + path, 0, null);
        bnHost = i;
        status.binance = 'ok';
        status.bnHost = BN_HOSTS[i].replace('https://', '').split('/')[0];
        return d;
      } catch (e) { errs.push(String((e && e.message) || e)); }
    }
    throw new Error('币安全部域名不可达（' + errs[errs.length - 1] + '）');
  }

  /* 币安全挂时的备用行情：OKX / 火币。
   * 国内网络下这两个站点比币安更容易连通，接口都带 CORS 头。
   * 只提供现价与 24h 涨跌幅 —— 加密面板要的就是这两个数。 */
  function okxInst(sym) {
    const b = String(sym || '').toUpperCase().replace(/USDT$/, '');
    return b ? b + '-USDT' : '';
  }
  /* v752【P2c】OKX K线（crypto 分时兜底）。OKX candles 返回倒序（最新在前），
   * 反转为正序；ts 为真实 UTC 毫秒，返回 unix 秒（调用处再 shift 转北京分量）。 */
  async function okxKline(sym, limit) {
    const inst = okxInst(sym);
    if (!inst) throw new Error('no okx inst');
    const d = await getJSON('https://www.okx.com/api/v5/market/candles?instId='
      + encodeURIComponent(inst) + '&bar=5m&limit=' + (limit || 288), 9000, null);
    const rows = d && d.data;
    if (!Array.isArray(rows) || !rows.length) throw new Error('bad okx payload');
    return rows.slice().reverse().map(k => ({
      time: Math.floor(+k[0] / 1000),
      open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] || 0,
      amount: +k[6] || 0
    }));
  }

  async function altTickers(syms) {
    const out = [];
    await Promise.all((syms || []).map(async (sym) => {
      const inst = okxInst(sym);
      if (!inst) return;
      // ① OKX
      try {
        const d = await getJSON('https://www.okx.com/api/v5/market/ticker?instId=' + encodeURIComponent(inst), 5000, null);
        const r = d && d.data && d.data[0];
        const last = r ? +r.last : 0;
        const open = r ? +r.open24h : 0;
        if (last > 0) {
          out.push({ symbol: sym, lastPrice: last, priceChangePercent: open > 0 ? (last - open) / open * 100 : 0 });
          return;
        }
      } catch (e) { /* 下一家 */ }
      // ② 火币 HTX
      try {
        const d = await getJSON('https://api.huobi.pro/market/detail/merged?symbol=' + inst.replace('-', '').toLowerCase(), 5000, null);
        const t = d && d.tick;
        const last = t ? +t.close : 0;
        const open = t ? +t.open : 0;
        if (last > 0) {
          out.push({ symbol: sym, lastPrice: last, priceChangePercent: open > 0 ? (last - open) / open * 100 : 0 });
        }
      } catch (e) { /* 没辙了 */ }
    }));
    return out;
  }

  const BN_IV = { min: '5m', d: '1d', w: '1w', m: '1M', '1m': '1m' };

  async function bnKline(sym, interval, limit) {
    /* v166：币安单次最多 1000 根，要全历史就按 endTime 往前翻页 */
    if (limit <= 1000) {
      const d = await bnJSON(`/klines?symbol=${sym}&interval=${interval}&limit=${limit}`);
      if (!Array.isArray(d)) throw new Error('bad binance payload');
      return d.map(k => ({
        time: Math.floor(k[0] / 1000),
        open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5],
        amount: +k[7] || 0
      }));
    }
    let out = [];
    let endTime = null;
    while (out.length < limit) {
      const n = Math.min(1000, limit - out.length);
      const q = `/klines?symbol=${sym}&interval=${interval}&limit=${n}`
        + (endTime ? `&endTime=${endTime}` : '');
      const d = await bnJSON(q);
      if (!Array.isArray(d) || !d.length) break;
      out = d.concat(out);
      endTime = d[0][0] - 1;
      if (d.length < n) break;
    }
    return out.slice(-limit).map(k => ({
      time: Math.floor(k[0] / 1000),
      open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5],
      amount: +k[7] || 0
    }));
  }

  /* ---------------- Yahoo 封装（VIX 等东财没有的标的） ----------------
   * 浏览器直连 Yahoo 无 CORS 头，走 jina 代理（返回体带 "Markdown Content:" 前缀）。
   * 服务端形态（server.py / news_live.py）可直连，无此限制。
   */
  const YAHOO_CHART = 'https://query1.finance.yahoo.com/v8/finance/chart/';
  const JINA_PROXY = 'https://r.jina.ai/';

  async function yahooChart(sym, interval, range) {
    /* 【v166 关键】range=max 会被 Yahoo **偷偷降级粒度**：
     * 实测 ^SOX ?interval=1d&range=max 只回 391 根（1994 起每月一根 ≈ 月线），
     * AAPL / ^GSPC 也只回 169 根 —— 照它画「日K」等于只剩几根柱子。
     * 要真·全历史必须用 period1/period2：period1=0 会从最早一根给起
     * （实测 ^SOX 日线 8184 根 / 周线 1698 / 月线 392）。
     * 所以约定 range==='epoch' 表示「我要从上市到现在」。 */
    const qs = (range === 'epoch')
      ? ('interval=' + interval + '&period1=0&period2=' + Math.floor(Date.now() / 1000))
      : ('interval=' + interval + '&range=' + range);
    const target = `${YAHOO_CHART}${encodeURIComponent(sym)}?${qs}`;
    let url = target;
    /* v331【外汇日K 取数失败】range=epoch（period1=0）历史极长，走代理会超时/截断，
     * 而浏览器直连 Yahoo 又被 CORS 拦，于是外汇日K整条失败（美元离岸人民币实测）。
     * epoch 失败时自动回退 5y（≈1300 根，足够画日K全貌），再不行才如实失败。 */
    const tryOnce = async (tgt) => {
      try {
        const raw = await proxyText(tgt, 'https://finance.yahoo.com/');
        const c0 = String(raw || '').indexOf('{');
        if (c0 >= 0 && String(raw).indexOf('"chart"') >= 0) {
          return JSON.parse(String(raw).slice(c0));
        }
      } catch (e) { /* 落原 fetch 路径 */ }
      try {
        const r = await fetch(tgt, { cache: 'no-store' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const t = await r.text();
        return JSON.parse(t.slice(t.indexOf('{')));
      } catch (e) {
        const P = w.LiveNews && w.LiveNews.proxy;
        if (typeof P !== 'function') throw e;
        const t = await P(tgt, { timeout: 8000, check: b => String(b).indexOf('"chart"') >= 0 });  /* v384: 6s→8s（jina 偶发 10s+，6s 误杀台日韩） */
        const cut = String(t).indexOf('{');
        if (cut < 0) throw new Error('bad proxy payload');
        return JSON.parse(String(t).slice(cut));
      }
    };
    try {
      return await tryOnce(target);
    } catch (e0) {
      if (range === 'epoch') {
        const alt = `${YAHOO_CHART}${encodeURIComponent(sym)}?interval=${interval}&range=5y`;
        return await tryOnce(alt);
      }
      throw e0;
    }
  }

  async function yahooBars(sym, interval, range, beijing) {
    const d = await yahooChart(sym, interval, range);
    const res = d.chart.result[0];
    const ts = res.timestamp || [];
    const q = (res.indicators.quote || [{}])[0];
    const off = (res.meta && res.meta.gmtoffset) || 0;
    /* v364【日线默认前复权】Yahoo 的 quote OHLC 是**未复权**价，分红/拆股日
     * 会出现大跳空（铠侠 285A.T 拆股：9750 → 20716 量级断崖，用户实测）。
     * indicators.adjclose 是 Yahoo 已算好的「最新价为基准」的前复权 close，
     * 按 factor = adjclose/close 缩放 OHLC 即可平掉跳空；只对日线粒度生效
     * （1m/5m 分时 adjclose == close，不动，避免影响分时/昨收口径）。
     * 至此三条日K链全部前复权：东财 fqt=1、腾讯 *fqkline qfq、Yahoo adjclose。 */
    const ADJ_IV = { '1d': 1, '1wk': 1, '1mo': 1 };
    const adjA = ADJ_IV[interval]
      ? ((((res.indicators || {}).adjclose || [{}])[0]).adjclose || null) : null;
    const out = [];
    for (let i = 0; i < ts.length; i++) {
      const c0 = (q.close || [])[i];
      if (c0 == null || !isFinite(c0)) continue;
      let c = c0, o = (q.open || [])[i] || c0, h = (q.high || [])[i] || c0, l = (q.low || [])[i] || c0;
      if (adjA && adjA[i] != null && isFinite(adjA[i]) && c0 > 0) {
        const f = adjA[i] / c0;
        if (isFinite(f) && f > 0 && Math.abs(f - 1) > 1e-9) { o *= f; h *= f; l *= f; c *= f; }
      }
      /* v330：时间轴约定 = 「北京时间墙上时间装进 UTC 分量」（与东财/腾讯一致）。
       * 日K用交易所日期（ts+gmtoffset）；分时若原样输出交易所墙上时间，图上会
       * 显示 12:36（ET）而不是北京 01:36，右侧收盘留白也会算错 ——
       * 分时调用一律传 beijing=true，改用 ts+8h。 */
      const t = beijing ? (ts[i] + 8 * 3600) : (ts[i] + off);
      out.push({
        time: Math.floor(t / 60) * 60,
        open: o,
        high: h,
        low: l,
        close: c,
        volume: (q.volume || [])[i] || 0
      });
    }
    return { points: out, prevClose: (res.meta && res.meta.chartPreviousClose) || 0,
             name: (res.meta && (res.meta.shortName || res.meta.longName)) || '' };
  }

  /* v364【东财海外日K前复权校准】东财对海外市场（日/台/韩 + v515 美股）不支持
   * fqt 复权 —— emKline(…, fqt=1) 拿到的仍是未复权价，拆股/配股日出现大跳空
   * （铠侠 285A 实测 4.6万 → 2万断崖；英伟达 NVDA 10:1 拆股 1251 → 135）。
   * Yahoo 日线 close（v364 起已按 adjclose 缩放，**本身即「最新价为基准」的前复权价**）
   * 与东财同日收盘之比就是逐日复权因子：按「日期」对齐后把东财 OHLC 乘上该因子
   * 即完成前复权 —— 只缩放价格，点数/成交量/成交额仍用东财（不换主源）。
   * Yahoo 拿不到时维持东财原样（有图优先于精确）。因子表缓存 10 分钟。
   * v515：range 改为可配 —— 日韩沿用 1y（响应小、代理稳）；美股必须 5y
   * （拆股常在数年前，1y 只覆盖近一年会漏因子、断崖照旧；不用 epoch 是
   *   v331 教训：period1=0 全历史走代理会超时/截断，5y≈1255 根足够覆盖）。 */
  const _emFqCache = new Map();
  /* v516：新增 timeoutMs —— A股走东财 fqt=1 已复权，校准只是兜底，用 1.5s 短试，
   * 超时即放弃，绝不拖慢详情首屏；海外品种不设限时（v515 已实测可达）。
   * 失败结果同样缓存 10 分钟，避免每次切周期都重等一次超时。 */
  async function emOverseasFqFactor(ysd, range, timeoutMs) {
    const rg = range || '1y';
    const ck = ysd + '|' + rg;                    // 各市场/各 range 因子表隔离，避免串味
    const hit = _emFqCache.get(ck);
    if (hit && Date.now() - hit.t < 600000) return hit.f;  // f=null 即失败缓存，也吃命中
    const f = {};
    try {
      const y = timeoutMs > 0
        ? await Promise.race([
            yahooBars(ysd, '1d', rg),
            new Promise((_, rej) => setTimeout(() => rej(new Error('fq factor timeout')), timeoutMs))
          ])
        : await yahooBars(ysd, '1d', rg);
      for (const p of (y && y.points) || []) {
        if (!(p.close > 0)) continue;
        f[new Date(p.time * 1000).toISOString().slice(0, 10)] = p.close;
      }
    } catch (e) {
      _emFqCache.set(ck, { t: Date.now(), f: null });
      return null;
    }
    if (!Object.keys(f).length) { _emFqCache.set(ck, { t: Date.now(), f: null }); return null; }
    _emFqCache.set(ck, { t: Date.now(), f: f });
    return f;
  }
  /* FQ_LIB_BEGIN —— 本段纯函数由 tools/test_fq_universal.js 从源码直接提取测试，勿移动标记 */
  /* v515：日K精确命中；周/月K的 time 可能落在非交易日，向前回溯最多 10 天取
   * 最近交易日因子（正常日K 100% 精确命中，不触发回溯，零回归风险）。 */
  function fqFactorAt(f, day) {
    if (f[day] > 0) return f[day];
    const t0 = Date.parse(day + 'T00:00:00Z');
    if (!isFinite(t0)) return 0;
    for (let d = 1; d <= 10; d++) {
      const k = new Date(t0 - d * 86400000).toISOString().slice(0, 10);
      if (f[k] > 0) return f[k];
    }
    return 0;
  }
  /* v516【全品种前复权校准】v515 只按 grp 白名单修美股/日/台/韩，港股与动态
   * 注册的 ETF 仍是缺口，将来新增市场也会再漏一次。改为「按数据特征判定」：
   * 逐日 factor = Yahoo 前复权收盘 / 东财同日收盘。已复权的源（A股东财 fqt=1、
   * 港股、指数）factor 是一条平线；未复权的源在拆股/大比例送转日会出现
   * **阶梯跳变**（NVDA 10 倍、铠侠 2 倍）。只有检测到真实阶梯才缩放，
   * 平线品种一根都不动 —— 因此可安全推广到所有个股/ETF，零回归风险。
   * 另外把因子归一化到「最新一根 = 1」：v515 直接乘绝对因子，若 Yahoo 与
   * 东财当日收盘有细微口径差，会把最新价改成 Yahoo 的价、与顶部快照打架；
   * 归一化后最新价恒定不变，只回溯调整历史。 */
  function emFqNeeded(a) {
    if (!a || a.src !== 'em' || !a.secid) return false;   // 非东财链不借 Yahoo 因子
    if (a.kind === 'stock' || a.kind === 'etf') return true; // 个股/ETF（含动态注册）
    return a.grp === 'usstock' || a.grp === 'hkstock' || a.grp === 'cnstock'
        || a.grp === 'jpstock' || a.grp === 'twstock' || a.grp === 'krstock';
  }
  function emFqRange(a) {
    /* 美股/港股/A股拆股与高送转可能远至数年前，1y 覆盖不到；日韩台沿用 1y
     * （v364 已实测有效，响应更小、代理更稳）。 */
    if (a.grp === 'cnstock') return '1y';   // A股仅兜底短试，响应小、覆盖近一年即可
    return (a.grp === 'usstock' || a.grp === 'hkstock') ? '5y' : '1y';
  }
  function emFqApply(pts, fq) {
    const n = pts && pts.length;
    if (!n || n < 2 || !fq) return 0;
    const fac = new Array(n).fill(0);
    for (let i = 0; i < n; i++) {
      const day = new Date(pts[i].time * 1000).toISOString().slice(0, 10);
      const yc = fqFactorAt(fq, day);
      if (yc > 0 && pts[i].close > 0) fac[i] = yc / pts[i].close;
    }
    /* 阶梯判定：相邻因子比值 >1.3 视为一次复权事件；并要求跳变前后各有一段
     * 平稳平台（±10%），排除周/月K日期错位或单日脏数据造成的孤立噪声。 */
    let jumpAt = -1, jump = 1.3;
    for (let i = 1; i < n; i++) {
      if (!(fac[i] > 0) || !(fac[i - 1] > 0)) continue;
      const r = fac[i] / fac[i - 1];
      const j = r >= 1 ? r : 1 / r;
      if (j <= jump) continue;
      const prevOK = (fac[i - 2] > 0 && Math.abs(fac[i - 1] / fac[i - 2] - 1) < 0.1);
      const nextOK = (fac[i + 1] > 0 && Math.abs(fac[i + 1] / fac[i] - 1) < 0.1);
      if (!prevOK || !nextOK) continue;   // 两侧都要平稳：孤立单日尖峰不算复权事件
      jump = j; jumpAt = i;
    }
    if (jumpAt < 0) return 0;                 // 无复权阶梯：已复权或脏数据，完全不动
    let last = 0;
    for (let i = n - 1; i >= 0; i--) if (fac[i] > 0) { last = fac[i]; break; }
    if (!(last > 0)) return 0;
    let changed = 0;
    for (let i = 0; i < n; i++) {
      if (!(fac[i] > 0)) continue;
      const k = fac[i] / last;                // 归一化：最新一根 = 1
      if (!(isFinite(k) && k > 0) || Math.abs(k - 1) < 1e-9) continue;
      const p = pts[i];
      p.open *= k; p.high *= k; p.low *= k; p.close *= k;
      changed++;
    }
    return changed;
  }
  /* FQ_LIB_END */

  /* ---------------- v372 同花顺兜底（仅 A股 / ETF，最后一道） ----------------
   * 实测（2026-11-16）：`d.10jqka.com.cn` 浏览器 fetch 直连 200 且**带 CORS**
   * （不需要代理/后端）；分时 `v6/time/hs_<code>/last.js`（`时间,价,额,均价,量`，
   * 含昨收 pre）、日K `v6/line/hs_<code>/01/last.js` 140 根
   * （`日期,开,高,低,收,量,额`）。**`/01/` 是前复权**，且与腾讯 qfq 逐日一致
   * （600519 末根收盘 1435.26 完全相同）→ 口径可直接复用。
   * 覆盖只有 A股/ETF（指数 `1A0001`、港股、美股、商品实测全 404），
   * 所以只作**最后一道兜底**：腾讯优先 → 东财 → 同花顺；
   * 正常路径一次都不会请求它，**零额外延迟**。 */
  const THS_BASE = 'https://d.10jqka.com.cn/v6/';
  const thsCache = new Map();
  /* 同花顺指数用 `zs_` 前缀，且编码是它自己的体系（实测）：
   *   zs_1A0001=上证指数 zs_1A0002=A股指数 zs_1A0003=B股指数 zs_1B0001=工业指数
   *   zs_399001=深证成指 zs_399006=创业板指 zs_399005=中小100
   * 沪深300（zs_000300）同花顺未收录 → 该品种不映射，继续走腾讯/东财。 */
  const THS_IDX = { AX: 'zs_1A0001', SZ: 'zs_399001', CYB: 'zs_399006' };
  function thsSymbolOf(key) {
    const k = String(key);
    if (THS_IDX[k]) return THS_IDX[k];
    if (!/^\d{6}$/.test(k)) return null;            // 其余只支持六位 A股/ETF
    const a = U.get(k);
    /* 未注册的六位代码（如搜索来的 ETF 510300 未合成进 ASSETS）也允许尝试 ——
     * 同花顺 `hs_` 前缀对 A股/ETF 通用，误判成本只是多一次兜底请求。 */
    if (!a) return 'hs_' + k;
    const isCn = a.grp === 'cnstock' || a.grp === 'cn' || a.kind === 'etf' || a.kind === 'stock';
    return isCn ? ('hs_' + k) : null;
  }
  async function thsJSON(path, ttl) {
    const hit = thsCache.get(path);
    if (hit && Date.now() - hit.t < ttl) return hit.d;
    /* v379：同花顺加 2.5s 显式硬闸（原 fetch 无上限超时，挂起会拖死兜底链） */
    const _ac = typeof AbortController === 'function' ? new AbortController() : null;
    const _tm = _ac ? setTimeout(() => { try { _ac.abort(); } catch (e) {} }, 4000) : null;  /* v384: 2.5s→4s 弱网容错 */
    let r;
    try {
      r = await fetch(THS_BASE + path, { cache: 'no-store', signal: _ac ? _ac.signal : undefined });
    } finally { if (_tm) clearTimeout(_tm); }
    if (!r.ok) throw new Error('ths HTTP ' + r.status);
    const txt = await r.text();
    const i = txt.indexOf('{'), j = txt.lastIndexOf('}');
    if (i < 0 || j <= i) throw new Error('ths bad payload');
    const d = JSON.parse(txt.slice(i, j + 1));
    /* 同花顺两种结构：
     *   分时 → {"hs_600519": {name,pre,date,data:"0930,价,额,均价,量;…"}}
     *   日K  → 扁平 {"num","year","rt","total","start","name","data":"日期,开,高,低,收,…;…"}
     * 取「第一个值是对象」的那层，否则用整个 d（v372 首版误取 num 导致日K 恒 0 根）。 */
    /* 判据用「有没有顶层 data 字符串」而不是「第一个 key 是不是对象」——
     * 日K 的第一个 key 是 year（对象，记每年根数），按位置判断会取错层（v372 实测 0 根）。 */
    const box = (typeof d.data === 'string')
      ? d
      : ((d[Object.keys(d)[0]] && typeof d[Object.keys(d)[0]] === 'object') ? d[Object.keys(d)[0]] : d);
    thsCache.set(path, { t: Date.now(), d: box });
    return box;
  }
  async function thsMinute(key) {
    const sym = thsSymbolOf(key);
    if (!sym) return null;
    const b = await thsJSON('time/' + sym + '/last.js', 20000);
    const ymd = String(b.date || '');
    if (!/^\d{8}$/.test(ymd)) throw new Error('ths no date');
    const Y = +ymd.slice(0, 4), M = +ymd.slice(4, 6) - 1, D = +ymd.slice(6, 8);
    const pts = [];
    for (const seg of String(b.data || '').split(';')) {
      const p = seg.split(',');
      if (p.length < 2) continue;
      const hm = String(p[0]).replace(/\D/g, '');
      if (hm.length < 4) continue;
      const c = +p[1];
      if (!(c > 0)) continue;
      const t = Math.floor(Date.UTC(Y, M, D, +hm.slice(0, 2), +hm.slice(2, 4)) / 1000);
      if (!isFinite(t)) continue;
      /* 分时只有成交价：OHLC 同值，volume 置 0（副图按走势画） */
      pts.push({ time: t, open: c, high: c, low: c, close: c, volume: 0 });
    }
    if (pts.length < 20) throw new Error('ths min thin');
    const pre = +b.pre || 0;
    return { points: pts, preClose: pre || pts[0].close };
  }
  async function thsDaily(key, n) {
    const sym = thsSymbolOf(key);
    if (!sym) return [];
    const b = await thsJSON('line/' + sym + '/01/last.js', 30 * 60e3);
    const out = [];
    for (const seg of String(b.data || '').split(';')) {
      const p = seg.split(',');
      if (p.length < 5) continue;
      const s = p[0];
      if (!/^\d{8}$/.test(s)) continue;
      const t = Math.floor(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)) / 1000);
      const o = +p[1], hi = +p[2], lo = +p[3], c = +p[4];
      if (!(c > 0) || !isFinite(t)) continue;
      out.push({ time: t, open: o || c, high: hi || c, low: lo || c, close: c, volume: +p[5] || 0 });
    }
    return n ? out.slice(-n) : out;
  }

  /* ---------------- CBOE 官方（VIX 的唯一可靠源） ----------------
   *
   * 原来 VIX 走 Yahoo（^VIX）。问题是 query1.finance.yahoo.com
   * 在国内**直连根本不通**（实测 code=000），只能吃代理池里最后一次成功的旧值 ——
   * 于是 VIX 一边显示「-0.72% 休市」，实际当天已经跌了 17.4%。
   * 波动率指数是黑天鹅的第一现场，用陈价等于把这个面板最值钱的功能废掉。
   *
   * cdn-api.cboe.com 是 CBOE 自家 CDN（CloudFront），**国内直连可达**
   * （实测 200 / 2.0s），延迟 15 分钟，字段齐全：
   *   现价 / 涨跌额 / 涨跌幅 / 昨收 / 开高低 —— 日涨跌直接用它给的，不自己瞎算。
   * 分钟线在 charts/intraday，日线在 charts/historical（1990 年至今）。
   *
   * 唯一坑：它不回 Access-Control-Allow-Origin，浏览器 fetch 必被 CORS 拦。
   * 所以统一走 LiveNews.proxy（APK 里是原生同源代理，浏览器里是 jina 镜像）。
   */
  const CBOE = {
    q: 'https://cdn-api.cboe.com/api/global/delayed_quotes/quotes/_VIX.json',
    intraday: 'https://cdn-api.cboe.com/api/global/delayed_quotes/charts/intraday/_VIX.json',
    daily: 'https://cdn-api.cboe.com/api/global/delayed_quotes/charts/historical/_VIX.json',
  };

  /** 从可能带 Markdown 包装的文本里取出 JSON（jina 会在前后加标题行） */
  function takeJSON(t) {
    const s = String(t == null ? '' : t);
    const i = s.indexOf('{');
    const j = s.lastIndexOf('}');
    if (i < 0 || j <= i) return null;
    try { return JSON.parse(s.slice(i, j + 1)); } catch (e) { return null; }
  }

  async function cboeJSON(url, ttl) {
    const hit = cache.get(url);
    if (hit && Date.now() - hit.t < (ttl || 30000)) return hit.d;
    let d = null;
    // ① 直连：少数环境（原生容器 / 服务端渲染）不走同源策略
    try {
      const r = await fetch(url, { cache: 'no-store' });
      if (r.ok) d = await r.json();
    } catch (e) { /* 预期内：CORS */ }
    // ② 统一代理池（jina 偶尔会慢到十几秒，给足时间；它仍是国内唯一能直连的中转）
    if (!d) {
      const P = w.LiveNews && w.LiveNews.proxy;
      if (typeof P === 'function') {
        try {
          const t = await P(url, { timeout: 22000, check: b => String(b).indexOf('"data"') >= 0 });
          d = takeJSON(t);
        } catch (e) { /* 落到下面 */ }
      }
    }
    /* ③ 失败时用旧值顶上（最多 10 分钟）。
     * 为什么必须有这一层：VIX 只有 CBOE 一个可靠源，而浏览器里它必须过代理。
     * 代理抖一次，面板就变成「-- 失败」，可实际上 15 分钟前的 -17.4% 仍然是对的
     * （CBOE 本身就是延迟 15 分钟的报价）。显示陈价 + 标注，比显示「失败」有用得多。 */
    if (!d) {
      if (hit && Date.now() - hit.t < 10 * 60000) {
        status.cboe = 'stale';
        return hit.d;
      }
      status.cboe = 'fail';
      throw new Error('CBOE 不可达（直连被 CORS 拦、代理未通）');
    }
    status.cboe = 'ok';
    cache.set(url, { t: Date.now(), d });
    return d;
  }

  /** VIX 快照：日涨跌幅直接用官方给的，避免自算口径漂移 */
  async function cboeQuote() {
    const d = await cboeJSON(CBOE.q, 25000);
    const x = (d && d.data) || {};
    const price = +x.current_price;
    if (!(price > 0)) throw new Error('CBOE 无有效报价');
    const prev = +x.prev_day_close || (price - (+x.price_change || 0));
    if (!(prev > 0)) throw new Error('CBOE 缺昨收');
    return {
      price, prev,
      chg: price - prev,
      // 官方给了 price_change_percent，优先用；没给再自算
      pct: isFinite(+x.price_change_percent) ? +x.price_change_percent
        : (price - prev) / prev * 100,
      open: +x.open || 0, high: +x.high || 0, low: +x.low || 0,
      at: Date.now(), src: 'cboe',
      delayMin: 15,
    };
  }

  /** VIX 当日分钟序列（美东字面量 → 真实 UTC epoch） */
  async function cboeMinutes() {
    const [d, snap] = await Promise.all([
      cboeJSON(CBOE.intraday, 45000),
      cboeJSON(CBOE.q, 45000).catch(() => null),
    ]);
    const arr = (d && d.data) || [];
    const rows = [];
    for (const x of arr) {
      const c = x && x.price ? +x.price.close : 0;
      if (!(c > 0) || !x.datetime) continue;    // 开盘集合竞价那根给的是 0，扔掉
      rows.push({ dt: String(x.datetime), c, o: +x.price.open || c, h: +x.price.high || c, l: +x.price.low || c });
    }
    if (!rows.length) throw new Error('CBOE 无分钟线');

    /* 时区：datetime 是**美东本地时间**字面量。
     * 直接用固定 -5h 会在夏令时（EDT=-4h）错一小时，ageMin 就会误判成「休市」。
     * 用快照的 UTC 时间戳反推偏移，四舍五入到整小时（延迟 15 分钟不影响取整）：
     *   14:52Z − 09:37(当UTC解析) = 5h15m → round = 5 → EST ✓
     * 这样冬夏令时都自动对。 */
    const lastLocal = Date.parse(rows[rows.length - 1].dt + 'Z');
    const snapUTC = snap && snap.timestamp ? Date.parse(String(snap.timestamp).replace(' ', 'T') + 'Z') : NaN;
    let offH = 5;
    if (isFinite(snapUTC) && isFinite(lastLocal)) {
      const guess = Math.round((snapUTC - lastLocal) / 3600000);
      if (guess >= 3 && guess <= 6) offH = guess;
    }
    const offMs = offH * 3600000;
    return rows.map(r => {
      /* 【时区口径统一】全站时间轴约定是「北京时间墙上时间装进 UTC 分量」
       * （见 tMin 注释：Date.UTC 直接吃北京时间字面量）。
       * 这里 CBOE 给的是美东本地时间，先 +offH 变 UTC，再 +8h 才是北京 ——
       * 之前只做了 ET→UTC，于是 VIX 分时显示成 17:xx（UTC），
       * 和别的品种差 8 小时（用户：分时左上角时间看着很乱）。 */
      const t = Math.floor((Date.parse(r.dt + 'Z') + offMs) / 60000) * 60 + 8 * 3600;
      return { time: t, open: r.o, high: r.h, low: r.l, close: r.c, volume: 0 };
    }).filter(p => isFinite(p.time));
  }

  /** VIX 日线（详情页日K / 长周期） */
  let _vixDailySrc = 'cboe';
  async function cboeDaily(limit) {
    /* v359：CBOE historical 在浏览器里被 CORS 拦（实测 Failed to fetch），
     * 同源代理 404 / workers.dev 国内不可达 → 原来 VIX 日K 恒空白。
     * 先走 CNBC 1Y 日线（直连 200、CORS 全开、514 根）；CNBC 也失败
     * 才回落原 CBOE + 代理链，绝不合成假数据。 */
    try {
      const cd = await cnbcDaily('.VIX');
      if (cd && cd.length >= 20) { _vixDailySrc = 'cnbc'; return cd.slice(-(limit || 260)); }
    } catch (e) { /* 落原链路 */ }
    _vixDailySrc = 'cboe';
    const d = await cboeJSON(CBOE.daily, 6 * 3600e3);
    const arr = (d && d.data) || [];
    const out = [];
    for (const x of arr) {
      const c = +x.close;
      if (!(c > 0) || !x.date) continue;
      out.push({
        time: tDay(String(x.date)),
        open: +x.open || c, high: +x.high || c, low: +x.low || c, close: c,
        volume: +x.volume || 0,
      });
    }
    if (!out.length) throw new Error('CBOE 无日线');
    // 当天的日线还没生成，用盘中快照补一根，否则图上少了最新一天
    try {
      const q = await cboeQuote();
      const today = tDay(new Date().toISOString().slice(0, 10));
      const last = out[out.length - 1];
      if (last.time < today) {
        out.push({ time: today, open: q.open || q.price, high: q.high || q.price, low: q.low || q.price, close: q.price, volume: 0 });
      } else {
        last.close = q.price;
        last.high = Math.max(last.high, q.price);
        last.low = Math.min(last.low, q.price);
      }
    } catch (e) { /* 快照失败不影响日线 */ }
    return out.slice(-(limit || 260));
  }

  /* ---------------- 对外统一接口 ---------------- */

  /* v166：K 线放开到全历史。之前 {d:260,w:160,m:84}＝日K只有一年，
   * 用户要「从有行情那天起到今天」。东财 kline 接口 lmt 给大值即可（end=20500101）；
   * Yahoo 的 range 也从 1y/5y/10y 改成 max。 */
  const LIMIT = { d: 9000, w: 3000, m: 1500 };

  /* v301【全品种 Yahoo 兜底 · 东财被封/无历史时】把 universe key 映射成 Yahoo 符号。
   * 实测本机东财全线被掐后，Yahoo chart 对 A股/港股/美股/日股/韩股/台股/指数/外汇/
   * 美债收益率/商品/海外期指全部可用 —— 这是「任何源失败自动换源」的核心备用路。 */
  function yahooSymbolFor(key, a) {
    if (a && a.yh) return a.yh;
    if (a && a.sym && a.src === 'yahoo') return a.sym;
    const k = String(key || '');
    /* 显式映射表（指数/外汇/美债/商品/期指） */
    const MAP = {
      SPX: '^GSPC', IXIC: '^IXIC', DJI: '^DJI', HSI: '^HSI', N225: '^N225', KOSPI: '^KS11', TWSE: '^TWII',
      /* v580【A股指数串源修复】上证/深证等内部 key 是字母缩写（AX/SZ/CYB…），
       * 旧代码落到「美股 ticker」兜底直接把 AX 抓成 NYSE 的 Axos Financial（86 美元），
       * 用户实测上证指数分时显示「价 86.17 / 全天 -97.57% / Yahoo」——串了完全无关的
       * 美股。补上正确的 Yahoo 指数代码；这组品种有东财实时源，Yahoo 仅在其它源全挂时兜底。 */
      AX: '000001.SS', HS300: '000300.SS', SZ: '399001.SZ', CYB: '399006.SZ',
      SZ50: '000016.SS', KC50: '000688.SS',
      USDCNH: 'CNH=X', USDJPY: 'JPY=X', EURUSD: 'EURUSD=X', DXY: 'DX-Y.NYB',
      US10Y: '^TNX', US30Y: '^TYX', US5Y: '^FVX',
      /* US2Y：^IRX 是 13 周国库券，不是 2 年期 —— 宁可不出也不冒充 */
      WTI: 'CL=F', BRENT: 'BZ=F', GOLD: 'GC=F', SILVER: 'SI=F', COPPER: 'HG=F', NG: 'NG=F',
      ES: 'ES=F', NQ: 'NQ=F', YM: 'YM=F', NK: 'NKD=F', A50: 'XIN9.FGI',
      IF: null, IH: null, IC: null, IM: null, TL: null, T: null, TF: null, TS: null
    };
    if (Object.prototype.hasOwnProperty.call(MAP, k)) return MAP[k];
    /* 代码型 */
    /* v309：韩股 6 位（005930）必须先判，否则被当成 A 股深市 005930.SZ（实测 404） */
    if (a && a.grp === 'krstock' && /^\d{6}$/.test(k)) return k + '.KS';
    if (/^\d{6}$/.test(k)) {                       // A股：6/9 开头沪，其余深
      return (k[0] === '6' || k[0] === '9') ? k + '.SS' : k + '.SZ';
    }
    if (/^\d{5}$/.test(k)) return k.replace(/^0+/, '').padStart(4, '0') + '.HK';  // 港股 5 位
    if (/^\d{4}$/.test(k)) {
      const a2 = a || {};
      if (a2.grp === 'twstock') return k + '.TW';
      if (a2.grp === 'jpstock') return k + '.T';
      return k + '.T';
    }
    /* v788【铠侠 285A 长期 empty 真根因】JPX 新式代码为「3 位数字+字母」（285A 铠侠），
     * 纯 \d{4} 匹配不到 → yahooSymbolFor 返回 null → 整个 Yahoo 分支被跳过 →
     * 连 yahooBars 都到不了（降级重试无从谈起）。日股组补 3 数字+字母 → .T。 */
    if (/^\d{3}[0-9A-Z]$/.test(k) && a && a.grp === 'jpstock') return k + '.T';
    if (/^\d{6}$/.test(k) && a && a.grp === 'krstock') return k + '.KS';
    /* v580【串源硬闸】字母 key 当美股 ticker 前，必须排除非美股品种：
     * 上证 AX/深证 SZ 这类内部缩写、港股字母 key 一旦落到 Yahoo 裸代码就会抓到
     * 同名的美股（AX=Axos Financial）。只有美股组、或品种自身声明 src:'yahoo'/
     * 已带 sym 的，才允许用裸 key 当 ticker。拿不准就返回 null（如实失败，绝不冒充）。 */
    if (/^[A-Z.]{1,6}$/.test(k)) {
      const g = (a && a.grp) || '';
      const NON_US = /^(cn|cnstock|hkstock|apac|krstock|jpstock|twstock|fx|rate|cmdty|cffex|bondfut|glbfut|energy|metal|option)$/;
      if (a && a.src !== 'yahoo' && NON_US.test(g)) return null;
      return k;
    }
    return null;
  }

  /* v302【Yahoo 美债收益率缩放】^TNX/^TYX/^FVX/^IRX 返回的是「收益率×10」
   * （4.3% 返回 43.0）。这里统一 /10，与东财/CNBC 口径对齐。 */
  /* v330：^TNX/^TYX/^FVX/^IRX 的口径分两代：旧版 Yahoo 回 49.6（百分数×10），
   * 现在回 4.96（已是百分数）。固定 ×0.1 会把 5Y 收益率画成 0.496，再和报价的
   * 4.960 拼出「全天 -89.97%」的假跌幅与一条贴底直线（美债5Y 实测）。
   * 改为按序列中位数量级判定，两代口径都正确。 */
  function yahooUnit(ys, pts) {
    if (!/^\^(TNX|TYX|FVX|IRX)$/.test(String(ys || ''))) return 1;
    const arr = pts || [];
    const mid = arr.length ? arr[Math.floor(arr.length / 2)].close : 0;
    return (mid > 20) ? 0.1 : 1;
  }
  function yahooScale(pts, ys) {
    const f = yahooUnit(ys, pts);
    if (!pts || !pts.length || f === 1) return pts;
    return pts.map(p => ({
      time: p.time, volume: p.volume || 0,
      open: p.open * f, high: p.high * f, low: p.low * f, close: p.close * f
    }));
  }

  /* v308【K线不卡死】emHistJSON 会串行试 2 个东财域名 + 代理，最坏 27s；
   * 给它 1.2 秒硬闸（v398 2.5s→1.2s），超时立即进并行兜底，别让自检/页面白等。 */
  function klineFast(p, ms) {
    return Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => rej(new Error('em kline slow')), ms || 1200))
    ]);
  }

  /* v327：把跨日分时裁到「最近一场」。时间轴约定是「北京墙上时间装进 UTC 分量」，
   * 真实时刻 = time*1000 - 8h；再按品种交易所时区取日期，才和 Yahoo 的交易日对齐。
   * 只保留最后一天；若该天点数过少（<5，说明刚开盘或只有一两笔），退回原序列不动。 */
  function trimToLatestSession(pts, a) {
    try {
      const type = a.sess || (U.GROUPS[a.grp] && U.GROUPS[a.grp].session) || 'cn';
      const cfg = (w.Session && w.Session.SESSIONS) ? w.Session.SESSIONS[type] : null;
      const tz = (cfg && cfg.tz) || 'America/New_York';
      const fmt = fmtOf('en-CA', tz, { year: 'numeric', month: '2-digit', day: '2-digit' });
      const days = pts.map(p => fmt.format(new Date(p.time * 1000 - 8 * 3600e3)));
      let latest = days[days.length - 1];
      /* v394【常规分时看「上一个完整交易日」】盘前时段"今天"只有盘前几根，
       * 用户口径：没点「盘前分时」时，常规分时该显示上一个交易日的完整分时
       * （已收盘、满屏），而不是当天盘前的碎线（截图：19:48 显示 18:00–19:30）。
       * 判据：最新一天**最后一点**的交易所当地时刻早于常规开盘（segs[0][0]，
       * 美股 570=09:30）→ 当天常规还没开 → 回退到前一个交易日。
       * 24h 品种（fx/rate，segs[0][0]=0）永不满足，不受影响。 */
      try {
        const hm = fmtOf('en-GB', tz, { hour: '2-digit', minute: '2-digit', hour12: false });
        const lastT = pts[pts.length - 1].time;
        const s = hm.format(new Date(lastT * 1000 - 8 * 3600e3));
        const mm = (+s.slice(0, 2)) * 60 + (+s.slice(3, 5));
        const openMin = (cfg && cfg.segs && cfg.segs[0]) ? cfg.segs[0][0] : 570;
        const uniq = days.filter((d, i) => i === 0 || d !== days[i - 1]);
        if (mm < openMin && uniq.length >= 2) latest = uniq[uniq.length - 2];
      } catch (e2) { /* 判断失败就保持最新一天 */ }
      const out = pts.filter((p, i) => days[i] === latest);
      /* v789：取消「<5 根回退全部多日 pts」——刚开盘今日仅 2~4 根时会把 5 日 316 根
       * 整条吐出去（美股指数开盘 0–20 分钟多日拼接根因之一）。改为 out 非空即返回
       * （只留最新一天，哪怕 1 根）；仅 out 为空才回退原序列。 */
      return out.length > 0 ? out : pts;
    } catch (e) { return pts; }
  }

  /* v789：从「裁剪前」的原始分钟序列里取倒数第二个交易日的末点收盘价
   *（Yahoo 5m/5d 兜底的昨收基准）。交易日归属与 trimToLatestSession 同口径：
   * 真实时刻 = time - 8h 后按品种交易所时区取日期。找不到返回 0。 */
  function prevDayCloseOf(pts, a) {
    try {
      const arr = pts || [];
      if (arr.length < 2) return 0;
      const type = (a && (a.sess || (U.GROUPS[a.grp] && U.GROUPS[a.grp].session))) || 'cn';
      const cfg = (w.Session && w.Session.SESSIONS) ? w.Session.SESSIONS[type] : null;
      const tz = (cfg && cfg.tz) || 'America/New_York';
      const fmt = fmtOf('en-CA', tz, { year: 'numeric', month: '2-digit', day: '2-digit' });
      const day = t => fmt.format(new Date(t * 1000 - 8 * 3600e3));
      const lastDay = day(arr[arr.length - 1].time);
      for (let i = arr.length - 2; i >= 0; i--) {
        if (day(arr[i].time) !== lastDay && arr[i].close > 0) return arr[i].close;
      }
    } catch (eP) {}
    return 0;
  }

  /* v580【早盘短序列防误杀】按「当前交易所当地时刻距开盘的分钟数」给出分时
   * 序列的合理最少点数。根因：A股/港股 09:30 开盘，09:34~09:45 时东财 trends2
   * 只有 5~16 根（实测 09:45 上证/沪深300/恒生均 16 根，末点即当前分钟，是真数据），
   * 但 intradayRaw 竞速分支固定要求 >15 / >30 根 → 判为「数据不合格」→ 所有源竞速
   * 失败 → intraday() 落 readMinCache() 显示「缓存」（用户 09:34 两网络都看到缓存、
   * 同时段韩日台因 08:00 开盘已有 45~106 根而正常显示东财源）。
   * 修法：门槛随已开盘分钟数增长，上限仍是原来的固定值（不改变满场时的严格度），
   * 只对「刚开盘、点数天然就少」的时段放宽。判定只用时段表 + 本机时钟，零网络请求。
   * 参数 full = 该分支原有固定门槛（15 或 30），floor = 早盘最低放行点数。 */
  function minBarsForSession(a, full, floor) {
    full = full || 30;
    floor = floor || 4;
    try {
      const type = a.sess || (U.GROUPS[a.grp] && U.GROUPS[a.grp].session) || 'cn';
      const cfg = (w.Session && w.Session.SESSIONS) ? w.Session.SESSIONS[type] : null;
      if (!cfg || !cfg.segs || !cfg.tz || cfg.always || cfg.weekly || cfg.cme || cfg.vix24) return full;
      /* 只处理常规时段有明确开盘点的市场（cn/hk/jp/kr/tw/apac/us）；
       * 24h 品种本来就不走这条竞速分支，保持原门槛。 */
      /* v775【冬令时已验证】cfg.tz='America/New_York' 是 IANA 时区，Intl 自动处理 DST：
       * 实测北京 2026-12-15 03:11 → 纽约 14:11(EST/UTC-5)，已开盘分钟算 281；
       * 夏令时同刻会自动变 15:11(EDT/UTC-4)。勿改成写死 ± 偏移。 */
      const fmt = fmtOf('en-GB', cfg.tz, { hour: '2-digit', minute: '2-digit', hour12: false });
      const s = fmt.format(new Date());
      const now = (+s.slice(0, 2)) * 60 + (+s.slice(3, 5));
      /* 找当前所处的交易段；用交易所当地分钟 - 该段开盘分钟 + 1 作已开盘分钟数。
       * 午休则取上一段收盘后的下一场尚未开始 → 归入满场（此时点数本应很多）。 */
      let elapsed = -1;
      for (let i = 0; i < cfg.segs.length; i++) {
        const b = cfg.segs[i][0], e = cfg.segs[i][1];
        if (now >= b && now < e) { elapsed = now - b + 1; break; }
      }
      if (elapsed < 0) return full;               // 休市：维持原门槛（此时读缓存是正确行为）
      if (elapsed + 1 >= full) return full;        // 已开盘足够久：原门槛严格不变
      /* 留 1 根余量：东财 trends2 在 09:45 实测正好回 16 根（=已开盘分钟数），
       * 门槛取 elapsed-1 确保这种「满额短序列」不会被边界误杀；下限由 floor 兜住。 */
      return Math.max(floor, Math.min(full, elapsed - 1));
    } catch (e) { return full; }
  }

  /* v324【回滚 v322/v323】撤掉「今日K补根」整套逻辑：日K完全以原生K线源
   * （东财/腾讯/新浪/Yahoo/CBOE）为准，上游给到哪根就显示到哪根，
   * 不再用报价/分时拼当日K线（用户口径：以能获取K线为主，重绘是没办法的办法）。 */
  async function candles(key, mode) {
    const a = U.get(key);
    if (!a) throw new Error('unknown asset ' + key);
    const m = LIMIT[mode] || 200;
    try {
      let pts;
      /* v354【国内 ETF 期权日K：东财 10. 段优先，新浪并列/兜底】
       * 台账判决（v311）：新浪官方 getOptionDayline 等三个接口恒返回 data:null，
       * 只有东财 10. 段能拉出 20 根日 K。原来的「新浪先、东财兜底」顺序反了，
       * 且本机东财可达后应第一时间命中。1.2s 硬闸（v398），超时立刻落新浪，防白等。
       * 中金所股指期权 8. 段（由 cffexOptionChain 的 secid 经 synthSecid 注册为
       * src:'em'）走下方 emFirstKey 的 emKline 主源分支，同样是东财优先。 */
      if (a && a.src === 'sinaopt') {
        try {
          const num = String(a.opSina || key).replace(/^CON_OP_/, '');
          const ep = await klineFast(emKline('10.' + num, 101, m, 1), 1200);
          /* v557：emKline 固定 klt=101 日线，周/月必须客户端聚合 */
          if (ep && ep.length >= 5) return finalize({ points: dedupe(toMode(ep, mode, m)), synthetic: false, src: 'em' });
        } catch (e) { /* 落新浪 */ }
        try {
          const sd = await sinaOptionDaily(a.opSina || key, m);
          if (sd.length >= 5) return finalize({ points: dedupe(toMode(sd, mode, m)), synthetic: false, src: 'sina' });
        } catch (e) { /* 如实失败，绝不合成 */ }
      }
      /* v311【美股期权日K 硬直达】动态 OCC 合约此前落 em 只回 1 根；
       * 直接打 Yahoo v8 chart 1d/6mo 有 34 根。期权新挂牌寿命短，门槛 ≥5 根。 */
      if (a && a.src === 'yahoo' && a.grp === 'option') {
        const oy = await yahooBars(a.sym || key, '1d', '6mo');
        const op = yahooScale(oy && oy.points, a.sym || key);
        if (op && op.length >= 5) {
          /* v557：yahoo v8 固定 '1d'，周/月必须客户端聚合 */
          return finalize({ points: dedupe(toMode(op, mode, m)), synthetic: false, src: 'yahoo' });
        }
      }
      /* v311【新浪外盘日K】A50 2594 根（2016 起）；CL/GC/NG/HG 同接口。
       * v312 修 TDZ：此处不能引用 dk（其 const 声明在后面的 v309 直达块，会抛
       * "Cannot access 'dk' before initialization" 打断整条 K 线链）。 */
      if (RT_OVERRIDE[key] && RT_OVERRIDE[key].t === 'sinag') {
        const gd = await sinaGlobalDaily(RT_OVERRIDE[key].sym.replace(/^hf_/, ''), m);
        if (gd.length >= 20) return finalize({ points: dedupe(toMode(gd, mode, m)), synthetic: false, src: 'sina' });
      }
      /* v309【K线直达】主源一次命中，不再先撞东财 4 秒。
       * v353：白名单品种跳过直达，回到下方「东财 emKline 主源」完整分支。
       * 这里不能简单提前 return —— 该分支内含「东财海外历史短 → Nasdaq/Yahoo
       * 补长」与「<20 根主动抛错进并行竞速兜底」两段保护，提前 return 会让
       * SPX / SOX / PLTR 这类东财历史很短的品种少一大截 K 线。 */
      const dk = emFirstKey(key, a) ? null : directKind(a, key);
      const ivd = mode === 'd' ? '1d' : mode === 'w' ? '1wk' : '1mo';
      try {
        if (dk === 'sinafut') {
          const sk = await sinaFutDaily(key, a, m);
          if (sk.length >= 20) return finalize({ points: dedupe(toMode(sk, mode, m)), synthetic: false, src: 'sina' });
        }
        if (dk === 'tencent') {
          const tc = txStockCode(key);
          if (tc) {
            const tp = await txDaily(tc, m);
            if (tp.length >= 20) return finalize({ points: dedupe(toMode(tp, mode, m)), synthetic: false, src: 'tencent' });
          }
        }
        if (dk === 'sinafx') {
          /* v378【通用源序·用户定 E】外汇日K：东财主源（133./119. secid 实时市场）
           * → 新浪兜底。东财外汇日K质量当年未审计，线上由图例源名验证，不行回退。 */
          try {
            if (a.secid) {
              /* emKline 返回的是点数组（非 {points}），空包/不足由 emKline 自己抛错 */
              const epts = await klineFast(emKline(a.secid, 101, m, 1), 1200);
              if (epts && epts.length >= 20) return finalize({ points: dedupe(toMode(epts, mode, m)), synthetic: false, src: 'em' });
            }
          } catch (eEmFx) { /* 东财挂/数据不足 → 新浪 */ }
          const fx = await sinaFxDaily(key, a, m);
          if (fx.length >= 20) return finalize({ points: dedupe(toMode(fx, mode, m)), synthetic: false, src: 'sina' });
        }
        if (dk === 'cnbc') {
          /* v310：CNBC bars 首选；本机 404 → 美国财政部官方日频收益率曲线（真实 2Y/10Y/30Y） */
          try {
            const cb = await cnbcBars(a.cnbc || key, '1D', '1Y');
            if (cb.length >= 20) return finalize({ points: dedupe(toMode(cb, mode, m)), synthetic: false, src: 'cnbc' });
          } catch (e) { /* 落财政部 */ }
          /* v334【美债日K补今日根】财政部官方曲线是 T+1（只有收盘、开高低全等，
           * 图上呈点状，且当天那根缺失）。Yahoo ^TNX/^FVX/^TYX 日K含当日进行中
           * 的一根、开高低齐全，优先用它；取不到再退财政部（真实但延迟一天）。 */
          if (/^US(10|30)Y$/.test(key)) {
            const ysd2 = yahooSymbolFor(key, a);
            if (ysd2) {
              try {
                const y = await yahooBars(ysd2, '1d', 'epoch');
                const p = yahooScale(y && y.points, ysd2);
                if (p && p.length >= 20) {
                  return finalize({ points: dedupe(toMode(p, mode, m)), synthetic: false, src: 'yahoo' });
                }
              } catch (e) { /* 落财政部 */ }
            }
          }
          /* 财政部曲线是美国国债：只对美债 2Y/10Y/30Y 用，绝不冒充中债 */
          if (/^US(10|30)Y$/.test(key)) {
            try {
              const td = await treasuryDaily(key, m);
              if (td.length >= 20) return finalize({ points: dedupe(toMode(td, mode, m)), synthetic: false, src: 'treasury' });
            } catch (e) { /* 落 Yahoo */ }
          }
        }
        if (dk === 'yahoo' || dk === 'cnbc' || dk === 'sinafx') {
          const ysd = yahooSymbolFor(key, a);
          if (ysd) {
            /* v310：期权合约（OCC）对 epoch 模式只回 1 根，改用 range=6mo（实测 34 根）*/
            const yRange = (a && a.grp === 'option') ? (mode === 'd' ? '6mo' : '1mo') : 'epoch';
            const y = await yahooBars(ysd, ivd, yRange);
            const p = yahooScale(y && y.points, ysd);
            /* v557：yahooScale 内部可能按日线重建（见其实现），统一过 toMode 兜粒度 */
            if (p && p.length >= 20) return finalize({ points: dedupe(toMode(p, mode, m)), synthetic: false, src: 'yahoo' });
          }
        }
      } catch (eD) { /* 落原链路兜底 */ }
      if (a.src === 'cboe') {
        // CBOE 只给日线，周/月直接在客户端聚合，不额外打接口
        const daily = await cboeDaily(1400);
        pts = mode === 'd' ? daily.slice(-m) : aggregate(daily, mode).slice(-m);
      } else if (a.src === 'yahoo') {
        const iv = mode === 'd' ? '1d' : mode === 'w' ? '1wk' : '1mo';
        const y = await yahooBars(a.sym, iv, 'epoch');   // v166：全历史（见 yahooChart 注释）
        pts = y.points.slice(-m);
      } else if (a.src === 'binance') {
        pts = shift(await bnKline(a.sym, BN_IV[mode] || '1d', m), 28800); // 币安是 UTC，统一成北京时区分量
      } else {
        const klt = mode === 'd' ? 101 : mode === 'w' ? 102 : 103;
        /* v594【中证指数 K线 em slow】中证指数(secid 2.H30xxx)走东财 push2his
         * 实测拿 320 根要 4.3 秒（普通 A股 <1s），v308 的 1.2s 硬闸必然误杀 →
         * 抛 'em kline slow' → 外层 Yahoo 兜底又只给 1 根 → 报「取数失败」。
         * 中证指数放宽到 8s；Yahoo 对它本身就是残缺源(全历史仅1根)，
         * 放宽比虚假兜底更诚实。其它品种维持 1.2s 不变。 */
        const _isCsi = !!(a && String(a.secid || '').startsWith('2.'));
        const _kMs = _isCsi ? 8000 : 1200;
        /* v602【中证指数 em kline empty 修复】指数没有复权概念，东财对 2. 段
         * 偶发「fqt=1 回 200 但 klines 空」→ emKline 抛 'em kline empty'（异常，
         * 不是超时）。旧的 fqt=0 回退只在下面 klineValid(pts) 失败分支里，异常
         * 根本走不到 → 三路兜底（腾讯/新浪不支持、Yahoo 仅1根）全空 → 取数失败。
         * 中证指数改为：fqt=1 抛异常即原地回退 fqt=0（真实点位，不合成），
         * 普通品种维持原行为不变。 */
        try {
          pts = await klineFast(emKline(a.secid, klt, m, 1), _kMs);
        } catch (eCsi) {
          if (!_isCsi) throw eCsi;
          pts = await klineFast(emKline(a.secid, klt, m, 0), _kMs);
        }
        if (!klineValid(pts)) {
          const raw = await klineFast(emKline(a.secid, klt, m, 0), _kMs);
          if (raw.length && klineValid(raw)) pts = raw;
          else pts = pts.filter(p => p.close > 0 && p.low > 0);
        }
        /* v166：东财对部分海外品种历史特别短 —— 实测（lmt=9000 全量拉取）：
         *   251.SOX 费半只有 89 根（2026-07 起）、105.PLTR 488 根（2024-11 起）。
         * 按「官方优先、够长才用」的顺序补：① Nasdaq historical（国内可达）
         * ② Yahoo（国内一般不通，留作海外网络下的兜底）。谁长用谁。 */
        const need = mode === 'd' ? 1200 : mode === 'w' ? 260 : 60;
        /* v794b→v795【CNBC 日K补长，扩展到全品种映射】费半（251.SOX）东财历史极短
         * （v166 实测 89 根），触发补长链后 nasdaqHistorical（20s 代理闸）与 Yahoo
         * （国内常不通）双双挂死 → 详情 6s 总闸先到（12-18 用户截图实锤）。
         * v795 经 cnbcDailySym 扩展到美股个股/港/韩/日/台（实测 .SOX/NVDA/0700.HK/
         * 005930.KS/9984.T/2330.TW 等 478–501 根、0.6–1.9s、CORS 全开）——插到慢源
         * 之前补长；命中 ≥450 根（≈两年日线全量）置 _cnbcFull 跳过慢速 nasdaq/yahoo，
         * 防止 6s 预算被拖爆。CNBC 挂 → 落 nasdaq/yahoo 原序；不动东财主源。 */
        const _cdSym = cnbcDailySym(key, a);
        let _cnbcFull = false;
        if (pts.length < need && _cdSym) {
          try {
            const cb = await cnbcDaily(_cdSym);
            if (cb && cb.length > pts.length) {
              const longPts = mode === 'd' ? cb : aggregate(cb, mode);
              pts = mergeKlineHistory(pts, longPts, mode);
            }
            _cnbcFull = pts.length >= 450;
          } catch (e) { /* CNBC 挂 → 落 nasdaq/yahoo 原序 */ }
        }
        if (pts.length < need && a.ndq && !_cnbcFull) {
          try {
            const rows = await nasdaqHistorical(a.ndq.sym, a.ndq.cls);
            if (rows.length > pts.length) {
              /* v579：长历史只补旧段；东财主源最近K（含当日进行中）必须保留 */
              const longPts = mode === 'd' ? rows : aggregate(rows, mode);
              pts = mergeKlineHistory(pts, longPts, mode);
            }
          } catch (e) { /* 取不到就维持东财那段 */ }
        }
        if (pts.length < need && a.yh && !_cnbcFull) {
          try {
            const iv = mode === 'd' ? '1d' : mode === 'w' ? '1wk' : '1mo';
            const y = await yahooBars(a.yh, iv, 'epoch');
            if (y && y.points.length > pts.length) {
              /* v579：同上，Yahoo 只补长历史，不吞掉东财当日K */
              const longPts = mode === 'd' ? y.points : aggregate(y.points, mode);
              pts = mergeKlineHistory(pts, longPts, mode);
            }
          } catch (e) { /* 拿不到就维持现有那段 */ }
        }
        /* v516【全品种前复权校准】东财对所有海外市场的 fqt 基本无效、A股/港股
         * 虽有效但不能假设永远有效。统一按「Yahoo 因子是否存在复权阶梯」判定：
         * 有阶梯就缩放（拆股/高送转断崖被抹平），无阶梯一根不动（已复权零回归）。
         * 东财仍是主源，只借 Yahoo 提供因子；Yahoo 挂了维持原样（有图优先）。
         * 不做拟合/不合成价格，只做等比缩放，防假数据三层约束不变。 */
        if (a && emFqNeeded(a) && pts.length) {
          try {
            const ysd2 = yahooSymbolFor(key, a);
            const fq = ysd2
              ? await emOverseasFqFactor(ysd2, emFqRange(a), a.grp === 'cnstock' ? 1500 : 0)
              : null;
            if (fq) emFqApply(pts, fq);
          } catch (eF) { /* 校准失败维持原样 */ }
        }
        pts = pts.slice(-m);
        /* v308：东财偶发只给几根（688825 实测只给 5 根，而腾讯/新浪/Yahoo 都有 74 根），
         * 不能当成功返回 —— 主动抛错进并行兜底，拿足历史再画。 */
        if (pts.length < 20) throw new Error('em kline too few ' + pts.length);
        /* 外盘商品的日 K 也来自东财（延时 10 分钟），最后一根是「今日进行中」的那根，
         * 收盘价会比分时末价晚 10 分钟 —— 用新浪的实时末价补一下，两边对得上。
         * 只补最后一根（历史 K 不受影响）。 */
        if (a.rt === 'tx' && mode === 'd' && pts.length) {
          try {
            const r = await sinaFut(sinaSymOf(key), a.pxScale || 1);
            const last = r.points[r.points.length - 1];
            if (last) {
              const b = pts[pts.length - 1];
              b.close = last.close;
              b.high = Math.max(b.high, last.close);
              b.low = Math.min(b.low, last.close);
            }
          } catch (e) { /* 拿不到就维持东财那根 */ }
        }
      }
      if (!pts.length) throw new Error('empty');
      /* v557【出口粒度保险】东财主源虽按 klt=102/103 请求周/月，但实测部分 secid
       * 会忽略 klt 仍回日线（尤其指数段）。若相邻点间隔仍是日级（<5 天），
       * 说明拿到的是日线，强制按 mode 聚合 —— 覆盖全部品种，不依赖单个源的行为。 */
      let outPts = dedupe(pts);
      if (mode === 'w' || mode === 'm') {
        const needGap = mode === 'm' ? 20 : 5;
        const span = outPts.length >= 2 ? (outPts[outPts.length - 1].time - outPts[0].time) / (outPts.length - 1) / 86400 : 0;
        if (span > 0 && span < needGap) outPts = toMode(outPts, mode, m);
      }
      /* v359：VIX 日K 以前被统一标成 'em'（东财），与真实来源不符；按实际取数通道标注 */
      return finalize({ points: outPts, synthetic: false,
        src: a.src === 'cboe' ? _vixDailySrc : (a.src === 'binance' ? 'binance' : 'em') });
    } catch (e) {
      /* v284：东财 kline 挂了 → 腾讯日K 补一次（实测 A股/港股给满 320 天；
       * 美股/韩股只给当日 1 根，1 根画不出历史，所以 <20 根就当没有）。
       * 再不行才如实报「取数失败」，绝不合成假 K 线。 */
      /* v308【并行竞速兜底】新浪期货 / 腾讯 / Yahoo 同时打，谁先给够 20 根用谁；
       * 原来串行三层各 9s，手机端必然被 10s 超时掐断（v307 矩阵 K线 19 个 timeout 即此）。 */
      const iv = mode === 'd' ? '1d' : mode === 'w' ? '1wk' : '1mo';
      const tasks = [];
      const wrap = (pr, src) => pr.then(p => {
        if (p && p.length >= 20) return { p: p, src: src };
        throw new Error(src + ' too few');
      }).catch(() => { throw new Error(src + ' fail'); });
      /* v312：币安全挂 → OKX 兜底（BTC/SOL 日K 200 根实测） */
      if (a && a.src === 'binance' && mode === 'd') {
        const oi = okxInst(a.sym);
        if (oi) tasks.push(wrap(okxCandles(oi, '1D', m).then(ps => shift(ps, 28800)), 'okx'));
      }
      if (a && a.sinaf) tasks.push(wrap(sinaFutDaily(key, a, m), 'sina'));
      /* v794b→v795【CNBC 日K竞速兜底，扩展到全品种映射】东财全挂时原竞速层对
       * 美股个股/港/韩/日/台基本无源（美股无腾讯日K码、韩日台 Yahoo 国内常不通）
       * → 只剩 Yahoo 最后一道必超时。cnbcDaily 0.6–1.9s 实测可用，按 cnbcDailySym
       * 映射并列进竞速（门槛 wrap ≥20 根）。 */
      {
        const _cdSym = cnbcDailySym(key, a);
        if (_cdSym) tasks.push(wrap(cnbcDaily(_cdSym), 'cnbc'));
      }
      const code = txStockCode(key);
      if (code) tasks.push(wrap(txDaily(code, m), 'tencent'));
      /* v543【同花顺日K已移出竞速】实测 `line/<sym>/01/last.js` 只返回 140 根（≈7 个月；
       * 它内部 year 字段有 2010 年至今的全量，但这个接口不返回），作为竞速源会抢先给出
       * 残缺历史 —— 创业板指「拉不到 2026/07 之前」就是这个原因。影响面覆盖全部 6 位
       * A股/ETF 与 上证/深成/创业板 三大指数，故从竞速移除，降为最后兜底（见下方）。
       * 新浪仅商品期货、OKX 仅币安兜底，维持原位。 */
      /* v373→v378：Yahoo 不进并行竞速 —— 它质量差但常先返回，会把腾讯/同花顺挤掉。 */
      const ys = yahooSymbolFor(key, a);
      if (tasks.length) {
        try {
          const got = await Promise.any(tasks);
          /* v557【修「周/月K 显示日线」】tasks 里全是**日线源**
           * （txDaily / sinaFutDaily / okxCandles / thsDaily…），ivd/iv 变量
           * 在这里根本没传给它们。原来直接 got.p.slice(-m) 返回 —— 只要东财
           * 周/月线失败走兜底，周K/月K 就拿日线硬凑（用户截图：创业板指点月K
           * 却是 100+ 根日线、x轴到 2026/11/09）。这里统一按 mode 聚合。 */
          return finalize({ points: dedupe(toMode(got.p, mode, m)), synthetic: false, src: got.src });
        } catch (e4) { /* 全挂 */ }
      }
      /* v378：同花顺日K已移出竞速（v543，见上），改在此处做最后兜底。 */
      /* v373：Yahoo 降为最后一道（腾讯/新浪/东财/同花顺全挂才用） */
      if (ys) {
        try {
          const y = await yahooBars(ys, iv, 'epoch');
          const yp = yahooScale(y && y.points, ys);
          if (yp && yp.length >= 20) {
            /* v557：yahooBars 虽按 iv='1wk'/'1mo' 请求，但 yahooScale 可能回落到
             * 日线序列；统一再过 toMode，保证周/月粒度（日线时 toMode 原样返回）。 */
            return finalize({ points: dedupe(toMode(yp, mode, m)), synthetic: false, src: 'yahoo' });
          }
        } catch (e6) { /* 全挂 */ }
      }
      /* v543【同花顺最后兜底】东财/腾讯/Yahoo 全挂时才用。它只给约 140 根（7 个月），
       * 属于「有总比空白好」的保命数据；UI 数据源会如实标注「同花顺」，
       * 不会冒充全历史（正常路径永不走到这里）。分时 thsMinute 不受影响。 */
      try {
        if (thsSymbolOf(key)) {
          const tp = await thsDaily(key, m);
          if (tp && tp.length >= 20) {
            /* v557：thsDaily 只给日线，必须按 mode 聚合成周/月 */
            return finalize({ points: dedupe(toMode(tp, mode, m)), synthetic: false, src: 'ths' });
          }
        }
      } catch (eT) { /* 同花顺不覆盖的品类自动跳过 */ }
      return failedRes(e && e.message);
    }
  }

  /* ---------------- Nasdaq 官方：盘前 / 盘后分时 ----------------
   * 东财 trends2 对美股只给常规时段（北京 22:30–05:00 那一根），
   * 04:00–09:30 ET 的盘前、16:00–20:00 ET 的盘后**一点都没有** ——
   * 于是「美光盘前涨 8%」点进详情，分时图还是昨天收盘那条线，看不出盘前。
   * api.nasdaq.com 的 chart 接口返回当日全时段分钟点（实测第一点就是 4:00 AM ET），
   * NASDAQ 与 NYSE 正股都能取，是国内可直连的官方源。
   * 它不回 CORS 头，浏览器侧自动回退到同源代理 /__proxy。
   */
  const NASDAQ_Q = 'https://api.nasdaq.com/api/quote/';
  const nasdaqCache = new Map();
  /* 今天最后一次成功的原文（不设 60 秒上限）。中转两条同时失败时用它兜底：
   * 差几分钟的盘前曲线，远好于整段消失、退回「只有昨天常规时段」的分时图。 */
  const nasdaqLast = new Map();

  /* v236：从「夹了杂质的文本」里抠出第一个完整 JSON 对象。
   * 【2026-11-10 实测，盘前分时全站失效的真因】
   *   ① api.nasdaq.com 现在**不再回 Access-Control-Allow-Origin**（响应头实测没有），
   *      浏览器直连一律 TypeError: Failed to fetch —— 不是 403，连重试都没有意义；
   *   ② 只能走中转，但中转会把原文包一层：
   *        · microlink → `{...原文JSON...}</pre><div class="json-formatter-container"></div>`
   *        · jina      → 前面三行 `Title: / URL Source: / Markdown Content:`
   *   ③ 旧代码 `JSON.parse(text.slice(text.indexOf('{')))` 遇到尾巴上的
   *      `</pre><div ...>` 直接 SyntaxError → nasdaqChart 抛错 → 静默退回东财
   *      常规时段 → 图上还是「昨天的分时」，但按钮仍写着「盘前分时」并高亮，
   *      用户点与不点一个样（11-10 20:15 美光 / 英伟达两张截图）。
   * 这里按括号配对取到真正的结尾（跳过字符串内的括号与转义），再解析。 */
  function jsonSlice(text) {
    const s = String(text || '');
    const i = s.indexOf('{');
    if (i < 0) return null;
    let depth = 0, inStr = false, esc = false;
    for (let k = i; k < s.length; k++) {
      const ch = s[k];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (!depth) {
          try { return JSON.parse(s.slice(i, k + 1)); } catch (e) { return null; }
        }
      }
    }
    return null;
  }

  /* 中转有缓存：microlink 实测回过「前一天 22:00」的快照（timeAsOf = Nov 9）。
   * 把昨天的盘前曲线当成今天画，比不画更糟，所以按 timeAsOf 的美东日期判新鲜。
   * 没给 timeAsOf（老格式）时按可用处理，不因为判据缺失就整条丢掉。 */
  function nqFresh(d) {
    const s = String((d && d.data && d.data.timeAsOf) || '');
    const m = s.match(/^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})/);
    if (!m) return true;
    const MON = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
    const mon = MON[m[1]];
    if (!mon) return true;
    const et = new Date(Date.now() + tzOffMin('America/New_York') * 60000);
    if (et.getUTCFullYear() === +m[3] && (et.getUTCMonth() + 1) === mon && et.getUTCDate() === +m[2]) return true;
    /* v680【隔夜段跨日】官方 23/5 规定 21:00–24:00 的成交记「次日」交易日期，
     * timeAsOf 因此可能显示昨天（例如周一 00:30 仍写 Dec 6），旧逻辑会判 stale
     * 并把整段 pre（含隔夜）删掉。这里补一条「实时尾巴」判据：最后一根点距现在
     * ≤20 分钟（与 v596 的 stale 阈值一致）就认作实时，不再看 timeAsOf 的日历日。 */
    try {
      const rows = (d && d.data && d.data.chart) || [];
      let maxX = 0;
      for (const p of rows) {
        const x = Number(p && p.x);
        if (isFinite(x) && x > maxX) maxX = x;
      }
      if (maxX > 0) {
        const nowEtWall = Date.now() + tzOffMin('America/New_York') * 60000;
        const lag = (nowEtWall - maxX) / 60000;
        if (lag >= -5 && lag <= 20) return true;
      }
    } catch (e) { }
    return false;
  }

  async function nasdaqChart(sym) {
    /* v589【ETF 盘前断链】Nasdaq chart 的 assetclass 必须匹配标的类别：
     * 实测 LYTE(Roundhill Photonics & Optics ETF) 用 assetclass=stocks 返回 0 根，
     * 用 assetclass=etf 返回 24 根（含 04:00 ET 盘前点）。v588 虽放开了 ETF 的
     * 盘前门控，但链底这里写死 stocks → 详情仍落 Yahoo、无「盘前分时」按钮。
     * 按 universe 的 kind 选 assetclass：个股=stocks（原行为不变）、ETF=etf。
     * LYTE 已在 universe 标 kind:'etf'，这里自动走 etf，详情可拿到盘前点。 */
    const _na = U && U.get ? U.get(sym) : null;
    const _cls = (_na && _na.kind === 'etf') ? 'etf' : 'stocks';
    const target = `${NASDAQ_Q}${encodeURIComponent(sym)}/chart?assetclass=${_cls}`;
    const good = d => !!(d && d.data && d.data.chart && d.data.chart.length);
    /* v607【休市日回看昨天盘后】nqFresh 原本拒绝 timeAsOf=昨天的数据（防隔夜快照
     * 冒充今天）。但美股休市日（感恩节等）Nasdaq 本就该停在昨天——此时昨天的完整
     * pre/reg/post 曲线正是用户要回看的「盘后分时」。若仍按 stale 拒绝，会落 CNBC
     * 兜底（无 seg/ext）→ 按钮露出却只画常规分时。休市日放行昨天数据，走原有
     * Nasdaq 分段链，盘后按钮自然可用——完全复用原逻辑，不新造功能。 */
    let _usClosed = false;
    try {
      if (w.Session && w.Session.state) {
        const st = w.Session.state(sym);
        _usClosed = !!(st && st.phase === 'closed' && ((_na && _na.grp === 'usstock') || (_na && _na.grp === 'us')));
      }
    } catch (eU) {}
    const freshEnough = d => nqFresh(d) || (_usClosed && good(d));
    let lastErr = null;

    /* ① 直连：Nasdaq 现已撤掉 CORS 头，正常网络下必失败（约 300ms 就报错，
     *    不拖首屏）。留着是因为 APK 壳的原生通道、以及哪天对方重新放开时能直接吃。 */
    try {
      const r = await fetch(target, { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      if (good(d)) return d;
      throw new Error('no chart');
    } catch (e) { lastErr = e; }

    /* ② 中转：jina 立刻发；400ms 没回来就并行再拉代理池，谁先给出「当天且完整」
     *    的 chart 就用谁，另一条结果丢弃。实测 jina 单发 0.5~1s，代理池偶发 8~10s
     *    （microlink 通道要等它自己的超时），串行等会把冷启动拖到 10 秒以上。
     *    两条都按括号配对抠 JSON（jsonSlice），并用 nqFresh 挡掉隔夜快照。 */
    const viaJina = async () => {
      /* v791：5s → 1.5s（nasdaqChart 只作次位兜底，不能一条挂起通道吃满 5s 总闸）。 */
      const ac = (typeof AbortController === 'function') ? new AbortController() : null;
      const to = ac ? setTimeout(() => { try { ac.abort(); } catch (e) {} }, 1500) : 0;
      try {
        const r = await fetch('https://r.jina.ai/' + target,
          { cache: 'no-store', signal: ac ? ac.signal : undefined });
        if (!r.ok) throw new Error('jina HTTP ' + r.status);
        return jsonSlice(await r.text());
      } finally { if (to) clearTimeout(to); }
    };
    const viaPool = async () => {
      const P = w.LiveNews && w.LiveNews.proxy;
      if (typeof P !== 'function') throw new Error('no proxy channel');
      return jsonSlice(await P(target, { timeout: 1500 }));
    };
    /* v788【服务器代理通道 · 美股盘前通路】浏览器直连 api.nasdaq.com 恒被 CORS 拦
     * （见 4456 注释），旧链只剩 jina/代理池两条中转——盘前它们返回隔夜快照 →
     * 被 nqFresh 拦 → v609 剔掉全部 pre 段 → 盘前只剩昨日 reg（79 根）。
     * 服务器侧直连实测可拿 716 根实时盘前（滞后 1min）。把同源 /__proxy
     * （server.py，已放行 api.nasdaq.com）加入竞速，与 jina 并行；谁先给出
     * 「今天且完整」的 chart 用谁，nqFresh 判据不变。 */
    const viaServer = async () => {
      const r = await proxyFetch(target);
      if (!r.ok) throw new Error('proxy HTTP ' + r.status);
      const t = await r.text();
      try { return JSON.parse(t); } catch (eJp) {
        const i = t.indexOf('{'), k = t.lastIndexOf('}');
        if (i >= 0 && k > i) return JSON.parse(t.slice(i, k + 1));
        throw eJp;
      }
    };
    const raced = await new Promise((resolve) => {
      let done = false, pending = 3, timer = 0;
      const finish = (d) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve(d || null);
      };
      const run = (fn) => {
        Promise.resolve().then(fn).then((d) => {
          if (done) return;
          if (good(d) && freshEnough(d)) return finish(d);
          if (good(d)) lastErr = new Error('stale snapshot (timeAsOf ' + (d.data.timeAsOf || '?') + ')');
          if (--pending === 0) finish(null);
        }).catch((e) => {
          lastErr = e;
          if (!done && --pending === 0) finish(null);
        });
      };
      /* v791：每路通道硬限 1.5s（含 viaServer 的 proxyFetch 链路与延迟 400ms 才发的
       * viaPool）——整体 nasdaqChart 最坏 ≤1.9s，给 CNBC/Yahoo 兜底留足 5s 总闸预算。 */
      const cap = (fn, ms) => () => new Promise((resolve, reject) => {
        let fired = false;
        const tm = setTimeout(() => { if (!fired) { fired = true; reject(new Error('chan timeout ' + ms + 'ms')); } }, ms);
        Promise.resolve().then(fn).then((d) => {
          if (!fired) { fired = true; clearTimeout(tm); resolve(d); }
        }, (e) => {
          if (!fired) { fired = true; clearTimeout(tm); reject(e); }
        });
      });
      run(cap(viaServer, 1500));
      run(cap(viaJina, 1500));
      timer = setTimeout(() => run(cap(viaPool, 1500)), 400);
    });
    if (raced) {
      nasdaqLast.set(sym, raced);
      return raced;
    }
    /* 两条中转都没成（jina 限流 / 代理池只剩隔夜快照）时，用今天最后一次成功的
     * 副本兜底 —— 盘前曲线落后几分钟可以接受，整段消失不行。 */
    const keep = nasdaqLast.get(sym);
    if (keep && good(keep) && freshEnough(keep)) return keep;
    throw lastErr || new Error('nasdaq chart unavailable');
  }

  /* ---------------- Nasdaq 官方历史日线（长历史兜底） ----------------
   * 【为什么需要它】东财对部分海外标的的历史短得没法画图，实测（lmt=9000）：
   *   251.SOX 费城半导体只有 89 根（2026-07 起）、105.PLTR 只有 488 根（2024-11 起）。
   * 而 api.nasdaq.com 的 historical 接口给的是**官方全历史**：
   *   SOX（assetclass=index）= 8207 根，1995-01-02 起；PLTR = 1534 根，2020-09-30 起。
   * 同域名的 chart 接口本项目早就在用（盘前盘后分时），链路已验证国内可达，
   * 不回 CORS 头 → 直连失败走同源 /__proxy。
   * 注意：返回行的顺序**不固定**（SOX 升序、PLTR 降序，实测），必须自己按时间排；
   * 价格带 "$" 和千分位逗号，且早年 open/high/low 可能是 0.00，要用 close 补齐。 */
  async function nasdaqHistorical(sym, cls) {
    const today = new Date();
    const pad = n => String(n).padStart(2, '0');
    const to = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
    const target = `${NASDAQ_Q}${encodeURIComponent(sym)}/historical?assetclass=${cls || 'stocks'}`
      + `&fromdate=1990-01-01&todate=${to}&limit=9999`;
    let d = null;
    try {
      const r = await fetch(target, { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      d = await r.json();
    } catch (e) {
      const P = w.LiveNews && w.LiveNews.proxy;
      if (typeof P !== 'function') throw e;
      const t = await P(target, { timeout: 20000, check: b => String(b).indexOf('tradesTable') >= 0 });
      const cut = String(t).indexOf('{');
      if (cut < 0) throw new Error('bad proxy payload');
      d = JSON.parse(String(t).slice(cut));
    }
    const rows = ((d && d.data && d.data.tradesTable) || {}).rows || [];
    const num = v => {
      const n = parseFloat(String(v == null ? '' : v).replace(/[$,]/g, ''));
      return isFinite(n) ? n : null;
    };
    const out = [];
    for (const r0 of rows) {
      const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(r0.date || '').trim());
      if (!m) continue;
      const c = num(r0.close);
      if (!(c > 0)) continue;
      const o = num(r0.open), h = num(r0.high), l = num(r0.low);
      /* 【坑】Nasdaq 对「指数上线之前」的日期会**填充一条平线**：SOX 1990-01-01
       * 到 1994-05 全是 close 479.49、open/high/low 全 0.00 的假记录（实测 9512 行里
       * 前 1000 多行都是它）。这类行 OHLC 三值全 0，直接丢掉，否则图上会多出一段
       * 「1990 年就开始交易、四年一条横线」的假历史。 */
      if (!(o > 0) && !(h > 0) && !(l > 0)) continue;
      out.push({
        time: Date.UTC(+m[3], +m[1] - 1, +m[2]) / 1000,
        open: (o && o > 0) ? o : c,
        high: (h && h > 0) ? h : c,
        low: (l && l > 0) ? l : c,
        close: c,
        volume: num(r0.volume) || 0
      });
    }
    out.sort((a, b) => a.time - b.time);
    return out;
  }

  /** 某时区当前相对 UTC 的分钟偏移（ET 冬令时 -300 / 夏令时 -240，北京 +480） */
  function tzOffMin(tz) {
    try {
      const d = new Date();
      const s = d.toLocaleString('sv-SE', { timeZone: tz });   // "2026-11-06 06:35:00"
      const asUTC = Date.parse(s.replace(' ', 'T') + 'Z');
      if (!isFinite(asUTC)) return 0;
      return Math.round((asUTC - d.getTime()) / 60000);
    } catch (e) { return 0; }
  }

  /** 台股分钟线（钜亨 cnyes 为主，Yahoo 兜底）。
   *  【为什么必须换源】东财对台股 `trends2` / `kline?klt=1` 返回的是**假数据**：
   *  实测 2330 返回 361 个点，取值只有 2 个 —— 09:00~14:59 全是昨收 2240，
   *  最后一根才跳到收盘价 2135，成交量全 0。画出来就是「一条平线 + 一根垂直跳水」，
   *  用户报的「台股不管盘前盘后盘中都是一条直线」根因就在这里。
   *  Yahoo `{code}.TW` 本来是第一选择，但国内直连基本 403 / 连不上（实测代理取回 403）。
   *  改用钜亨 cnyes 的 charting history：真实逐分钟「开高低收 + 成交量」，
   *  实测 2330 一天 260 根（09:00–13:30 台北），数值 2020→2135 真实波动。
   *  它不回 CORS 头，所以直连失败后走 w.LiveNews.proxy（同源 /__proxy）。 */
  const TW_CHART = 'https://ws.api.cnyes.com/ws/api/v1/charting/history';

  /* 取数通道（按顺序试，成功一个就记住）。
   * 为什么要在前端自己排通道：部署沙箱的出口只放行少数域名
   * （实测 东财/GitHub 通，google / r.jina.ai / cnyes / twse 全部超时），
   * 所以 /__proxy 在线上拿不到台湾站点数据；只能由**用户浏览器**去取。
   * cnyes 不回 CORS 头 → 必须经中转。 */
  const TW_CHANNELS = ['local', 'jina', 'allorigins', 'codetabs'];
  let twChan = '';        // 本次会话已经验证可用的通道
  const twCache = new Map();

  function b64url(s) {
    try { return btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
    catch (e) { return ''; }
  }

  function twChanURL(ch, url) {
    if (ch === 'local') return HAS_BACKEND
      ? '/__proxy/' + Date.now().toString(36) + '/' + b64url(url) : '';
    if (ch === 'jina') return 'https://r.jina.ai/' + url;
    if (ch === 'allorigins') return 'https://api.allorigins.win/raw?url=' + encodeURIComponent(url);
    if (ch === 'codetabs') return 'https://api.codetabs.com/v1/proxy?quest=' + encodeURIComponent(url);
    return '';
  }

  async function twFetchText(url, ms) {
    const order = twChan ? [twChan].concat(TW_CHANNELS.filter(c => c !== twChan)) : TW_CHANNELS.slice();
    for (const ch of order) {
      const u = twChanURL(ch, url);
      if (!u) continue;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), ms || 9000);
      try {
        const r = await fetch(u, { signal: ctrl.signal, cache: 'no-store' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const t = await r.text();
        if (t.indexOf('"data"') < 0) throw new Error('bad payload');
        twChan = ch;
        return t;
      } catch (e) { /* 换下一个通道 */ }
      finally { clearTimeout(timer); }
    }
    return '';
  }

  async function twCnyesMinutes(code) {
    const hit = twCache.get(code);
    if (hit && Date.now() - hit.t < 60000) return hit.pts;
    const now = Math.floor(Date.now() / 1000);
    /* 取 4 天窗口：跨周末/长假也能拿到最近一个交易日 */
    const url = TW_CHART + '?resolution=1&symbol=TWS:' + encodeURIComponent(code) + ':STOCK'
      + '&from=' + (now - 4 * 86400) + '&to=' + now;
    let txt = '';
    try { txt = await twFetchText(url, 9000); } catch (e) { txt = ''; }
    if (!txt) return null;
    const cut = String(txt).indexOf('{');
    if (cut < 0) return null;
    let d = null;
    try { d = JSON.parse(String(txt).slice(cut)); } catch (e) { return null; }
    const dd = d && d.data;
    if (!dd || !dd.t || !dd.c || dd.t.length < 20) return null;
    const rows = [];
    for (let i = 0; i < dd.t.length; i++) {
      const c = +dd.c[i];
      if (!isFinite(c) || c <= 0) continue;
      /* cnyes 的 t 是真实 UTC 秒；图表的 time 口径是「当地墙上时间当作 UTC」
       * （见 tMin：东财 "2026-11-06 09:00" → 09:00Z）。台北 = UTC+8，故 +8h。 */
      rows.push({
        time: dd.t[i] + 28800,
        open: +dd.o[i] || c,
        high: +dd.h[i] || c,
        low: +dd.l[i] || c,
        close: c,
        volume: +dd.v[i] || 0
      });
    }
    if (rows.length < 20) return null;
    rows.sort((a, b) => a.time - b.time);
    /* 只留最后一个交易日：窗口跨了几天，混在一起图上会出现断层 */
    const lastDay = Math.floor(rows[rows.length - 1].time / 86400);
    const pts = rows.filter(r => Math.floor(r.time / 86400) === lastDay);
    if (pts.length < 20) return null;
    twCache.set(code, { t: Date.now(), pts });
    return pts;
  }

  async function twMinutes(key) {
    const code = String(key || '').replace(/\.(TW|TWO)$/i, '');
    let pts = null, nm = '';
    try { pts = await twCnyesMinutes(code); } catch (e) { pts = null; }
    if (!pts || pts.length < 20) {
      for (const sym of [code + '.TW', code + '.TWO']) {
        try {
          /* v361【台股 Yahoo 兜底跨日 bug】钜亨网那条主链已做「只留最后一个
           * 交易日」裁剪，但这条 Yahoo 兜底没裁：1d 窗口跨日时会把上一交易日
           * 收盘 411 和次日 09:00 的 440 直接连成一条 90° 竖线，X 轴也变成
           * 10:00→12:00→09:00（用户 11-15 国巨截图）。台北=北京 UTC+8，
           * 传 beijing=true 与站内口径一致，再按日界裁到最后一个交易日。 */
          const y = await yahooBars(sym, '1m', '1d', true);
          if (y && y.points.length >= 20) {
            const rows = y.points.slice().sort((p, q) => p.time - q.time);
            const lastDay = Math.floor(rows[rows.length - 1].time / 86400);
            const pts = rows.filter(r => Math.floor(r.time / 86400) === lastDay);
            if (pts.length >= 20) {
              return { points: pts, preClose: y.prevClose || pts[0].close, name: y.name || '' };
            }
          }
        } catch (e) { /* 试下一个后缀 */ }
      }
      return null;
    }
    /* 昨收：cnyes 这段接口不带，单取东财 f60（*100 定点）当基准，
     * 图表靠它画 0% 基准线和涨跌幅着色，不能缺 */
    let prev = 0;
    try {
      const q = await getJSON(`${EM_GET}?secid=${encodeURIComponent('178.' + code)}&fields=f58,f60&ut=${EM_UT}`, 60000, 'em');
      const qd = (q && q.data) || {};
      const v = qd.f60;
      if (v) prev = +v / 100;
      if (qd.f58) nm = String(qd.f58);
    } catch (e) {}
    return { points: pts, preClose: prev || pts[0].close, name: nm };
  }

  /** 盘前 + 常规 + 盘后 的完整分钟序列（美股正股 / ETF）。
   *  返回 ext:true 表示「这条曲线是含延展时段的」，图表会标注出来。 */
  /* v616【夜盘分段纯函数】可单测；无解锁品种时逐字节等于原规则。 */
  function usSegOf(etMin, cap) {
    if (cap && (etMin >= 1260 || etMin < 240)) return 'pre';
    return etMin < 570 ? 'pre' : etMin < 960 ? 'reg' : 'post';
  }

  async function nasdaqMinutes(sym, key) {
    const hit = nasdaqCache.get(sym);
    if (hit && Date.now() - hit.t < 60000) return hit.d;
    const d = await nasdaqChart(sym);
    /* v604【美股休市实时信号】Nasdaq 官方 timeAsOf 是美东当地日期（实测感恩节
     * 11-26 回 'Nov 25, 2026' = 数据停在昨天）。nqFresh(d) 为 true 表示数据
     * 就是今天美东日期 → 今天真有交易；false → 今天休市。注入 Session 供
     * judge('us') 判休市（列表沉底、不标盘前、详情按钮切盘后）。信号只认今天，
     * 过期自动失效回退节假日表；拿不到就完全不注入（不影响原逻辑）。 */
    try {
      const s = String((d && d.data && d.data.timeAsOf) || '');
      const mm = s.match(/^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})/);
      if (mm) {
        const MON = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
        const mo = MON[mm[1]];
        if (mo) {
          const etDate = mm[3] + '-' + String(mo).padStart(2, '0') + '-' + String(+mm[2]).padStart(2, '0');
          if (w.Session && w.Session.setUsTradingDay) w.Session.setUsTradingDay(etDate, nqFresh(d));
        }
      }
    } catch (eSig) { /* 信号注入失败不影响行情本身 */ }
    const rows = (d && d.data && d.data.chart) || [];
    /* 【时区】Nasdaq 的 x 虽然是毫秒时间戳，但它的 UTC 分量装的是**美东墙上时间**
     * （实测盘前第一点 04:00 ET 的时间戳解出来就是 04:00Z，而现在 06:35 ET 的点
     * 解出来是 06:35Z）。直接 +8 小时会得到 12:00 —— 比真正的北京时间早 5 小时。
     * 正确做法：先还原成真实 UTC（减去 ET 偏移），再换成北京时间，
     * 也就是整体 +（北京偏移 − ET 偏移）= 冬令时 13h / 夏令时 12h。
     * 用 Intl 现算，避免写死 DST。 */
    const shiftMin = tzOffMin('Asia/Shanghai') - tzOffMin('America/New_York');
    const byT = new Map();
    /* 【分段】要分辨「盘前 / 常规 / 盘后」，最稳的是用**原始美东分钟数**判断，
     * 而不是事后拿北京时间去反推（夏令时切换会差一小时）。
     * p.x 的 UTC 分量装的正是美东墙上时间，取模 1440 直接得到当天第几分钟：
     *   04:00–09:30 ET → pre，09:30–16:00 → reg，16:00–20:00 → post。 */
    /* v680【23/5 隔夜检测】Nasdaq chart 若含 5 个以上 21:00 ET 之后的点，
     * 说明该品种确有隔夜成交 → 给它打标记。旧版卡在 21:30，薄品种 21:00–21:29
     * 有成交会被漏判；官方隔夜段就是 21:00 起，阈值对齐 1260。
     * 没有标记的品种后续分段规则逐字节不变。 */
    let _nightHits = 0;
    for (const p of rows) {
      const v = Number(p.y);
      if (!isFinite(v) || v <= 0) continue;
      if (Math.floor((p.x / 60000) % 1440) >= 1260) _nightHits++;
    }
    if (key && _nightHits >= 5 && w.Session && w.Session.markUsNightCap) {
      w.Session.markUsNightCap(key);
    }
    const _cap = !!(key && w.Session && w.Session.isUsNightCap && w.Session.isUsNightCap(key));
    let _lastEt = null;
    for (const p of rows) {
      const v = Number(p.y);
      if (!isFinite(v) || v <= 0) continue;
      const t = Math.floor((p.x / 1000 + shiftMin * 60) / 60) * 60;
      const etMin = Math.floor((p.x / 60000) % 1440);
      /* 夜盘点归入次日盘前，未解锁品种保持原规则 */
      const seg = usSegOf(etMin, _cap);
      byT.set(t, { v: v, seg: seg, etMin: etMin });
      _lastEt = p.x;
    }
    let pts = Array.from(byT.entries()).sort((a, b) => a[0] - b[0])
      .map(([t, o]) => ({ time: t, open: o.v, high: o.v, low: o.v, close: o.v, volume: 0, seg: o.seg, etMin: o.etMin }));
    /* v616：记录末点的美东墙上日期/分钟（p.x 的 UTC 分量就是 ET 墙上时间），
     * 供 session.js 的夜盘第三层「数据确认」判断。只在成功取到点时记。 */
    if (key && _lastEt != null && w.Session && w.Session.noteUsNightData) {
      const _ld = new Date(_lastEt);
      w.Session.noteUsNightData(key,
        _ld.getUTCFullYear() + '-' + String(_ld.getUTCMonth() + 1).padStart(2, '0') + '-' + String(_ld.getUTCDate()).padStart(2, '0'),
        _ld.getUTCHours() * 60 + _ld.getUTCMinutes());
    }
    /* v609【休市日剔除昨天的盘前段】休市日 Nasdaq 返回的是上一交易日完整
     * pre/reg/post（实测 SKHY 11-25：pre 17:00-22:29 / reg 22:30-04:59 /
     * post 05:00-08:59 北京）。用户口径：休市日"盘后分时"= 蓝色正常(reg) +
     * 黄色盘后(post)，不该把昨天盘前(pre)也画进去占用时间轴、造成中间空一段。
     * 休市日只剔除 pre 段，保留 reg+post——charts 用 v599 原逻辑画出来即
     * 蓝色正常 + 黄色盘后，正是用户要的。正常交易日不动（pre 是当天的，要画）。 */
    if (!nqFresh(d) && pts.some(p => p.seg === 'pre')) {
      pts = pts.filter(p => p.seg !== 'pre');
    }
    /* 昨收：Nasdaq 的 previousClose 在盘前给的是「前前一日」收盘（实测 795.23，
     * 而盘前相对的是昨天 656.39），不能直接用；用 lastSale - netChange 最稳。 */
    const num = s => Number(String(s == null ? '' : s).replace(/[$,+\s]/g, ''));
    const last = num(d && d.data && d.data.lastSalePrice);
    const chg = num(d && d.data && d.data.netChange);
    const preClose = (isFinite(last) && isFinite(chg)) ? last - chg : 0;
    /* 常规收盘价 = 官方收盘（Nasdaq 的 lastSalePrice，收盘后就是当日常规收盘 690.00）。
     * 不能用「最后一根常规分钟」的收盘（689.43），那是 15:59 的价，比集合竞价收盘低，
     * 拿它当分母会把盘后算成 +0.78%，而富途/CNBC 都是 +0.69%。盘前时段 lastSalePrice
     * 已经是盘前价，不能用，退回最后一根常规分钟。 */
    let regClose = 0;
    for (const p of pts) if (p.seg === 'reg') regClose = p.close;
    const lastSeg = pts.length ? pts[pts.length - 1].seg : '';
    if (lastSeg === 'post' && isFinite(last) && last > 0) regClose = last;
    const out = { points: pts, preClose: preClose, regClose: regClose || preClose };
    /* v690【隔夜实时报价】实测 Nasdaq chart 分钟序列在隔夜段冻结/不完整
     * （MU 末点停 22:02 滞后22分、点数63→62；NVDA 有时仅1根点），
     * 但 data.lastSalePrice 与 timeAsOf 实时。把实时价带出来供列表「隔夜涨跌幅」使用；
     * 分时序列保留原样（不伪造曲线），隔夜详情按钮已隐藏。 */
    if (isFinite(last) && last > 0) out.lastSale = last;
    nasdaqCache.set(sym, { t: Date.now(), d: out });
    return out;
  }

  async function intradayRaw(key, opts) {
    const a = U.get(key);
    /* v793：显式后台标记（opts.bg）优先；未传时回退全局 isBg() 兼容旧调用方。
     * 同一请求内只算一次并向下透传，避免并发期间全局深度被其他请求污染。 */
    const bgCall = (opts && opts.bg != null) ? !!opts.bg : isBg();
    /* v353【分时第一优先】白名单且非美股（保盘前盘后延展段）。
     * v354：硬闸 4s → **2.5s**（用户要求防卡顿）；东财返回空数组 / 0 点
     * （美债/外汇个别接口会回 0 点）或超时，立即无缝回落原链：
     * rate 组走 CNBC bars → Yahoo 5m，日 K 走财政部官方曲线，绝不合成假点。
     * 同源校准不在这里而在 intraday() 出口（v310「分时尾点对齐顶部快照」），
     * 东财分时返回后照样经过，美债/外汇不会出现 90° 竖线。
     * 坏序列判据来自 11-09 台股取证：东财填充线只有 2 个不同价位。 */
    /* v379：白名单品种已在顺位 1 打过东财（含硬闸超时/数据不合格），原链尾部
     * 不再二次请求 —— 被限时再打必然再失败（~110ms 秒断），白占请求还加速熔断。 */
    let _emMinTried = false;
    if (emFirstMinKey(key, a)) {
      _emMinTried = true;
      /* v382【竞速切换·用户实测「一直加载中」根因】东财被限时手机端多为**挂起型失败**
       * （TCP 连接超时而非秒断），串行链 东财2.5s→腾讯3.5s→同花顺2.5s→新浪2.5s→Yahoo6s
       * 最坏累积 ~17s/次 —— 每次点开详情页都是「一直加载中」。改为四个实时源
       * **同时发起、先到先用**（_firstSuccess）：东财仍带 2.5s 硬闸挡挂起，
       * 腾讯/同花顺/新浪任一 0.3~1s 返回立即出图。全挂 → 落 Yahoo（第二波）。v398：东财硬闸 2.5s→1.2s。 */
      /* v384【后台预热不竞速·用户实测 WiFi/流量都不稳的根因】v382 的 4 源并发
       * 让首屏 86 缩略图预热变成 ~344 并发请求 —— 手机弱网直接被自己打爆，
       * 所有源集体超时（「有时候能出有时候出不来」「两网络都加载中」）。
       * 后台（缩略图预热）只走 东财→腾讯 串行、失败即止（占位 12s 补拉自愈）；
       * 只有用户主动点开详情页（前台）才 4 源竞速。 */
      if (bgCall) {
        /* v793【后台缩略图复用主链·串行防风暴】保留「后台串行、不 4 路并发竞速」初衷，
         * 但不再是一条残缺旧链：东财→腾讯→同花顺→新浪 串行试完后**直接向下穿透**
         * 到 directKind 主链（sinafut 期指/国债期货、sinag 黄金、cnbc 美债、sinafx 外汇）
         * 与 catch 里的 yahooBars 兜底（港股/亚太指数/美元指数），与详情同源同数据。
         * 删除旧版 rate/fx 零散特例与 return failedRes('bg sources fail') 早退。 */
        const _bgMb15 = minBarsForSession(a, 15, 4);
        const _bgMb30 = minBarsForSession(a, 30, 5);
        /* ① 东财 trends2（1.2s 硬闸 + 原校验：点数/去重/新鲜度） */
        try {
          const et = await Promise.race([
            emTrend(a.secid, 1, true),
            new Promise((_, rej) => setTimeout(() => rej(new Error('em min timeout')), 1200))
          ]);
          let ep = (et && et.points) || [];
          if (ep.length >= _bgMb15) {
            ep = trimToLatestSession(ep, a);
            const uniq = new Set(ep.map(p => p.close));
            /* 【v740 新鲜度闸】盘中末点滞后 >20min = 源在发陈旧骨架，视同失败落主链 */
            const _lag = liveLagMin(a, ep);
            if (ep.length >= _bgMb30 && uniq.size > 3 && _lag <= 25) {
              return { points: ep, preClose: et.preClose || ep[0].close, synthetic: false, src: 'em' };
            }
          }
        } catch (eBg) { /* 东财失败落腾讯 */ }
        /* ② A股/港股：腾讯分钟串行（txMinute → txMkMinute）；A股再补同花顺 → 新浪 */
        const _sessBg = a.sess === 'hk' || a.grp === 'hkstock' ? 'hk' : 'cn';
        const tcBg = txStockCode(key);
        if (tcBg) {
          let rB = null;
          try { rB = await txMinute(tcBg, _sessBg); } catch (eBg2) { rB = null; }
          if (!rB || !rB.points || rB.points.length < _bgMb30) {
            try { rB = await txMkMinute(tcBg, _sessBg); } catch (eBg3) { rB = null; }
          }
          if (rB && rB.points && rB.points.length >= _bgMb30) {
            return { points: rB.points, preClose: rB.prev || (cachedQuote(key) || {}).prev || rB.points[0].close,
              synthetic: false, src: (rB && rB.srcTag) ? rB.srcTag : 'tencent' };
          }
        }
        if (_sessBg === 'cn') {
          try {
            const th = await thsMinute(key);
            if (th && th.points && th.points.length >= minBarsForSession(a, 20, 4)) {
              return { points: th.points, preClose: th.preClose, synthetic: false, src: 'ths' };
            }
          } catch (eBgTh) { /* 串行补新浪 */ }
          if (tcBg) {
            try {
              const rs = await sinaCnMinute(tcBg, 5);
              if (rs && rs.points && rs.points.length >= _bgMb30) {
                return { points: rs.points, preClose: rs.prev || (cachedQuote(key) || {}).prev || rs.points[0].close,
                  synthetic: false, src: (rs && rs.srcTag) ? rs.srcTag : 'sina' };
              }
            } catch (eBgSina) { /* 穿透到主链 */ }
          }
        }
        /* ③ 以上未命中 → 不早退，直接落到下方 directKind 主链 + yahooBars 兜底
         *    （_emMinTried 已置 true，主链不会再重复请求东财）。 */
      } else {
        const _racers = [];
      /* v580：动态门槛随已开盘分钟数增长，早盘短序列不再被误判为失败 */
      const _mb15 = () => minBarsForSession(a, 15, 4);
      const _mb30 = () => minBarsForSession(a, 30, 5);
      _racers.push((async () => {
        const et = await Promise.race([
          emTrend(a.secid, 1),
          new Promise((_, rej) => setTimeout(() => rej(new Error('em min timeout')), 1200))
        ]);
        let ep = (et && et.points) || [];
        if (ep.length >= _mb15()) {
          ep = trimToLatestSession(ep, a);
          const uniq = new Set(ep.map(p => p.close));
          /* 【v740 新鲜度闸·前台同标准】盘中末点滞后 >20min = 陈旧骨架，
           * 视同失败让竞速继续（美股组全挂后落 cnbc 直达，拿到的是新鲜逐分钟）。 */
          const _lagFg = liveLagMin(a, ep);
          if (ep.length >= _mb30() && uniq.size > 3 && _lagFg <= 25) {
            return { points: ep, preClose: et.preClose || ep[0].close, synthetic: false, src: 'em' };
          }
        }
        throw new Error('em bad');
      })().catch(() => { throw new Error('em fail'); }));
      const _txC = txStockCode(key);
      const _sessCode = a.sess === 'hk' || a.grp === 'hkstock' ? 'hk' : 'cn';
      if (_txC) {
        _racers.push((async () => {
          let r = null;
          try { r = await txMinute(_txC, _sessCode); } catch (e1) { r = null; }
          if (!r || r.points.length < _mb30()) { try { r = await txMkMinute(_txC, _sessCode); } catch (e2) { r = null; } }
          if (r && r.points.length >= _mb30()) {
            return { points: r.points, preClose: r.prev || (cachedQuote(key) || {}).prev || r.points[0].close,
              synthetic: false, src: (r && r.srcTag) ? r.srcTag : 'tencent' };
          }
          throw new Error('tx fail');
        })().catch(() => { throw new Error('tx fail'); }));
      }
      if (_sessCode === 'cn') {
        _racers.push((async () => {
          const th = await thsMinute(key);
          if (th && th.points.length >= minBarsForSession(a, 20, 4)) {
            return { points: th.points, preClose: th.preClose, synthetic: false, src: 'ths' };
          }
          throw new Error('ths thin');
        })().catch(() => { throw new Error('ths fail'); }));
        _racers.push((async () => {
          const r = await sinaCnMinute(_txC, 5);
          if (r && r.points.length >= _mb30()) {
            return { points: r.points, preClose: r.prev || (cachedQuote(key) || {}).prev || r.points[0].close,
              synthetic: false, src: (r && r.srcTag) ? r.srcTag : 'sina' };
          }
          throw new Error('sina fail');
        })().catch(() => { throw new Error('sina fail'); }));
      }
      /* v782：外汇 fx 组前台竞速补新浪分钟线 racer（东财外汇分时偶 0 点/超时，
       * 腾讯/同花顺/新浪A股分钟线都覆盖不到 fx），修复 USDCNH 详情分时缺失。 */
      if (a.grp === 'fx') {
        _racers.push((async () => {
          const sf = await sinaFxMin(key, a);
          if (sf && sf.points.length >= 15) {
            return { points: sf.points,
              preClose: (cachedQuote(key) || {}).prev || sf.points[0].close,
              synthetic: false, src: 'sina' };
          }
          throw new Error('sinafx fail');
        })().catch(() => { throw new Error('sinafx fail'); }));
      }
        try {
          const win = await _firstSuccess(_racers);
          if (win && win.points && win.points.length) return win;
        } catch (eAny) { /* 全挂 → 落 Yahoo */ }
      }
    }
    /* v345：新浪外盘分钟线返回的是**原始报价单位**（铜是美分/磅 6xx），
     * a.pxScale 原本只在 sinaFut() 里应用，但 RT_OVERRIDE / sinafut 这两条
     * 分时直达分支直接用了 sinaGlobalMin / sinaFutMin，漏了缩放 ——
     * 图上 605~627、头部 6.0905，图例价、全天%、活线续尾全部串味，
     * 末端还会被单位混用的补点画成一根 90° 竖线。这里统一归一化。 */
    const scaleMin = (arr, aa) => {
      const sc = (aa && aa.pxScale) || 1;
      if (sc === 1 || !arr || !arr.length) return arr || [];
      return arr.map(p => ({
        ...p,
        open: p.open * sc, high: p.high * sc, low: p.low * sc, close: p.close * sc,
        ...(p.avg != null ? { avg: p.avg * sc } : {})
      }));
    };
    /* v309【分时直达】不等东财 trends2，按品类第一主源直接出图 */
    try {
      const dk = directKind(a, key);
      if (a && key === 'A50') {
        const gm = await sinaGlobalMin('CHA50CFD');
        if (gm && gm.length > 10) {
          return { points: gm, preClose: (cachedQuote(key) || {}).prev || gm[0].close,
            synthetic: false, src: 'sina' };
        }
      }
      if (a && dk === 'sinag' && RT_OVERRIDE[key]) {
        const gm = scaleMin(await sinaGlobalMin(RT_OVERRIDE[key].sym.replace(/^hf_/, '')), a);
        if (gm && gm.length > 10) {
          return { points: gm, preClose: (cachedQuote(key) || {}).prev || gm[0].close,
            synthetic: false, src: 'sina' };
        }
      }
      if (a && dk === 'sinafut') {
        let mp = scaleMin(await sinaFutMin(key, a), a);
        /* v788【期指/国债期货多日拼接】新浪 5 分线偶回 1023 根多日拼接（跨日空洞
         * 撞 v733 sane gate → 收盘黑屏）。裁到最近一场（与台/日/韩同口径）。 */
        if (mp && mp.length > 15) mp = trimToLatestSession(mp, a);
        if (mp && mp.length > 10) {
          return { points: mp, preClose: (cachedQuote(key) || {}).prev || mp[0].close,
            synthetic: false, src: 'sina' };
        }
      }
      if (a && dk === 'sinaopt') {
        const om = await sinaOptionMin(a.opSina || key);
        if (om && om.length > 10) {
          return { points: om, preClose: (cachedQuote(key) || {}).prev || om[0].close,
            synthetic: false, src: 'sinaopt' };
        }
      }
      if (a && dk === 'cnbc') {
        /* v398【美债换源：CNBC charts/1D 替换 404 的 bars/1M/1D】
         * 实测(2026-11-16)：旧接口 cnbcBars('US5Y','1M','1D') → ts-api
         * /bars/US5Y/1M/1D.json 稳定 404，于是 rate 分时每次都落 Yahoo ^FVX，
         * 而 Yahoo 5m/5d 周末不更新、只给上周五 03:55 的旧线（用户截图
         * 「美债今天已开盘却显示上周五」）。VIX 同款 charts/1D.json?symbol=
         * 实测 US5Y 709 根 / US10Y 680 / US30Y 703，末点=今天实时，
         * GET 带 Origin 返回 Access-Control-Allow-Origin:*（浏览器可直连）。
         * 改用已封装的 cnbcIntraday()（内部 pickDayBars 只留最近一场 + 45s 缓存）。
         * 昨收优先实时报价 prev（与头部同源），再退 CNBC 首根。 */
        try {
          /* v788：相位动态（与后台缩略图链 4897 同口径）——盘中取今日场，
           * 收盘保留上一场；修 v784 场次改造后「最长段」必选昨日整场判 stale。 */
          const cb = await cnbcIntraday(a.cnbc || key,
            !!(w.Session && w.Session.state && (w.Session.state(key) || {}).phase === 'regular'));
          /* v398：cnbcIntraday 返回 {points:[]} 对象（不是裸数组），必须取 .points。
           * 首版误写 cb.length → undefined>10 恒 false → 每次都落 Yahoo 周五旧线。 */
          const cbPts = (cb && cb.points) || [];
          if (cbPts.length > 10) {
            /* v563：脏 prev 校验（美债5Y 曾拿 7.192 当昨收算出 -34.23%） */
            return { points: cbPts,
              preClose: sanePrev(key, (cachedQuote(key) || {}).prev, cbPts[cbPts.length - 1].close) || cbPts[0].close,
              synthetic: false, src: 'cnbc' };
          }
        } catch (e) { /* 落 Yahoo 兜底 */ }
      }
      /* v783：外汇 fx 组（dk='sinafx'）分时直达优先走新浪分钟线——
       * 实测 USDCNH/EURUSD/USDJPY 有效（240/241/242 根 5m），绕开东财填充序列
       * 与 Yahoo 外汇残缺（CNH=X 日线只 1 根、5m 跨日拼接）。sinaFxMin 失败/不足
       * 才落下方 yahooBars 兜底（DXY 的 fx_sdxy 新浪 0 根，也会走到 Yahoo）。 */
      if (a && dk === 'sinafx') {
        try {
          const sf = await sinaFxMin(key, a);
          if (sf && sf.points && sf.points.length >= 15) {
            return { points: sf.points,
              preClose: (cachedQuote(key) || {}).prev || sf.points[0].close,
              synthetic: false, src: 'sina' };
          }
        } catch (eSfx) { /* 落 Yahoo 兜底 */ }
      }
      if (a && (dk === 'yahoo' || dk === 'cnbc' || dk === 'sinafx')) {
        const ys = yahooSymbolFor(key, a);
        if (ys) {
          /* v327【单日分时】Yahoo 5m 必须取 5d 才能拿到当天完整序列（1d 在盘前只回几根），
           * 但它会把**最近 5 个交易日连成一条**（标普500 实测 11-09~11-13 各 78 根），
           * 用户看到的横轴 12:00→14:00→09:3x 就是跨日拼接。这里按交易所时区
           * 只保留「今天」那一场；今天还没开盘（凌晨 0-4 点 ET）时保留最近一场。
           * 之后图表自带 whitespace 补到收盘，于是最左=开盘、最右=收盘。 */
          let yb = null;
          try { yb = await yahooBars(ys, '5m', '5d', true); } catch (eY5) { yb = null; }
          /* v788【铠侠 285A 降级重试】5m/5d 对 285A.T 实测常 429/空（1m/1d 有 387 根
           * 可用）→ 退避 800ms 后降级 1m/1d 重试，后续走同一套 trimToLatestSession。 */
          if (!yb || !yb.points || yb.points.length < 15) {
            await new Promise(r => setTimeout(r, 800));
            try { yb = await yahooBars(ys, '1m', '1d', true); } catch (eY1) { yb = null; }
          }
          let pts = yahooScale(yb && yb.points, ys);
          const rawYahoo = pts;   /* v789：裁剪前原始序列（昨收回退取值用） */
          /* v330：单日裁剪扩到外汇/美债 —— 这三类此前同样把 5 天拼成一条
           * （用户实测「外汇分时都是连续的」）。 */
          /* v362【台股/日韩跨日拼接真因】directKind() 把 twstock/jpstock/
           * krstock/glbfut 也判成 'yahoo'，这里用的是 5m/**5d**（5 个交易日），
           * 但旧裁剪条件只有 us/fx/rate —— 台股 5 天被连成一条线，
           * 用户截图里的末尾 90° 竖线(440.50) 与 X 轴 10:00→12:00→09:00
           * 都是跨日拼接，不是数据源挂了。补齐这几个组，统一裁到最近一场。 */
          if (pts && pts.length > 15 &&
              (a.grp === 'us' || a.grp === 'fx' || a.grp === 'rate' ||
               a.grp === 'twstock' || a.grp === 'jpstock' ||
               a.grp === 'krstock' || a.grp === 'glbfut')) {
            pts = trimToLatestSession(pts, a);
          }
          if (pts && pts.length > 15) {
            /* v329：昨收优先用实时报价的 prev（与头部涨跌幅同源同口径）。
             * Yahoo meta 的 chartPreviousClose 实测是**更早一天**的收盘
             * （11-13 盘中给 7376.86，而 11-12 收盘是 7592.40），
             * 拿它当分母会算出「全天 +2.15%」和头部 -0.79% 打架。 */
            const q0 = cachedQuote(key) || {};
            /* v398【修 +6.91% 假涨幅】禁用 yb.prevClose（chartPreviousClose 是
             * 5d range 第一天前，实测 ^FVX 给 4.659 而上一交易日收盘 4.981，
             * (4.981-4.659)/4.659=+6.91% 假涨幅 + Y轴撑到 ±7%）。回退改为
             * points 倒数第二个交易日的末点 close（相邻日交界处）。
             * 优先仍是实时报价 prev（与头部同源）。 */
            /* v789：必须从「裁剪前」的原始序列取倒数第二交易日末点——裁后 pts 只剩今天，
             * 旧循环永远找不到前一日 → 落到 pts[0]（今开盘价）把昨收算错。 */
            const prevDayClose = prevDayCloseOf(rawYahoo, a);
            const preFallback = prevDayClose > 0 ? prevDayClose : pts[0].close;
            /* v563：v398 已禁 yb.prevClose，但 q0.prev 仍可能脏（串品种/陈旧），同样校验 */
            const qPrev = sanePrev(key, q0.prev, pts[pts.length - 1].close);
            /* v574b【韩股盘后段真正接入点】directKind(krstock)='yahoo'（见本函数
             * L4452 注释），韩股分时走的是这条 Yahoo 分支并在下面 return —— 于是
             * 函数尾部 L4623 的 krstock 盘后附加逻辑成了**永远执行不到的死代码**，
             * 这正是「韩股一直没有盘后按钮/分时」的真因（data.ext 恒缺、extAvailable
             * 恒 false、按钮不显示）。盘后段必须在这里、return 之前拼接：
             * Nextrade 애프터마켓 15:40–20:00 真实分钟（Naver fchart 源，
             * krNaverMinutes 内 time 同为「北京墙上时间装 UTC」，时间轴与 Yahoo 段连续）。 */
            let extSeg = false, finalPts = pts;
            if (a.grp === 'krstock') {
              try {
                const nx = await krNaverMinutes(key);
                const post = (nx && nx.points) ? nx.points.filter(p => p.seg === 'post') : [];
                if (post.length > 5) {
                  finalPts = pts.map(p => Object.assign({}, p, { seg: 'reg' })).concat(post);
                  extSeg = true;
                }
              } catch (eKr) { /* 拿不到就保持纯常规段，宁缺勿假 */ }
            }
            return { points: finalPts, preClose: (qPrev > 0 ? qPrev : preFallback),
              regClose: (extSeg ? pts[pts.length - 1].close : undefined),
              synthetic: false, src: 'yahoo', ext: extSeg };
          }
        }
      }
    } catch (e0) { /* 落原链路 */ }
    /* 未知品种也走「失败」返回而不是抛错：调用方（缩略图队列）是 fire-and-forget，
     * 抛出去会变成没人接的 Promise 异常，把整轮补图打断。 */
    if (!a) return failedRes('unknown asset ' + key);
    try {
      /* VIX：CBOE 延 15 分钟，报价和分时都改走 CNBC（真实时 + 1 分钟线）。
       * CNBC 偶尔抽风时退回 CBOE 那条（延 15 分钟，但仍是真数据），
       * 绝不能直接掉到合成曲线 —— 那是编的。 */
      if (a.rt === 'cnbc') {
        const sym = a.cnbcSym || cnbcSym(key, a);
        try {
          const r = await cnbcIntraday(sym);
          if (r.points.length) {
            /* 昨收优先用已经缓存好的报价，别再打一次 CNBC ——
             * 少一个请求就少一次空包/断流的机会（冷启动那个坑很致命）。 */
            let pre = r.points[0].close;
            const cq = cachedQuote(key);
            /* v563：v398 同类问题的 CNBC 分支——脏 prev 直接拒绝 */
            const cqPrev = cq ? sanePrev(key, cq.prev, r.points[r.points.length - 1].close) : 0;
            if (cqPrev) pre = cqPrev;
            else {
              try { const q = await cnbcQuoteOne(sym); if (q.prev) pre = sanePrev(key, q.prev, r.points[r.points.length - 1].close) || pre; } catch (e) {}
            }
            /* v782【VIX 纵向压扁修复】昨收基准不能落分时首点（盘中价）——首点≠昨收，
             * 0 轴错位 → amp 算错 → 曲线被压。cachedQuote 冷启动未热 + CNBC 失败时，
             * 再兜一层 CBOE 快照 prev_day_close（VIX 现货最可靠昨收），仍失败才回首点。 */
            if (pre === r.points[0].close) {
              try { const qc = await cboeQuote(); if (qc && qc.prev > 0) pre = qc.prev; } catch (eCboe) {}
            }
            return { points: r.points, preClose: pre, synthetic: false, src: 'cnbc' };
          }
        } catch (e) { /* 落到下面走 CBOE */ }
        const cm = await cboeMinutes();
        let pre2 = cm[0].close;
        try { const q = await cboeQuote(); if (q.prev) pre2 = q.prev; } catch (e) {}
        return { points: cm, preClose: pre2, synthetic: false, src: 'cboe' };
      }
      /* 外盘商品：东财延 10 分钟，分时改走新浪（真实时，末点＝当前分钟）。
       * v855：换 sinaFutAuto，符号失效/换月时自动自愈，报价分时同源。 */
      if (a.rt === 'tx') {
        try {
          const r = await sinaFutAuto(key, a);
          if (r.points.length) {
            return { points: r.points, preClose: r.preClose || r.points[0].close, synthetic: false, src: 'sina' };
          }
        } catch (e) { /* 新浪抽风时退回东财（延 10 分钟，但仍是真数据） */ }
      }
      if (a.src === 'cboe') {
        const pts = await cboeMinutes();
        if (!pts.length) throw new Error('empty');
        const q = await cboeQuote();
        return { points: pts, preClose: q.prev || pts[0].close, synthetic: false, src: 'cboe' };
      }
      /* v590【动态美股 src=yahoo 被早退，盘前分时全丢】KXIAY/LYTE(以及动态注册的
       * SNDK)都是 src:'yahoo'，旧代码在这里直接 return yahooBars(5m/1d)——只有
       * 常规段，永远到不了下面 L4695 的 nasdaqMinutes 盘前分支，所以三个品种
       * 详情图例都是「Yahoo」、没有「盘前分时」按钮。美股组(usstock)且有
       * extSym 时跳过这个早退，让它走与英伟达/阿斯麦相同的 Nasdaq 盘前链；
       * Nasdaq 失败时该函数末尾仍有 yahoo 兜底，不会图空。 */
      if (a.src === 'yahoo' && !(a.grp === 'usstock' && a.extSym)) {
        const y = await yahooBars(a.sym, '5m', '1d', true);
        if (!y.points.length) throw new Error('empty');
        return { points: y.points, preClose: y.prevClose || y.points[0].close, synthetic: false, src: 'yahoo' };
      }
      if (a.src === 'binance') {
        /* v752【P2c】币安单域失败 → OKX 兜底，免疫单交易所域名波动导致全黑 */
        let pts = null, src = 'binance';
        try {
          pts = shift(await bnKline(a.sym, '5m', 288), 28800);
        } catch (eBin) {
          try { pts = shift(await okxKline(a.sym, 288), 28800); src = 'okx'; }
          catch (eOkx) { throw eBin; }
        }
        if (!pts.length) throw new Error('empty');
        return { points: pts, preClose: pts[0].close, synthetic: false, src: src };
      }
      /* v382：A股/港股分时的腾讯/同花顺/新浪已上移到顺位 1 与东财**并行竞速**
       * （见上方 emFirstMinKey 分支），此处不再串行重试。 */
      /* 美股正股 / ETF：先要「含盘前盘后」的完整曲线。
       * 失败就静默回退下面的东财常规时段 —— 宁可少一段盘前，也不能让图空着。
       * v146：动态合成的美股（SKHY 等）没有 extSym，但从 tv 符号（NASDAQ:SKHY）也能
       * 走纳斯达克官方分时拿到盘前盘后，所以这里用 extSym 或 tv 推导纳斯达克代码。 */
      if (a.grp === 'usstock' && (a.kind === 'stock' || a.kind === 'etf')) {
        const nsym = a.extSym || (a.tv ? a.tv.split(':')[1] : null);
        if (nsym) {
          /* v791【美股个股/ETF 主源换 CNBC 同源分段】nasdaq 出口 403/401 全灭；
           * 先取 CNBC 1D 按美东时钟切 pre/reg/post（同源一次取全、不跨源拼接），
           * 失败才降级 nasdaqMinutes（各通道已限时 ≤1.5s，不再吃满 5s 总闸）。 */
          try {
            const c = await cnbcUsMinutes(nsym, key);
            if (c && c.points && c.points.length) return c;
          } catch (eUsC) { /* CNBC 分段失败 → 降级 nasdaqMinutes */ }
          try {
            const n = await nasdaqMinutes(nsym, key);
            if (n.points.length) {
              /* v215【盘前分时形同虚设的真因】盘前时段 Nasdaq 的 chart 接口只返回
               * **今天**的点（04:00 ET → 现在），里面清一色 seg='pre'、一根 reg 都没有。
               * render 里「常规分时」拿不到 regPts 就退回 pts，「盘前分时」也退回 pts，
               * 两条路都变成同一条盘前线 —— 用户实测「点与不点一模一样」。
               * 修法：缺 reg 时用东财补上一交易日常规时段，拼成 reg(前) + pre(后)：
               *   · 常规分时 → 只看 reg（上一交易日走势）
               *   · 盘前分时 → reg + pre（价格连续，pre 段单独上蓝色）
               * 时间基准两套都是「北京墙上时间装进 UTC」，可直接按时间戳拼接。 */
              const hasReg = n.points.some(p => p.seg === 'reg');
              if (!hasReg) {
                let regPts = null, regPre = 0, regSrc = '';
                try {
                  const r = await emTrend(a.secid, 1);
                  if (r.points.length) { regPts = r.points; regPre = r.preClose; regSrc = 'em'; }
                } catch (e2) { /* 东财不通 → 走 Yahoo 兜底 */ }
                /* v395【东财不通时用 Yahoo 补上一交易日常规段】用户实测：东财对美股
                 * secid 在移动网络常 ERR_EMPTY_RESPONSE，于是 v215 的「东财补 reg」失效，
                 * 常规分时拿不到 reg → 退回纯盘前线（截图：常规分时显示 18:00–20:00），
                 * 盘前分时也没有常规段可接。Yahoo 5m/5d 经 trimToLatestSession（盘前
                 * 自动回退上一交易日，v394）能稳定给出上一交易日常规段。 */
                if (!regPts) {
                  try {
                    const ys = yahooSymbolFor(key, a);
                    if (ys) {
                      const yb = await yahooBars(ys, '5m', '5d', true);
                      let yp = yahooScale(yb && yb.points, ys);
                      if (yp && yp.length > 15) {
                        yp = trimToLatestSession(yp, a);
                      if (yp.length > 15) { regPts = yp; regPre = yb.preClose; regSrc = 'yahoo'; }
                      }
                    }
                  } catch (e3) { /* Yahoo 也失败 → 保持只有盘前段 */ }
                }
                if (regPts) {
                  /* 成交量清零：美股个股分时量本来就没有（Nasdaq chart 不给量），
                   * 拼进来会让 histogram barSpacing 掉到亚像素、看着像坏了。 */
                  const regMapped = regPts.map(p => Object.assign({}, p, { seg: 'reg', volume: 0, amount: 0 }));
                  const prePts = n.points.filter(p => p.seg === 'pre');
                  const postPts = n.points.filter(p => p.seg === 'post');
                  const merged = regMapped
                    .concat(prePts.length ? prePts : n.points.filter(p => p.seg !== 'reg'))
                    .concat(postPts);
                  merged.sort((x, y) => x.time - y.time);
                  return {
                    points: merged,
                    preClose: regPre || n.preClose || merged[0].close,
                    regClose: regMapped[regMapped.length - 1].close || n.preClose,
                    synthetic: false,
                    src: 'nasdaq',   /* 主源仍标 Nasdaq（盘前段来自它） */
                    regSrc: regSrc,  /* v396：常规段真实来源（em/yahoo），常规分时图例用它 */
                    ext: true
                  };
                }
              }
              return {
                points: n.points,
                preClose: n.preClose || n.points[0].close,
                regClose: n.regClose || n.preClose,
                synthetic: false,
                src: 'nasdaq',
                ext: true
              };
            }
          } catch (e) {
            /* v791：撤掉 v597 的「无 seg CNBC 原始段」兜底——cnbcUsMinutes 已是第一
             * 优先（含分段），此处再落 cnbcIntraday 只会拿到无 seg 的隔夜/盘前杂段
             * （v727 误杀 + 缩略图错图根源）。失败则继续外层兜底链。 */
          }
        }
      }
      /* 韩股 / 台股：东财 trends2 只含常规时段（实测 KRX 到 14:30 北京＝15:30 KST 常规收盘，
       * 不含盘后 15:00–17:00 北京）。盘前/盘后价从 TradingView 拿（scanner 给报价，CORS 开放）。
       * 关键修复（v147）：不再按「当前时段」门控合成 —— 只要 TV 的 pre/post 收盘与常规收盘
       * 有明显差值就合成对应段，段始终存在于数据里，「盘后分时」开关只是显示/隐藏
       * （与美股 Nasdaq 那套分段着色同一逻辑）。否则常规时段手动点「盘后分时」会因
       * tvExtFetch 返回空而仍是盘中图（即图2 韩股 SK海力士的 bug）。 */
      if ((a.grp === 'krstock' || a.grp === 'twstock') && a.tv) {
        /* v59：台股必须走 Yahoo 1m —— 东财台股分钟是「一条平线 + 最后一根跳水」的假数据
         * （见 twMinutes 注释）。韩股东财是真实逐分钟，保持原路不动。 */
        let r = null;
        if (a.grp === 'twstock') {
          try { r = await twMinutes(key); } catch (e) { r = null; }
        }
        if (!r || !r.points.length) {
          /* v379：白名单品种已试过东财（顺位 1），跳过重复请求，直接走后续 Yahoo */
          if (!_emMinTried) r = await emTrend(a.secid, 1);
        }
        if (!r.points.length) throw new Error('empty');
        /* v60：台股若只剩东财那条「全平 + 末点跳水」的假序列，宁可不画。
         * 判据：整条序列不同收盘价 ≤1 个，或成交量总和为 0 —— 真实盘中不可能这样。 */
        if (a.grp === 'twstock') {
          const uniq = new Set(r.points.map(p => p.close)).size;
          const vol = r.points.reduce((s, p) => s + (p.volume || 0), 0);
          if (uniq <= 1 || (vol === 0 && uniq <= 2)) throw new Error('tw-flat');
        }
        /* 自定义合成的台股只有代码没有名字，用 Yahoo 的 shortName 回填一次 */
        if (a._synth && r.name && (!a.name || a.name === key)) { a.name = r.name; a.short = r.name; }
        const regPts = r.points.map(p => Object.assign({}, p, { seg: 'reg' }));
        /* 常规收盘用分钟序列自己的最后一点，不再为了「合成盘后段」去多打一次 TV。
         * 盘后价由 S.ext（extQuotes/tvExtFetch）单独提供，两条路径互不依赖。 */
        const base = regPts[regPts.length - 1].close;
        const pts = regPts.slice();
        /* v63【不再为韩股/台股编造盘后分时】
         * 用户核图：韩股盘后那条「近乎 90 度的直线」到底对不对。核查结论：不对，而且
         * **无源可修** —— 2026-11-08 实测三个源：
         *   · 东财 trends2（177.000660）最后一点停在 14:30 北京＝15:30 KST 常规收盘；
         *   · Yahoo 000660.KS includePrePost=true 最后一点同样是 15:00 KST，没有盘后分钟；
         *   · TradingView 只给一个 postmarket_close（1,176,000），没有序列。
         * 因为 KRX 的 시간외단일가 和台股盤後定盤本身就是**定盘单一价撮合**，
         * 全天只有一个成交价，不存在逐笔走势。以前用「收盘价 → 盘后价」两个点连线，
         * 画出来的斜坡是编的：看着像盘后单边走 3.89%，实际只有一个成交价。
         *
         * 所以这里不再合成任何 pre/post 段：ext 恒为 false，开关也不出现，
         * 盘后价改在页面顶部（真实 TV 成交价）与「暗盘·链上」页呈现，
         * 分时页用一行说明讲清原因 —— 宁可不画，也不画假曲线。 */
        /* v65：韩股盘后接上 Nextrade 애프터마켓 的真实分钟（Naver fchart 源）。
         * 15:40–15:59 是收盘定价（单一价，标 auction），16:00–19:59 是连续成交。
         * 盘前 08:00–08:50 该源没有，所以 pre 段仍然为空 —— 有就有、没有就不画。 */
        /* v574b【死代码标注】韩股已在上方 Yahoo 分支 return 前拼接盘后段
         * （directKind(krstock)='yahoo'，永远走不到这里）。此分支仅台股仍会进入，
         * 但台股盘后是定盘单一价（v63 结论），不再合成。保留以防未来 directKind 调整。 */
        let hasExt = false;
        if (a.grp === 'krstock') {
          try {
            const nx = await krNaverMinutes(key);
            if (nx && nx.points && nx.points.length) {
              const post = nx.points.filter(p => p.seg === 'post');
              if (post.length > 5) {
                const merged = pts.concat(post);
                /* v393【不再显示「多源合并」】用户口径：这样不知道是哪个源，要恢复之前的。
                 * 这里常规段来自东财、盘后段来自 Naver（v65 起），主源记 em。 */
                return { points: merged, preClose: r.preClose, regClose: base, synthetic: false, src: 'em', ext: true };
              }
            }
          } catch (e) { /* 拿不到就保持常规分时 */ }
        }
        return { points: pts, preClose: r.preClose, regClose: base, synthetic: false, src: 'em', ext: hasExt };
      }
      /* v374【美股指数改东财优先】用户口径：东财 > CNBC/Yahoo。
       * 实测 CNBC 1D 对**上一交易日只回后半段**（美东 11:35 → 收盘，267 点），
       * 而一场是 390 分钟（22:30→05:00 北京）→ 轴按 390 格铺，右侧必然留白
       * （用户截图「纳指分时没走到最右边」）。东财 trends2 给完整一场，
       * 所以东财优先，CNBC 只在东财挂掉时兜底。 */
      /* v379【关键修复】v374 首版把这个 try 插到了品类条件外面 —— 所有品种走到这
       * 都多打一次东财 trends2（封禁期秒断未暴露，v378 后东财恢复即放大：
       * 每个品种分时 = 2 次东财、首屏 86 缩略图 ≈ 170 请求）。补上条件包裹。 */
      if (a.grp === 'us' && a.kind === 'index') {
        try {
          const rem = await emTrend(a.secid, 1);
          /* 阈值保持原口径（>0 点即用）：刚开盘只有几根点时也必须照实画，
           * 不能因为「不够 20 点」就误判失败去兜底（v374 首版写成 >20，测试抓到）。 */
          /* v597：东财在开盘窗口期会返回上一交易日整场（用户 11-25 23:31
           * 截图：开盘2小时标普仍显示昨天7201而实时7009）。stale 就不 return，
           * 继续走下面 CNBC —— 实测 CNBC .SPX/.DJI/.IXIC 都有今天的实时分钟线。 */
          if (rem.points.length && !isStaleSessionPts(key, a, rem.points) && !isStaleByAgePts(key, a, rem.points)) {
            return { points: rem.points, preClose: rem.preClose, synthetic: false, src: 'em' };
          }
        } catch (eEm) { /* 东财挂 → 走 CNBC 兜底 */ }
      }
      if (a.grp === 'us' && a.kind === 'index' && CNBC_IDX[key] && a.rt !== 'cnbc') {
        try {
          const c = await cnbcIdxIntraday(CNBC_IDX[key]);
          /* v789：固定 >20 在开盘 0–20 分钟必拒（实测 09:45 CNBC 今日仅 17~18 根）→ 误落
           * Yahoo 多日拼接。复用 v580 动态门槛（按已开盘分钟数放宽，floor=4）：开盘即用 CNBC。 */
          if (c.points.length >= minBarsForSession(a, 20, 4)) {
            /* 昨收必须是真的「上一交易日收盘」，不能拿首根当基准：
             * 标普首根 7593 而昨收 7520.93，拿首根算会把 +1.48% 写成 +0.66%。
             * 缓存里没有就用 CNBC 的 quick quote（last - change）补一次。 */
            let pre = (cachedQuote(key) || {}).prev;
            if (!pre) {
              try { pre = (await cnbcQuoteOne(CNBC_IDX[key])).prev; } catch (e) { pre = 0; }
            }
            return { points: c.points, preClose: pre || c.preClose || c.points[0].close, synthetic: false, src: 'cnbc' };
          }
        } catch (e) { /* CNBC 也不通 → 落到东财 */ }
      }
      throw new Error('empty');
    } catch (e) {
      /* v302【分时 Yahoo 兜底 · 用户点名缺口】东财 trends2 被掐 / 无该品种时，
       * 用 Yahoo 1 分钟线补上（日股 .T / 韩股 .KS / 台股 .TW / 期指 =F /
       * 美债 ^TNX / 外汇 =X 都能出分时）。≥15 点才用，绝不画两三个点的假线。 */
      /* v302：国内期货（IF/IH/IC/IM/TL/T/TF/TS）东财断 → 新浪分钟线 */
      try {
        if (a && a.sinaf) {
          let mp = await sinaFutMin(key, a);
          if (mp && mp.length > 15) mp = trimToLatestSession(mp, a);   /* v788：同 5022 裁剪多日拼接 */
          if (mp && mp.length > 10) {
            const q = cachedQuote(key) || {};
            return { points: mp, preClose: q.prev || mp[0].close, synthetic: false, src: 'sina' };
          }
        }
      } catch (e0) { /* 落 Yahoo */ }
      /* v378：同花顺已上移到「腾讯失败后」的主链位置（通用源序：
       * 东财白名单 → 腾讯 → 同花顺 → 新浪），这里不再重复试。 */
      try {
        const ys = yahooSymbolFor(key, a);
        if (ys) {
          /* v332：外汇/美债的东财链路挂了会落这里，旧版用 1m/1d —— 时间戳是 UTC，
           * 图上显示 17:51（不是北京 01:51），且 1d 对 FX 是 UTC 日界，边界错位。
           * 统一 5m/5d + 北京时间 + 单日裁剪，与主分时分支同口径。 */
          let yb = null;
          try { yb = await yahooBars(ys, '5m', '5d', true); } catch (eY5) { yb = null; }
          if (!yb || !yb.points || yb.points.length < 15) {   /* v788：同 5082 降级 1m/1d */
            await new Promise(r => setTimeout(r, 800));
            try { yb = await yahooBars(ys, '1m', '1d', true); } catch (eY1) { yb = null; }
          }
          let pts = yahooScale(yb && yb.points, ys);
          const rawYahoo = pts;   /* v789：裁剪前原始 5d 序列（昨收回退取值用） */
          if (pts && pts.length >= 15 && a.grp !== 'crypto') {
            pts = trimToLatestSession(pts, a);
          }
          if (pts && pts.length >= 15) {
            const q0 = cachedQuote(key) || {};
            /* v789：禁用 yb.prevClose（5d range 的 chartPreviousClose=5 天前收盘 → 全天
             * +12.83% 假涨幅）。缺失时从裁剪前原始 yb.points 取倒数第二交易日末点，最后才退首根。 */
            const prev = (q0.prev > 0 ? q0.prev : 0)
              || prevDayCloseOf(rawYahoo, a)
              || pts[0].close;
            return { points: pts, preClose: prev, synthetic: false, src: 'yahoo' };
          }
        }
      } catch (e2) { /* Yahoo 也不通 → 同花顺（仅 A股/ETF） */ }
      /* v284：不再编一条假曲线（见 failedRes 注释） */
      return failedRes(EM_QUIET ? '行情源暂不可用，稍后自动重试' : (e && e.message));
    }
  }

  /** 分时线末端补一个「当前分钟」的实时点。
   *  分钟线本质是「已经收盘的那一分钟」，天然慢 1~2 分钟（各家源都一样），
   *  用户看到的就是「图上的线比顶上的价格慢」。用实时报价把线头拉到此刻，
   *  两边就对齐了。只在「最后一点距今 ≤5 分钟」时补（收盘后不动）。 */
  async function withLiveTip(key, res) {
    try {
      if (!res || res.synthetic || !res.points || !res.points.length) return res;
      const nowMin = Math.floor((Date.now() + 8 * 3600e3) / 60000) * 60;
      const pts = res.points;
      let last = pts[pts.length - 1];

      /* v236：延展时段（盘前 / 盘后）不补这个实时点。
       * 批量报价给的是「最近一次常规收盘」：美光盘前已经在 724.76 走了一小时，
       * 报价里的 f2 仍然是 733.15。把它补进 pre 段末端，图上就会凭空拉出一根
       * 从 724 直跳 733 的竖线（用户 11-10 20:15 英伟达截图右端那个尖峰），
       * 图例还会把盘前显示成 +0.00%。盘前/盘后价本来就由 extQuotes 单独显示在
       * 页面顶部，分钟线自己已经是最新一分钟，不需要这条补点。 */
      /* v274：韩股盘后（Naver 段延迟可达 20 分钟）放开补实时点，
       * 让分时线尾与顶部大价对齐；其它市场的延展时段仍按 v236 不补。 */
      const _ka = U.get(key);
      const _kr = !!(_ka && _ka.grp === 'krstock');
      /* v384：亚太指数（apac：TWII/KS11/N225）Yahoo 5m 尾点延迟 20 分钟，
       * 与 _kr 一样放开 gap —— 否则矩阵报价 -2.61% 与分时图例 -3.17% 对不上
       * （用户实测 KOSPI 卡片 12:2x 报价 vs 图例 12:08 旧尾点）。2% 偏差校验保留。 */
      const _apacIdx = !!(_ka && _ka.grp === 'apac' && _ka.kind === 'index');
      if (last.seg && last.seg !== 'reg' && !_kr) return res;
      /* v616：按数据本场已结束（提前收盘）→ 首屏也不补实时点 */
      try {
        if (w.Session && w.Session.overByData) {
          const _ph0 = ((w.Session.state(key) || {}).phase) || '';
          if (w.Session.overByData(key, last.time, _ph0)) return res;
        }
      } catch (eOd) { /* 失败按原逻辑 */ }

      /* 【先把时间轴对齐】各家源对「分钟」的打标签方式不一样：
       *   · 美股（Nasdaq/东财个股）按**起始**打标，最后一根 ≤ 当前分钟；
       *   · 东财的 FX / 美债会把「正在走的那一分钟」按**结束时刻**打标，
       *     最后一根 = 当前分钟 + 60 秒。
       * 不归一化就会出现「人民币快 1 分钟、英伟达慢 2 分钟」这种各品种不一致。
       * 这里把未来 1~2 分钟的标签拉回当前分钟（它本来就是在走的那根）。 */
      if (last.time > nowMin && last.time - nowMin <= 120) {
        /* 归一化后可能与前一根撞同一个时间戳（源按「结束时刻」标时，前一根也标 nowMin）。
         * LightweightCharts 要求时间严格递增，撞点会让分时线渲染错乱 —— 合并掉前一根。 */
        const prev = pts.length > 1 ? pts[pts.length - 2] : null;
        if (prev && prev.time >= nowMin) pts.splice(pts.length - 2, 1);
        last.time = nowMin;
      }

      /* 报价只读缓存，**不再同步补一次批量报价**。
       * v285：原来缓存没热时会 await batchQuote —— 东财挂掉时那是 9~18 秒，
       * 整张分时图就卡在「加载中…」等一个根本拿不到的报价（实测上证 6 秒还没画完）。
       * 线头晚几分钟由 _liveTick（每 8 秒）补上，不该拿首屏时间换。 */
      const q = cachedQuote(key);
      if (!q || !(q.price > 0)) return res;
      /* v399【延时源禁止补实时线】TV 等官方延时源（delayed>0，商品实测 600 秒）
       * 的价格天生落后于新浪/东财实时分时线，把它补到线尾必然拉出竖线
       * （铜 6.04 延价 vs 6.15 实时线）。这类报价只能作顶部展示且已被标「延迟」，
       * 绝不参与分时续尾；实时源（src=tencent/sina/em/...）不受影响。 */
      if (q.delayed && +q.delayed > 0) return res;
      /* v346：补点前必须校验「实时报价 vs 分钟线尾点」的偏差。
       * _liveTick 早有 jumpLim，但这里（首屏补点）一直没校验：报价与分钟线
       * 来自不同源/不同合约/不同单位口径时，会把线尾硬拉成一根 90° 竖线
       * （用户 11-14 铜/美元「最后一盘直线拉升」）。超过阈值宁可不补。 */
      if (last && isFinite(last.close) && last.close > 0) {
        const _g = U.grp(key);
        const _lim = (_g === 'fx' || _g === 'rate') ? 0.003
          : (_g === 'crypto') ? 0.05 : 0.02;
        if (Math.abs(q.price - last.close) / last.close > _lim) return res;
      }

      let gap = nowMin - last.time;
      /* 韩股盘后 Naver / 亚太指数 Yahoo 点延迟大，gap 上限放宽到 2 小时；其它市场维持 5 分钟 */
      if (gap < 0 || (gap > 300 && !_kr && !_apacIdx) || gap > 7200) return res;
      if (gap === 0) {
        last.close = q.price;
        last.high = Math.max(last.high, q.price);
        last.low = Math.min(last.low, q.price);
      } else {
        pts.push({
          time: nowMin, open: last.close, close: q.price,
          high: Math.max(last.close, q.price), low: Math.min(last.close, q.price),
          volume: 0
        });
      }
    } catch (e) { /* 补点失败不影响主流程 */ }
    return res;
  }

  /* v398【分时本地缓存兜底】用户口径：东财限速不稳、频繁跳源，连不上时至少给
   * 上一次真实的完整分时（图例明确标「缓存」，绝不冒充实时）。localStorage 持久化
   * 便于周末/跨会话直读；7 天过期保护避免陈旧数据长期挂着。
   * 只在实时源全部失败（r.failed）时启用，成功时永远走实时，不影响正常链路。 */
  const MIN_CACHE_MAX_AGE = 7 * 24 * 3600 * 1000;
  /* v726：键升 v3 —— v2 缓存里有一批「美股组 CNBC 兜底形状」的条目（东财 1.2s
   * 硬闸超时时 CNBC 直达接管写入，尾盘竞价逐笔形状与东财不同，缩略图/详情
   * 两副面孔，用户 12-11 21:16 实测费半缩略图上勾）；v726 起美股组兜底不再
   * 固化缓存，但已写坏的 v2 条目无法甄别，整体作废；v3 缓存只会有东财口径。 */
  function minCacheKey(key) { return 'mp_min_cache_v3:' + key; }
  /* 【v740 盘中新鲜度判据 · v740b 重写】不再做任何钟面/时区换算——
   * 东财伪 UTC 的钟面语义各源不一（实测美股=北京钟面、且场次跨零点），
   * 「当地钟面对比」必然算错（SOX 滞后 174 分钟被判 -N 放行）。
   * 改用**结构性判据**：已开盘分钟数（复用 minBarsForSession 内部逻辑，
   * full=1e6 只取 elapsed）− 序列首尾跨度（分钟）。两者同属「交易时段内
   * 的分钟坐标」，天然免疫时区与跨零点：
   *   新鲜序列 lag ≈ 0~5（5 分钟粒度源）；滞后骨架 lag 上百。
   * 仅 regular（盘中）态调用；24h/休市返回 0 不校验。 */
  function liveLagMin(a, pts) {
    try {
      if (!pts || pts.length < 2) return 0;
      const type = (a && a.sess) || (a && U.GROUPS[a.grp] && U.GROUPS[a.grp].session) || 'cn';
      const cfg = (w.Session && w.Session.SESSIONS) ? w.Session.SESSIONS[type] : null;
      if (!cfg || !cfg.segs || cfg.always || cfg.weekly || cfg.cme || cfg.vix24) return 0;
      const expected = minBarsForSession(a, 1000000, 0);
      if (expected > 500000) return 0;                       // 休市：minBars 回落 full，不校验

      /* v775【末点直判优先】三源（东财 tMin / Yahoo ts+8h / Nasdaq +shiftMin）的
       * pts[].time 统一是「北京墙上时间装进 UTC 分量」的秒戳，与真 epoch 相差固定
       * 8h（北京恒 UTC+8、无 DST）。故末点滞后 = 真epoch秒 − 8h − 末点秒。
       * 直接量末点、不看首点跨度 → 免疫首点偏移 / v728 盘前截断 / 昨段拼接导致的
       * 「expected−span」虚高（12-15 03:11 纳指 fresh 数据被误算 lag 52min 的真因）。
       * 冬令时不影响此式：换的是美东交易所段，本式只用北京偏移(恒+8)与末点秒差。 */
      const lastPt = pts[pts.length - 1];
      /* 注意方向：pts[].time = 真epoch秒 + 北京偏移(Yahoo 构造就是 ts+8h)，
       * 故「当前时刻对应的墙上秒戳」= Date.now()/1000 + 北京偏移(分钟)×60。 */
      const wallNow = Date.now() / 1000 + tzOffMin('Asia/Shanghai') * 60;
      const direct = (wallNow - lastPt.time) / 60;
      /* 直判值合法（末点不来自未来、且不是离谱旧值）时采信；异常回落结构判据。 */
      if (isFinite(direct) && direct > -5 && direct < 10080) return Math.max(0, direct);

      /* fallback：原结构性判据（已开盘分钟 − 首尾跨度），防直判失效时仍有闸 */
      const span = (lastPt.time - pts[0].time) / 60;
      return expected - span;
    } catch (e) { return 0; }
  }
  /* 【v733 数据合理性闸 · 缓存/竞速统一】只看写入时算的 full 不够——full 本身
   * 曾算错（v724 前恒 1），且缓存命中在 intraday 最前面直接 return，后面所有
   * 防线（v727 截断/偏差、v728 截断、盘中硬闸）都没机会跑 → 已写入的伪完整
   * 混合/残缺数据永远上屏（版本回放实测：full=1 的混合缓存放行 591 根、残缺
   * 缓存放行 180 根）。改为**读时按内容校验**，与 full 无关：
   *   ① 残缺：末点-首点跨度 < 全场分钟×0.75 → 不是完整场次；
   *   ② 混合：序列内出现 >60min 时间空洞（昨常规段与今盘前段拼接的断层）；
   *   ③ 24h 品种（fullMinutes=0）跳过校验（无固定场次概念）。
   * 用在 readMinCache（命中即校验）与 intraday 出口（竞速结果同标准）。 */
  function minPtsSane(key, pts) {
    try {
      if (!pts || pts.length < 30) return false;
      const a = U.get(key);
      const sk = (a && a.sess) || (a && U.GROUPS[a.grp] && U.GROUPS[a.grp].session) || 'cn';
      const total = (w.Session && w.Session.fullMinutes) ? w.Session.fullMinutes(sk) : 0;
      if (!total) return true;                       // 24h/加密：不校验
      const span = (pts[pts.length - 1].time - pts[0].time) / 60;
      if (span < total * 0.5) return false;           // ① 残缺（半日市 0.54 放行、半场 0.46 拒）
      for (let i = 1; i < pts.length; i++) {
        /* 【v740 修 v733 误杀】阈值 60min → 120min：A股午休 11:30-13:00 = 90 分钟、
         * 港股午休 60 分钟都是**合法时间空洞**，v733 的 60min 阈值把整个 A股完整
         * 场次判成「混合序列」→ 缓存全被拒 → 休市黑屏、详情也回源慢拉（用户
         * 01:40 实测 A股全线黑占位）。东财盘前拼接的断层是 4~12 小时，120min
         * 照样拦得住。 */
        if (pts[i].time - pts[i - 1].time > 7200) return false;   // ② 时间空洞=混合
      }
      return true;
    } catch (e) { return true; }                      // 校验异常不拦正常数据
  }
  function readMinCache(key) {
    try {
      const raw = (w.localStorage && localStorage.getItem(minCacheKey(key)));
      if (!raw) return null;
      const c = JSON.parse(raw);
      if (!c || !c.t || (Date.now() - c.t > MIN_CACHE_MAX_AGE)) return null;
      if (!c.r || !c.r.points || c.r.points.length < 5) return null;
      /* v656【优先缓存只认完整一场】盘中存的残缺分时（如 12 点只存半场）不能在
       * 休市优先用——否则缩略图/详情只画一半。记录写入时的点数与全天格数比，
       * 只有覆盖 >=60% 才算「完整上一场」可供休市优先。 */
      if (c.full != null && c.full < 0.6) return null;
      /* v733：内容校验——full 可假（曾算错/曾污染），按数据本身判 */
      if (!minPtsSane(key, c.r.points)) return null;
      return Object.assign({}, c.r, { src: 'cache', cachedAt: c.t });
    } catch (e) { return null; }
  }
  /* v750【收盘态缩略图快照兜底】冷门品种（半导体 H30184 / 铠侠 285A）min cache
   * 从未写成（历史上只在缩略图链成功过），休市/收盘时详情读 readMinCache 恒 miss、
   * 网络竞速又失败 → 详情一直「加载中」/报 empty。缩略图却因 SPARK_SNAP_KEY 有图。
   * 这里把缩略图快照（降采样 close 序列 + 末点时间 + 格数）重建为 points 返回，
   * src='cache'（REAL_SOURCES 白名单已有），供详情直接绘图并标注「快照数据」。
   * 与 app.js 的 SPARK_SNAP_KEY 同一 localStorage 键，读的是同一份数据。 */
  function readSparkSnapFallback(key) {
    try {
      if (!w.localStorage) return null;
      const raw = localStorage.getItem('mm_b3xp_quiet_n9');   // = app.js SPARK_SNAP_KEY
      if (!raw) return null;
      const snap = JSON.parse(raw);
      if (!snap || !snap.data || !snap.data[key]) return null;
      const vals = snap.data[key];
      if (!Array.isArray(vals) || vals.length < 4) return null;
      /* 快照已按「全有限正数」校验过（loadSparkSnap），这里再兜一层防脏数据 */
      if (!vals.every(x => typeof x === 'number' && isFinite(x) && x > 0)) return null;
      const N = (snap.n && snap.n[key]) || 0;
      const lt = (snap.lt && snap.lt[key]) || 0;
      const m = vals.length;
      /* v752【P1d 门槛分级】<8 点拒绝；8~29 点允许但图例标「快照(稀疏)」；N 与全天格数
       * 偏差 >30% 仍拒。避免 v751 一刀切 <30 导致「网络超时后完全无图」。 */
      if (m < 8) return null;
      const sparse = m < 30;
      try {
        const a = U.get(key);
        const sk = (a && a.sess) || (a && U.GROUPS[a.grp] && U.GROUPS[a.grp].session) || 'cn';
        const total = (w.Session && w.Session.fullMinutes) ? w.Session.fullMinutes(sk) : 0;
        if (total > 0 && N > 0) {
          const dev = Math.abs(N - total) / total;
          if (dev > 0.3) return null;
        }
      } catch (eDev) { /* 格数校验失败不拦（仍有 m>=8 门槛兜底） */ }
      /* 重建时间轴：末点 lt 往前均匀 N 格（分钟）。快照只有 close 序列无逐点 time，
       * 用格数均匀反推近似时间轴——画出的「上一场形态」准确，仅图例分钟刻度近似。 */
      const gran = N > 0 ? Math.max(1, Math.round(N / m)) : 1;
      const pts = new Array(m);
      for (let i = 0; i < m; i++) {
        pts[i] = { time: lt - (m - 1 - i) * gran * 60, close: vals[i] };
      }
      return { points: pts, preClose: vals[0], regClose: vals[m - 1], src: 'cache',
               snapshot: true, sparse: sparse,
               note: sparse ? 'snapshot fallback (sparse, v752)' : 'snapshot fallback (v752)' };
    } catch (e) { return null; }
  }
  function writeMinCache(key, r, bgOpt) {
    try {
      if (!w.localStorage || !r || r.failed || r.synthetic || !r.points || r.points.length < 15) return;
      /* src=cache 自身不回写，避免缓存链无限自我延续 */
      if (r.src === 'cache') return;
      /* 【v726 缓存内容漂移根治】美股组的 CNBC/Yahoo 兜底**不固化缓存**。
       * 收盘态竞速东财 1.2s 硬闸超时时，CNBC 直达接管并写缓存——但其形状
       * （尾盘竞价逐笔、开盘脉冲粒度）与东财（竞价并入末根）不同，Y 归一后
       * 整体观感相反 → 缩略图与详情"同一品种两副面孔"（用户 12-11 21:16 实测：
       * 费半缩略图尾部大勾，16:47 详情无勾；PC 取证 CNBC 与东财末点一致 8794.9x
       * 但逐根形状不同，且竞速在两源间轮流胜出）。收盘态美股组固定东财口径：
       * 兜底结果**展示但不固化**，em 恢复后下次竞速覆盖。rate 组主源本就是
       * cnbc（必须缓存），此规则只限 grp us/usstock。 */
      try {
        const _aW = U.get(key);
        if (_aW && (_aW.grp === 'us' || _aW.grp === 'usstock') && (r.src === 'cnbc' || r.src === 'yahoo')) return;
      } catch (eW) { /* 判定异常不拦正常缓存 */ }
      /* v658【缓存只存常规盘中那条】用户口径：分时缓存=真正盘中交易的那条。
       * 盘前(pre)/盘后(post)段是当天的实时延展数据，不能进缓存——否则
       * 真收盘后优先缓存会把昨天的盘前段也带出来，且掩盖今天的延展段。
       * 只保留 seg==='reg' 的点（无 seg 标记的源全部保留，行为不变）。 */
      let _cachePts = r.points;
      if (r.points.some(p => p.seg)) {
        const _reg = r.points.filter(p => p.seg === 'reg');
        if (_reg.length >= 15) _cachePts = _reg;
      }
      /* 完整度 = 实际点数 / 全天格数（用 Session.fullMinutes + 点间隔估算）
       * 【v724 桶B·缓存完整性闸失效根因】sk 之前只读 a.sess——美股指数
       * （SPX/NDX/SOX/DJI）定义里没有 sess 字段（靠 GROUPS['us'].session 回退），
       * sk=undefined → fullMinutes(undefined)=0 → total=0 → _full 恒为初始值 1，
       * 盘中快照（如 FOMC 决议前 01:30 只存半场）在收盘后被 0.6 完整性闸放行，
       * 直接当「完整上一场」返回——用户 12-11 实测四张美股指数分时全部截断在
       * 01:30。这里补与 api.js:296 / app.js sparkSnap 同款 grp 回退，全库对齐。 */
      let _full = 1;
      try {
        const a = U.get(key);
        const sk = (a && a.sess) || (a && U.GROUPS[a.grp] && U.GROUPS[a.grp].session) || 'cn';
        const total = (w.Session && w.Session.fullMinutes) ? w.Session.fullMinutes(sk) : 0;
        if (total > 0 && _cachePts.length > 1) {
          const gran = Math.max(1, Math.round((_cachePts[_cachePts.length-1].time - _cachePts[0].time) / 60 / (_cachePts.length-1)));
          _full = Math.min(1, _cachePts.length * gran / total);
        }
      } catch (eF) {}
      const _payload = JSON.stringify({
        t: Date.now(), full: _full, r: { points: _cachePts, preClose: r.preClose,
          /* v795【regClose 以缓存 reg 段末点重算】不再透传 r.regClose——v659 拼接
           * 产物（regFromCache）的 regClose 可能已被污染成旧场收盘，固化后第二天
           * 夜盘窗口会把旧收盘当「最近常规收盘」→ 详情夜盘涨幅全错（12-18
           * 用户实锤：列表 -2.78% vs 详情 +12.59%）。缓存里 reg 段末点 close
           * 就是该场真实收盘，regClose 与数据永远自洽。 */
          regClose: _cachePts.some(p => p.seg === 'reg')
            ? (_cachePts.filter(p => p.seg === 'reg').pop() || {}).close || r.regClose
            : r.regClose,
          src: r.src, ext: r.ext, unit: r.unit }
      });
      const _doWrite = () => { try { localStorage.setItem(minCacheKey(key), _payload); } catch (eW2) {} };
      /* v785 P1-5：后台批量缩略图回调（isBg）期间连续几十次同步 setItem 是切行情页
       * 卡顿源——改用 rIC / setTimeout 分批让出主线程；前台单条仍同步（保证详情秒读）。 */
      const _bgW = (bgOpt != null) ? !!bgOpt : isBg();
      if (_bgW) {
        try {
          if (w.requestIdleCallback) w.requestIdleCallback(_doWrite, { timeout: 2000 });
          else setTimeout(_doWrite, 0);
        } catch (eBgW) { _doWrite(); }
      } else {
        _doWrite();
      }
    } catch (e) { /* 存储不可用（隐私模式/配额）不影响主链路 */ }
  }
  async function intraday(key, opts) {
    /* v656【休市优先缓存·秒进】用户 12-04 口径：收盘后有上一交易日完整分时，
     * 优先用本地缓存（秒进，不用等 1-2 秒网络）；盘中绝不用缓存（看不到最新
     * →误导），盘中一律走实时。判定集中在 API 层，详情分时与缩略图共用同一份
     * 结果，两边永远一致。 */
    /* v658【盘前/盘后禁用缓存·必须实时】用户 12-04 口径：盘前/盘后那两段
     * 分时是「今天」的实时数据，走缓存就看不到（截图：英伟达 19:17 盘前段
     * 蓝色昨天+黄色今天盘前，缓存会把整条换成昨天→丢失今天盘前）。
     * 缓存只允许：真·交易日结束(dayEnded) 且 非 pre/post 时段——
     *   盘前(pre)/盘后(post)：走实时源（nasdaq 给 reg+pre/post 拼接），
     *     昨天的常规段由源自己带 reg，今天的延展段也实时，两全；
     *   真收盘(closed)/隔夜：源给上一场完整分时，缓存秒进；
     *   盘中(regular)/午休：dayEnded=false，禁缓存。 */
    let _cacheOK = false;
    try {
      const _ph = (w.Session && w.Session.state) ? (w.Session.state(key) || {}).phase : '';
      const _ended = (w.Session && w.Session.dayEnded) ? !!w.Session.dayEnded(key) : false;
      _cacheOK = _ended && _ph !== 'pre' && _ph !== 'post';
    } catch (eP) {}
    let _cacheHit = null;
    if (_cacheOK) { _cacheHit = readMinCache(key); if (_cacheHit) return _cacheHit; }
    /* v752【P0b 前台总超时】竞速链无总上限会挂死慢源（半导体/黄金「永久加载中」）。
     * 5s 兜底：超时按 failed 处理，立即流转到下方快照兜底/明确报错，杜绝无限转圈。 */
    let r;
    try {
      const _raw = await Promise.race([
        intradayRaw(key, opts),
        new Promise((_, rej) => setTimeout(() => rej(new Error('intraday timeout 5s')), 5000))
      ]);
      r = finalize(await withLiveTip(key, _raw), 'intraday');
    } catch (eTimeout) {
      r = failedRes('intraday timeout 5s');
    }
    /* v751【快照兜底修订】先走网络竞速（成功即写 min cache），网络 failed 后才回退
     * 快照；触发条件从「_cacheOK」放宽到「phase≠regular」（黄金 cmdty/cme 的 dayEnded
     * 恒 false，v750 进不了兜底，周末黑屏）。完整度门槛在 readSparkSnapFallback 内。 */
    if (r.failed) {
      try {
        const _phS = (w.Session && w.Session.state) ? ((w.Session.state(key) || {}).phase || '') : '';
        if (_phS !== 'regular' && _phS !== 'reg') {
          const _snap0 = readSparkSnapFallback(key);
          if (_snap0) r = _snap0;
        }
      } catch (eSnap0) { /* 快照读失败不拦正常 failed 返回 */ }
    }
    /* v659【盘前/盘后：蓝色reg段优先缓存，黄色pre/post段实时】用户口径：
     * 缓存只缓存「正式盘中那条」(蓝色 reg)，盘前/盘后段(黄色)必须实时。
     * 盘前/盘后时段点开分时，图是 reg+pre/post 拼接——这时蓝色的 reg 段
     * 优先用昨天的缓存（快、且与列表缩略图同口径），黄色段保留实时源给的
     * 今天数据。真收盘/盘中仍走各自原逻辑（收盘整条缓存已在上面 return）。 */
    try {
      const _ph = (w.Session && w.Session.state) ? (w.Session.state(key) || {}).phase : '';
      /* v795【夜盘窗口禁用 v659 缓存拼接 · 夜盘涨幅基准统一】
       * 12-18 用户实锤（列表 -2.78% vs 详情 +12.59%）：夜盘窗口（phase='pre'，
       * v794 全库夜盘标记后个股有成交即保持 pre）v659 会触发，而缓存里躺着
       * 旧场 reg + 被透传污染的旧 regClose——只比根数（420==420 恒成立）→ 旧蓝段
       * 覆盖实时 reg、图例夜盘涨幅拿旧收盘当基准 → 每只都是假的「涨」。
       * 夜盘窗口 cnbcUsMinutes 同源已给「最近常规场完整 reg + 今晚夜盘」，
       * regClose 天然正确，不需要也不允许缓存拼接。 */
      const _stN = (w.Session && w.Session.state) ? (w.Session.state(key) || {}) : null;
      if (_stN && _stN.night === true) {
        /* 夜盘窗口直接跳过拼接（包括不读缓存） */
      } else if ((_ph === 'pre' || _ph === 'post') && r && r.points && r.points.some(p => p.seg)) {
        const _liveRegCnt = r.points.filter(p => p.seg === 'reg').length;
        /* v795【实时 reg 完整时禁拼】实时链（v791 起 = cnbcUsMinutes 同源）已带
         * 「最近常规场完整 reg + 实时延展段」，regClose 天然正确；v659 只服务
         * 「实时链缺 reg / reg 残缺」的降级场景（v215 nasdaq 缺 reg → 东财补）。
         * 实时 reg ≥60 根即视为完整，任何缓存都不得覆盖。 */
        if (_liveRegCnt < 60) {
          const _cached = readMinCache(key);
          if (_cached && _cached.points && _cached.points.length >= 15) {
            const _ext = r.points.filter(p => p.seg && p.seg !== 'reg');   // 今天的盘前/盘后段
            const _liveReg = r.points.filter(p => p.seg === 'reg');
            /* v795【只认缓存里真正的 reg 段】旧逻辑 map 强转把缓存里残留的
             * 夜盘/盘前段也标成 reg，这里只取 seg==='reg'。 */
            const _reg = _cached.points.filter(p => p.seg === 'reg');
            /* v795【日期守卫】缓存 reg 末点必须 ≥ 实时 reg 末点 -60s——
             * 旧场缓存不得覆盖新场实时 reg（否则基准收盘退回旧场，涨幅全错）。 */
            const _regEnd = _reg.length ? _reg[_reg.length - 1] : null;
            const _liveRegEnd = _liveReg.length ? _liveReg[_liveReg.length - 1] : null;
            const _ok = _regEnd && _liveRegEnd ? (_regEnd.time >= _liveRegEnd.time - 60) : (_reg.length >= _liveReg.length);
            /* 缓存 reg 不比实时 reg 短时才替换（残缺缓存不能覆盖完整实时段） */
            if (_ok && _reg.length >= _liveReg.length && _ext.length) r = Object.assign({}, r, {
              points: _reg.concat(_ext),
              /* v795【regClose 以所选 reg 段末点重算】不透传缓存自带的 regClose
               * 字段（可能已被上一轮拼接污染成旧收盘）。 */
              regClose: _reg[_reg.length - 1].close,
              regFromCache: true    // 独立标记：蓝色reg段来自缓存、黄色段实时（不污染src白名单）
            });
          }
        }
      }
    } catch (eSeg) {}
    /* v596【盘中新鲜度防线】用户 11-25 23:04 截图：美股开盘 34 分钟，道指/纳指/
     * 标普/铠侠ADR 等分时仍是上一交易日整场（图例 05:00=美东昨天16:00收盘，
     * 顶部报价却是今天实时）——东财 trends2 在开盘头几十分钟会返回上一交易日
     * 的完整序列，昨天的满场根数远超 minBarsForSession 动态门槛，竞速防线
     * 挡不住。早上 A股 开盘同样中招。修：市场处于盘中(reg/pre/post)时，序列
     * 末点的交易所当地日期必须=今天，否则判 failed → 落 minCache(如实标
     * 「缓存」)而不是冒充实时。收盘时段不校验（显示上一交易日是正确的）；
     * 24h 品种当地日期恒为今天，天然不受影响。 */
    try {
      if (!r.failed && !r.synthetic && isStaleSessionPts(key, U.get(key), r.points)) {
        r = Object.assign({}, r, { failed: true, error: 'stale session (prev day)' });
      }
    } catch (eStale) { /* 校验异常不拦正常数据 */ }
    /* 【v728 盘前段截断 · 口径统一】东财 trends2 在美股盘前时段返回的是
     * 「昨日常规段 + 今日盘前段」**真实拼接**（费半盘前反弹 +4.92% 实测，
     * 且东财 quote 同步切盘前口径 → v727 偏差防线放行）——但产品口径是
     * 「指数只显示正式盘分时」（顶部说明 + 用户 12-11 口径「缩略图不显示
     * 盘前盘后的」）。盘前段与常规段之间有 ≥4 小时时间空洞（常规段收
     * 05:00 / 盘前段起 17:00 北京），第一个 >60min 空洞处切断、保留前段
     * （=纯常规段）。详情/缩略图/「全天涨跌幅」口径统一回收盘口径。
     * 必须在 v727 偏差防线之前（截断后末点=常规收盘=报价，防线自然放行）。 */
    try {
      const _aTr = U.get(key);
      const _phTr = (w.Session && w.Session.state) ? ((w.Session.state(key) || {}).phase || '') : '';
      /* v791：已分段数据（r.ext 或带 seg，如 cnbcUsMinutes 的「昨日 reg + 今日 pre」）
       * 天然有 ~12h 休市间隔，v728 的一刀切会把它砍成只剩前段 → 遇到已分段数据直接跳过。
       * v728 只服务历史上「东财无 seg 混合序列」场景。 */
      const _segExt = !!(r.ext || (r.points && r.points.some(p => p.seg)));
      if (!r.failed && !r.synthetic && !_segExt && _aTr && (_aTr.grp === 'us' || _aTr.grp === 'usstock')
          && (_phTr === 'pre' || _phTr === 'post') && r.points && r.points.length > 40) {
        let cut = -1;
        for (let i = 1; i < r.points.length; i++) {
          if (r.points[i].time - r.points[i - 1].time > 3600) { cut = i; break; }
        }
        if (cut > 30 && cut < r.points.length) {
          r = Object.assign({}, r, { points: r.points.slice(0, cut),
            note: 'pre-market tail trimmed (v728)' });
        }
      }
    } catch (eTr) { /* 截断异常不拦正常数据 */ }
    /* 【v740 盘中新鲜度闸】regular/pre/post 态：末点滞后当地钟面 >25min → failed
     * （不画陈旧线、不固化缓存）。详情与缩略图同标准。 */
    try {
      const _phFr = (w.Session && w.Session.state) ? ((w.Session.state(key) || {}).phase || '') : '';
      if (!r.failed && !r.synthetic && (_phFr === 'regular' || _phFr === 'reg')
          && r.points && r.points.length > 5) {
        const _lagFr = liveLagMin(U.get(key), r.points);
        if (_lagFr > 25) {
          r = Object.assign({}, r, { failed: true,
            error: 'stale live series (last pt lag ' + _lagFr + 'min, v740)' });
        }
      }
    } catch (eFr) { /* 校验异常不拦正常数据 */ }
    /* 【v733 出口合理性闸】竞速结果同标准：截断（v728）后仍残缺/含空洞 → failed
     * （不画、不固化）。与 readMinCache 的校验同一函数，两侧口径一致。 */
    try {
      /* 只在收盘/隔夜态生效——盘中短序列交给 minBarsForSession 门槛（既有机制），
       * 这里不能拿"跨度不足全场一半"去误拒盘中前几小时的正常数据。 */
      const _sgEnded = (w.Session && w.Session.dayEnded) ? !!w.Session.dayEnded(key) : false;
      const _sgPh = (w.Session && w.Session.state) ? ((w.Session.state(key) || {}).phase || '') : '';
      /* v791：已分段数据（r.ext / 带 seg，如 cnbcUsMinutes 的「昨日 reg + 今日 pre」）
       * 的 reg→pre 12h 休市空洞是设计如此，minPtsSane 的 120min 空洞闸只针对无 seg
       * 单场序列（东财混合/残缺杂段）→ 已分段数据跳过本闸。 */
      const _sgSegExt = !!(r.ext || (r.points && r.points.some(p => p.seg)));
      if (_sgEnded && _sgPh !== 'regular' && !r.failed && !r.synthetic && !_sgSegExt
          && r.points && r.points.length && !minPtsSane(key, r.points)) {
        r = Object.assign({}, r, { failed: true, error: 'insane series (v733 sane gate)' });
      }
    } catch (eSg) { /* 校验异常不拦正常数据 */ }
    /* 【v727 盘前混合数据防线 · 用户 12-11 21:42 实锤】东财 trends2 在美股
     * 盘前时段（北京 17:00-22:30，ET 04:00-09:30）给**指数**返回「上一场次
     * 时间骨架 + 今日盘前名义价」的混合序列：时间戳是昨天的、价格混入今天
     * 盘前价，在昨收处形成断层（无头取证 NDX 缓存末点 24063 vs 顶部报价
     * 23334，偏差 3%+；标普/纳指/费半三条同时"尾部上勾"）。铺满画出来=
     * 尾部断层上勾。防线：美股指数在收盘/盘前态，序列末点 close 与当前报价
     * （q 缓存）偏差 >2% → 判 failed（不画、不固化缓存）。必须放在 v310
     * 尾点校准**之前**（校准会反向改报价）。
     * v791：仅 grp==='us'（指数，报价来自 CNBC 实时）生效——usstock 盘前报价
     * 来自腾讯 usXXX，盘前不更新（停在昨收），拿它当基准会把所有盘前涨跌>2%
     * 的个股判死（v790 尽调 13/31 只被误杀根因）；个股已改 cnbcUsMinutes 分段。 */
    try {
      const _aPf = U.get(key);
      const _phPf = (w.Session && w.Session.state) ? ((w.Session.state(key) || {}).phase || '') : '';
      if (!r.failed && !r.synthetic && _aPf && _aPf.grp === 'us'
          && (_phPf === 'pre' || _phPf === 'post' || _cacheOK)
          && r.points && r.points.length > 8) {
        const _lastPf = r.points[r.points.length - 1];
        const _qPf = (cache.get('q:' + key) || {}).d;
        if (_lastPf && _lastPf.close > 0 && _qPf && _qPf.price > 0) {
          const _dev = Math.abs(_lastPf.close - _qPf.price) / _qPf.price;
          if (_dev > 0.02) {
            r = Object.assign({}, r, { failed: true,
              error: 'preflight mixed series (last ' + _lastPf.close.toFixed(0)
                   + ' vs quote ' + _qPf.price.toFixed(0) + ' ' + (_dev * 100).toFixed(1) + '%)' });
          }
        }
      }
    } catch (ePf) { /* 防线异常不拦正常数据 */ }
    /* v656：缓存已在函数开头「休市优先」处理；此处不再兜底——
     * 盘中 failed 保持 failed（禁用缓存，避免误导），休市无缓存时才走到这里实时取。 */
    /* v346【源末尾孤立坏点清洗】外盘分钟线偶发在最后一根塞一个跨合约 /
     * 跨结算的孤立价（实测同一接口会返回 786 点与 1306 点两种长度，长的那份
     * 末尾约有 1.5% 单点跳变），图上就是一根 90° 竖线。只处理两种极保守
     * 情形，真实单边行情（跳空后维持新价）不会被误伤：
     *   ① 末点跳变 >2% 且之前 5 根最大波动 <0.5% → 丢弃末点；
     *   ② 单点两侧都 >2% 且方向相反（孤立尖峰）→ 用前后均值平滑。 */
    try {
      if (r && !r.failed && r.points && r.points.length > 8) {
        const p = r.points;
        const chg = (i) => p[i - 1].close > 0
          ? Math.abs(p[i].close - p[i - 1].close) / p[i - 1].close : 0;
        let pre = 0;
        for (let i = p.length - 2; i > p.length - 7 && i > 0; i--) pre = Math.max(pre, chg(i));
        if (chg(p.length - 1) > 0.02 && pre < 0.005) p.pop();
        for (let i = 1; i < p.length - 1; i++) {
          const a = p[i].close - p[i - 1].close, b = p[i + 1].close - p[i].close;
          if (a * b < 0 && p[i - 1].close > 0 && p[i].close > 0 &&
              Math.abs(a) / p[i - 1].close > 0.02 &&
              Math.abs(b) / p[i].close > 0.02) {
            p[i].close = (p[i - 1].close + p[i + 1].close) / 2;
            if (!(p[i].high >= p[i].close)) p[i].high = p[i].close;
            if (!(p[i].low <= p[i].close)) p[i].low = p[i].close;
          }
        }
      }
    } catch (e) { /* 清洗失败不影响出图 */ }
    /* v310【同源校准硬规则】分时数组加载完且非空时，用尾点价对齐顶部快照，
     * 消除「顶部价来自 A 源、分时尾点来自 B 源」拉出的 90° 竖线（美债历史问题）。
     * v354：美债/外汇接回东财第一优先后，本段**必须保留**（用户明确要求）——
     * 东财分时经 intradayRaw 返回后照样走到这里，报价缓存 q:key 也是东财价，
     * 两边同源，尾点对齐后不会出现 90° 竖线。 */
    /* v814【延展分段序列严禁反写】含 seg 分段（v791 reg+pre/post/夜盘拼接）或
     * nightOnly 纯夜盘的序列，尾点是夜盘/盘前/盘后**实时价**而非常规收盘价——
     * 用它反写 q.price 会把报价缓存里的腾讯常规收盘覆盖成夜盘尾点，进而污染
     * cnbcUsMinutes v813 fallbackRegClose（第一优先读 q.price）→ 夜盘涨跌幅
     * 基准=夜盘现价本身 → 列表黄行恒 +0.00%（v813 12-21 真机三截图实锤，
     * 无头复现：TSM base 355.06→362、pct 1.95→0）。v789 跨交易日防御闸已有
     * 「严格排除含 seg 分段」的同款白名单思路，此处对齐同一判定。 */
    try {
      const _v814HasSeg = (r && r.points && r.points.length)
        ? r.points.some(function (p) { return p && p.seg; }) : false;
      const _v814Skip = _v814HasSeg || (r && r.nightOnly === true);
      if (r && !r.failed && r.points && r.points.length && !_v814Skip) {
        const last = r.points[r.points.length - 1];
        const hit = cache.get('q:' + key);
        if (last && last.close > 0 && hit && hit.d && hit.d.price > 0 && hit.d.price !== last.close) {
          const q = hit.d;
          cache.set('q:' + key, { t: Date.now(), d: Object.assign({}, q, {
            price: last.close,
            chg: q.prev ? last.close - q.prev : q.chg,
            pct: q.prev ? (last.close - q.prev) / q.prev * 100 : q.pct,
            at: Date.now(), aligned: true
          }) });
        }
      }
    } catch (e) { /* 校准失败不影响出图 */ }
    /* v789【intraday 出口跨交易日防御闸·严格白名单防误杀】仅对「固定白盘且无 seg 分段」
     * 的品种检测：若序列仍跨多个交易日（某源漏裁）→ 按交易所时区只留最后一个交易日。
     * 严格排除：① rolling 品种（crypto/fx/rate/cmdty/vix/dxy/brent/glbfut/a50，跨午夜常态）；
     *           ② 含 seg 延展分段的品种（usstock reg+pre/post 拼接、韩股盘后等）。 */
    try {
      const _aOut = U.get(key);
      if (_aOut && r && !r.failed && !r.synthetic && r.points && r.points.length > 15) {
        const _typeOut = _aOut.sess || (U.GROUPS[_aOut.grp] && U.GROUPS[_aOut.grp].session) || 'cn';
        const _isRollOut = !!(w.Session && w.Session.isRolling && w.Session.isRolling(_typeOut));
        const _hasSegOut = r.points.some(p => p && p.seg);
        if (!_isRollOut && !_hasSegOut) {
          const _trimOut = trimToLatestSession(r.points, _aOut);
          if (_trimOut && _trimOut.length && _trimOut.length < r.points.length) {
            r = Object.assign({}, r, { points: _trimOut });
          }
        }
      }
    } catch (eOut) { /* 闸异常不拦正常出图 */ }
    /* v398：成功后写本地缓存，供下次实时全挂时兜底 */
    writeMinCache(key, r);
    return r;
  }

  // 分钟序列（供异动雷达计算窗口涨跌幅）
  async function minutes(key, limit) {
    const a = U.get(key);
    if (!a) throw new Error('unknown asset ' + key);
    /* VIX：CNBC 1 分钟线（CBOE 那条延 15 分钟，雷达算窗口涨幅会滞后） */
    if (a.rt === 'cnbc') {
      const r = await cnbcIntraday(a.cnbcSym || cnbcSym(key, a));
      if (!r.points.length) throw new Error('empty');
      return r.points;
    }
    /* v820【P0-1 数据源统一】美股指数（SPX/NDX/SOX/DJI）复用详情同链 intraday()：
     * v597 日期 stale 校验 + CNBC 兜底都在 intradayRaw；再加末根年龄闸拦「今天但截断」
     * （SPX 09:48 18 根）。不通过则直接回退 cnbcIdxIntraday，与详情/报价同源。 */
    if (a.grp === 'us' && a.kind === 'index') {
      let _pts = [];
      try {
        const d = await intraday(key);
        if (d && !d.failed && d.points && d.points.length >= 4) _pts = d.points;
      } catch (e) { _pts = []; }
      if (_pts.length >= 4 && !isStaleByAgePts(key, a, _pts)) {
        return _pts.map(p => ({ time: p.time, open: p.open, high: p.high, low: p.low, close: p.close, volume: p.volume || 0 }));
      }
      if (CNBC_IDX[key]) {
        try {
          const c = await cnbcIdxIntraday(CNBC_IDX[key]);
          if (c && c.points && c.points.length >= 4) {
            return c.points.map(p => ({ time: p.time, open: p.open, high: p.high, low: p.low, close: p.close, volume: p.volume || 0 }));
          }
        } catch (eC) { /* CNBC 也不通 → 下方兜底 */ }
      }
      if (_pts.length >= 4) {
        return _pts.map(p => ({ time: p.time, open: p.open, high: p.high, low: p.low, close: p.close, volume: p.volume || 0 }));
      }
      throw new Error('empty');
    }
    /* 外盘商品：异动雷达算窗口涨跌幅也要用实时序列，不能拿东财延 10 分钟的。
     * v820：NG 主力符号换月/失效时 sinaFut 可能空，不能直接 throw（否则整格 offline），
     * 空则继续走下方东财→intraday 兜底。 */
    if (a.rt === 'tx') {
      try {
        const r = await sinaFutAuto(key, a);
        if (r && r.points && r.points.length) {
          /* v855：把分时昨收挂到数组上，供异动「跨源日涨跌一致性闸」取分钟线 preClose */
          r.points.preClose = r.preClose || 0;
          return r.points;
        }
      } catch (eTx) { /* 落下方兜底链 */ }
    }
    if (a.src === 'cboe') {
      // 只给当日盘中分钟。收盘后条数停在 390，跨日会归零 ——
      // 这时返回空，scan 侧按「无数据」处理，不拿昨天的走势冒充今天。
      return await cboeMinutes();
    }
    if (a.src === 'yahoo') {
      // range=1d 在非美股时段会返回 0 根（Yahoo 只给当日盘中），
      // 必须用 5d 才有足够 bar 计算 30 分钟窗口。
      let y = await yahooBars(a.sym, '5m', '5d');
      if (!y.points.length) y = await yahooBars(a.sym, '1m', '5d');
      if (!y.points.length) throw new Error('empty');
      return y.points;
    }
    if (a.src === 'binance') return bnKline(a.sym, '1m', limit || 40);
    /* v284：emKline 现在「空包即抛错」，这里要接住，否则没有 1 分钟线的品种
     * （美元指数等）会直接失败，连下面用分时序列兜底的机会都没有。 */
    let bars = [];
    let _fallbackBars = [];
    try { bars = await emKline(a.secid, 1, limit || 40); } catch (e) { bars = []; }
    /* v820：东财 1m K 线「只给旧场/截断」也要拦（isStaleByAgePts）：不新鲜时不直接
     * 返回，继续走 emTrend/intraday 实时链；最终全陈旧才作兜底返回（anomaly 标 dataStale）。 */
    if (bars.length >= 5) {
      if (!isStaleByAgePts(key, a, bars)) return bars;
      _fallbackBars = bars;
    }
    // 部分品种（美元指数等）没有 1 分钟 K 线，用分时序列合成
    try {
      const r = await emTrend(a.secid, 1);
      if (r.points.length) {
        const mapped = r.points.map(p => ({ time: p.time, open: p.open, high: p.high, low: p.low, close: p.close, volume: 0 }));
        if (!isStaleByAgePts(key, a, mapped)) return mapped;
        if (!_fallbackBars.length) _fallbackBars = mapped;
      }
    } catch (eEm) { /* 东财断（IP 被限）→ 落多源兜底 */ }
    /* v381【分钟线多源兜底·用户实测矩阵 0 品种】东财被限时 minutes() 对全部
     * 白名单品种（A股/港股/美股）直接 throw → 异动矩阵全空、异动播报失效。
     * 复用 intraday 多源链（腾讯→同花顺→新浪→CNBC）构造分钟 bars ——
     * 与行情/分时同源同链；scan 每 20s 直调本函数，无长缓存，实时性不变。 */
    try {
      const d = await intraday(key);
      const pts = (d && d.points) || [];
      if (pts.length >= 5) {
        const mapped = pts.map(p => ({ time: p.time, open: p.open, high: p.high, low: p.low, close: p.close, volume: p.volume || 0 }));
        if (!isStaleByAgePts(key, a, mapped)) return mapped;
        if (!_fallbackBars.length) _fallbackBars = mapped;
      }
    } catch (e2) { /* 多源也全挂 → 如实失败 */ }
    if (_fallbackBars.length >= 5) return _fallbackBars;
    throw new Error('empty');
  }

  /** 读批量报价的内存快照（不触发新请求）。
   *  异动扫描要算「当日涨跌」，必须用昨收 —— 用当日开盘价会严重失真：
   *  VIX 昨收 20.83、今开 17.77，拿开盘算只跌 1.2%，实际跌 15.7%。 */
  function cachedQuote(key) {
    const hit = cache.get('q:' + key);
    return hit ? hit.d : null;
  }

  /* v563【修美债5Y「全天 -34.23%」】收益率品种的昨收必须落在合理区间：
   * US5Y 正常在 3~6，若 cachedQuote.prev 给到 7.192（陈旧/串品种/单位错），
   * (4.730-7.192)/7.192 = -34.2%，与头部真实 +0.57% 直接打架，
   * 且会被异动矩阵当成「当日异动 -34%」上报。
   * 口径：昨收与当前价的偏离超过 ±20%（收益率品种日内极少如此）即判脏，
   * 回退给调用方自己算的前一日收盘。非收益率品种不拦（涨跌停可超 20%）。 */
  function sanePrev(key, prev, last) {
    if (!(prev > 0) || !(last > 0)) return 0;
    const a = U.get(key);
    if (a && a.kind === 'yield') {
      const dev = Math.abs(prev - last) / last;
      if (dev > 0.20) return 0;      // 脏值：让调用方回退分时前一日收盘
    }
    return prev;
  }

  // 单品种报价（走批量接口，保证与行情页同一口径）
  async function quote(key) {
    const hit = cache.get('q:' + key);
    if (hit && Date.now() - hit.t < 20000) return hit.d;
    const o = await batchQuote([key]);
    if (o[key]) return o[key];
    const r = await intraday(key);
    if (r.failed || !r.points.length) throw new Error(r.error || 'no quote');
    const last = r.points[r.points.length - 1];
    const prev = r.preClose || (r.points[0] && r.points[0].close);
    const price = last ? last.close : null;
    return { price, prev, chg: price && prev ? price - prev : 0, pct: prev ? (price - prev) / prev * 100 : 0, synthetic: r.synthetic, at: Date.now() };
  }

  // 币安返回真实 UTC 时间戳；图表按「北京时区分量当作 UTC」渲染，故整体平移 +8h
  function shift(pts, s) {
    return pts.map(p => ({ time: p.time + s, open: p.open, high: p.high, low: p.low, close: p.close, volume: p.volume }));
  }

  function dedupe(pts) {    const seen = new Set();
    const out = [];
    for (const p of pts) {
      if (!p.time || seen.has(p.time)) continue;
      seen.add(p.time);
      out.push(p);
    }
    out.sort((x, y) => x.time - y.time);
    return out;
  }

  function tradingViewURL(key) {
    const a = U.get(key);
    if (!a || !a.tv) return 'https://www.tradingview.com/';
    return 'https://www.tradingview.com/chart/?symbol=' + encodeURIComponent(a.tv);
  }

  /* ---------------- 真实快讯接入 ---------------- */
  /* v453：恢复 H5 原本的 10 源直连抓源（用户正常访问就是要实时抓源）。
   * v452 误把前端改成"纯读KV不抓源"，且把云端组合src当成独立源导致源状态显示18 —— 已撤回。
   * 云端 KV 池继续在 Worker 侧无人值守抓取+LLM分级，前端仍通过 news-live-client 的
   * overlay 并发拉取 /__news 给抓到的快讯贴 AI 角标（两条链路并存，互不干扰）。 */
  async function news(force, onProgress, onLate) {
    /* v782：删除已失效的 /api/news 后端聚合分支。server.py do_GET 从未实现
     * /api/news 路由（只处理 /__proxy /__trump /__tr），此处每次 fetch 都 404
     * 后落回直连，纯增一轮失败延迟。现直接走 LiveNews.collect 浏览器直连 10 源。 */
    if (w.LiveNews) {
      try {
        const res = await w.LiveNews.collect(force, null, false, onProgress, onLate);
        if (res && res.stats) {
          res.stats.direct = true;
          if (res.items && res.items.length) return res;
          return { items: [], stats: res.stats, empty: true };
        }
      } catch (e) { /* 聚合层整体抛错 */ }
    }
    return null;
  }

  /* v101：应用内下拉刷新专用。
   * 与 news() 的区别：不重载页面、不重建 9 个源的连接，只跳过 25 秒 TTL
   * 立刻跑一次正常轮询；LiveNews.collect(soft) 会顺带对上一轮失败的源
   * 清掉代理失败缓存强制重试，已连通的源保持原状态。 */
  async function newsSoft(onProgress, onLate) {
    if (!w.LiveNews || typeof w.LiveNews.collect !== 'function') return null;
    try {
      /* v412b：onLate = 慢源超时后迟到补入的回调（增量合并，不阻塞首屏） */
      const res = await w.LiveNews.collect(false, 0, true, onProgress, onLate);
      if (res && res.stats) {
        return {
          items: res.items || [], stats: res.stats,
          empty: !res.items || !res.items.length, soft: true
        };
      }
    } catch (e) { /* 拉不到就维持现状，25 秒自动轮询会接上 */ }
    return null;
  }

  async function flash(limit) {
    try {
      const r = await fetch('/api/flash?limit=' + (limit || 80), { cache: 'no-store' });
      if (!r.ok) return null;
      const d = await r.json();
      if (!d || !Array.isArray(d.items)) return null;
      return d.items;
    } catch (e) { return null; }
  }

  /* ---------------- 启动自检 ----------------
   * 设置页的「在线/异常/待连接」以前经常一直停在「待连接」——
   * 因为链上价只有在休市且配了 hl 时才会被调用，从来没人探过。
   * 这里在启动后主动打一遍四个通道，状态立刻是真实值。 */
  async function probeSources() {
    const r = {};
    // 东财批量快照（push2）
    try {
      await getJSON(`${EM_LIST}?fltt=2&secids=1.000001&fields=f2,f3,f4,f12,f13,f14&ut=${EM_UT}&_=` + Date.now(), 0, 'em');
      r.em = 'ok';
    } catch (e) { r.em = 'fail'; }
    /* v284：历史接口（分时/K线，push2his）必须单独探。
     * 以前只探批量报价，于是「东财行情 · 在线」一直亮着，而分时全站挂掉没人知道。 */
    try {
      const d = await emHistJSON(`${EM_TREND_PATH}?secid=1.000001&fields1=f1,f2&fields2=f51,f52&ndays=1`, 0);
      r.emHis = ((d && d.data && d.data.trends) || []).length ? 'ok' : 'fail';
    } catch (e) { r.emHis = 'fail'; }
    // 币安（含备选）
    try {
      await bnJSON('/ticker/24hr?symbols=' + encodeURIComponent('["BTCUSDT"]'));
      r.binance = 'ok';
    } catch (e) {
      try { r.binance = (await altTickers(['BTCUSDT'])).length ? 'ok' : 'fail'; }
      catch (e2) { r.binance = 'fail'; }
    }
    // 链上：DexScreener 池子价
    try {
      const d = await getJSON(DEX_BASE + '/search?q=WBTC', 60000, 'dex');
      r.dex = (d && d.pairs && d.pairs.length) ? 'ok' : 'fail';
    } catch (e) { r.dex = 'fail'; }
    // 链上：Hyperliquid RWA 永续（暗盘价）
    try {
      const m = await hlMids();
      r.hl = Object.keys(m || {}).length ? 'ok' : 'fail';
    } catch (e) { r.hl = 'fail'; }
    // VIX：CBOE 官方
    try {
      await cboeQuote();
      r.cboe = 'ok';
    } catch (e) { r.cboe = 'fail'; }
    return r;
  }

  /* v358【VIX 预热】翻台账核实：v274 用的就是**同一个** CNBC .VIX 实时源
   * （v227 起引入，CORS 全开、realTime:true），当时「秒级」是上游响应快。
   * 现在上游首次冷启动约 10s + 空包重试，才显得慢，并没有另一个更快的源。
   * 所以不换源、不降级 CNBC，只在启动后后台把报价与 1D 分钟线取好塞进
   * cnbcCache；用户点进 VIX 详情直接命中缓存，体感回到秒开。
   * 两个请求并发、异常全吞：预热失败不影响任何页面，也不动数据源优先级。 */
  let _warmVixAt = 0;
  async function warmVix() {
    if (Date.now() - _warmVixAt < 30000) return;
    _warmVixAt = Date.now();
    const sym = '.VIX';
    try {
      await Promise.all([
        cnbcQuoteOne(sym).catch(() => null),
        cnbcIntraday(sym).catch(() => null),
        cnbcDaily(sym).catch(() => null)      // v359：日K 也预热，切到 K 线页秒出
      ]);
    } catch (e) { /* 预热永远不抛 */ }
  }

  w.API = {
    /* v791：纯函数单测钩子（无网络/无副作用） */
    lastUsRegCloseTs, hlRefClose, dexRefClose,
    _test: { cnbcUsSegments: cnbcUsSegments, pickDayBars: pickDayBars, staleAllowMs: staleAllowMs, cnbcDailySym: cnbcDailySym, isStaleByAgePts: isStaleByAgePts },
    candles, intraday, minutes, quote, batchQuote, dexQuote, extQuote, extQuotes, hlQuote, hlMids, jpPtsQuote, krNaverMinutes,
    warmVix, cnbcDaily, cnbcIntraday,
    status, tradingViewURL, tMin, tDay, emQuiet: EM_QUIET, bgBegin, bgEnd, isBg,
    thsMinute, thsDaily, thsSymbolOf,
    /* v379：手动重置东财历史接口熔断冷却（刷新页面内存态也会自然清零） */
    emHistReset() { status.emHistFails = 0; status.emHistCool = 0; status.emHis = 'unknown'; }, flash, news, newsSoft, optionChain, usOptionChain, cboeOptionChain, sinaOptionChain, sinaOptionMin,
    probeSources, altTickers, bnJSON, cboeQuote, cboeMinutes, cboeDaily,
    cachedQuote,
    /* 【v734 缩略图秒开】只读、零网络：返回**已通过校验**的上一场次完整分时缓存
     * （readMinCache 内含 0.6 完整度闸 + v733 minPtsSane 内容闸）。盘中直接 null，
     * 与 intraday 同口径（盘中绝不发缓存）。缩略图首屏用它即时上屏，网络刷新照旧
     * 在后台进行——解决「打开全是黑占位、等很久才有图」。 */
    peekIntraday(key) {
      try {
        if (!w.Session) return null;
        const ph = ((w.Session.state(key) || {}).phase) || '';
        if (ph === 'regular' || ph === 'reg') return null;
        return readMinCache(key);
      } catch (e) { return null; }
    },
    /* v286：行情可信白名单与校验器（供回归测试 / 外部校验复用） */
    REAL_SOURCES, trusted, finalize,
    /* v752【P1c】导出 writeMinCache：缩略图链成功后写入分时缓存，打通缩略图↔详情。 */
    writeMinCache
  };
})(window);
