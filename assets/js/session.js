/* ============================================================
 * session.js — 各市场交易时段判定
 * 用途：行情页标注「交易中 / 盘前 / 盘后 / 休市」，
 *      非交易时段改用链上价或延展时段价（见 api.js 的 alt）。
 * 说明：只做工作日 + 时段判断，不含各国节假日（节假日会显示为「休市·无成交」，
 *      价格停留在最后收盘价，不会伪造成实时）。
 * ============================================================ */
(function (w) {
  'use strict';

  const TZ = {
    cn: 'Asia/Shanghai',
    hk: 'Asia/Hong_Kong',
    jp: 'Asia/Tokyo',
    kr: 'Asia/Seoul',
    tw: 'Asia/Taipei',
    us: 'America/New_York'
  };

  // 取某时区的日期分量（避免依赖用户本机时区）
  const fmtCache = {};
  /* v785 P1-5：zoned 同分钟缓存——formatToParts(Intl) 是高频重活（每品种每轮 judge/
   * fillRatio/state 都调），同一分钟内同 tz 结果恒定，缓存 O(1) 命中。 */
  const zonedCache = new Map();
  function zoned(tz, date) {
    let f = fmtCache[tz];
    if (!f) {
      f = fmtCache[tz] = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hour12: false,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', weekday: 'short'
      });
    }
    const _ck = tz + '|' + Math.floor(date.getTime() / 60000);
    const _hit = zonedCache.get(_ck);
    if (_hit) return _hit;
    const o = {};
    f.formatToParts(date).forEach(p => { o[p.type] = p.value; });
    const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday);
    let hh = parseInt(o.hour, 10);
    if (hh === 24) hh = 0;
    const out = {
      y: +o.year, m: +o.month, d: +o.day, wd: wd,
      hh: hh, mm: +o.minute,
      mins: hh * 60 + +o.minute
    };
    if (zonedCache.size >= 5000) { const _k0 = zonedCache.keys().next().value; if (_k0 !== undefined) zonedCache.delete(_k0); }
    zonedCache.set(_ck, out);
    return out;
  }

  const inR = (m, a, b) => m >= a && m < b;

  /* v604【美股节假日表·实时信号失败兜底】NYSE 官方休市日（2026-2028，来源
   * nyse.com/markets/hours-calendars，2026-11-26 核对）。用途：实时行情信号
   * （Nasdaq timeAsOf / 分时末点日期，见 api.js）拉取失败时，仍能把感恩节 /
   * 圣诞等休市日判为 closed，避免把「行情停在昨天」误当成今天盘前/盘后。
   * 格式 `YYYY-MM-DD`（美东当地日期）。只列**全天休市**；感恩节次日/圣诞前夜
   * 是 13:00 提前收盘、仍交易，不列入。 */
  const US_HOLIDAYS = new Set([
    // 2026
    '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25',
    '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
    // 2027
    '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31',
    '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
    // 2028
    '2028-01-17', '2028-02-21', '2028-04-14', '2028-05-29', '2028-06-19',
    '2028-07-04', '2028-09-04', '2028-11-23', '2028-12-25'
  ]);
  function _usHoliday(z) {
    return US_HOLIDAYS.has(z.y + '-' + String(z.m).padStart(2, '0') + '-' + String(z.d).padStart(2, '0'));
  }

  /* session 定义
   * weekdays: [1..5]；segs: 常规时段；pre/post: 延展时段
   * 时段用交易所当地时间的分钟数表示
   */
  const SESSIONS = {
    cn: {
      tz: TZ.cn, weekdays: [1, 2, 3, 4, 5],
      segs: [[570, 690], [780, 900]],       // 09:30-11:30 / 13:00-15:00
      name: 'A股'
    },
    hk: {
      tz: TZ.hk, weekdays: [1, 2, 3, 4, 5],
      segs: [[570, 720], [780, 960]],       // 09:30-12:00 / 13:00-16:00
      name: '港股'
    },
    apac: {
      // 日经 / KOSPI 取并集（08:00-14:30 北京时间），只要有一家开市就算「亚太交易中」
      tz: TZ.jp, weekdays: [1, 2, 3, 4, 5],
      segs: [[540, 690], [750, 900]],
      name: '亚太'
    },
    kr: {
      /* v342：KRX 官方常规时段 09:00–15:30 KST（2016-08-01 由 15:00 延长
       * 30 分钟，收盘集合竞价 15:20–15:30），北京时间 08:00–14:30。
       * v341 误把 Yahoo 5m 序列末尾（只到 15:00 KST / 北京 14:00）当成官方
       * 收盘，把 segs 砍到 900 —— 那是**数据源缺尾 30 分钟**，不是收盘时间。
       * 现恢复官方时段；srcEnd 仅标记数据源末尾，供 _minBars 铺满曲线用，
       * 不参与开收盘角标计算。盘后按 KRX 2026-09 新规 16:00–20:00 KST。 */
      tz: TZ.kr, weekdays: [1, 2, 3, 4, 5],
      segs: [[540, 930]],
      srcEnd: 900,
      pre: [510, 540], post: [960, 1200],
      preHint: '盘前时段 08:30–09:00 KST',
      postHint: '盘后时段 16:00–20:00 KST',
      name: '韩股'
    },
    jp: {
      // 东京证交所：09:00-11:30 / 12:30-15:30（东京时间）
      tz: TZ.jp, weekdays: [1, 2, 3, 4, 5],
      segs: [[540, 690], [750, 930]],
      name: '日股'
    },
    tw: {
      // 台湾证交所：09:00-13:30（台北时间，与北京同区）
      // v146：补盘后固定交易 14:00–14:30（台北时间）。台股没有独立盘前集合竞价，
      // 所以只加 post，不加 pre。
      tz: TZ.tw, weekdays: [1, 2, 3, 4, 5],
      segs: [[540, 810]],
      pre: [510, 540], post: [810, 870],
      preHint: '盘前时段 08:30–09:00 台北',
      postHint: '盘后时段 13:30–14:30 台北',
      name: '台股'
    },
    us: {
      tz: TZ.us, weekdays: [1, 2, 3, 4, 5],
      segs: [[570, 960]],                   // 09:30-16:00 ET
      pre: [240, 570], post: [960, 1200],   // 04:00-09:30 / 16:00-20:00 ET
      name: '美股'
    },
    rate: {
      /* v237：旧定义按「现货 08:00-17:00 ET」判，北京白天整段被误标休市，
       * 可数据源（东财）给的是近 23 小时滚动窗口（fullMinutes('rate')=1380），
       * 分时线仍在走却写「休市」。改成跟外汇一样的 24×5 电子盘口径。
       * v784：补 openMin=1080（美东 18:00）——CNBC 23h 现券场次跨零点，
       * elapsed 不能按自然日 00:00 起算（否则北京 13:00 进度归零/裁剪失效）；
       * segs 同步改 23h（17:00-18:00 ET 维护 1h），使 total=1380 与 ROLL 一致。 */
      tz: TZ.us, weekdays: [0, 1, 2, 3, 4, 5], weekly: true,
      segs: [[0, 1020], [1080, 1440]],       // 00:00-17:00 / 18:00-24:00，休市 1020-1080
      openMin: 1080,                          // v784：场次开盘 18:00 ET（跨零点）
      name: '美债'
    },
    fx: {
      // 外汇 24×5：周五 17:00 ET 收，周日晚 17:00 开
      /* v784：补 openMin=1020（美东 17:00）——外汇场次跨零点（17:00→次日17:00），
       * elapsed 以场次开盘为起点，避免北京 13:00（美东 00:00）进度归零。 */
      tz: TZ.us, weekdays: [0, 1, 2, 3, 4, 5], weekly: true,
      segs: [[0, 1440]],
      openMin: 1020,                          // v784：场次开盘 17:00 ET（跨零点）
      name: '外汇'
    },
    cmdty: {
      // CME Globex：周日 18:00 – 周五 17:00 ET，每日 17:00-18:00 结算暂停
      tz: TZ.us, weekdays: [0, 1, 2, 3, 4, 5], cme: true,
      segs: [[0, 1020], [1080, 1440]],
      openMin: 1080,                          // v783：场次开盘 18:00 ET（跨零点）
      name: '商品'
    },
    vix: {
      /* v782：VIX 现货 ^VIX（CBOE 现货指数）真实计算时段：
       * 工作日 03:15–09:25 ET(GTH) + 09:30–16:15 ET(RTH)，16:15–次日03:15 ET 休市。
       * 旧 vix24 把「周日 20:15 开 GTH + 每日 20:15-24:00 又 GTH」都当交易中，
       * 现货 ^VIX 实际 16:15 后即休市，导致夜间被误标「交易中」。
       * 改为 weekdays+segs 精确时段；minSpan=780 仍由 universe.js 品种字段给出。 */
      tz: TZ.us, weekdays: [1, 2, 3, 4, 5],
      segs: [[195, 565], [570, 975]],       // 03:15-09:25 / 09:30-16:15
      name: 'VIX恐慌指数'
    },
    dxy: {
      /* v782：ICE 美元指数（DXY）。周日 18:00 ET 开 → 周五 17:00 ET 收，
       * 每日 17:00–20:00 ET 维护休市（21h），不混用纯外汇 24×5。 */
      tz: TZ.us, weekdays: [0, 1, 2, 3, 4, 5], cme: true,
      segs: [[0, 1020], [1200, 1440]],      // 00:00-17:00 / 20:00-24:00，休市 1020-1200
      openMin: 1200,                        // v783：场次开盘 20:00 ET（跨零点）
      maintHint: '每日 17:00–20:00 ET 维护休市',
      name: '美元指数'
    },
    brent: {
      /* v782：ICE 布伦特原油。周日 18:00 ET 开 → 周五 17:00 ET 收，
       * 每日 18:00–20:00 ET 维护休市（22h），不混用 CME 的 17:00-18:00 结算暂停。 */
      tz: TZ.us, weekdays: [0, 1, 2, 3, 4, 5], cme: true,
      segs: [[0, 1080], [1200, 1440]],      // 00:00-18:00 / 20:00-24:00，休市 1080-1200
      openMin: 1200,                        // v783：场次开盘 20:00 ET（跨零点）
      maintHint: '每日 18:00–20:00 ET 维护休市',
      name: '布伦特原油'
    },
    a50: {
      /* v782：SGX 富时中国A50 期货（北京时间）：09:00–16:30 + 16:45–次日05:15，
       * 05:15–09:00 休市（跨日，独立于 CME）。用 sgx 标志走跨日判定。
       * v783：segs 补上跨日段 [0,315]，openMin=540（09:00 场次开盘），
       * 进度按「昨日 09:00 → 今日 05:15」一整个场次算，跨零点不归零。 */
      tz: TZ.cn, weekdays: [1, 2, 3, 4, 5], sgx: true,
      segs: [[0, 315], [540, 990], [1005, 1440]],   // 00:00-05:15 / 09:00-16:30 / 16:45-24:00
      openMin: 540,                        // v783：场次开盘 09:00 BJT（跨零点）
      name: '富时A50'
    },
    bondfut: {
      /* v782：中金所国债期货（TL/T/TF/TS）。09:30–11:30 / 13:00–15:15（255min），
       * 比 A股 cn 多尾盘 15 分钟，避免 15:00–15:15 被提前判收盘。 */
      tz: TZ.cn, weekdays: [1, 2, 3, 4, 5],
      segs: [[570, 690], [780, 915]],       // 09:30-11:30 / 13:00-15:15
      name: '国债期货'
    },
    crypto: { tz: TZ.cn, always: true, name: '加密' }
  };

  function judge(type, now) {
    const cfg = SESSIONS[type];
    if (!cfg) return { open: false, phase: 'closed', label: '休市', hint: '' };
    if (cfg.always) return { open: true, phase: 'regular', label: '7×24', hint: '连续交易' };

    const z = zoned(cfg.tz, now);
    const wd = z.wd, m = z.mins;

    /* v604【美股休市判定：实时行情信号优先 + 节假日表兜底】
     * ① 实时信号（Nasdaq timeAsOf，api.js 注入）：若今天美东日期有信号且 trading=false
     *    → 行情自己证明今天没交易（如感恩节停牌、数据停在昨天）→ 直接休市。
     *    这是「跟实时行情走、无需人工维护」的主判据。
     * ② 节假日表：信号缺失/过期时兜底，防把休市日误标盘前。
     * 外汇/美债/加密/商品是 24×5 或独立日历，不在 NYSE 全天休市表内，跳过。 */
    /* v605【美债误伤修复】美债(rate)是 24×5 电子盘、感恩节照常交易，不属于
     * NYSE 全天休市品种——v604 误把 rate 纳入节假日表致其沉底、标"休市"。
     * 只保留 us(美股现货/盘前盘后) 与 vix(CBOE 现货指数，与 NYSE 同节假日)。 */
    const _nyseCal = (type === 'us' || type === 'vix');
    if (_nyseCal) {
      const live = _usLiveToday(z);
      if (live && !live.trading) {
        return { open: false, phase: 'closed', label: '休市', hint: '美股今日休市（实时行情确认）' };
      }
      if (_usHoliday(z)) {
        return { open: false, phase: 'closed', label: '休市', hint: '美股节假日休市' };
      }
    }

    // 加密/外汇/商品的周末规则
    if (cfg.weekly) {
      if (wd === 6) return { open: false, phase: 'closed', label: '休市', hint: '周末外汇休市' };
      if (wd === 0) {
        // 周日 17:00 ET 之后开盘
        if (m >= 1020) return { open: true, phase: 'regular', label: '交易中', hint: '' };
        return { open: false, phase: 'closed', label: '休市', hint: '周日晚 17:00 ET 开盘' };
      }
      /* 周五 17:00 ET 收盘 —— 漏了这条会把「北京时间周六上午」判成交易中，
       * 因为那时美东还是周五 22~23 点。用户看到的周六外汇「交易中」
       * 假象就是这么来的。 */
      if (wd === 5 && m >= 1020) {
        return { open: false, phase: 'closed', label: '休市', hint: '周五 17:00 ET 收盘，周日晚 17:00 重开' };
      }
      return { open: true, phase: 'regular', label: '交易中', hint: '' };
    }
    if (cfg.cme) {
      if (wd === 6) return { open: false, phase: 'closed', label: '休市', hint: '周末休市' };
      if (wd === 0) {
        if (m >= 1080) return { open: true, phase: 'regular', label: '夜盘', hint: '电子盘' };
        return { open: false, phase: 'closed', label: '休市', hint: '周日 18:00 ET 开盘' };
      }
      if (wd === 5 && m >= 1020) return { open: false, phase: 'closed', label: '休市', hint: '周五 17:00 ET 收盘' };
      const open = cfg.segs.some(([a, b]) => inR(m, a, b));
      return open
        ? { open: true, phase: 'regular', label: m >= 1080 || m < 360 ? '夜盘' : '交易中', hint: '' }
        : { open: false, phase: 'closed', label: '结算中', hint: cfg.maintHint || '每日 17:00–18:00 ET 暂停' };
    }
    /* v782：SGX 富时A50（北京时区跨日）。周一至周五 09:00–16:30 + 16:45–次日05:15，
     * 05:15–09:00 休市。跨日夜盘段（00:00–05:15）单独判，不落在 segs 常规判断。 */
    if (cfg.sgx) {
      if (cfg.weekdays.indexOf(wd) < 0) return { open: false, phase: 'closed', label: '休市', hint: '周末休市' };
      const open = inR(m, 540, 990) || inR(m, 1005, 1440) || inR(m, 0, 315);
      return open
        ? { open: true, phase: 'regular', label: m >= 1005 || m < 315 ? '夜盘' : '交易中', hint: '' }
        : { open: false, phase: 'closed', label: '休市', hint: '每日 05:15–09:00 北京时间休市' };
    }

    if (cfg.weekdays.indexOf(wd) < 0) {
      return { open: false, phase: 'closed', label: '休市', hint: '周末休市' };
    }
    if (cfg.segs.some(([a, b]) => inR(m, a, b))) {
      return { open: true, phase: 'regular', label: '交易中', hint: '' };
    }
    /* v771【午休半场】多段市场（A股 11:30–13:00 / 港股 12:00–13:00 / 日股 11:30–12:30）
     * 在「上午段结束 ~ 下午段开始」之间应判盘中午休，不是全天收盘 closed——
     * 旧逻辑落 closed → 详情/缩略图把上午曲线当「整场」铺满 100%（午休 11:52 实锤）。
     * dayEnded() 本就把午休当本场未结束，这里与之对齐。 */
    if (cfg.segs.length > 1) {
      for (let i = 0; i < cfg.segs.length - 1; i++) {
        const _endAm = cfg.segs[i][1], _startPm = cfg.segs[i + 1][0];
        if (m >= _endAm && m < _startPm) {
          return { open: false, phase: 'break', label: '午休', hint: '盘中午休，下午继续' };
        }
      }
    }
    if (cfg.pre && inR(m, cfg.pre[0], cfg.pre[1])) {
      return { open: false, phase: 'pre', label: '盘前', hint: '盘前时段 04:00–09:30 ET' };
    }
    if (cfg.post && inR(m, cfg.post[0], cfg.post[1])) {
      return { open: false, phase: 'post', label: '盘后', hint: '盘后时段 16:00–20:00 ET' };
    }
    return { open: false, phase: 'closed', label: '休市', hint: '' };
  }

  /* v616/v680【纳斯达克 23/5 隔夜交易 · 按品种解锁】
   * 只有 Nasdaq 官方分时里真实出现过夜盘成交点的品种才进入夜盘判定；
   * 其它品种（含指数、VIX、期权、海外期指、纽交所挂牌股）继续走原逻辑，
   * 保证 12-06 之前与不受新制度影响的品种逐字节不变。
   * 三层：候选时段表 → 全天空休市表 → 数据确认（20 分钟无成交 → 无成交）。
   * 对外 phase 仍是 'pre'（不新增第 5 个 phase），另带 night:true + label:'隔夜'。 */
  const US235_CAP_KEY = 'mm_us235_caps';
  const US235_OFF_KEY = 'mm_us235_off';
  let _us235Caps = new Set();
  const _us235Data = new Map();
  try {
    const _raw = localStorage.getItem(US235_CAP_KEY);
    if (_raw) {
      const _arr = JSON.parse(_raw);
      if (Array.isArray(_arr)) _us235Caps = new Set(_arr.filter(x => typeof x === 'string'));
    }
  } catch (e) { _us235Caps = new Set(); }
  function _us235Save() {
    try { localStorage.setItem(US235_CAP_KEY, JSON.stringify(Array.from(_us235Caps))); } catch (e) {}
  }
  function isUsNightCap(key) { return !!key && _us235Caps.has(key); }
  function markUsNightCap(key) {
    if (!key || _us235Caps.has(key)) return false;
    _us235Caps.add(key); _us235Save(); return true;
  }
  function noteUsNightData(key, etDate, etMins) {
    if (!key || !etDate) return;
    _us235Data.set(key, { day: String(etDate), mins: +etMins || 0, at: Date.now() });
  }
  function usNightCaps() { return Array.from(_us235Caps); }
  function usNightReset() {
    _us235Caps = new Set(); _us235Data.clear();
    try { localStorage.removeItem(US235_CAP_KEY); } catch (e) {}
  }
  function _us235Off() {
    try {
      const v = localStorage.getItem(US235_OFF_KEY);
      return v === 'true' || v === '1';
    } catch (e) { return false; }
  }
  /* 候选夜盘时段（美东分钟）：
   * 周日 21:00 起；周一至周四 21:00 起或次日 00:00–04:00；周五仅凌晨 00:00–04:00。
   * 周五 21:00 以后没有夜盘（交易周周五 20:00 结束），20:00–21:00 清算窗口也不在候选内。 */
  function _usNightCandidate(z) {
    const m = z.mins, wd = z.wd;
    if (wd === 0) return m >= 1260;
    if (wd >= 1 && wd <= 4) return m >= 1260 || m < 240;
    if (wd === 5) return m < 240;
    return false;
  }
  /* 末点距现在的分钟数；只认「今天」或「昨天且末点时刻大于当前时刻（跨午夜）」，
   * 其余（更早的日期）视为极旧，避免拿隔夜快照冒充夜盘。 */
  function _us235Age(z, d) {
    if (!d || !d.day) return 1e9;
    const today = z.y + '-' + String(z.m).padStart(2, '0') + '-' + String(z.d).padStart(2, '0');
    const yd = new Date(Date.UTC(z.y, z.m - 1, z.d) - 86400000);
    const yest = yd.getUTCFullYear() + '-' + String(yd.getUTCMonth() + 1).padStart(2, '0') + '-' + String(yd.getUTCDate()).padStart(2, '0');
    if (d.day === today) return z.mins - d.mins;
    if (d.day === yest && d.mins > z.mins) return z.mins + 1440 - d.mins;
    return 1e9;
  }
  function judgeUsNight(key, now) {
    if (_us235Off()) return judge('us', now);
    const z = zoned(TZ.us, now);
    if (!_usNightCandidate(z)) return judge('us', now);   // 非夜间：日间完全回到原逻辑
    if (z.mins < 240 && _usHoliday(z)) {
      return { open: false, phase: 'closed', label: '休市', hint: '美股节假日休市' };
    }
    const d = _us235Data.get(key);
    /* 只有最近 5 分钟成功取到过数据才下「无成交」结论；取不到数据时不下结论，
     * 仍按候选夜盘显示——避免把网络故障误判成休市。 */
    if (d && (Date.now() - d.at) <= 5 * 60000 && _us235Age(z, d) > 20) {
      return { open: false, phase: 'closed', label: '无成交', hint: '隔夜时段近 20 分钟无新成交' };
    }
    return { open: false, phase: 'pre', night: true, label: '隔夜', hint: '纳斯达克 23/5 隔夜时段 21:00–次日 04:00 ET' };
  }
  /* v680：当前是否处于美股隔夜候选时段（21:00–次日04:00 ET，周五仅凌晨）。
   * 供 app.js 在列表渲染前把美股个股/ETF 标记为「有隔夜能力」，
   * 避免用户没点开详情就看不到「美股隔夜」分组与逐行「隔夜」状态。 */
  function usNightWindowNow(now) {
    try { return _usNightCandidate(zoned(TZ.us, now || new Date())); } catch (e) { return false; }
  }

  // 给某个资产 key 判定
  /* v656【真·交易日结束】用户 12-04 口径：休市=一个交易日完整结束，
   * 不是中午休市。judge() 把午休(A股11:30-13:00/港股12:00-13:00)也标 phase='closed'，
   * 直接用 phase 判断会把午休当收盘 → 缓存优先画昨天、铺满，严重误导。
   * 本函数按交易所当地时刻与 segments 判定：
   *   · 开盘前(m < 第一段开盘) → 上一交易日已结束 → true
   *   · 最后一段收盘后(m >= 末段收盘) → 今日已结束 → true
   *   · 午休/盘中(两段之间 或 段内) → false（本场未结束，禁用缓存）
   *   · 周末/节假日 → true；24h 品种(always/weekly/cme)无「交易日结束」概念 → false
   * 分时详情(api.js)、缩略图(app.js)共用，确保两边一致。 */
  function dayEnded(key, now) {
    try {
      const U = w.UNIVERSE, a = U && U.get ? U.get(key) : null;
      if (!a) return false;
      const type = a.sess || (U.GROUPS[a.grp] && U.GROUPS[a.grp].session) || 'cn';
      const cfg = SESSIONS[type];
      if (!cfg || !cfg.segs || !cfg.tz || isRolling(type)) return false;
      const z = zoned(cfg.tz, now || new Date()), m = z.mins;
      if (cfg.weekdays && cfg.weekdays.indexOf(z.wd) < 0) return true;  // 周末
      const first = cfg.segs[0][0];
      const last = cfg.segs[cfg.segs.length - 1][1];
      if (m < first || m >= last) return true;   // 开盘前 / 收盘后
      return false;                             // 盘中或午休 → 本场未结束
    } catch (e) { return false; }
  }

  function state(key) { return stateWith(key, new Date()); }
  /* 测试入口：用指定时间判定（生产路径不用），便于 16 个时段用例 deterministic 验证。 */
  function stateAt(key, date) { return stateWith(key, date); }
  function stateWith(key, now) {
    const U = w.UNIVERSE;
    const a = U.get(key);
    if (!a) return { open: false, phase: 'closed', label: '--', hint: '' };
    /* v236【全品种修复】品种自带 sess 必须优先于「分组时段」。
     * apac 是日经+KOSPI 的**并集**（东京时区 09:00-11:30 / 12:30-15:00），
     * 而 HSI/HSTECH(hk)、KS11(kr)、TWII(tw) 虽然 grp=apac，各自时段完全不同：
     * 北京 10:46 港股正在交易，apac 却落在「东京午休」→ 详情页显示「亚太·休市」。
     * 行情列表的 sessionOf() 早就优先 a.sess，只有直接调 state() 的
     * 详情页 / 选股表 / 异动雷达漏了 —— 在这里统一修，所有入口一起好。 */
    const type = a.sess || (U.GROUPS[a.grp] && U.GROUPS[a.grp].session) || 'cn';
    /* v616：只有「美股个股/ETF + 已确认有夜盘」的品种走夜盘判定，其余完全不变 */
    if (type === 'us' && a.grp === 'usstock' && isUsNightCap(key)) return judgeUsNight(key, now);
    return judge(type, now);
  }

  /* v237【全品种修复·第二层】时段表的「并集」不能代表组内每个品种。
   * apac 是日经 09:00-11:30 / 12:30-15:00（东京）的并集，但同组的
   * 港股(hk) / 韩股(kr) / 台股(tw) 时段完全不同：北京 10:46 港股在交易，
   * judge('apac') 却落在东京午休 → 整个「亚太」组被判休市、沉到列表底部。
   * 这里给分组排序/顶部提示用：组内任一品种在交易，这个时段就算活跃。 */
  function sessionLive(sk) {
    const j = judge(sk, new Date());
    if (j.open) return true;
    if (j.phase === 'pre' || j.phase === 'post') return true;
    const U = w.UNIVERSE;
    if (!U || !U.keys) return false;
    const grps = Object.keys(U.GROUPS).filter(g => U.GROUPS[g].session === sk);
    if (!grps.length) return false;
    /* v807：品种自带 sess 若只是「独立时段覆盖」（如 glbfut 里的 A50→a50、
     * energy 里的 BRENT→brent、fx 里的 DXY→dxy、us 里的 VIX→vix），它们并不
     * 属于任何 GROUPS 的 session，不能代表父分组时段活跃；只有并集分组
     * （apac 里的 hk/kr/jp/tw，本身就是别的分组的 session）才继续计入。
     * 否则周日 CME 休市时 A50 夜盘仍开 → cmdty 被误判 live（rank 4），
     * 休市的「原油·金属」会排在 7×24「加密货币」前面。 */
    const groupSess = new Set(Object.keys(U.GROUPS).map(g => U.GROUPS[g].session).filter(Boolean));
    let hit = false;
    U.keys().forEach(k => {
      if (hit) return;
      const a = U.get(k);
      if (!a || grps.indexOf(a.grp) < 0) return;
      if (a.sess && a.sess !== sk && !groupSess.has(a.sess)) return;
      const s = state(k);
      if (s.open || s.phase === 'pre' || s.phase === 'post') hit = true;
    });
    return hit;
  }

  /* v616【提前收盘自适应 · 按数据判断本场是否已走完】适用所有有固定场次的品种。
   * 不依赖任何「提前收盘日」表，只看两件事：
   *   ① 盘中（regular）：末点距现在 ≥35 分钟且末点是当地今天 → 数据已停，按已收盘处理。
   *      阈值取 35 是因为已知最大的源延迟是 20 分钟（亚太指数 Yahoo 5m 尾点）。
   *   ② 非盘中（closed/post/pre）：末点的当地分钟比时段表收盘时刻早 30 分钟以上
   *      → 这一场被提前结束了（美股 13:00 提前收盘、港股台风等）。
   * 24 小时类（外汇/商品/美债/加密/VIX）没有固定场次，恒返回 false。
   * 分时图轴（charts.js）、列表缩略图（app.js）、活线续尾（charts.js / api.js）共用本判断。 */
  function overByData(key, lastTime, phase, now) {
    try {
      const U = w.UNIVERSE;
      const a = (U && U.get) ? U.get(key) : null;
      if (!a || !(lastTime > 0) || !phase) return false;
      const type = a.sess || (U.GROUPS[a.grp] && U.GROUPS[a.grp].session) || 'cn';
      /* v651【美股真实Unix时间戳不适用本判定】本函数的时间约定是
       * 「北京墙上时间装进UTC分量」，所以 tLast 要减 8h 还原真实时刻。
       * 但美股指数(Nasdaq/Yahoo)与美股个股给的是**真实 Unix 时间戳**
       * （实测 ^IXIC 1796308200 = 22:30 BJ 真实时刻），再减 8h 会把
       * 11:47 ET 当成 03:47 ET、stall [failed]误算成 8 小时 ≥35min
       * → 盘中全判「提前收盘」→ covered=true → 分时铺满。
       * 美股提前收盘由 Session.phase==='closed' + span 兜底，这里跳过。 */
      if (type === 'us') return false;
      const c = SESSIONS[type];
      if (!c || !c.segs || !c.segs.length || !c.tz || isRolling(type)) return false;
      const tNow = now || new Date();
      const zn = zoned(c.tz, tNow);
      /* 时间轴约定：北京墙上时间装进 UTC 分量，真实时刻 = time*1000 - 8h */
      const tLast = new Date(lastTime * 1000 - 8 * 3600e3);
      const zl = zoned(c.tz, tLast);
      if (phase === 'regular') {
        const sameDay = zl.y === zn.y && zl.m === zn.m && zl.d === zn.d;
        const stall = (tNow.getTime() - tLast.getTime()) / 60000;
        return sameDay && stall >= 35;
      }
      const schedClose = c.segs[c.segs.length - 1][1];
      return (schedClose - zl.mins) >= 30
        && (phase === 'closed' || phase === 'post' || phase === 'pre');
    } catch (e) { return false; }
  }

  /* v616：该时段当前是否有任一已解锁品种处于夜盘（供排序提示用） */
  function sessionNight(type) {
    if (!type) return false;
    const now = new Date();
    let hit = false;
    _us235Caps.forEach(k => {
      if (hit) return;
      const a = w.UNIVERSE && w.UNIVERSE.get ? w.UNIVERSE.get(k) : null;
      if (!a) return;
      const sk = a.sess || (w.UNIVERSE.GROUPS[a.grp] && w.UNIVERSE.GROUPS[a.grp].session) || 'cn';
      if (sk !== type) return;
      const st = stateWith(k, now);
      if (st && st.night) hit = true;
    });
    return hit;
  }

  // 交易所当地时间的可读字符串（用于详情页副标题）
  function localTime(type) {
    const cfg = SESSIONS[type];
    if (!cfg || cfg.always) return '7×24 全球连续交易';
    const z = zoned(cfg.tz, new Date());
    return cfg.name + '当地 ' + String(z.hh).padStart(2, '0') + ':' + String(z.mm).padStart(2, '0');
  }

  /* 一个交易日的「分钟数」——分时图/缩略图用它决定 X 轴要铺多宽。
   * 股票类直接从 SESSIONS.segs 累加（新加市场只要 grp 带 session 就自动正确，
   * 不用再维护一张硬编码表）；24 小时类（外汇/商品/美债）的数据源本身是
   * 「最近 N 小时滚动窗口」，按实测口径给固定值；crypto 是 7×24 连续交易，
   * 没有开盘收盘，返回 0 = 不补点（走满）。 */
  const ROLL = { fx: 1440, cmdty: 1380, rate: 1380, apac: 390 };
  function fullMinutes(type) {
    if (!type) return 0;
    if (ROLL[type]) return ROLL[type];
    const cfg = SESSIONS[type];
    if (cfg && cfg.segs && cfg.segs.length) {
      let m = 0;
      for (let i = 0; i < cfg.segs.length; i++) m += (cfg.segs[i][1] - cfg.segs[i][0]);
      return m;
    }
    return 0;
  }

  /* v782：rolling 品种统一判定——跨日 / 多时区 / 非单一白盘的品种。
   * 覆盖 crypto(7×24)、fx(24×5)、dxy(ICE 21h)、rate(CNBC 现券 23h)、
   * cmdty(CME 23h)、brent(ICE 22h)、vix(现货 ^VIX 03:15-16:15)、
   * glbfut(CME 23h)、a50(SGX 跨日)。
   * 用途：视觉宽度一律「按实际返回数据铺满」（缩略图 fillRatio=1.0、
   * 详情图 want=pts.length + fitContent），与盘态时钟（judge 的交易中/休市）
   * 彻底解耦——盘态用精确时段判「开休」，宽度不管时段恒铺满，免疫不同源
   * 切片起点与长度差异。股票固定白盘（cn/hk/kr/jp/tw/us/usstock/cffex/option）
   * 不在列，保留「走到哪画到哪」的进度留白逻辑不动。 */
  function isRolling(type) {
    if (!type) return false;
    if (type === 'crypto' || type === 'fx' || type === 'rate' || type === 'cmdty' ||
        type === 'vix' || type === 'dxy' || type === 'brent' || type === 'glbfut' ||
        type === 'a50') return true;
    const cfg = SESSIONS[type];
    return !!(cfg && (cfg.always || cfg.weekly || cfg.cme || cfg.sgx));
  }

  /* v604【美股实时交易日信号】由 api.js 在拿到 Nasdaq 官方 chart 后写入：
   * setUsTradingDay(etDateStr, trading)。etDateStr = 美东当地 'YYYY-MM-DD'，
   * trading = 该日是否真有交易（nqFresh：timeAsOf 是否等于今天美东日期）。
   * judge('us'/'vix') 只采纳「美东日期=今天」的信号，过期信号自动失效 →
   * 回退到节假日表 + 时间逻辑，绝不因拿不到实时信号就误判休市。 */
  let _usLive = null;
  function setUsTradingDay(etDateStr, trading) {
    if (!etDateStr) return;
    _usLive = { day: etDateStr, trading: !!trading, at: Date.now() };
  }
  function _usLiveToday(z) {
    if (!_usLive) return null;
    const key = z.y + '-' + String(z.m).padStart(2, '0') + '-' + String(z.d).padStart(2, '0');
    return (_usLive.day === key) ? _usLive : null;
  }

  /* ==================== v776【缩略图宽度·时间进度比例】====================
   * 废弃「点数/fullN/×3 兜底」宽度算法，改用「已交易时间 / 全天交易时间」。
   * 彻底免疫降采样(≤70点)、1m/5m 粒度差异、数据缺口——宽度只由时钟与时段表决定。
   *
   * 输入 type=session 类型、phase=state().phase、m=交易所当地分钟数、wd=星期。
   * 返回 fillRatio ∈ [0.02, 1.0]：缩略图曲线绘制在 [0, width*ratio]。
   *
   * 规则（用户口径）：
   *   · 24h/滚动类(crypto/always、fx/rate/weekly、cmdty/cme、vix/vix24、apac ROLL) → 1.0
   *   · 已收盘(closed) / 盘前盘后覆盖态(pre/post) → 1.0（展示上一完整场次）
   *   · 非24h 盘中(regular/reg) / 午休(break) → 累计已交易分钟 / 全天，午休冻结
   *   · 周末休市 → 1.0（显示上一交易日整场）
   */
  /* v782：rolling 判定统一改用 isRolling()（覆盖 crypto/fx/dxy/rate/cmdty/brent/
   * vix/glbfut/a50 + always/weekly/cme/sgx），替代旧的 FULL_RATIO_TYPES 硬编码表，
   * 与详情图 _minBars 共用同一口径，杜绝两处漂移。 */
  function getSessionFillRatio(type, phase, m, wd) {
    try {
      const cfg = SESSIONS[type];
      /* v783：只有 crypto(always=7×24 真连续无边界)恒铺满；其余全部走进度留白。
       * 旧 v782 的 `isRolling(type) → 1.0` 把 fx/rate/cmdty/vix/dxy/brent/glbfut/a50
       * 全当「滚动连续无条件铺满」，导致 VIX/外汇/美债/商品/贵金属盘中也被铺满
       * （用户 12-16 00:07 实锤：这些品种非 24h，应「走到哪画到哪」右侧留白）。 */
      if (!cfg || cfg.always) return 1.0;
      if (!cfg.segs || !cfg.segs.length) return 1.0;
      /* 收盘 / 盘前盘后覆盖态 / 周末 → 铺满（整场已结束，展示上一场） */
      if (phase === 'closed' || phase === 'pre' || phase === 'post') return 1.0;
      if (cfg.weekdays && wd != null && cfg.weekdays.indexOf(wd) < 0) return 1.0;
      /* 全天交易分钟（午休/维护窗口不计入） */
      let total = 0;
      for (let i = 0; i < cfg.segs.length; i++) total += cfg.segs[i][1] - cfg.segs[i][0];
      if (!(total > 0)) return 1.0;
      let elapsed = 0;
      /* v783【跨零点进度算法】对「昨日开盘、今日收盘」的跨零点场次（CME/ICE/SGX），
       * 严禁按自然日 00:00 截断：场次开盘 openMin（如 CME 18:00=1080），
       * 今日凌晨 m 属于「昨日开盘场次的延续」，elapsed 必须把昨日的 (1440-openMin)
       * 分钟也累计进去，否则零点一过进度归零、曲线缩成竖线。
       *   · m >= openMin：昨日开盘段 [openMin, 1440) → elapsed = m - openMin
       *   · m <  openMin：今日段 [0, closeMin)   → elapsed = (1440-openMin) + m
       * 非跨零点（vix/bondfut/cn/hk/jp/kr/tw/us 等 segs 全在当天）走原有逐段累加。 */
      if (cfg.openMin != null && cfg.openMin > 0) {
        if (m >= cfg.openMin) elapsed = m - cfg.openMin;
        else elapsed = (1440 - cfg.openMin) + m;
      } else {
        /* 累计已交易分钟：完整走过的段全长 + 当前段已走分钟；午休停在上午段末（冻结） */
        for (let i = 0; i < cfg.segs.length; i++) {
          const [b, e] = cfg.segs[i];
          if (m >= e) { elapsed += e - b; continue; }        // 本段已走完
          if (m >= b) { elapsed += m - b; break; }            // 本段进行中
          break;                                              // 未到本段（午休/开盘前）
        }
      }
      const ratio = Math.min(1, Math.max(0.02, elapsed / total));
      return ratio;
    } catch (e) { return 1.0; }   // 异常宁可铺满，不留白（保守）
  }
  /* 生产封装：品种 key → 24h/时段 → 取当地分钟 → 算比例 */
  function fillRatioFor(key, now) {
    try {
      const U = w.UNIVERSE;
      const a = U && U.get ? U.get(key) : null;
      if (!a) return 1.0;
      const type = a.sess || (U.GROUPS[a.grp] && U.GROUPS[a.grp].session) || 'cn';
      const cfg = SESSIONS[type];
      if (!cfg) return 1.0;
      const z = zoned(cfg.tz, now || new Date());
      const st = stateWith(key, now || new Date());
      return getSessionFillRatio(type, st.phase, z.mins, z.wd);
    } catch (e) { return 1.0; }
  }

  w.Session = { state: state, stateAt: stateAt, dayEnded: dayEnded, judge: judge, sessionLive: sessionLive, sessionNight: sessionNight, localTime: localTime, SESSIONS: SESSIONS, fullMinutes: fullMinutes, isRolling: isRolling, setUsTradingDay: setUsTradingDay, isUsNightCap: isUsNightCap, markUsNightCap: markUsNightCap, noteUsNightData: noteUsNightData, usNightCaps: usNightCaps, usNightReset: usNightReset, usNightWindowNow: usNightWindowNow, overByData: overByData, getSessionFillRatio: getSessionFillRatio, fillRatioFor: fillRatioFor };
})(window);
