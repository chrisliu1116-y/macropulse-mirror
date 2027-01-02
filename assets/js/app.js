/* ============================================================
 * app.js — 应用主逻辑
 * ------------------------------------------------------------
 * 四个页签：
 *   ① 快讯   —— 级别（S/A）与类别（宏观政策/地缘/关税…）两条正交筛选
 *   ② 异动雷达 —— 只把「击穿阈值」的品种顶到最上面，其余进全池监控
 *   ③ 行情   —— 固定分组顺序，可增删品种，非交易时段标注并给替代价
 *   ④ 设置
 * ============================================================ */
(function (w, d) {
  'use strict';

  const U = w.UNIVERSE;
  const $ = (s, r) => (r || d).querySelector(s);
  const $$ = (s, r) => Array.from((r || d).querySelectorAll(s));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  /* v348【正文实体乱码】源站会把 <u>…</u> 之类标签实体化成 &lt;u&gt;，
   * 直接 esc() 会把 & 再转成 &amp;，页面上就印出字面的 "&lt;u&gt;"。
   * 显示前先还原实体 + 剥标签：既能治新数据，也能治 localStorage / 内存里
   * 已经存脏的历史快讯（用户不重装、不清理缓存也能恢复）。
   * 优先复用 LiveNews 的完整实现；模块还没就绪时用同口径简版兜底。 */
  const plain = (s) => {
    let x = String(s == null ? '' : s);
    if (w.LiveNews && typeof w.LiveNews._plainText === 'function') return w.LiveNews._plainText(x);
    if (x.indexOf('&') < 0 && x.indexOf('<') < 0) return x;
    for (let i = 0; i < 3; i++) {
      const y = x.replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"').replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n))
        .replace(/&amp;/gi, '&');
      if (y === x) break;
      x = y;
    }
    return x.replace(/<\/?[a-z][a-z0-9]*(?:\s[^<>]*)?\/?>/gi, (m, off, str) => {
      const word = (c) => /[A-Za-z0-9]/.test(c || '');
      return (word(str[off - 1]) && word(str[off + m.length])) ? ' ' : '';
    }).replace(/[ \t]+/g, ' ').trim();
  };
  /* v871【另一口径分段】合并快讯正文的「另一口径：」另起独立一段（兼容存量旧数据无换行的拼接）。
   * 例：「（央视新闻）。另一口径：据…」→ 两段独立显示；「另一口径：」加粗作小标。
   * 防 XSS：先 plain() 清脏，再逐段 esc() 转义，最后才插入 <br><br> / <b> 标签（绝不拼接未转义原文）。
   * 无「另一口径：」的普通快讯走原样 esc(plain()) 输出，排版零变化。 */
  const briefHTML = (s) => {
    const t = plain(s);
    if (t.indexOf('另一口径') < 0) return esc(t);
    const parts = t.split(/\s*(另一口径[:：])/);
    let html = '';
    for (let i = 0; i < parts.length; i++) {
      if (i === 0) {
        if (parts[i]) html += esc(parts[i]);
      } else if (i % 2 === 1) {
        const seg = parts[i + 1] || '';
        html += (html ? '<br><br>' : '') + '<b class="brec-lab">' + esc(parts[i]) + '</b>' + esc(seg);
        i++;
      }
    }
    return html;
  };
  const store = {
    get(k, dflt) { try { const v = localStorage.getItem(k); return v == null ? dflt : JSON.parse(v); } catch (e) { return dflt; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  };

  /* 【数据版本】news-live-client.js 里的去重/分级口径版本（GRADE_VER）。
   * 口径一变，本地池子里按旧规则合过的条目就得全部重来 —— 见 boot() 的清理闸。
   * 【注意】DATA_VER 故意留在 144：升它会把用户本地 600+ 条的资讯池整池清空重抓
   * （v139 那次「条数腰斩」就是这么被放大的）。要动口径才升这个数。
   * v145 只动了行情图（分时/盘后），分级与去重口径没变。
   * v146：① 详情页「常规/盘后分时」开关不再被标签栏遮挡；② 开关文案随时段切换
   *   （盘前→「盘前分时」、盘后→「盘后分时」）；③ 行情页盘前盘后价与暗盘/链上价并存；
   *   ④ 接入 TradingView 作盘前盘后主源（覆盖 SK 海力士等动态合成品种，及韩股/台股）；
   *   ⑤ 行情页按交易时段归组、指数在前个股在后；⑥ 标级纠错：香港证监会收窄称衔→B。
   * v147：① 详情页「暗盘·链上」不再跳外链，页内直接展示已接入的盘前/盘后/暗盘数据；
   *   ② 韩股/台股「盘后分时」修复：不再按时段门控合成，只要 TV 的 pre/post 与常规收盘
   *   有差值就合成对应段（开关只控制显示/隐藏），常规时段手动点也能看到盘后段；
   *   ③ 底部 TradingView 外链改为纯文字数据源标注；④ 标级纠错：区域冲突单次空袭→A。
   * v150：① 添加品种支持中文名首字母搜索（zjxc → 中际旭创），拼音表由 pypinyin
   *   离线生成 GB2312 全字集；② 「暗盘·链上」页彻底不显示盘后价，只显示暗盘
   *   （Hyperliquid）与链上（DexScreener）两条，且两者独立存储、各占一行互不覆盖；
   *   ③ 动态合成的美股品种简称不再截断到 4 字（SK海力士 曾被截成「SK海力」）；
   *   ④ 新闻去重补「地缘实体 + 动作类别」判据（也门空袭 / 霍尔木兹油轮起火 那几对）。 */
  const DATA_VER = '315';

  /* ---------------- 标级纠错（用户手工改判） ----------------
   * 用户口径（11-05）：「如果设置成我可以在 app 上改，把错误标级的自己改对，
   *   你能接收到并且自己学习迭代规则吗」。
   *
   * 做法：长按卡片 0.55 秒 → 选正确级别 → **本机立刻生效**（重新排序、重算计数），
   * 同时把「新级 ← 原级 + 标题 + 来源 + 时间」记进纠错单（localStorage mm_fix_v1，
   * 上限 200 条）。设置页能把整张纠错单复制成文本回传 —— 我拿到后改规则集、
   * 登记误判台账、补回归用例，这才算真正闭环。
   *
   * 为什么不直接改池子里的 level：池子会按 gv 用新规则重算，改进去会被覆盖。
   * 所以改判单独存一份 id → level 的映射，渲染前统一覆盖，规则升级也不丢。
   */
  const FIX_KEY = 'mm_fix_v1';
  /* 长按弹改判面板后，浏览器还会补一个 click —— 不拦的话
   * 面板刚出来，新闻详情又盖上来一层。这里记一下时间戳做短时屏蔽。 */
  let fixGuardAt = 0;
  const fixStore = { list: [], map: {} };
  (function loadFix() {
    const raw = store.get(FIX_KEY, []);
    if (Array.isArray(raw)) fixStore.list = raw.filter(x => x && x.id && x.to);
    fixStore.list.forEach(x => { fixStore.map[x.id] = { to: x.to, from: x.from, at: x.at }; });
  })();
  /** 把用户改判覆盖到条目上（渲染/计数前调用） */
  function fixApply(n) {
    if (!n || !n.id) return n;
    const f = fixStore.map[n.id];
    if (f) { n.level = f.to; n.fixed = true; }
    return n;
  }
  /* 改判原因：**自己填**，不给预设选项（用户口径 11-05：
   * 「你那些改判的分类很奇怪，还不如长按可以改分级，然后下面我自己填原因」）。
   * 预设选项的问题是我按规则族切的分类，和你脑子里的判断不是一个维度 ——
   * 你想说的是「这明明是行业集体回购」，我给的却是「行业/板块集体信号」这种抽象标签，
   * 选哪个都别扭。留空也行，但填了的话，纠错单就能直接当规则条款的素材。 */

  /* 【2026-12-09 用户口径】目标级别**非必选**：用户只写原因、不选级别时传 to=''，
   * 由 AI 按当前规则与 reason 业务口径独立判级（「应该判 C 就判 C」）。
   * 这类条目：① 不改本机 level（没有用户改判可应用）；② 仍进纠错单，
   * 导出时 to 为空 + reason 有内容，我拿到后按四桶归因定级并改规则。 */
  function fixRecord(n, to, reason) {
    if (!n || !n.id) return false;
    const byRule = (to === '' || to == null);
    if (!byRule && n.level === to) return false;
    /* P2-A：把「当时命中了哪条规则」一并存进纠错单。
     * 以前导出单只有标题+级别，AI 必须靠复现去猜是哪道闸；现在带上
     * ruleId / stage，直接按四桶归因定位病根，不用再猜。 */
    let tr = null;
    try {
      if (w.LiveNews && typeof w.LiveNews._explain === 'function') {
        tr = w.LiveNews._explain(n.title, n.brief || '', !!n.important,
          n.stocks || [], n.src || '');
      }
    } catch (e) { tr = null; }
    const row = {
      id: n.id,
      title: String(n.title || '').slice(0, 120),
      src: n.src || '',
      ts: n.ts || Date.now(),
      from: n.level,
      to: to,
      at: Date.now(),
      cat: n.cat || '',
      ruleId: tr ? tr.ruleId : '',
      stage: tr ? tr.stage : '',
      reason: String(reason || ''),
      gv: tr ? tr.gv : ((w.LiveNews && w.LiveNews.GRADE_VER) || 0)
    };
    fixStore.list = fixStore.list.filter(x => x.id !== n.id);   // 同一条只留最后一次
    fixStore.list.unshift(row);
    if (fixStore.list.length > 200) fixStore.list.length = 200;
    if (byRule) {
      /* 只报原因、不指定目标级：删掉可能存在的旧改判映射（避免残留），
       * 本机 level 保持规则默认值，等 AI 回传新规则后由池子重算。 */
      delete fixStore.map[row.id];
    } else {
      fixStore.map[row.id] = { to: to, from: row.from, at: row.at };
      n.level = to;
      n.fixed = true;
    }
    store.set(FIX_KEY, fixStore.list);
    return true;
  }
  /* v448【本机去重映射】被用户判定为重复的新闻 → 页面上合并隐藏。
   * 存 id → 主条 anchorId；每轮抓取入库/渲染时按此过滤，纠错映射升级也不丢。 */
  const DUP_KEY = 'mm_dup_map';
  const dupMap = (function () {
    try { const r = store.get(DUP_KEY, {}); return (r && typeof r === 'object') ? r : {}; }
    catch (e) { return {}; }
  })();
  function dupVisible(n) { return !(n && n.id && dupMap[n.id]); }
  function applyDupMerge(anchor, dups) {
    if (!anchor) return 0;
    let k = 0;
    dups.forEach(x => {
      if (!x || !x.id || x.id === anchor.id) return;
      dupMap[x.id] = anchor.id; k++;
    });
    if (k) store.set(DUP_KEY, dupMap);
    return k;
  }

  /** v448【去重纠错】把一组被判为重复的新闻送进纠错单。
   * 代表条目(anchor) + 被勾选的疑似重复条目一起记录；AI 据此判断"应去重/不应去重"。 */
  function fixDupRecord(anchor, dups, reason) {
    if (!anchor || !anchor.id) return false;
    const row = {
      id: 'dup-' + anchor.id + '-' + Date.now(),
      kind: 'dup',
      anchorId: anchor.id,
      anchorTitle: String(anchor.title || '').slice(0, 120),
      anchorSrc: anchor.src || '', anchorTs: anchor.ts || Date.now(), anchorCat: anchor.cat || '',
      dups: (dups || []).map(x => ({ id: x.id, title: String(x.title || '').slice(0, 120),
        src: x.src || '', ts: x.ts || Date.now(), cat: x.cat || '' })),
      from: '未去重', to: 'DUP',
      reason: String(reason || ''), at: Date.now(),
      gv: (w.LiveNews && w.LiveNews.GRADE_VER) || 0,
    };
    fixStore.list.unshift(row);
    if (fixStore.list.length > 200) fixStore.list.length = 200;
    store.set(FIX_KEY, fixStore.list);
    applyDupMerge(anchor, dups || []);   // 页面上立即合并隐藏
    return true;
  }
  /** 纠错单纯文本：粘给 AI 就能直接改规则 */
  function fixText() {
    if (!fixStore.list.length) return '';
    const t = (x) => { try { return new Date(x).toLocaleString('zh-CN', { hour12: false }); } catch (e) { return ''; } };
    return `【标级纠错单】${fixStore.list.length} 条 · 规则 v${(w.LiveNews && w.LiveNews.GRADE_VER) || '?'} · 导出 ${t(Date.now())}\n`
      + '格式：新级←原级 | 原因 | 标题 | 来源 | 时间 | 原分类 | 命中规则(ruleId@stage)\n'
      + fixStore.list.map(x => {
        if (x.kind === 'dup') {
          return `DUP←未去重 | ${x.reason || '未填'} | 主条:${x.anchorTitle} | ${x.anchorSrc} | ${t(x.anchorTs)} | 重复${(x.dups || []).length}条:`
            + (x.dups || []).map(y => `[${y.title}|${y.src}|${t(y.ts)}]`).join('');
        }
        /* 【2026-12-09】to 为空 = 用户只填了理由、没指定目标级 → 由 AI 按规则判 */
        return `${x.to || '待判'}←${x.from} | ${x.reason || '未填'} | ${x.title} | ${x.src} | ${t(x.ts)} | ${x.cat || ''}`
          + ` | ${x.ruleId ? x.ruleId + '@' + (x.stage || '?') : '未追溯'}`;
      }).join('\n');
  }
  /** 结构化 JSON 导出：AI 可直接按 ruleId 定位病根，不用解析文本 */
  function fixJson() {
    if (!fixStore.list.length) return '';
    return JSON.stringify({
      type: 'macro-pulse/grade-corrections',
      version: 1,
      gradeVer: (w.LiveNews && w.LiveNews.GRADE_VER) || 0,
      exportedAt: new Date().toISOString(),
      count: fixStore.list.length,
      buckets: ['A.词表缺漏→ENTITIES', 'B.数值语境误读→提取器',
        'C.支柱守门边界→croVeto/croPillar/aCap', 'D.纯个例→仅本机映射，不改规则'],
      items: fixStore.list.map(x => x.kind === 'dup' ? {
        id: x.id, kind: 'dup', anchorId: x.anchorId, anchorTitle: x.anchorTitle,
        anchorSrc: x.anchorSrc, anchorTs: x.anchorTs, dups: x.dups,
        from: '未去重', to: 'DUP', gv: x.gv || 0, reason: x.reason || '', at: x.at
      } : ({
        id: x.id, from: x.from || '', to: x.to, cat: x.cat || '',
        ruleId: x.ruleId || '', stage: x.stage || '', gv: x.gv || 0,
        reason: x.reason || '', title: x.title, src: x.src || '', ts: x.ts, at: x.at
      }))
    }, null, 2);
  }

  /** 一键复制「修复指令」：纠错单 JSON + 完整 AI 修复要求拼成一段可直接发送的 Prompt */
  function fixPrompt() {
    const json = fixJson();
    if (!json) return '';
    return '请按《误判台账》的四桶归因法处理以下纠错单。\n\n'
      + '【客户端纠错单导出数据】：\n' + json + '\n\n'
      + '【强制执行要求】：\n'
      + '1. 第 0 步（机制核对与现状读取）：先读 SYSTEM_TOPOLOGY.md §0 新闻分级 / 快讯池权威行与废弃机制清单，再直接读取当前 tools/test_grade.js 与 tools/test_dedupe.js 中的现行棘轮锁上限与全量用例数（以文件当前内容为准，不硬编码历史数字）。\n'
      + '2. 第 1 步（按 kind 分类归因，结构优先于打补丁）：\n'
      + '   - 分级纠错（无 kind 或非 dup）：按四桶归因——【桶A 词表缺漏→ENTITIES】仅修改顶层 ENTITIES；【桶B 数值语境→提取器/THRESHOLDS】仅修改通用数值提取器或 THRESHOLDS；【桶C 支柱或守门边界→croVeto/croPillar/aCap/既有阶段】仅在对应既有阶段内修正边界条件；【桶D 纯个例→仅本机映射不改规则】只保留本机 mm_fix_v1 映射，不改任何规则代码。\n'
      + '   - 去重纠错（kind=dup）：定位文本判重、槽位冲突或合并时间窗根因，按通用语义/结构边界修复，不写单条特例。\n'
      + '   - 防过拟合与防正则塞词铁律（硬约束）：\n'
      + '     ① 严禁正则塞个案词：除 ENTITIES 名单增删外，绝对禁止把纠错标题里的具体公司名、人名、非通用短语或 4 字以上原句片段塞进 croVeto / croPillar / aCap / DEDUP_SYN 等既有正则或词表；必须抽象出通用语义类（如计价单位语境、否定陈述、主体权重门控、同义指标归一），并在汇报中说明为何对同类新闻普遍适用；\n'
      + '     ② 结构优先：遇到跨分类错配（如商品计价误判外汇）或整类新闻泛滥时，优先修底层提取器/门控逻辑，禁止靠追加排除词打补丁；\n'
      + '     ③ 严禁新增顶层短路门或突破 tools/test_grade.js（棘轮锁 v2/v3）与 tools/test_dedupe.js 的现行上限；严禁修改 DATA_VER。\n'
      + '3. 第 2 步（全套验证、自检与发版）：\n'
      + '   - 在对应测试文件补充正反双向回归用例（既验纠错条目生效，也验同类真事件零误杀），跑通 node tools/test_grade.js 与 node tools/test_dedupe.js；\n'
      + '   - 若涉及分级规则改动，必须同步跑 node tools/verify_golden_regression.js --benchmark=tools/golden_benchmark_1988.json --min-acc=0.95 做黄金基准回归，并做现网实时池新旧版本 Diff 对比；将 GRADE_VER +1，确保 app.js/pool.js 中存量自动洗池逻辑完整保留；\n'
      + '   - 防补丁自检（必报）：汇报时必须原样贴出规则改动的核心 git diff，并对本次纠错标题中的个案词执行源码检索，确认「个案词零残留」；\n'
      + '   - 追加登记至 docs/误判台账.md，递增 H5 资源版本号（同步 index.html、sw.js、dist/ 与镜像）后汇报验证结果。';
  }

  /* 改判面板：长按卡片弹出。走独立遮罩，不复用 #sheet ——
   * 那个是行情详情用的，混在一起会把锁定滚动/手势逻辑搅乱。 */
  function closeFixPanel() {
    const el = d.querySelector('.fixmask');
    if (el) el.remove();
  }
  function openFixPanel(id) {
    const n = S.news.find(x => x.id === id);
    if (!n) return;
    closeFixPanel();
    const cur = String(n.level || 'B').toUpperCase();
    const el = d.createElement('div');
    el.className = 'fixmask';
    /* v414(2026-11-21)【纠错面板回归纯改判·用户口径】多选去重已在列表操作栏执行
     * （长按多选 → 去重），本面板不再内嵌候选勾选列表与「去重」按钮——
     * 长按改判进来就是改判；且旧「去重」按钮存在误触弹层问题（实测点它弹出
     * 模拟异动样式弹层）。候选区/勾选逻辑/fix-dupok 全部移除。 */
    el.innerHTML = `<div class="fixpanel">
      <div class="fix-h"><b>纠错</b><span>当前 ${esc(cur)} 级 · ${esc(n.cat || '')} · ${esc(n.src || '')}</span></div>
      <p class="fix-t">${esc(plain(n.title))}</p>
      <div class="fix-opts">${['S', 'A', 'B', 'C'].map(g =>
        `<button data-fix="${g}">${g}</button>`).join('')}</div>
      <div class="fix-lab">不选分级 = 按规则默认（AI 依你的理由独立判级）；再点一次已选级别可取消</div>
      <div class="fix-lab">理由（选填，写清业务口径，可直接变成规则条款）</div>
      <textarea class="fix-rsn" rows="2" maxlength="500"
        placeholder="例：不是带关税两个字就是关税战，这条说的是泰国取消对美关税，非对华、小国"></textarea>
      <div class="fix-row">
        <button class="fix-cancel">取消</button>
        <button class="fix-ok">确认改判</button>
      </div>
    </div>`;
    d.body.appendChild(el);
    /* 【2026-12-09】默认「按规则默认」：用户记不清分级时只写理由即可提交，
     * 由 AI 按 reason 业务口径独立定级（不选 ≠ 不纠错）。 */
    let pick = '';
    const rsnEl = el.querySelector('.fix-rsn');
    const okBtn = el.querySelector('.fix-ok');
    const sync = () => {
      el.querySelectorAll('[data-fix]').forEach(b => b.classList.toggle('on', b.dataset.fix === pick));
      okBtn.textContent = pick === '' ? '提交纠错' : (pick === cur ? '确认改判' : '改成 ' + pick);
      okBtn.classList.toggle('dim', false);
    };
    el.addEventListener('click', (e) => {
      if (e.target === el || e.target.closest('.fix-cancel')) { closeFixPanel(); return; }
      const lv = e.target.closest('[data-fix]');
      if (lv) {
        /* 再点一次已选级别 = 取消选择，回到「按规则默认」；不再需要额外按钮 */
        const g = lv.dataset.fix;
        pick = (pick === g) ? '' : g;
        sync();
        return;
      }
      if (e.target.closest('.fix-ok')) {
        const reason = String(rsnEl.value || '').trim();
        /* 按规则默认：没写理由也没意义（无口径可判），提示一下 */
        if (pick === '' && !reason) { rsnEl.focus(); return; }
        if (pick !== '' && pick === cur) { closeFixPanel(); return; }  // 明确选了同级，无变化
        const ok = fixRecord(n, pick, reason);
        closeFixPanel();
        if (!ok) return;
        if (typeof renderGradeFilters === 'function') renderGradeFilters();
        if (typeof renderFeed === 'function') renderFeed();
        try { if (typeof poolSync === 'function') poolSync(); } catch (e) {}
        if (S.tab === 'set' && typeof renderSettings === 'function') renderSettings();
      }
    });
    sync();
  }


  /* ---------------- 状态 ---------------- */
  // 行情自选列表的结构版本：新增品种时给老用户补一条，不覆盖他们自己删过的
  const WATCH_V = 4;
  function watchInit() {
    const saved = store.get('mm_watch2', null);
    if (!Array.isArray(saved) || !saved.length) return U.MARKET_DEFAULT.slice();
    if (store.get('mm_watchV', 1) < WATCH_V) {
      // v3→v4：新增恒生科技指数（放在恒指之后）
      if (saved.indexOf('HSTECH') < 0) {
        const i = saved.indexOf('HSI');
        saved.splice(i >= 0 ? i + 1 : saved.length, 0, 'HSTECH');
      }
      if (saved.indexOf('SOX') < 0) {
        const i = saved.indexOf('NDX');
        saved.splice(i >= 0 ? i + 1 : saved.length, 0, 'SOX');
      }
      if (saved.indexOf('SOL') < 0) {
        const i = saved.indexOf('ETH');
        saved.splice(i >= 0 ? i + 1 : saved.length, 0, 'SOL');
      }
      // v1 的亚太顺序是「日经在前」，v2 改成「港股 → 韩国 → 日本 → 台湾」，
      // 只在这一版重排一次；之后用户的 ▲▼ 手动顺序就不再被覆盖
      const byG = {}, seen = {};
      saved.forEach(k => {
        const a = U.get(k);
        const g = a ? a.grp : '_';
        (byG[g] = byG[g] || []).push(k);
      });
      Object.keys(byG).forEach(g => byG[g].sort((x, y) => U.orderOf(x) - U.orderOf(y)));
      const out = [];
      saved.forEach(k => {
        const a = U.get(k);
        const g = a ? a.grp : '_';
        if (seen[g]) return;
        seen[g] = 1;
        byG[g].forEach(x => out.push(x));
      });
      store.set('mm_watch2', out);
      store.set('mm_watchV', WATCH_V);
      return out;
    }
    return saved;
  }

  /* ---------------- 弹层「点任意处关闭」统一机制 ----------------
   * 用户口径（本轮）：
   *   「不管是哪里触发的小窗，都可以通过点击窗口的任意地方关闭」
   *   「不管是历史矩阵卡片点开，还是从行情点开对应商品的行情，
   *     它都要能通过点击窗口的任意地方关闭，而不是只能点左上角那个叉」
   *
   * 之前各弹层的关闭入口五花八门：
   *   · 行情面板（#sheet）——只有左上角 ✕ 可点（点遮罩能关，但面板占满屏，
   *     遮罩几乎点不到）
   *   · 快讯详情（#newsSheet）——点 .ns-mask 遮罩可关，但正文区域点不到
   *   · 原文小窗（#linkView）——同上
   *   · 品种倒查面板（#keyPanel）——同上
   *
   * 统一做法：给每个弹层加一个「点内容区空白处也能关」的行为。
   * 关键是要区分「点击」和「操作」：
   *   · 落在可交互元素（按钮/链接/输入框/图表/列表项）上 → 不关，交给它自己
   *   · 落在纯展示的空白处 → 关
   *   · 拖动/滚动图表 → 不关（用 pointer 位移 + 滚动距离判定）
   * 这套判定和事件详情页「再点一下就退出」是同一口径，用户已经认这个手感。 */
  /* 落在这些元素上 → 不当作「点空白关闭」，交还给它们自己处理。
   * 只排除「真正会响应点击 / 会自己滚」的东西：
   *   · 语义上的可交互元素（按钮、链接、输入框、canvas、iframe…）
   *   · 会触发跳转的条目（关联快讯、事件快讯、资产按钮、行情卡片…）
   * 滚动容器（正文区、列表区）不排除 —— 用「滚动距离」判定来区分
   * 「滑动阅读」和「轻点关闭」，这样正文里也能随手关掉。 */
  const CLOSEABLE_SELECTOR = [
    'button', 'a', 'input', 'select', 'textarea',
    'canvas', 'svg', 'label', 'iframe',
    '.rel-n', '.ev-news', '.ev-asset', '.chip', '.tk', '.card',
  ].join(',');

  /* 判定一次点击是不是「点空白处关闭」：
   *   1) 必须落在纯展示区域（排除所有可交互元素）
   *   2) 按下到抬起位移不超过 14px（排除拖拽图表）
   *   3) 期间内容区没有滚动（排除滑动阅读）
   *   4) 距按下不超过 1.2 秒（排除长按） */
  function tapToClose(e, scroller) {
    const t = e.target;
    if (!t || !t.closest) return false;
    if (t.closest(CLOSEABLE_SELECTOR)) return false;
    const g = tapState;
    if (!g) return false;
    const moved = Math.hypot((e.clientX || 0) - g.x, (e.clientY || 0) - g.y);
    if (moved > 14) return false;
    const scrolled = scroller ? Math.abs((scroller.scrollTop || 0) - g.top) > 6 : false;
    if (scrolled) return false;
    if (Date.now() - g.ts > 1200) return false;
    return true;
  }

  let tapState = null;
  /* 给弹层挂上「点空白关闭」。container 是弹层根，panelSel 是内容容器
   * （用来判断期间有没有滚动）。同一个 container 只绑一次 —— 弹层内容
   * 会被反复重绘，但根元素是常驻的，重复绑定会导致一次点击关两层。 */
  function bindTapClose(container, panelSel, onClose) {
    if (!container) return;
    if (container.dataset.tapClose === '1') {
      // 已经绑过：只更新回调与滚动容器
      container.__tapClose = { onClose: onClose, panelSel: panelSel };
      return;
    }
    container.dataset.tapClose = '1';
    container.__tapClose = { onClose: onClose, panelSel: panelSel };
    container.addEventListener('pointerdown', (e) => {
      const cfg = container.__tapClose || {};
      const sc = cfg.panelSel ? container.querySelector(cfg.panelSel) : null;
      tapState = { x: e.clientX, y: e.clientY, ts: Date.now(), top: sc ? (sc.scrollTop || 0) : 0 };
    }, { passive: true });
    container.addEventListener('click', (e) => {
      const cfg = container.__tapClose || {};
      const sc = cfg.panelSel ? container.querySelector(cfg.panelSel) : null;
      if (tapToClose(e, sc)) {
        tapState = null;
        if (typeof cfg.onClose === 'function') cfg.onClose();
      }
    });
  }


  /* v120 回退档位默认到「重点(S+A)」：v119 误把默认/老用户档位强翻成「全部」，
   * 用户一直用的是「重点」，这里纠回。仅修正 v119 引入的 'all' 与未初始化(null)；
   * 用户自己手动选过的档位（含刻意的 'all'）一律保留。
   *
   * ⚠️ 这段迁移**只跑一次**（靠 mm_mig_v120 标记）。v830 起红闸默认态由级别推导
   * （见 gradeDefaultRedOnly），不再读写旧的全局 mm_redonly / 设置页开关。 */
  (function () {
    if (store.get('mm_mig_v120', 0) >= 1) return;   // 已迁移过 → 跳过，别再动用户的手动设置
    const _g = store.get('mm_grade', null);
    if (_g === null || _g === 'all') store.set('mm_grade', 'key');
    store.set('mm_mig_v120', 1);
  })();

  /* v830 / v831：仅标红默认态随级别走（不再用设置页全局开关、不再读 mm_redonly）——
   *   B 档默认开（只看平台标红的 B，把日常 800+ 条压到 200+ 可读量级）；
   *   重点 / S / A / 全部 默认关（展示全量，不砍规则捞出的重点）。
   * v831：各级别**独立记录**自己的仅标红状态（S.redOnlyByGrade，会话内记忆），
   *   顶部级别角标按各自状态计数、互不串扰；当前视图用 S.redOnly（= 当前级别对应值）。 */
  const gradeDefaultRedOnly = (g) => g === 'B';
  const _initGrade = (function () {
    const g = store.get('mm_grade', 'key');
    return g === 'C' ? 'key' : g;
  })();

  const S = {
    news: [],
    /* v431：LLM 提纯通道指示（读 events_daily.json 的 model_channel，供顶栏一眼核对） */
    llmChannel: '',
    /* C 档按钮已经撤掉了（用户口径 11-05：「C 不是让你去掉了吗 怎么还有标签」）。
     * 但 mm_grade 是持久化的 —— 老用户如果上次停在 C 档，刷新后会卡在一个
     * 根本没有按钮可切的空列表里。这里做一次兜底：存档是 C 就回到「重点」。 */
    /* v120：默认档位回退到用户一直用的「重点(S+A)」—— 抓全量入池不变，
     * 只是首屏默认只看 S+A；想看普通稿切到「全部」档即可。
     * C 级仍一律不入流（噪声，用户早已否掉）。 */
    grade: _initGrade,
    /** B / 全部档的分页游标（见 renderFeed 的 PAGE） */
    limit: 60,
    /* 只跑「平台标红」（v104 → v830 升级为快讯页「仅标红」快捷开关 + 按级别默认态）。
     * 实现放在**渲染闸**而不是抓取闸：非标红稿仍然入池（归因、折叠、
     * 同事件合并都要用到它），只是不进列表 —— 切换仅标红是纯前端展示层过滤，毫秒级生效。
     * v830：默认值见 gradeDefaultRedOnly（B 开，其余关）；当前级别下可手动切。
     * v831：各级别再独立记忆（redOnlyByGrade），切档互不串扰。 */
    redOnly: gradeDefaultRedOnly(_initGrade),
    redOnlyByGrade: {
      key: gradeDefaultRedOnly('key'), S: gradeDefaultRedOnly('S'), A: gradeDefaultRedOnly('A'),
      B: gradeDefaultRedOnly('B'), all: gradeDefaultRedOnly('all'), C: false,
    },
    topic: 'all',
    /** 按来源筛选：在「源状态」那排点某个源名就只看它的消息，再点一次取消。
     *  用户口径：「口罩哥和川普的源，希望能像分类标签一样点开看到这两个源下
     *  的所有消息，但不是给他俩搞单独的分类标签。」 */
    srcFilter: '',
    tab: 'feed',
    notify: store.get('mm_notify', true),   // v193：预警通知总开关（s级快讯/异动/股价提醒的系统弹窗）
    sound: store.get('mm_sound', true),
    modalOn: store.get('mm_modal', true),
    toastOn: store.get('mm_toast', true),
    vibrate: store.get('mm_vib', true),
    /* v137：阈值 = 波动率库自适应，人工系数固定 1（滑杆已下线） */
    thrScale: 1,
    sheetKey: null,
    sheetMode: 'min',
    watch: watchInit(),
    marketSort: store.get('mm_msort', 'fixed'),
    sessFirst: store.get('mm_sessfirst', true),
    mxMode: store.get('mm_mxmode', 'size'),
    theme: store.get('mm_theme', 'dark'),
    marketEdit: false,
    evEdit: false,          // 事件卡片编辑模式（删除 / 排序）
    demoIdx: 0,
    lastAlarm: null,
    flashState: 'off',
    refreshing: false,    // v541：用户主动下拉刷新中（顶部显示「刷新中…」，结束即消失）
    liveStats: null,
    activeAlerts: {},     // key → 异动结果（未归因/已归因）
    alt: {},              // key → 链上/延展时段替代价
    ext: {},              // key → 盘前/盘后报价（CNBC 延展时段，见 API.extQuotes）
    /* v150：链上（DexScreener DEX 池子）单开一张表。
     * 之前和 alt 共用一格，先拉到的把后拉到的挤掉 —— 用户看到「只显示暗盘没显示链上」。
     * 两者是不同的东西（暗盘=Hyperliquid RWA 永续，链上=DEX 现货池），必须并存。 */
    dexAlt: {},
    /* v64：日股「夜間PTS」（Japannext J-Market，17:00–次日 06:00）最新成交价。
     * 东证主板没有美股式盘前盘后，但 PTS 有真实夜盘成交，Yahoo!ファイナンス
     * 的「夜間PTS」栏给最新价与「東証終値比」——只报价格，没有分时序列。 */
    pts: {},
    minExt: store.get('mm_minext', null),   // 分时图是否接盘前/盘后（null＝按当前时段自动）
    seenS: store.get('mm_seenS', null) || '',
    feedNewS: 0,
    pendingSoftS: '',      // 被硬横幅挡住、等着补挂的 S 级快讯 id
    session: {}
  };

  /* v316【自选口径】「自选」只显示用户手动添加的品种，不再混入预设默认列表。
   * S.watch 从 v198 起就含 MARKET_DEFAULT 预设，无法区分「用户加的」——
   * 所以单开 mm_own 记录用户主动添加的 key。老用户首次运行本版本时，
   * 用 S.watch − MARKET_DEFAULT 一次性推导（预设之外的就是历史上手动加的）。
   * 「全部」= 预设 + own；「自选」= own；删除预设不影响 own。 */
  S.own = store.get('mm_own', null);
  if (!Array.isArray(S.own)) {
    const md = U.MARKET_DEFAULT || [];
    S.own = S.watch.filter(k => md.indexOf(k) < 0);
    store.set('mm_own', S.own);
  }
  function ownAdd(k) {
    if (S.own.indexOf(k) < 0) { S.own.push(k); store.set('mm_own', S.own); }
  }
  function ownDel(k) {
    const i = S.own.indexOf(k);
    if (i >= 0) { S.own.splice(i, 1); store.set('mm_own', S.own); }
  }
  /* v589【动态自选重载后消失】闪迪(SNDK)等搜索动态加入的品种只注册在
   * universe 内存 ASSETS 里；APP 内 H5 一重载（热更/切后台回收）内存清空，
   * 但 mm_own 还留着 SNDK → renderMarket 的 `.filter(k => U.get(k))` 把它过滤掉，
   * 用户看到「删了重新加又出现、过一会又不见了」。这里启动时按 own 里的
   * 美股字母代码重建注册（regYahooSym 经 v586 会给 usstock 补 kind/extSym/tv），
   * 名称先用代码占位，拉到行情后由 Yahoo shortName 回填。只处理确实
   * U.get() 为空的 key，不影响任何已在静态名录/已正确注册的品种。 */
  try {
    S.own.forEach((k) => {
      const code = String(k || '');
      if (!code || U.get(code)) return;
      /* v595【中证指数自选重载后消失】v589 的重建只认纯字母美股代码，
       * H30184 这类中证指数(H+数字)被跳过 → U.get 为 null → 被列表
       * `.filter(k => !!U.get(k))` 过滤：搜索时临时注册所以能看到，重载后
       * 又消失，用户必须每次重新搜索。这里按内置 CSI_STOCKS(564只) 重建。 */
      try {
        const CSI = w.CSI_STOCKS || {};
        if (CSI[code] && U.synthSecid) {
          U.synthSecid('2.' + code, code, CSI[code]);
          return;
        }
      } catch (eCsi) {}
      if (!/^[A-Za-z][A-Za-z.\-]{0,7}$/.test(code)) return;   // 其余仅美股字母代码
      if (U.regYahooSym) U.regYahooSym(code, code, code, 'usstock', 'stock');
    });
  } catch (eReReg) { /* 重建失败不影响启动，最多该品种仍不显示 */ }

  /* ---------------- 主题：深色 / 浅色 ---------------- */
  function applyTheme(t, silent) {
    S.theme = t === 'light' ? 'light' : 'dark';
    store.set('mm_theme', S.theme);
    try { window.NativePulse && window.NativePulse.setAppTheme(S.theme); } catch (e) {}
    d.body.classList.toggle('light', S.theme === 'light');
    d.documentElement.setAttribute('data-theme', S.theme);
    const meta = d.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', S.theme === 'light' ? '#f3f6fb' : '#070a0f');
    postEffectTheme();
    const btn = $('#btnTheme');
    if (btn) {
      btn.textContent = S.theme === 'light' ? '☾' : '☀';
      btn.title = S.theme === 'light' ? '切到深色主题' : '切到浅色主题';
    }
    // 详情面板开着就按新配色重画一次图（图表是 canvas，不吃 CSS 变量）
    const sh = $('#sheet');
    if (!silent && sh && sh.classList.contains('on') && chart && chart.key) {
      chart.render(chart.key, chart.mode);
    }
    /* 分组色/图表色都是内联或 canvas，切主题必须重绘一次 */
    if (!silent) {
      try { renderMarket(); } catch (e) {}
      /* 面板头部的分组色是内联色，单独改一下，不重开面板（重开会丢滚动位置） */
      try {
        const shEl = $('#sheet');
        const a = S.sheetKey ? U.get(S.sheetKey) : null;
        const g = a && U.GROUPS[a.grp];
        const el = shEl && shEl.querySelector('.sh-sub span');
        if (el && g) el.style.color = gColor(g);
      } catch (e) {}
    }
  }

  /* ---------------- 时间 ---------------- */
  /* v805【新闻日期口径】按自然日分档（前面 HH:MM 不变）：
   *   当天 → 刚刚 / N 分钟前 / N 小时前（沿用原相对时间）
   *   昨天 → 「昨天」（15:30 · 昨天）
   *   前天及更早 → 日期「MM-DD」（16:50 · 12-01），不再显示「2 天前/3 天前」。
   * 第二参 nowTs 仅用于回归测试；线上不传 = Date.now()。 */
  function agoText(ts, nowTs) {
    if (!isFinite(ts)) return '';
    const now = new Date(nowTs == null ? Date.now() : nowTs);
    const t = new Date(ts);
    const day0 = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const dayDiff = Math.round((day0(now) - day0(t)) / 86400000);
    if (dayDiff === 0) {
      const s = Math.floor((now.getTime() - ts) / 1000);
      if (s < 60) return '刚刚';
      if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
      return Math.floor(s / 3600) + ' 小时前';
    }
    if (dayDiff === 1) return '昨天';
    return String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0');
  }
  function hhmm(ts) {
    const t = new Date(ts);
    return String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
  }
  function hhmmss(ts) {
    const t = new Date(ts);
    return [t.getHours(), t.getMinutes(), t.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
  }

  /* ---------------- 报价中心（批量接口 + 缓存 + 首屏快照） ---------------- */
  /* 【改造1·首屏快照】行情报价落盘，冷启动瞬间先用上次的 price/pct 填满，
   * 不再让首屏全是一排「--」等网络。数据回来由 refresh 静默覆盖。 */
  const QUOTE_SNAP_KEY = 'mm_quote_snap_v1';
  let quoteSnapT = 0;
  function saveQuoteSnap() {
    try {
      const now = Date.now();
      if (now - quoteSnapT < 8000) return;   // 节流：8 秒最多写一次
      quoteSnapT = now;
      store.set(QUOTE_SNAP_KEY, { at: now, data: QuoteHub.cache });
    } catch (e) {}
  }
  function loadQuoteSnap() {
    markTask('报价快照loadQuoteSnap');
    let snap = null;
    try { snap = store.get(QUOTE_SNAP_KEY, null); } catch (e) {}
    if (!snap || !snap.data) return false;
    /* 只回填 12 小时内的快照，过久的价格会误导用户（隔夜后 pct 口径已变） */
    /* v734：12h → 24h。凌晨 0 点后打开时，昨晚存的快照仍有 6 小时内有效，
     * 不应因为「跨了零点」就整包丢弃（那会变成全量冷拉 → 黑占位数分钟 + 启动风暴）。 */
    if (Date.now() - (snap.at || 0) > 24 * 3600 * 1000) return false;
    let n = 0;
    Object.keys(snap.data).forEach(k => {
      const q = snap.data[k];
      if (q && isFinite(q.price) && !QuoteHub.cache[k]) {
        q.snapped = true;                    // 标记为快照价，paintQuote 淡显「上次」
        QuoteHub.cache[k] = q;
        n++;
      }
    });
    return n > 0;
  }
  const QuoteHub = {
    cache: {},
    ttl: 25000,
    busy: false,
    queue: new Set(),
    async refresh(keys, force) {
      markTask('QuoteHub刷新');
      /* v763：批量重绘改 rAF 分片（每帧 12），削同步 DOM 尖峰 */
      _paintBatch(keys);
      /* force：行情页高频轮询用，不等 25 秒 TTL 直接拉最新。 */
      const need = force ? keys.slice() : keys.filter(k => {
        const c = this.cache[k];
        return !c || c.snapped || Date.now() - c.at > this.ttl;
      });
      if (!need.length) return;
      need.forEach(k => this.queue.add(k));
      if (this.busy) return;
      this.busy = true;
      try {
        // 每轮最多 60 个，东财批量接口一次就能吃下
        while (this.queue.size) {
          const batch = Array.from(this.queue).slice(0, 60);
          batch.forEach(k => this.queue.delete(k));
          const res = await w.API.batchQuote(batch);
          /* v763：先同步写缓存（快），DOM 重绘改分片 */
          const rk = Object.keys(res);
          rk.forEach(k => { this.cache[k] = res[k]; });
          _paintBatch(rk);
        }
        saveQuoteSnap();
      } catch (e) { /* ignore */ }
      this.busy = false;
    },
    /* v284：只重画已有缓存（不发请求）。行情页每 15 秒调一次，
     * 让「延迟」标记能在价格停止更新后自己出现，而不是等下一次整页重绘。 */
    repaintAll() {
      markTask('QuoteHub.repaintAll');
      /* v763：批量重绘改 rAF 分片 */
      _paintBatch(Object.keys(this.cache));
    },
    get(k) { return this.cache[k]; }
  };

  /* v763：行情 DOM 索引缓存——renderMarket 重建后一次构建 Map<key,{qp,qpx,qrow}>，
   * paintQuote 直接取节点，消灭每品种 3 次全文档 querySelectorAll（真机 12.9s 阻塞根因）。 */
  let _quoteIdx = new Map();
  function _buildQuoteIdx() {
    _quoteIdx = new Map();
    const body = $('#marketBody');
    if (!body) return;
    body.querySelectorAll('.qp[data-k], .qpx[data-k], .qrow[data-k]').forEach(el => {
      const k = el.dataset.k;
      if (!k) return;
      let e = _quoteIdx.get(k);
      if (!e) { e = { qp: [], qpx: [], qrow: [] }; _quoteIdx.set(k, e); }
      if (el.classList.contains('qp')) e.qp.push(el);
      else if (el.classList.contains('qpx')) e.qpx.push(el);
      else if (el.classList.contains('qrow')) e.qrow.push(el);
    });
  }
  /* v763：批量 paintQuote rAF 分片（每帧 12 品种），削同步 DOM 更新尖峰 */
  function _paintBatch(keysArr, perFrame) {
    const pf = perFrame || 12;
    if (!keysArr || !keysArr.length) return;
    let i = 0;
    const step = () => {
      const end = Math.min(i + pf, keysArr.length);
      for (; i < end; i++) {
        try { paintQuote(keysArr[i], QuoteHub.get(keysArr[i])); } catch (e) {}
      }
      if (i < keysArr.length) {
        if (w.requestAnimationFrame) w.requestAnimationFrame(step);
        else setTimeout(step, 16);
      }
    };
    step();
  }

  function paintQuote(k, q) {
    if (!q || q.price == null) return;
    const pct = q.pct == null ? 0 : +q.pct;
    /* v288：0.00% 既不算涨也不算跌，徽章用灰底（对齐目标自选页）。 */
    const flat = Math.abs(pct) < 0.005;
    const up = pct >= 0;
    /* v284【陈旧标记】报价对象带 at（取到该价格的时间）。
     * 批量接口被限流时 batchQuote 会整批失败，缓存里的旧价就一直挂着不动 ——
     * 以前只能靠左上角那个 8px 的「上次」小字，用户看到的是「价格不刷新」。
     * 现在：>3 分钟没更新 → 标「延迟」（比「上次」更明确，且会随时间自动出现）。 */
    const age = q.at ? (Date.now() - q.at) : 0;
    const stale = age > 180000;
    /* v763：优先走索引缓存（0 次 querySelectorAll），未建索引时降级回全文档查询 */
    const _idx = _quoteIdx.get(k);
    const qpEls = _idx ? _idx.qp : $$(`.qp[data-k="${cssq(k)}"]`);
    qpEls.forEach(el => {
      el.textContent = U.changeLabel(k, q);
      /* v241【关键 bug】原来只清 up/down，忘了清 snap ——
       * 实时报价回来后 class 仍是 "qp snap up"，.qp.snap::after 继续显示「上次」，
       * 要等 120 秒整页 renderMarket() 重建 DOM 才消失（用户：一两分钟才消除）。
       * 数据其实早就是实时的，只是这个标签赖着不走。 */
      /* v361【休市不再挂「上次」】休市品种显示的本就是上一交易日收盘价，
       * 列表里已经有「休市 / 收盘价」灰标，再挂一个「上次」（首屏落盘快照
       * 标记）会让人误以为数据没刷新（用户 11-15 反馈整页都是「上次」）。
       * 只在「交易中却没拿到新价」时才提示：snap=冷启动占位、snap-old=延迟。 */
      let _closedNow = false;
      try {
        const _st = w.Session && w.Session.state ? w.Session.state(k) : null;
        _closedNow = !!(_st && !_st.open);
      } catch (e) {}
      el.className = el.className.replace(/\b(up|down|flat|snap|snap-old)\b/g, '').trim()
        + ' ' + (flat ? 'flat' : (up ? 'up' : 'down'))
        + (!_closedNow && (q.snapped || stale) ? (stale ? ' snap-old' : ' snap') : '');
      el.title = stale ? ('上次更新 ' + hhmm(q.at) + '（已 ' + Math.round(age / 60000) + ' 分钟未刷新）') : '';
    });
    const qpxEls = _idx ? _idx.qpx : $$(`.qpx[data-k="${cssq(k)}"]`);
    qpxEls.forEach(el => { el.textContent = U.fmt(k, q.price); });
    /* 暗盘价先到、主报价后到时，基差会是空的；这里补算一次，
     * 否则用户看到的永远是「暗盘 20.00」而没有对比。 */
    const altNow = S.alt[k];
    if (altNow && altNow.spread == null && altNow.kind === 'hl' && q.price) {
      const a2 = U.get(k);
      const sameUnit = !/^(元|韩元|日元|HKD|港元)$/.test((a2 && a2.unit) || '');
      if (sameUnit && altNow.price) {
        let sp = (altNow.price - q.price) / q.price * 100;
        if (Math.abs(sp) <= 8) { altNow.spread = sp; patchAlt(k); }
      }
    }
    const qrowEls = _idx ? _idx.qrow : $$(`.qrow[data-k="${cssq(k)}"]`);
    qrowEls.forEach(el => {
      el.classList.toggle('is-up', up);
      el.classList.toggle('is-down', !up);
      // 合成价逐条标注：抓不到该品种实时报价时，用相关标的推算出的价格。
      // 以前只有全局「在线/离线」一个标识，逐行看不出哪个数是算出来的。
      const syn = el.querySelector('.mk-syn');
      if (syn) syn.hidden = !q.synthetic;
    });
  }
  const cssq = (k) => (w.CSS && CSS.escape ? CSS.escape(k) : String(k).replace(/"/g, '\\"'));

  function allNewsKeys() {
    const set = new Set();
    S.news.forEach(n => {
      (n.direct || []).forEach(x => set.add(x.k));
      (n.cn || []).forEach(x => set.add(x.k));
    });
    return Array.from(set);
  }
  /* ---------------- 归因分类：事件 vs 行情播报 ----------------
   * 用户原话：「有时候归因会归到一条新闻，这条新闻写的是这个商品跌幅扩大多少、
   * 或者说它跳水，这个就不是原因。原因应该是像『原油大涨 → 美伊冲突加剧』
   * 这种具体的事情。」
   *
   * 以前 newsFor() 只看「这条快讯有没有提到这个品种」，于是
   * 「布油跌幅扩大至 3%」这种**结果播报**被当成**原因**挂上去，
   * 等于用行情解释行情，逻辑上是循环论证。
   *
   * 现在先分类：
   *   cause   有事件主语（冲突/制裁/OPEC 减产/降息/库存/财报…）→ 可以当催化剂
   *   echo    只是行情播报（跌超/涨超/跌幅扩大/失守/跳水…）→ 这是结果，不是原因
   *   neutral 两样都不像 → 不参与归因（宁缺勿滥，宁可显示「未归因」）
   */
  const EVENT_RE = new RegExp([
    // 地缘 / 突发
    '冲突|战争|开战|交火|空袭|袭击|导弹|无人机|爆炸|枪击|恐袭|政变|骚乱|抗议|罢工',
    '停火|和谈|谈判|会谈|会晤|峰会|访问|访华|访美|出访|制裁|禁运|封锁|扣押|驱逐|断交',
    '声明|警告|威胁|最后通牒|制裁名单|黑名单',
    // 宏观 / 央妈
    '美联储|鲍威尔|FOMC|议息|利率决议|降息|加息|非农|CPI|PPI|PCE|通胀|GDP|PMI',
    '失业率|零售销售|消费者信心|财政|预算|债务上限|政府关门|停摆|缩表|量化宽松|QE',
    // 能源 / 大宗供给
    'OPEC|欧佩克|减产|增产|产量|钻井|库存|EIA|API|出口|进口|关税|加征|豁免|配额|招标|拍卖',
    // 公司 / 信用
    '财报|业绩|营收|利润|指引|下调|上调|评级|并购|收购|重组|破产|违约|回购|增持|减持',
    'IPO|上市|退市|罚款|调查|起诉|禁令|许可证|召回',
    // 官方动作 / 日程
    '公布|发布|数据显示|会议纪要|讲话|提名|任命|辞职|当选|选举|公投|法案|签署|批准|否决'
  ].join('|'));

  const ECHO_RE = new RegExp([
    '(跌幅|涨幅)(扩大|收窄|缩窄|回落)',
    '跌超|涨超|跌逾|涨逾|跌近|涨近|暴跌|暴涨|大跌|大涨|急跌|急涨|跳水|闪崩|崩盘',
    '直线拉升|直线跳水|快速拉升|快速下跌|短线下挫|短线拉升|迅速跳水|迅速拉升',
    '走低|走高|回落|反弹|冲高|下探|上攻|拉升|下挫|上行|下行',
    '失守|跌破|站上|升破|收复|突破|刷新.{0,4}(高|低)',
    '创.{0,8}(新高|新低|最大单日|盘中新)',
    '日内(涨|跌)|盘中(涨|跌)|现(涨|跌)|报\\d|涨至|跌至|收涨|收跌|高开|低开|平开',
    '涨停|跌停|封板', '(涨|跌)\\s*\\d+(\\.\\d+)?%'
  ].join('|'));

  /* v100：把「事件主语」和「因果连接」单独拆出来。
   *
   * 用户口径（11-06 09:49）：「再核查一次归因 是否是归因到具体新闻 而不是那种
   * 黄金下跌归因到黄金下跌5%的这种新闻 还是要具体的事件 因为什么什么事件引发黄金下跌」。
   *
   * 旧实现的漏洞：EVENT_RE 里有「数据显示 / 公布 / 讲话」这类**泛动作词**，
   * 而且 cause 优先于 echo —— 于是「数据显示黄金下跌5%」被判成原因，
   * 用它去解释同一条黄金下跌，等于换了个句式的循环论证。
   *
   * 新判据（先看有没有行情描述，再问有没有真正的事件主体）：
   *   ① 不含行情描述 → 有事件词就是 cause，否则 neutral
   *   ② 含有行情描述 → 必须同时有「事件主体」或「因果连接」才算 cause，
   *      否则一律 echo（只是结果播报，不参与归因）
   * 这样「黄金下跌5%」「数据显示黄金下跌5%」都判 echo；
   * 「黄金下跌5%，因美联储降息」「布油跌3%，OPEC宣布减产」判 cause。 */
  const EVENT_SUBJECT = /(美联储|FOMC|欧洲央行|日本央行|英国央行|中国央行|人民银行|央行|OPEC|欧佩克|伊朗|以色列|俄罗斯|乌克兰|美国|中国|欧盟|特朗普|鲍威尔|沙特|胡塞|财报|业绩|非农|CPI|PPI|PCE|GDP|PMI|EIA|API|库存|产量|减产|增产|制裁|关税|袭击|冲突|停火|降息|加息|决议|声明|宣布|辞职|当选|法案|协议|收购|并购|破产|违约|回购|增持|减持|草案|投票|通过|谈判|会议|选举)/;
  const CAUSAL_LINK = /因为|由于|受.{0,12}(影响|拖累|提振|打压|推动)|导致|引发|推动|拖累|提振|打压|刺激|在.{0,14}(之际|背景下)/;

  /* v862【异动归因防同义反复 · 纯行情播报硬过滤】
   * 现场：某商品短窗大幅波动被归因到一条纯行情播报标题（只有直线拉升/大涨超N%等走势描述），
   * 而不是驱动它的外部事件——用涨跌解释涨跌是同义反复。
   * 旧 newsKind 把 title+brief+summary+text 拼成一段：标题是纯行情、正文尾部带一句
   * 外部事件描述也会判成 cause，本地 newsFor 与 LLM collectRawNews 候选池都会放进来。
   * 现在：标题命中价格走势描述且不含因果/外部事件词 → 判为纯行情播报（echo），
   * 在公共候选层直接剔除，不进本地归因与 LLM 候选；标题带明确事件的不受影响。 */
  const PRICE_ACTION_RE = /直线拉升|直线跳水|快速拉升|快速下跌|短线拉升|短线下挫|迅速拉升|迅速跳水|大幅拉升|大幅下挫|持续拉升|持续走低|震荡走高|震荡走低|冲高回落|拉升|跳水|闪崩|崩盘|飙升|暴涨|暴跌|大涨|大跌|急涨|急跌|涨超|跌超|涨逾|跌逾|涨幅|跌幅|走高|走低|回落|反弹|冲高|下探|上攻|下挫|上行|下行|失守|跌破|站上|升破|收复|突破|刷新.{0,4}(高|低)|创.{0,8}(新高|新低)|涨停|跌停|现报|现涨|现跌|日内(?:涨|跌|一度)|盘中(?:涨|跌)|(?:涨|跌)\s*\d+(?:\.\d+)?%|涨至|跌至|收涨|收跌|高开|低开|平开|触及/;
  const EXTERNAL_CAUSE_RE = /因|因为|由于|受.{0,12}(?:刺激|影响|拖累|提振|打压|推动)|导致|引发|推动|拖累|提振|打压|刺激|宣布|计划|签署|关税|政策|央行|美联储|数据|财报|地缘|冲突|战争|开战|袭击|空袭|导弹|无人机|爆炸|政变|骚乱|抗议|停火|和谈|谈判|制裁|禁运|封锁|断交|库存|产量|减产|增产|罢工|决议|加息|降息|议息|非农|CPI|PPI|PCE|GDP|PMI|公布|发布|法案|选举|局势|危机/;
  function isPurePriceFlash(n) {
    /* 只看标题：归因卡片/按钮展示的就是标题，正文尾部的事后注释不能把一个
     * 纯价格波动的标题「洗」成事件稿；标题同时含事件/因果词的仍按事件稿处理。 */
    const t = String((n && n.title) || '');
    if (!t) return false;
    return PRICE_ACTION_RE.test(t) && !EXTERNAL_CAUSE_RE.test(t);
  }

  /* v863【异动归因精度升级】二手行情复述降权（不删除）：
   * 标题同时命中价格走势描述 + 「受…影响/刺激/拖累…」因果引述 + 涨跌动词
   * （典型：受某消息影响，某资产飙升/大跌N%）→ 二手行情复述，信息量低于一手原发事件；
   * 不直接删（防止真缺一手稿时无归因可用），只在候选排序中降权到一手原发之后。 */
  const RECAP_CAUSE_RE = /受.{0,16}(?:消息|预期|传闻|数据|政策|关税|决议|事件)?(?:影响|刺激|拖累|提振|打压|推动)/;
  const RECAP_MOVE_RE = /飙升|大涨|大跌|暴跌|拉升|跳水|涨超|跌超|急涨|急跌|走低|走高|回落|反弹|涨幅|跌幅|上涨|下跌/;
  function isSecondhandRecap(n) {
    const t = String((n && n.title) || '');
    if (!t) return false;
    return PRICE_ACTION_RE.test(t) && RECAP_CAUSE_RE.test(t) && RECAP_MOVE_RE.test(t);
  }
  /** v863：一手原发优先排序——非二手复述在前（同档按 ts 倒序），二手复述降权在后 */
  /* v864【异动归因精度升级 2】远期预测/研报观点剔除 + S/A 一手事件 180 分钟回溯窗：
   * ① 机构远期目标价/研报观点（含 预计|预测|料将|目标价|看涨至|看跌至，且含 明年|后年|年底|未来…年
   *    或年份明显晚于当前年）不能解释当下的分钟级异动 → 不作为 cause 候选；
   * ② S/A 级一手原发事件回溯窗放宽至 180 分钟（普通 B/C 维持 withinMin 默认 25 分钟）。
   * 排序：S/A 一手原发(0) > 普通一手原发(1) > 二手行情复述(2) > 远期预测(3，防御性沉底)。 */
  const LONG_LOOKBACK_MIN = 180;
  const FORECAST_VIEW_RE = /预计|预测|料将|目标价|看涨至|看跌至/;
  const FORECAST_FAR_RE = /明年|后年|年底|未来.{0,6}年/;
  function isForwardForecast(n) {
    const t = String((n && n.title) || '');
    if (!t || !FORECAST_VIEW_RE.test(t)) return false;
    if (FORECAST_FAR_RE.test(t)) return true;
    const cur = new Date().getFullYear();
    const re = /(20\d{2})\s*年/g;
    let m;
    while ((m = re.exec(t))) { if (parseInt(m[1], 10) > cur) return true; }
    return false;
  }
  function isSAPrimaryEvent(n) {
    if (!n) return false;
    const lv = String(n.level || '').toUpperCase();
    if (lv !== 'S' && lv !== 'A') return false;
    return !isPurePriceFlash(n) && !isForwardForecast(n) && !isSecondhandRecap(n);
  }
  function attributionRank(n) {
    if (isForwardForecast(n)) return 3;      // 远期预测：不作为归因候选
    if (isSecondhandRecap(n)) return 2;      // 二手行情复述
    return isSAPrimaryEvent(n) ? 0 : 1;      // S/A 一手原发 0，普通一手原发 1
  }
  function causeWindowOk(n, withinMin, now) {
    const t = Number(n && n.ts) || 0;
    const cur = now || Date.now();
    const shortFrom = cur - (withinMin || 25) * 60000;
    const longFrom = cur - LONG_LOOKBACK_MIN * 60000;
    if (t >= shortFrom) return true;
    return t >= longFrom && isSAPrimaryEvent(n);
  }
  function rankPrimaryFirst(list) {
    return list.slice().sort((a, b) =>
      attributionRank(a) - attributionRank(b) || ((b.ts || 0) - (a.ts || 0)));
  }

  function newsKind(n) {
    /* v862：标题即纯行情播报 → 直接 echo（不被正文里的事件词洗白） */
    if (isPurePriceFlash(n)) return 'echo';
    /* v864：远期预测/研报观点不参与归因（neutral） */
    if (isForwardForecast(n)) return 'neutral';
    const t = [n && n.title, n && n.brief, n && n.summary, n && n.text].filter(Boolean).join(' ');
    if (!t) return 'neutral';
    const echo = ECHO_RE.test(t);
    const event = EVENT_RE.test(t);
    if (!echo) return event ? 'cause' : 'neutral';
    /* 有行情描述：只有带上真正的事件主体 / 因果连接，才算原因。
     * 双保险最硬的组合先判：明确因果词 + 具体事件主体，即使没撞上
     * EVENT_RE 的泛动作词（如「伊朗局势推动黄金涨超2%」）也算原因。 */
    if (CAUSAL_LINK.test(t) && EVENT_SUBJECT.test(t)) return 'cause';
    if (event && (EVENT_SUBJECT.test(t) || CAUSAL_LINK.test(t))) return 'cause';
    return 'echo';
  }

  function newsFor(key, withinMin, kinds) {
    const now = Date.now();
    const wantCause = !kinds || kinds.indexOf('cause') >= 0;
    // 只用真实抓取的快讯做归因：演示/示例条目不能把一次真实异动「归因」到编造新闻上
    const list = S.news.filter(n => n.live === true && dupVisible(n)
      && [...(n.direct || []), ...(n.us || []), ...(n.cn || []), ...(n.hk || [])].some(x => x.k === key)
      && (!kinds || kinds.indexOf(newsKind(n)) >= 0)
      /* v862：纯行情播报不得作为归因候选（仅在明确查 echo 时保留给「只有播报」提示） */
      && !((!kinds || kinds.indexOf('echo') < 0) && isPurePriceFlash(n))
      /* v864：远期预测不作 cause 候选 */
      && !(wantCause && isForwardForecast(n))
      /* v864：cause 查询用 causeWindowOk——S/A 一手原发 180 分钟窗，其余维持 withinMin */
      && (wantCause ? causeWindowOk(n, withinMin, now) : ((n.ts || 0) >= now - (withinMin || 25) * 60000)));
    /* v863/v864：本地归因候选同口径排序——S/A 一手 > 普通一手 > 二手复述 */
    return rankPrimaryFirst(list);
  }

  /* ================= v495【异动按需AI归因·无状态】 =================
   * 彻底独立于已下线的全量AI贴标：只在真实异动(alarm && !stale)触发时，
   * 异步捞最近25分钟原始快讯→调无状态Worker端点→命中则原地升级归因卡片。
   * 本地 newsCause() 仍0ms占位，AI是"稍后追一行字"，不影响报警实时性。 */
  var AI_EXPLAIN_URL = 'https://macropulse-api.pages.dev/__anomaly/explain';
  var aiCoolMap = {};              // key → {t, matched, dir}
  var aiNotified = {};   // v500: 已发过AI归因通知的品种 → {key: ts}，避免重复
  var AI_STORE_KEY = 'mm_ai_cause_v497';  // v501: 改localStorage,APP杀进程后归因仍可复用
  var AI_TTL = 2 * 3600 * 1000;             // v501: 归因复用窗口2小时(同一事件半天内归因不变)
  /* v497: 归因结果+冷却同步sessionStorage(30分钟有效),刷新页面后回填,避免误刷丢失 */
  function aiPersist() {
    try {
      /* v501: 先读回已有缓存,避免某品种暂不在activeAlerts时(如APP刚重启)被清掉 */
      var merged = {};
      try {
        var prev = JSON.parse(localStorage.getItem(AI_STORE_KEY) || '{}');
        Object.keys(prev.causes || {}).forEach(k => {
          var c = prev.causes[k];
          if (c && Date.now() - (c.at || 0) <= AI_TTL) merged[k] = c;
        });
      } catch (e) {}
      Object.keys(S.activeAlerts || {}).forEach(k => {
        var a = S.activeAlerts[k];
        if (a && (a.aiFrom === 'ai' || a.aiChecked)) {
          merged[k] = { aiFrom: a.aiFrom, aiChecked: a.aiChecked, aiCause: a.aiCause,
            cause: a.cause, status: a.status, dir: (a.chg >= 0 ? 'up' : 'down'),
            at: a.aiAt || Date.now() };
        }
      });
      var out = { t: Date.now(), cool: aiCoolMap, causes: merged };
      localStorage.setItem(AI_STORE_KEY, JSON.stringify(out));
    } catch (e) {}
  }
  function aiRestore() {
    try {
      var raw = localStorage.getItem(AI_STORE_KEY); if (!raw) return;
      var d = JSON.parse(raw);
      if (!d || Date.now() - (d.t || 0) > AI_TTL) { localStorage.removeItem(AI_STORE_KEY); return; }
      aiCoolMap = d.cool || {};
      Object.keys(d.causes || {}).forEach(k => {
        var a = S.activeAlerts && S.activeAlerts[k]; if (!a) return;
        var c = d.causes[k];
        if (Date.now() - (c.at || 0) > AI_TTL) return;
        a.aiFrom = c.aiFrom; a.aiChecked = c.aiChecked; a.aiCause = c.aiCause;
        a.cause = c.cause; a.status = c.status; a.aiAt = c.at;
      });
    } catch (e) {}
  }
  /* v501【持续异动归因复用】APP被杀期间异动已发生、重启后只看到"跌幅扩大"时:
   * 若localStorage里同品种+同方向+2h内有归因 → 直接复用(挂回r),不重复调AI;
   * 否则 → 触发一次AI归因(force),完成后补发带归因通知。
   * 用户口径:同一事件的归因半天内不变,只有归因变化才需重新分析。 */
  function aiReuseOrFetch(r) {
    if (!r || r.kind === 'news' || r.status === 'quiet') return;
    var key = r.key, dir = r.chg >= 0 ? 'up' : 'down';
    // 已有归因(内存里)→不重复
    if (r.aiPending || r.aiFrom === 'ai' || (r.cause && r.aiCause)) return;
    var cached = null;
    try {
      var raw = localStorage.getItem(AI_STORE_KEY);
      if (raw) {
        var d = JSON.parse(raw);
        var c = d.causes && d.causes[key];
        if (c && Date.now() - (c.at || 0) <= AI_TTL && c.dir === dir && c.aiFrom === 'ai' && c.cause) {
          cached = c;
        }
      }
    } catch (e) {}
    if (cached) {
      // 复用缓存归因,不调AI
      r.cause = cached.cause; r.aiCause = cached.aiCause;
      r.aiFrom = 'ai'; r.aiChecked = true; r.aiAt = cached.at;
      r._aiReused = true;
      try { aiPersist(); } catch (e) {}
      return;
    }
    // 无缓存/方向变了/过期 → 触发一次归因(force跳过冷却,非首次→会补发通知)
    try { requestAnomalyAI(r, true, false); } catch (e) {}
  }

  var aiQueue = [];                // 轻量排队(长度4)
  var aiRunning = 0;               // 当前并发数(上限2)
  var AI_MAX_CONC = 2, AI_QUEUE_MAX = 4;

  /* v128【异动归因候选·宏观核心品种全局事件兜底】：
   * 宏观核心品种（DXY/GOLD/US10Y/BRENT/WTI/SPX/NDX）的 LLM 候选池必须无条件包含时间窗内
   * 全部 S/A 级「地缘 / 政治事件 / 宏观突发」全局事件——不能因为快讯是全局事件（noAsset=true、
   * 未硬映射到具体品种代码）或只是 B 级而被 ①硬映射筛选 / ②S/A 配额挤出候选池。
   * 语义因果判断交给 LLM（系统提示已允许一级宏观/地缘传导）。 */
  var MACRO_CORE_KEYS = { DXY: 1, GOLD: 1, US10Y: 1, BRENT: 1, WTI: 1, SPX: 1, NDX: 1 };
  function isMacroGlobalEvent(n) {
    if (!n) return false;
    var lv = String(n.level || '').toUpperCase();
    if (lv !== 'S' && lv !== 'A') return false;
    if (n.noAsset === true) return true;
    var cat = String(n.cat || '');
    return /地缘|政治事件|宏观|突发/.test(cat);
  }
  /** 分层捞取25条:①品种直接命中的cause ①-b宏观核心品种无条件纳入S/A地缘政治宏观突发全局事件
   *  ②全市场S/A非echo ③B级非echo补齐 */
  function collectRawNews(key, withinMin, limit) {
    limit = limit || 25;
    var now = Date.now();
    var from = now - (withinMin || 25) * 60000;
    var longFrom = now - LONG_LOOKBACK_MIN * 60000;
    var pool = S.news.filter(n => n.live === true && dupVisible(n)
      && !isPurePriceFlash(n) && !isForwardForecast(n) && newsKind(n) !== 'echo'
      /* v864：S/A 一手原发可回溯 180 分钟；普通快讯维持 withinMin */
      && ((n.ts || 0) >= from || ((n.ts || 0) >= longFrom && isSAPrimaryEvent(n))));
    /* v863/v864：S/A 一手原发 > 普通一手原发 > 二手复述（同档 ts 倒序） */
    pool.sort((a, b) => attributionRank(a) - attributionRank(b)
      || (b.ts || 0) - (a.ts || 0));
    var picked = [], used = {};
    function take(n) { if (n && !used[n.id || n.ts]) { used[n.id || n.ts] = 1; picked.push(n); } }
    // ① 品种直接命中的cause(用newsFor口径,含hk)
    newsFor(key, withinMin, ['cause']).forEach(take);
    // ①-b 宏观核心品种：所有 S/A 级地缘/政治事件/宏观突发全局事件无条件进候选池
    if (MACRO_CORE_KEYS[String(key || '').toUpperCase()]) {
      pool.filter(isMacroGlobalEvent).forEach(take);
    }
    // ② 全市场 S/A 级非echo
    pool.filter(n => n.level === 'S' || n.level === 'A').forEach(take);
    // ③ B级及其它非echo补齐
    pool.forEach(take);
    /* v863/v864：最终候选按 rank 分桶稳定分区——S/A 一手 > 普通一手 > 二手（不删除，仅二手时仍兜底） */
    var buckets = [[], [], []];
    picked.forEach(function (n) {
      var r = attributionRank(n); if (r < 0 || r > 2) r = 1;
      buckets[r].push(n);
    });
    return buckets[0].concat(buckets[1], buckets[2]).slice(0, limit).map((n, i) => ({
      idx: i, id: n.id || '', time: new Date(n.ts).toTimeString().slice(0, 5),
      title: String(n.title || '').slice(0, 120), level: String(n.level || '')
    }));
  }

  /** 归因调度:冷却+并发+队列 */
  function requestAnomalyAI(r, force, fromAlert) {
    if (!r || r.kind === 'news' || r.status === 'quiet') return null;
    var key = r.key;
    var dir = r.chg >= 0 ? 'up' : 'down';
    var now = Date.now();
    var c = aiCoolMap[key];
    if (c) {
      var coolMs = c.matched ? 20 * 60000 : 5 * 60000;
      // matched:true 且方向反转 → 破冷却(新方向的新异动应重新归因)
      var reversed = c.matched && c.dir !== dir;
      if (!reversed && now - c.t < coolMs && !force) return;
    }
    var news = collectRawNews(key, 25, 25);
    if (!news.length) return null;   // 25分钟内无可用快讯→不调LLM(省调用)
    var job = { key: key, name: r.name || U.name(key), direction: dir, chg: r.chg, news: news, fromAlert: !!fromAlert };
    // 同品种去重:队列/运行中已有则跳过
    if (aiQueue.some(x => x.key === key)) return null;
    if (aiRunning >= AI_MAX_CONC) {
      if (aiQueue.length < AI_QUEUE_MAX) aiQueue.push(job);
      return null;
    }
    return runAnomalyAI(job);
  }
  function _aiNext() {
    if (aiRunning < AI_MAX_CONC && aiQueue.length) {
      var j = aiQueue.shift(); if (j) runAnomalyAI(j);
    }
  }
  function runAnomalyAI(job) {
    aiRunning++;
    // v496: 标记"AI归因中",让渲染层显示复核状态(仅前端内存,不写KV)
    try {
      var _act0 = S.activeAlerts && S.activeAlerts[job.key];
      if (_act0) { _act0.aiPending = true; applyAnomalyCause(_act0); }
    } catch (e) {}
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var tm = setTimeout(() => ctl && ctl.abort(), 15000);
    return fetch(AI_EXPLAIN_URL, { method: 'POST', signal: ctl ? ctl.signal : undefined,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: job.name, direction: job.direction, chg: job.chg,
        news: job.news }) })
      .then(r => r.ok ? r.json() : Promise.reject())
      .then(d => {
        if (!d) return;
        var matched = !!d.matched;
        aiCoolMap[job.key] = { t: Date.now(), matched: matched, dir: job.direction };
        var act0 = S.activeAlerts && S.activeAlerts[job.key];
        if (act0) {
          act0.aiPending = false;
          act0.aiChecked = true;   // AI正常返回(区分于超时)
          if (!matched) { applyAnomalyCause(act0); aiPersist(); return d; }  // 未命中:显示"AI已排查",供通知合并
        }
        if (!matched) return d;   // matched:false 保留本地兜底,不改卡片;返回d供通知合并
        // idx → 真实newsId/news title 映射,原地升级归因
        var src = job.news[Number(d.idx)];
        if (!src) return;
        var act = S.activeAlerts && S.activeAlerts[job.key];
        if (!act) return;
        var aiSum = String(d.summary || '').slice(0, 28);
        act.aiFrom = 'ai';       // v496: 标记AI来源,渲染AI微标
        // 按钮文字用LLM的精准摘要,点开仍指向真实新闻(newsTitle保留原文)
        act.cause = { id: src.id, title: aiSum || src.title, newsTitle: src.title };
        act.status = 'attributed';
        act.aiCause = aiSum;
        act.aiAt = Date.now();
        applyAnomalyCause(act); aiPersist();
        /* v500【持续异动补发AI通知】onAlert那条通知在AI返回前已发(本地文案);
         * 这里AI命中后补发一条带归因的通知。2.5s合并只覆盖首次触发,
         * 持续异动(syncAlerts路径)靠这里让用户看到AI归因进了通知栏。
         * 节流: 同品种20分钟内只补发一次(与aiCoolMap匹配冷却一致)。 */
        try {
          var _lastN = aiNotified[job.key] || 0;
          if (!job.fromAlert && Date.now() - _lastN > 20 * 60000) {
            aiNotified[job.key] = Date.now();
            sysNotify('AI归因 · ' + job.name,
              alarmWords(act) + ' · AI归因：' + aiSum,
              'mm-anom-ai-' + job.key, 'anom');
          }
        } catch (e) {}
        return d;   // v497: 供通知栏2.5s合并消费
      })
      .catch(() => {
        // 超时/失败静默:清pending但不设aiChecked(区别于正常未命中)
        try { var a = S.activeAlerts && S.activeAlerts[job.key]; if (a) { a.aiPending = false; applyAnomalyCause(a); } } catch (e) {}
        aiCoolMap[job.key] = { t: Date.now(), matched: false, dir: job.direction };
        aiPersist();
        return null;
      })
      .finally(() => { clearTimeout(tm); aiRunning--; _aiNext(); });
  }
  /** 原地升级归因区:找到该品种卡片,替换归因文案,不整页重绘 */
  function applyAnomalyCause(act) {
    try {
      if (S.tab === 'radar' && typeof renderRadar === 'function') renderRadar(radar ? Object.values(radar.state) : [], radar);
      else if (typeof syncAlerts === 'function') syncAlerts(radar);
    } catch (e) {}
  }

  /** 这条异动有没有「只是行情播报」的快讯（用于 UI 解释为什么没归因） */
  function newsEchoOnly(key, withinMin) {
    return newsFor(key, withinMin, ['cause']).length === 0
      && newsFor(key, withinMin, ['echo']).length > 0;
  }

  /* ---------------- Ticker ---------------- */
  async function renderTicker() {
    const track = $('#tickerTrack');
    const keys = U.TICKER_DEFAULT.concat(U.TICKER_DEFAULT);
    track.innerHTML = keys.map(k => `
      <button class="tk" data-k="${esc(k)}">
        <span class="tk-n">${esc(U.name(k))}</span>
        <span class="tk-p qpx" data-k="${esc(k)}">--</span>
        <span class="tk-c qp" data-k="${esc(k)}">--</span>
      </button>`).join('');
    track.onclick = (e) => {
      const b = e.target.closest('.tk');
      if (b) openSheet(b.dataset.k);
    };
    await QuoteHub.refresh(U.TICKER_DEFAULT);
  }

  /* ---------------- 快讯流 ---------------- */
  function chip(k) {
    const a = U.get(k);
    if (!a) return '';
    const g = U.grp(k);
    const nm = a.short || a.name;
    // 名称本身已含分组名（美债10Y / 美债）就不重复标注
    const showG = !(g.label && nm.indexOf(g.label) === 0);
    return `<button class="chip" data-k="${esc(k)}">
      <span class="chip-n">${esc(nm)}</span>
      ${showG ? `<span class="chip-g" style="color:${gColor(g)}">${esc(g.label)}</span>` : ''}
    </button>`;
  }

  const LVCLS = { S: 'lv-s', A: 'lv-a', B: 'lv-b', C: 'lv-c' };

  /* ---------------- 防复发：非真实快讯一律打角标 ----------------
   * 真实抓取的快讯带 live: true（见 normItem）。
   * 任何没有 live 标记的条目（演示项、历史遗留的种子项等）
   * 都必须显示灰色「示例」角标，绝不能以真实新闻身份出现。
   * 演示数据额外用橙色「演示」角标区分。 */
  function liveBadge(n) {
    if (n && n.demo) {
      return '<span class="c-demo" title="这是编造的演示数据，不是真实新闻">演示数据</span>';
    }
    if (!n || n.live !== true) {
      return '<span class="c-sample" title="该条目未标记为真实抓取来源，可能是示例或历史残留，请自行核实">示例</span>';
    }
    /* 只描述「跌了多少/涨了多少」的快讯标成「播报」：
     * 它是行情的结果，不能拿去解释同一段行情（否则等于用结果当原因）。 */
    if (newsKind(n) === 'echo') {
      return '<span class="c-echo" title="这是行情播报（结果），不是事件原因，不参与异动归因">播报</span>';
    }
    return '';
  }

  /* ---------------- 新闻驱动异动：行情核对结果 ----------------
   * 新闻里出现「突然拉升 / 跳水 / 闪崩」这类表述时，会拿该品种的
   * 真实分钟线去核对（见 news-spike.js）。这里只展示核对结论：
   *   · 已验证 —— 30 分钟实际涨跌幅方向一致且幅度达标
   *   · 未印证 —— 新闻说得凶，但行情没这么走（仍保留新闻，只是不报警）
   * 没核对过（无数据/方向不明）就不显示角标，不制造噪音。 */
  function spikeBadge(n) {
    if (!n || !n.spike) return '';
    const ks = Object.keys(n.spike);
    if (!ks.length) return '';
    const okK = ks.filter(k => n.spike[k] && n.spike[k].ok === true);
    if (okK.length) {
      const v = n.spike[okK[0]];
      /* v629：旧缓存里的 spike.actual 是未 round 的原始浮点（如
       * 2.3058158615921602），直接拼接会显示 16 位小数。显示层统一
       * toFixed(2)，无论数据新旧都只显示两位小数。 */
      const _act = Number(v.actual);
      const s = (_act > 0 ? '+' : '') + (isFinite(_act) ? _act.toFixed(2) : '0.00') + '%';
      const w = v.win || 30;
      const via = v.reason === 'caught-by-radar' ? '行情雷达已先捕获' : `${w} 分钟行情核对`;
      return `<span class="c-spike ok" title="${esc(via)}，实际 ${s}，与新闻描述一致">行情已验证 ${s}</span>`;
    }
    const badK = ks.filter(k => n.spike[k] && n.spike[k].ok === false);
    if (badK.length) {
      return '<span class="c-spike no" title="新闻的涨跌描述与真实行情不符，仅作线索参考">行情未印证</span>';
    }
    return '';
  }

  /* ---------------- 可信度：来源署名 + 可核实入口 ----------------
   * 有 url → 直接给原文链接；没有 url → 给该源的快讯频道入口，
   * 明确标注是「频道页」而不是「原文」，不假装能点到单条原文。
   * 无论哪种，来源名都必须显示，让用户能自己核实这条消息。 */
  const SRC_CHANNEL = {
    '华尔街见闻': 'https://wallstreetcn.com/live/global',
    '金十数据': 'https://www.jin10.com/',
    '东方财富': 'https://kuaixun.eastmoney.com/',
    '新浪财经': 'https://finance.sina.com.cn/7x24/',
    '财联社': 'https://www.cls.cn/telegraph',
    '同花顺': 'https://news.10jqka.com.cn/realtimenews.html',
    '口罩哥KZG': 'https://www.laohu8.com/',
    '川普言论': 'https://rollcall.com/factbase/trump/search/'
  };

  // 来源名可能是合并后的多源串（'东方财富 / 同花顺'），取第一个能识别的
  function srcChannelOf(src) {
    const one = String(src || '').split(' / ')[0].trim();
    return SRC_CHANNEL[one] || '';
  }

  /* 来源标注：一律做成「站内按钮」而不是外链 <a>。
   * 用户要求：「点开链接不要跳到浏览器，也不要开新页面，
   *   就在这个 H5 里开个小窗，小窗有叉能关掉，尽量保持页内闭环。」 */
  function srcHTML(n, cls) {
    const src = esc(n.src || '未知来源');
    const url = n.url || srcChannelOf(n.src);
    if (url) {
      const label = n.url ? src + ' ↗' : src + ' · 频道页 ↗';
      const tip = n.url
        ? '在本页内打开原文（不跳浏览器）'
        : '该源没有提供这条的原文链接，在本页内打开它的快讯频道页自行核实';
      return `<button class="${cls} c-src-link" data-open="${esc(url)}"${n.url ? '' : ' data-ch="1"'} title="${tip}">${label}</button>`;
    }
    return `<span class="${cls}">${src}</span>`;
  }

  /* 列表时间窗（v804：S/A → 72h，B/C → 24h）。
   * 缓存池保留 72 小时；重点（S+A）、S 档、A 档按 72h 展示，
   * B/C 及其余普通快讯仍按 24h，避免普通稿历史堆积。
   * 「全部」= 72h 内 S/A + 24h 内 B（混合口径，均不含 C）。 */
  const LIST_WINDOW = 24 * 3600 * 1000;
  const KEY_WINDOW = 72 * 3600 * 1000;
  function newsWindowOf(n) {
    const lv = String((n && n.level) || '').toUpperCase();
    return (lv === 'S' || lv === 'A') ? KEY_WINDOW : LIST_WINDOW;
  }
  function inWindow(n) {
    return (n.ts || 0) >= Date.now() - newsWindowOf(n);
  }

  // 级别通过与否。「key」= 重点 = S 级 + A 级（默认视图）
  function passGrade(n) {
    if (S.grade === 'all') return n.level !== 'C';
    if (S.grade === 'key') return n.level === 'S' || n.level === 'A';
    return n.level === S.grade;
  }

  /* v831：按「指定 »仅标红状态»」判断单条是否放行（与 v104 口径一致：标红放行 + S 例外） */
  function passRedAt(n, on) {
    if (!on) return true;
    if (n.important) return true;
    return n.level === 'S';
  }
  /* v831：取某级别的仅标红状态（独立计数用）——当前级别读实时值；其他级别读各自记忆值，
   * 缺省回落默认态（B 开 / 其余关）。 */
  function redOnlyOfGrade(g) {
    if (g === S.grade) return !!S.redOnly;
    if (S.redOnlyByGrade && typeof S.redOnlyByGrade[g] === 'boolean') return S.redOnlyByGrade[g];
    return g === 'B';
  }

  /* 「标红闸」（v104）。
   *
   * 口径：平台自己标过红的才算候选 ——
   *   财联社 level=B / recommend=1、财联社深度 精选、见闻 score≥2、
   *   金十 important=1、东财 titleColor=3。
   * 但**分级规则亲手判到 S/A 的照放**：规则比平台更懂交易视角（指数 3% /
   *   商品 5% / 龙头 8% 那套），平台漏标不该连累它。
   * 「全部」档不受限 —— 那是回溯/审计入口，得能看见被筛掉了什么。
   */
  let redGate = { len: -1, grade: '', on: false };
  function redGateOn() {
    if (!S.redOnly) return false;
    /* 「全部」档不再放行全量：用户 11-06 明确「APP 里看到的只要看标红的」。
     * 全量审计交给本地池子/后台日志，不再放到前台。 */
    /* 失败自动放行：标红是「筛选器」，不是「自杀开关」。
     * 中转通道挂掉 / 首屏池子还是旧口径（important 全是 false）时，
     * 标红条数会掉到个位数甚至 0 —— 那就退回全量，宁可多几条也不能给空看板。 */
    if (redGate.len === S.news.length && redGate.grade === S.grade) return redGate.on;
    const since = Date.now() - LIST_WINDOW;
    let n = 0;
    for (let i = 0; i < S.news.length; i++) {
      const x = S.news[i];
      if (!x || (x.ts || 0) < since) continue;
      /* 只数「平台红标」——规则判的 A 不算，否则某天行情异动一堆 A，
       * 会把「红标通道其实挂了」这件事盖住。 */
      if (x.important) n++;
      if (n >= 8) break;
    }
    redGate = { len: S.news.length, grade: S.grade, on: n >= 8 };
    return redGate.on;
  }

  function passRed(n) {
    /* v831：当前视图的「仅标红」展示闸（纯前端过滤；规则 S 永不因平台漏标而被砍） */
    return passRedAt(n, S.redOnly);
  }

  // 来源 / 类别筛选（级别与时间窗在外面单独判）
  function matchCtx(n) {
    /* 按来源筛选：用户在源状态那一排点「金十数据 / 川普言论」，
     * 就只看这个源推的所有消息（用户口径：「像分类标签一样可以打开看到
     * 这两个源下的所有消息，但不是给他俩搞单独的分类标签」）。
     * 合并过的条目 src 是「金十数据 / 新浪财经」这种串，所以用包含匹配。 */
    if (S.srcFilter && String(n.src || '').indexOf(S.srcFilter) < 0) return false;
    if (S.topic !== 'all' && w.TOPICS.of(n).indexOf(S.topic) < 0) return false;
    return true;
  }

  function matchFilter(n) {
    return inWindow(n) && passGrade(n) && passRed(n) && matchCtx(n);
  }

  /* 重点视图底部的「C 级待复核」兜底区。
   * 用户口径：「万一有些比较重要的信息被误标 C 就不会直接看不见了」——
   * 分级是规则跑的，规则一定有漏网的；把 C 也列出来（弱化样式、单独一区、
   * 可折叠），误判就还有救，而不是直接消失在「全部」里。 */
  function matchFilterC(n) {
    return inWindow(n) && n.level === 'C' && matchCtx(n);
  }


  function renderGradeFilters() {
    /* 计数口径（v804/v831）：
     *   S/A（含重点）= 近 72 小时；B/C = 近 24 小时；全部 = 72h S/A + 24h B。
     * v831【各级别独立计数】每个胶囊按「该级别自身的仅标红状态」计算（B 默认开 → 只数标红 B；
     *   重点/S/A/全部默认关 → 数全量），互不串扰：停在哪一档都不影响其它档的角标。
     *   （v830 曾统一按当前档 S.redOnly 重算 → 看重点时 B 变全量 814、看 B 时重点/A 缩水。） */
    const now = Date.now();
    const cut24 = now - LIST_WINDOW;
    const cut72 = now - KEY_WINDOW;
    const cnt = { key: 0, S: 0, A: 0, B: 0, C: 0, all: 0 };
    const rKey = redOnlyOfGrade('key'), rS = redOnlyOfGrade('S'), rA = redOnlyOfGrade('A');
    const rB = redOnlyOfGrade('B'), rC = redOnlyOfGrade('C'), rAll = redOnlyOfGrade('all');
    S.news.forEach(n => {
      if (!n) return;
      const lv = String(n.level || '').toUpperCase();
      const ts = n.ts || 0;
      if (lv === 'S') {
        if (ts >= cut72 && passRedAt(n, rS)) cnt.S++;
        if (ts >= cut72 && passRedAt(n, rKey)) cnt.key++;
      } else if (lv === 'A') {
        if (ts >= cut72 && passRedAt(n, rA)) cnt.A++;
        if (ts >= cut72 && passRedAt(n, rKey)) cnt.key++;
      } else if (lv === 'B') {
        if (ts >= cut24 && passRedAt(n, rB)) cnt.B++;
      } else if (lv === 'C') {
        if (ts >= cut24 && passRedAt(n, rC)) cnt.C++;
      }
      if (lv !== 'C' && ts >= ((lv === 'S' || lv === 'A') ? cut72 : cut24) && passRedAt(n, rAll)) cnt.all++;
    });
    const in72 = S.news.filter(n => (n && (n.ts || 0) >= cut72) && passRedAt(n, rKey)).length;
    $$('#gradeFilters button').forEach(b => {
      const g = b.dataset.g;
      b.classList.toggle('on', g === S.grade);
      const tag = b.querySelector('b');
      if (tag) tag.textContent = cnt[g] != null ? cnt[g] : 0;
      // 「重点」/S/A 口径 72h；B/C 24h；全部混合口径，tooltip 写明避免误解（含各自仅标红状态）。
      if (g === 'key') b.title = `近 72 小时 S+A 级共 ${cnt.key} 条（仅标红 ${rKey ? '开' : '关'}；池内 72 小时 ${in72} 条；B/C 仍按 24 小时）`;
      if (g === 'S') b.title = `近 72 小时 S 级 ${cnt.S} 条（仅标红 ${rS ? '开' : '关'}）`;
      if (g === 'A') b.title = `近 72 小时 A 级 ${cnt.A} 条（仅标红 ${rA ? '开' : '关'}）`;
      if (g === 'B') b.title = `近 24 小时 B 级 ${cnt.B} 组（只算平台标红 ${rB ? '· 已开启' : '· 未开启'}，首屏 60 组）`;
      if (g === 'all') b.title = `近 72 小时 S/A + 近 24 小时 B 共 ${cnt.all} 条（不含 C，仅标红 ${rAll ? '开' : '关'}）`;
      if (g === 'C') b.title = `近 24 小时 C 级 ${cnt.C} 条 · 规则判低置信，默认不进信息流`;
    });
  }

  function renderTopicFilters() {
    const box = $('#topicFilters');
    const counts = {};
    S.news.forEach(n => {
      if (!inWindow(n) || !passGrade(n) || !passRed(n)) return;
      w.TOPICS.of(n).forEach(t => { counts[t] = (counts[t] || 0) + 1; });
    });
    const list = w.TOPICS.LIST.filter(t => t.id === 'all' || counts[t.id]);
    // 选中的类别即使暂时没有新条目也要留着，避免筛选条自己消失
    if (S.topic !== 'all' && !list.some(t => t.id === S.topic)) {
      list.push(w.TOPICS.LIST.find(t => t.id === S.topic));
    }
    box.innerHTML = list.map(t => {
      const n = t.id === 'all'
        ? S.news.filter(x => inWindow(x) && passGrade(x) && passRed(x)).length
        : (counts[t.id] || 0);
      return `<button data-t="${t.id}" class="${t.id === S.topic ? 'on' : ''}">${esc(t.label)}<b>${n}</b></button>`;
    }).join('');
    // 重绘会把横向滚动条拉回最左，这里把选中的类别滚回视野中央
    const act = box.querySelector('button.on');
    if (act) box.scrollLeft = Math.max(0, act.offsetLeft - box.clientWidth / 2 + act.offsetWidth / 2);
  }

  /* ---------------- 同事件折叠（父子卡片） ----------------
   * 用户口径（原话）：
   *   「开盘期间行情一直下挫，韩国股市下跌 2%，过几十分钟又出现下跌 5%，
   *    但它描述的都是韩国市场这个事情，可以做成子母卡片。
   *    页面上只留一张母卡片，右上角标一个气泡标签『3 条进展』，
   *    点击后下方平滑展开时间轴（13:31 跌达 2% → 13:37 扩大至 2%）。
   *    这样 35 条 A 级消息瞬间折叠成 5~8 个核心大事件。」
   *
   * 分组键 = 主标的 + 方向 + 4 小时时间桶。
   * 只折叠「行情递进」类（标题带百分比且方向明确），
   * 政策/公司类不折 —— 它们本来就是独立事件。
   */
  const EV_BUCKET = 4 * 3600 * 1000;

  /* ---------------- 同一商品涨跌：12 小时母卡（v91） ----------------
   * 用户口径（11-05）：「同一商品涨跌新闻12小时内只留母卡折叠」。
   *
   * 原来行情分组是「主标的 + 自然日」：同一商品的稿件常常挂到不同标的
   * （布伦特那条挂 BRENT+WTI、另一条只挂 WTI），一屏散着五六张
   * 「原油涨 / 原油跌 / 布油站上…」。
   * 现在按**标题里写明的商品名**归一（CM_ALIAS），12 小时会话窗内只留一张母卡，
   * 其余按时间排进子卡时间轴，点子卡能看完整详情（v87 已做）。
   *
   * 「12 小时」是会话窗而非自然日：以簇内最新一条为锚，往前 12 小时内
   * 都算同一波；超出的另起一张，24 小时回溯最多两张母卡。
   * 涨和跌不拆 —— 同一段行情的两个时点，时间轴里连着看才完整。 */
  const CM_WINDOW = 12 * 3600 * 1000;

  /* 商品别名 → 统一簇键。顺序即优先级：先具体品种，泛称「原油」放最后。
   * 只收有连续报价的商品；股指 / 汇率 / 个股 / 加密各有自己的通道。
   * **一个键 = 一个品种**：不按「化工品 / 油脂 / 黑色」这种板块合并 ——
   * 实跑踩过「郑商所丙烯大跌6%」和「苯乙烯跌停」被折进同一张 CHEM 母卡，
   * 那是四个不同商品，不是同一件事物（对齐总则 P6 资产本体）。
   * 以后冒出新品种，只在这里加一行，不用改判定逻辑。 */
  const CM_ALIAS = [
    [/布伦特|布油|Brent/i, 'BRENT'],
    [/WTI|美原油|美油/i, 'WTI'],
    [/液化石油气|LPG/i, 'LPG'],
    [/燃料油/i, 'FUELOIL'],
    [/沥青/i, 'BITUMEN'],
    [/天然气|LNG/i, 'NG'],
    [/动力煤/i, 'THERMALCOAL'],
    [/焦煤/i, 'COKINGCOAL'],
    [/焦炭/i, 'COKE'],
    [/铁矿石|铁矿/i, 'IRON'],
    [/螺纹钢/i, 'REBAR'],
    [/热卷/i, 'HRC'],
    [/不锈钢/i, 'STAINLESS'],
    [/黄金|金价|沪金|XAU/i, 'GOLD'],
    [/白银|银价|沪银/i, 'SILVER'],
    [/沪铜|伦铜|COMEX\s*铜|铜价|国际铜/i, 'COPPER'],
    [/沪铝|氧化铝/i, 'ALUMINUM'],
    [/沪镍|镍价/i, 'NICKEL'],
    [/沪锌/i, 'ZINC'],
    [/沪铅/i, 'LEAD'],
    [/沪锡/i, 'TIN'],
    [/碳酸锂/i, 'LITHIUM'],
    [/工业硅|多晶硅/i, 'SILICON'],
    [/纯碱/i, 'SODA'],
    [/玻璃/i, 'GLASS'],
    [/甲醇/i, 'METHANOL'],
    [/PTA|精对苯二甲酸/i, 'PTA'],
    [/乙二醇/i, 'EG'],
    [/聚丙烯/i, 'PP'],
    [/聚乙烯/i, 'PE'],
    [/塑料|PVC/i, 'PVC'],
    [/苯乙烯/i, 'STYRENE'],
    [/纯苯/i, 'BENZENE'],
    [/丙烯/i, 'PROPYLENE'],
    [/瓶片/i, 'PET'],
    [/棕榈油/i, 'PALM'],
    [/豆油/i, 'SOYOIL'],
    [/菜油/i, 'RAPEOIL'],
    [/豆粕/i, 'SOYMEAL'],
    [/菜粕/i, 'RAPEMEAL'],
    [/白糖/i, 'SUGAR'],
    [/棉花/i, 'COTTON'],
    [/天然橡胶|橡胶|20号胶/i, 'RUBBER'],
    [/纸浆/i, 'PULP'],
    [/生猪/i, 'HOG'],
    [/玉米/i, 'CORN'],
    [/小麦/i, 'WHEAT'],
    [/稻谷/i, 'RICE'],
    [/原油|油价|国际油/i, 'CRUDE'],
  ];
  /* 有方向动作才算「涨跌新闻」 */
  const CM_MOVE = /涨|跌|升|降|站上|失守|突破|跌破|涨停|跌停|重挫|飙升|跳水|反弹|回落|走高|走低|创新高|创新低|报\s*\d/;
  /* 观点 / 预测 / 统计 / 数量口径不是行情本身，该作为独立卡片 */
  const CM_NOT = /协会|机构|报告|研究|观点|解读|分析师|分析称|分析认为|回顾|历史|可比|同比|环比|累计|净流入|净流出|持仓|目标价|评级|预计|有望|料将|可能|或将|考虑|拟|回应|纪要|会议|讨论|计划|产量|进口|出口|收储|招标|投产|复产|检修|ETF|基金|股票|个股|板块|概念股|黄金股|成分股|股价|收评|午评|收盘|涨跌互现|涨跌不一|集体|多数|一览|盘点|期货收盘/;
  /* 事件稿（供给冲击 / 政策 / 库存发布）不进商品簇：它是独立的大事 */
  const CM_EVENT = /OPEC|欧佩克|减产|增产|宣布|决定|签署|制裁|遭袭|遇袭|起火|爆炸|封锁|油轮|炼厂|炼油|海峡|EIA|API|库存|关税|央行|美联储|欧洲央行|利率决议|降息|加息|降准|议息|非农|CPI|通胀/;
  function commodityKeyOf(n) {
    const s = String(n.title || '');
    if (!s || CM_NOT.test(s) || CM_EVENT.test(s) || !CM_MOVE.test(s)) return '';
    for (const pair of CM_ALIAS) if (pair[0].test(s)) return pair[1];
    /* 刻意不做 direct 标的兜底：实跑踩过 ——「港股收评：恒生指数涨3.67%」
     * 的 direct 里挂着 GOLD（贵金属板块联动），靠标的会把 8 条股指收评
     * 全并进黄金母卡。与 clusterKey 同一原则：只按**标题里明确写出来的
     * 主体**聚，没写商品名就宁可不并，别硬凑。 */
    return '';
  }

  function dayBucket(n) {
    const d = new Date(n.ts || Date.now());
    return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  }

  /** 主题簇键：同一机构 + 同一议题（判定在 news-live-client 里，此处不重复实现） */
  function clusterKeyOf(n) {
    const LN = w.LiveNews;
    if (!LN || !LN._clusterKey) return '';
    try { return LN._clusterKey(n.title) || ''; } catch (e) { return ''; }
  }

  /* v101：并卡只认「标题里明确点名的主体」，沿用 commodityKeyOf 的同一原则。
   * 实跑翻车：A 股算力股跌停稿的 direct 只挂了 NDX，和「纳指100统计」
   * 「纳指回调」「英伟达收跌9.3%」全被算成 NDX|同一天 —— 母卡是 A 股新闻、
   * 子卡却全是纳指 / 中概 / 英伟达。根因是 eventKeyOf 直接拿 direct[0]
   * 当分组键，从不检查标题有没有提到这个指数。 */
  const FOLD_ALIAS = {
    NDX: /纳斯达克|纳指|NASDAQ/i, SPX: /标普|S&P|SPX/i, DJI: /道琼斯|道指/i,
    SOX: /费城半导体|费半|SOX/i, VIX: /VIX|恐慌指数/i,
    HSI: /恒生|恒指|港股/i, AX: /上证|沪指|沪市/i, HS300: /沪深300/,
    SZ: /深证成指|深成/, CYB: /创业板/, KC50: /科创50/, SZ50: /上证50/,
    KS11: /韩国|KOSPI|韩股/i, N225: /日经|N225/i, TWII: /台湾加权|台股/,
    GOLD: /黄金|金价|现货金|COMEX\s*金|XAU/i, SILVER: /白银|银价/,
    BRENT: /布伦特|布油|Brent/i, WTI: /WTI|美原油|美油/i,
    NG: /天然气|LNG/i, COPPER: /铜价|沪铜|伦铜|COMEX\s*铜/i,
    BTC: /比特币|BTC/i, ETH: /以太坊|ETH/i, SOL: /索拉纳|SOL/i,
    US5Y: /5年期美债|美债5Y/i, US10Y: /10年期美债|美债10Y|10年期国债收益率/i,
    US30Y: /30年期美债|美债30Y/i,
    DXY: /美元指数|DXY/i, USDCNH: /离岸人民币|CNH/i,
    USDJPY: /美元[/／]日元|USD[/／]JPY|日元汇率/i,
    EURUSD: /欧元[/／]美元|EUR[/／]USD/i
  };
  function titleMentions(k, s) {
    const r = FOLD_ALIAS[k];
    if (r) return r.test(s);
    const a = U.get(k);
    if (!a) return false;
    const nm = String(a.name || ''), sh = String(a.short || '');
    return (nm.length >= 2 && s.indexOf(nm) >= 0)
      || (sh.length >= 2 && s.indexOf(sh) >= 0)
      || s.indexOf(k) >= 0;
  }

  function eventKeyOf(n) {
    /* 同一商品涨跌优先走 12h 母卡（v91），不走后面的「标的 + 自然日」。 */
    const cm = commodityKeyOf(n);
    if (cm) return 'CM:' + cm;
    const keys = (n.direct || []).map(x => x && x.k).filter(Boolean);
    const usKeys = (n.us || []).map(x => x && x.k).filter(Boolean);
    const k = keys[0] || usKeys[0] || '';
    const s = String(n.title || '');
    const hasPct = /\d+(?:\.\d+)?\s*%/.test(s);
    /* 标题点名 ≥2 只 A 股 → 按这几只票自成一组，绝不跟纳指 / 中概 / 英伟达
     * 并成一张母卡。同一波板块行情的多条稿子仍会按同一组股票折在一起。 */
    const cnNamed = (n.cn || []).map(x => x && x.k)
      .filter(x => /^\d{6}$/.test(String(x)) && titleMentions(x, s));
    if (cnNamed.length >= 2) {
      return 'CN:' + cnNamed.slice(0, 4).sort().join('+') + '|' + dayBucket(n);
    }
    /* 主题簇（母子卡）：同一机构 + 同一议题 + 同一天 → 归到一张母卡。
     * 用户口径（11-05）：「像截图里那么多英国央行的消息，其实可以做成母子卡，
     *   不然一眼看下来全部都是央行对加息这件事情的说法。」
     * 只处理**不带百分比**的稿子：带 % 的是行情播报，按标的分组更准
     * （英国央行降息 →「美债收益率跌 5bp」归美债，比归「央行|货币」贴切）。 */
    if (!hasPct) {
      const cl = clusterKeyOf(n);
      return cl ? 'CL:' + cl + '|' + dayBucket(n) : '';
    }
    /* 带 % 但没有落到任何标的上的（「曼恩投票支持加息50个基点至4.25%」
     * 「交易员预计12月加息概率升至50%」），还是回到主题簇 ——
     * 否则它们既进不了行情分组，又散在列表里，用户看到的仍是「一堆央行说法」。 */
    if (!k) {
      const cl = clusterKeyOf(n);
      return cl ? 'CL:' + cl + '|' + dayBucket(n) : '';
    }
    const up = /涨|拉升|走高|反弹|上扬|攀升/.test(s);
    const down = /跌|下挫|跳水|走低|回落|重挫/.test(s);
    if (!up && !down) return '';
    /* 分组口径（用户口径 v49）：
     *   「韩国股市跌 2%，过几十分钟又跌 5%，描述的都是韩国市场这个事情」
     *   → 同一主标的、同一天，就是一回事，不该因为「方向词不同 / 跨了 4 小时桶」
     *     就分成两张卡。
     *
     * 主标的要跳过外汇：日经那条 direct 是 [USDJPY, N225]，
     * 用第一个会把「日经跌 2%」和「美元日元波动」并到一起。
     * 涨跌方向不再进 key —— 从跌 5% 到反弹 2% 是同一段行情的两个时点，
     * 时间轴里按时间排开反而更完整（方向由 progLine 自己表达）。 */
    /* 主标的优先取「指数 / 大宗 / 汇率」这类市场级品种：
     * 「SK海力士跌 8%，韩国综指跌 3.8%」的 direct 第一个是 000660（个股），
     * 而「KOSPI 跌 6%」是 KS11 —— 同一件事被拆成两张卡。
     * 先找指数/商品，再退回「非外汇」，最后才用第一个。 */
    const INDEX_LIKE = /^(KS11|N225|SPX|NDX|DJI|HSI|AX|HS300|SZ|CYB|KC50|SZ50|TWII|SX5E|GOLD|SILVER|BRENT|WTI|NG|COPPER|BTC|ETH|SOL|VIX|DXY|USDCNH|US10Y)/;
    /* 只在标题真的点名的标的里挑主标的。没点名就宁可单独成卡，
     * 也不要靠「沾了点关系的指数」把一堆不同市场的稿子缝成一张。 */
    const pool = [];
    [].concat(keys, usKeys).forEach(x => { if (x && pool.indexOf(x) < 0) pool.push(x); });
    const named = pool.filter(x => titleMentions(x, s));
    if (!named.length) {
      const cl0 = clusterKeyOf(n);
      return cl0 ? 'CL:' + cl0 + '|' + dayBucket(n) : '';
    }
    const main = named.find(x => INDEX_LIKE.test(x))
      || named.find(x => !/^(USD|EUR|JPY|CNH|GBP)/.test(x)) || named[0];
    const d = new Date(n.ts || Date.now());
    const day = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
    return main + '|' + day;
  }

  /** 把筛选后的条目按事件归并：返回 [{ lead, kids, kind }]，kids 为同组的较早条目。
   *  kind: 'move' = 同一波行情（缺省）；'topic' = 同一机构同一议题的说法合集（母子卡）。
   *
   *  母卡优先取**级别最高**的那条，其次取最新 —— 原来只按时间取最新，
   *  结果一条 S 级会被压在一条 B 级下面当子条目，等于最好的内容被折叠掉了。 */
  const LV_RANK = { S: 0, A: 1, B: 2, C: 3 };
  function leadBetter(a, b) {
    const ra = LV_RANK[a.level] == null ? 9 : LV_RANK[a.level];
    const rb = LV_RANK[b.level] == null ? 9 : LV_RANK[b.level];
    if (ra !== rb) return ra < rb;
    return (a.ts || 0) > (b.ts || 0);
  }
  /** Array.sort 用的数值比较器：级别高的在前，同级别新的在前 */
  function memberCmp(a, b) {
    const ra = LV_RANK[a.level] == null ? 9 : LV_RANK[a.level];
    const rb = LV_RANK[b.level] == null ? 9 : LV_RANK[b.level];
    return ra !== rb ? ra - rb : (b.ts || 0) - (a.ts || 0);
  }
  function foldEvents(items) {
    const map = new Map();
    const out = [];
    for (const n of items) {
      const k = eventKeyOf(n);
      const kind = k && k.slice(0, 3) === 'CL:' ? 'topic'
        : (k && k.slice(0, 3) === 'CM:' ? 'commodity' : 'move');
      if (!k) { out.push({ lead: n, kids: [], kind: '' }); continue; }
      const g = map.get(k);
      if (!g) {
        const grp = { lead: n, kids: [], kind: kind, _cm: kind === 'commodity' };
        map.set(k, grp);
        out.push(grp);
      } else if (leadBetter(n, g.lead)) {
        g.kids.push(g.lead);
        g.lead = n;
      } else {
        g.kids.push(n);
      }
    }
    /* 商品簇：按 12 小时会话窗切开。以簇内最新一条为锚，
     * 与锚相隔 >12h 的另起一张母卡 —— 24 小时回溯最多两张。
     * 不切开的话，前一天夜盘和今天早盘的涨跌会被硬塞进同一张卡。 */
    const out2 = [];
    for (const g of out) {
      if (!g._cm) { out2.push(g); continue; }
      const members = [g.lead].concat(g.kids).sort((a, b) => (b.ts || 0) - (a.ts || 0));
      let bucket = [];
      let anchor = 0;
      const flush = () => {
        if (!bucket.length) return;
        bucket.sort(memberCmp);
        out2.push({ lead: bucket[0], kids: bucket.slice(1), kind: 'commodity' });
        bucket = [];
      };
      for (const m of members) {
        const ts = m.ts || 0;
        if (bucket.length && anchor - ts > CM_WINDOW) flush();
        if (!bucket.length) anchor = ts;
        bucket.push(m);
      }
      flush();
    }
    return out2;
  }

  /** 时间轴小字：把标题压缩成「跌达 2%」这种短句 */
  function progLine(n) {
    const s = String(n.title || '');
    // 去掉来源前缀和标的名，只留变动本身
    let x = s.replace(/^财联社.{0,12}电[，,]?/, '')
      .replace(/^(日经225|日经|韩国KOSPI|KOSPI|韩国综合股价?指数|上证指数|创业板指|恒生指数|纳斯达克|标普500|道琼斯)/, '')
      .replace(/^[，,。]\s*/, '');
    if (x.length > 34) x = x.slice(0, 34) + '…';
    return x || s.slice(0, 24);
  }

  /* ---------------- C 级兜底区（重点视图底部） ----------------
   * 用户口径：「万一有些比较重要的信息被误标 C 就不会直接看不见了」。
   * 分级是规则跑的，规则一定有漏网的；C 级默认就消失等于没有补救机会。
   * 这里把 C 单独列一区：默认展开（收起＝还是看不见，违背初衷），
   * 但样式弱化、虚线分隔，和上面的 S/A 明显分层，不影响重点阅读。 */
  function cReviewHTML(cItems, cardHtml) {
    const open = store.get('mm_crev', '1') !== '0';
    /* 上限 40 条：C 级是「兜底」，不是第二信息流。
     * 全量铺开会把重点视图撑成几十屏，用户反而不会往下看。
     * 超出部分只报数（「另有 N 条」），想看全的走「C」档筛选。 */
    const MAXC = 40;
    const sorted = cItems.slice().sort((a, b) => (b.ts || 0) - (a.ts || 0));
    const body = sorted.slice(0, MAXC)
      .map(n => `<div class="ev-solo">${cardHtml(n)}</div>`).join('');
    const more = sorted.length > MAXC
      ? `<div class="c-review-more">另有 ${sorted.length - MAXC} 条，切到「C」档看全</div>` : '';
    return `<section class="c-review" data-cr="${open ? 1 : 0}">
      <button class="c-review-h" aria-expanded="${open ? 'true' : 'false'}">
        <i class="c-review-dot"></i>
        <b>C 级 · 待复核</b>
        <span class="c-review-n">${cItems.length} 条</span>
        <span class="c-review-tip">规则判低置信 · 误判兜底，扫一眼再忽略</span>
        <i class="c-review-arr">▾</i>
      </button>
      <div class="c-review-b"${open ? '' : ' hidden'}>${body}${more}</div>
    </section>`;
  }

  /** 第二层折叠：把「同一机构 + 同一议题」的若干组并成一张母卡（母子卡）。
   *  为什么需要第二层：第一层按标的分组时，同一件事会被拆到不同桶里 ——
   *  「英国央行加息50个基点，英镑升至…」「英国30年期国债收益率升至5.58%」
   *  「贝利：有理由再加息」分属汇率 / 美债 / 央行三个桶，用户看到的还是
   *  一屏五六张卡，全在讲英国央行加息。用户口径（11-05）要的就是这种情况合成母子卡。 */
  function foldByTopic(groups) {
    const map = new Map();
    const out = [];
    for (const g of groups) {
      /* 商品簇已经按 12h 会话窗定稿，不再按「自然日 + 主题」二次合并，
       * 否则刚切开的 12h 边界又会被缝回一张跨 24h 的大卡。 */
      if (g.kind === 'commodity') { out.push(g); continue; }
      const cl = clusterKeyOf(g.lead);
      const k = cl ? 'CL:' + cl + '|' + dayBucket(g.lead) : '';
      if (!k) { out.push(g); continue; }
      const prev = map.get(k);
      if (!prev) {
        const ng = { lead: g.lead, kids: g.kids.slice(), kind: 'topic' };
        map.set(k, ng);
        out.push(ng);
        continue;
      }
      const members = [prev.lead].concat(prev.kids, [g.lead], g.kids);
      members.sort((a, b) => {
        const ra = LV_RANK[a.level] == null ? 9 : LV_RANK[a.level];
        const rb = LV_RANK[b.level] == null ? 9 : LV_RANK[b.level];
        return ra !== rb ? ra - rb : (b.ts || 0) - (a.ts || 0);
      });
      prev.lead = members[0];
      prev.kids = members.slice(1);
      prev.kind = 'topic';
    }
    return out;
  }

  /* ---------------- 视口守卫 ----------------
   * 列表重建之后，卡片里的「消息影响」面板会异步填内容、报价也会刷新，
   * 这些都会把版面撑高，把用户正在看的那张卡顶走几十像素 —— 体感就是
   * 「看着看着跳一下」。这里记住重建时的那张卡与它该在的屏幕位置，
   * 在异步内容落地后再钉一次。
   * 只在「刚重建完 3 秒内」且「用户没自己滑动」时生效，
   * 否则用户一滑就被拽回去，那是更糟的 bug。 */
  const anchorGuard = { id: '', top: 0, until: 0, idle: true };
  function guardArm(id, top) {
    anchorGuard.id = id || '';
    anchorGuard.top = top;
    anchorGuard.until = Date.now() + 3000;
    anchorGuard.idle = true;
  }
  function guardPin() {
    if (!anchorGuard.id || !anchorGuard.idle || Date.now() > anchorGuard.until) return;
    const list = $('#feedList');
    if (!list) return;
    try {
      const escId = (w.CSS && CSS.escape) ? CSS.escape(anchorGuard.id) : String(anchorGuard.id).replace(/["\\]/g, '\\$&');
      const el = list.querySelector('.card[data-id="' + escId + '"]');
      if (!el) return;
      const d = el.getBoundingClientRect().top - anchorGuard.top;
      if (Math.abs(d) > 1) window.scrollBy(0, d);
    } catch (e) {}
  }
  ['touchmove', 'wheel', 'pointerdown'].forEach(ev => {
    try { w.addEventListener(ev, () => { anchorGuard.idle = false; }, { passive: true }); } catch (e) {}
  });

  /* ============ v723 快讯列表窗口虚拟滚动 ============
   * 渲染进程反复被系统回收（didCrash=false，近两周 7 次）——系统回收渲染进程
   * 本质是判定其内存占用过高。B/all 档点「加载更多」会让 DOM 从 60 组一路累积到
   * 几百组（每卡 20~40 节点），是列表侧最大的内存压力源。这里改为滑动窗口：
   * 只渲染视口上下各 1.5 屏的组，其余用等高占位撑起滚动条，DOM 恒定为窗口大小。 */
  const _feed = { win: { s: 0, e: 0 }, hs: [], key: '', raf: 0, padTop: 0, padBot: 0, lastScroll: 0 };

  function feedEstH(g) {
    /* 估算单组高度（px）：渲染后由 feedMeasure 用真实值校正，估算只用于首帧占位 */
    const lead = g.lead || {};
    let h = 116;
    if (lead.brief) h += 34;
    const en = String(lead.titleEn || '').trim();
    if (en && en !== String(lead.title || '').trim() && /川普言论|口罩哥KZG/.test(String(lead.src || ''))) h += 20;
    const chips = (lead.direct || []).length + (lead.us || []).length + (lead.hk || []).length + (lead.cn || []).length;
    if (chips) h += 30 + 26 * Math.min(chips, 4);
    if (g.kids && g.kids.length) h += 30;
    return h;
  }

  function feedTotalH() {
    let t = 0; for (let i = 0; i < _feed.hs.length; i++) t += _feed.hs[i]; return t;
  }

  function feedMeasure(listEl, folded) {
    /* 渲染后按 DOM 实测高度校正估算数组；折叠展开/收起后也会调这里 */
    const padTop = listEl.querySelector('.feed-pad-top');
    if (!padTop) return;           // 非窗口化状态（S/A/key 档）不测量
    const kids = listEl.querySelectorAll('.ev-solo, .ev-group');
    if (!kids.length) return;
    /* 占位前有多少个真实组，就按顺序读它们的高度 */
    const idx0 = parseInt(padTop.getAttribute('data-idx') || '0', 10);
    kids.forEach((el, i) => {
      const j = idx0 + i;
      if (j >= 0 && j < folded.length) _feed.hs[j] = Math.max(40, Math.round(el.getBoundingClientRect().height + 2));
    });
  }

  /* 【v735 虚拟滚动回退开关 · 用户 12-12 00:16 实测「打开 1 分钟就闪退、基本没法用」】
   * 时间线吻合：12-11 00:48 上线 v723 虚拟滚动（B/all 档窗口化渲染 + 滚动 rAF
   * 重建 DOM + getBoundingClientRect 测量），12-11 16:13 起崩溃变频繁；此前
   * 用户口径是「以前只是卡、偶尔闪退」。虚拟滚动在滚动中反复重建切片 DOM，
   * 与 WebView 158 的合成/布局路径叠加，是当前唯一的「新增大规模 DOM 操作」。
   * 稳妥优先：默认关闭虚拟滚动（恢复全量渲染 = 用户已知可用形态，代价是内存
   * 占用回到旧水平、长列表滚动略卡，但不再反复重建 DOM）。置 true 可一行恢复。 */
  const FEED_VIRTUAL = false;
  function feedRenderWindow(folded, grpHtml) {
    /* 按当前 scrollY 定位窗口 [s, e)，只渲染窗口内组 + 上下占位 */
    const N = folded.length;
    if (!_feed.hs.length || _feed.hs.length !== N) {
      _feed.hs = folded.map(feedEstH);
    }
    const vh = w.innerHeight || 800;
    const buf = vh * 1.5;
    const top = w.scrollY || 0;
    let acc = 0, s = 0;
    for (let i = 0; i < N; i++) { if (acc + _feed.hs[i] > top - buf) { s = i; break; } acc += _feed.hs[i]; s = i + 1; }
    let e = Math.min(N, s + Math.ceil((vh + buf * 2) / 90) + 8);
    let padTop = 0; for (let i = 0; i < s; i++) padTop += _feed.hs[i];
    let padBot = 0; for (let i = e; i < N; i++) padBot += _feed.hs[i];
    const winHtml = folded.slice(s, e).map(grpHtml).join('');
    _feed.win = { s, e };
    _feed.padTop = padTop; _feed.padBot = padBot;
    return `<div class="feed-pad-top" data-idx="${s}" style="height:${padTop}px"></div>`
      + winHtml
      + `<div class="feed-pad-bot" style="height:${padBot}px"></div>`;
  }

  function feedApplyWindow() {
    /* 滚动时只更新窗口切片，绕过 renderFeed 的内容指纹幂等（内容没变、只是窗口移动） */
    const list = $('#feedList');
    const folded = _feed.visible, grpHtml = _feed.grpHtml;
    if (!list || !folded || !grpHtml) return;
    if (!_feed.hs.length || _feed.hs.length !== folded.length) _feed.hs = folded.map(feedEstH);
    const html = feedRenderWindow(folded, grpHtml);
    /* 保留 srcBar / moreHtml（按钮走 document 事件委托，重建后仍生效） */
    const srcBar = list.querySelector('.src-filter-bar');
    const more = list.querySelector('.feed-more, .feed-end');
    list.innerHTML = (srcBar ? srcBar.outerHTML : '') + html + (more ? more.outerHTML : '');
    try { feedMeasure(list, folded); } catch (e) {}
  }

  function feedScrollTick() {
    _feed.raf = 0;
    if (!FEED_VIRTUAL) return;          // v735：虚拟滚动关闭 → 滚动回调直接退出
    const list = $('#feedList');
    if (!list || !list.querySelector('.feed-pad-top')) return;
    const top = w.scrollY || 0;
    if (Math.abs(top - _feed.lastScroll) < 400) { feedArmScroll(); return; }
    _feed.lastScroll = top;
    feedApplyWindow();
    feedArmScroll();
  }

  function feedArmScroll() {
    if (_feed.raf) return;
    _feed.raf = requestAnimationFrame(feedScrollTick);
  }

  /* v756 P3：renderFeed 单次同步耗时独立计时（探针曾点名 16392ms）。 */
  let _feedDirty = false;   // v756 P0n：非快讯页被跳过时置脏，切回 feed 时补渲染
  let _feedRenderSeq = 0;   // v785 P1-5：rAF 分片追加递增令牌，新一轮 renderFeed 使旧 _append 回调立刻退出
  /* v783【进场定位最新】一次性标记：冷启动 / switchTab('feed') / 回前台时置 true，
   * 下一轮 renderFeed 跳过 pin() 锚点补偿并固定 scrollTo(0,0)（显示最新一条）。
   * 停在新闻页期间用户主动触摸/滚动即清 false，绝不抢夺阅读；平时 false 时完整
   * 保留原有 pin() 保位（来新新闻不自动上跳）。 */
  let _wantTopOnNextFeed = false;
    function renderFeed(keepScroll) {
    markTask('快讯渲染renderFeed');
    /* v783：进场定位——_wantTopOnNextFeed=true 时本轮渲染固定滚到顶部（最新一条），
     * 跳过 pin 锚点补偿。冷启动首屏（firstPaint）不清标记，等本轮 pollFlash 拉回
     * 最新数据渲染完成后再清。 */
    const _wantTopNow = _wantTopOnNextFeed;
    /* v872 P0-1：停在列表顶部（scrollY<=8）时不走锚点保位——新稿插入顶部后仍保持
     * scrollY=0（最新一条在视口顶端）；只有停在列表中段阅读（_atTop=false）才 pin。 */
    const _atTop = (window.scrollY || 0) <= 8;
    const _seq = ++_feedRenderSeq;   // v785 P1-5：本轮令牌，旧 rAF _append 见令牌变化即退出
    const _feedT0 = (w.performance && performance.now) ? performance.now() : Date.now();
    /* v756 P0n：当前不在快讯页（feed 容器不可见）→ 跳过 16s 级全量重建，只标脏。
     * 切回快讯 Tab 时由 switchTab 触发补渲染。这是根治「行情页/详情页被快讯渲染
     * 16.4s 阻塞」的核心——不可见时根本不该渲染。 */
    if (S.tab !== 'feed') { _feedDirty = true; return; }
    renderGradeFilters();
    renderTopicFilters();
    const list = $('#feedList');
    /* 【滚动位置保持】列表是整块 innerHTML 重建的，每次轮询补到新稿都会
     * 让浏览器把滚动位置甩回顶部 —— 用户正在翻看第 30 条，突然弹回最上面，
     * 感受就是「新闻又被重新刷了一遍」。这里重建前后对齐位置。
     * 切档 / 换筛选这类「用户主动换视角」的场景传 keepScroll=false，回到顶部。 */
    const sy = (_wantTopNow || keepScroll === false) ? 0 : (window.scrollY || 0);
    /* 【滚动锚定】只记住 scrollY 不够：后台轮询会在顶部插入新卡，
     * 同样的像素偏移就落到了不同内容上 —— 用户正在看第 30 条，页面「跳一下」。
     * 记住当前视口顶部那条卡的 data-id 与其位置，重建后把同一条卡对回原位。 */
    let anchorId = '', anchorTop = 0;
    if (keepScroll !== false && !_wantTopNow && !_atTop) {
      try {
        const cs = list.querySelectorAll('.card[data-id]');
        for (let i = 0; i < cs.length; i++) {
          const r = cs[i].getBoundingClientRect();
          if (r.bottom > 8) { anchorId = cs[i].getAttribute('data-id') || ''; anchorTop = r.top; break; }
        }
      } catch (e) {}
    }
    const items = S.news.filter(n => dupVisible(n) && matchFilter(n));
    /* C 级兜底区已停用（09:39 用户口径：「C 还是不要上了，太多太乱」）。
     * 老池子里可能还残留极少量 C（合并重算 / 历史数据），这里不再渲染，
     * 免得「C 不上」只做了一半。想查的走「C」档筛选，那一档仍然读池子。
     * cReviewHTML / matchFilterC 保留未删 —— 将来若重启兜底功能可直接复用。 */
    const cItems = [];
    /* 来源筛选生效时，列表顶部放一条明确的「正在只看 X」，并给一键退出 ——
     * 否则用户翻两屏就忘了自己还在筛选中，以为全站只有这几条。 */
    const srcBar = S.srcFilter
      ? `<div class="src-filter-bar">只看来源 <b>${esc(S.srcFilter)}</b> · ${items.length} 条`
        + `<button data-src-clear>显示全部</button></div>`
      : '';
    /* 【中英对照】订阅源（川普推文 / 口罩哥）抓的是英文原话 ——
     * 用户口径（11-06）：「川普的推文可以出中英文对照版，这样子如果翻译出错了，
     *   我还可以看英文」。中文标题/正文在上，英文原文紧随其后。
     * 只对「订阅源 + 确有英文原文 + 与中文标题不同」的条目出这块，
     * 普通中文新闻完全不受影响。翻译没成功时 titleEn === title，不重复贴一遍。 */
    const enSrc = /川普言论|口罩哥KZG/;
    const enBlock = (n) => {
      const en = String(n.titleEn || '').trim();
      if (!en || !enSrc.test(String(n.src || ''))) return '';
      if (en === String(n.title || '').trim()) return '';
      return `<div class="c-en"><span class="c-en-tag">EN</span><span class="c-en-t">${esc(en)}</span></div>`;
    };

    const cardHtml = (n, extra) => {
      // 分类列已经写了「地缘」，标签串里就不再重复「地缘冲突」
      const dup = w.TOPICS.catTopics(n.cat);
      const tps = w.TOPICS.of(n).filter(t => dup.indexOf(t) < 0);
      const dir = (n.direct || []).map(x => chip(x.k)).join('');
      const cn = (n.cn || []).map(x => chip(x.k)).join('');
      const usC = (n.us || []).map(x => chip(x.k)).join('');
      const hkC = (n.hk || []).map(x => chip(x.k)).join('');
      return `<article class="card is-${n.level.toLowerCase()}${n.noAsset ? ' is-macro' : ''}${n.demo ? ' is-demo' : ''}" data-id="${esc(n.id)}">
        <label class="c-sel" data-sel="${esc(n.id)}" hidden><input type="checkbox"></label>
        <div class="c-top">
          <span class="lv ${LVCLS[n.level] || 'lv-b'}">${n.level}</span>
          ${n.aiGraded ? '<span class="c-ai" title="这条分级经过 CF 边缘 LLM 微批判定（未标=本机规则）">AI</span>' : ''}
          ${n.fixed ? '<span class="c-fixed" title="你手工改判过这条（原级见设置 → 标级纠错）">已改判</span>' : ''}
          <span class="c-cat">${esc(n.cat)}</span>
          ${n.noAsset ? '<span class="c-macro" title="这条消息不打单一品种，但它定义了当天的市场基调">全局</span>' : ''}
          ${liveBadge(n)}
          ${spikeBadge(n)}
          <span class="c-tps">${tps.slice(0, 3).map(t => esc(w.TOPICS.label(t))).join(' · ')}</span>
          <span class="c-time" data-ts="${n.ts}">${hhmm(n.ts)} · ${agoText(n.ts)}</span>
        </div>
        <h3 class="c-title">${esc(plain(n.title))}</h3>
        <p class="c-brief"${n.brief ? '' : ' hidden'}>${briefHTML(n.brief)}</p>
        ${enBlock(n)}
        ${n.noAsset
          ? `<div class="c-imp macro">
              <div class="imp-h"><span class="imp-tag">全局事件</span><span class="imp-l">未落到单一品种</span></div>
            </div>`
          : `<div class="c-imp" data-imp="${esc(n.id)}" hidden></div>`}
        ${dir ? `<div class="c-row" data-chips="${esc(n.id)}"><span class="c-lab">关联标的</span><div class="chips">${dir}</div></div>` : ''}
        ${usC ? `<div class="c-row"><span class="c-lab lab-us">美股映射</span><div class="chips">${usC}</div></div>` : ''}
        ${hkC ? `<div class="c-row"><span class="c-lab lab-hk">港股映射</span><div class="chips">${hkC}</div></div>` : ''}
        ${cn ? `<div class="c-row"><span class="c-lab lab-cn">A股映射</span><div class="chips">${cn}</div></div>` : ''}
        ${n.chain ? `<div class="c-chain">${n.chain.map((x, i) => `<span class="ch ${i === 0 ? 'ch-first' : ''}">${esc(x)}</span>`).join('')}</div>` : ''}
        ${srcHTML(n, 'c-src')}
        ${extra || ''}
      </article>`;
    };

    /* ---------------- 同事件折叠（父子卡片） ----------------
     * 母卡片只留最新一条，右上角一个「N 条进展」气泡；
     * 点开在下方平滑展开时间轴（13:31 跌达 2% → 13:37 扩大至 2%）。 */
    /* 【严格时间序】foldEvents 会把同一商品的多个 12h 时间桶「连续」推入，
     * 于是 15 小时前那张旧母卡被紧贴在新母卡后面，中间的其他新闻被跳过 ——
     * 用户看到「上一张涨 4%、下一张跌 1.38%」实际相隔 15 小时，很困惑。
     * 折叠只负责「合并」，不负责顺序；合并完必须按每张卡的展示时间(lead.ts)
     * 全局重排一次，保证没并进同一张卡的条目严格按时间倒序。 */
    const folded = foldByTopic(foldEvents(items))
      .sort((a, b) => (b.lead.ts || 0) - (a.lead.ts || 0));
    /* 分页渲染：B 档 / 全部档动辄两三百条，一次铺满会卡手机、也「太多太乱」。
     * 用户口径（11-05）：「b 怎么 350 条，多了那么多」——
     * 数字是真实的（24 小时全量快讯里 85% 都落在 B），不是重复；
     * 问题是**一次性把 350 张卡全渲染出来**。所以这里首屏只铺 60 组，
     * 剩下的用「加载更多」按需展开，计数仍然显示真实的 24h 条数。 */
    const PAGE = 60;
    const paged = (S.grade === 'B' || S.grade === 'all');
    const limit = paged ? Math.max(60, S.limit || 60) : folded.length;
    const visible = folded.slice(0, limit);
    const rest = folded.length - visible.length;
    const grpHtml = ({ lead, kids, kind }) => {
      if (!kids.length) return `<div class="ev-solo">${cardHtml(lead)}</div>`;
      /* 两种折叠语义分开说：行情是「进展」，同题说法是「同题」。
       * 都说成「进展」会让人以为央行连着改了六次口风。 */
      const label = kind === 'commodity'
        ? `同商品 ${kids.length + 1} 条`
        : (kind === 'topic'
          ? `同题 ${kids.length + 1} 条`
          : `${kids.length + 1} 条进展`);
      const badge = `<button class="ev-badge" aria-expanded="false">`
        + `<i class="ev-dot"></i>${label}<i class="ev-arr">▾</i></button>`;
      const timeline = `<div class="ev-kids">`
        + [lead].concat(kids)
          /* v92 用户口径：「子母卡展开 应该是时间越近的在越上面」。
           * 原来按时间升序铺 00:46 → 23:24，最新一条压在最底下，
           * 展开第一眼看到的反而是最旧的进展。改为降序（新→旧）。 */
          .sort((a, b) => (b.ts || 0) - (a.ts || 0))
          .map(x => `<div class="ev-tl" data-tlid="${esc(x.id)}" role="button" tabindex="0">`
            + `<b>${hhmm(x.ts)}</b><span>${esc(progLine(x))}</span><i class="ev-tl-g">›</i></div>`)
          .join('')
        + `</div>`;
      /* 气泡必须挂在**卡片**里，不能挂在 ev-group 上 ——
       * 挂在组上时它相对整组定位，展开时间轴后组变高，
       * bottom:10px 就跟着跑到时间轴底部，反而把展开的内容挡住了。 */
      return `<div class="ev-group">${cardHtml(lead, badge)}${timeline}</div>`;
    };
    /* v723：paged 档（B/all）走窗口虚拟滚动，DOM 只保留视口附近；
     * 非 paged 档（S/A/key，几十条）保持全量渲染。 */
    if (FEED_VIRTUAL && paged) {
      _feed.visible = visible;
      _feed.grpHtml = grpHtml;
      _feed.hs = [];               // 内容变了 → 高度重新估算
      _feed.lastScroll = w.scrollY || 0;
    }
    /* v756 P0n：分片渲染——虚拟滚动路径（窗口化）已是小块；非虚拟路径不再一次性
     * join 全量 innerHTML（真机 renderFeed 16.4s 阻塞主因之一），改为首屏 24 组 +
     * rAF 每帧 8 组分批追加，把数百张卡的 DOM 插入摊薄到多帧。 */
    const virtualHtml = (FEED_VIRTUAL && paged) ? feedRenderWindow(visible, grpHtml) : null;
    const groups = virtualHtml != null ? null : visible.map(grpHtml);
    const FIRST_CHUNK = 24, CHUNK_STEP = 8;

    if (!items.length) {
      const hints = [];
      if (S.grade !== 'all') hints.push(S.grade + ' 级');
      if (S.topic !== 'all') hints.push(w.TOPICS.label(S.topic));
      if (S.srcFilter) hints.push('来源：' + S.srcFilter);
      list.innerHTML = `<div class="empty">
        <b>没有符合条件的快讯</b>
        <span>${hints.length ? '当前筛选：' + esc(hints.join(' · ')) : '快讯源暂时没有达到阈值的条目'}</span>
        ${S.srcFilter ? '<button class="mini-btn" data-src-clear>显示全部来源</button>' : ''}
      </div>`;
      return;
    }

    const moreHtml = rest > 0
      ? `<button class="feed-more" data-more="${folded.length}">加载更多 · 还有 ${rest} 条</button>`
      : (paged && folded.length >= PAGE
        ? `<div class="feed-end">已到${S.grade === 'all' ? ' 72 小时 S/A + 24 小时 B ' : ((S.grade === 'key' || S.grade === 'S' || S.grade === 'A') ? ' 72 小时 ' : ' 24 小时 ')}内该级别的全部 ${folded.length} 条</div>` : '');

    const quoteKeys = [];
    items.slice(0, 12).forEach(n => {
      (n.direct || []).forEach(x => quoteKeys.push(x.k));
      (n.us || []).forEach(x => quoteKeys.push(x.k));
      (n.hk || []).forEach(x => quoteKeys.push(x.k));
      (n.cn || []).forEach(x => quoteKeys.push(x.k));
    });

    /* 【内容没变就绝不重建 DOM】
     * 后台每 25 秒轮询一次。原来不管有没有新稿都整块 innerHTML 重建：
     * 列表先被清空、浏览器把滚动位置夹一下、再重排 —— 用户正在看第 30 条，
     * 屏幕就「跳一下」。锚点补偿只能修「最终位置」，修不掉中间那一帧的闪动，
     * 所以必须从源头减少重建次数。
     * 指纹里带上卡片 id、折叠条数、首条时间与筛选条件：只要内容真的变了
     * （新稿进来 / 合并 / 换档）就重建一次；没变就只刷报价，DOM 一动不动。 */
    const renderKey = [
      S.grade, S.topic, S.srcFilter || '', limit,
      folded.length,
      /* v872 P0-4：指纹补 title/brief/level/cat——同 id 原地更新这些关键字段时
       * renderKey 必须变化，否则 changed 触发的 renderFeed 会被下方指纹早退拦下。 */
      visible.map(v => {
        const l = v.lead;
        return l.id + ':' + (l.ts || 0) + ':' + (v.kids ? v.kids.length : 0)
          + ':' + (l.level || '') + ':' + (l.cat || '') + ':' + (l.title || '') + ':' + (l.brief || '');
      }).join(','),
    ].join('|');
    if (keepScroll !== false && renderFeed._key === renderKey) {
      QuoteHub.refresh(Array.from(new Set(quoteKeys)));
      runVerify(items);
      return;
    }
    renderFeed._key = renderKey;

    /* 重建前记下列表总高度：新稿插到顶部时用它补偿「内容整体下移」的量。
     * 只在锚点卡找不到时使用（锚点卡被新稿挤出前 N 条时会发生）。 */
    const prevH = list.offsetHeight;
    /* 入场渐隐只在首屏播一次：重播会让整屏「闪一下」（见 CSS #feedList.anim-in） */
    const firstPaint = !renderFeed._painted;
    renderFeed._painted = true;
    if (firstPaint) list.classList.add('anim-in');
    else list.classList.remove('anim-in');
    /* v756 P0n：首屏先渲染前 24 组 + 分片追加剩余（moreHtml 留待分片尾加）。 */
    let firstHtml = null, restGroups = null;
    if (virtualHtml != null) {
      firstHtml = virtualHtml;
    } else if (groups.length > FIRST_CHUNK) {
      firstHtml = groups.slice(0, FIRST_CHUNK).join('');
      restGroups = groups.slice(FIRST_CHUNK);
    } else {
      firstHtml = groups.join('');
    }
    list.innerHTML = srcBar + firstHtml + (restGroups ? '' : moreHtml);
    /* v756 P3：记录 renderFeed 单次同步段真实耗时（探针曾点名 16392ms） */
    try {
      const _feedMs = Math.round(((w.performance && performance.now) ? performance.now() : Date.now()) - _feedT0);
      if (_feedMs > (w.__mpFeedMaxMs || 0)) w.__mpFeedMaxMs = _feedMs;
    } catch (eFeedMs) {}

    /* v756 P0n：剩余组按 rAF 每帧 8 组追加，末尾再补 moreHtml + 窗口测量 */
    const _feedFinish = () => {
      if (FEED_VIRTUAL && paged) {
        try { feedMeasure(list, visible); } catch (eFeedM) {}
        feedArmScroll();
      }
    };
    if (restGroups && restGroups.length) {
      let _fi = 0;
      const _append = () => {
        if (_seq !== _feedRenderSeq) return;   // v785 P1-5：新一轮 renderFeed 已触发，旧回调立即退出
        const _end = Math.min(_fi + CHUNK_STEP, restGroups.length);
        list.insertAdjacentHTML('beforeend', restGroups.slice(_fi, _end).join(''));
        _fi = _end;
        if (_fi < restGroups.length) {
          if (w.requestAnimationFrame) w.requestAnimationFrame(_append);
          else setTimeout(_append, 16);
        } else {
          list.insertAdjacentHTML('beforeend', moreHtml);
          _feedFinish();
        }
      };
      if (w.requestAnimationFrame) w.requestAnimationFrame(_append);
      else setTimeout(_append, 16);
    } else {
      _feedFinish();
    }

    if (keepScroll !== false && !firstPaint && !_wantTopNow && !_atTop) {
      /* 【首次渲染不补偿】首屏列表本就是空的（prevH≈0、无锚点卡），
       * 此时若走兜底 dh 补偿会把整页高度 scrollBy 到最底部 —— 这正是
       * 「一刷新就跳到底部、要往上滑才能看到最新」的根因。首屏没有
       * 任何要保留的滚动位置，停在顶部（最新新闻）才是对的。 */
      /* 【锚点卡保位】把用户正在看的那张卡钉回原来的屏幕位置。
       * 用「视口相对 top」而不是绝对坐标：目标是「它看起来没动」，
       * 视口坐标直接可比，也不受页面总高变化影响。 */
      const pin = () => {
        if (!anchorId) return false;
        try {
          const escId = (w.CSS && CSS.escape) ? CSS.escape(anchorId) : String(anchorId).replace(/["\\]/g, '\\$&');
          const el = list.querySelector('.card[data-id="' + escId + '"]');
          if (!el) return false;
          const delta = el.getBoundingClientRect().top - anchorTop;
          if (Math.abs(delta) > 1) window.scrollBy(0, delta);
          return true;
        } catch (e) { return false; }
      };
      if (!pin()) {
        /* 锚点卡不在了（被合并 / 被挤出可见区间）→ 用高度差补偿：
         * 顶部新增多少高度，就把视口往下推多少，视觉内容保持不动。 */
        const dh = list.offsetHeight - prevH;
        if (Math.abs(dh) > 1) window.scrollBy(0, dh);
      }
      /* 双帧校正：重建当帧字体尚未回流、卡片进场动画也在跑，
       * 单次补偿可能差几像素。下一帧再对一次锚点，把残余偏移补掉。 */
      if (anchorId) {
        requestAnimationFrame(() => {
          try {
            const escId = (w.CSS && CSS.escape) ? CSS.escape(anchorId) : String(anchorId).replace(/["\\]/g, '\\$&');
            const el = list.querySelector('.card[data-id="' + escId + '"]');
            if (!el) return;
            const d2 = el.getBoundingClientRect().top - anchorTop;
            if (Math.abs(d2) > 1) window.scrollBy(0, d2);
          } catch (e) {}
        });
      }
    } else if (_wantTopNow || _atTop) {
      /* v783/v872：进场定位最新，或本来就在顶部——固定顶部（最新一条在首位），不做锚点补偿 */
      try { window.scrollTo(0, 0); } catch (eTop) {}
    } else if (sy > 4) {
      const maxY = Math.max(0, (d.documentElement.scrollHeight || 0) - (window.innerHeight || 0));
      try { window.scrollTo(0, Math.min(sy, maxY)); } catch (e) {}
    }

    /* v783：进场定位完成后清标记。冷启动首屏（firstPaint，渲染的是 hydrate 旧池）
     * 保留标记，等本轮 pollFlash 拉回最新数据渲染完成（非 firstPaint）再清。 */
    if (_wantTopNow && !firstPaint) _wantTopOnNextFeed = false;

    /* 异步内容（消息影响面板 / 报价）落地后可能再撑高版面，交给视口守卫兜一次 */
    if (keepScroll !== false && anchorId) guardArm(anchorId, anchorTop);

    QuoteHub.refresh(Array.from(new Set(quoteKeys)));
    runVerify(items);
  }

  /* ---------------- 消息 → 实际影响 ---------------- */
  let vfSeq = 0;

  // 迷你走势：虚线是「消息出来的那一刻」，右侧是消息之后
  function sparkSVG(spark, up) {
    if (!spark || spark.length < 4) return '<span class="imp-sp-ph"></span>';
    const W = 64, H = 22, P = 2.5;
    const vs = spark.map(p => p.v).concat([0]);
    let mx = Math.max.apply(null, vs);
    let mn = Math.min.apply(null, vs);
    if (mx - mn < 1e-9) { mx = 0.05; mn = -0.05; }
    const x = i => P + (i / (spark.length - 1)) * (W - P * 2);
    const y = v => H - P - ((v - mn) / (mx - mn)) * (H - P * 2);
    const dd = spark.map((p, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(p.v).toFixed(1)).join(' ');
    const mi = spark.findIndex(p => p.i === 0);
    const mvx = mi >= 0 ? x(mi).toFixed(1) : null;
    const col = up ? 'var(--up)' : 'var(--down)';
    return `<svg class="imp-sp" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">`
      + (mvx != null ? `<line x1="${mvx}" y1="0" x2="${mvx}" y2="${H}" stroke="#39415a" stroke-width="1" stroke-dasharray="2 2" vector-effect="non-scaling-stroke"/>` : '')
      + `<path d="${dd}" fill="none" stroke="${col}" stroke-width="1.5" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`
      + `</svg>`;
  }

  async function runVerify(items) {
    markTask('行情验证runVerify');
    // 只验证真实抓取的快讯：演示条目没有真实发布时间，
    // 去对行情做「消息后 5 分钟」归因只会得出编造的因果关系
    const todo = items.filter(n => n.live === true && !n.noAsset && (n.direct || []).length).slice(0, 8);
    if (!todo.length) return;
    const seq = ++vfSeq;
    let res = {};
    try { res = await w.NewsVerify.checkMany(todo, 8); } catch (e) { return; }
    if (seq !== vfSeq) return;

    let needRetry = false;
    Object.keys(res).forEach(id => {
      const el = d.querySelector(`.c-imp[data-imp="${cssq(id)}"]`);
      if (!el) return;
      const r = res[id];
      const src = todo.find(x => x.id === id) || {};
      if (r.partial) needRetry = true;
      const rows = r.items.map(it => {
        const f5 = w.NewsVerify.fmt(it);
        const fd = w.NewsVerify.fmtDay(it);
        /* 主数字用「当日涨跌」：一条「布油失守100美元」写成「5 分钟 -0.33%」，
         * 看着像没跌，实际当日已经 -3.6% —— 这个口径会把风险讲小。
         * 5 分钟只作为小字附注，说明「这条消息自己打出的边际反应」。
         * 收益类（美债）的当日百分比口径与基点对不上，仍以 5 分钟基点为主。 */
        const useDay = !!fd && it.unit !== 'bp';
        const main = useDay ? fd : f5;
        const sub = useDay ? `<i class="imp-5m" title="消息发出后 5 分钟的边际变动">5分 ${f5.text}</i>` : '';
        // 消息出来前就在同向跑 → 资金抢跑，这是很值钱的信息
        const sc = w.NewsVerify.scaleOf(it.k);
        const pre = (Math.abs(it.pre || 0) >= sc.clear && Math.sign(it.pre) === Math.sign(it.chg))
          ? '<i class="imp-pre" title="消息出来前 12 分钟就已经同向在跑，资金抢跑">抢跑</i>' : '';
        return `<div class="imp-r${(it.moved || (useDay && Math.abs(main.pct) >= 1)) ? '' : ' quiet'}">
          <span class="imp-n">${esc(main.name)}${pre}</span>
          ${sub}
          ${sparkSVG(it.spark, main.up)}
          <b class="${main.up ? 'up' : 'down'}">${main.text}</b>
        </div>`;
      }).join('');
      // 没打出波动的消息不该占三行 —— 压成一行，把版面留给真正有反应的
      // 拿不到当日快照时不能说「当日涨跌」——那是 5 分钟口径，混着写就是误导
    const anyDay = (r.items || []).some(it => it.day != null && it.unit !== 'bp');
    const chgLab = anyDay ? '当日涨跌' : '消息后 5 分钟';
    if (r.verdict === 'flat') {
        el.className = 'c-imp tight';
        el.hidden = false;
        el.innerHTML = `<div class="imp-flat">
          <span class="if-l">${r.partial ? '已到 ' + r.items.length + '/' + ((src.direct || []).length || r.items.length) + ' 个标的' : chgLab}</span>
          ${r.items.map(it => {
            const fd = w.NewsVerify.fmtDay(it);
            const f = (fd && it.unit !== 'bp') ? fd : w.NewsVerify.fmt(it);
            return `<span class="if-i">${esc(f.name)}<b class="${f.up ? 'up' : 'down'}">${f.text}</b></span>`;
          }).join('')}
        </div>`;
      } else {
        el.className = 'c-imp ' + r.verdict;
        el.hidden = false;
        el.innerHTML = `<div class="imp-h">
            <span class="imp-tag">${esc(r.label)}</span>
            <span class="imp-l">${r.partial ? '数据积累中' : chgLab} · 最大 ${esc(r.maxTxt || '')}</span>
          </div>
          <div class="imp-list">${rows}</div>`;
      }
      // 关联标的清单始终保留：验证可能只覆盖到部分品种，清单才是完整的
    });

    // 刚发出来的消息，分钟线还没走到「消息后 5 分钟」——过一会儿自动重算一次
    if (needRetry) {
      clearTimeout(runVerify._t);
      runVerify._t = setTimeout(() => {
        if (vfSeq === seq) { w.NewsVerify.clear && w.NewsVerify.clear(); renderFeed(); }
      }, 95000);
    }
    /* 面板填完再钉一次位置（见 guardPin 注释）*/
    guardPin();
  }

  /* v830：快讯页「仅标红」快捷按钮（纯展示层过滤，池子始终保留全量 S/A/B）。
   * 开关状态在 S.redOnly（非持久化），默认态随级别走（B 开 / 其余关），
   * 点击即时重绘：列表 + 级别计数 + 类别计数同步联动。 */
  function redOnlyBtnHTML() {
    const on = !!S.redOnly;
    return `<button type="button" id="btnRedOnly" class="snr-red${on ? ' on' : ''}" role="switch" aria-checked="${on ? 'true' : 'false'}" title="${on ? '仅看平台标红稿（点击看全量）' : '当前看全量（点击仅看平台标红稿）'}"><span class="snr-red-t">仅标红</span><span class="snr-sw" aria-hidden="true"></span></button>`;
  }
  function bindRedOnlyBtn(box) {
    const b = box && box.querySelector('#btnRedOnly');
    if (b) b.onclick = toggleRedOnly;
  }
  function toggleRedOnly() {
    S.redOnly = !S.redOnly;
    /* v831：把切换结果写回「当前级别」自己的状态（各级别独立记忆、互不串扰） */
    if (S.redOnlyByGrade) S.redOnlyByGrade[S.grade] = S.redOnly;
    S.limit = 60;
    renderSNR();
    renderGradeFilters();
    renderTopicFilters();
    renderFeed(false);
    try { window.scrollTo(0, 0); } catch (err) {}
  }

  function renderSNR() {
    const st = S.liveStats;
    const box = $('#snr');
    if (S.flashState === 'live' && st && st.fetched) {
      const det = st.srcDetail || [];
      const okN = det.filter(x => x.ok).length;
      /* 文案口径（v115；v804 窗与列表一致）：
       *   st.kept   = 这一轮抓取里通过筛选的条数（去重前）
       *   在库 N    = 近 72 小时 S/A + 近 24 小时 B、过标红闸、跨源合并之后的实际展示条数
       * 两者天然不等（同一件事被财联社/见闻/格隆汇重复报道会合并成一张卡），
       * 所以必须分别写清楚，否则用户会拿 78 和 63 对照，以为丢了 15 条。 */
      const inWinN = S.news.filter(n => n.level !== 'C' && passRed(n) && inWindow(n)).length;
      /* v830：第一行统计、第二行「扫描 N 条 · X/Y 源在线」左右两端对齐 + 右侧「仅标红」按钮
       * （不新增独立行、不挤压上方级别/类别筛选栏）。 */
      box.innerHTML = `<div class="snr-l1"><b>${st.kept}</b> 条本轮通过 · 去重合并后 <b>${inWinN}</b> 条在库`
        + ` · S ${st.s || 0} / A ${st.a || 0} / B ${st.b || 0}`
        + ` · 丢弃 <b>${(100 - (st.snr || 0)).toFixed(1)}%</b></div>`
        + `<div class="snr-l2"><span class="snr-note">扫描 ${st.fetched} 条 · ${det.length ? okN + '/' + det.length : (st.sources || []).length} 源在线</span>`
        + `${redOnlyBtnHTML()}</div>`;
      bindRedOnlyBtn(box);
      return;
    }
    const live = S.news.filter(n => n.live === true).length;
    const other = S.news.length - live;
    /* v541：状态文案只在「真在刷」或「没接入」时出现。
     *   - 用户主动下拉刷新中 → 「刷新中…」，刷新结束即消失（给用户明确的完成信号）
     *   - 首屏接入中 → 「正在接入新闻源…」
     *   - 已接入且空闲 → 不显示任何状态字（原「实时抓取中」是常驻说明，容易被误读成
     *     一直在加载/卡住，用户明确要求删掉）
     *   - 未接入 → 保留提示 */
    const note = S.refreshing ? '刷新中…'
      : S.flashState === 'connecting' ? '正在接入新闻源…'
      : S.flashState === 'live' ? '' : '快讯源当前未接入，保留上次抓到的内容';
    const left = live
      ? `<span class="snr-l1-txt"><b>${live}</b> 条在库${other ? ` · <b>${other}</b> 条示例/演示` : ''}${note ? ` <span class="snr-note${S.refreshing ? ' refreshing' : ''}">${note}</span>` : ''}</span>`
      : `<span class="snr-note${S.refreshing ? ' refreshing' : ''}"><b>0</b> 条 · ${note || '未接入真实快讯源 · 本终端不提供任何伪造新闻兜底'}</span>`;
    box.innerHTML = `<div class="snr-l2">${left}${redOnlyBtnHTML()}</div>`;
    bindRedOnlyBtn(box);
  }

  /* ---------------- 逐源状态 ----------------
   * 把本轮抓取结果按源摊开：哪个源通了（几条、走哪条通道）、哪个源挂了（原因）。
   * 数据来自 LiveNews.collect() 返回的 stats.srcDetail，服务端形态下由后端 stats 兼容。 */
  /* ---------------- 源状态持久化（重载后不闪「未接入」） ----------------
   * 用户口径（11-06）：「所有源都是接通的状态，刷新就不去动源」。
   * 手机浏览器/微信 webview 的原生下拉刷新有时拦不住，会整页重载，
   * 内存里的源状态随之清零 —— 页面于是显示「连接中 / 未接入」，
   * 要等一轮抓取跑完才恢复，体感就是「每次刷新源都重新接一遍」。
   * 这里把上一轮的逐源结果落盘，启动时先铺上去：界面立刻是「已接入 N/N」，
   * 真实抓取在后台静默覆盖。源真挂了也会在首轮之后如实刷新。
   * TTL 30 分钟：超过就不要了，避免长时间没打开时展示过期的"全通"假象。 */
  const SRC_STATE_KEY = 'mm_srcdetail_v1';
  const SRC_STATE_TTL = 30 * 60 * 1000;
  /* v453：源状态白名单 = 固定 10 源，绝不显示组合 src（如"金十/同花顺/..."）。
   * v452 曾把云端池子的组合 src 当独立源写进缓存 → 显示 18/18，已作废。 */
  const SRC_WHITELIST = ['金十数据', '华尔街见闻', '财联社', '财联社深度', '格隆汇',
    '同花顺', '东方财富', '口罩哥KZG', '川普言论', '新浪财经'];

  function saveSrcState(st) {
    try {
      if (!st || !Array.isArray(st.srcDetail) || !st.srcDetail.length) return;
      // 只存10源白名单内的，丢弃任何组合/历史残留 src
      st.srcDetail = st.srcDetail.filter(d => d && SRC_WHITELIST.indexOf(d.name) >= 0);
      if (!st.srcDetail.length) return;
      store.set(SRC_STATE_KEY, {
        t: Date.now(),
        srcDetail: st.srcDetail.map(d => ({
          name: d.name, ok: !!d.ok, count: Number(d.count) || 0,
          err: d.ok ? '' : String(d.err || '').slice(0, 120), via: d.via || '',
        })),
        fetched: st.fetched || 0, kept: st.kept || 0,
        s: st.s || 0, a: st.a || 0, b: st.b || 0, filtered: st.filtered || 0,
        snr: st.snr || 0,
      });
    } catch (e) { /* 存不下就只是没有这层兜底 */ }
  }

  function restoreSrcState() {
    let v = null;
    try { v = store.get(SRC_STATE_KEY, null); } catch (e) { return false; }
    if (!v || !v.t || Date.now() - v.t > SRC_STATE_TTL) return false;
    if (!Array.isArray(v.srcDetail) || !v.srcDetail.length) return false;
    // v453：检测 v452 污染缓存——只要有一条非10源白名单的 src（组合src），
    // 就判定整份缓存被污染，直接删除并放弃恢复（让实时抓取重建正确的10源状态）。
    const polluted = v.srcDetail.some(d => !d || SRC_WHITELIST.indexOf(d.name) < 0);
    if (polluted) { try { localStorage.removeItem(SRC_STATE_KEY); } catch (e) {} return false; }
    const cleanDetail = v.srcDetail.filter(d => d && SRC_WHITELIST.indexOf(d.name) >= 0);
    if (!cleanDetail.length) return false;
    const okList = cleanDetail.filter(d => d.ok);
    S.liveStats = {
      srcDetail: cleanDetail,
      sources: okList.map(d => d.name + ':' + d.count),
      fetched: v.fetched, kept: v.kept, filtered: v.filtered,
      s: v.s, a: v.a, b: v.b, snr: v.snr || 0,
      restored: true,
    };
    /* 上一轮有源接通 → 直接按「实时」渲染，别让顶部先闪一个"未接入" */
    if (okList.length) S.flashState = 'live';
    return true;
  }

  function srcDetailList() {
    const st = S.liveStats;
    if (!st) return [];
    if (Array.isArray(st.srcDetail) && st.srcDetail.length) return st.srcDetail;
    // 服务端形态：只有 sources 字符串，退化成「name:count」列表
    return (st.sources || []).map(s => {
      const p = String(s).split(':');
      return { name: p[0], ok: true, count: parseInt(p[1], 10) || 0, err: '', via: '服务端' };
    });
  }

  /* 「失败」要分两种，别混成一个红叉：
   *   need —— 站点不开放跨域，必须经中转；浏览器里本来就取不到，装 App 就能直取
   *   bad  —— 真的挂了（HTTP 错误 / 超时 / 格式变了），需要修
   * 混在一起会让人以为「九个源挂了五个」，其实只有一个是真的坏。 */
  function needRelay(d) {
    return !d.ok && /不开放跨域|必须经中转|需要中转/.test(String(d.err || ''));
  }

  function renderSrcGrid() {
    const box = $('#srcGrid');
    if (!box) return;
    const det = srcDetailList();
    /* 首次安装 / 清过缓存时没有历史状态可恢复，第一轮抓取要几秒才有结果。
     * 以前这里直接留空，用户看到的就是「源状态整块消失」，很像坏了。
     * 给一句「正在接入」的占位，明确告诉用户是在连、不是没连上。 */
    if (!det.length) {
      box.innerHTML = '<span class="srcgrid-hd">正在接入新闻源…</span>';
      return;
    }
    const okN = det.filter(x => x.ok).length;
    const needL = det.filter(needRelay);
    const hard = det.filter(x => !x.ok && !needRelay(x));
    const tail = (needL.length ? ' · ' + needL.length + ' 需中转' : '')
      + (hard.length ? ' · ' + hard.length + ' 失败' : '');
    box.innerHTML = `<span class="srcgrid-hd">源状态 ${okN}/${det.length}${tail}</span>`
      + det.map(d => {
        const isNeed = needRelay(d);
        const cls = d.ok ? 'ok' : isNeed ? 'need' : 'bad';
        /* 数字必须是「点开后真能看到几条」，而不是「本轮抓到几条」。
         * 用户报：口罩哥显示 12、川普显示 10，点进去只有 2 条 / 0 条 ——
         * 因为抓回来的原始条目大部分被判 C 丢弃或跨源合并了。
         * 显示原始抓取量会让人以为筛选坏了。 */
        const shown = S.news.filter(n => String(n.src || '').indexOf(d.name) >= 0).length;
        const tip = d.ok
          ? (shown
              ? `${d.name}：入库 ${shown} 条（本轮抓取 ${d.count} 条，其余判为杂讯或与其他源合并）`
                + ` · ${d.via || '直连'} · 点一下只看这个源`
              /* 0 条要区分「源挂了」和「源通了但这一时段没有标红稿」——
               * 东方财富、财联社这类源在一段时间内确实可能一条标红都没有，
               * 显示 0 会让人误以为抓取坏了。 */
              : `${d.name}：已接通，本轮抓取 ${d.count} 条，`
                + `但都不是平台标红稿（当前口径只显示标红）· ${d.via || '直连'}`)
          : isNeed
            ? `${d.name}：不开放跨域，网页版取不到；App 版内置直取通道，可正常拉到`
            : `${d.name} 不可用：${d.err || '未知原因'}（${d.via || '直连'}）`;
        const badge = d.ok ? shown : isNeed ? '⇄' : '!';
        const on = S.srcFilter === d.name;
        /* 有数据的源做成可点的：点一下只看这个源，再点取消。
         * 挂了的源不给点（点了也是空的，只会误导）。 */
        if (!d.ok) {
          return `<span class="sg ${cls}" title="${esc(tip)}"><i class="sg-dot"></i>${esc(d.name)}`
            + `<b class="sg-n">${badge}</b></span>`;
        }
        return `<button class="sg ${cls}${on ? ' on' : ''}${shown ? '' : ' zero'}" data-src="${esc(d.name)}" title="${esc(tip)}">`
          + `<i class="sg-dot"></i>${esc(d.name)}<b class="sg-n">${badge}</b></button>`;
      }).join('');
    /* 事件委托挂在容器上；每次 renderSrcGrid 都重设一次 onclick，
     * 不会叠加监听（覆盖写），也不会因为 innerHTML 重建而失效。 */
    box.onclick = (e) => {
      const b = e.target.closest('.sg[data-src]');
      if (!b) return;
      const name = b.dataset.src;
      S.srcFilter = (S.srcFilter === name) ? '' : name;
      renderSrcGrid();
      renderFeed();
      // 筛选后回到列表顶部，否则用户还停在滚动位置看不出变化
      try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (err) {}
    };
  }

  function renderSrcList() {
    const det = srcDetailList();
    if (!det.length) return '';
    const okN = det.filter(x => x.ok).length;
    return `<div class="srclist">` + det.map(d => {
      const isNeed = needRelay(d);
      const cls = d.ok ? 'ok' : isNeed ? 'need' : 'bad';
      const ic = d.ok ? '✓' : isNeed ? '⇄' : '✕';
      const meta = d.ok
        ? `${d.count} 条 · ${d.via || '直连'}`
        : `${d.err || '未知原因'} · ${d.via || '直连'}`;
      return `<div class="srcrow ${cls}"><span class="sr-ic">${ic}</span>`
        + `<span class="sr-main"><span class="sr-name">${esc(d.name)}</span>`
        + `<span class="sr-meta">${esc(meta)}</span></span></div>`;
    }).join('') + `</div>`
      + `<div class="srcrow idle" style="margin-top:2px"><span class="sr-ic">·</span><span class="sr-main">`
      + `<span class="sr-meta">本轮 ${okN}/${det.length} 个源可用。失败源会在下一轮自动重试，`
      + `必要时可切到服务端形态（server.py）获取完整 8 源。</span></span></div>`;
  }

  /* ---------------- 雷达 ---------------- */
  let radar = null;

  const chgLabel = (r) => {
    if (r.bp == null) return U.pct(r.chg);
    const s = r.bp.toFixed(1);
    if (Math.abs(parseFloat(s)) < 0.05) return '0.0bp';
    return (r.bp >= 0 ? '+' : '') + s + 'bp';
  };

  const ST_TEXT = {
    quiet: '平静', attributed: '异动·已归因', unattributed: '异动·未归因',
    'news-confirmed': '新闻补获', closed: '休市', offline: '取数失败'
  };

  const SCALE_NAME = {
    flash: '1~3 分钟', fast: '5 分钟', mid: '15 分钟', slow: '30 分钟',
    1: '1 分钟', 2: '2 分钟', 3: '3 分钟', 5: '5 分钟', 15: '15 分钟', 30: '30 分钟'
  };

  /** 统一的窗口文案：优先用真实 win，别用档位名糊过去 */
  const winTxt = (r) => {
    if (r && r.win === 0) return '当日累计';       // 跳空 / 慢跌的「尺度」就是全天
    const v = r && r.win;
    return (v ? v + ' 分钟' : (SCALE_NAME[r && r.scale] || '30 分钟'));
  };

  /* 预警语句 —— 必须把「持续了多久」「这波多少」「当日多少」三件事分开说。
   * 用户截图里 VIX 已经跌了 46 分钟、当日 -18.67%，横幅却写
   * 「5 分钟直线跳水 -18.67%」：`r.win || 5` 把当日尺度(win=0) 兜成了 5，
   * 而 chgLabel 给的是当日幅度 —— 两处叠加，等于把当日跌幅谎报成 5 分钟跌幅。
   * 规则（用户口径）：
   *   ① 本轮已持续 ≥8 分钟 → 「近 N 分钟持续下跌 x%，当日跌幅已达 y%」
   *   ② 本轮很短          → 「5 分钟内迅速跳水 x%，当日跌幅已达 y%」
   *   ③ 跌幅主要在开盘跳空 → 「今日跳空低开 x%」（不许说「持续 N 分钟」）
   */
  /* v290-rev：行情缺失时 chg/bp 可能 NaN，之前会渲染出「迅速跳水 NaN%」，兜底 -- */
  const magTx = (v, bp) => (!isFinite(v) ? '--' : (bp == null
    ? Math.abs(v).toFixed(2) + '%'
    : Math.abs(v).toFixed(1) + 'bp'));

  const alarmWords = (r) => {
    if (!r) return '异动';
    if (!isFinite(r.chg) && !isFinite(r.bp) && !isFinite(r.dayPct)) return '异动待确认（行情暂缺）';
    /* v260：重复提醒状态机给出的精确标签（V 反 / 再下一台阶）优先，
     * 否则会被「近 N 分钟持续下跌」这类通用文案盖掉，用户看不出是升级报警。 */
    if (r.alertLabel) return r.alertLabel;
    const day = (r.dayPct != null && Math.abs(r.dayPct) >= 0.05) ? r.dayPct : null;
    const dayAbs = day == null ? null : Math.abs(day);
    const R = r.run;
    /* 加密 24 小时交易，没有「今日开盘」这回事 —— dayPct 的基准是币安 ticker
     * 的 24 小时前价格。把这句写成「今日累计」，用户会以为涨的是今天白天
     * （用户截图：ETH「今日累计上涨 7.24%」，实际那 7% 是昨晚 22:00 一波走完的）。
     * 所以加密改口径叫「近 24 小时」，其余品种仍按当日。 */
    const dayWord = (U.get(r.key) || {}).grp === 'crypto' ? '近 24 小时' : '今日';
    /* 维持状态：这一轮没有新的窗口越线，但**波动率仍显著高于常态** ——
     * 行情还没平息（用户口径：「回落也是杀盘」）。
     * 这时候说「某分钟迅速拉升」是错的，应该说清「还在剧烈波动」，
     * 并且给出量化依据（当前波动率是常态的几倍），让用户知道不是拍脑袋。 */
    if (r.holding) {
      const z = r.volZ && r.volZ > 0 ? r.volZ.toFixed(1) : '';
      const dz = dayAbs == null ? ''
        : `，${dayWord}累计${day >= 0 ? '上涨' : '下跌'} ${dayAbs.toFixed(2)}%`;
      return z ? `波动仍未平息（当前波动率是常态的 ${z} 倍）${dz}` : `波动仍未平息${dz}`;
    }
    if (R && R.durMin >= 8) {
      const up = R.cum >= 0;
      const gap = R.gapPct || 0;
      const cumAbs = Math.abs(R.cum);
      const tail = R.expanding
        ? `，${up ? '涨幅' : '跌幅'}仍在扩大` : '，动能已衰减';
      // ① 跳空型：既要说清「跌了多久」，也不能隐瞒其中大半是开盘一次走完的
      if (R.day && dayAbs != null && Math.abs(gap) >= 0.5 && Math.sign(gap) === Math.sign(R.cum)) {
        const again = (R.openPct || 0) >= 0;
        return `近 ${R.durMin} 分钟持续${again ? '上涨' : '下跌'} ${magTx(R.openPct || 0, r.bp)}`
          + `（开盘已跳空${gap >= 0 ? '高开' : '低开'} ${Math.abs(gap).toFixed(2)}%）`
          + `，当日${up ? '涨幅' : '跌幅'}已达 ${dayAbs.toFixed(2)}%`
          + (R.expanding ? '，波动仍在扩大' : '');
      }
      // ② 累计≈当日（起点就是昨收）：同一个数字不要在一句话里说两遍
      if (r.bp == null && dayAbs != null
        && Math.sign(R.cum) === Math.sign(day) && Math.abs(cumAbs - dayAbs) < 0.2) {
        return `${dayWord}累计${up ? '上涨' : '下跌'} ${cumAbs.toFixed(2)}%，已持续 ${R.durMin} 分钟${tail}`;
      }
      // ③ 普通持续：窗口只是这一波，当日另有更大的数字
      const dayTx = dayAbs == null ? ''
        : `，当日${day >= 0 ? '涨幅' : '跌幅'}已达 ${dayAbs.toFixed(2)}%`;
      return `近 ${R.durMin} 分钟持续${up ? '上涨' : '下跌'} ${magTx(R.cum, r.bp)}${dayTx}${tail}`;
    }
    const dayTx = dayAbs == null ? ''
      : `，当日${day >= 0 ? '涨幅' : '跌幅'}已达 ${dayAbs.toFixed(2)}%`;
    /* 当日尺度命中、但最近这一段还不长：说的是「今天累计跌了多少」，
     * 不能写「今日迅速跳水」—— 那等于把一整天的跌幅说成一次跳水。 */
    if (r.win === 0 && dayAbs != null) {
      /* 「最近 N 分钟仍在上行」必须真有幅度，否则就是凑字。
       * 用户报：ETH 横盘时段，横幅写「最近 3 分钟仍在上行」，
       * 但分时图上是平的 —— 那 3 分钟其实只动了 0.005%。
       * 门槛取「该品种 5 分钟阈值的 1/8」与 0.1% 中的小者，噪声级别不算「在走」。 */
      const minMove = Math.min(0.1, (r.thr || 1) * 0.125);
      const still = (R && R.durMin >= 2 && Math.abs(R.cum) >= minMove)
        ? `，最近 ${R.durMin} 分钟${R.cum >= 0 ? '仍在上行' : '仍在走低'} ${Math.abs(R.cum).toFixed(2)}%` : '';
      return `${dayWord}累计${day >= 0 ? '上涨' : '下跌'} ${dayAbs.toFixed(2)}%${still}`;
    }
    const head = (r.win || 5) + ' 分钟内';
    return `${head}迅速${r.chg >= 0 ? '拉升' : '跳水'} ${magTx(r.bp == null ? r.chg : r.bp, r.bp)}${dayTx}`;
  };

  function radarSummary(results, inst) {
    const un = results.filter(r => r.status === 'unattributed');
    const attr = results.filter(r => r.status === 'attributed');
    const closed = results.filter(r => r.status === 'closed').length;
    const off = results.filter(r => r.status === 'offline').length;
    const staleN = results.filter(r => r.status === 'dataStale').length;
    // 逼近阈值：还没击穿，但已经用掉 80% 以上的额度 —— 提前给个眼神
    /* v823：near 仅统计 quiet（P0-B 后 closed 品种不再 quiet，天然排除；此处显式双保险） */
    const near = results.filter(r => r.status === 'quiet' && r.status !== 'closed' && Math.abs(r.chg) / (r.thr || 1) >= 0.8).length;
    // 新闻补获：行情链路漏掉、靠新闻报出来又经 K 线验证的事件
    const news = (inst && inst.newsLog ? inst.newsLog : []).filter(x => Date.now() - x.at < 4 * 3600e3).length;
    // 动态波动率库覆盖情况
    const vp = w.VolProfile;
    const bankDays = vp && vp.VolBank ? vp.VolBank.size : 0;
    const dyn = results.filter(r => r.thrSrc === 'adaptive' || r.thrSrc === 'blend').length;
    const total = results.length || 1;

    // 一行数字带：首屏要直接看到矩阵，说明性文字全部沉到页底折叠块
    const calib = '<div class="rs-calib">六尺度'
      + (bankDays ? ' · 动态库 ' + bankDays + ' 日' : ' · 静态先验阈值')
      + (dyn ? ' · ' + dyn + '/' + total + ' 动态' : '')
      + '</div>';
    /* v100：五个统计项都可点开 —— 用户口径「异动矩阵下面四个分类要能点开看到列表，
     * 有归因的要写出归因，有链接到新闻的要能点开新闻详情」。
     * 用 data-rs 标记分类，点击后走 openRadarList()。 */
    $('#radarSummary').innerHTML = `
      <div class="rs-i rs-btn" data-rs="all" role="button" tabindex="0"><b>${results.length}</b><span>品种</span></div>
      <div class="rs-i rs-btn ${un.length ? 'hot' : ''}" data-rs="un" role="button" tabindex="0"><b>${un.length}</b><span>未归因</span></div>
      <div class="rs-i rs-btn" data-rs="attr" role="button" tabindex="0"><b>${attr.length}</b><span>已归因</span></div>
      <div class="rs-i rs-btn ${news ? 'warm' : ''}" data-rs="news" role="button" tabindex="0"><b>${news}</b><span>新闻补获</span></div>
      <div class="rs-i rs-btn ${near ? 'warm' : ''}" data-rs="near" role="button" tabindex="0"><b>${near}</b><span>逼近阈值</span></div>
      ${(closed || off || staleN) ? `<div class="rs-note">${closed ? closed + ' 休市' : ''}${closed && (off || staleN) ? ' · ' : ''}${staleN ? staleN + ' 数据陈旧' : ''}${staleN && off ? ' · ' : ''}${off ? off + ' 取数失败' : ''}${inst ? ' · 已扫 ' + inst.scans + ' 轮' : ''}</div>` : ''}
      ${calib}`;
    const rsBar = $('#radarSummary');
    if (rsBar) {
      rsBar.onclick = (e) => {
        const it = e.target.closest('[data-rs]');
        if (it) openRadarList(it.dataset.rs);
      };
      rsBar.onkeydown = (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const it = e.target.closest('[data-rs]');
        if (it) { e.preventDefault(); openRadarList(it.dataset.rs); }
      };
    }
  }

  /* ---------------- 统计项 → 明细列表（v100） ----------------
   * 用户口径：「异动矩阵下面四个分类要能点开看到列表，有归因的要写出归因，
   * 有链接到新闻的要能点开新闻详情」。
   * 复用 #newsSheet 的全屏弹层（.nsheet / .ns-body），不新造一套遮罩样式。 */
  /* 新闻补获项的结构和 scan 结果不同（r.news 带新闻、r.cause 为空），
   * 不能复用品种行模板 —— 否则会错误显示「25 分钟内无可归因消息」。 */
  function rsNewsRowHTML(r) {
    const n = r.news || {};
    const up = (r.chg || 0) >= 0;
    const title = n.title || '（无标题）';
    const link = n.id
      ? `<button class="rl-n" data-news="${esc(n.id)}">${esc(title)}</button>`
      : (n.url
        ? `<button class="rl-n" data-open="${esc(n.url)}">${esc(title)}</button>`
        : `<b class="rl-nt">${esc(title)}</b>`);
    const chg = ((r.chg || 0) >= 0 ? '+' : '') + (r.chg || 0).toFixed(2) + '%';
    return `<div class="rl-row">
      <div class="rl-h">
        <b>${esc(r.name || r.short || r.key || '')}</b>
        <i class="${up ? 'up' : 'down'}">${chg}</i>
        <span>${r.win || 30}分窗口 · 行情已印证 · ${agoText(r.at)}</span>
        <button class="rl-go" data-k="${esc(r.key || '')}">看图 →</button>
      </div>
      <div class="rl-r"><em class="ok">新闻补获</em>${link}
        <span class="rl-src">${esc(n.src || '快讯')}${n.ts ? ' · ' + agoText(n.ts) : ''}</span></div>
    </div>`;
  }

  function rsRowHTML(r) {
    if (r.news) return rsNewsRowHTML(r);
    const up = r.chg >= 0;
    const cause = r.cause || null;
    let reason;
    if (cause && (cause.id || cause.url || cause.title)) {
      const btn = cause.id
        ? `<button class="rl-n" data-news="${esc(cause.id)}">${esc(plain(cause.title))}</button>`
        : (cause.url
          ? `<button class="rl-n" data-open="${esc(cause.url)}">${esc(plain(cause.title))}</button>`
          : `<b class="rl-nt">${esc(plain(cause.title))}</b>`);
      reason = `<div class="rl-r"><em class="ok">归因</em>${btn}
        <span class="rl-src">${esc(cause.src || '快讯')}${cause.ts ? ' · ' + agoText(cause.ts) : ''}</span></div>`;
    } else if (r.echoOnly) {
      reason = `<div class="rl-r"><em>未归因</em><span class="rl-src">25 分钟内只有行情播报（涨跌幅 / 跳水类），没有事件级原因 —— 不拿结果当原因</span></div>`;
    } else {
      reason = `<div class="rl-r"><em>未归因</em><span class="rl-src">25 分钟内无可归因消息 —— 资金或已提前定价</span></div>`;
    }
    const chg = r.bp != null
      ? (r.chg >= 0 ? '+' : '') + (r.chg || 0).toFixed(2) + 'bp'
      : (r.chg >= 0 ? '+' : '') + (r.chg || 0).toFixed(2) + '%';
    return `<div class="rl-row">
      <div class="rl-h">
        <b>${esc(r.name || r.short || r.key || '')}</b>
        <i class="${up ? 'up' : 'down'}">${chg}</i>
        <span>${r.win || 5}分窗口 · 阈值 ${(r.thr || 0).toFixed(2)}%</span>
        <button class="rl-go" data-k="${esc(r.key || '')}">看图 →</button>
      </div>${reason}</div>`;
  }

  function openRadarList(kind) {
    if (!radar) return;
    const results = Object.values(radar.state || {});
    let list = [];
    let title = '全部品种';
    if (kind === 'news') {
      list = (radar.newsLog || []).filter(x => Date.now() - x.at < 4 * 3600e3);
      title = '新闻补获';
    } else if (kind === 'un') {
      list = results.filter(r => r.status === 'unattributed');
      title = '未归因异动';
    } else if (kind === 'attr') {
      list = results.filter(r => r.status === 'attributed');
      title = '已归因异动';
    } else if (kind === 'near') {
      list = results.filter(r => r.status === 'quiet' && Math.abs(r.chg) / (r.thr || 1) >= 0.8)
        .sort((a, b) => Math.abs(b.chg) / b.thr - Math.abs(a.chg) / a.thr);
      title = '逼近阈值';
    } else {
      list = results.slice().sort((a, b) => Math.abs(b.chg) / (b.thr || 1) - Math.abs(a.chg) / (a.thr || 1));
    }
    const box = $('#newsSheet');
    if (!box) return;
    S.curNews = null;
    box.className = 'nsheet on';
    syncLock();
    box.scrollTop = 0;
    bindTapClose(box, '.ns-scroll', closeNews);
    const body = list.length
      ? list.map(rsRowHTML).join('')
      : '<div class="empty sm">这个分类下暂时没有品种</div>';
    box.innerHTML = `<div class="ns-mask"></div>
      <div class="ns-body">
        <div class="ns-h">
          <div class="ns-meta">
            <span class="c-cat">${esc(title)}</span>
            <em>${list.length} 个</em>
            <button class="ns-x" aria-label="关闭">✕</button>
          </div>
          <h2 class="ns-title">${esc(title)} · ${list.length}</h2>
        </div>
        <div class="ns-scroll">${body}</div>
      </div>`;
    window.__rsList = { kind: kind, list: list };
  }

  function radarActiveHTML(results, inst) {
    // 新闻补获的事件不在 scan 的 results 里（scan 每 20 秒会重写 state），
    // 单独从 inst.newsLog 取最近 4 小时的
    const news = inst && inst.newsLog
      ? inst.newsLog.filter(x => Date.now() - x.at < 4 * 3600e3)
      : [];
    const act = results.filter(r => r.status === 'unattributed' || r.status === 'attributed');
    if (!act.length && !news.length) {
      const near = results
        .filter(r => r.status === 'quiet')
        .sort((a, b) => Math.abs(b.chg) / b.thr - Math.abs(a.chg) / a.thr)
        .slice(0, 3);
      return `<div class="calm">
        <div class="calm-ic">◌</div>
        <div class="calm-tx">
          <b>当前没有品种击穿阈值</b>
          <span>每 20 秒扫描一次全池，一旦击穿立即亮红灯并弹窗提示</span>
        </div>
        ${near.length ? `<div class="calm-near">${near.map(r => `
          <div class="cn-row"><span>${esc(r.short)}</span>
            <i><em style="width:${Math.min(100, Math.abs(r.chg) / r.thr * 100).toFixed(0)}%"></em></i>
            <b class="${r.chg >= 0 ? 'up' : 'down'}">${chgLabel(r)}</b></div>`).join('')}
          <div class="cn-tip">最接近阈值的三个</div></div>` : ''}
      </div>`;
    }
    /* 「持续多久 + 累计多少 + 当日多少」这一行是这次的核心补强：
     * 只看 5 分钟窗口，会把布油「已经跌了 3.6%」说成「只跌了 0.3%」，
     * 视觉上等于告诉用户「没事」，方向判断直接错。 */
    const runLine = (r) => {
      const R = r.run;
      if (!R || R.durMin < 2) return '';
      const f = (v) => (v >= 0 ? '+' : '') + (Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2)) + '%';
      const day = (r.dayPct != null && Math.abs(r.dayPct) >= 0.03)
        ? `<span>当日 <b class="${r.dayPct >= 0 ? 'up' : 'down'}">${f(r.dayPct)}</b></span>` : '';
      const expTxt = R.expanding ? (R.cum >= 0 ? '涨幅仍在扩大' : '跌幅仍在扩大') : '动能衰减';
      return `<div class="ra-run">
        ${R.day
          ? `<span>今日 <b class="${R.cum >= 0 ? 'up' : 'down'}">${f(R.cum)}</b></span>
             <span>已持续 <b>${R.durMin}</b> 分</span>`
          : `<span>已持续 <b>${R.durMin}</b> 分</span>
             <span>累计 <b class="${R.cum >= 0 ? 'up' : 'down'}">${f(R.cum)}</b></span>
             ${day}`}
        <i class="run-tag ${R.expanding ? 'exp' : 'ease'}">${expTxt}</i>
      </div>`;
    };

    const cards = act.map(r => {
      const useRun = r.run && r.run.durMin >= 2 && r.bp == null;
      const mainChg = useRun ? r.run.cum : r.chg;
      const up = mainChg >= 0;
      const p = Math.min(100, Math.abs(r.chg) / r.thr * 100);
      const sc = winTxt(r);
      return `<div class="ra ${r.status}" data-k="${esc(r.key)}">
        <div class="ra-h">
          <span class="ra-dot"></span>
          <b>${esc(r.name)}</b>
          <em>${r.status === 'unattributed' ? '未归因' : '已归因'}</em>
        </div>
        <div class="ra-v"><b class="${up ? 'up' : 'down'}">${chgLabel(useRun ? { chg: mainChg, bp: null } : r)}</b><span>${sc}</span></div>
        ${runLine(r)}
        <div class="ra-b"><i class="${up ? 'up' : 'down'}" style="width:${p.toFixed(0)}%"></i><em></em></div>
        <div class="ra-f">
          <span>${r.bp != null
            ? '振幅 ' + (r.amp * r.last).toFixed(1) + 'bp'
            : '振幅 ' + r.amp.toFixed(2) + '%'}</span>
          <span>${r.bp != null
            ? '阈值 ' + (r.thr * r.last / 100).toFixed(1) + 'bp'
            : '阈值 ' + r.thr.toFixed(2) + '%'}</span>
          <span>现价 <span class="qpx" data-k="${esc(r.key)}">${r.last ? U.fmt(r.key, r.last) : '--'}</span></span>
        </div>
        <div class="ra-t">
          ${r.aiPending
            ? `<span class="ai-pending">${r.cause ? '本地初判 · ' : ''}AI归因中…</span>`
            : (r.status === 'unattributed'
              ? (r.aiChecked
                ? '<span class="ai-checked">AI已排查：暂无明确消息催化</span><button class="ai-recheck" data-ai-recheck="${esc(r.key)}" title="用最新快讯重查一次">重查</button>'
                : (r.echoOnly
                  ? '只有 25 分钟内的行情播报（涨跌幅/跳水类），没有事件级原因 —— 不拿结果当原因'
                  : '快讯库 25 分钟内无可归因消息 —— 资金或已提前定价'))
              : (r.cause
                ? `归因：${r.cause.id
                  ? `<button class="ra-cn" data-news="${esc(r.cause.id)}">${esc(plain(r.cause.title))}</button>`
                  : (r.cause.url
                    ? `<button class="ra-cn" data-open="${esc(r.cause.url)}">${esc(plain(r.cause.title))}</button>`
                    : `<span class="rl-nt">${esc(r.cause.title || '事件快讯')}</span>`)}${r.aiFrom === 'ai' ? '<i class="ai-tag" title="AI归因">AI</i>' : ''}`
                : '已有对应事件快讯，属「消息驱动」波动'))}
          <button class="ra-go" data-k="${esc(r.key)}">看图 →</button>
        </div>
      </div>`;
    });

    // 新闻补获卡片：行情阈值没抓到、但新闻报了且 K 线验证通过
    const newsCards = news.map(r => {
      const up = r.chg >= 0;
      const n = r.news || {};
      const sc = winTxt(r);
      const ago = Math.max(0, Math.round((Date.now() - (n.ts || r.at)) / 60000));
      return `<div class="ra news-confirmed" data-k="${esc(r.key)}">
        <div class="ra-h">
          <span class="ra-dot"></span>
          <b>${esc(r.name)}</b>
          <em>新闻补获</em>
        </div>
        <div class="ra-v"><b class="${up ? 'up' : 'down'}">${chgLabel(r)}</b><span>${sc} · 已验证</span></div>
        ${runLine(r)}
        <div class="ra-b"><i class="${up ? 'up' : 'down'}" style="width:${Math.min(100, Math.abs(r.chg) / (r.thr || 1) * 100).toFixed(0)}%"></i><em></em></div>
        <div class="ra-f">
          <span>实测 ${Math.abs(r.chg).toFixed(2)}%</span>
          <span>门槛 ${(r.need || r.thr || 0).toFixed(2)}%</span>
          <span>${ago} 分钟前</span>
        </div>
        <div class="ra-news">
          <span class="ra-ns">${esc(n.src || '快讯')}</span>
          <button class="ra-nl" ${n.id
            ? `data-news="${esc(n.id)}"`
            : `data-open="${esc(n.url || '')}"`}>${esc(plain(n.title))}</button>
        </div>
        <div class="ra-t">
          行情阈值未触发，由媒体「${esc(n.src || '快讯')}」报道 + K 线回溯验证补入
          <button class="ra-go" data-k="${esc(r.key)}">看图 →</button>
        </div>
      </div>`;
    });

    return newsCards.concat(cards).join('');
  }

  const MX_ST = {
    quiet: '', attributed: '已归因', unattributed: '未归因',
    closed: '休市', dataStale: '数据陈旧', quoteOnly: '分钟线暂缺', offline: '失败'
  };

  // 异动矩阵：一格一个品种，**方块大小 = 异动幅度**
  //   尺寸 3 档：吃掉阈值 ≥100% → 2×2 大块；≥60% → 2×1 宽块；其余 1×1
  //   底色深浅 = 5 档热量（辅助表达，色弱也能靠大小分辨）
  //   色相     = 红涨绿跌；白框 = 已击穿阈值
  //   排序     = 幅度从大到小，大块自然落在左上角
  const HEAT_AT = [0.30, 0.55, 0.80, 1.00];   // 档位分界（相对阈值）
  function heatOf(ratio) {
    let h = 0;
    for (let i = 0; i < HEAT_AT.length; i++) if (ratio >= HEAT_AT[i]) h = i + 1;
    return h;
  }
  /* 异动矩阵的两种展示模式
   *  ─────────────────────────────────────────────
   *  「按大小」(默认)：方块大小＝异动强度的第一视觉信号 ——
   *      领跑者(比值最高)用 2×2 大块，紧随其后的用 2×1 宽块，其余 1×1；
   *      并按「异动从大到小」排到最前面，越大越靠前。
   *  「按颜色」：所有方块等大，按雷达池固定顺序排列，
   *      用底色深浅（0~4 档）表达阈值消耗 —— 经典热力图。
   *  两种模式格内数字都是真实振幅，不放大、不掺排名。
   */
  function sizeTier(rank, ratio) {
    if (!isFinite(ratio) || ratio <= 0) return 1;
    if (rank === 0) return ratio >= 0.5 ? 3 : 2;   // 领跑者：吃掉一半阈值就上 2×2
    if (rank <= 2 && ratio >= 0.12) return 2;      // 前 2~3 名且真的动过 → 宽块
    return 1;
  }

  function mxGridHTML(results) {
    const mode = S.mxMode || 'size';
    const cells = results.map(r => {
      /* v820：dataStale/quoteOnly 也按无有效窗口幅度处理（不参与大小排序），
       * 但 quoteOnly 仍展示报价日涨跌；dataStale 显示 --。 */
      const dead = r.status === 'offline' || r.status === 'closed'
        || r.status === 'dataStale' || r.status === 'quoteOnly';
      const thr = r.thr || 1;
      const ratio = dead ? 0 : Math.abs(r.chg) / thr;
      return { r, dead, ratio, z: 1 };
    });

    if (mode === 'color') {
      // 热力图：等大方块，按雷达池固定顺序，底色表达强度
      const order = new Map(U.RADAR.map((x, i) => [x.k, i]));
      cells.sort((a, b) => (order.get(a.r.key) ?? 99) - (order.get(b.r.key) ?? 99));
    } else {
      // 按大小：异动大的排前面，且方块更大
      cells.sort((a, b) => (a.dead - b.dead) || (b.ratio - a.ratio));
      let rank = 0;
      cells.forEach(c => { if (!c.dead) c.z = sizeTier(rank++, c.ratio); });
    }

    return cells.map(({ r, dead, ratio, z }) => {
      const hit = r.status === 'unattributed' || r.status === 'attributed';
      /* 用户口径：「异动矩阵里大字显示当日涨跌幅是对的，下面可以补上小字 xx分钟振幅xx」
       * 所以大字统一取「当日涨跌幅」（相对昨收），小字补本窗口的振幅。
       * 收益率类（bp）没有「当日百分比」这种说法，仍按窗口 bp 展示。 */
      const isBp = r.bp != null;
      const useRun = hit && r.run && r.run.durMin >= 2 && !isBp;
      const mainChg = useRun ? r.run.cum : r.chg;
      /* v820【P0-3】仅在 dayPct 缺失(null) 时回退窗口涨幅；0.00% 就是 0.00%，
       * 不再因为 |dayPct|<0.01 把 5 分钟窗口涨幅偷偷显示成当日涨跌。 */
      const dayP = (r.dayPct != null) ? r.dayPct : null;
      const bigVal = isBp ? mainChg : (dayP == null ? mainChg : dayP);
      /* v855【负 bp 标红 + 0 值标红修复】bp 品种用 r.bp 定色（与文字同号，杜绝
       * 「当日跌+窗口反弹」的红负矛盾）；平盘灰：非 bp <0.005、bp <0.05 判 flat。 */
      const colorVal = isBp ? r.bp : bigVal;
      const flat = colorVal != null && Math.abs(colorVal) < (isBp ? 0.05 : 0.005);
      const up = flat ? null : (colorVal >= 0);
      const hideBig = r.status === 'offline' || r.status === 'dataStale'
        || (r.status === 'quiet' && r.dayPct == null && r.dayFrom === 'unknown');
      const noShort = r.status === 'dataStale' || r.status === 'quoteOnly' || r.status === 'offline';
      /* 小字的「N 分钟振幅」：当日尺度命中时 r.win=0，拿它自己会写成「日内振幅」，
       * 那不是用户要的「xx分钟振幅xx」。改从 hits 里取 5 分钟那一档的真实振幅。
       * 振幅要带正负号（用户口径），方向跟对应窗口的 chg 走。 */
      let ampV = r.amp, ampWin = r.win, ampDir = r.chg >= 0 ? 1 : -1;
      if (r.win === 0 && Array.isArray(r.hits)) {
        const h5 = r.hits.find(h => h.win === 5)
          || r.hits.find(h => h.win === 15)
          || r.hits.find(h => h.win > 0);
        if (h5) { ampV = h5.amp; ampWin = h5.win; ampDir = h5.chg >= 0 ? 1 : -1; }
      }
      const ampSign = ampDir >= 0 ? '+' : '-';
      const amp = isBp
        ? ampSign + (ampV * r.last).toFixed(1) + 'bp'
        : ampSign + ampV.toFixed(2) + '%';
      const winName = ampWin === 0 ? '日内' : (ampWin || 5) + '分';
      const R = r.run;
      const runTag = (!dead && R && R.durMin >= 2)
        ? (R.day ? ('今日' + (R.expanding ? '·扩大' : ''))
          : `${R.durMin}分${R.expanding ? '·扩大' : ''}`)
        : '';
      /* 小字三段：① 本轮状态（今日·扩大 / 32分·扩大）② 本窗口振幅 ③ 大块再补阈值消耗
       * 窄格子（z1）放不下两段，只留振幅 —— 命中本身已经有白框和红字，
       * 「今日·扩大」在预警卡片和底部胶囊里都还有，不必在 66px 里硬挤。 */
      const tail = dead ? MX_ST[r.status]
        : (r.status === 'quoteOnly' ? MX_ST.quoteOnly
          : (hit ? (runTag || (r.status === 'unattributed' ? '未归因' : '已归因')) : ''));
      const parts = [];
      if (tail && z >= 2) parts.push(tail);
      if (!dead && !noShort) parts.push(`${winName}振幅${amp}`);
      if (z >= 2 && !dead && !hit && !noShort) parts.push('阈值 ' + Math.round(ratio * 100) + '%');
      const tailFull = parts.join(' · ');
      return `<button class="mx-cell z${z} h${heatOf(ratio)} ${flat ? 'dir-flat' : up ? 'dir-up' : 'dir-down'} st-${r.status}"
          data-k="${esc(r.key)}">
        <span class="mx-n">${esc(r.short)}</span>
        <b class="${(dead || hideBig) ? '' : flat ? 'flat' : up ? 'up' : 'down'}">${hideBig ? '--'
          : chgLabel({ chg: bigVal, bp: isBp ? r.bp : null })}</b>
        <span class="mx-tr"><i style="width:${Math.min(100, Math.max(5, ratio * 100)).toFixed(0)}%"></i></span>
        <em class="mx-s">${tailFull}</em>
      </button>`;
    }).join('');
  }

  function renderRadar(results, inst) {
    if (!results) return;
    radarSummary(results, inst);
    const mx = $('#mxGrid');
    if (mx) mx.innerHTML = mxGridHTML(results);
    $('#radarActive').innerHTML = radarActiveHTML(results, inst);
    $('#radarTick').textContent = inst && inst.lastScanAt
      ? `最近扫描 ${hhmmss(inst.lastScanAt)} · 每 ${Math.round((inst.interval || 20000) / 1000)} 秒`
      : '等待首次扫描';

    const log = (inst && inst.log) || [];
    const KIND_TEXT = { unattributed: '无消息确认', attributed: '消息已归因', news: '新闻验证补获' };
    const SCALE_TEXT = { flash: '闪·1~3分', fast: '快·5分', mid: '中·15分', slow: '慢·30分' };
    $('#radarLog').innerHTML = log.length ? log.map(l => `
      <div class="lg-row ${l.kind}">
        <span class="lg-t">${hhmm(l.at)}</span>
        <span class="lg-k">${esc(l.short || l.name)}</span>
        <span class="lg-c ${l.chg >= 0 ? 'up' : 'down'}">${chgLabel(l)}</span>
        <span class="lg-s">${l.win ? l.win + '分' : (SCALE_TEXT[l.scale] || '')}${
          (l.run && l.run.durMin >= 2) ? ' · 累计' + ((l.run.cum >= 0 ? '+' : '') + l.run.cum.toFixed(2)) + '%' : ''
        } · ${KIND_TEXT[l.kind] || ''}</span>
        ${l.kind === 'news' && l.news ? `<i class="lg-news">${esc(plain(l.news.title))}</i>` : ''}
      </div>`).join('') : '<div class="empty sm">本次监听周期内暂无击穿阈值的异动</div>';

    // 异动状态同步到全局（红灯 / 弹窗 / tab 角标）
    syncAlerts(inst);
  }

  /* ---------------- 预警：弹窗 / 红灯 / 角标 ---------------- */
  function syncAlerts(inst) {
    if (!inst) return;
    const act = inst.active();
    const un = act.filter(r => r.status === 'unattributed');
    /* 用户口径：「矩阵页签的小红点数字去掉」——
     * 异动数量在矩阵页顶部那行统计（31 品种 · N 未归因）和顶部红胶囊里都有，
     * 再在底部页签挂个数字属于重复表达。 */
    const bar = $('#alarmBanner');
    if (un.length) {
      const top = un[0];
      /* 【右下角常驻红胶囊已下线】
       * 用户反馈：「右下角的恒指未归因图标删掉，一直在那边挡着很碍眼，
       *   实际也没什么帮助，我直接看矩阵就很清楚了。」
       * 这个胶囊是「未归因异动」的常驻指示器，浮在右下角、压在快讯正文上，
       * 桌面端还挡住内容。异动信息在矩阵页有完整的列表 + 顶部红横幅，
       * 属于重复表达，所以整个元素从 DOM 里移除。
       * 顶部红横幅（bar）保留 —— 那是「播报」通道，用户仍然需要第一时间知道。 */
      /* 顶部横幅 —— 必须过「横幅账本」闸门。
       *
       * 根因（用户反馈：「纳指的预警一刷新就跑出来，关掉 app 再打开，
       * S 级预警和 VIX 预警又跑出来」）：
       * 原来这里只要「当前存在未归因异动」就无条件 showAlarm(top)，
       * 跟「这个异动之前报过没有」完全无关 ——
       * 于是行情只要还停在异动状态里，重启后横幅必然重弹一遍。
       *
       * 现在改成：
       *   · 横幅已在屏（还是同一个异动）→ 只刷新文案，不重新播报
       *   · 横幅不在屏 → 必须过 bannerAllowed()：
       *       首次必弹；弹过且幅度没继续扩大 → 不再打扰；
       *       幅度确实在扩大（原油连跌那种）→ 继续弹
       * 横幅账本落盘，所以关掉 app 再打开也不会重放旧异动。 */
      const shown = bar.classList.contains('on') && bar.dataset.k === top.key;
      if (shown) {
        showAlarm(top);              // 已在屏：仅刷新文案（持续时间/当日跌幅每 20 秒都在变）
      } else {
        const curAmp = inst.ampOf ? inst.ampOf(top) : Math.abs(top.chg || 0);
        const sigma = inst.sigmaOf ? inst.sigmaOf(top) : (top.thr || 0.2);
        const allow = inst.bannerAllowed ? inst.bannerAllowed(top.key, curAmp, sigma) : true;
        const muted = (S.bannerMuted === top.key && Date.now() < (S.bannerMuteUntil || 0));
        if (allow && !muted) showAlarm(top);
      }
    } else {
      /* 没有未归因异动 → 顶部横幅复位。注意「软横幅」是 S 级快讯通道，不在这里动。 */
      if (bar.classList.contains('on') && !bar.classList.contains('soft')) {
        bar.className = 'alarm';
        bar.dataset.k = '';
        /* 硬横幅退下 → 把被挡住的 S 级补挂上去 */
        try { flushSoftBanner(); } catch (e) {}
      }
    }
  }

  function toast(r) {
    /* v72【修「点去重弹出异动弹窗」】toast() 是**异动**弹窗渲染器（要异动对象：
     * r.name / r.key / r.chg…）。历史上有 4 处把它当通用提示用（toast('已合并…')、
     * toast('已恢复默认顺序') 等），传字符串就会渲染成
     * 「未找到催化剂 · 正在全力捕获」+「看图」按钮的红色异动卡片。
     * 这里统一兼容：字符串 → 走通用轻提示 pullToast，不再进异动模板。 */
    if (typeof r === 'string') { try { pullToast(r); } catch (e) {} return; }
    if (!S.toastOn) return;
    const box = $('#toasts');
    const el = d.createElement('div');
    el.className = 'toast';
    el.innerHTML = `<span class="t-dot"></span>
      <div class="t-b"><b>${esc(r.name)} ${alarmWords(r)}</b>
      <span>未找到催化剂 · 正在全力捕获</span></div>
      <button class="t-go">看图</button>
      <button class="t-x">✕</button>`;
    box.appendChild(el);
    requestAnimationFrame(() => el.classList.add('on'));
    const kill = () => { el.classList.remove('on'); setTimeout(() => el.remove(), 260); };
    const timer = setTimeout(kill, 14000);
    el.querySelector('.t-x').onclick = () => { clearTimeout(timer); kill(); };
    el.querySelector('.t-go').onclick = () => { clearTimeout(timer); kill(); openSheet(r.key); };
    el.onclick = (e) => { if (e.target === el) { clearTimeout(timer); kill(); } };
    while (box.children.length > 3) box.firstChild.remove();
  }

  /** v500：横幅/通知的归因后缀——根据本地/AI归因状态动态显示，不再一律"暂无匹配快讯" */
  function alarmTail(r) {
    if (!r) return '· 暂无匹配快讯';
    if (r.aiFrom === 'ai' && r.aiCause) return '· AI归因：' + String(r.aiCause).slice(0, 20);
    if (r.cause && r.cause.title) return '· 归因：' + String(r.cause.title).slice(0, 20);
    if (r.aiChecked) return '· AI已排查：暂无明确催化';
    return '· 暂无匹配快讯';
  }

  function showAlarm(r, aiPromise) {
    /* v501: 持续异动(APP被杀期间发生、重启后只看到跌幅扩大)归因复用/补查 */
    try { aiReuseOrFetch(r); } catch (e) {}
    const bar = $('#alarmBanner');
    /* 软横幅（S 级快讯）占着同一个元素时，必须走完整渲染，
     * 不能进下面的「同一条还在继续」早退分支 —— 否则
     * 顶部的「S」图标和 S 级文案会留在屏上，硬预警出不来。 */
    if (bar.dataset.k === r.key && bar.classList.contains('on')
      && !bar.classList.contains('soft')) {
      // 同一条异动还在继续：文案要跟着刷新（持续时间/当日跌幅每 20 秒都在变），
      // 早退会把首轮的数字冻在屏幕上，用户看到的是过期值。
      const sp = bar.querySelector('.al-tx span');
      if (sp) sp.innerHTML = `${alarmWords(r)} ${alarmTail(r)}`;
      S.lastAlarm = r;
      /* 账本里的幅度同步推到当前值 ——
       * 语义是「你已经知道的最大幅度」。这样：
       *   · 幅度只是小幅漂移 → 关掉横幅后不会再弹（不重复打扰）
       *   · 幅度真的继续扩大 → delta 相对当前值仍然足够大，照样再报
       * 若不更新，基准会永远停在首次播报的数字上，
       * 用户明明在屏上已经看到最新跌幅了，关掉后还会被再弹一次。 */
      if (radar && radar.markBanner) {
        try { radar.markBanner(r.key, radar.ampOf(r)); } catch (e) {}
      }
      return;
    }
    bar.dataset.k = r.key;
    bar.className = 'alarm on';
    bar.innerHTML = `
      <div class="al-ic">!</div>
      <div class="al-tx">
        <b>${esc(r.name)}${r.holding ? '仍在剧烈波动' : '突发剧烈异动'}，正在全力捕获催化剂…</b>
        <span>${alarmWords(r)} ${alarmTail(r)}</span>
      </div>
      <button class="al-btn" data-k="${esc(r.key)}">看图</button>
      <button class="al-x" aria-label="关闭">✕</button>`;
    S.lastAlarm = r;
    /* 记入横幅账本 —— 否则关掉 app 再打开，这个异动会因为
     * 「账本里没有它」而被当成首次，横幅重新弹一遍。 */
    if (radar && radar.markBanner) {
      try { radar.markBanner(r.key, radar.ampOf(r)); } catch (e) {}
    }
    bar.querySelector('.al-btn').onclick = (e) => { e.stopPropagation(); openSheet(r.key); };
    bar.querySelector('.al-x').onclick = () => {
      bar.className = 'alarm';
      bar.dataset.k = '';
      S.bannerMuted = r.key;
      S.bannerMuteUntil = Date.now() + 15 * 60000;
      /* 硬横幅被用户手动关掉 → 位置空出来，把被挡住的 S 级补挂上去 */
      try { flushSoftBanner(); } catch (e) {}
    };
    bar.onclick = (e) => { if (!e.target.closest('button')) openSheet(r.key); };
    beep(2, 'anom');
    buzz([30, 60, 30]);
    /* v197：系统通知栏保留（用户明确要通知进通知栏）；
     * 去掉的是网页内那个深红 .toast 浮窗，见 onAlert。 */
    /* v497【通知栏2.5秒合并窗口】页面内卡片0ms已渲染(见上);
     * 系统通知等本次AI归因Promise最多2.5s:命中则把摘要拼进通知一次性弹出,
     * 超时/未命中按本地alarmWords(r)弹。避免"先弹本地、AI后来又补一条"的双通知。 */
    if (aiPromise && typeof aiPromise.then === 'function') {
      var fired = false;
      var fire = (d, png) => {
        if (fired) return; fired = true;
        var body = alarmWords(r) + ' ' + alarmTail(r);
        if (d && d.matched && d.summary) body = 'AI归因：' + d.summary + ' · ' + alarmWords(r);
        sysNotify('异动提醒 · ' + r.name, body, 'mm-anom-' + r.key, 'anom', png);
      };
      /* v615：缩略图与 AI 归因并行取，不额外增加等待 */
      notifChartPng(r.key).then(png => fire(null, png)).catch(() => fire(null));
      try {
        Promise.race([
          aiPromise.then(d => fire(d)).catch(() => fire(null)),
          new Promise(ok => setTimeout(() => fire(null), 2500)),
        ]);
      } catch (e) { fire(null); }
    } else {
      notifChartPng(r.key).then(png =>
        sysNotify('异动提醒 · ' + r.name, alarmWords(r) + ' ' + alarmTail(r), 'mm-anom-' + r.key, 'anom', png)
      ).catch(() => sysNotify('异动提醒 · ' + r.name, alarmWords(r) + ' ' + alarmTail(r), 'mm-anom-' + r.key, 'anom'));
    }
  }

  /* ---------------- 声音 / 震动（v193：统一走 Android 原生，不再落媒体声道） ----------------
   * beep/buzz 是「网页内横幅 + 全屏」的附加提示；系统通知横幅由 sysNotify 发。
   * 原生端用 USAGE_NOTIFICATION 的通知铃声 + Vibrator 震动，遵守手机
   * 响铃/震动/静音物理模式，也遵守前端 S.sound / S.vibrate 开关。 */
  /* v195：三类提醒各自的声音/震动开关（S级快讯 / 异动 / 股价预警）。
   * 存 mm_aprefs_v1；测试通知按「S级快讯」这组走。 */
  /* store.get 已自动 JSON.parse（返回对象），这里兼容对象/字符串两种形态 */
  function _apLoad() {
    let v = null;
    try { v = store.get('mm_aprefs_v1', null); } catch (e) {}
    if (v == null) return {};
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { return {}; } }
    return (v && typeof v === 'object') ? v : {};
  }
  function alertPrefs(type) {
    const o = _apLoad();
    const def = { sound: true, vib: true };
    const k = (type === 's' || type === 'anom' || type === 'price') ? type : 's';
    return Object.assign({}, def, o[k] || {});
  }
  function setAlertPref(type, key, val) {
    const o = _apLoad();
    const k = (type === 's' || type === 'anom' || type === 'price') ? type : 's';
    o[k] = Object.assign({ sound: true, vib: true }, o[k] || {});
    o[k][key] = !!val;
    store.set('mm_aprefs_v1', o);
  }
  function beep(times, type) {
    const pf = alertPrefs(type);
    if (!pf.sound && !pf.vib) return;
    const np = w.NativePulse;
    if (np && typeof np.beep === 'function') {
      try { np.beep(pf.sound, pf.vib, times || 1); return; } catch (e) {}
    }
    /* 无原生桥（纯浏览器）：WebAudio 合成音 + navigator.vibrate 兜底 */
    if (pf.sound) webBeep(times || 1);
    if (pf.vib) { try { if (navigator.vibrate) navigator.vibrate([40, 80, 40]); } catch (e) {} }
  }
  /* v197：真实提醒都要进系统通知栏（用户口径：通知栏必须保留）。
   * 网页内每种提醒只留一个弹窗：异动=粉色 alarm 横幅、S级=全屏、股价=toast。
   * 声音与震动由 beep() 走原生 USAGE_NOTIFICATION。 */
  function sysNotify(title, body, tag, type, png) {
    if (!S.notify) return;
    /* v615：通知内嵌分时图——只在有 PNG、开关开、原生支持、且是 anom/price 时走新桥 */
    try {
      const on = store.get('mm_notif_chart', true);
      const np0 = w.NativePulse;
      if (png && on && np0 && typeof np0.notifyChart === 'function'
          && (type === 'anom' || type === 'price')) {
        const pf0 = alertPrefs(type);
        const rkey0 = String(tag || '').replace(/^mm-(anom|alert)-/, '');
        const full0 = (png && png.png) ? png.png : png;
        const mini0 = (png && png.mini) ? png.mini : null;
        np0.notifyChart(pf0.sound, pf0.vib, title || '', body || '', type || '', rkey0, full0, mini0);
        return;
      }
    } catch (e) { /* 落到下面的原路径 */ }
    const pf = alertPrefs(type);
    const np = w.NativePulse;
    if (np && typeof np.notifyRoute === 'function') {
      /* v288：把 tag/type 一起交给原生，通知点击才能路由回对应新闻/品种 */
      const rkey = type === 's' ? String(tag || '').replace(/^mm-s-/, '')
        : String(tag || '').replace(/^mm-(anom|alert)-/, '');
      try { np.notifyRoute(pf.sound, pf.vib, title || '', body || '', type || '', rkey); return; } catch (e) {}
    }
    if (np && typeof np.notify === 'function') {
      try { np.notify(pf.sound, pf.vib, title || '', body || ''); return; } catch (e) {}
    }
    try {
      if (w.Notification && Notification.permission === 'granted') {
        new Notification(title || '', { body: body || '', tag: tag || '' });
      }
    } catch (e) {}
  }
  /* 【v136】WebAudio 在 Android WebView 里要「用户触碰过页面」才允许发声。
   * 1.0 壳没有原生桥接，声音全靠这一段，所以第一次点屏就把音频上下文解锁，
   * 免得真实提醒到来时还被系统判成未授权自动播放 → 又变成「只有声音没动静」。 */
  function unlockAudio() {
    try {
      const AC = w.AudioContext || w.webkitAudioContext;
      if (!AC) return;
      _wctx = _wctx || new AC();
      if (_wctx.state === 'suspended') _wctx.resume();
    } catch (e) {}
  }
  try {
    ['pointerdown', 'touchstart', 'click'].forEach(function (ev) {
      document.addEventListener(ev, unlockAudio, { once: true, passive: true });
    });
  } catch (e) {}

  function buzz(p) {
    /* v193：有原生桥时震动已由原生 beep 统一处理（遵守响铃/震动/静音模式），
     * 这里只做纯浏览器的兜底，避免「原生震一下 + 网页又震一下」重复。 */
    const np = w.NativePulse;
    if (np && typeof np.beep === 'function') return;
    if (!S.vibrate) return;
    try { if (navigator.vibrate) navigator.vibrate(p); } catch (e) {}
  }
  /* 【v133】只在「原生通道被拒」时的显式测试点击里用：合成一声短提示，
   * 证明手机扬声器正常、问题出在壳的原生通道。真实快讯提醒绝不走这里，
   * 避免又落回媒体声道（v129 修的就是这个）。 */
  let _wctx = null;
  function webBeep(times) {
    try {
      const AC = w.AudioContext || w.webkitAudioContext;
      if (!AC) return false;
      _wctx = _wctx || new AC();
      if (_wctx.state === 'suspended') _wctx.resume();
      const n = times || 1;
      for (let i = 0; i < n; i++) {
        const t0 = _wctx.currentTime + i * 0.22;
        const o = _wctx.createOscillator(), g = _wctx.createGain();
        o.type = 'sine';
        o.frequency.setValueAtTime(880, t0);
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.exponentialRampToValueAtTime(0.28, t0 + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.18);
        o.connect(g); g.connect(_wctx.destination);
        o.start(t0); o.stop(t0 + 0.2);
      }
      return true;
    } catch (e) { return false; }
  }

  /* ---------------- S 级全屏警报 ----------------
   * 【防复发】只有真实抓取的快讯（live === true）才允许触发全屏警报。
   * 演示项 / 示例项一律不触发，避免被误当成真实黑天鹅。 */
  function sAlert(n) {
    if (!n || n.live !== true) return;
    /* 同一条 S 级快讯只强提醒一次。
     * 软横幅那条路径已经用 mm_s_seen_v1 记过展示记录，
     * 这里再挡一道，避免同一条新闻先弹了软横幅、
     * 紧接着又弹全屏黑天鹅（等于同一件事报两遍）。 */
    if (sLevelSeen(n.id)) return;
    S.feedNewS++;
    updateFeedDot();
    if (!S.modalOn) { beep(3, 's'); buzz([40, 80, 40]); sysNotify('S级事件 · ' + n.title, n.brief || '', 'mm-s-' + n.id, 's'); return; }
    /* 只有**真的弹了全屏**才记账。
     * 全屏被关掉时不能记 —— 否则顶部软横幅那条通道会认为
     * 「已经报过了」，结果这条新事件两条通道都没报出去。 */
    markAllSSeen([n]);
    const m = $('#sModal');
    const dir = (n.direct || []).map(x => chip(x.k)).join('');
    const cnC = (n.cn || []).map(x => chip(x.k)).join('');
    const usS = (n.us || []).map(x => chip(x.k)).join('');
    const hkS = (n.hk || []).map(x => chip(x.k)).join('');
    m.innerHTML = `<div class="sm-frame">
      <div class="sm-badge">S</div>
      <div class="sm-cat">${esc(n.cat)} · ${esc(n.src)} · ${hhmm(n.ts)}</div>
      <h2 class="sm-title">${esc(plain(n.title))}</h2>
      <p class="sm-brief">${briefHTML(n.brief)}</p>
      ${dir ? `<div class="sm-lab">直接标的</div><div class="sm-chips">${dir}</div>` : ''}
      ${usS ? `<div class="sm-lab">美股映射</div><div class="sm-chips sm-chips-us">${usS}</div>` : ''}
      ${hkS ? `<div class="sm-lab">港股映射</div><div class="sm-chips sm-chips-hk">${hkS}</div>` : ''}
      ${cnC ? `<div class="sm-lab">A股映射</div><div class="sm-chips sm-chips-cn">${cnC}</div>` : ''}
      <div class="sm-actions">
        <button class="sm-go">查看关联标的</button>
        <button class="sm-ok">已知悉</button>
      </div>
      <div class="sm-foot">S 级事件 · 全屏强提醒</div>
    </div>`;
    m.classList.add('on');
    beep(3, 's');
    buzz([60, 90, 60]);
    sysNotify('S级事件 · ' + n.title, n.brief || '', 'mm-s-' + n.id, 's');
    QuoteHub.refresh(Array.from(new Set([...(n.direct || []), ...(n.us || []), ...(n.hk || []), ...(n.cn || [])].map(x => x.k))));
    m.querySelector('.sm-ok').onclick = () => m.classList.remove('on');
    m.querySelector('.sm-go').onclick = () => {
      m.classList.remove('on');
      const first = (n.cn && n.cn[0]) || (n.direct && n.direct[0]);
      if (first) openSheet(first.k);
    };
    m.onclick = (e) => { if (e.target === m) m.classList.remove('on'); };
  }

  function updateFeedDot() {
    const dot = $('#tabs button[data-tab="feed"] .tab-dot');
    if (!dot) return;
    dot.hidden = !S.feedNewS;
    dot.textContent = S.feedNewS;
  }

  /* ---------------- 行情页 ---------------- */
  function sessionOf(k) {
    if (!S.session[k]) {
      const a = U.get(k);
      // 品种可以自带时段（恒指用港股时段，而不是日股时段）
      S.session[k] = (a && a.sess)
        ? w.Session.judge(a.sess, new Date())
        : w.Session.state(k);
    }
    return S.session[k];
  }

  /* v146：行情页按「交易时段」归组，而不是按 grp 细分组。
   * 这样美股指数（grp us）和美股个股（grp usstock）会并到同一个「美股」区，
   * 指数排前面、个股排后面；韩股指数(KS11)和韩股个股(000660)并到「韩股」区，等等。
   * 用户明确要的是这个效果。 */
  function sessionKeyOf(k) {
    const a = U.get(k);
    if (!a) return 'other';
    const g = U.GROUPS[a.grp];
    const grpSess = (g && g.session) || a.grp || 'other';
    /* v257：品种自带的 sess 是「时段判定口径」（举 vix），不一定等于「行情分组」。
     * 直接返回 a.sess 会落进 sessionOrder() 里不存在的组，被 order.filter 丢掉
     * → 行情看板里该品种整条消失（搜索显示已添加但看不到）。
     * v870【回归复发修复·台账根因 v782】：v782 给 BRENT 加 sess:'brent'、DXY 加
     * sess:'dxy'、A50 加 sess:'a50' 后，三者再次落进不存在的展示组 → 默认「全部」列表
     * 里 BRENT（原油·金属）与 DXY（外汇）直接消失（v807 只修了 sessionLive 的父分组
     * 活跃判定，没修本函数的展示分组）。
     * 通用规则：只有 a.sess 同时是某个 GROUPS 的显示会话键（即本身就是展示组，
     * 如 hk/kr/jp/tw）才用于分组；否则回落到 grp 的显示会话
     * （VIX→us、DXY→fx、BRENT→cmdty、A50→cmdty）。时段状态仍由 sessionOf() 用 judge(a.sess)。 */
    if (a.sess) {
      for (const gk in U.GROUPS) {
        if (U.GROUPS[gk].session === a.sess) return a.sess;
      }
    }
    return grpSess;
  }

  /* 浅色主题下的分组色：原调色板是给深色底配的荧光色（#ffd43b / #8ce99a / #63e6be），
   * 放到白底上又亮又刺眼。这里换成同色相、低明度低饱和的版本，观感接近通达信浅色主题。 */
  const GROUP_LIGHT = {
    'A股': '#b23a3a', '亚太': '#96700f', '美股': '#1f5f9e', '美债': '#0f7d68',
    '外汇': '#2f7a4a', '原油': '#a04a6e', '贵金属': '#8a6410', '工业金属': '#7a5b3c',
    '加密': '#9a5f14', 'A股个股': '#b23a3a', '美股个股': '#41508f', '港股个股': '#a05555'
  };
  function gColor(g) {
    if (!g) return '';
    if (S.theme === 'light' && GROUP_LIGHT[g.label]) return GROUP_LIGHT[g.label];
    return g.color || '';
  }

  // 某个交易时段区块的标题与配色
  /* 浅色主题下这些荧光色（#ffc078 / #f783ac / #ffd43b …）在白底上太刺眼，
   * 统一换成同色相的深色版本，观感对齐通达信浅色主题。 */
  const SESS_LIGHT = { crypto: '#a8681a', cmdty: '#a04a6e' };
  function sessionMeta(sk) {
    const light = S.theme === 'light';
    if (sk === 'crypto') return { label: '加密', full: '加密货币', color: light ? SESS_LIGHT.crypto : '#ffc078' };
    if (sk === 'cmdty') return { label: '商品', full: '原油·金属', color: light ? SESS_LIGHT.cmdty : '#f783ac' };
    const cfg = w.Session && w.Session.SESSIONS && w.Session.SESSIONS[sk];
    let color = '#8b95a6', gkHit = null;
    for (const gk in U.GROUPS) {
      if (U.GROUPS[gk].session === sk) { color = U.GROUPS[gk].color; gkHit = gk; break; }
    }
    if (light && gkHit) color = gColor(U.GROUPS[gkHit]);
    const label = cfg ? cfg.name : (U.GROUPS[sk] ? U.GROUPS[sk].label : sk);
    return { label: label, full: label, color: color };
  }

  /* v443：用户手动拖拽过的组内顺序——按 S.watch 里的索引排，不再走 sessionSort
   * 默认规则（否则拖完一点「完成」就被 sessionSort 打回原形）。 */
  function userOrderSort(list) {
    return list.slice().sort((a, b) => {
      const ia = S.watch.indexOf(a), ib = S.watch.indexOf(b);
      return (ia < 0 ? 9999 : ia) - (ib < 0 ? 9999 : ib);
    });
  }
  function fixedSort(list) {
    return store.get('mm_watch_ordered', '') === '1' ? userOrderSort(list) : sessionSort(list);
  }

  // 同一时段区内：指数在前，其次按 GROUP 原始 order，再按资产 ord，最后按名称
  function sessionSort(list) {
    return list.slice().sort((x, y) => {
      const ax = U.get(x), ay = U.get(y);
      const ix = (ax && ax.kind === 'index') ? 0 : 1;
      const iy = (ay && ay.kind === 'index') ? 0 : 1;
      if (ix !== iy) return ix - iy;
      const ox = (U.GROUPS[ax.grp] && U.GROUPS[ax.grp].order) || 99;
      const oy = (U.GROUPS[ay.grp] && U.GROUPS[ay.grp].order) || 99;
      if (ox !== oy) return ox - oy;
      const rdx = (ax && ax.ord) || 99, rdy = (ay && ay.ord) || 99;
      if (rdx !== rdy) return rdx - rdy;
      return (ax ? ax.name : '').localeCompare(ay ? ay.name : '');
    });
  }

  /* v209【严格按各市场自己的交易时段排序】
   * 以前是 if/else 硬编码一串 head（如「亚太交易中 → hk,kr,jp,tw,cn,fx…」），
   * 它假定同一时刻这些市场状态一样，但实际每个市场收盘时间都不同：
   * 15:15 港股 13:00–16:00 仍在交易，日股/台股/A股却已收，硬编码 head
   * 仍把休市市场排在交易中的外汇 / 加密前面。现在逐个 session 实时判定，
   * 正在交易（含盘前 / 盘后 / 夜盘 / 7×24）一律 rank 0，休市一律 rank 1；
   * 同层按地区优先序，保留「A股›港股›韩股›日股›台股›美股」的既有观感。 */
  const SESS_PRIORITY = ['cn', 'hk', 'kr', 'jp', 'tw', 'apac', 'us', 'fx', 'rate', 'cmdty', 'crypto'];
  function sessLive(sk) {
    try {
      /* v237：优先用「组内品种实际状态」，修复 apac 这类并集时段把
       * 正在交易的港股/韩股/台股整组误判成休市的问题。 */
      if (w.Session.sessionLive) return w.Session.sessionLive(sk);
      const j = w.Session.judge(sk, new Date());
      return !!j.open || j.phase === 'pre' || j.phase === 'post';
    } catch (e) { return false; }
  }
  /* v573【修复 v572 排序回退】v572 把 rank 简化成「交易中0/盘前1/盘后2/休市3」后，
   * 7×24 市场（外汇/美债/原油金属/加密，phase 恒为 regular）全部跳到最前，
   * 股票反而被压到后面（19:39 用户截图：外汇/美债/原油排在美股盘前之前）。
   * 恢复 v571 的「股票类优先」骨架，只在股票类内部再分 盘中 > 盘前 > 盘后：
   *   股票盘中0 > 股票盘前1 > 股票盘后2 > 7×24交易中4 > 股票休市6 > 7×24休市7
   * 7×24 与休市股票同层时仍按 SESS_PRIORITY 地区序，与上一版观感一致。 */
  const SESS_24H = { fx: 1, rate: 1, cmdty: 1, crypto: 1 };
  function sessRank(sk) {
    const live = sessLive(sk);
    if (SESS_24H[sk]) return live ? 4 : 7;
    if (!live) return 6;
    let p = '';
    try {
      const j = w.Session.judge(sk, new Date());
      p = (j && j.phase) || '';
    } catch (e) {}
    if (p === 'pre') return 1;
    if (p === 'post') return 2;
    /* v616/v680：隔夜期间 judge('us') 不带 key 会返回 closed，
     * 靠 sessionNight 把有夜盘品种的组摆到「盘前」层 */
    if (w.Session.sessionNight && w.Session.sessionNight(sk)) return 1;
    return 0;   // 股票类盘中
  }
  function sessPri(sk) { const i = SESS_PRIORITY.indexOf(sk); return i < 0 ? 90 : i; }

  /* v680【列表也要显示「隔夜」】v616 只在 Nasdaq 详情拉到 ≥5 个隔夜点后才给品种打标记，
   * 用户没点开详情时列表仍按「休市」沉底、分组也不写「美股隔夜」。
   * 隔夜时段内，把当前列表里的美股个股/ETF（有 extSym 的）统一标记为有隔夜能力；
   * 是否真有成交仍由 session.js 第三层「20 分钟无成交 → 无成交」判断，不伪造交易。
   * 每分钟最多执行一次，避免每行渲染都扫全表。 */
  let _lastNightMarkAt = 0;
  function ensureUsNightCaps() {
    const now = Date.now();
    if (now - _lastNightMarkAt < 60000) return;
    _lastNightMarkAt = now;
    try {
      if (!w.Session || !w.Session.usNightWindowNow || !w.Session.usNightWindowNow()) return;
      /* v794【全库统一】旧逻辑只扫 S.watch + baseKeys()，而 baseKeys() 排除个股/ETF
       * （app.js baseKeys: kind!=='stock' && kind!=='etf'）→ 默认列表（非自选）的
       * 美股个股永远不被标记 → 夜盘窗口里自选行「隔夜」、默认行「休市」同屏混杂
       * （12-18 图3 实锤）。改为全库扫描；OTC（tv 前缀 OTC:，如 KXIAY）无夜盘交易，
       * 明确排除、走原 judge 逻辑如实显示休市。 */
      U.keys().forEach(k => {
        const a = U.get(k);
        if (!a || a.grp !== 'usstock') return;
        if (a.kind !== 'stock' && a.kind !== 'etf') return;
        if (!a.extSym) return;
        if (a.tv && String(a.tv).indexOf('OTC:') === 0) return;
        const newly = w.Session.markUsNightCap(k);
        /* 新打标立即失效该行角标缓存——不再苦等 30–90s 分片清 S.session */
        if (newly) { try { delete S.session[k]; } catch (eSess) { } }
      });
    } catch (e) { }
  }

  // 时段区块的出场顺序：正在交易的顶前、休市的沉底（同层按地区优先序）
  function sessionOrder() {
    const sessOrder = {};
    for (const gk in U.GROUPS) {
      const g = U.GROUPS[gk];
      if (!g.session) continue;
      const cur = sessOrder[g.session];
      sessOrder[g.session] = (cur == null) ? g.order : Math.min(cur, g.order);
    }
    const all = Object.keys(sessOrder).sort((a, b) => sessOrder[a] - sessOrder[b]);
    if (!S.sessFirst) return all;
    return all.slice().sort((a, b) => {
      const ra = sessRank(a), rb = sessRank(b);
      if (ra !== rb) return ra - rb;
      const pa = sessPri(a), pb = sessPri(b);
      if (pa !== pb) return pa - pb;
      return sessOrder[a] - sessOrder[b];
    });
  }

  /* v209：添加品种弹窗的分组顺序也走同一套「实时交易时段」判定，
   * 不再用 ASIA_LEAD / US_LEAD / OFF_LEAD 三组硬编码数组。
   * 每个 GROUPS 分组先映射到它自己的 session，再按该市场是否正在交易分层。 */
  function groupOrder() {
    const all = Object.keys(U.GROUPS).sort((a, b) =>
      (U.GROUPS[a] ? U.GROUPS[a].order : 99) - (U.GROUPS[b] ? U.GROUPS[b].order : 99));
    if (!S.sessFirst) return all;
    const gs = g => (U.GROUPS[g] && U.GROUPS[g].session) || '';
    return all.slice().sort((a, b) => {
      const sa = gs(a), sb = gs(b);
      const ra = sa ? sessRank(sa) : 1, rb = sb ? sessRank(sb) : 1;
      if (ra !== rb) return ra - rb;
      const pa = sa ? sessPri(sa) : 90, pb = sb ? sessPri(sb) : 90;
      if (pa !== pb) return pa - pb;
      return (U.GROUPS[a] ? U.GROUPS[a].order : 99) - (U.GROUPS[b] ? U.GROUPS[b].order : 99);
    });
  }

  // 当前排序依据的一句话说明（行情页顶部提示）
  function orderHint() {
    if (!S.sessFirst) return '固定分组顺序';
    const now = new Date();
    /* v209：不再写死「A股优先 / 港股优先」，直接把此刻真正开市的市场列出来。
     * 盘前 / 盘后属于延展交易时段，也如实标出。 */
    const live = ['cn', 'hk', 'kr', 'jp', 'tw', 'apac', 'us'].filter(sessLive).map(sk => {
      const j = w.Session.judge(sk, now);
      const name = (w.Session.SESSIONS && w.Session.SESSIONS[sk] && w.Session.SESSIONS[sk].name) || sk;
      /* v616/v680：隔夜期间美股组显示「隔夜」，不是「盘中」或「盘前」 */
      if (w.Session.sessionNight && w.Session.sessionNight(sk)) return name + '隔夜';
      if (j.phase === 'pre') return name + '盘前';
      if (j.phase === 'post') return name + '盘后';
      return name + '盘中';
    });
    if (!live.length) return '全球股市休市';
    /* v290：用户口径「交易中：…按实时时段排序，休市后置」说明性长句占位置，整行删掉 */
  }

  /* 编辑态里的 ▲▼：只在同一交易时段区内交换，跨区交给时段排序去决定 */
  function moveKey(k, dir) {
    const a = U.get(k);
    if (!a) return;
    const sk = sessionKeyOf(k);
    const same = S.watch.filter(x => U.get(x) && sessionKeyOf(x) === sk);
    const i = same.indexOf(k);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= same.length) return;
    const other = same[j];
    const p1 = S.watch.indexOf(k), p2 = S.watch.indexOf(other);
    if (p1 < 0 || p2 < 0) return;
    S.watch[p1] = other; S.watch[p2] = k;
    store.set('mm_watch2', S.watch);
    renderMarket();
  }

  /* v611【列表显示交易代码】取"行情软件里能搜到的代码"：
   *   · A股/指数/外汇：secid 去掉市场号（1.000300 → 000300；133.USDCNH → USDCNH）；
   *   · 美股/ETF/个股：extSym / sym / tv 含交易所前缀时取代码段，否则 key（MU/FXI/NDX）；
   *   · 期货/商品：sinaSym（OIL/CL）优先，再退 secid 代码；
   *   · 兜底 key（BTC/ETH 等加密、以及无字段品种）。
   * 只用于展示，不参与任何取数/匹配逻辑。 */
  function dispCode(k, a) {
    if (!a) return k;
    const s = String(k || '');
    if (a.sinaSym && (a.grp === 'energy' || a.grp === 'cffex' || a.grp === 'bondfut' || a.kind === 'future')) return a.sinaSym;
    const secid = String(a.secid || '');
    const m = secid.match(/^\d+\.([A-Za-z0-9._]+)$/);
    if (m) {
      // 美股指数 secid 代码(SPX/NDX/DJIA)与通用代码一致；A股指数给 6 位代码；外汇给 USDCNH
      return m[1];
    }
    if (a.extSym) return a.extSym;
    if (a.sym) return String(a.sym).replace(/^\^/, '').replace(/\.(SS|SZ|HK|TW)$/, '');
    if (a.tv) {
      const t = String(a.tv).split(':').pop();
      if (t && t !== s) return t;
    }
    return s;
  }

  function marketRows(keys) {
    try { ensureUsNightCaps(); } catch (e) { }
    return keys.map((k, i) => {
      const a = U.get(k);
      if (!a) return '';
      const sess = sessionOf(k);
      const g = U.grp(k);
      const q = QuoteHub.get(k);
      const alt = S.alt[k];
      const extNow = S.ext[k];
      const inExt = !!(extNow && extNow.phase);   // 正处在盘前 / 盘后（有延展时段成交）
      const closed = !sess.open && a.grp !== 'crypto';
      // 指数、汇率、商品在行情页写全称（上证指数 / 美元兑离岸人民币 / 黄金/美元），个股仍用简称
      const disp = (a.kind === 'index' || a.kind === 'fx' || a.kind === 'spot' || a.kind === 'future') ? a.name : (a.short || a.name);
      const first = i === 0, last = i === keys.length - 1;
      // 暗盘/链上价与盘前/盘后价**并存**：美光既有盘后又有暗盘、SK海力士既有暗盘又有盘后，
      // 两条数据线都真实存在，谁也不替谁让位（v146 用户明确要两者同屏）。
      const altTxt = alt && (closed || a.grp === 'crypto') ? altLabel(alt, k) : '';
      const extTxt = inExt ? extLabel(extNow, k) : '';
      /* v64：日股夜盤PTS（Japannext J-Market）。只在该市场休市时段展示。 */
      const ptsNow = S.pts[k];
      const ptsTxt = (ptsNow && closed) ? altLabel({ kind: 'pts', price: ptsNow.price, pct: ptsNow.pct }, k) : '';
      /* v215：美股指数没有连续的盘前/盘后成交（三大源都只给常规时段），
       * 列表里再挂个「盘前」标签会让人以为能看到盘前走势 —— 统一按「已收盘」显示。
       * v255：VIX（CBOE 恐慌指数）例外 —— CBOE GTH 延展时段 03:15–16:15 ET 有真实
       * 连续成交，CNBC `.VIX` 给得出真实盘前价（inExt），此时必须显示「盘前」，
       * 不能把正在交易 VIX 标成「已收盘」（用户实测纠错）。 */
      const isUsIdx = (a.grp === 'us' || a.grp === 'usstock') && a.kind === 'index';
      const idxExt = isUsIdx && (sess.phase === 'pre' || sess.phase === 'post') && !inExt;
      const sessLbl = idxExt ? '已收盘' : sess.label;
      const sessCls = idxExt ? 'closed' : (sess.open ? 'open' : sess.phase);
      return `<div class="mk-row qrow" data-k="${esc(k)}">
        <div class="mk-l">
          <b>${esc(disp)}</b>
          <span class="mk-code" title="交易代码">${esc(dispCode(k, a))}</span>
          <span class="mk-sub">
            <i style="color:${gColor(g)}">${esc(g.label)}</i>
            <em class="mk-st ${sessCls}">${esc(sessLbl)}</em>
            ${a.lag ? `<em class="mk-lag" title="该品种在所有免费行情源上都是延时 ${Math.round(a.lag / 60)} 分钟（数据源口径，不是抓取问题）">延${Math.round(a.lag / 60)}分</em>` : ''}
            ${closed && !inExt ? '<u>收盘价</u>' : ''}
            <em class="mk-syn" ${q && q.synthetic ? '' : 'hidden'} title="该品种实时报价取不到，这个价格是按相关标的推算的合成价，只能看方向，不能当成交价">合成价</em>
          </span>
          ${altTxt ? `<span class="mk-alt" title="${(alt.kind === 'hl'
            ? 'Hyperliquid RWA 永续（7×24）：24h涨跌=相对该合约自身24h前'
            : alt.kind === 'dex' ? 'DEX 池子（7×24）：24h涨跌=相对该池自身24h前' : '延展时段报价')
            + (alt.spread != null ? '；另：基差（相对主报价）' + (alt.spread >= 0 ? '+' : '') + alt.spread.toFixed(2) + '%' : '')}">${altTxt}</span>` : ''}
          ${extTxt ? `<span class="mk-alt mk-ext" title="美股延展时段（盘前 04:00–09:30 ET / 盘后 16:00–20:00 ET；23/5 隔夜交易 21:00–次日 04:00 ET）的成交价与相对昨收的涨跌幅。上面那个大数字仍是最近一次常规收盘价。">${extTxt}</span>` : ''}
          ${ptsTxt ? `<span class="mk-alt mk-pts" title="Japannext J-Market 夜间 PTS 成交（17:00–次日 06:00 JST），涨跌幅相对东证收盘。东证主板本身没有美股式盘前盘后。">${ptsTxt}</span>` : ''}
        </div>
        <span class="mk-sp-ph" data-mksp="${esc(k)}"></span>
        <div class="mk-r">
          <b class="qpx" data-k="${esc(k)}">${q ? U.fmt(k, q.price) : '--'}</b>
          <span class="qp" data-k="${esc(k)}">${q ? U.changeLabel(k, q) : '--'}</span>
        </div>
        ${S.marketEdit ? `<div class="mk-mv">
            <span class="mk-drag" data-drag="${esc(k)}" title="按住拖动排序" aria-label="拖动排序">☰</span>
            <button class="mk-x" data-del="${esc(k)}" title="移除">×</button>
          </div>` : '<span class="mk-x-ph"></span>'}
      </div>`;
    }).join('');
  }

  /* 异动方块 → 直接跳行情页对应那一行。
   * 用户口径：「异动的方块 我希望点进去直接跳对应行情页面」。
   * 之前点方块弹的是「倒查消息」面板，看不到价格上下文，是错的重点。
   * 倒查消息保留在长按（600ms）上，功能没丢。 */
  function focusMarket(key) {
    const a = U.get(key);
    if (!a) return;
    let added = false;
    if (S.watch.indexOf(key) < 0) {
      // 监控池里的品种不一定在自选列表里；不加进去就无处可跳
      S.watch.push(key);
      store.set('mm_watch2', S.watch);
      ownAdd(key);   // v316：用户点跳转触发的自动加入也算「自己添加」
      added = true;
    }
    S.marketFocus = key;
    switchTab('market');
    // 提示条独立于行情列表重绘（价格刷新会不停重渲染 #marketBody）
    const note = $('#mktNote');
    if (note) {
      note.hidden = false;
      note.innerHTML = added
        ? `已把「${esc(a.name)}」加进行情列表 · 轻点该行可看分时/K线`
        : `已定位到「${esc(a.name)}」· 轻点该行可看分时/K线`;
      clearTimeout(note._t);
      note._t = setTimeout(() => { note.hidden = true; }, 6000);
    }
    requestAnimationFrame(() => {
      const row = d.querySelector(`.mk-row[data-k="${cssq(key)}"]`);
      if (!row) return;
      row.classList.add('mk-focus');
      // 瞬时跳，不用 smooth —— 列表很长时平滑滚动要好几秒，用户会以为没反应。
      // 目标行落在视口 40% 处：太靠上会被吸顶的排序条和提示条盖住。
      const rowTop = row.getBoundingClientRect().top + (w.scrollY || 0);
      w.scrollTo(0, Math.max(0, rowTop - Math.round(w.innerHeight * 0.4)));
      setTimeout(() => row.classList.remove('mk-focus'), 3000);
    });
  }

  /* ================= v198：行情列表顶部分类栏 + 分时图预览 =================
   * v197 用户口径：分类栏放在「行情列表页」，图四「特别关注」改成「自选」；
   * 分时小图放在每行名称与价格之间（画圈处），可开关。
   * v198 用户口径（个股泛滥回退，重大问题）：
   *   · 列表只显示「一开始加的指数/商品/外汇/美债/加密」+「用户自选个股」，
   *     不再把全池的 A股/美股/港股等映射标的混进列表；
   *   · 每个市场标签 = 该市场的指数 + 用户自选里属于该市场的个股
   *     （点「A股」看 A股指数 + 自选里的 A股个股，点「韩股」看 KOSPI + 自选韩股）；
   *   · 贵金属/工业金属合并成「金属」；「港股」下含恒生科技指数。 */
  /* v203：行情页默认进「全部」。v198~v202 的默认值是 'watch'（当时语义=自选），
   * 老落盘的 'watch' 是历史默认值、不是用户主动选的 —— 用一次性标记迁移；
   * 迁完之后用户主动点「自选」仍会记住。 */
  let mktCat = store.get('mm_mktcat', 'all');
  if (!store.get('mm_mktcat_migrated', false)) {
    store.set('mm_mktcat_migrated', true);
    if (mktCat === 'watch') { mktCat = 'all'; store.set('mm_mktcat', 'all'); }
  }
  let mktSparkOn = store.get('mm_mktspark', true);
  const MK_CATS = [
    { k: 'all', n: '全部' }, { k: 'watch', n: '自选' },
    { k: 'cn', n: 'A股' }, { k: 'hk', n: '港股' }, { k: 'kr', n: '韩股' },
    { k: 'jp', n: '日股' }, { k: 'tw', n: '台股' }, { k: 'us', n: '美股' },
    { k: 'rate', n: '美债' }, { k: 'fx', n: '外汇' }, { k: 'energy', n: '原油' },
    { k: 'metal', n: '金属' }, { k: 'crypto', n: '加密' }
  ];
  const _mkSpark = new Map();
  /* v198：老标签键（apac / usstock / ind）已合并进市场标签，落盘的旧值要归位到「自选」 */
  if (!MK_CATS.some(c => c.k === mktCat)) { mktCat = 'all'; store.set('mm_mktcat', 'all'); }
  /* v199：排序改三态（fixed/desc/asc），旧版落的 'chg' 归位默认分组顺序 */
  if (S.marketSort !== 'fixed' && S.marketSort !== 'desc' && S.marketSort !== 'asc') {
    S.marketSort = 'fixed';
    store.set('mm_msort', 'fixed');
  }

  /* 资产 → 市场标签的归类。基础标的（指数/商品/外汇/美债/加密）按 grp；
   * 个股（含动态合成）按 grp 映射到所属市场。 */
  function mktOf(k) {
    const a = U.get(k);
    if (!a) return 'other';
    const g = a.grp;
    if (g === 'ind') return 'metal';
    if (g === 'energy' || g === 'metal' || g === 'crypto' || g === 'rate' || g === 'fx') return g;
    if (g === 'cn' || g === 'cnstock') return 'cn';
    if (g === 'us' || g === 'usstock') return 'us';
    if (g === 'hkstock') return 'hk';
    if (g === 'krstock') return 'kr';
    if (g === 'jpstock') return 'jp';
    if (g === 'twstock') return 'tw';
    if (g === 'apac') return a.sess || 'apac';
    return g;
  }

  // 基础标的：非个股（指数/商品/外汇/美债/加密）——「一开始加的那些」
  function baseKeys() {
    /* v593：搜得到 ≠ 默认显示。中证指数(564只)注册为 kind:index 会被下面
     * 条件全收进 A股 默认区（用户截图一屏中证指数、且删不掉/显示"加自选"
     * ——因为它们是 baseKeys 基础标的不是 S.own）。_searchOnly 品种只保留
     * 搜索能力，不进任何默认分类；用户要显示就自己搜索加自选。 */
    return U.keys().filter(k => {
      const a = U.get(k);
      return a && a.kind !== 'stock' && a.kind !== 'etf' && !a._searchOnly;
    });
  }

  function mktCatKeys() {
    /* v316 用户口径：「自选」= 只显示我自己手动添加的品种（S.own，不限类型），
     * 预设默认列表不进自选。v199~v315 只放行 stock/etf，导致美债2Y 这类
     * 用户手动加入的美债/期货/期权「已添加」却在自选和全部里都看不到。 */
    if (mktCat === 'watch') {
      return S.own.filter(k => !!U.get(k));
    }
    /* v315 用户口径：「全部」只显示预设品种 + 自己添加的品种（所有类型）。
     * 不再把 universe 里后来补齐的股指期货/国债期货/海外期指等全池基础标的
     * 自动混进默认列表；需要时用户自己搜索加入自选。 */
    if (mktCat === 'all') {
      const base = U.MARKET_DEFAULT || [];
      const own = S.own.filter(k => !!U.get(k));
      return Array.from(new Set(base.concat(own)));
    }
    const base = baseKeys();
    const inMkt = base.filter(k => mktOf(k) === mktCat);
    const own = S.own.filter(k => { const a = U.get(k); return a && mktOf(k) === mktCat; });
    return Array.from(new Set(inMkt.concat(own)));
  }

  function renderMktCats() {
    const bar = $('#mktCats');
    if (!bar) return;
    bar.innerHTML = MK_CATS.map(c =>
      `<button class="mkt-cat${c.k === mktCat ? ' on' : ''}" data-mcat="${c.k}">${esc(c.n)}</button>`).join('');
    bar.querySelectorAll('.mkt-cat').forEach(b => {
      b.onclick = () => {
        mktCat = b.dataset.mcat;
        store.set('mm_mktcat', mktCat);
        renderMarket();
      };
    });
  }

  /* v220：缩略图也按「当天完整时段」定位。
   * 原来 X 用 vals.length 等比，盘中看就是「才开盘一小时，线已经画满整格」
   * （用户拿通达信自选对比：刚开盘应该只有最左边一小段）。 */
  /* v223：全天格数改成**自动推导**，不再维护硬编码 grp 表。
   * 取 session（品种自带 sess 优先，否则用 GROUPS[grp].session），
   * 再由 Session.fullMinutes() 从 SESSIONS.segs 累加得到当日分钟数。
   * 这样以后往 universe 里加任何市场/品种，只要 grp 带 session 就自动正确，
   * 不会再出现「新加的品种缩略图走满格」。 */
  /* v644【缩略图末尾垂直跳水】用户实测（12-02 00:28）：标普/纳指/道指缩略图
   * 末尾一条垂直落底直线，详情分时正常。复现确认：points 末尾混入 close=0
   * 的占位点 → mkSparkSVG 的 lo=min=0 → 整条价格线被压到顶部、末点落到视图底部
   * （y=28），就是「直线跳水」。详情链在多个分支有 close>0 过滤（api.js 各处），
   * 缩略图消费端沿用 `p.close != null ? p.close : p.v`，而 0 != null 为真，漏了。
   * 修：消费端统一清洗——① 剔非正数 ② 相对中位数偏离 >50% 视为污染
   * （分时内单点不可能腰斩/翻倍；VIX 全日 -9.74% 这类正常波动不受影响）。
   * 两处使用者：loadMkSpark（列表缩略图）与 notifChartData（通知内嵌图）。 */
  function sparkValsFromPts(pts) {
    const raw = [];
    for (let i = 0; i < (pts ? pts.length : 0); i++) {
      const p = pts[i] || {};
      const v = (p.close != null) ? +p.close : +p.v;
      if (isFinite(v) && v > 0) raw.push(v);   // ① 非正数一律剔除
    }
    if (raw.length < 4) return raw;
    const sorted = raw.slice().sort((a, b) => a - b);
    const med = sorted[sorted.length >> 1];
    if (!(med > 0)) return raw;
    const out = raw.filter(v => v >= med * 0.5 && v <= med * 2);   // ② 离群防护
    return out.length >= 4 ? out : raw;
  }
  /* v750【缩略图退化序列拦截】周末上游（sina/em）给「填充序列」：末点与上一条
   * 报价拼接、价位几乎无变化 → 缩略图被画成一根细竖条（黄金/美债/原油实测）。
   * 清洗后若去重收盘价 ≤3 或相对跨度 <0.1%，判退化 → 拒用本次数据覆盖，
   * 保留旧快照/占位。 */
  function degenerateSpark(vals) {
    try {
      if (!Array.isArray(vals) || vals.length < 4) return true;
      const uniq = new Set(vals.map(x => Math.round(x * 1000))).size;
      if (uniq <= 3) return true;
      let mn = Infinity, mx = -Infinity;
      for (let i = 0; i < vals.length; i++) {
        if (vals[i] < mn) mn = vals[i];
        if (vals[i] > mx) mx = vals[i];
      }
      if (!(mn > 0)) return true;
      const span = (mx - mn) / mn;
      if (span < 0.001) return true;
      /* v753 P2e：休市准退化序列——相对跨度 0.1%~0.3% 且不同收盘价 <10 仍判退化
       * （原油/白银/铜休市首轮细竖条：价位几乎不动但逐点数值微差，逃过 0.1% 阈值）。 */
      if (span < 0.003 && new Set(vals).size < 10) return true;
      return false;
    } catch (e) { return false; }
  }

  function sparkFullN(k, pts) {
    const n = pts.length;
    /* v616：按数据本场已提前结束 → 缩略图按实际点数铺满，右边不留空 */
    try {
      if (n > 0 && w.Session && w.Session.overByData) {
        const _phS = (w.Session.state(k) || {}).phase || '';
        if (w.Session.overByData(k, pts[n - 1].time, _phS)) return n;
      }
    } catch (e) { /* 失败按原逻辑 */ }
    try {
      const a = w.UNIVERSE && w.UNIVERSE.get ? w.UNIVERSE.get(k) : null;
      /* minSpan：品种自带的一天分钟数（VIX 的 GTH 时段 780 分钟，不是美股的 390） */
      let total;
      if (a && a.minSpan) {
        total = a.minSpan;
      } else {
        let sk = a && a.sess;
        if (!sk && w.UNIVERSE && w.UNIVERSE.grp) {
          const g = w.UNIVERSE.grp(k);
          sk = g && g.session;
        }
        total = (w.Session && w.Session.fullMinutes) ? w.Session.fullMinutes(sk) : 0;
      }
      if (!total || n < 2) return n;
      /* v637【修 v631 误伤 A股进度铺满】v631 的跨度兜底只看首尾跨度，
       * 但 A股首尾跨度含午休（13:10 时 09:30→13:10 = 220min），美股含盘前段，
       * 都远超 total×0.6 → 盘中也被误判「本场走完」→ 缩略图直接铺满。
       * 修：跨度兜底只在「非 regular」生效——休市日回看昨天整场（LYTE、
       * 周五盘后回看）仍铺满；盘中(regular)一律走 gran 逻辑按交易进度铺。
       * 午休虽 phase=closed，但末点 11:30、跨度 120min<144 也不会误铺。 */
      /* v656【真交易日结束才铺满】用户口径：休市=一个交易日完整结束，
       * 午休不算（A股11:30-13:00 phase 也是 closed，但本场未结束）。
       * dayEnded=true（收盘/盘前/隔夜）→ 按实际点数铺满；
       * 盘中或午休 → 走 gran 逻辑按交易进度留白。 */
      let _ended = false;
      try { _ended = (w.Session && w.Session.dayEnded) ? !!w.Session.dayEnded(k) : false; } catch (ePhase) {}
      if (_ended) return n;
      const c = {};
      for (let i = 1; i < n; i++) {
        const d = Math.round((pts[i].time - pts[i - 1].time) / 60);
        if (d > 0 && d <= 30) c[d] = (c[d] || 0) + 1;
      }
      let gran = 1, best = 0;
      for (const key in c) if (c[key] > best) { best = c[key]; gran = +key; }
      return Math.max(n, Math.round(total / gran));
    } catch (e) { return n; }
  }

  /* v288：每个缩略图的渐变 id 必须唯一。若用固定 id，一屏多个 SVG 的
   * <defs> 会互相覆盖，浏览器只认第一个，currentColor 会取错色。 */
  let _sparkGid = 0;
  /* v776【宽度与点数彻底解耦】第三个参数从「fullN(格数)」改为「fillRatio(时间进度)」。
   * 曲线线性画在 [P, P + (W-2P)*fillRatio]，右侧留白 = 今日剩余交易时间。
   * 宽度只由时钟/时段表决定，与点数、粒度、降采样、缺口完全无关。 */
  function mkSparkSVG(vals, up, fillRatio) {
    if (!vals || vals.length < 4) return '<span class="mk-sp-ph" data-mksp=""></span>';
    const W = 68, H = 30, P = 2;
    const lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
    const rg = (hi - lo) || 1;
    const ratio = Math.min(1, Math.max(0.02, (typeof fillRatio === 'number' && isFinite(fillRatio)) ? fillRatio : 1));
    const X = i => P + i / (vals.length - 1) * (W - P * 2) * ratio;
    const Y = v => H - P - (v - lo) / rg * (H - P * 2);
    let dd = '';
    for (let i = 0; i < vals.length; i++) dd += (i ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(vals[i]).toFixed(1) + ' ';
    /* v288：对齐目标自选页 —— 涨红 / 跌绿 / 0% 灰，细折线 + 同色浅渐变填充。
     * 用 currentColor + CSS 类着色：SVG <linearGradient> 的 stop-color 里
     * CSS 变量在部分 WebView 不生效，currentColor 最稳。 */
    const tone = up === 'flat' ? 'flat' : (up ? 'up' : 'down');
    const gid = 'spg-' + tone + '-' + (++_sparkGid);
    const area = dd + `L${X(vals.length - 1).toFixed(1)} ${H} L${P} ${H} Z`;
    return `<svg class="mk-sp ${tone}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">`
      + `<defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">`
      + `<stop offset="0%" stop-color="currentColor" stop-opacity="0.26"/>`
      + `<stop offset="100%" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs>`
      + `<path d="${area}" fill="url(#${gid})" stroke="none"/>`
      + `<path d="${dd}" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
  }

  /* v615【通知内嵌分时缩略图】把某品种的分时画成 PNG dataURL。
   * 只在发通知时调用（低频）；任何异常都返回 null，绝不阻断通知本身。 */
  async function notifChartData(key) {
    try {
      if (!key) return null;
      let vals = _mkSpark.get(key);
      let fullN = _mkSparkN.get(key);
      const need = !vals || vals.length < 4 || _mkSparkStale.has(key);
      if (need) {
        if (w.API && w.API.bgBegin) w.API.bgBegin();
        try {
          const r = await Promise.race([
            w.API.intraday(key),
            new Promise((_, rej) => setTimeout(() => rej(new Error('notif chart timeout')), 2000))
          ]);
          const trustOk = (w.API && w.API.trusted) ? !!w.API.trusted(r) : !(r && (r.failed || r.synthetic));
          if (trustOk && r && r.points && r.points.length) {
            const allPts = r.points;
            const hasSeg = allPts.some(p => p.seg);
            const regPts = hasSeg ? allPts.filter(p => p.seg === 'reg') : allPts;
            const pts = (regPts.length > 3 ? regPts : allPts);
            const nv = sparkValsFromPts(pts);   // v644：同款清洗
            if (nv.length >= 4) { vals = nv; fullN = sparkFullN(key, pts); }
          }
        } catch (e) { /* 超时/失败都用已有 vals 或 null */ }
        finally { if (w.API && w.API.bgEnd) w.API.bgEnd(); }
      }
      if (!vals || vals.length < 4) return null;
      const q = QuoteHub.get(key);
      let up;
      if (q && q.pct != null) {
        const pct = +q.pct;
        up = Math.abs(pct) < 0.005 ? 'flat' : (pct > 0);
      } else up = vals[vals.length - 1] >= vals[0];
      /* v776：通知图宽度也改用时间进度比例，与点数解耦 */
      const _fill = (w.Session && w.Session.fillRatioFor) ? w.Session.fillRatioFor(key) : 1;
      return { vals: vals, fillRatio: _fill, q: q, up: up, a: U.get(key) };
    } catch (e) { return null; }
  }

  function notifDraw(cd, W, H, withText) {
    try {
      const vals = cd.vals;
      const cv = d.createElement('canvas');
      cv.width = W; cv.height = H;
      const cx = cv.getContext('2d');
      const P = withText ? 16 : 6, top = withText ? 46 : 0;
      const iw = W - P * 2, ih = H - P * 2 - top;
      const lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
      const rg = (hi - lo) || 1;
      /* v776：宽度=时间进度比例，与点数/降采样解耦 */
      const ratio = Math.min(1, Math.max(0.02, (typeof cd.fillRatio === 'number' && isFinite(cd.fillRatio)) ? cd.fillRatio : 1));
      const X = i => P + i / (vals.length - 1) * iw * ratio;
      const Y = v => P + ih - (v - lo) / rg * ih;
      const color = cd.up === 'flat' ? '#8a8f98' : (cd.up ? '#e5484d' : '#2fb374');
      cx.clearRect(0, 0, W, H);                       // 透明底：通知栏深浅色都适配
      cx.beginPath();
      cx.moveTo(X(0), P + ih);
      for (let i = 0; i < vals.length; i++) cx.lineTo(X(i), Y(vals[i]));
      cx.lineTo(X(vals.length - 1), P + ih);
      cx.closePath();
      cx.fillStyle = color; cx.globalAlpha = 0.18; cx.fill(); cx.globalAlpha = 1;
      cx.beginPath();
      for (let i = 0; i < vals.length; i++) {
        if (i) cx.lineTo(X(i), Y(vals[i])); else cx.moveTo(X(i), Y(vals[i]));
      }
      cx.strokeStyle = color; cx.lineWidth = withText ? 3 : 2.5; cx.lineJoin = 'round'; cx.lineCap = 'round'; cx.stroke();
      if (!withText) return cv.toDataURL('image/png');
      const q = cd.q;
      cx.fillStyle = '#c8ccd4';                      // 展开大图带文字；深浅色通知栏下都可读
      cx.font = '500 30px system-ui, sans-serif';
      cx.textAlign = 'left';
      const code = cd.a ? dispCode(cd.key, cd.a) : '';
      cx.fillText(((cd.a && (cd.a.short || cd.a.name)) || '') + '  ' + code, P, cv.height - 44);
      if (q && q.price != null) {
        cx.textAlign = 'right';
        cx.font = '500 34px system-ui, sans-serif';
        cx.fillStyle = color;
        cx.fillText(U.fmt(cd.key, q.price), P + iw, cv.height - 44);
        if (q.pct != null) {
          cx.font = '400 26px system-ui, sans-serif';
          cx.fillText(((q.pct >= 0 ? '+' : '') + q.pct.toFixed(2) + '%'), P + iw, cv.height - 14);
        }
      }
      return cv.toDataURL('image/png');
    } catch (e) { return null; }
  }

  /* 返回 { png: 展开后大图, mini: 收起态小图 }；取不到数据返回 null */
  async function notifChartPng(key) {
    const cd = await notifChartData(key);
    if (!cd) return null;
    cd.key = key;
    const png = notifDraw(cd, 720, 360, true);
    if (!png) return null;
    return { png: png, mini: notifDraw(cd, 450, 132, false) };
  }
  /* 调试入口：控制台 __testNotifChart('NVDA') 直接看效果 */
  w.__testNotifChart = function (key) {
    return notifChartPng(key).then(png => {
      if (!png) { toast('没有可用的分时缩略图数据'); return false; }
      sysNotify('🔔 缩略图测试', '通知展开后应看到分时图', 'mm-test-chart', 'price', png);
      return true;
    });
  };

  /* 视口懒加载：滚动到哪行才取哪行的分时，避免一屏发几十个请求；
   * 有缓存直接复用，失败保留灰占位。 */
  let _mkObserver = null;
  /* 【改造1·首屏快照】分时序列也落盘：冷启动先用上次的分时线画满，
   * 后台拉新后覆盖。避免打开时每行都是灰占位块。 */
  const _mkSparkN = new Map();   // 每只票「当天应该有多少格」，缩略图按它定位
  const _mkSparkStale = new Set();  // 来自首屏快照、还没被真实数据替换的 key
  /* v636：每个缩略图数据「最后一次成功拉取」的时间。用于超龄强制刷新：
   * 盘前 closed 时段东财返回上一交易日整场（v596 只校验 reg/pre/post，
   * closed 不校验——收盘后看上一场本就合理），被当可信画上并清掉 stale，
   * 从此永不重试 → 开盘后缩略图停在昨天。10 分钟强制重拉兜底所有这类死角。 */
  const _mkSparkAt = new Map();
  /* v725：快照键升 x2 —— 与 v724 分时缓存 v1→v2 换代对齐。x1 快照里有一批
   * 「完整性闸失效期（美股指数等无 sess 品种 full 恒 1）拉到的截断分时」
   * （用户 12-11 20:50 实测：缩略图尾部上勾=FOMC 决议前反弹段被截断数据铺满
   * 拉伸，详情图已自愈为完整场次），无法甄别，整体作废；打开后走占位→竞速
   * 拉完整场次→重写新快照，首屏秒开特性随后恢复。 */
  /* v731：快照键升 l9 —— v729 事故期间写入的 x8 快照里 ns[k] 可能已是对象
   * {lt}（loadSparkSnap 会把对象当 fullN → NaN 塌缩），无法甄别，整体作废。 */
  const SPARK_SNAP_KEY = 'mm_b3xp_quiet_n9';
  /* v761：轻量异步 IndexedDB KV 存储——替代 localStorage 存快照（WebView158 同步写
   * localStorage 会触发内核 SQLite 慢锁，真机实测 14.9s）。IndexedDB 全异步、0 阻塞。
   * 带 localStorage 降级兜底（隐私模式 / indexedDB 不可用时）。 */
  const _idb = (() => {
    let _db = null, _err = false;
    const _open = () => new Promise((res, rej) => {
      try {
        if (_db) return res(_db);
        if (_err) return rej(new Error('idb-disabled'));
        const _req = indexedDB.open('mp_store', 1);
        _req.onupgradeneeded = () => { try { _req.result.createObjectStore('kv'); } catch (e) {} };
        _req.onsuccess = () => { _db = _req.result; res(_db); };
        _req.onerror = () => { _err = true; rej(_req.error); };
      } catch (e) { _err = true; rej(e); }
    });
    const get = (k) => _open().then(d => new Promise((res, rej) => {
      try {
        const _t = d.transaction('kv', 'readonly').objectStore('kv').get(k);
        _t.onsuccess = () => res(_t.result == null ? null : _t.result.v);
        _t.onerror = () => rej(_t.error);
      } catch (e) { rej(e); }
    })).catch(() => null);
    const set = (k, v) => _open().then(d => new Promise((res, rej) => {
      try {
        const _t = d.transaction('kv', 'readwrite').objectStore('kv').put({ v: v }, k);
        _t.onsuccess = () => res();
        _t.onerror = () => rej(_t.error);
      } catch (e) { rej(e); }
    })).catch(() => {});
    return { get: get, set: set };
  })();
  /* v729：每品种缩略图数据的「末点时间」（快照同存）——盘中硬闸用：
   * regular 状态下末点日期≠今天的数据（昨场次/混合序列，无论从缓存、快照
   * 还是失败退避冷却哪条缝漏出来）一律占位，不画旧曲线。 */
  const _mkSparkLastT = new Map();
  let sparkSnapT = 0;
  /* 【v738 快照写入改「尾随防抖」】v737 仍用节流（每 8s 最多一次），但缩略图是**突发**
   * 加载：16~30 个品种往往在头 7 秒内全部取完，于是只有「第一个成功」触发的那一次
   * 写入生效（当时内存里只有 1 条），之后所有成功都在节流窗口内被丢弃 → 快照永远
   * 只有 1 条（线上实测 snapN=1），下次打开等于没有快照，退化成全量冷拉 → 一片黑。
   * 改为尾随防抖：每个成功都重置 3 秒定时器，静默 3 秒后**一次性**把当轮全部品种写盘；
   * 另在页面隐藏（切后台/锁屏/划卡）时强制冲刷，保证「打开—看几眼—关掉」也能存下。 */
  let sparkSnapTimer = 0;
  function scheduleSparkSnap() {
    try {
      if (sparkSnapTimer) clearTimeout(sparkSnapTimer);
      sparkSnapTimer = setTimeout(() => { sparkSnapTimer = 0; saveSparkSnap(true); }, 3000);
    } catch (e) {}
  }
  /* v738：隐藏/离开页面时强制冲刷快照（防「打开看几眼就关掉」丢了当轮数据） */
  try {
    d.addEventListener('visibilitychange', () => {
      if (d.visibilityState === 'hidden') {
        if (sparkSnapTimer) { try { clearTimeout(sparkSnapTimer); } catch (e) {} sparkSnapTimer = 0; }
        saveSparkSnap(true);
      }
    });
    w.addEventListener('pagehide', () => {
      if (sparkSnapTimer) { try { clearTimeout(sparkSnapTimer); } catch (e) {} sparkSnapTimer = 0; }
      saveSparkSnap(true);
    });
  } catch (eSnapEv) { /* 环境不支持不影响功能 */ }
  /* v757 P0p：缩略图全链路计数器（零 DOM 开销），诊断面板 spark 行用。 */
  w.__mpSparkStat = w.__mpSparkStat || { load: 0, fetch: 0, paint: 0, skipStale: 0, noSlot: 0, fail: 0, called: 0, skipBusy: 0, sparkOff: 0, noPh: 0, failNet: 0, failSrc: 0, failGate: 0 };
  function _sparkStatInc(field) {
    try { const s = w.__mpSparkStat; if (s) s[field]++; } catch (e) {}
  }
  function loadSparkSnap(_fromSnap, _force) {
    let snap = _fromSnap || null;
    if (!snap) {
      try { snap = store.get(SPARK_SNAP_KEY, null); } catch (e) {}
    }
    if (!snap || !snap.data) return false;
    if (Date.now() - (snap.at || 0) > 12 * 3600 * 1000) return false;
    /* v625【铠侠ADR缩略图是昨天的怪线】缩略图首屏快照跨交易日仍被画出来：
     * 昨晚存的旧曲线（如 KXIAY 那一大段横盘波形）在今早/开盘后被当成今天
     * 的缩略图显示，而详情分时走 API.intraday 正常。修：快照必须是「今天
     * 北京时间」存的才用，跨日一律丢弃，等 loadMkSpark 拉今日真实数据。 */
    /* 【v734 跨零点不再整包淘汰】v625 当年加「必须是今天存的」是因为快照会把昨天的
     * 全天曲线当成今天画（当时没有盘中时效闸）。现在 v729 已按**每条数据的末点日期**
     * 做盘中硬闸（盘中末点≠今天 → 占位），v714 也有 stale 盘中占位——整包按日期淘汰
     * 已无必要，且副作用严重：凌晨打开时全量冷拉 80+ 品种，黑占位数分钟、启动请求风暴
     * （用户 00:16 实测「打开全是黑的、等很久」）。改为逐条校验内容（见下）。 */
    let n = 0;
    const ns = snap.n || {};
    let dropped = 0, dirty = false;
    Object.keys(snap.data).forEach(k => {
      const v = snap.data[k];
      /* v734：逐条内容校验——只接受「全是有限正数」的序列；N 必须是有限正数
       * （v729 曾把 {lt} 对象写进 N → Math.max 出 NaN → 全曲线塌缩，这类脏条目
       * 现在逐条丢弃，不再需要「换快照键」来整体作废）。 */
      const okVals = Array.isArray(v) && v.length >= 4
        && v.every(x => typeof x === 'number' && isFinite(x) && x > 0);
      const nv0 = ns[k];
      const okN = (nv0 == null) || (typeof nv0 === 'number' && isFinite(nv0) && nv0 > 0);
      /* v751【P2b 退化条目清洗】历史落盘的退化序列（黄金细竖条）在加载时拦截并删除，
       * 触发后续正常网络重拉，不再被秒开路径直接画出。 */
      if (okVals && okN && degenerateSpark(v)) {
        dropped++;
        dirty = true;
        delete snap.data[k];
        if (ns[k] != null) delete ns[k];
        if (snap.lt && snap.lt[k] != null) delete snap.lt[k];
        return;
      }
      if (!okVals || !okN) { dropped++; return; }
      if (_mkSpark.get(k) === undefined || _force) {
        _mkSpark.set(k, v);
        /* v762：装载时清洗历史脏 N（N>vals*3 = 历史未按降采样缩放的脏值）→ 校正为 vals 实长 */
        if (nv0) _mkSparkN.set(k, (nv0 > v.length * 3) ? v.length : nv0);
        /* v729：快照带末点时间，盘中硬闸用 */
        if (snap.lt && snap.lt[k]) _mkSparkLastT.set(k, snap.lt[k]);
        /* v221：快照只是「首屏秒开」用的旧数据，必须标记成 stale，
         * 让 loadMkSpark 仍然去拉真实分时。原来靠 `vals === undefined` 判断，
         * 快照一填进去就再也不会请求 —— 盘中一直拿昨天的全天曲线，
         * 缩略图自然是「铺满整格」（用户：缩略图还是老样子）。
         * v757 P0r：crypto（7×24）快照末点 <10 分钟 → 当新鲜数据秒画，不标 stale
         * （否则恒盘中态被 v714 短路拒画，必须等补拉才出图，真机缩略图全黑）。 */
        let _fresh7x24 = false;
        try {
          const _a = U.get(k);
          if (_a && _a.grp === 'crypto' && snap.lt && snap.lt[k]) {
            _fresh7x24 = (Date.now() - snap.lt[k] * 1000) < 10 * 60000;
          }
        } catch (e7) {}
        if (!_fresh7x24) _mkSparkStale.add(k);
        /* v636：快照数据也记「数据时间」= 快照保存时刻，10 分钟后照常强制刷新 */
        if (snap.at) _mkSparkAt.set(k, snap.at);
        _sparkStatInc('load');
        n++;
      }
    });
    /* v751：清洗后写回（删除退化条目），下次启动不再读到脏数据 */
    if (dirty) { try { _idb.set(SPARK_SNAP_KEY, snap); } catch (e) {} }
    if (dropped) console.warn('[spark] 快照脏条目丢弃', dropped);
    return n > 0;
  }
  /* v761：异步从 IndexedDB 读快照（saveSparkSnap 已迁 IndexedDB）。localStorage 旧快照
   * 由 loadSparkSnap 同步路径秒开；IndexedDB 里若是更新的一份则异步覆盖装载。 */
  function loadSparkSnapAsync() {
    try {
      _idb.get(SPARK_SNAP_KEY).then(function (snap) {
        if (!snap || !snap.data) return;
        try {
          const ls = store.get(SPARK_SNAP_KEY, null);
          const lsValid = !!ls && !!ls.data && (Date.now() - (ls.at || 0) <= 12 * 3600 * 1000);
          /* localStorage 旧快照失效或 IndexedDB 更新 → 用 IndexedDB 覆盖装载 */
          if (!lsValid || (snap.at > (ls.at || 0))) {
            if (loadSparkSnap(snap, true)) {
              /* v762：IndexedDB 覆盖装载后立即触发重画，效果与手动关开「分时预览」100% 一致 */
              try { if (S.tab === 'market' && mktSparkOn) fillMkSparks(); } catch (eR) {}
            }
          }
        } catch (e) {}
      }).catch(function () {});
    } catch (e) {}
  }
  /* v731：当前内存中的 lastT 快照引用（节流 60s 内多次调用不丢） */
  let _snapLT = {};
  function _snapLTRef() { return _snapLT; }
  function saveSparkSnap(force) {
    markTask('快照写盘saveSparkSnap');
    const _snapT0 = (w.performance && performance.now) ? performance.now() : Date.now();
    try {
      const now = Date.now();
      /* v761：节流 8s→30s（写盘已迁 IndexedDB 全异步，30s 更省）+ 降采样 ≤50 点 */
      if (!force && now - sparkSnapT < 30000) return;
      sparkSnapT = now;
      const data = {}, ns = {};
      const snapLT = _snapLTRef();
      _mkSpark.forEach((v, k) => {
        if (!Array.isArray(v)) return;
        /* v761：缩略图宽 68px，50 点已远超像素密度，单条体积再降 30% */
        const rawLen = v.length;
        const step = Math.max(1, Math.ceil(rawLen / 50));
        const dv = step > 1
          ? v.filter((_, i) => (i % step) === 0 || i === rawLen - 1)
          : v;
        data[k] = dv;
        const n = _mkSparkN.get(k);
        if (n) {
          /* v762【修降采样格数错位】降采样到 dv.length 点后，格数必须按比例缩放，
           * 否则「50 点画在 240/288 格里」→ 左侧细竖条。 */
          ns[k] = Math.max(dv.length, Math.round(dv.length * n / Math.max(1, rawLen)));
        }
        const lt = _mkSparkLastT.get(k);
        if (lt) snapLT[k] = lt;
      });
      if (Object.keys(data).length) {
        const _ltMap = {};
        for (const kk in snapLT) _ltMap[kk] = snapLT[kk];
        /* v761：写盘迁 IndexedDB（全异步 0 阻塞主线程），替换 v744 的 setTimeout(0)
         * localStorage 写——后者只是错开时机，WebView158 的 localStorage 同步写仍会卡
         * 14.9s（真机实测）。IndexedDB 的 put 在独立线程落盘，主线程立即返回。 */
        _idb.set(SPARK_SNAP_KEY, { at: now, data: data, n: ns, lt: _ltMap });
        _snapLT = _ltMap;
      }
    } catch (e) {}
    /* v761：记录 saveSparkSnap 同步段真实耗时（降采样+组装），供诊断面板「耗时」行 */
    try {
      const _ms = Math.round(((w.performance && performance.now) ? performance.now() : Date.now()) - _snapT0);
      if (_ms > (w.__mpSnapMaxMs || 0)) w.__mpSnapMaxMs = _ms;
    } catch (eSnapMs) {}
  }
  /* v284：失败退避改成「次数越多等越久」。
   * 分时源（东财 push2his）整站挂掉时，60 行缩略图每 12 秒重打一遍 = 每 12 秒 60 个
   * 必然失败的请求，只会把对方的限流越触发越狠。现在 12s → 24s → … 上限 2 分钟。 */
  const _mkSparkFail = new Map();   // key -> { at, n }
  function sparkFailCool(k) {
    const f = _mkSparkFail.get(k);
    if (!f) return false;
    return Date.now() - f.at < Math.min(120000, 12000 * (f.n || 1));
  }
  /* v759 P0w：全局失败熔断——60s 窗口失败 >60 次 → 暂停缩略图网络补拉 90s
   * （缓存秒开照常），根治「80 品种 × 冷却期到就重试一次失败」的请求风暴。 */
  let _sparkMeltUntil = 0;
  let _sparkFailWinT0 = 0;
  let _sparkFailWinN = 0;
  function sparkMeltActive() {
    const now = Date.now();
    if (now < _sparkMeltUntil) return true;   // 熔断中
    if (now - _sparkFailWinT0 > 60000) { _sparkFailWinT0 = now; _sparkFailWinN = 0; }
    return false;
  }
  /* v793：每 key 最近失败原因（供 SparkDbg 自检；cls=net/gate/src） */
  const _mkSparkFailWhy = new Map();
  function sparkFailMark(k, cls, errText) {
    const f = _mkSparkFail.get(k);
    const now = Date.now();
    const _cls = cls || 'src';
    _mkSparkFail.set(k, { at: now, n: ((f && f.n) || 0) + 1 });
    try { _mkSparkFailWhy.set(k, { at: now, cls: _cls, err: String(errText || '').slice(0, 120) }); } catch (eW) {}
    /* v793【熔断口径收紧】仅网络/超时类异常计入 60s 全局熔断窗口；单一品种无数据
     * （如 CN30Y empty）只记该品种自身退避冷却，不再拖累健康品种触发 90s 全局熔断。 */
    if (_cls !== 'net') return;
    if (now - _sparkFailWinT0 > 60000) { _sparkFailWinT0 = now; _sparkFailWinN = 0; }
    _sparkFailWinN++;
    if (_sparkFailWinN > 60) _sparkMeltUntil = now + 90000;
  }
  const _mkSparkHold = new Map();   // v34：k -> 到期时间戳（期间不再发网络请求）
  /* v746【详情↔列表同步】详情分时取数成功（charts.js 调用）后，用同一份数据立即
   * 刷新该品种的列表缩略图——用户 12:49 实测「详情对、切回列表缩略图还是错的」：
   * 列表队列此前失败进了退避冷却（最长 120s），详情的成功取数不会传导给列表。
   * 这里直接用详情的数据重画该行缩略图并清除失败冷却/重置快照。 */
  w.__mpSparkRefresh = function (key, data) {
    try {
      if (!key || !data || !data.points || data.points.length < 4) return;
      const hasSeg = data.points.some(p => p.seg);
      const regPts = hasSeg ? data.points.filter(p => p.seg === 'reg') : data.points;
      const pts = (regPts.length > 3 ? regPts : data.points);
      const nv = sparkValsFromPts(pts);
      if (nv.length < 4) return;
      /* v750：退化序列（细竖条）不覆盖列表缩略图，保留旧快照 */
      if (degenerateSpark(nv)) return;
      _mkSpark.set(key, nv);
      _mkSparkN.set(key, sparkFullN(key, pts));
      if (pts.length) _mkSparkLastT.set(key, pts[pts.length - 1].time);
      _mkSparkFail.delete(key);
      _mkSparkStale.delete(key);
      _mkSparkAt.set(key, Date.now());
      paintSparkSlot(key, nv);
      saveSparkSnap(true);
    } catch (e) { }
  };
  /* v734：把绘制段抽成独立函数 —— 缓存秒开时先画一次，网络回来后（可能）再画一次。 */
  /* v753【P0g 渲染分帧节流】网络回调集中返回时，几十个 SVG/DOM 渲染一次性占轴会
   * 堵死主线程（「卡住十几秒」最强嫌疑之一）。这里把渲染排队，每帧最多落地 3 个，
   * 同 key 后到覆盖先到（只画最新）。 */
  const _sparkRenderQueue = new Map();
  const _sparkRetry = new Map();   // v756 P0o：槽位缺失重入计数（防死循环）
  let _sparkRenderFlushScheduled = false;
  function _flushSparkRender() {
    _sparkRenderFlushScheduled = false;
    let budget = 3;
    const it = _sparkRenderQueue.entries();
    while (budget > 0) {
      const e = it.next();
      if (e.done) break;
      const k = e.value[0], v = e.value[1];
      _sparkRenderQueue.delete(k);
      try { _paintSparkNow(k, v); } catch (e2) { /* 单条渲染异常不影响队列 */ }
      budget--;
    }
    if (_sparkRenderQueue.size > 0) {
      if (w.requestAnimationFrame) w.requestAnimationFrame(_flushSparkRender);
      else setTimeout(_flushSparkRender, 16);
    }
  }
  function paintSparkSlot(k, valsV) {
    _sparkRenderQueue.set(k, valsV);
    if (!_sparkRenderFlushScheduled) {
      _sparkRenderFlushScheduled = true;
      if (w.requestAnimationFrame) w.requestAnimationFrame(_flushSparkRender);
      else _flushSparkRender();
      /* v756 P0o：双驱动兜底——真机 WebView 巨阻塞后 rAF 渲染管线失速时，
       * 200ms 后 setTimeout 强制 flush 剩余队列，防缩略图滞留全黑。 */
      setTimeout(() => {
        if (_sparkRenderQueue.size > 0) {
          _sparkRenderFlushScheduled = false;
          _flushSparkRender();
        }
      }, 200);
    }
  }
  function _paintSparkNow(k, valsV) {
    const body = $('#marketBody');
    if (!body) return;
    let slot = null;
    body.querySelectorAll('[data-mksp]').forEach(el => { if (el.dataset.mksp === k) slot = el; });
    if (!slot) {
      _sparkStatInc('noSlot');
      /* v756 P0o：槽位缺失（renderMarket 重建窗口）不再静默丢弃——数据本就在 _mkSpark
       * 内存，重入队列一次等下一帧/重建后补画；_sparkRetry 上限 2 防死循环。 */
      const r = (_sparkRetry.get(k) || 0) + 1;
      if (r <= 2) {
        _sparkRetry.set(k, r);
        _sparkRenderQueue.set(k, valsV);
        if (!_sparkRenderFlushScheduled) {
          _sparkRenderFlushScheduled = true;
          if (w.requestAnimationFrame) w.requestAnimationFrame(_flushSparkRender);
          else setTimeout(_flushSparkRender, 16);
        }
      }
      return;
    }
    _sparkRetry.delete(k);
    const q = QuoteHub.get(k);
    const tmp = d.createElement('div');
    /* v288：颜色一律按涨跌幅数值判定，不再用分时线首尾比较 —— 后者会把
     * 小幅下跌（图1 铠侠 -0.05%）误画成红色。0.00% 用灰色，与徽章一致。 */
    let up;
    if (q && q.pct != null) {
      const pct = +q.pct;
      up = Math.abs(pct) < 0.005 ? 'flat' : (pct > 0);
    } else {
      up = valsV[valsV.length - 1] >= valsV[0];   // 报价没到时的兜底
    }
    /* 【v714 盘中不画非当日旧曲线】v713 实测：数据被判 stale(prev day) 后 loadMkSpark
     * 保留 _mkSpark 旧值继续渲染——旧值正是昨日整场(铺满)，而 saveSparkSnap 又不断用
     * 新时间戳把它落盘 → 铺满曲线永生（"反复修不好"的放大器）。
     * 修：品种处于盘中(regular 且本场未结束)且该 key 的数据被标 stale 时，不画旧缓存，
     * 显示占位并保持重试；收盘/休市不触发（那时显示上一交易日整场是对的）。
     * v715：stale 判定前置短路——非 stale 的绝大多数行走 O(1) 直接返回，
     * 不再每行每渲染都调 Session.state/dayEnded（OPPO 慢机降负载）。 */
    let _inPlayStale = false;
    let _endedK = false;
    let _phK = '';
    let _is24h = false;
    let _isRolling = false;
    try {
      _phK = ((w.Session && w.Session.state) ? (w.Session.state(k) || {}).phase : '') || '';
      _endedK = (w.Session && w.Session.dayEnded) ? !!w.Session.dayEnded(k) : false;
      /* v762：7×24 滚动品种判定（crypto / session=always）——这类无「交易日结束」
       * 概念，必须无条件铺满，绝不读 _mkSparkN（dayEnded 对它们恒 false）。 */
      try {
        const _a = U.get(k);
        const _sk = (_a && (_a.sess || (U.GROUPS[_a.grp] && U.GROUPS[_a.grp].session))) || '';
        _is24h = !!(_a && (_a.grp === 'crypto' || _sk === 'always'));
        /* v783：rolling 品种（fx/rate/cmdty/vix/dxy/brent/glbfut/a50）无「北京日期
         * =今天」语义——场次跨零点、数据源滚动窗口，末点北京日期可能因数据延迟
         * 跨北京 00:00 落后一天，旧 stale 闸会误判占位。rolling 跳过末点日期闸。 */
        _isRolling = !!(w.Session && w.Session.isRolling && w.Session.isRolling(_sk));
      } catch (e24) {}
      /* v714：stale 标记 + 盘中 → 占位 */
      if (_mkSparkStale.has(k)) {
        _inPlayStale = !_endedK && (_phK === 'regular' || _phK === 'reg');
      }
      /* 【v729 盘中硬闸 · 22:39 实锤收口】失败退避冷却窗口内 loadMkSpark 会
       * 跳过拉取、直接把快照旧值画出来——盘中（regular）的旧值=昨日铺满曲线
       * 上屏（用户 22:39 实测：标普/费半/道指铺满昨日、纳指等占位，混杂）。
       * 硬闸：盘中状态下，vals 的末点日期≠今天（无论旧值从缓存、快照还是
       * 冷却哪条缝漏出）一律占位。收盘/休市不受影响（显示上一交易日是对的）。 */
      if (!_inPlayStale && !_endedK && !_isRolling && (_phK === 'regular' || _phK === 'reg')) {
        const _lt = _mkSparkLastT.get(k);
        if (_lt && w.Session && w.Session.stateAt) {
          const _dLast = (() => { try {
            /* v752【P2d】分时点 time 已是「伪UTC=北京钟面」口径（tMin/bnKline shift(+8h) 统一），
             * 其 UTC 日期分量即北京日期——旧代码再加 +8h 累计 +16h，导致每天北京 16:00 后
             * 末点被算成「明天」而误判占位（crypto 7×24 每天 16:00 后缩略图必黑）。去掉 +8h。 */
            const z = new Date(_lt * 1000);
            return z.toISOString().slice(0, 10);
          } catch (e) { return ''; } })();
          const _dToday = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
          if (_dLast && _dLast !== _dToday) _inPlayStale = true;
        }
      }
    } catch (eSt) {}
    /* 【v745 修旧快照 N 错位】快照里的 N 是「取数当时」算的格数：若那条数据是在
     * 盘中取的（N=全天 240 格），收盘后vals 已被降采样到 ≤70 点——旧代码拿旧 N
     * 画新 vals → 曲线只占 30% 宽（用户 12:49 实测 A股缩略图全是左边小曲线）。
     * 收盘/休市态铺满格数一律用 vals 实长（这条序列就是完整一场）；盘中仍用
     * 全天格数（宽度=已开盘进度，既有设计）。 */
    if (_inPlayStale) _sparkStatInc('skipStale');
    /* v776【宽度与点数彻底解耦】宽度改由「时间进度比例」决定，与点数/fullN/×3兜底无关：
     *   · 24h/滚动、收盘/盘前盘后、周末 → fillRatio=1.0 铺满（Session 内判定）
     *   · 非24h 盘中/午休 → 已交易分钟/全天分钟，午休冻结（如 A股 11:30-13:00 恒 0.5）
     * 彻底免疫降采样(≤70点)、1m/5m 粒度差异、数据缺口——不再有 v745 N 错位类问题。
     * v714 末点日期 stale 校验（上面 _inPlayStale）保留，防昨日数据冒充今日。 */
    const _fill = (w.Session && w.Session.fillRatioFor) ? w.Session.fillRatioFor(k) : 1;
    tmp.innerHTML = _inPlayStale
      ? '<span class="mk-sp-ph" data-mksp></span>'
      : mkSparkSVG(valsV, up, _fill);
    const node = tmp.firstChild;
    if (node) { node.setAttribute('data-mksp', k); slot.replaceWith(node); _sparkStatInc('paint'); }
  }

  async function loadMkSpark(k) {
    let vals = _mkSpark.get(k);
    const cooling = sparkFailCool(k);
    const stale = _mkSparkStale.has(k);
    const _aged = Date.now() - (_mkSparkAt.get(k) || 0) > 10 * 60000;   // v636：超 10 分钟强制刷新
    /* 【v734 秒开主路径】没有快照值时，先用「已校验的上一场次缓存」即时画出来，
     * 零网络。收市品种（A股/港股/日韩/欧洲等）几乎全部命中，这就是「打开 APP
     * 立刻有缩略图」的机制；同时把启动期的网络请求从 80+ 降到个位数（用户
     * 00:16 实测：打开全是一排黑占位、等很久才零星出图，且崩溃集中在这个窗口）。 */
    if (vals === undefined) {
      try {
        const pc = (w.API && w.API.peekIntraday) ? w.API.peekIntraday(k) : null;
        if (pc && pc.points && pc.points.length >= 4) {
          const hasSeg0 = pc.points.some(p => p.seg);
          const regPts0 = hasSeg0 ? pc.points.filter(p => p.seg === 'reg') : pc.points;
          const pts0 = (regPts0.length > 3 ? regPts0 : pc.points);
          const pv = sparkValsFromPts(pts0);
          if (pv.length >= 4) {
            /* v751【P2b 秒开也拦退化】缓存秒开若命中退化序列（黄金竖条），不画、不置 hold，
             * 直接落下继续走网络竞速拉真实数据。 */
            if (degenerateSpark(pv)) { /* 跳过秒开，走网络 */ }
            else {
              vals = pv;
              _mkSpark.set(k, pv);
              _mkSparkN.set(k, sparkFullN(k, pts0));
              if (pts0.length) _mkSparkLastT.set(k, pts0[pts0.length - 1].time);
              _mkSparkAt.set(k, Date.now());
              _mkSparkStale.delete(k);
              paintSparkSlot(k, vals);
              /* 收市品种的「上一场次完整分时」正是此刻该显示的内容 → 20 分钟内
               * 不再发请求（盘中品种 peekIntraday 直接 null，仍走实时竞速）。 */
              _mkSparkHold.set(k, Date.now() + 20 * 60000);
            }
          }
        }
      } catch (ePeek) { /* 缓存读异常不影响网络路径 */ }
    }
    /* 【v736 快照/旧值立即上屏】上面只处理了「没有值」时用缓存秒开；但更常见的
     * 情况是**快照已有值**——旧代码把绘制放在函数末尾，必须先 await 网络返回才
     * 上屏，于是「打开 APP 一片黑、要等十几秒才零星出图」（用户 00:16 实测）。
     * 现在有值就先画出来（盘中硬闸在 paintSparkSlot 内仍会把昨日线换成占位），
     * 网络刷新照旧在后台跑，回来再覆盖一次。 */
    if (vals !== undefined) {
      try {
        paintSparkSlot(k, vals);
        /* 收市场次：现在显示的就是「上一场次完整分时」，20 分钟内无需再拉 */
        const _ended0 = (w.Session && w.Session.dayEnded) ? !!w.Session.dayEnded(k) : false;
        if (_ended0) _mkSparkHold.set(k, Date.now() + 20 * 60000);
      } catch (ePaint0) { /* 绘制异常不影响后续刷新 */ }
    }
    const held = (_mkSparkHold.get(k) || 0) > Date.now();
    if (_sparkNetReady && !cooling && !held && !sparkMeltActive() && (vals === undefined || stale || _aged)) {
      _sparkStatInc('fetch');
      try {
        /* v793【消灭全局竞态】缩略图改用显式 opts.bg 透传后台标记，不再调用全局
         * bgBegin/bgEnd —— 后台 4 并发期间用户点进详情的请求绝不会被误判成后台。 */
        const r = await w.API.intraday(k, { bg: true });
        /* v286 防假数据硬闸：API 出口有 trusted() 就以它为唯一判据，
         * 缺失时回退到 failed/synthetic 标记；不可信结果一律不画缩略图。 */
        /* v624：daily 分时图的「缓存」在图例会诚实标注，但缩略图没有标签，
         * 直接画昨天的缓存曲线会让用户误以为是今天（开盘后缩略图全是昨天）。
         * 缩略图拒绝 src=cache，配合下方 stale 重试拉到今日真实数据再画。 */
        /* v655【与详情分时同源判定】去掉 src!=='cache' 拒绝：API 层已保证
         * 盘中绝不发 cache、只有休市(上一交易日完整分时)才发。缩略图接受它
         * 就与详情图用同一份数据、同一套判定，两边不再不一致。 */
        const trustOk = r && ((w.API && w.API.trusted)
          ? !!w.API.trusted(r)
          : !(r && (r.failed || r.synthetic)));
        if (!trustOk) {
          _sparkStatInc('fail');
          /* v759：失败三类归因——按 r.error 分类到 网/源/闸 */
          let _clsF = 'src';
          try {
            const _err = String((r && r.error) || '').toLowerCase();
            if (/timeout|超时|failed to fetch|http|403|proxy|代理|abort/i.test(_err)) { _sparkStatInc('failNet'); _clsF = 'net'; }
            else if (/stale|insane|退化|sane|snapshot/i.test(_err)) { _sparkStatInc('failGate'); _clsF = 'gate'; }
            else _sparkStatInc('failSrc');
          } catch (eC) {}
          /* v624【缩略图永久停在昨天】v596 后 intraday 遇「数据源返回昨日整场」
           * 会判 failed 并落 readMinCache（昨天）兜底。缩略图这里拿到 failed
           * 后原逻辑只在 vals===undefined 时标失败；若已有旧 vals（首屏快照/
           * 上次缓存）就直接 return 且不清 stale —— 加上成功后 _mkSparkStale
           * 被 delete，这一行从此不再重试，开盘后缩略图永久停在昨天。
           * 修：trustOk=false 时把 key 重新标 stale + 记失败退避，让下轮继续拉，
           * 直到数据源给出今天的真实分时。 */
          _mkSparkStale.add(k);
          sparkFailMark(k, _clsF, (r && r.error) || 'untrusted');
          return;
        }
        const allPts = (r && r.points) || [];
        /* 美股个股的 intraday 默认带盘前段（ext=true，从 04:00 ET 起 432 个点），
         * 直接拿来算就会「点数 > 全天格数」→ 不补 → 缩略图走满。
         * 详情页分时默认也只画常规段，这里保持一致。 */
        const hasSeg = allPts.some(p => p.seg);
        /* v791：usstock 若落到无 seg 的兜底源（CNBC 原始隔夜/纯盘前杂段、Yahoo 无段）
         * 一律拒画缩略图——脏曲线比空白更糟（v790 尽调 图3「缩略图都是错的」根因）。 */
        if ((U.get(k) || {}).grp === 'usstock' && !hasSeg) {
          _sparkStatInc('fail'); _sparkStatInc('failGate');
          _mkSparkStale.add(k); sparkFailMark(k, 'gate', 'usstock no seg'); return;
        }
        const regPts = hasSeg ? allPts.filter(p => p.seg === 'reg') : allPts;
        let pts = (regPts.length > 3 ? regPts : allPts);
        /* v783【跨零点品种盘中数据裁剪】与详情图 _minBars 同口径：CME/ICE/SGX
         * （openMin>0）盘中 fillRatio<0.99 时按本场开盘裁剪，避免跨场旧数据塞进
         * 刚开盘窄宽度压成竖线。 */
        try {
          const _ca2 = U.get(k);
          const _csr2 = (_ca2 && (_ca2.sess || (U.GROUPS[_ca2.grp] && U.GROUPS[_ca2.grp].session))) || '';
          const _cc2 = (w.Session && w.Session.SESSIONS) ? w.Session.SESSIONS[_csr2] : null;
          if (_cc2 && _cc2.openMin > 0 && pts.length > 2) {
            const _ratio2 = (w.Session && w.Session.fillRatioFor) ? w.Session.fillRatioFor(k) : 1;
            if (_ratio2 < 0.99) {
              const _total2 = (w.Session && w.Session.fullMinutes) ? w.Session.fullMinutes(_csr2) : 0;
              const _elapsed2 = Math.round(_ratio2 * _total2);
              const _last2 = pts[pts.length - 1].time;
              if (_last2 && _elapsed2 > 0) {
                const _open2 = _last2 - _elapsed2 * 60;
                const _cut2 = pts.filter(p => p.time >= _open2);
                if (_cut2.length >= 4) pts = _cut2;
              }
            }
          }
        } catch (eCut2) { /* 裁剪失败不拦 */ }
        const nv = sparkValsFromPts(pts);   // v644：清洗 0 值/离群（末尾垂直跳水根因）
        if (nv.length >= 4) {
          /* v750：退化序列拦截（黄金细竖条）——拒用本次数据覆盖，保留旧快照/占位 */
          if (degenerateSpark(nv)) {
            _sparkStatInc('fail');
            _sparkStatInc('failGate');   // v759：退化=APP 闸拦截
            _mkSparkStale.add(k);
            sparkFailMark(k, 'gate', 'degenerate spark');
            return;
          }
          vals = nv;
          _mkSpark.set(k, vals);
          _mkSparkFail.delete(k);
          _mkSparkN.set(k, sparkFullN(k, pts));
          /* v729：记录本组数据末点时间（盘中硬闸判据） */
          if (pts.length) _mkSparkLastT.set(k, pts[pts.length - 1].time);
          _mkSparkStale.delete(k);
          _mkSparkAt.set(k, Date.now());   // v636
          /* v752【P1c】缩略图链成功后写分时缓存，打通缩略图↔详情——半导体类
           * 「缩略图有图、详情缓存 miss」的结构性根因（此前 writeMinCache 只在详情出口调用）。 */
          try { if (w.API && w.API.writeMinCache) w.API.writeMinCache(k, r, true); } catch (eW) { /* 写缓存失败不拦缩略图 */ }
          scheduleSparkSnap();             // v738：尾随防抖，静默 3 秒后整批写盘
        } else if (vals === undefined) {
          _sparkStatInc('fail');
          _sparkStatInc('failSrc');   // v759：点数不足=数据源无数据
          /* v242：只记失败，不永久写 null。
           * 原来失败即 set(k,null)，之后 vals===undefined 不成立、stale 也不成立，
           * 这一行再也不会重试 —— 网络抖一下就永久空白（用户截图里的灰块）。 */
          sparkFailMark(k, 'src', 'points<4');
        }
      } catch (e) {
        if (vals === undefined) {
          _sparkStatInc('fail');
          _sparkStatInc('failNet');
          sparkFailMark(k, 'net', (e && e.message) || 'exception');
        }
      }
    }
    if (!vals) return;
    paintSparkSlot(k, vals);
  }

  /* v370【恢复原并发】用户口径：不再为防封牺牲速度，并发恢复原样（8 并发、
   * 完成即补位）。只保留一个「防队列叠加」的锁 —— renderMarket 多次调用时
   * 不会重复建队列（这是纯收益，不降速）。v367/v368/v369 的串行+间隔全部撤掉。 */
  let _mkSparkBusy = false;
  let _mkSparkBusyAt = 0;   // v758：busy 置位时刻，30s 超时自愈用（防异常中断死锁）
  /* v749【缩略图网络补拉延后】冷启动首屏先只做缓存秒开（零网络），网络补拉
   * 延后到首屏挂载后的 requestIdleCallback/500ms 再跑一轮 —— 避免几十个并发请求
   * 与首屏渲染抢主线程（OPPO WebView158 冷启动卡顿的残余源之一）。 */
  let _sparkNetReady = false;
  let _sparkNetScheduled = false;
  /* v736：缩略图诊断口（只读，无副作用）——无头/APP 内可查「快照装载数、内存值数、
   * hold 数、失败退避数」，用于定位「打开一片黑」到底卡在哪一层。 */
  w.SparkDbg = function () {
    let snapAt = 0, snapN = 0;
    try {
      const sn = store.get(SPARK_SNAP_KEY, null);
      if (sn) { snapAt = sn.at || 0; snapN = Object.keys(sn.data || {}).length; }
    } catch (e) {}
    const failWhy = {};
    try { _mkSparkFailWhy.forEach((v, kk) => { failWhy[kk] = { cls: v.cls, err: v.err, n: ((_mkSparkFail.get(kk) || {}).n) || 0 }; }); } catch (eFW) {}
    return {
      memVals: _mkSpark.size, memN: _mkSparkN.size, stale: _mkSparkStale.size,
      hold: [..._mkSparkHold.values()].filter(t => t > Date.now()).length,
      fail: _mkSparkFail.size,
      failWinN: _sparkFailWinN,
      melt: _sparkMeltUntil > Date.now(),
      failWhy,
      snapAt: snapAt ? new Date(snapAt).toLocaleString('zh-CN', { hour12: false }) : null,
      snapN
    };
  };
  /* v770：后台翻译回填——静默更新已上屏的英文快讯卡片（不整页重绘、不弹横幅）
   * collect 首轮不再死等翻译：英文条目先入库上屏，翻完后 dispatch 本事件就地更新 DOM。 */
  w.addEventListener('mp-zh-bg-done', (e) => {
    const ups = (e && e.detail && e.detail.updates) || [];
    if (!ups.length) return;
    try {
      const LN = w.LiveNews;
      let changed = 0, merged = 0, res = null;
      /* v146【台账 #158】后台翻译回填 + 补判重：英文快讯在 v770 非阻塞翻译下先以原文入库，
       * dedupe 当时对中英同事件判重失败；翻译完成后先用统一内核 reDedupeTranslated 补一次
       * 判重合并（命中则并入已有中文主条并移出被并条目），再决定重绘/清池。 */
      if (LN && typeof LN.reDedupeTranslated === 'function') {
        res = LN.reDedupeTranslated(S.news, ups, 6 * 3600 * 1000);
        changed = res.changed || 0;
        merged = res.merged || 0;
        if (merged) {
          if (Array.isArray(res.keptIds) && typeof fixApply === 'function') {
            res.keptIds.forEach(id => {
              const it = S.news.find(x => x && x.id === id);
              if (it) { try { fixApply(it); } catch (eFx) {} }
            });
          }
          try { if (w.NewsPool && typeof w.NewsPool.remove === 'function') w.NewsPool.remove(res.removedIds); } catch (eRm) {}
        }
      } else {
        const byId = new Map();
        ups.forEach(u => { if (u && u.id) byId.set(u.id, u); });
        S.news.forEach(n => {
          const u = byId.get(n && n.id);
          if (!u) return;
          if (u.title) n.title = u.title;
          if (u.brief) n.brief = u.brief;
          if (u.titleEn) n.titleEn = u.titleEn;
          if (u.briefEn) n.briefEn = u.briefEn;
          changed++;
        });
      }
      if (changed) {
        if (merged) {
          /* 合并改变了卡片集合：整表重绘一次，计数/池子同步刷新 */
          try { renderFeed(); } catch (eRF) {}
          try { renderSNR(); } catch (eSNR) {}
          try { renderSrcGrid(); } catch (eSG) {}
        } else {
          /* 仅翻译文本变化：只更新可见卡片的文本节点，避免整页 renderFeed 抖动/滚动跳变 */
          ups.forEach(u => {
            const el = d.querySelector(`.card[data-id="${cssq(u.id)}"]`);
            if (!el) return;
            if (u.title) { const t = el.querySelector('.ns-title, .card-title, h3'); if (t) t.textContent = u.title; }
          });
        }
        try { poolSync(); } catch (eP) {}
      }
    } catch (eZh) {}
  });

  /* v748：同源代理恢复 → 清全部缩略图失败冷却并立刻补拉一轮
   * （冷启动 server.py 未醒时首轮全败进退避；唤醒后没有这个联动，
   * 失败品种要等 12s~120s 才重试——用户看到「一批品种一直黑」）。 */
  w.addEventListener('mp_proxy_recovered', () => {
    try { _mkSparkFail.clear(); } catch (e) {}
    setTimeout(() => { try { fillMkSparks(); } catch (e) {} }, 300);
    /* v749【详情页也挂恢复补拉】server.py 冷启动首轮失败 → 详情图显示「取数失败」；
     * 代理恢复的第一次成功广播此事件。此时若详情正开着且是分时模式并处于失败态，
     * 立即清失败并重拉（校验当前激活 key，防切换品种/关闭详情后串台）。 */
    try {
      const _dk = S.sheetKey;
      if (_dk && S.sheetMode === 'min' && chart && chart.render) {
        const failedNow = !!(chart._failEl && chart._failEl.parentNode);
        if (failedNow) {
          const _p = chart.render(_dk, 'min');
          if (_p && typeof _p.then === 'function') {
            _p.then(() => { if (S.sheetKey === _dk) { try { syncMinBar(); syncChartBar(); } catch (e) {} } })
              .catch(() => {});
          }
        }
      }
    } catch (e) {}
  });

  /* v759 P0v/P0y：补轮指数退避 + 入口节流 + 每轮绘制计数（根治 11.4 万次死循环） */
  let _sparkBackoffStep = 0;      // 退避档位 0..4
  let _sparkBackoffTimer = 0;
  let _sparkThrottleAt = 0;       // 入口 200ms 节流
  let _sparkRoundPaintBase = 0;   // 本轮开始时的 paint 计数（算本轮成功绘制数）
  function _scheduleSparkBackoff(ms) {
    try {
      if (_sparkBackoffTimer) { clearTimeout(_sparkBackoffTimer); _sparkBackoffTimer = 0; }
      _sparkBackoffTimer = setTimeout(() => { _sparkBackoffTimer = 0; try { fillMkSparks(); } catch (e) {} }, ms);
    } catch (e) {}
  }
  function fillMkSparks() {
    markTask('缩略图fillMkSparks');
    /* v759 P0y：入口 200ms 节流，合并高频重复调用（114030 → 最多 5 次/秒） */
    const _nowTh = Date.now();
    if (_nowTh - _sparkThrottleAt < 200) return;
    _sparkThrottleAt = _nowTh;
    _sparkStatInc('called');
    const body = $('#marketBody');
    if (!body || !w.API || !w.API.intraday) return;
    /* v758：开关关闭直接跳过（renderMarket 不再调，这里双保险 + 计数） */
    if (!mktSparkOn) { _sparkStatInc('sparkOff'); return; }
    /* v758：busy 死锁自愈——异常中断导致 busy 卡住超 30s 则强制解锁 */
    if (_mkSparkBusy) {
      if (Date.now() - _mkSparkBusyAt > 30000) { _mkSparkBusy = false; _mkSparkBusyAt = 0; }
      else { _sparkStatInc('skipBusy'); return; }
    }
    /* v749：第一次进入只做缓存秒开（loadMkSpark 内网络段被 _sparkNetReady 拦住），
     * 并把真正的网络补拉延后到 idle/500ms 再跑一轮。 */
    if (!_sparkNetScheduled) {
      _sparkNetScheduled = true;
      const _kickNet = () => { _sparkNetReady = true; try { fillMkSparks(); } catch (e) {} };
      try {
        if (w.requestIdleCallback) w.requestIdleCallback(() => _kickNet(), { timeout: 800 });
        else setTimeout(_kickNet, 500);
      } catch (e) { setTimeout(_kickNet, 500); }
    }
    const keys = [...body.querySelectorAll('.mk-sp-ph[data-mksp]')]
      .map(el => el.dataset.mksp).filter(Boolean);
    if (!keys.length) { _sparkStatInc('noPh'); return; }
    _mkSparkBusy = true;
    _mkSparkBusyAt = Date.now();
    _sparkRoundPaintBase = w.__mpSparkStat ? (w.__mpSparkStat.paint | 0) : 0;
    markPhase('thumb-queue');
    let i = 0;
    const next = () => {
      if (i >= keys.length) {
        _mkSparkBusy = false;
        _mkSparkBusyAt = 0;
        markPhase('thumb-done');
        /* v759 P0v：补轮改指数退避 + 连续失败熔断——不再 400ms 无限补轮。
         * 本轮成功绘制数 = 当前 paint - 本轮起始 paint。 */
        const hasPh = body.querySelector('.mk-sp-ph[data-mksp]');
        const painted = (w.__mpSparkStat ? (w.__mpSparkStat.paint | 0) : 0) - _sparkRoundPaintBase;
        if (hasPh && painted > 0) {
          /* 本轮有进展 → 重置退避，快速补一轮 */
          _sparkBackoffStep = 0;
          _scheduleSparkBackoff(400);
        } else if (hasPh && _sparkBackoffStep < 4) {
          /* 本轮零进展 → 退避递增（400ms→1.6s→6.4s→25s 封顶） */
          _sparkBackoffStep++;
          const delays = [400, 1600, 6400, 25000];
          _scheduleSparkBackoff(delays[Math.min(_sparkBackoffStep, 3)]);
        }
        /* _sparkBackoffStep 到 4 且仍零进展 → 停止自动补轮，交 12s 定时器 */
        return;
      }
      const k = keys[i++];
      Promise.resolve(loadMkSpark(k)).then(next, next);
    };
    /* v744：并发 8→4 且 rAF 每帧 2 个分批启动——削「thumb-done 瞬间批量重绘/批量取数」
     * 对 WebView158 GPU 管线的瞬时冲击（OPPO 闪退高度集中在队列跑完窗口）。 */
    const CONC = MP_SAFE ? 2 : 4;
    const cap = Math.min(CONC, keys.length);
    let launched = 0;
    const kick = () => {
      const n = Math.min(2, cap - launched);
      for (let j = 0; j < n; j++) { launched++; next(); }
      if (launched < cap) requestAnimationFrame(kick);
    };
    kick();
  }

  function renderMarket() {
    markTask('行情渲染renderMarket');
    try { ensureUsNightCaps(); } catch (e) { }
    const body = $('#marketBody');
    renderMktCats();
    body.classList.toggle('no-sp', !mktSparkOn);
    const keys = mktCatKeys().filter(k => U.get(k));
    $('#mktEdit').classList.toggle('on', S.marketEdit);
    $('#mktEdit').textContent = S.marketEdit ? '完成' : '编辑';
    const sBtn = $('#mktSess');
    if (sBtn) {
      sBtn.classList.toggle('on', S.sessFirst);
      sBtn.textContent = S.sessFirst ? '时段优先' : '固定顺序';
    }
    const spTog = $('#mktSpTog');
    if (spTog) {
      spTog.classList.toggle('on', mktSparkOn);
    }
    const chgBtn = $('#mktChg');
    if (chgBtn) {
      chgBtn.classList.toggle('on', S.marketSort !== 'fixed');
      chgBtn.textContent = S.marketSort === 'desc' ? '涨幅↓' : (S.marketSort === 'asc' ? '涨幅↑' : '按涨跌');
    }

    if (!keys.length) {
      const msg = mktCat === 'watch'
        ? '<b>自选里还没有品种</b><span>点顶部放大镜「添加品种」搜索并添加你想盯的股票、美债、期货等</span>'
        : '<b>行情列表是空的</b><span>点顶部放大镜「添加品种」把关注的品种加回来</span>';
      body.innerHTML = `<div class="empty">${msg}</div>`;
      return;
    }

    /* v199：「按涨跌」只影响每个分组卡片内部的行序（关闭→降序→升序循环），
     * 分组卡片的位置只由「时段优先」决定，两者互不干扰。没拿到价的排最后。 */
    const byPct = (dir) => (a, b) => {
      const qa = QuoteHub.get(a), qb = QuoteHub.get(b);
      const pa = qa && isFinite(qa.pct) ? qa.pct : null;
      const pb = qb && isFinite(qb.pct) ? qb.pct : null;
      if (pa == null && pb == null) return 0;
      if (pa == null) return 1;
      if (pb == null) return -1;
      return dir === 'desc' ? pb - pa : pa - pb;
    };

    if (mktCat !== 'all' && mktCat !== 'watch') {
      // v198：单市场标签平铺展示（该市场的指数 + 用户自选个股），
      // 不套「交易时段分组」的大标题，避免「金属」标签下冒出「原油·贵金属·工业金属」这种错标题
      const c = MK_CATS.find(x => x.k === mktCat);
      const sk = sessionKeyOf(keys[0]);
      const meta = sessionMeta(sk);
      const list = (S.marketSort === 'fixed')
        ? fixedSort(keys.slice())
        : keys.slice().sort(byPct(S.marketSort));
      body.innerHTML = `<section class="mkg">
        <div class="mkg-h">
          <i style="background:${meta.color}"></i><b>${esc(c ? c.n : mktCat)}</b><span>${list.length}</span>
        </div>
        ${marketRows(list)}
      </section>`;
    } else {
      // v146：按「交易时段」归组（指数在前、个股在后）；v199：组内行序可被「按涨跌」切降/升
      const sessGroups = {};
      keys.forEach(k => {
        const sk = sessionKeyOf(k);
        (sessGroups[sk] = sessGroups[sk] || []).push(k);
      });
      const order = sessionOrder().filter(sk => sessGroups[sk]);
      const _hint = orderHint() || (S.marketEdit ? '按住 ☰ 拖动排序 · × 移除' : '');
      body.innerHTML = `${_hint ? `<div class="mkt-hint">${esc(_hint)}</div>` : ''}`
        + order.map(sk => {
        const meta = sessionMeta(sk);
        const list = (S.marketSort === 'fixed')
          ? fixedSort(sessGroups[sk])
          : sessGroups[sk].slice().sort(byPct(S.marketSort));
        const st = sessionOf(list[0]);
        return `<section class="mkg">
          <div class="mkg-h">
            <i style="background:${meta.color}"></i><b>${esc(meta.full || meta.label)}</b>
            <span>${list.length}</span>
            <em class="mkg-s ${st.open ? 'open' : ''}">${esc(st.label)}</em>
          </div>
          ${marketRows(list)}
        </section>`;
      }).join('');
    }
    QuoteHub.refresh(keys);
    /* v763：行情 DOM 重建后立即重建索引缓存，paintQuote 后续直接取节点 */
    try { _buildQuoteIdx(); } catch (eIdx) {}
    refreshAlt(keys);
    refreshExt(keys);
    /* v758：fillMkSparks 用 try/catch 保证执行——前置 renderMktCats/市场行组装异常
     * 不阻断缩略图秒画（此前曾出现 spark 全 0 = fillMkSparks 未达）。 */
    try { if (mktSparkOn) fillMkSparks(); } catch (eFill) { /* 缩略图绘制异常不阻断行情列表 */ }
  }

  /* 非交易时段的替代价：
   *   · 加密 → 链上 DEX 池子价（看 CEX-DEX 基差）
   *   · 商品 / 股指 / 个股 → 链上 RWA 永续（7×24，即用户说的「暗盘价」）
   *   · 美股个别标的还有服务端延展时段兜底（file:// 下自动跳过）
   *
   * 用户口径：「原油周末要标出暗盘价格，其他商品如果有暗盘或者链上
   * 价格同理，包括我后续自己添加的个股」。所以只要资产配了 hl 字段，
   * 一旦该品种不在交易时段，就补一条链上价。 */
  let altBusy = false;
  async function refreshAlt(keys) {
    markTask('链上价refreshAlt');
    if (altBusy) return;
    altBusy = true;
    try {
      for (const k of keys) {
        const a = U.get(k);
        if (!a) continue;
        const q = QuoteHub.get(k);

        // 加密本身就是 7×24，链上只用来比基差
        if (a.grp === 'crypto' && a.dex) {
          try {
            const prev = S.alt[k];
            if (prev && Date.now() - prev.at < 90000) continue;
            const dx = await w.API.dexQuote(k);
            const spread = q && q.price ? (dx.price - q.price) / q.price * 100 : null;
            S.alt[k] = { kind: 'dex', price: dx.price, spread, at: Date.now() };
            patchAlt(k);
          } catch (e) {}
          continue;
        }

        const closed = !sessionOf(k).open;
        if (!closed) {
          // 开市中还留着上次的暗盘价会让人误读，直接撤掉
          if (S.alt[k] && S.alt[k].kind !== 'dex') { delete S.alt[k]; patchAlt(k); }
          continue;
        }

        // ① 暗盘：Hyperliquid RWA 永续（7×24 成交，休市时仍在走）
        //    美股个股即使没配 hl 也试一次 —— 用户自己加的票在链上多为同名挂牌
        //    v64：韩股/日股/台股按「同公司海外挂牌」（SKHX / TSM / SMSN …）取参考价
        let gotHl = false;
        if (a.hl || a.grp === 'usstock' || (w.UNIVERSE.adrOf && w.UNIVERSE.adrOf(k))) {
          try {
            const prev = S.alt[k];
            if (prev && prev.kind === 'hl' && Date.now() - prev.at < 50000) {
              gotHl = true;
            } else {
              const hp = await w.API.hlQuote(k);
              if (hp) {
                /* 基差只有在计价单位一致时才有意义：
                 * A股/韩股/日股/港股链上是美元计价的等价物，
                 * 直接相减会得出「-87%」这种荒谬数字，只报价格不算基差。
                 * v64：跨市场 ADR/GDR（SKHX / TSM / SMSN…）同样不算基差 ——
                 * 币种不同，换算比例也可能不是 1:1（TSM 是 1 ADS = 5 股）。 */
                const sameUnit = !/^(元|韩元|日元|HKD|港元|新台币)$/.test(a.unit || '');
                let spread = (sameUnit && !hp.adr && q && q.price)
                  ? (hp.price - q.price) / q.price * 100 : null;
                /* 基差兜底：真基差不可能有两位数。一旦超过 8%，说明
                 * 链上那个标的和主报价根本不是同一个东西（或者计价单位
                 * 不同），此时只报价格、不报基差，免得给出「-95%」这种
                 * 一眼假的数。 */
                if (spread != null && Math.abs(spread) > 8) spread = null;
                /* v528：chg24h = 暗盘相对自身24h前的涨跌（市场判断涨跌的标准口径）；
                 * spread = 相对主板的基差（辅助，隐藏到 title 可点看）。 */
                S.alt[k] = { kind: 'hl', price: hp.price, spread, at: Date.now(), sym: hp.sym,
                             adr: hp.adr || null, chg24h: hp.chg24h, vol24h: hp.vol24h, fxNote: hp.fxNote || '' };
                patchAlt(k);
                gotHl = true;
              }
            }
          } catch (e) {}
        }

        // ② 链上：DexScreener DEX 现货池（和暗盘是两回事，各存一格，互不覆盖）
        /* v150 用户口径：「如果同时有暗盘和链上两个价格，要分别显示」。
         * 实测美股个股在链上有真实同名 RWA 池（MU 691.91 / SKHY 129.06，流动性 80 万美元级），
         * 韩股/台股没有整齐对应关系，dexQuote 内部会直接拒绝，不会伪造一条。 */
        try {
          const prevD = S.dexAlt[k];
          if (!(prevD && Date.now() - prevD.at < 90000)) {
            const dx = await w.API.dexQuote(k);
            /* 搜到的若是同名小币（与正股偏离 >50%），宁可不显示，也别把错价摆上来 */
            const off = (dx && dx.price && q && q.price) ? Math.abs(dx.price - q.price) / q.price : 0;
            if (dx && dx.price && off <= 0.5) {
              let sp = q && q.price ? (dx.price - q.price) / q.price * 100 : null;
              if (sp != null && Math.abs(sp) > 8) sp = null;
              S.dexAlt[k] = { kind: 'dex', price: dx.price, spread: sp, pair: dx.pair,
                              chg24h: dx.chg24h, fxNote: dx.fxNote || '', at: Date.now() };
            }
          }
        } catch (e) {}

        // ③-b 日股 夜間PTS（Japannext J-Market，17:00–次日 06:00 JST）。
        /* 放在最后并且**不 await**：那一页有 300KB HTML，逐个串行会把这个循环拖到十几秒，
         * 后面的品种（韩股/台股的暗盘）根本轮不到 —— 实测就是「有的行有、有的行没有」。
         * 所以 fire-and-forget，回来再单独塞进那一行。 */
        if (a.grp === 'jpstock') {
          const prevP = S.pts[k];
          if (!(prevP && Date.now() - prevP.at < 55000)) {
            w.API.jpPtsQuote(k).then(pj => {
              if (!pj) return;
              S.pts[k] = pj;
              patchPts(k);
              if (S.sheetKey === k) { try { renderExtHead(k); } catch (e) {} }
            }).catch(() => {});
          }
        }

        // ③ 服务端延展时段兜底（暗盘取不到时，行情页至少还有一行替代价）
        if (!gotHl && a.extSym && !S.alt[k]) {
          try {
            const ex = await w.API.extQuote(k);
            if (ex) {
              S.alt[k] = { kind: 'ext', price: ex.price, spread: null, at: Date.now() };
              patchAlt(k);
            }
          } catch (e) {}
        }
      }
    } finally { altBusy = false; }
  }

  function altLabel(alt, k) {
    if (!alt) return '';
    const a = U.get(k);
    const sameUnit = !/^(元|韩元|日元|HKD|港元|新台币)$/.test((a && a.unit) || '');
    /* v528：主显示改为「相对自身24h涨跌」（市场标准口径），基差移到 title 可点看。
     * 无 chg24h 时回退基差，避免空白。 */
    const pctTxt = (v) => (v == null) ? '' : ' ' + (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
    /* v535：列表行低流动性提示（短标记，完整说明在详情页） */
    const thinTxt = (vol) => (vol != null && vol > 0 && vol < 100000) ? ' ·薄' : '';
    if (alt.kind === 'dex') {
      /* v813：拿到收盘锚点价 → 显示「较收盘」（自最近一次美股常规收盘起的累计涨跌）；
       * 未拿到（新池子/无 OHLCV/限流）→ 平滑回退 24h。 */
      if (alt.sinceClose != null) return '链上 ' + U.fmt(k, alt.price) + ' 较收盘' + pctTxt(alt.sinceClose);
      return '链上 ' + U.fmt(k, alt.price)
        + (alt.chg24h != null ? ' 24h' + pctTxt(alt.chg24h) : pctTxt(alt.spread));
    }
    if (alt.kind === 'hl') {
      /* v64：跨市场 ADR/GDR 参考价（SKHX / TSM / SMSN…）币种不同、
       * 可能有换算比例，绝不能让人误读成本地价格。 */
      const _scTxt = (alt.sinceClose != null) ? ' 较收盘' + pctTxt(alt.sinceClose)
        : (alt.chg24h != null ? ' 24h' + pctTxt(alt.chg24h) : '');
      if (alt.adr) {
        return '暗盘 ' + alt.adr.label + '(' + alt.sym + ') $' + alt.price.toFixed(2)
          + _scTxt + thinTxt(alt.vol24h);
      }
      return '暗盘 ' + (sameUnit ? U.fmt(k, alt.price) : alt.price.toFixed(2))
        + (_scTxt || pctTxt(alt.spread)) + thinTxt(alt.vol24h);
    }
    if (alt.kind === 'pts') {
      return '夜盤PTS ' + U.fmt(k, alt.price)
        + (alt.pct != null ? ' ' + (alt.pct >= 0 ? '+' : '') + alt.pct.toFixed(2) + '%' : '');
    }
    return '延展 ' + U.fmt(k, alt.price);
  }

  /* 日股「夜盤PTS」那一行的就地更新（与 patchAlt 同一套做法） */
  function patchPts(k) {
    const p = S.pts[k];
    const row = d.querySelector(`.mk-row[data-k="${cssq(k)}"] .mk-l`);
    if (!row) return;
    let el = row.querySelector('.mk-pts');
    if (!p) { if (el) el.remove(); return; }
    if (!el) {
      el = d.createElement('span');
      el.className = 'mk-alt mk-pts';
      el.title = 'Japannext J-Market 的夜间 PTS 成交（17:00–次日 06:00 JST），涨跌幅相对东证收盘。该市场没有美股式盘前盘后，这是唯一的连续夜盘。';
      row.appendChild(el);
    }
    el.textContent = altLabel({ kind: 'pts', price: p.price, pct: p.pct }, k);
  }

  function patchAlt(k) {
    const alt = S.alt[k];
    const row = d.querySelector(`.mk-row[data-k="${cssq(k)}"] .mk-l`);
    if (!row) return;
    // 只认「暗盘」那一行；盘前/盘后行（.mk-ext）是独立的一条，两者并存，不互相删除（v146）
    let el = row.querySelector('.mk-alt:not(.mk-ext)');
    if (!alt) { if (el) el.remove(); return; }
    if (!el) { el = d.createElement('span'); el.className = 'mk-alt'; row.appendChild(el); }
    el.textContent = altLabel(alt, k);
    el.title = alt.kind === 'hl'
      ? '链上 RWA 永续合约报价（7×24 交易），主市场休市时仍在成交，可用来判断开盘缺口方向'
      : alt.kind === 'dex'
        ? '链上 DEX 池子实时成交价，与中心化交易所报价的差额'
        : '延展时段报价';
  }

  /* ---------------- 盘前 / 盘后涨跌幅 ----------------
   * 用户口径：「行情页可以像暗盘那样写上盘前/盘后涨跌幅多少」。
   *
   * 为什么要单独一块：东财那套批量报价只有常规时段，盘前/盘后时它给的是
   * 上一交易日收盘价和那一天的涨跌。用户看到「盘前」标签却配着昨天的百分比，
   * 等于这一栏是假的。这里改用 CNBC 延展时段报价（API.extQuotes），
   * 只在真有盘前/盘后成交时才显示，取不到就不显示（不猜、不补零）。
   */
  function extLabel(ext, k) {
    if (!ext || !ext.phase) return '';
    /* v616/v680：隔夜价对外 phase 仍是 pre，靠 night 标记写文案；v792 统一叫「夜盘」 */
    const t = ext.night ? '夜盘' : (ext.phase === 'pre' ? '盘前' : '盘后');
    const px = ext.price != null ? ' ' + U.fmt(k, ext.price) : '';
    const pc = ext.pct != null ? ' · ' + (ext.pct >= 0 ? '+' : '') + ext.pct.toFixed(2) + '%' : '';
    /* v794：清算窗口/休市回看的最近延展价带时间标注，不误导为实时 */
    let staleTxt = '';
    if (ext.stale === true) staleTxt = ' · 上一场';
    else if (ext.staleMin != null && ext.staleMin > 30) {
      staleTxt = ext.staleMin >= 60
        ? ' · ' + Math.round(ext.staleMin / 60) + '小时前'
        : ' · ' + ext.staleMin + '分钟前';
    }
    return t + px + pc + staleTxt;
  }

  let extBusy = false;
  async function refreshExt(keys) {
    markTask('延展价refreshExt');
    if (extBusy || !w.API || typeof w.API.extQuotes !== 'function') return;
    const us = (keys || []).filter(k => {
      const a = U.get(k);
      // v146：美股 + 韩股 + 台股 都有盘前盘后（韩股/台股走 TradingView），
      // 不再只认美股。加密没有延展时段，直接跳过。
      if (!a || a.grp === 'crypto') return false;
      if (['usstock', 'us', 'krstock', 'twstock'].indexOf(a.grp) < 0) return false;
      /* 常规时段不取：此刻大号价格就是实时成交，再挂一条「盘后」只会打架；
       * 而且数据源在开盘初期可能还留着上一场盘后的旧记录。 */
      const st = w.Session && w.Session.state ? w.Session.state(k) : null;
      return !(st && st.phase === 'regular');
    });
    if (!us.length) return;
    extBusy = true;
    try {
      const map = await w.API.extQuotes(us);
      /* v763：计时移到 await 之后——严格只测同步处理段，绝不把网络等待算进 extMax */
      const _extT0 = (w.performance && performance.now) ? performance.now() : Date.now();
      /* v762【降载】结果处理 + patchExt 改 rAF 分片（每帧 10 品种），
       * 削同步 DOM 更新尖峰（真机曾 10.5s 阻塞）。 */
      let _ei = 0;
      const _applyChunk = () => {
        const _end = Math.min(_ei + 10, us.length);
        for (; _ei < _end; _ei++) {
          const k = us[_ei];
          const rec = map[k] || null;
          if (!rec) {
            if (S.ext[k]) { delete S.ext[k]; patchExt(k); }
            continue;
          }
          S.ext[k] = rec;
          patchExt(k);
        }
        if (_ei < us.length) {
          if (w.requestAnimationFrame) w.requestAnimationFrame(_applyChunk);
          else setTimeout(_applyChunk, 16);
        } else {
          extBusy = false;
        }
      };
      _applyChunk();
      /* v763：记录首片同步处理耗时（await 后到第一片 10 品种处理完） */
      try {
        const _ms = Math.round(((w.performance && performance.now) ? performance.now() : Date.now()) - _extT0);
        if (_ms > (w.__mpExtMaxMs || 0)) w.__mpExtMaxMs = _ms;
      } catch (eExtMs) {}
    } catch (e) { extBusy = false; }
  }

  /* v318 用户口径：头部不再单独显示盘前/盘后价格块 —— 它取 CNBC 延展报价、
   * 而图例「盘前 ±x%」取分钟线尾点，两套数据不同步就出现「两个盘前数值打架」。
   * 现在图例是唯一显示位（图尾活线每 8 秒取同一条 CNBC 报价续尾，天然一致）。
   * 这里只保留 v255 的头部会话标签同步（已收盘 → 盘前/盘后）。 */
  function renderExtHead(key) {
    const host = $('#shHeadExt');
    if (host) { host.hidden = true; host.innerHTML = ''; }
    const ex = S.ext[key];
    if (!ex || !ex.phase) return;
    const sessEl = document.querySelector('#sheet .sh-sess');
    if (sessEl && sessEl.textContent === '已收盘') {
      sessEl.textContent = ex.night ? '夜盘' : (ex.phase === 'pre' ? '盘前' : '盘后');
      sessEl.classList.add('open');
    }
  }

  /* 行内就地更新，不整页重绘（价格每 60 秒刷一次，重绘会把滚动位置带跑） */
  function patchExt(k) {
    const ext = S.ext[k];
    const row = d.querySelector(`.mk-row[data-k="${cssq(k)}"] .mk-l`);
    if (!row) return;
    let el = row.querySelector('.mk-ext');
    if (!ext || !ext.phase) { if (el) el.remove(); return; }
    if (!el) {
      el = d.createElement('span');
      el.className = 'mk-alt mk-ext';
      row.appendChild(el);
    }
    el.title = '美股盘前 04:00–09:30 ET / 盘后 16:00–20:00 ET / 夜盘 21:00–次日04:00 ET（纳斯达克 23/5 隔夜）的成交价与相对最近常规收盘的涨跌幅（CNBC 分段同源）。清算窗口/休市回看显示最近一场延展价并标注时间。上面那个大数字仍是最近一次常规收盘价。';
    el.textContent = extLabel(ext, k);
    /* v794：就地同步时段角标——延展价补上时，行的「休市/隔夜」角标可能还是整行
     * 重绘时的旧状态（S.session 30s 分片清缓存最坏 90s 延迟），出现「休市角标 +
     * 夜盘价」同屏打架（12-18 图3 实锤）。用 Session.state 现值就地改写。 */
    try {
      const stEl = row.querySelector('.mk-st');
      const sessN = (w.Session && w.Session.state) ? w.Session.state(k) : null;
      if (stEl && sessN && sessN.label) {
        if (stEl.textContent !== sessN.label) stEl.textContent = sessN.label;
        const clsN = sessN.open ? 'open' : (sessN.phase || 'closed');
        if (stEl.className !== ('mk-st ' + clsN)) stEl.className = 'mk-st ' + clsN;
      }
    } catch (eSt) { }
    /* 有延展成交时，「收盘价」这个灰标记会误导（价格其实是昨收），撤掉。
     * 暗盘那行保留 —— 盘前/盘后与暗盘/链上并存展示（v146），不再互相覆盖。 */
    const closedTag = row.querySelector('u');
    if (closedTag && closedTag.textContent === '收盘价') closedTag.remove();
  }

  /* ---------------- 中文名首字母搜索（v150） ----------------
   * 用户报：「添加自定义个股时输入中际旭创的首字母 zjxc 无结果」。
   * 原来只有 code / name / short 的字面包含匹配，中文名自然搜不到拼音。
   * 这里用一张离线生成的「汉字 → 首字母」表（pypinyin 对 GB2312 全字集生成），
   * 只对中文名做映射，英文/代码仍走原有的大小写不敏感比较，
   * 避免输入 mu 时把一堆拼音首字母含 M 的中文名也带出来。 */
  const PY_INIT_SRC = 'A俺傲凹哀哎唉啊嗄嗌嗳嗷坳埃埯奥媪嫒安岙岸庵廒懊拗按挨捱揞敖昂暗暧案桉氨澳熬爱犴獒瑷癌皑盎矮砹碍翱聱肮胺艾蔼螯袄谙遨鏊鏖铵锕锿阿隘霭鞍骜鳌鹌黯|B不丙亳伯伴佰便保俾倍傍傧八兵冫冰别剥办勃勹包匕北匾半卑博卜卞卟变叭吡吧呗哔哺啵嘣坂坌坝埠堡壁备奔妣婊婢嬖孛孢宝宾岜崩巴币布帛帮并庇庳弁弊弼彪彬彼必忭怖悖悲惫愎憋扁扒扮扳把报抱拌拔拜拨捌捕捭掰搏搬摆摈摒播擘敝斌斑晡暴本杓杯板柄柏标梆棒榜槟檗步殡比毕毖毙汴波泵浜渤滗滨濒濞灞灬炳焙煲煸爆爸版狈狴玢玻班璧瓣瓿甏甭畀畚疤病痹瘢瘪瘭癍白百砭碑碚碥碧磅礴禀秉秕稗窆笆笔笨笾筚箅箔篦簸簿粑绊绑绷缏编缤罢耙背胞脖膀膊膑膘臂舨般舭舶芭苄苞苯茇荜荸菝菠萆葆蒡蓓蓖蔽薄薜蚌蝙补表被裨裱褊褒褓褙襞谤豳豹贝败贬贲趵跋跛跸踣蹦蹩辈辨辩辫边迸逋逼遍避邦邴邶部鄙醭鐾钚钡钣钯钵钸钹铂铋锛镑镔镖镳闭阪陂陛雹霸靶鞭鞴颁飑飙飚饱饼饽驳骠髀髌髟鬓魃鲅鲍鳊鳔鳖鸨鹁鹎鼻龅|C丑丛丞串乘亍产仇从仓传伥伧伺侈侧侪促俦倡偿储催傺充冁册冲凑出刍创初刺匆厂厕厝厨参叉叱吃吵吹呈呲哧唇唱啐啜啻喘嗔嗤嘈嘬嘲噌嚓囱场坻坼垂城埕塍墀处姹娼婵媸嫦存孱宠宸察寸尘尝尺层屮岑岔崇崔嵯巛川巢差帱常幢床廛弛彩彳彻徂徜忏忖忡忱怅怆怊怵恻悴惆惝惨惩惭愁慈憧憷成戳才扯承抄抻抽拆持挫捶掣措掺插揣搀搋搐搓搽摧撑撤撮撺操擦敕敞斥昌春昶晁晟晨曹曾朝杈材村杵枞枨查柴柽棰椎椽椿楚楮榇榱槌槎槽樗橙橱檫次此殂残毳氅氚汆汊池沉沧测涔淙淬淳滁漕潮潺澄澈澶灿炊炒炽焯爨猖猜猝猹琛琮璀璁璨瓷畅畜畴疮疵痤痴瘁瘛瘥瘳皴眵睬瞅瞠矗矬砗础碜碴磁磋礤祠禅秤称程稠穿窗窜笞策筹篡篪簇粗粲粹糍糙纯绌绰绸缠羼翅翠耖耻聪肠脆脞腠膪臣臭舂舛舡舱船艚艟艹苁苌苍茈茌茨茬茶茺草莼菖菜萃葱蒇蔟蔡藏虫虿蚕蚩蛏蜍蝉蝽螬螭蟾蠢衩衬裁裎褚褫觇触词诚诧谄谌谗谶豺财赐赤趁超踌踔踟踩踹蹉蹙蹭蹰蹴蹿躇躔车辍辏辞辰辶迟逞遄郴酢酬酲醇醋采钏钗钞铖铲铳锄锉错锤锸镡镩镲闯阊阐陈除陲雌雏雠颤餐饬馇馋驰骋骖骢骣鬯魑鲳鸱鹑鹚鹾黜黪齿龀龊|D丁东丢丹仃代佃但低侗倒傣儋兑党兜典冬冻凋凳凼刀刁刂到剁动单叠叨叮叼吊吨呆呔咄咚哆哒哚啖啶喋嗒嗲嘀嘟噔囤地坫垌垛垤垫埭堆堕堞堤堵墩多大夺奠妒妲娣嫡宕定对导岛岱岽峒嶝巅帝带底店度弟弹当待得德忉怛怠怼恫悼惦惮惰憝懂戥戴打抖抵担挡捣掂掇掉掸揲搭敌敦斗断旦朵杜柁柢栋档棣椟椴歹殆殚段殿毒氐氘氡氮沌沓洞涤淀淡渎渡滇滴澹灯炖点焘煅爹牍牒犊狄独玎玳玷瓞甙电甸疔疸痘瘅瘩癜癫登的盗盯盹盾眈睇督睹瞪短砀砘砥硐碇碉碓碘碟碡碲磴礅祷稻窦端笃笛笪第等答箪篼簖簟簦籴纛绐缍缎缔羝翟耋耵耷耽聃肚胆胨胴腚舵芏荡荻菪萏董蒂蔸蚪蛋蝶蠹袋裆裰褡觌订诋诞读调谍谛谠豆貂贷赌赕趸跌跺踮踱蹀蹈蹬蹲躲达迨迪迭递逗逮遁道邓邸郸都酊钉钓钝钿铎铛铞铤铥铫锝锭锻镀镝镦镫队阽陡雕靛靼鞑顶顿颠骀骶髑鲷鲽鸫黛黩鼎|E二佴俄儿厄呃噩垩娥婀尔屙峨恩恶愕扼摁洱珥而耳腭苊莪萼蒽蛾讹诶谔贰轭迩遏鄂铒锇锷阏颚额饵饿鲕鳄鸸鹅鹗|F丰乏付份仿伏伐佛俘俯俸偾傅冯凡凤凫分副匐匚匪反发吠否吩呋咐唪啡坊坟垡复夫奉奋妃妇妨孚孵富封峰帆幅幞幡府废弗忿怫悱愤房扉扶抚拂拊放敷斐斧方服枋枫桴梵棼榧樊氛氟汾沣沸法泛浮涪淝滏瀵烦烽焚燔父犯狒珐甫畈番疯痱矾砜砝砩祓福稃符筏篚粉粪繁纷纺绂绋绯缚缝缶罘罚翡翻肤肥肪肺腐腑腓腹舫艴芙芬芳芾苻范茯莩菔菲葑蕃藩蘩蚨蜂蜉蜚蝠蝮袱覆讣讽访诽负贩费赋赙赴趺跗蹯辅辐返逢邡郛酆酚釜钒钫锋镄阀阜阝防附霏非风飞饭馥驸鲂鲋鲱鲼鳆麸黻黼鼢|G丐丨个乖亘仡估伽佝供倌傀光公共关冈冠刚刮刽刿剐割功勾匦卦古各告呙呱呷咕咣咯哏哥哽哿嗝嘎嘏噶固国圪圭坩垓垢埂埚塥够妫姑媾孤宄官宫寡尕尜尬尴岗岣崞崮工巩帼干广庋庚廾弓彀归怪恭惯感戆戈戤拐拱挂掴掼搁搞搿擀改攻故敢旮旰晷更杆杠杲构果枸柑柜栝根格桂桄桧梏梗棍棺椁概槁槔橄歌毂汞汩沟沽泔涫淦港溉滚澉灌炔牯牿犷狗猓珙瑰瓜甘疙疳痼癸皈皋盖盥睾瞽矸硅硌磙秆稿竿笱筻箍管篙篝簋糕纥纲绀给绠绲缑缟缸罐罟罡羔羹耕耿聒肛肝股肱胍胱胳膈膏臌舸艮苟苷茛莞菇菰葛藁虢虼蚣蛄蛊蜾蝈衮袼裹褂观规觏觚觥诂诖诟诡该诰谷贡购贯贵赅赓赣赶跟跪躬轨轱辊辜过逛遘郜郭酐酤钆钙钢钩钴铬锅锆锢镉镐闺阁陔隔雇革鞲顾馆馘骨骼高鬲鬼鲑鲠鲧鲴鳏鳜鸪鸹鸽鹄鹘鹳鼓龚龟|H乎互亥亨伙会何侯候冱凰函划劐劾化卉华厚号合后含吼呵呼和咴哄哈哕哗哼唤唬唿喉喊喙喝嗥嗨嗬嘿嚆嚎嚯回囫圜坏堠壑壕壶夥夯奂好婚孩宏宦害寒寰岵幌幻弘弧彗很徊後徨徽忽怀怙恍恒恚恢恨悍悔患惑惚惠惶慌慧憨憾或户戽扈护挥捍换撖撼擐攉斛旱昊昏晃晖晗晦曷杭核桁桓桦槐槲横欢毁毫氦汇汉汗沆沪河泓洄洪洹活浍浑浒浣浩海涣涵涸淮混湖湟溷滑滹漶潢濠瀚灏火灰烀烘烩焊焓焕煌煳狐狠猢猴猾獾环珩珲琥瑚璜瓠画痕痪瘊癀皇皓盍盒砉磺祜祸禾秽笏篁篌簧糇糊红绗绘缋缓缳罕翮翰耗耠肓胡胲航花茴荒荟荤荭荷获菏菡萑葫蒿蕙蕻薅薨藿蘅虍虎虹虺蚝蚵蚶蛔蛤蝗蝴蟥蟪蠖衡褐觳訇讧讳诃诙话诨诲谎豁豢豪貉货贺贿赫踝轰轷辉还逅逭遑邗邯郇郝酣醐醢钬铧铪锪锾镬闳阂阍阖阚隍隳霍韩顸颃颌颔颢馄骅骇骸骺鬟魂鲎鲩鳇鸿鹕鹤鹱麾黄黉黑鼾|J丌举久九乩井亟交京仅今介件价伎佳佶佼侥俊俭俱倔借倦倨假偈健僦僬僭僵儆兢具兼冀冂军决净减几击刭剂剑剞剧剪剿劂加劫劲匠卩即卷卺厥厩及句叫叽吉君咀咎咭哜唧啾喈嗟嘉噍噘噤噱嚼囝圾均坚基堇境墼夹奖奸妓妗姐姜姣姬娇娟婕婧嫁嫉孑孓季家寂寄将尖就尽局居届屐屦岌岬峤峻崛嵇嵴巨己巾廑建弪彐径徼忌急恝悸惊惧憬戋戒戛戟戢截戬扃技抉拒拘拣拮挢挤捃捐捡据捷掎掘接掬揪揭搅搛撅攫救教敫敬斤旌既旧晋景晶暨机杰极枧架枷柩柬桀桊桔桕桨桷检棘椐椒楗楫榉榘槿橘橛歼殛毽江汲沮泾洁洎洚津浃浆浇济浚浸涓涧渐湔湫溅激灸炅炬炯烬焦煎爝爵牮犄犋犍犟狙狡狷獍獗玑玖珈珏琚瑾甲界畸畿疆疖疚疥疽疾痂痉瘕瘠皆皎皲监眷睑睛睫矍矜矩矫矶硷碣碱礁礓祭禁积秸稷稼稽究窖窘窭竞竟竣竭笄笈笕笳笺筋简箕箭籍粳精糨紧纠级纪经结绛绝绞绢继绩缄缉缙缣缰缴羁羯翦耩聚肌肩肼胛胫胶脊脚腈腱臼舅舰艰艽节芥芨芰苣苴茄茎茧茭茳荆荐荚荠荩莒菁菅菊菌菹葭蒋蒹蒺蓟蕉蕨蕺藉虮蚧蛟蛱蠲街衿袈袷裥裾襟见觉觊觐角觖解謇警计讥讦记讲讵诀诘诫谏谨谫谲豇贱贾赆赍赳趄趼跏距跤践跻跽踞踺踽蹇蹶轿较辑近进迥迦迳迹遽郊郏郡鄄酒酱酵醮醵金鉴钅钜钧钾铗铰锏锔锦锩键锯镌镓镜镢间阄阱阶际降隽集雎霁靓靖静靳鞠鞫鞯韭颈颉颊飓饥饯饺馑驹驾骄骏骥骱髻鬏鲒鲚鲛鲣鲫鲸鸠鸡鹃鹣鹪鹫麂麇齑龃|K亏亢伉佧侃侉侩倥克况凯刊刳刻剀勘匡匮卡口叩可吭咔咖咳哐哙哭啃喀喟喹喾嗑困圹坎坑块坤坷垦垮垲堀堪壳夔夸夼奎孔客宽寇尻岢岿崆库康廓开快忾恐恪恳恺悃悝愦愧慨慷戡扛扣扩抗抠括拷挎捆控揆揩旷昆暌枯柯栲框棵楷槛款氪渴溃溘炕烤犒狂狯珂琨疴盔看眍眶睽瞌瞰矿砍磕科稞空窟窠窥筐筘筷箜篑糠纩绔缂考聩肯胩胯脍芤苛苦莰葵蒈蒉蒯蔻蛞蝌蝰裉裤诓诳课贶跨跬轲逵邝郐酷醌钪钶铐铠铿锎锞锟锴闶阃阔隗靠颏颗馈馗骒骷髁髋髡魁鲲龈龛|L两临丽乐乱了亮仂仑令伦伶佬例侣俐俚俩俪倮偻傈僚儡六兰冷冽凉凌凛列刘利剌力劣励劳勒卢卤卵历厉厘另叻吏吕吝呖呤咙咧哩唠唳啉啦啷喇喱喽嘞嘹噜囵囹坜垃垄垅垆垒埒塄墚奁姥娄娈娌婪嫘嫠孪寥寮尥屡履岚岭峦崂崃嵝嶙帘庐廉廊廖廪录律徕怜恋愣懒懔戮戾抡拉拎拢拦挛捋捞捩掠掳揽搂摞撂撩撸擂敛斓料旅旒旯晾朗李来林枥柃柳栊栌栎栏栗栳栾梁梨棂棱椋椤楝楞楼榄榈榔榴橹檑檩殓氇氯沥沦泐泠泪泷泸泺洌洛流浏浪涝涞涟淋渌溜溧滤滥滦漉漏漓漤漯潋潞潦澜澧濂濑灵炉炼烂烈烙熘燎牢犁狸狼猁猎猡獠率玲珑珞琅理琉琏琳璃璐瓴留略疗疠疬痢痨瘌瘘瘤瘰癃癞睐瞵砬砺砻砾硫碌磊磷礼禄离稂稆窿立笠笼箩篓篥篮篱簏籁类粒粝粮粱粼累纶练络绫绺绿缆缕缡缧缭罗罱罹羚羸翎老耒耢耧聆聊聋联肋胧胪脔脶脸腊膂膦臁舻良芦苈苓茏荔荦莅莉莨莱莲菱萝落蒌蒗蓝蓠蓼蔹蔺蕾藜虏虑蛉蛎蜊蜡蝼螂螺蠃蠊蠡裂裢裣裸褛褴览詈论诔谅谰赁赂赉赖趔跞路踉躏躐轮轳轹辂辆辘辚辣辽连逦逯逻遛遴邋邻郎郦酃酪酹醪醴里量銮鎏钌铃铑铝铹铼链锂锊锍锒锣镂镏镙镣镥镧镭镰闾阆阑陆陇陋陵隆隶雒雳零雷霖露颅领馏驴骆骊骝骡髅鬣魉鲁鲈鲡鲢鲤鲮鳓鳞鳢鸬鸾鹂鹨鹩鹭鹿麓麟黎黧龄龙|M么乜买亩仫们侔免冒冕冖冥劢勉勐募卖卯名吗命咩咪哞唛喵嘛嘧坶埋墁墓墨妈妙妹姆娩媒媚嫫嬷孟宀宓密寐寞岷峁嵋帽幂幔幕庙弥弭忙悯愍慕慢懋懑懵扪抹抿拇描摩摸摹敉敏旄明昧昴暝暮曼朦木末杩杪枚某梅梦棉楣模檬殁母每毛毪民氓汨沐沔没沫泌泖泯浼淼渑渺湄湎溟满漠漫漭灭焖煤熳牟牡牦牧犸猕猛猫猸玛玫珉瑁甍瘼皿盟目盲眄眇眉眠眯眸睦瞀瞄瞑瞒瞢矛码硭磨礞祢秒秘秣穆篾米糜糸縻绵缅缈缗缦缪美耄耱脉脒腼膜艋艨芈芒苗苜苠茂茅茆茉茗茫荬莓莫莽萌蒙蓦蔑蔓藐蘑蘼虻蚂蛑蛮蜜蜢蝥螟螨蟆蟊蟒蠓蠛袂袤觅谋谜谟谧谩谬貊貌貘贸迈迷邈邙酩酶醚鍪钔钼铆铭锚锰镁镅镆镘门闵闷闽陌霉霾靡面鞔颟馍馒马骂髦魅魔鳗鳘鸣鹋鹛麋麦麻麽默黾|N乃伲佞你侬倪傩内农凝努匿南呐呢呶咛哝哪啮喃喏嗫嗯囊囔囡坭垴埝奈女奴奶妞妮娘娜嫩嬲孥孬孽宁尼尿年廿弄弩念忸怒怩恁恧恼您懦扭拈拟拧拿挠挪捏捺捻搦撵攮旎昵暖曩柠柰楠氖泞泥浓涅淖溺牛狃狞猊猱瑙甯男疒疟睨硇碾糯纳纽耐耨聂聍肭胬能脑脓脲腩腻臬艿茑萘蔫蘖虐蛲蝻衄衲袅讷诺赧蹑辇辗逆那酿钕钠钮铌铙锘镊镍镎闹陧难霓颞馁馕驽鲇鲵鲶鸟黏鼐|O偶呕哦喔噢怄欧殴沤瓯耦藕讴鸥|P丕丿乒乓仆仳佩俜俳偏僻凭判刨剖剽劈匍匏匹叛叵呸咆品哌啤啪喷嘌嘭噗噼圃圮坡坪坯埔埤培堋姘娉婆媲嫔嫖屁屏帔帕平庀庖庞彭彷徘怕怦扑批抛抨披拍拚拼捧掊排撇擗攀攴攵旁旆普曝朋朴杷枇枰棚榀殍毗氆氕沛泊泡泮泼派浦淠湃湓溥滂漂潘澎濮瀑炮烹爬爿片牌牝犏狍珀琵琶璞瓢瓶甓畔疋疱疲痞癖皤皮盆盘盼睥瞟瞥砒砰破硼碰磐票笸筢篇篷粕纰缥罴翩耪聘胖胚胼脬脯脾膨芘苤苹莆菩萍葡葩蒎蒲蓬蚍蜱螃螵蟛蟠袍袢裒裴襻譬评谝谱貔贫赔趴跑蹁蹒蹼辔辟迫逄邳郫鄱配醅钋钷铍铺锫镤镨陪陴霈霹颇频颦飘骈骗魄鲆鹏鼙|Q七且丘丬乔乞乾亓亲仟企佥侨侵俅俏俟倩倾全其凄凵切券前劁劝劬勤区千却卿去取吣启呛嗪嘁噙器囚圈圊圻堑墙奇契妻妾娶嫱寝屈屺岂岍岐岖峭崎嵌巧巯庆弃强怯恰悄悛悫悭情惬愀愆慊憔憩戕戗戚扦抢拳挈掐掮揿搴撬擎擒敲旗晴曲朐期权杞枪柒栖桤桥棋椠楸榷槭樯樵橇檎檠欠欺歉歧氍气氢氰求汔汽沁沏泅泉泣洽浅淇清渠溱漆潜炝牵犬犭犰球琦琪琴琼璩畎畦痊瘸癯瞧瞿砌硗确碛磬磲祁祈祛祺禽秋秦穷穹窃窍筇筌签箐箝箧糗綦綮绮绻缱缲缺罄羌羟群翘耆肷脐腔芊芎芑芡芩芪芹苘茕茜荃荞萁萋葜葺蔷蕖蕲蘧虔虬蚯蛆蛐蛩蛴蜞蜣蜷蜻蝤螓蠼衢衾裘裙褰襁觑謦讫诎诠诮请谦谯谴赇起趋趣跄跫跷蹊躯轻辁迁迄逑逡遒遣邛邱郄酋醛銎钎钤钦钱钳铅铨锓锖锲锵锹镪阒阕阙阡雀青鞒鞘顷颀颧驱骐骑骞髂鬈鲭鳅鳍鸲鹊麒麴黔黢黥鼽齐龋|R乳人亻仁仍仞任偌儒入冉冗刃嚅嚷壤壬如妊娆孺容嵘弱忍惹戎扔扰揉攘日朊枘染柔桡榕汝洳润溶溽濡热然熔燃狨瑞瓤睿禳稔穰箬糅纫绒绕缛肉肜芮苒若茸茹荏荛荣葚蓉蓐蕊蕤薷蚋蚺蝾融蠕衽褥襦认让蹂轫软辱铷锐闰阮鞣韧颥饪饶髯|S三上世丝丧书事什仕仨伞伤伸似佘使侍俗倏傻僧僳兕兽凇删刷刹剡剩劭势勺匙十卅升厍厦厮厶叁双叔受叟史司吮呻咝哂哨唆唢售唰唼商啥啬善嗉嗍嗓嗖嗜嗣嗦嗽嗾嘶噬噻四圣垧埏埘埽塑塞塾墅墒士声夙失奢妁始姒姗姝娑娠婶嫂嬗孀孙孰守宋实审室宿寺寿射少尚尸屎属山岁崧嵊嵩巳市帅师庶式弑彡忪怂思恃恕悚愫慎慑戍所扇手扌扫抒拭拴拾挲捎损授搔搜搠搡摄摅摔撒撕擅擞收散数斯施时是晌晒暑曙朔术杀杉束松枢柿树栓桑桫梢梭梳森椹榫槊歃歙死殇殊殳毵毹氏水氵汕汜沈沙沭泗洒涉涑涩涮淑淞深渖渗湿溯溲滠漱潲潸澌澍濉炻烁烧煞煽熟熵燧爽牲狩狮狲狻猞珊琐瑟甚生甥甩申畲疏疝痧瘙瘦盛省眚眭睃睡睢瞍瞬矢矧石砂砷硕碎磉示礻社祀神祟私秫稍税稣穑穗竖竦笋笙笥筛筮筲算簌粟糁素索纟纱纾绅绍绥绱绳绶缌缩缫缮署羧耍耜耸肃肆肾胂胜脎腧腮膳膻臊舌舍舐舒舜舢艄艏艘色芍芟苏苕苫荪荽莎莘莳菘菽萨蒜蒴蓍蓑蔌蔬薮薯虱虽蚀蛇蛳蛸蜀蜃螋螫蟀蟮衫衰裟裳视觞觫誓讪讼设识诉试诗诜说诵谁谂谇谡谥豉豕贳赊赎赏赛赡赦跚身轼输述送适逝速遂邃邵鄯酥酸酾释钐铄铈铩铯锁锶锼闩闪陕隋随隧隼霎霜韶顺颂颡飒飕食飧饣饰饲馊馓首驶驷骚骟髓鲥鲨鲺鳃鳋鳝鸶麝黍鼠|T乇亠亭他仝体佗佟佻倘倜停偷傥僮兔凸剃剔厅台叹同吐吞听唐唾啕啼嗵嚏团图土坍坛坦坨堂堍塌塔塘填天太头套她妥婷它屉屠屯帑帖庭庹廷彖彤徒忐忑忒忝态恬恸悌惕慝托投抟抬拓拖挑挞挺捅掏探推掭提搪摊昙暾替条柝桃桐桶梃梯棠椭榻樘橐檀殄毯氽汀汤汰沱沲泰洮涂涕涛淌淘添湍溏溻滔滕滩潭潼炭炱烃烫煺特獭瑭甜田町畋疃疼痛痰瘫眺瞳砣砼碳祧秃突窕童笤筒箨粜糖统绦绨缇羰耥肽胎脱腆腾腿膛臀舔艇苔茼荑荼莛菟萄萜葶薹藤蜓蜕蜩螗螳袒裼褪覃誊讨谈谭豚贪贴趟趿跆跎跳踏踢蹄蹋躺迢退逃透途逖通遢邰郯酞酡酮酴醍醣钍钛钭钽铁铊铜铴铽锑锬镗闼阗陀陶霆韬颓题餮饕饧饨驮驼骰髫鲐鲦鳎鸵鹈鼍鼗龆|W万丸为乌五亡仵伍伟伪位佤侮倭偎兀刎剜务勿午卧卫危吴吻吾呒呜味哇唔唯喂嗡囗围圩圬坞外妄妩委威娃娓娲婉婺完宛寤尉尾屋崴嵬巍巫帏帷幄庑弯往微忘忤怃悟惋惘惟慰戊我挖挝挽捂握文斡无旺晚晤望未杌枉桅梧武歪毋污汪汶沃沩洧洼浯涠涡渥温渭湾潍炜烷焐煨物牾猥猬王玟玩玮琬璺瓦瓮畏畹痦痿瘟皖硪碗稳窝紊纨纬纹维绾网罔翁肟胃脘腕腽舞艉芄芜芴苇莴菀萎葳蓊蔚蕹薇蚊蛙蜈蜗蜿袜诬误诿谓豌軎辋迕违逶邬鋈钨问闱闻阌阢隈雯雾韦韪顽骛魍魏鲔鹉鹜鼯龌|X下习乡些享亵仙休侠信修偕像僖儇兄先兮兴写冼凶刑削勋勖勰匈匣协卸厢县叙吁向吓吸咸咻响哓哮唏啸喜喧嗅嘘嘻嚣囟型埙墟夏夕奚姓娴婿媳嫌嬉孝学宣宪宵寻小屑屣岘岫峋峡崤巡巷巽希席幸序庠庥廨弦形徇徐徙循心忄忻性恂恤息悉悬悻惜想惺懈戌戏挟掀揎携撷擤效斜新旋旬旭昔昕星显晓晰暄暇暹曛曦朽杏析枭枵柙校栩械楔楦榍榭樨橡檄欣欷歆歇殉氙汐汛汹泄泫泶泻洗洫洵浔浠消涎淅淆渫渲湘溆溪溴漩潇瀣炫烯煊煦熄熊熏熙熹燮燹牺犀狎狭猃猩献獬獯玄现玺瑕璇痃痫癣皙盱相眩瞎矽硎硒硖硝碹祆祥禊禧秀稀穴穸窨笑筅筱箫箱籼粞糈系絮纤线绁细绚绡绣绪续缃缬罅羞羡羲翔翕肖胁胥胸腥腺膝舄舷舾芗芯苋荀荇荥荨莶菥萧萱葙葸蓄蓰蓿蕈薛薤薪薰藓虚虾蚬蜥蝎螅蟋蟓蟹血衅行衔袖袭襄西觋训讯许询详诩谐谑谖谢象貅贤跣跹踅躞轩辖辛迅选逊逍遐邂邢邪郗酗酰醑醒醯醺鑫铉铣销锈锌锡锨镟镶闲阋陉限险陷隙隰雄雪需霄霞霰靴鞋项须顼飨饩饷馅馐香馨驯骁骧髹魈鲜鲞鲟鳕鸺鹇黠鼷|Y一与业严丫义乙也予于云亚亦亿以仪仰伊优伛伢佑余佚佣佯佾侑依俑俞俣俨倚偃允元兖养冤冶刈刖劓勇匀医卣印压厌原厣又友右叶吆吖吟吲呀呓员呦咏咦咬咽咿哑哟唁唷喁喑喻嘤噎噫因园囿圄圆圉圯垠垣垭垸域埸堙堰塬墉壅壹夜夤夭央夷奄奕妍妖妤妪姚姨姻娅娱婴媛媵嫣嬴孕宇宜宥宴寅寓尢尤尧尹屹屿岈岩岳峄峪崖崦崾嵛嶷已幺幼幽应庸庾廴延异弈弋引彝彦影役徉御徭忆忧怏怡怨怿恙恹恽恿悒悠悦愈愉意愚愠愿慵懿扬抑押拥挹掖掩掾揄揖揠援揶摇撄攸於旖昀易映昱晏晔晕曜曰曳月有杨杳柚样桠椅椰楹榆樱樾橼檐欤欲欹殃殒殪殷毅毓氤氧氩氲永沂沅油沿泱泳洇洋浴涌涯液淤淫淹渊渔渝游湮源溢滟滢演漪漾潆瀛瀹炀炎烊烟烨焉焰焱煜熠熨燕燠爰爷爻牖牙犹狁狱狳狺猗猷猿玉珧琊琰瑗瑛瑜瑶璎用甬由疑疡疣疫痈痍痒痖瘀瘐瘗瘾瘿癔盂盈益盐眙眢眼睚矣砑研砚硬禹禺秧移窈窑窬窳竽筠筵箢粤繇纡约纭绎缘缢缨罂罨羊羽羿翊翌翳翼耀耘耶聿肀肄育肴胤胭胰腋腌腰腴膺臃臆臾舀舁舆舣艳艺芋芫芸芽苑苡英茔茚茵荧荫药莜莠莸莹莺菸萤营萦萸蓣蓥蕴薏虞蚁蚓蚜蚰蚴蛘蛹蜒蜮蜴蝇蝓蝣螈衍衙衣衤袁裔裕要觎言誉讠议讶译诒诣语诱谀谊谒谕谚谣谳豫贻赝赢越跃踊轧轶轺辕迂迎运迓远迤逸逾遇遗遥邀邑邕邮邺郁郓郢郧郾鄞鄢酉酏酝酽釉野钇钥钰钺铀铕铘铟铱银镒镛镱闫阅阈阉阎阳阴院陨隅隐雁雅雍雨雩霪靥鞅韫音韵页预颍颐颖颜餍饔饫饮饴馀驭驿验鬻魇鱼鱿鳐鳙鸢鸦鸭鸯鸳鹆鹞鹦鹬鹰黝黟鼋鼬鼹龉龠|Z丈专中丶主之乍争仄仉仔仗仲众伫住佐作侄侏侦俎倬债值做偬兆兹再冢准凿则制助匝卒卓占卮只召吒吱周咂咋咒咤咨咫咱哉哲哳唑唣啁啄啧啭喳嘱嘴噪在圳址坐坠埴增壮夂奏奘妆妯姊姿嫜子字孜孳宅宗宙宰寨尊展峙峥崭崽嵫嶂州左帐帙帚帜帧帻幛庄座张彘彰征徵志忠忮怍怎怔总恣惴憎战扎执找抓折拄拙招择拯拶拽指挚挣振捉掌掷揍揸搌摘摭摺撙撞撰擢攒攥支政整斋斟斩斫旃族旨早昃昝昨昭昼智暂最朕札朱杂杖杼枕枝枣枳柘柞柱栀栅栈栉株栽桌桎桢桩梓棕棹植楂楱榛榨槠樟樽橥止正殖毡汁治沼沾注泽洙洲浈浊浙浞涨涿淄渍渚渣湛滋滓滞漳潴澡濯灶灼灾炙炷炸烛照煮燥爪状狰猪獐珍珠琢璋瓒甄甑甾畛疰疹痄症痔痣瘃瘴瘵皂皱盅盏直真眦眨着睁瞩瞻知砖砟砦砧砸磔祉祖祗祚祝祯禚种租秩秭稚稹窀窄窒站章竹竺笊笫笮筑筝箦箴箸篆簪籀籽粘粢粥粽糌糟紫絷纂纣纵纸组织终绉综绽缀缁缒缜缯缵罩罪置罾翥者耔职肇肘肢肫肿胀胄胗胙胝脂脏腙膣臧自至致臻舟舯舳舴芝芷苎茁茱荮著葬蒸蓁蔗蕞藻蘸蚤蚱蛀蛛蛭蛰蜇蜘螽蟑衷装褶觜觯訾詹证诅诈诊诌诏诛诤诸诹诼谆谘谪谮谵豸贞责账质贮贼贽赀赃资赈赘赚赜赞赠赭走赵趑趱足趾跖踪踬踯踵躁躅躜转轴轵轸载轾辄辎辙这迮追逐造遭遮遵邹邾郅郑鄣鄹酌酎酯醉重錾针钊钟钲钻铡铢铮铸锃锗锥锱锺镇镞镯长闸阵阻阼陟陬障隹雉震颛馔驵驺驻骓骘骤髭鬃鲰鲻鳟鸩鸷鹧麈黹齄龇';
  let PY_MAP = null;
  function pyMap() {
    if (PY_MAP) return PY_MAP;
    PY_MAP = Object.create(null);
    PY_INIT_SRC.split('|').forEach(seg => {
      if (!seg) return;
      const L = seg[0];
      for (let i = 1; i < seg.length; i++) PY_MAP[seg[i]] = L;
    });
    return PY_MAP;
  }
  function pyInitials(s) {
    const m = pyMap();
    let out = '';
    for (const ch of String(s || '')) {
      if (/[A-Za-z0-9]/.test(ch)) { out += ch.toUpperCase(); continue; }
      const L = m[ch];
      if (L) out += L;
    }
    return out;
  }

  /* ---------------- 搜索建议 · 单一引擎（v286+，H5 与原生 Activity 共用一份实现） ----------------
   * 【方案4】行情页「添加自选」(openPicker) 与原生搜索共用唯一实现
   * StockSearchEngine.search(ctx,q)（Java，四源并发收集+解析+合并+去重）。APP 壳内 H5
   * 经 NativePulse.nativeSearch 桥调它，原生 Activity 直接调它，结果天然一致；
   * 下面 JS 三源仅在无桥（PWA/浏览器）或桥异常时作降级。tools/test_search_parity.py
   * 现为「单实现输出快照 + 结构护栏」回归测试，不再是两份镜像的比对。
   *
   * 规范（三层，顺序即优先级，参数两边必须一致）：
   *  ① 稳定主源 腾讯 smartbox  https://smartbox.gtimg.cn/s3/?v=2&q=<UTF-8>&t=all
   *     关键词必须 UTF-8 编码（GBK 编码直接返回 v_hint="N"）；响应纯 ASCII+\uXXXX，
   *     先 decodeUnicode 再按 ^ / ~ 拆字段。覆盖沪深/科创/创业/港/美/ETF/指数/
   *     中文名/代码/拼音，但**不含北交所与可转债**。
   *  ② 全市场补全 东财 searchapi  https://searchapi.eastmoney.com/api/suggest/get
   *     ?input=<UTF-8>&type=14&token=<同原生 emSuggest>  —— 唯一单源覆盖北交所
   *     (920xxx/8xxxxx 京A)、可转债、港股、美股、ETF、指数的方法，且直接给 QuoteID
   *     (=secid)，无需自己合成。部分网络不可达 → 只做补全、不能当唯一主路径。
   *  ③ 断网兜底 本地名录 assets/js/cn-stocks.js：CN_STOCKS(fc,含北交所364只)
   *     + GLOBAL_STOCKS(fg,港美股12721只)。
   * APP 壳内 ①② 都走 NativePulse.nativeFetch 桥（Java 直连，规避 CORS/编码），
   * PWA 无桥时用 fetch/script 标签降级。返回 secid 原样交给 synthSecid/QuoteHub。
   *
   * 附带增强（不参与 parity 比对）：H5 另有 push2 clist ETF 中文名录(etfCNSug)，
   * 原生另有新浪 suggest3 兜底；二者都不改变上面的规范三源结果集。 */
  let _sugSeq = 0;
  /* v276：smartbox 的名称字段可能整体是字面 \\uXXXX（原生与 script 两入口同构）。
   * 只解码合法的 Unicode 转义，保留正常反斜杠、代码和行情文本。 */
  function decodeBoxText(s) {
    return String(s == null ? '' : s).replace(/\\u([0-9a-fA-F]{4})/g,
      (m, hex) => String.fromCharCode(parseInt(hex, 16)));
  }
  /* v301【第 4 路搜索源 · Yahoo】smartbox 实测完全不覆盖日股/韩股/台股个股
   * （搜 7203 只返回基金、三星只返回中国三星系、2330 只返回 A股 002330），
   * 用户点名要求打通。Yahoo search 覆盖全球：把「7203.T / 005930.KS / 2330.TW /
   * ES=F / ^GSPC」映射回我们的 code 与分组；APP 内走 nativeFetch 直连（最快），
   * 浏览器走 proxyFetch（同源失败自动切 Worker）。单次请求，不做同源双打。 */
  /* v587【中文别名 → 美股 ticker】Yahoo search 对部分中文名直接 400
   * （实测"铠侠"返回 HTTP400），而东财/腾讯智能搜索的中文"铠侠"只回日股
   * 285A、不回美股 ADR。这里对已知中文别名先命中，直接给出规范 ticker，
   * 与 Yahoo 结果走同一合并通道，用户搜"铠侠ADR/铠侠"即可找到 KXIAY。 */
  const US_ALIAS = [
    { re: /铠侠\s*(adr|美股)?/i, code: 'KXIAY', name: '铠侠ADR' },
    /* v588：LYTE = Roundhill Photonics & Optics ETF（BTS），线上三源均不覆盖 */
    { re: /^(lyte|roundhill.*photonics)/i, code: 'LYTE', name: 'Roundhill光子学ETF' }
  ];
  function yahooSug(q, cb) {
    const alias = US_ALIAS.find(a => a.re.test(String(q || '').trim()));
    if (alias) {
      cb([{ code: alias.code, name: alias.name, secid: '', type: '美股',
            yh: alias.code, grp: 'usstock' }]);
      return;
    }
    const url = 'https://query1.finance.yahoo.com/v1/finance/search?q='
      + encodeURIComponent(q) + '&quotesCount=10&newsCount=0&listsCount=0';
    const parse = (txt) => {
      const out = [];
      try {
        const d = JSON.parse(txt);
        (d.quotes || []).forEach(x => {
          const sym = String(x.symbol || '');
          if (!sym) return;
          let code = sym, grp = '', type = '全球', yy = sym;
          let m;
          if ((m = /^(\d{4})\.T$/.exec(sym))) { code = m[1]; grp = 'jpstock'; type = '日股'; }
          else if ((m = /^(\d{6})\.KS$/.exec(sym))) { code = m[1]; grp = 'krstock'; type = '韩股'; }
          else if ((m = /^(\d{4})\.TW$/.exec(sym))) { code = m[1]; grp = 'twstock'; type = '台股'; }
          else if ((m = /^(\d{4,5})\.HK$/.exec(sym))) { code = m[1].padStart(5, '0'); grp = 'hkstock'; type = '港股'; }
          else if ((m = /^([A-Z0-9]{1,6})=F$/.exec(sym))) { code = m[1]; grp = 'glbfut'; type = '期货'; }
          else if (/^\^/.test(sym)) { type = '指数'; }
          else if (/^\d{6}\.(SS|SZ)$/.test(sym)) { code = sym.slice(0, 6); grp = 'cnstock'; type = 'A股'; }
          else if (/^[A-Za-z.\-]{1,8}$/.test(sym)) { grp = 'usstock'; type = '美股'; }
          else return;
          out.push({ code: code, name: x.shortname || x.longname || sym, secid: '', type: type, yh: yy, grp: grp });
        });
      } catch (e) { /* 解析失败给空 */ }
      cb(out);
    };
    try {
      const np = w.NativePulse;
      if (np && typeof np.nativeFetch === 'function') {
        parse(np.nativeFetch(url));
        return;
      }
    } catch (e) { /* 落浏览器路径 */ }
    if (typeof proxyFetch === 'function') {
      proxyFetch(url).then(r => r.text()).then(parse).catch(() => cb([]));
      return;
    }
    fetch(url).then(r => r.text()).then(parse).catch(() => cb([]));
  }

  function smartboxSug(q, cb) {
    /* v275：APP 壳内走原生 Java 直连（GBK 已在 Java 侧解码）——
     * WebView 的 script 标签对该域名零响应（SCRIPT ERROR 无 HTTP 响应），
     * 浏览器/PWA（无壳）仍走 script 标签。 */
    const np = w.NativePulse;
    if (np && typeof np.nativeFetch === 'function') {
      try {
        const raw = np.nativeFetch('https://smartbox.gtimg.cn/s3/?v=2&q='
          + encodeURIComponent(q) + '&t=all&r=' + Math.random().toString(36).slice(2));
        const a = raw.indexOf('"'), b = raw.lastIndexOf('"');
        cb(a >= 0 && b > a ? raw.slice(a + 1, b) : null);
      } catch (e) { cb(null); }
      return;
    }
    const sc = d.createElement('script');
    let done = false;
    const cleanup = () => {
      if (done) return; done = true;
      try { delete w.v_hint; } catch (e) { w.v_hint = undefined; }
      if (sc.parentNode) sc.parentNode.removeChild(sc);
    };
    const timer = setTimeout(() => { cleanup(); cb(null); }, 6000);
    sc.onload = () => {
      clearTimeout(timer);
      const h = w.v_hint;
      cleanup();
      cb(typeof h === 'string' ? h : null);
    };
    sc.onerror = () => { clearTimeout(timer); cleanup(); cb(null); };
    sc.src = 'https://smartbox.gtimg.cn/s3/?v=2&q=' + encodeURIComponent(q)
      + '&t=all&r=' + Math.random().toString(36).slice(2);
    d.head.appendChild(sc);
  }
  /* 腾讯 v_hint 格式：条目用 ^ 分隔，字段用 ~ 分隔：
   *   us~tqqq.oq~三倍做多纳斯达克100etf~拼音~GP  → 105.TQQQ
   *   hk~03036~tr台湾~...                        → 116.03036
   *   sh~510300~沪深300ETF华泰柏瑞~...~ETF       → 1.510300
   * 美股后缀：.oq=纳斯达克→105，.n=纽交所→106，.am/.p=美交所→107 */
  function parseBox(h) {
    h = decodeBoxText(h);
    if (!h || h === 'N') return [];
    const out = [];
    h.split('^').forEach(seg => {
      const f = seg.split('~');
      if (f.length < 3) return;
      const mkt = f[0], raw = f[1], nm = String(f[2] || raw);
      let secid = null, type = 'ETF';
      const code = String(raw).split('.')[0].toUpperCase();
      if (mkt === 'us') {
        const suf = (String(raw).split('.')[1] || '').toLowerCase();
        const emm = suf === 'oq' ? 105 : (suf === 'n' ? 106 : 107);
        secid = emm + '.' + code; type = '美股ETF';
      } else if (mkt === 'hk') {
        secid = '116.' + String(raw); type = '港股ETF';
      } else if (mkt === 'sh') {
        secid = '1.' + code; type = f[4] === 'ETF' ? '基金' : '沪A';
      } else if (mkt === 'sz') {
        secid = '0.' + code; type = f[4] === 'ETF' ? '基金' : '深A';
      }
      if (secid && code) out.push({ secid, code, name: nm, type });
    });
    return out;
  }
  /* 只读测试句柄：验证全市场中文名 Unicode 解码，不参与业务状态。 */
  w.__decodeBoxText = decodeBoxText;
  w.__parseBox = parseBox;
  /* v300：只读测试句柄（全链路覆盖测试用，不参与业务） */
  w.__sugList = sugList;
  /* 沪深 ETF 名录（中文名搜索用）。按成交额降序 top300，60 分钟缓存。 */
  let _etfCN = null, _etfCNAt = 0;
  function etfCNSug(q, cb) {
    const done = (rows) => {
      const t = q.trim().toLowerCase();
      cb(!t ? [] : (_etfCN || []).filter(x =>
        x.name.toLowerCase().indexOf(t) >= 0 || x.code.indexOf(t) >= 0).slice(0, 8));
    };
    if (_etfCN && Date.now() - _etfCNAt < 3600e3) { done(); return; }
    const pages = [1, 2, 3];
    const rows = [];
    let left = pages.length;
    pages.forEach(pn => {
      /* getJSON 在 api.js 闭包内不可达，push2 有 CORS 直接 fetch */
      fetch('https://push2.eastmoney.com/api/qt/clist/get?pn=' + pn
        + '&pz=100&po=1&np=1&fltt=2&invt=2&fid=f6'
        + '&fs=b:MK0021,b:MK0022,b:MK0023,b:MK0024'
        + '&fields=f12,f13,f14&ut=fa5fd1943c7b386f172d6893dbfba10b&_=' + Date.now(), { cache: 'no-store' })
        .then(r => r.json())
        .then(d => {
          ((d && d.data && d.data.diff) || []).forEach(r => {
            if (!r.f12) return;
            rows.push({ code: String(r.f12), name: String(r.f14 || ''),
                        secid: (r.f13 === 1 ? '1.' : '0.') + r.f12 });
          });
        })
        .catch(() => {})
        .finally(() => {
          if (--left) return;
          if (rows.length) { _etfCN = rows; _etfCNAt = Date.now(); }
          done();
        });
    });
  }
  /* ② 全市场补全源：东财 searchapi suggest(type=14)。与原生
   * FloatWatchAddStockActivity.emSuggest 同一 URL/编码/参数/解析（唯一规范 SPEC）。
   * 直接采信服务端 QuoteID 作 secid，不自行合成；东财在部分网络不可达，
   * 失败静默返回空数组，由主源①与本地名录③兜底。
   * token 是东财公开 suggest token，实测该接口不校验 token（空/任意值均返回数据），
   * 故与原生共用同一占位符写法即可，不构成参数分叉。 */
  const EM_TOKEN = 'D43BF722C8E33BDC906FB84D85E326E8&count=10';
  function emSearchSug(q, cb) {
    /* v338：东财静默期（EM_QUIET）下搜索也不打东财，直接交给腾讯/本地名录 */
    if (w.API && w.API.emQuiet) { cb([]); return; }
    const url = 'https://searchapi.eastmoney.com/api/suggest/get?input='
      + encodeURIComponent(q) + '&type=14&token=' + EM_TOKEN;
    const parse = (txt) => {
      try {
        const t = String(txt || ''), i = t.indexOf('{');
        if (i < 0) return cb([]);
        const data = (JSON.parse(t.slice(i)).QuotationCodeTable || {}).Data || [];
        cb(data.filter(r => r && r.Code && r.QuoteID
              && String(r.QuoteID).indexOf('.') >= 0).slice(0, 8).map(r => ({
          secid: String(r.QuoteID), code: String(r.Code).toUpperCase(),
          name: String(r.Name || r.Code), type: String(r.SecurityTypeName || '股票')
        })));
      } catch (e) { cb([]); }
    };
    const np = w.NativePulse;
    if (np && typeof np.nativeFetch === 'function') {
      /* 桥返回体首行可能是 "HTTP状态码\n"（nativeHttp 风格），这里统一跳过非 JSON 前缀 */
      try { parse(np.nativeFetch(url)); } catch (e) { cb([]); }
      return;
    }
    fetch(url).then(r => r.text()).then(parse).catch(() => cb([]));
  }
  /* 三源合并。v277 修：原实现 done() 首次触发即 fin=true 并 cb()，
   * 后面到达的源结果被静默丢弃 —— 表面「双源合并」实为「竞态取最快」，
   * 正是「同一个词这边搜得到、那边搜不到」的元凶之一。现等三路齐/超时再合并。 */
  function sugList(q, cb) {
    /* v286+ 方案4：APP 壳内优先走唯一引擎 NativePulse.nativeSearch（Java 单实现），
     * H5 各搜索入口共用同一份「请求+解码+解析+合并+去重」，结果天然一致。
     * 无桥（PWA/浏览器）或桥异常时，整段落到下面 JS 三源合并作降级。 */
    const np = w.NativePulse;
    if (np && typeof np.nativeSearch === 'function') {
      let out = [];
      try {
        const rows = JSON.parse(np.nativeSearch(q) || '[]');
        out = Array.isArray(rows) ? rows : [];
      } catch (e) { out = []; }
      /* v293-rev【用户口径：全部走线上引擎，不再落离线库】桥返回空（个别词
       * 引擎没结果/瞬时失败）时不再直接 cb 空 —— 继续走下面的 JS 线上三源
       * （APP 内经 nativeFetch 直连腾讯 smartbox / 东财 searchapi，同样是
       * 线上引擎；CXKJ=长鑫科技 688825 的首字母在 smartbox 有官方数据）。
       * 本地名录只在三源全空时作最后兜底。 */
      if (out.length) {
        try {
          w.__searchProbe = { q, via: 'bridge', n: out.length,
            codes: out.slice(0, 5).map(x => x && x.code), at: Date.now() };
        } catch (e) {}
        cb(out);
        return;
      }
    }
    try { w.__searchProbe = { q, via: 'js-fallback', n: 0, codes: [], at: Date.now() }; } catch (e) {}
    /* v290：007709 这类 0 开头 6 位数字，同时补一次去前导零的 5 位港股查询
     * （007709→07709 南方东英SK海力士2x）。补查结果排在前；公募基金已被
     * parseBox / emSearchSug 的 jj~ / 150. 过滤排除，不会混进来。 */
    const q2 = /^0\d{5}$/.test(q) ? q.replace(/^0+/, '') : null;
    /* v303：查询含「期权」时追加东财主力合约链一路（50ETF/300ETF/IO/MO/HO/黄金/铜/原油期权） */
    const isOptQ = /期权/.test(q);
    let box = null, cn = null, em = null, box2 = null, em2 = null, yh = null, opt = null;
    let left = (q2 ? 6 : 4) + (isOptQ ? 1 : 0);
    let fin = false;
    /* v592：中证指数本地兜底——东财/H5 三源对 2.xx 段常返回空（APP 原生桥尤甚），
     * 用内置的 564 只 CSI_STOCKS 名录按代码或中文名匹配，保证 H30184/半导体
     * 这类中证指数一定能搜到。secid=2.<code>，点进详情由 universe 注册为指数。 */
    let csi = [];
    try {
      const M = w.CSI_STOCKS || {};
      const qq = String(q).trim().toLowerCase();
      Object.keys(M).forEach(code => {
        if (csi.length >= 8) return;
        const nm = M[code] || '';
        if (code.toLowerCase().indexOf(qq) >= 0 || nm.toLowerCase().indexOf(qq) >= 0)
          csi.push({ secid: '2.' + code, code: code, name: nm, type: '中证指数' });
      });
    } catch (eCsi) {}
    const merge = () => {
      const seen = Object.create(null), out = [];
      /* v301：Yahoo 结果没有东财 secid（只有 yh 符号），不能按旧条件过滤掉 */
      csi.concat(opt || []).concat(yh || []).concat(box2 || []).concat(em2 || []).concat(cn || []).concat(em || []).concat(box || []).forEach(x => {
        if (!x || !x.code || seen[x.code]) return;
        if (!x.yh && (!x.secid || x.secid.indexOf('.') < 0)) return;
        seen[x.code] = 1; out.push(x);
      });
      cb(out);
    };
    const done = () => { if (fin || --left > 0) return; fin = true; merge(); };
    setTimeout(() => { if (fin) return; fin = true; merge(); }, 4500);
    smartboxSug(q, h => { box = parseBox(h); done(); });
    etfCNSug(q, rows => { cn = rows; done(); });
    emSearchSug(q, rows => { em = rows; done(); });
    yahooSug(q, rows => { yh = rows; done(); });
    if (isOptQ) {
      /* v304：国内期权（东财 clist）+ 美股期权（Yahoo v7 options）并行。
       * 「SPY期权」→ 提取 ticker=SPY 走 Yahoo；「50ETF期权」→ 国内 clist。 */
      const tk = String(q).replace(/期权|option/gi, '').trim().toUpperCase();
      const usTask = /^[A-Z.\-]{1,6}$/.test(tk)
        ? w.API.usOptionChain(tk).catch(() => [])
        : Promise.resolve([]);
      Promise.all([w.API.optionChain(q).catch(() => []), usTask])
        .then(([cn, us]) => { opt = (cn || []).concat(us || []); done(); })
        .catch(() => { opt = []; done(); });
    }
    if (q2) {
      smartboxSug(q2, h => { box2 = parseBox(h); done(); });
      emSearchSug(q2, rows => { em2 = rows; done(); });
    }
  }

  /* ---------------- 添加品种 ---------------- */
  function openPicker() {
    const box = $('#picker');
    const groups = {};
    U.keys().forEach(k => {
      const g = U.get(k).grp;
      (groups[g] = groups[g] || []).push(k);
    });
    const order = groupOrder().filter(g => groups[g]);
    const renderList = (kw) => {
      const q = (kw || '').trim().toLowerCase();
      const hit = (k) => {
        if (!q) return true;
        const a = U.get(k);
        if (k.toLowerCase().indexOf(q) >= 0
          || (a.name || '').toLowerCase().indexOf(q) >= 0
          || (a.short || '').toLowerCase().indexOf(q) >= 0
          || (a.secid || '').toLowerCase().indexOf(q) >= 0
          || (a.tv || '').toLowerCase().indexOf(q) >= 0) return true;
        /* v150：首字母搜索 —— 输入 zjxc 命中「中际旭创」。
         * 只在查询本身是纯字母时才走这条，中文查询交给上面的字面匹配。 */
        if (!/^[a-z]+$/.test(q)) return false;
        const up = q.toUpperCase();
        return pyInitials(a.name || '').indexOf(up) >= 0
          || pyInitials(a.short || '').indexOf(up) >= 0;
      };
      const body = box.querySelector('.pk-body');
      /* v150：全市场名录动态搜索 —— 「中际旭创」这类不在精选表里的票，
       * 之前不管输中文、代码还是首字母都搜不到（图一「没找到匹配品种」）。
       * 这里直接从 CN_STOCKS(5927) + GLOBAL_STOCKS(12721) 里搜，
       * 命中后现场合成进 ASSETS，点「＋」即可加入自选。 */
      const dynHTML = () => {
        if (!q) return '';
        const limit = 12;
        const found = [], seen = Object.create(null);
        /* v288：APP 壳内两个搜索框共用 Java 引擎。桥结果必须直接进主列表，
         * 否则本地名录先铺满 found、再以 !seen[x.code] 把桥结果整批丢掉，
         * 就会重现「行情页搜 cxkj 只出超讯/晨讯/承信、悬浮窗却能出长鑫科技」。*/
        const bridgeOn = !!(w.NativePulse && typeof w.NativePulse.nativeSearch === 'function')
          && (S._pkSug || []).some(x => x && x.secid && String(x.secid).indexOf('.') > 0);
        const up = /^[a-z]+$/.test(q) ? q.toUpperCase() : '';
        const push = (code, nm) => {
          /* v59：原来这里用 `U.get(code)` 去重 —— 那是「懒合成」：
           * 只要代码在 GLOBAL_STOCKS 名录里就返回对象，于是**只有懒合成失败的**才能进列表。
           * 实测后果：搜「海力士」只出韩股 000660（synthCN 对它返回 null），
           * 美股 SKHY（synthGlobal 成功 → truthy）被静默跳过，中文名和 SKHY 缩写都搜不到。
           * 现在只跳过「已在自选里」的（上面精选区已经显示过），其余一律进全市场匹配。 */
          if (found.length >= limit || seen[code] || S.watch.indexOf(String(code)) >= 0) return;
          seen[code] = 1;
          found.push({ code: String(code), nm: String(nm || code) });
        };
        const CN = w.CN_STOCKS || {};
        const G = w.GLOBAL_STOCKS || {};
        /* v61：首字母改成「前缀优先、包含兜底」两档。
         * 原来用 indexOf 判首字母，输入 sk 会把「网宿科技(WSKJ)」「当升科技(DSKJ)」
         * 这类中间命中全捞上来，把真正以 SK 开头的挤到后面。
         * 现在先收「代码/中文名包含」与「首字母以 SK 开头」的强匹配，
         * 强匹配不够 12 条才用「首字母中间包含」补位。 */
        const strongM = [], weakM = [];
        const consider = (code, nm) => {
          const c6 = String(code), n = String(nm || '');
          if (!c6) return;
          if (c6.toLowerCase().indexOf(q) >= 0 || n.toLowerCase().indexOf(q) >= 0) { strongM.push([c6, n]); return; }
          if (!up) return;
          const py = pyInitials(n);
          if (py.indexOf(up) < 0) return;
          (py.indexOf(up) === 0 ? strongM : weakM).push([c6, n]);
        };
        for (const c in CN) consider(c, CN[c]);
        for (const c in G) consider(c, (G[c] || [])[0]);
        if (!bridgeOn) strongM.concat(weakM).forEach(([c, n]) => push(c, n));
        if (!found.length && /^[1-9]\d{3}$/.test(q)) {
          /* 台股 4 位代码不在中/港/美名录里（名录只有 6 位 A 股与字母美股），
           * 直接按代码收一条 —— 加进来后首次拉分钟线会用 Yahoo 的
           * shortName 把名称回填成「鸿海」这类真名（见 api.js intraday）。 */
          push(q, q);
        }
        /* v273：远程建议（ETF/基金/美股杠杆，含正两倍负两倍这类杠杆产品）。
         * 渲染前先 synthSecid 预写进 ASSETS，点「＋」时现有委托直接能加。 */
        /* v359【搜索条双区】整行左侧点进分时详情；最右 ＋ / − 圆形图标只管增减自选。
         * 已在自选的品种不再被过滤（否则自己加过的票反而搜不到）。
         * 两套状态仍是同一份 mm_own / mm_watch2，与详情页按钮完全同源。 */
        const sug = (S._pkSug || []).filter(x => x && (x.secid || x.yh || x.opSina));
        const sugHTML = sug.map(x => {
          try {
            if (x.secid) U.synthSecid(x.secid, x.code, x.name);
            else if (x.opSina && U.regSinaOption) U.regSinaOption(x.code, x.name);
            else if (x.yh && U.regYahooSym) U.regYahooSym(x.code, x.name, x.yh, x.grp || 'option', 'option');
          } catch (e) { }
          const on = S.own.indexOf(String(x.code)) >= 0;
          return `<button class="pk-i ${on ? 'on' : ''}" data-k="${esc(x.code)}" title="点条目看分时行情">
            <span>${esc(x.name)}<em>${esc(x.code)} · ${esc(x.type || 'ETF')}</em></span><i class="pk-add ${on ? 'on' : ''}" data-k="${esc(x.code)}" title="${on ? '从自选移除' : '加入自选'}">${on ? '−' : '＋'}</i>
          </button>`;
        }).join('');
        const items = found.map(f => {
          /* 6 位纯数字走 A 股合成（沪深按首位判）；4 位交给 universe 判台股/日股
           * （v64：4 位代码台日撞车，之前直接 synthGlobal 会让日码搜不到也加不进）；
           * 其余走港股/美股合成。 */
          const a = /^\d{6}$/.test(f.code) ? U.synthCN(f.code)
            : (/^\d{4}$/.test(f.code) ? U.get(f.code) : U.synthGlobal(f.code));
          if (!a) return '';
          const on = S.own.indexOf(f.code) >= 0;
          return `<button class="pk-i ${on ? 'on' : ''}" data-k="${esc(f.code)}" title="点条目看分时行情">
            <span>${esc(f.nm)}<em>${esc(f.code)}</em></span><i class="pk-add ${on ? 'on' : ''}" data-k="${esc(f.code)}" title="${on ? '从自选移除' : '加入自选'}">${on ? '−' : '＋'}</i>
          </button>`;
        }).join('');
        /* v288：桥结果才是「全市场匹配」；本地名录拼音库口径不同
         * （「长鑫科技」被算成 ZXKJ，smartbox 认 CXKJ），单独分组避免混淆。 */
        const main = items ? `<div class="pk-g"><div class="pk-gh" style="color:#8b95a6">${bridgeOn ? '全市场匹配' : '本地名录匹配（离线）'}</div>${items}</div>` : '';
        const sugBlock = sugHTML ? `<div class="pk-g"><div class="pk-gh" style="color:#ffd43b">ETF / 全市场建议</div>${sugHTML}</div>` : '';
        if (!main && !sugBlock) return '';
        return sugBlock + main;
      };
      const dyn = dynHTML();
      const has = order.some(g => groups[g].some(hit));
      body.innerHTML = (dyn || has)
        ? dyn + (has ? order.map(g => {
          const list = groups[g].filter(hit);
          if (!list.length) return '';
          const meta = U.GROUPS[g] || { label: g, color: '#8b95a6' };
          return `<div class="pk-g"><div class="pk-gh" style="color:${meta.color}">${esc(meta.full || meta.label)}</div>
            ${list.map(k => `<button class="pk-i ${S.own.indexOf(k) >= 0 ? 'on' : ''}" data-k="${esc(k)}" title="点条目看分时行情">
              <span>${esc(U.get(k).kind === 'index' ? U.get(k).name : (U.get(k).short || U.get(k).name))}<em>${esc(k)}</em></span><i class="pk-add ${S.own.indexOf(k) >= 0 ? 'on' : ''}" data-k="${esc(k)}" title="${S.own.indexOf(k) >= 0 ? '从自选移除' : '加入自选'}">${S.own.indexOf(k) >= 0 ? '−' : '＋'}</i>
            </button>`).join('')}
          </div>`;
        }).join('') : '')
        : '<div class="empty"><b>没找到匹配品种</b><span>支持代码（000660 / 285A / 300308）、中文名（SK海力士 / 中际旭创）或首字母（zjxc）</span></div>';
    };
    box.innerHTML = `<div class="pk-panel">
      <div class="pk-h"><b>搜索品种 · 点条目看行情 · ＋加自选</b><button class="pk-x">✕</button></div>
      <div class="pk-search"><input type="text" id="pkSearch" placeholder="输代码或名称搜索：SK海力士 / 铠侠 / 国巨 / 000660 / 285A…" autocomplete="off" inputmode="none"></div>
      <div class="pk-body"></div>
      <div id="pkKb"></div>
    </div>`;
    box.classList.add('on');
    /* v359：从详情页后退回来时恢复上一次搜索词与结果（远程建议 S._pkSug 仍在内存里），
     * 用户看到的是刚才那个搜索页，而不是直接掉回行情列表。 */
    const _restore = S._pkRestore || '';
    S._pkRestore = '';
    if (_restore) {
      const inp = box.querySelector('#pkSearch');
      if (inp) inp.value = _restore;
      S._pkQuery = _restore;
      renderList(_restore);
    } else {
      S._pkQuery = '';
      renderList('');
    }
    /* 添加品种面板同样支持「点任意处关闭」。 */
    bindTapClose(box, '.pk-body', () => box.classList.remove('on'));
    box.querySelector('.pk-x').onclick = () => box.classList.remove('on');
    box.onclick = (e) => { if (e.target === box) box.classList.remove('on'); };
    /* v273：本地渲染 + 远程 suggest 双层。suggest 防抖 350ms，回来后重渲染，
     * 「ETF / 全市场建议」区块出现在「全市场匹配」上方。 */
    let sugT = 0, sugQ = '';
    box.querySelector('#pkSearch').addEventListener('input', (e) => {
      renderList(e.target.value);
      const q = (e.target.value || '').trim();
      S._pkQuery = q;          // v359：后退回来靠它恢复搜索词
      clearTimeout(sugT);
      if (!q || /^\d{1,3}$/.test(q)) { S._pkSug = []; return; }
      sugT = setTimeout(() => {
        sugQ = q;
        sugList(q, (rows) => {
          if (sugQ !== q) return;
          S._pkSug = rows.slice(0, 8);
          const cur = box.querySelector('#pkSearch');
          if (cur) renderList(cur.value);
        });
      }, (w.NativePulse && typeof w.NativePulse.nativeSearch === 'function') ? 20 : 350);
    });
    /* v359【搜索条双区】最右 ＋ / − 图标只管增减自选；点其余区域进分时详情。
     * 详情来源标成 'picker'，closeSheet 时据此退回搜索页。 */
    box.querySelector('.pk-body').addEventListener('click', (e) => {
      const add = e.target.closest('.pk-add');
      if (add) {
        const k = add.dataset.k;
        if (!k) return;
        const has = S.own.indexOf(k) >= 0;
        if (has) { S.watch = S.watch.filter(x => x !== k); ownDel(k); }
        else { if (S.watch.indexOf(k) < 0) S.watch.push(k); ownAdd(k); }
        store.set('mm_watch2', S.watch);
        const row = add.closest('.pk-i');
        if (row) row.classList.toggle('on', !has);
        add.classList.toggle('on', !has);
        add.textContent = has ? '＋' : '−';
        add.title = has ? '加入自选' : '从自选移除';
        renderMarket();
        return;
      }
      const b = e.target.closest('.pk-i');
      if (!b) return;
      const k = b.dataset.k;
      if (!k) return;
      /* 远程建议的品种在渲染时已 synthSecid / regSinaOption / regYahooSym 注册，
       * 这里再兜一次底，避免个别条目注册失败导致点了没反应。 */
      if (!U.get(k)) { try { U.synthGlobal(k); } catch (e2) { } }
      if (!U.get(k)) return;
      box.classList.remove('on');
      openSheet(k, 'picker');   // 默认分时；关闭时退回搜索页
    });

    /* v275：自定义股票键盘（照同花顺 123 / ABC / 中文 三键）。
     * 「中文」= 收起键盘、唤起系统输入法；123/ABC 用本键盘输入。 */
    const kbin = box.querySelector('#pkSearch');
    const kbhost = box.querySelector('#pkKb');
    const setVal = (v) => { kbin.value = v;
      kbin.dispatchEvent(new Event('input', { bubbles: true })); };
    /* v276：inputmode=none 只适用于自绘键盘；切「中文」必须恢复 text，
     * 再由原生层主动 showSoftInput，否则焦点有了系统键盘也不会出现。 */
    const setSystemKeyboard = (on) => {
      const np = w.NativePulse;
      if (on) {
        kbhost.innerHTML = '';
        kbin.readOnly = false;
        kbin.inputMode = 'text';
        kbin.setAttribute('inputmode', 'text');
        setTimeout(() => {
          try { kbin.focus(); kbin.click(); } catch (e) {}
          try { if (np && np.showSoftInput) np.showSoftInput(); } catch (e) {}
        }, 60);
      } else {
        try { if (np && np.hideSoftInput) np.hideSoftInput(); } catch (e) {}
        kbin.inputMode = 'none';
        kbin.setAttribute('inputmode', 'none');
      }
    };
    const renderKb = (mode) => {
      if (mode === 'sys') { setSystemKeyboard(true); return; }
      setSystemKeyboard(false);
      const keys = mode === 'num'
        ? [['000','1','2','3','⌫'],['600','4','5','6','清空'],['300','7','8','9','确定'],['00','ABC','0','⌨']]
        : [['Q','W','E','R','T','Y','U','I','O','P'],['A','S','D','F','G','H','J','K','L'],
           ['Aa','Z','X','C','V','B','N','M','⌫'],['123','空格','确定']];
      const tabs = `<div class="pk-kb-tabs">
        <button data-m="num" class="${mode==='num'?'on':''}">123</button>
        <button data-m="abc" class="${mode==='abc'?'on':''}">ABC</button>
        <button data-m="sys">中文</button>
        <button data-m="close" style="margin-left:auto">关闭</button></div>`;
      const grid = `<div class="pk-kb-grid">${keys.map(row =>
        `<div class="pk-kb-row">${row.map(k => `<button data-k="${k}">${k}</button>`).join('')}</div>`).join('')}</div>`;
      kbhost.innerHTML = tabs + grid;
      kbhost.querySelectorAll('[data-m]').forEach(btn => {
        btn.onclick = () => {
          const m = btn.dataset.m;
          if (m === 'close') { kbhost.innerHTML = ''; return; }
          renderKb(m);
        };
      });
      kbhost.querySelectorAll('[data-k]').forEach(btn => {
        btn.onclick = () => {
          const k = btn.dataset.k;
          let v = kbin.value;
          if (k === '⌫') v = v.slice(0, -1);
          else if (k === '清空') v = '';
          else if (k === '空格') v += ' ';
          else if (k === '确定') { kbhost.innerHTML = ''; return; }
          else if (k === 'ABC') { renderKb('abc'); return; }
          else if (k === '123' || k === 'Aa' || k === '⌨') { renderKb(mode === 'num' ? 'abc' : 'num'); return; }
          else v += (mode === 'abc' && k.length === 1 && k === 'Aa' ? '' : k);
          setVal(v);
        };
      });
    };
    renderKb('num');
  }

  /* ---------------- 设置 ---------------- */
  /* v135：按用户要求，桥接缺失时不再渲染任何诊断卡片（1.0 壳没有原生桥接，
   * 那张红卡会被当成「功能坏了」）。没有桥就整块不显示，回到 v127 的干净设置页。 */
  /** 头部「壳版本」徽标：网页来自线上、壳是本地安装的，两者版本独立。
   *  直接显示原生壳版本；旧壳(1.2.x 无 appVer 桥接)标红提示更新。 */
  function updateShellPill() {
    const el = document.getElementById('shellPill');
    if (!el) return;
    try {
      const np = w.NativePulse;
      if (!np) { el.textContent = '网页版'; el.className = 'shell-pill web'; el.title = '当前在浏览器 / PWA 中打开，不是 App 壳'; return; }
      if (typeof np.appVer === 'function') {
        const v = JSON.parse(np.appVer() || '{}');
        el.textContent = '壳 ' + (v.name || '?');
        el.className = 'shell-pill ok';
        el.title = '原生 App 壳版本 ' + (v.name || '?') + '（build ' + (v.code || 0) + '）';
        return;
      }
      el.textContent = '壳 1.2 需更新';
      el.className = 'shell-pill old';
      el.title = '检测到旧版 App 壳（无版本桥接），请安装 1.3.2';
    } catch (e) { el.textContent = '壳?'; el.className = 'shell-pill'; }
  }

  /* 【v722 崩溃日志取证入口】用户 12-11 反馈「黑屏闪退但重新进入没有故障代码」：
   * 原生 didCrash=false（渲染进程被系统回收）只写 crash_trace、不复制不通知，
   * 前端此前无任何查看入口 → 用户拿不到证据。这里读原生 NativePulse.crashLogs()
   * （crash_last + crash_trace，v1.6.0 桥）+ 页面 mm_crash_log（MPCrash.list），
   * 合并展示并可复制，下次崩溃后用户能主动取证。 */
  function renderCrashLogs() {
    const box = document.getElementById('crashLogBox');
    if (!box) return;
    if (!box.hidden) { box.hidden = true; return; }
    const rows = [];
    /* 原生两份（crash_last 全文 + crash_trace 分段） */
    try {
      const np = w.NativePulse;
      if (np && typeof np.crashLogs === 'function') {
        const raw = np.crashLogs();
        const arr = (typeof raw === 'string') ? (() => { try { return JSON.parse(raw); } catch (e) { return []; } })() : (Array.isArray(raw) ? raw : []);
        arr.forEach(o => {
          if (!o || !o.text) return;
          rows.push({ src: o.src || 'native', kind: o.kind || '', time: o.time || '', text: String(o.text) });
        });
      }
    } catch (e) {}
    /* 页面脚本错误（mm_crash_log） */
    try {
      const list = (w.MPCrash && typeof w.MPCrash.list === 'function') ? w.MPCrash.list() : [];
      list.forEach(o => {
        if (!o || !o.msg) return;
        rows.push({ src: 'h5', kind: o.kind || '', time: o.t || '', text: '[H5] ' + (o.msg || '') + (o.stack ? '\n' + o.stack : '') });
      });
    } catch (e) {}
    if (!rows.length) {
      box.hidden = false;
      box.innerHTML = '<div class="fix-prev"><div class="fix-prev-i"><b>暂无崩溃日志</b><span>说明尚未发生崩溃，或日志已清理</span></div></div>';
      return;
    }
    box.hidden = false;
    box.innerHTML = '<div class="fix-prev" style="max-height:60vh;overflow:auto">'
      + rows.map((r, i) => `<div class="fix-prev-i"><b>${esc(r.src)} ${esc(r.kind)} ${esc(r.time || '')}</b><pre style="white-space:pre-wrap;font-size:10px;margin:4px 0 0;color:var(--tx3)">${esc(r.text.slice(0, 2000))}</pre></div>`).join('')
      + '</div>'
      + '<div class="set-row"><button class="mini-btn" id="btnCrashLogCopy">复制全部日志</button></div>';
    const cp = document.getElementById('btnCrashLogCopy');
    if (cp) cp.onclick = () => {
      const all = rows.map(r => ('[' + r.src + ' ' + r.kind + ' ' + (r.time || '') + ']\n' + r.text)).join('\n\n---\n\n');
      const done = () => toast2('已复制全部崩溃日志');
      const fallback = () => {
        const ta = d.createElement('textarea');
        ta.value = all; ta.style.cssText = 'position:fixed;left:-9999px;top:0';
        d.body.appendChild(ta); ta.select();
        try { d.execCommand('copy'); done(); } catch (err) { toast2('复制失败，请长按手动复制'); }
        setTimeout(() => ta.remove(), 300);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(all).then(done).catch(fallback);
      } else { fallback(); }
    };
  }

  function renderSettings() {
    const st = w.API.status;
    const badge = (v) => v === 'ok' ? '<span class="badge ok">在线</span>'
      : v === 'fail' ? '<span class="badge bad">异常</span>' : '<span class="badge">待连接</span>';

    $('#setBody').innerHTML = `
      <div class="set-card">
        <div class="set-row"><div><b>界面主题</b><span>深色适合盯盘，浅色适合白天与打印截图</span></div>
          <div class="thm-seg">
            <button data-thm="dark" class="${S.theme === 'dark' ? 'on' : ''}">深色</button>
            <button data-thm="light" class="${S.theme === 'light' ? 'on' : ''}">浅色</button>
          </div></div>
        <div class="set-row"><div><b>异动弹窗</b><span>右上角浮层提示，任何页面都能看到</span></div>
          <button class="sw ${S.toastOn ? 'on' : ''}" data-sw="toast"><i></i></button></div>
        <div class="set-row"><div><b>S 级全屏弹窗</b><span>关闭后仅保留声音、横幅与列表高亮</span></div>
          <button class="sw ${S.modalOn ? 'on' : ''}" data-sw="modal"><i></i></button></div>
      </div>

      <div class="set-card">
        <div class="set-card-h">通知与提醒</div>
        <div class="set-row"><div><b>预警通知</b><span>S 级快讯 / 异动 / 股价提醒的系统弹窗，可独立开关</span></div>
          <button class="sw ${S.notify ? 'on' : ''}" data-sw="notify"><i></i></button></div>
        <div class="set-row"><div><b>通知内嵌分时图</b><span>异动 / 股价预警通知展开后显示分时缩略图；取不到图自动回落纯文字</span></div>
          <button class="sw ${store.get('mm_notif_chart', true) ? 'on' : ''}" data-sw="notifchart"><i></i></button></div>
        <div class="set-row"><div><b>S 级快讯</b><span>黑天鹅警报的声音 / 震动</span></div>
          <div class="ap-pair">
            <span class="ap-it"><i>声音</i><button class="sw sm ${alertPrefs('s').sound ? 'on' : ''}" data-atype="s" data-ap="sound"><i></i></button></span>
            <span class="ap-it"><i>震动</i><button class="sw sm ${alertPrefs('s').vib ? 'on' : ''}" data-atype="s" data-ap="vib"><i></i></button></span>
          </div></div>
        <div class="set-row"><div><b>异动提醒</b><span>异动看板提醒的声音 / 震动</span></div>
          <div class="ap-pair">
            <span class="ap-it"><i>声音</i><button class="sw sm ${alertPrefs('anom').sound ? 'on' : ''}" data-atype="anom" data-ap="sound"><i></i></button></span>
            <span class="ap-it"><i>震动</i><button class="sw sm ${alertPrefs('anom').vib ? 'on' : ''}" data-atype="anom" data-ap="vib"><i></i></button></span>
          </div></div>
        <div class="set-row"><div><b>股价预警</b><span>自设预警触发的声音 / 震动</span></div>
          <div class="ap-pair">
            <span class="ap-it"><i>声音</i><button class="sw sm ${alertPrefs('price').sound ? 'on' : ''}" data-atype="price" data-ap="sound"><i></i></button></span>
            <span class="ap-it"><i>震动</i><button class="sw sm ${alertPrefs('price').vib ? 'on' : ''}" data-atype="price" data-ap="vib"><i></i></button></span>
          </div></div>
        <div class="set-row"><div><b>发送测试通知</b><span>按「S 级快讯」的声音/震动开关发一条模拟通知，即时检验效果</span></div>
          <button class="mini-btn" id="btnTestNotify">测试</button></div>
        <div class="set-row"><div><b>5 秒后测试后台通知</b><span>点完立刻切到后台或锁屏。5 秒后应响铃 + 震动 + 通知栏；计时在 APP 原生层，不受网页定时器冻结影响。没响＝后台进程被系统冻结，去「后台防杀」设为无限制</span></div>
          <button class="mini-btn" id="btnTestDelayed">5 秒</button></div>
        <div class="set-row"><div><b>模拟异动 AI 归因</b><span>点后跳到异动看板，模拟一次黄金急跌并触发归因：观察「AI归因中…→AI角标」状态流转，同时验证通知栏 2.5 秒合并窗口（通知会带归因摘要）</span></div>
          <button class="mini-btn" id="btnMockAnomaly">模拟</button></div>
        <div class="set-row"><div><b>后台防杀</b></div>
          <button class="mini-btn" id="btnBattery">去设置</button></div>
      </div>

      <div class="set-card">
        <div class="set-row"><div><b>标级纠错</b></div>
          <em class="fix-n${fixStore.list.length ? ' on' : ''}">${fixStore.list.length} 条</em></div>
        <div class="set-row"><div><b>纠错单</b></div>
          <span class="fix-btns"><button class="mini-btn" id="fixCopy"${fixStore.list.length ? '' : ' disabled'}>复制修复指令</button></span></div>
        ${fixStore.list.length ? `<div class="set-row col"><div class="fix-prev">${fixStore.list.slice(0, 8).map(x =>
          `<div class="fix-prev-i"><b>${esc(x.to)}←${esc(x.from)}</b><span>${esc(String(x.title || '').slice(0, 44))}</span>`
          + `<i>${esc(x.reason || '未填原因')}</i></div>`
        ).join('')}${fixStore.list.length > 8 ? `<div class="fix-prev-i more">…另有 ${fixStore.list.length - 8} 条</div>` : ''}</div></div>` : ''}
        <div class="set-row"><div><b>清空纠错单</b></div>
          <button class="mini-btn danger" id="fixClear"${fixStore.list.length ? '' : ' disabled'}>清空</button></div>
      </div>

      <div class="set-card">
        <div class="set-card-h">崩溃日志</div>
        <div class="set-row"><div><b>查看崩溃日志</b><span>渲染进程崩溃 / 异常退出的留档（原生 crash_last + crash_trace + 页面脚本错误）。系统回收渲染进程（黑屏闪退但无通知）也会在此留档</span></div>
          <button class="mini-btn" id="btnCrashLog">查看</button></div>
        <div class="set-row col" id="crashLogBox" hidden></div>
      </div>

      <div class="set-card">
        <div class="set-row"><div><b>异动矩阵展示</b><span>按大小：异动越大的方块越大、排得越靠前（默认）；按颜色：等大方块用底色深浅表达强度</span></div>
          <div class="thm-seg">
            <button data-mxm="size" class="${S.mxMode === 'size' ? 'on' : ''}">按大小</button>
            <button data-mxm="color" class="${S.mxMode === 'color' ? 'on' : ''}">按颜色</button>
          </div></div>
        <div class="set-row col">
          <div><b>监控池与实际阈值</b></div>
          <div class="pool-list">${U.RADAR.map(r => {
            const st = radar && radar.state && radar.state[r.k];
            const live = st ? st.thr : null;
            const src = st ? st.thrSrc : '';
            const dyn = src === 'adaptive' || src === 'blend';
            const winTxt = st ? (st.win || 5) + 'm' : '5m';
            return `<div class="pool-i"><span>${esc(U.name(r.k))}</span>
              <em title="1 分钟 / 5 分钟 / 30 分钟三档标定阈值">${r.t1.toFixed(2)}·${r.t5.toFixed(2)}·${r.t30.toFixed(2)}</em>
              <b class="${dyn ? 'dyn' : ''}" title="${dyn ? '动态阈值（已累积 ' + (st.thrScaleDays || 0) + ' 个交易日样本）· 当前生效尺度 ' + winTxt : '静态标定先验 · 当前生效尺度 ' + winTxt}">${live != null ? live.toFixed(2) + '%' : r.t5.toFixed(2) + '%'}</b>
              <i class="${(radar && radar.state[r.k] && (radar.state[r.k].status === 'unattributed')) ? 'hot' : ''}">${(radar && radar.state[r.k]) ? (ST_TEXT[radar.state[r.k].status] || '') : '--'}</i>
            </div>`;
          }).join('')}</div>
        </div>
        <div class="set-row"><div><b>立即自检</b><span>手动点亮一次「未归因异动」红灯，确认提醒链路通畅</span></div>
          <button class="mini-btn" id="demoAlarm">触发</button></div>
      </div>

      <div class="set-card">
        <div class="set-row"><div><b>东财批量报价</b><span>push2 快照（一次请求拿全部品种的价格/涨跌）</span></div>${badge(st.em)}</div>
        <div class="set-row"><div><b>分时 / K线</b><span>东财历史接口（push2his → push2 → 服务端代理）；美股指数另走 CNBC。这里异常＝点进详情看不到图</span></div>${badge(st.emHis)}${st.lastErr ? `<em class="set-err" title="${esc(st.lastErr)}">${esc(String(st.lastErr).slice(0, 40))}</em>` : ''}</div>
        <div class="set-row"><div><b>VIX 恐慌指数</b><span>${st.cboe === 'ok'
          ? 'CBOE 官方 CDN · 延迟 15 分钟（指数本身即延迟报价）'
          : 'CBOE 官方 CDN（不开放跨域，浏览器版需代理通道；APK 版内置直取）'}</span></div>${badge(st.cboe)}</div>
        <div class="set-row"><div><b>加密行情</b><span>${st.binance === 'ok' && st.bnAlt ? '币安不可达，已自动切 OKX / 火币' : '币安多域名 + OKX / 火币兜底'}</span></div>${badge(st.binance)}</div>
        <div class="set-row"><div><b>链上价格</b><span>DexScreener 池子价 + Hyperliquid 暗盘（CEX 交叉校验）</span></div>${badge(
          (st.dex === 'ok' || st.hl === 'ok') ? 'ok' : (st.dex === 'fail' || st.hl === 'fail') ? 'fail' : 'unknown'
        )}</div>
        <div class="set-row col"><div><b>代理通道（跨境中转）</b><span>${(() => {
          const ph = w.LiveNews && typeof w.LiveNews.proxyHealth === 'function' ? w.LiveNews.proxyHealth() : [];
          if (!ph.length) return '未启用 —— 当前所有源都走直连';
          const live = ph.filter(x => !x.cooling).length;
          return `${live}/${ph.length} 个通道可用 · ` + ph.map(x =>
            `${x.id}${x.cooling ? '(冷却)' : x.ok ? '✓' : x.fail ? '✕' : '?'}`).join(' · ')
            + '。财联社 / KZG / 川普言论 这几个站没有 CORS 头，必须经中转；'
            + '国内网络下 r.jina.ai 常被墙，会自动改用其他镜像，全挂时这几个源标失败，不影响其余源。';
        })()}</span></div></div>
        <div class="set-row"><div><b>快讯源</b><span>${(() => {
          const det = srcDetailList();
          if (!det.length) return '未接入 —— 本终端不提供任何伪造新闻兜底，检查网络后自动恢复';
          const okN = det.filter(x => x.ok).length;
          return `${okN}/${det.length} 个源本轮可用 · ` + det.map(x => x.name).join(' · ');
        })()}</span></div>
          <span class="badge ${S.flashState === 'live' ? 'ok' : 'bad'}">${S.flashState === 'live' ? '实时' : '未接入'}</span></div>
        <div class="set-row"><div><b>博主源</b><span>${(() => {
          const det = srcDetailList().filter(x => /KZG|川普/.test(x.name));
          if (!det.length) return '口罩哥KZG（老虎社区）、川普社媒：尚未抓取';
          const okN = det.filter(x => x.ok).length;
          return '口罩哥KZG（老虎社区）、川普社媒（X/Truth Social 镜像）—— 只放行 S / A 级；'
            + (okN === det.length ? '本轮两个源都取到了。'
              : okN ? '本轮 ' + okN + '/' + det.length + ' 个可用，其余需中转通道（APK 版内置直取）。'
                : '两个源都需要中转通道：它们不开放跨域，浏览器版取不到，APK 版可直取。');
        })()}</span></div>
          <span class="badge ${(() => {
            const det = srcDetailList().filter(x => /KZG|川普/.test(x.name));
            if (!det.length) return '';
            const okN = det.filter(x => x.ok).length;
            return okN === det.length ? 'ok' : okN ? '' : 'bad';
          })()}">${(() => {
            const det = srcDetailList().filter(x => /KZG|川普/.test(x.name));
            if (!det.length) return '待抓取';
            const okN = det.filter(x => x.ok).length;
            return okN === det.length ? '已接入' : okN ? '部分可用' : '需中转';
          })()}</span></div>
        ${srcDetailList().length ? `<div class="set-row col">
          <div><b>逐源状态（本轮实抓）</b><span>✓ = 抓通并给出条数，✕ = 该源不可用并附原因。失败源下轮自动重试。</span>
          ${renderSrcList()}
          <span style="margin-top:6px">原始 ${S.liveStats.fetched} 条 → 入库 ${S.liveStats.kept} 条（S ${S.liveStats.s} / A ${S.liveStats.a} / B ${S.liveStats.b || 0}），丢弃 ${S.liveStats.filtered} 条</span></div>
        </div>` : ''}
      </div>

      <div class="set-card">
        <div class="set-row"><div><b>清空本地偏好</b><span>行情自选、阈值、提醒开关全部恢复默认</span></div>
          <button class="mini-btn danger" id="resetAll">重置</button></div>

      </div>

      <div id="acctHost"></div>

      <div class="set-foot">异动看板 · MACRO PULSE · 突发快讯 × 资产瞬时映射 × 事件追踪</div>`;
    if (w.MPAccount && typeof w.MPAccount.refresh === 'function') {
      try { w.MPAccount.refresh($('#acctHost')); } catch (e) {}
    }
  }

  /* ---------------- 详情面板 ---------------- */
  let chart = null;

  /* 暗盘 / 链上 —— 内联面板
   * v150 用户口径（图5）：「这个页面不需要显示盘后价，只要显示暗盘跟链上价；
   *   如果同时有暗盘和链上两个价格，要分别显示」。
   * 所以这里彻底不渲染 ex（盘前/盘后），只渲染：
   *   ① 暗盘 = Hyperliquid RWA 永续（S.alt, kind=hl）
   *   ② 链上 = DexScreener DEX 现货池（S.dexAlt, kind=dex）
   * 两者数据源不同、价格天然不同，各自一行，谁也不盖谁。 */
  function extBodyHTML(key, alt, ex) {
    const a = U.get(key);
    const rows = [];
    const withUnit = (px) => {
      if (px == null) return '--';
      return (a && a.unit && a.unit !== 'USD') ? U.fmt(key, px) + ' ' + a.unit : U.fmt(key, px);
    };
    const spOf = (sp) => (sp != null)
      ? ` <b class="${sp >= 0 ? 'up' : 'down'}">${sp >= 0 ? '+' : ''}${sp.toFixed(2)}%</b>` : '';
    /* v528：主显示 = 暗盘/链上相对自身24h涨跌（市场标准口径）；
     * 基差保留在 ext-meta 灰字里供细看，不占主视觉。pj.pct(PTS)仍是真涨跌幅。 */
    const pctOf = (v) => (v != null)
      ? ` <b class="pct24 ${v >= 0 ? 'up' : 'down'}">${v >= 0 ? '+' : ''}${v.toFixed(2)}%</b>` : '';
    const basisOf = (sp) => (sp != null)
      ? `基差${sp >= 0 ? '+' : ''}${sp.toFixed(2)}%` : '';
    /* v529：基差做成独立徽章常驻主行（APP无hover，必须一眼可见），
     * 不再埋在灰字说明末尾。中性灰底、与24h涨跌色区分。 */
    const basisBadge = (sp) => (sp != null)
      ? `<span class="basis-badge" title="基差：相对主报价的偏离，非涨跌幅">基差${sp >= 0 ? '+' : ''}${sp.toFixed(2)}%</span>` : '';
    /* v535【低流动性提示】日量<$10万的暗盘池，一笔散户单就能砸出大波动，
     * 24h涨跌易被单一交易主导。不隐藏（休市时仍是唯一7×24参考），只加灰字提示。 */
    const THIN_VOL = 100000;
    const thinBadge = (vol) => (vol != null && vol > 0 && vol < THIN_VOL)
      ? `<span class="thin-badge" title="日成交量仅 $${Math.round(vol).toLocaleString()}，薄池波动可能被单笔交易主导">低流动性</span>` : '';
    // ⓪ 日股夜盤PTS（Japannext J-Market）
    const pj = S.pts[key];
    if (pj) {
      rows.push(
        `<div class="ext-row"><span class="ext-tag ext-pts">夜盤PTS</span>`
        + `<span class="ext-val">${withUnit(pj.price)}${spOf(pj.pct)}</span>`
        + `<span class="ext-meta">Japannext J-Market 夜間取引（17:00–06:00 JST）· 相对东证收盘</span></div>`
      );
    }
    // ① 暗盘（Hyperliquid）
    const dark = (alt && alt.kind === 'hl') ? alt : null;
    if (dark) {
      /* v64：跨市场 ADR/GDR（SKHX / TSM / SMSN…）不是本币挂牌，
       * 价格与本地股价量级不同（TSM 还是 1:5），必须写清标的与币种。 */
      const darkPct = (dark.sinceClose != null) ? pctOf(dark.sinceClose)
        : (dark.chg24h != null ? pctOf(dark.chg24h) : '');
      const darkMeta = (dark.sinceClose != null) ? ' · 较收盘（自最近一次美股常规收盘）'
        : (dark.chg24h != null ? ' · 24h为自身涨跌' : '');
      if (dark.adr) {
        rows.push(
          `<div class="ext-row"><span class="ext-tag ext-dark">暗盘</span>`
          + `<span class="ext-val">$${dark.price.toFixed(2)}${darkPct}${basisBadge(dark.spread)}${thinBadge(dark.vol24h)}</span>`
          + `<span class="ext-meta">Hyperliquid ${esc(dark.adr.label)}(${esc(dark.sym)}) · ${dark.fxNote ? esc(dark.fxNote) + '（联系汇率7.8近似）' : '美元计价，未换算本币'}${dark.chg24h != null ? ' · 24h为自身涨跌' : ''}</span></div>`
        );
      } else {
        rows.push(
          `<div class="ext-row"><span class="ext-tag ext-dark">暗盘</span>`
          + `<span class="ext-val">${withUnit(dark.price)}${darkPct}${basisBadge(dark.spread)}${thinBadge(dark.vol24h)}</span>`
          + `<span class="ext-meta">Hyperliquid 暗盘池${darkMeta}</span></div>`
        );
      }
    }
    // ② 链上（DexScreener）
    const dex = (S.dexAlt && S.dexAlt[key]) || ((alt && alt.kind === 'dex') ? alt : null);
    if (dex) {
      rows.push(
        `<div class="ext-row"><span class="ext-tag ext-dex">链上</span>`
        + `<span class="ext-val">$${U.fmt(key, dex.price)}${dex.sinceClose != null ? pctOf(dex.sinceClose) : (dex.chg24h != null ? pctOf(dex.chg24h) : '')}${basisBadge(dex.spread)}</span>`
        + `<span class="ext-meta">${esc(dex.pair ? 'DEX ' + dex.pair : '链上 DEX 池子实时成交价')}${dex.fxNote ? ' · ' + esc(dex.fxNote) + '（联系汇率7.8近似）' : ''}${dex.chg24h != null ? ' · 24h为自身涨跌' : ''}</span></div>`
      );
    }
    // ③ 延展时段（既不是暗盘也不是链上的替代价，如无 hl 的韩股）
    if (alt && alt.kind === 'ext') {
      rows.push(
        `<div class="ext-row"><span class="ext-tag ext-dark">延展</span>`
          + `<span class="ext-val">${withUnit(alt.price)}${basisOf(alt.spread)}</span>`
          + `<span class="ext-meta">延展时段报价 · 相对主报价</span></div>`
      );
    }
    if (!rows.length) {
      rows.push('<div class="ext-empty">该品种暂无暗盘 / 链上数据。<br>'
        + '暗盘来自 Hyperliquid 的 RWA 永续（7×24 成交），链上来自 DexScreener 的 DEX 现货池；'
        + '美股个股通常两者都有，韩股 / 台股 / A股 没有同名链上标的。</div>');
    }
    return rows.join('');
  }

  function extPanelHTML(key) {
    const a = U.get(key);
    const alt = S.alt[key], ex = S.ext[key];
    const isCrypto = a && a.grp === 'crypto';
    const notes = isCrypto
      ? ['加密 7×24 连续交易，无传统「暗盘」；此处直接展示链上（On-chain）DEX 池子价与中心化报价的基差。',
         '当 CEX 与 DEX 价差 > 0.5% 时，通常意味着链上有大额吃单或 MEV 套利，可作为领先信号。']
      : ['暗盘 / 链上数据均已在本页内接入并实时刷新，无需跳转外部站点。',
         '暗盘 = Hyperliquid 的 RWA 永续（7×24 成交）；链上 = DexScreener 的 DEX 现货池，两者价格天然不同。',
         /* v64：按各市场真实规则重写 —— 用户自己核过市场结构，不能再用一句笼统说法。 */
         '美股：盘前 04:00–09:30 ET、盘后 16:00–20:00 ET，逐笔齐全，「盘后分时」只对美股开放。',
         '日股：东证主板没有盘前盘后，但 Japannext 的 J-Market 提供 17:00–06:00（JST）夜間PTS 连续交易，这里展示其最新成交价与東証終値比（该源无逐笔序列，不画曲线）。',
         '韩股：盘后已接入 Nextrade 애프터마켓 的真实分钟（15:40–16:00 为收盘定价单一价，16:00–20:00 连续成交，源为 Naver 分钟接口）；盘前 08:00–08:50 该源不提供，故不画。',
         '台股：没有美股式盘前盘后，盘后仅 14:00–14:30 定盘单一价且与收盘同价，故不提供盘后分时。',
         '暗盘 = Hyperliquid 的 7×24 个股永续。韩/日/台标的在链上是同公司的海外挂牌（SKHX / TSM / SMSN …），美元计价、换算比例可能不是 1:1，因此只作参考价、不与本地价格算基差。'];
    return `<div class="ext-wrap">
      <div class="ext-h">暗盘 · 链上 <span class="ext-src">页内已接入 · Hyperliquid / DexScreener / Japannext PTS</span></div>
      <div class="ext-rows">${extBodyHTML(key, alt, ex)}</div>
      <div class="ext-notes">${notes.map(n => `<p>· ${esc(n)}</p>`).join('')}</div>
    </div>`;
  }

  /* 进入「暗盘·链上」页时，确保数据已拉取再内联填充（避免空面板一闪） */
  async function renderExtInline(key) {
    const fill = () => {
      if (S.sheetKey !== key) return;
      const e2 = d.querySelector('#shExt .ext-rows');
      if (e2) e2.innerHTML = extBodyHTML(key, S.alt[key], S.ext[key]);
    };
    fill();
    const a = U.get(key);
    if (!a) return;
    const q = QuoteHub.get(key);
    const mkSpread = (px) => {
      let sp = (q && q.price) ? (px - q.price) / q.price * 100 : null;
      if (sp != null && Math.abs(sp) > 8) sp = null;
      return sp;
    };
    try {
      if (a.grp === 'crypto') {
        if (!S.alt[key]) {
          const dx = await w.API.dexQuote(key);
          if (dx && dx.price) {
            S.alt[key] = { kind: 'dex', price: dx.price, spread: mkSpread(dx.price), pair: dx.pair, at: Date.now() };
          }
        }
      } else {
        /* v150：打开「暗盘·链上」页时把暗盘与链上两条都补齐 ——
         * 用户要的是两个价格同时看到，缺哪条补哪条，不能只补暗盘。 */
        /* v64：日股先补夜盤PTS（Japannext），这是东证主板之外唯一的连续夜盘 */
        if (a.grp === 'jpstock' && !S.pts[key]) {
          try {
            const pj = await w.API.jpPtsQuote(key);
            if (pj) { S.pts[key] = pj; fill(); }
          } catch (e) {}
        }
        if (!S.alt[key] && (a.hl || a.grp === 'usstock' || a.grp === 'us'
            || (w.UNIVERSE.adrOf && w.UNIVERSE.adrOf(key)))) {
          try {
            const hp = await w.API.hlQuote(key);
            if (hp) {
              S.alt[key] = { kind: 'hl', price: hp.price, spread: hp.adr ? null : mkSpread(hp.price), at: Date.now(), sym: hp.sym, adr: hp.adr || null };
              fill();
            }
          } catch (e) {}
        }
        if (!S.dexAlt[key]) {
          try {
            const dx = await w.API.dexQuote(key);
            const off = (dx && dx.price && q && q.price) ? Math.abs(dx.price - q.price) / q.price : 0;
            if (dx && dx.price && off <= 0.5) {
              S.dexAlt[key] = { kind: 'dex', price: dx.price, spread: mkSpread(dx.price), pair: dx.pair, at: Date.now() };
              fill();
            }
          } catch (e) {}
        }
      }
    } catch (e) {}
    fill();
  }

  function relNewsHTML(key) {
    const rel = S.news.filter(n => [...(n.direct || []), ...(n.us || []), ...(n.cn || [])].some(x => x.k === key)).slice(0, 6);
    if (!rel.length) return '<div class="empty sm">暂无关联快讯</div>';
    return rel.map(n => `<div class="rel-n" data-id="${esc(n.id)}">
      <span class="lv ${LVCLS[n.level] || 'lv-b'}">${n.level}</span>
      ${liveBadge(n)}
      <div class="rel-t">${esc(plain(n.title))}<em>${hhmm(n.ts)} · ${esc(n.cat)}</em></div>
    </div>`).join('');
  }

  /* ---------------- 品种 → 消息 倒查面板 ----------------
   * 矩阵里点一个品种，直接告诉你「它最近的异动是哪些消息造成的」。
   * 找不到消息时反而更重要 —— 无消息的异动通常是资金先行或程序化触发。
   * -------------------------------------------------- */
  function jumpToNews(id) {
    const mark = (el) => {
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('flash');
      setTimeout(() => el.classList.remove('flash'), 1600);
    };
    const el = d.querySelector(`.card[data-id="${cssq(id)}"]`);
    if (el) { mark(el); return; }
    // 被筛选挡住了，先放开筛选再定位
    S.grade = 'all';
    S.topic = 'all';
    store.set('mm_grade', 'all');
    renderFeed();
    setTimeout(() => mark(d.querySelector(`.card[data-id="${cssq(id)}"]`)), 420);
  }

  function openKeyPanel(key) {
    const a = U.get(key);
    if (!a) return;
    const st = radar && radar.state && radar.state[key];
    const box = $('#keyPanel');

    const list = S.news
      .filter(n => n.live === true)
      .filter(n => Date.now() - n.ts < 12 * 3600 * 1000)
      .filter(n => (n.direct || []).some(x => x.k === key) || (n.cn || []).some(x => x.k === key))
      .sort((x, y) => y.ts - x.ts)
      .slice(0, 8);

    const head = st
      ? `${st.win || 30} 分钟 <b class="${st.chg >= 0 ? 'up' : 'down'}">${chgLabel(st)}</b> · 阈值 ${st.thr.toFixed(2)}%`
      : '等待行情数据';

    // 阈值依据：三个尺度各一条，让用户看清「为什么这条会亮」
    let thrNote = '';
    if (st) {
      const SRC_TEXT = { adaptive: '动态阈值（真实行情漂移）', blend: '动态 + 标定加权', prior: '静态标定先验' };
      const rows = (st.hits || []).map(h => {
        const on = h.ratio >= 1;
        const v = (h.chg >= 0 ? '+' : '') + h.chg.toFixed(2) + '%';
        return `<span>${h.win} 分钟 <em class="${on ? 'hot' : ''}">${v}</em>
          / 阈值 <em>${h.thr.toFixed(2)}%</em>${on ? ' · 已越线' : ''}</span>`;
      }).join('');
      thrNote = `<div class="kp-thr">
        <b>三尺度阈值（该品种专属）</b>
        ${rows || '<span>三尺度数据不足，本轮跳过判定</span>'}
        <span class="kp-thr-t">任一尺度越线即报警，5 分钟尺度用于捕捉几分钟内的闪崩/暴力拉升。
          阈值来源：${SRC_TEXT[st.thrSrc] || '静态标定'}${st.thrScaleDays ? ' · 已累积 ' + st.thrScaleDays + ' 个交易日样本' : ''}。低于此线视为日内正常波动。</span>
      </div>`;
    }

    box.innerHTML = `<div class="kp-mask"></div>
      <div class="kp-body">
        <div class="kp-h">
          <div><b>${esc(a.name)}</b><span>${head}</span></div>
          <button class="kp-x">×</button>
        </div>
        <div class="kp-sub">最近 12 小时与它直接相关的快讯 · ${list.length} 条</div>
        ${thrNote}
        <div class="kp-list">
          ${list.length ? list.map(n => `
            <button class="kp-i" data-go="${esc(n.id)}">
              <span class="lv ${LVCLS[n.level] || 'lv-b'}">${n.level}</span>
              <div>
                <p>${esc(plain(n.title))}</p>
                <em>${hhmm(n.ts)} · ${agoText(n.ts)} · ${esc(n.cat)}</em>
              </div>
            </button>`).join('')
            : `<div class="kp-none">最近 12 小时没有直接相关消息
                <span>这类「无消息异动」往往是资金先行或程序化触发，值得盯</span></div>`}
        </div>
        <button class="kp-full" data-full="${esc(key)}">看完整走势 →</button>
      </div>`;
    box.className = 'keyp on';
    /* 品种倒查面板同样支持「点任意处关闭」。 */
    bindTapClose(box, '.kp-body', () => { box.className = 'keyp'; box.innerHTML = ''; });

    box.onclick = (e) => {
      const close = () => { box.className = 'keyp'; box.innerHTML = ''; };
      if (e.target.closest('.kp-mask') || e.target.closest('.kp-x')) { close(); return; }
      const full = e.target.closest('[data-full]');
      if (full) { const k = full.dataset.full; close(); openSheet(k); return; }
      const go = e.target.closest('[data-go]');
      if (go) { const id = go.dataset.go; close(); switchTab('feed'); jumpToNews(id); }
    };
  }

  /* ---------------- 快讯详情 ----------------
   * 卡片上只有标题，「到底发生了什么」看不了。详情页给四件事：
   *   1) 完整正文（源里带的全文段，不再截断成两行）
   *   2) 影响链：类别 → 直接标的 → A股映射
   *   3) 真实影响：消息前后 1 分钟走势 + 幅度，逐个品种并排
   *   4) 同期相关快讯，可以一路点下去
   * 落不到品种的「全局事件」，改看四个风险偏好探针（美股/美债/黄金/美元）。
   * ------------------------------------------ */
  const MACRO_PROBE = [{ k: 'SPX' }, { k: 'US10Y' }, { k: 'GOLD' }, { k: 'DXY' }];

  // 详情页用的大号走势图：虚线 = 消息发布时刻
  function sparkBig(spark, up) {
    if (!spark || spark.length < 4) return '<div class="ns-ph">分钟线还没覆盖到这条消息</div>';
    const W = 300, H = 58, P = 7;
    const vs = spark.map(p => p.v).concat([0]);
    let mx = Math.max.apply(null, vs), mn = Math.min.apply(null, vs);
    if (mx - mn < 1e-9) { mx = 0.05; mn = -0.05; }
    const x = i => P + (i / (spark.length - 1)) * (W - P * 2);
    const y = v => H - P - ((v - mn) / (mx - mn)) * (H - P * 2);
    const dd = spark.map((p, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(p.v).toFixed(1)).join(' ');
    const mi = spark.findIndex(p => p.i === 0);
    const zero = y(0).toFixed(1);
    const col = up ? 'var(--up)' : 'var(--down)';
    return `<svg class="ns-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
      <line x1="0" y1="${zero}" x2="${W}" y2="${zero}" stroke="var(--hair2)" stroke-width="1" vector-effect="non-scaling-stroke"/>
      ${mi >= 0 ? `<line x1="${x(mi).toFixed(1)}" y1="0" x2="${x(mi).toFixed(1)}" y2="${H}" stroke="var(--tx3)" stroke-width="1" stroke-dasharray="3 3" vector-effect="non-scaling-stroke"/>` : ''}
      <path d="${dd}" fill="none" stroke="${col}" stroke-width="1.8" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
    </svg>`;
  }

  function nsChips(list, label) {
    if (!list || !list.length) return '';
    return `<div class="ns-sec">
      <div class="ns-sec-h">${label}</div>
      <div class="ns-chips">${list.map(x => {
        const a = U.get(x.k); if (!a) return '';
        const q = QuoteHub.get(x.k);
        return `<button class="ns-chip qrow" data-k="${esc(x.k)}">
          <span class="ns-chip-n">${esc(a.short || a.name)}</span>
          <b class="qpx" data-k="${esc(x.k)}">${q && q.price != null ? U.fmt(x.k, q.price) : '--'}</b>
          <i class="qp" data-k="${esc(x.k)}">${q ? U.changeLabel(x.k, q) : '--'}</i>
        </button>`;
      }).join('')}</div>
    </div>`;
  }

  async function openNews(id) {
    const n = S.news.find(x => x.id === id);
    if (!n) return;
    S.curNews = n;
    const box = $('#newsSheet');
    box.className = 'nsheet on';
    syncLock();
    box.scrollTop = 0;
    /* 【需求 3】快讯详情小窗也能「点任意处关闭」，不用非得找右上角那个 ✕。
     * 正文区（.ns-scroll）是滚动容器，用滚动距离区分「滑动阅读」与「轻点关闭」。 */
    bindTapClose(box, '.ns-scroll', closeNews);

    const keys = [].concat(n.direct || [], n.us || [], n.cn || []).map(x => x.k);
    if (n.noAsset) MACRO_PROBE.forEach(x => keys.push(x.k));
    QuoteHub.refresh(Array.from(new Set(keys)));

    const tps = w.TOPICS.of(n);
    const probe = n.noAsset ? Object.assign({}, n, { direct: MACRO_PROBE }) : n;

    const shell = (bodyHTML) => `<div class="ns-mask"></div>
      <div class="ns-body">
        <div class="ns-h">
          <div class="ns-meta">
            <span class="lv ${LVCLS[n.level] || 'lv-b'}">${n.level}</span>
            <span class="c-cat">${esc(n.cat)}</span>
            ${n.noAsset ? '<span class="c-macro">全局</span>' : ''}
            ${liveBadge(n)}
            <em>${hhmm(n.ts)} · ${agoText(n.ts)}</em>
            <button class="ns-x" aria-label="关闭">✕</button>
          </div>
          <h2 class="ns-title">${esc(plain(n.title))}</h2>
            <div class="ns-by">${srcHTML(n, 'ns-src-link')}${tps.length ? ' · ' + tps.map(t => esc(w.TOPICS.label(t))).join(' / ') : ''}</div>
        </div>
        <div class="ns-scroll">${bodyHTML}</div>
      </div>`;

    /* v411【秒开】正文立即渲染，不再 await 走势拉取（原来这里 await NewsVerify.check
     * 要 2~5 秒，整条新闻卡在「正在拉取真实走势…」）。走势改为正文渲染后异步补，
     * 且只在该消息确实打出明显波动（verdict=clear/violent）时才插进详情；
     * flat（几乎没动）一律不显示，不再占版面。 */
    const needVerify = (n.live === true);   // 演示条目没有真实发布时间，不做行情归因

    // 正文：源里的 brief 已经是「去掉标题后的全文段」，直接整段给
    const body = (n.brief || '').trim();
    // 来源链接：有原文给原文（站内小窗打开），没有就给该源的频道页，并说清楚
    const chUrl = srcChannelOf(n.src);
    const srcLink = n.url
      ? srcButton(n.url, '查看原文（站内小窗）', 'in')
      : (chUrl
        ? srcButton(chUrl, '该源未提供原文链接 · 去 ' + (n.src || '').split(' / ')[0] + ' 快讯频道页核实')
        : '');
    // 演示条目额外挂一条醒目的说明，避免被当成真新闻读
    const demoNotice = n.demo
      ? `<div class="ns-demo-note"><b>演示数据 · 非真实新闻</b><span>这条内容是为演示界面而编造的占位样本，不对应任何真实事件、真实机构或真实行情，也不参与任何行情归因计算。</span></div>`
      : (n.live !== true
        ? `<div class="ns-demo-note sample"><b>示例条目 · 来源未标记为真实抓取</b><span>该条目没有「实时抓取」标记，可能是历史残留或示例内容。引用前请自行核实。</span></div>`
        : '');
    const bodyHTML = demoNotice
      + (body
        ? `<div class="ns-text">${briefHTML(body)}</div>${srcLink}`
        : `<div class="ns-text ns-text-empty">该来源只推了标题，没有正文段。可以看下面的影响链和真实走势判断影响。</div>${srcLink}`)
      /* 【中英对照】推文 / 博主原话整段贴出英文原文 —— 用户口径：
       * 「如果翻译出错了，我还可以看英文」。译文在上、原文在下，一眼可核。
       * 翻译没成功时 titleEn === title，此时不重复。 */
      + (n.titleEn && String(n.titleEn).trim() !== String(n.title || '').trim()
          && /川普言论|口罩哥KZG/.test(String(n.src || ''))
        ? `<div class="ns-sec ns-en">
            <div class="ns-sec-h">英文原文 <u>未经改动的原话，便于核对译文</u></div>
            <div class="ns-en-text">${esc(plain(n.titleEn))}</div>
          </div>`
        : '')
      /* 全文区：只在「这条快讯本身太短（<120 字，基本只有标题）」时才去源站补。
       * 财联社 / 金十 / 见闻的快讯正文本来就是完整一条，再抓一次纯属浪费，
       * 还会让详情页长时间挂着「正在提取…」。 */
      + (n.url && n.live === true && body.length < 120
        ? `<div class="ns-sec ns-full" data-full="${esc(n.url)}">
            <div class="ns-sec-h">全文 <u>来自源站原文，正在提取…</u></div>
            <div class="ns-ftext"><div class="ns-loading">正在读取 ${esc(hostOf(n.url))} 的原文正文…</div></div>
          </div>`
        : '');

    const chainHTML = (n.chain && n.chain.length)
      ? `<div class="ns-sec">
          <div class="ns-sec-h">影响链${n.demo ? '（演示占位，非真实传导关系）' : ''}</div>
          <div class="ns-chain">${n.chain.map((x, i) => `<span class="ns-ch ${i === 0 ? 'first' : ''}">${esc(x)}</span>`).join('')}</div>
        </div>` : '';

    /* v411：走势区改为占位锚点——正文先秒开，异步结果回来后再决定插不插。
     * noAsset 的「影响面」是纯静态文案、不依赖行情，直接渲染。 */
    const impHTML = n.noAsset
      ? `<div class="ns-sec">
          <div class="ns-sec-h">影响面</div>
          <p class="ns-note">这条消息没有落到单一品种，也没有可以直接对照的分钟线。它改变的是整体风险偏好 —— 通常体现为美股承压、美债收益率下行、黄金走强、美元走弱这类「组合式」反应。</p>
        </div>`
      : (needVerify ? '<div id="nsVerifySlot"></div>' : '');

    // 相关快讯：同类别 + 共享标的，各取最近几条
    const keySet = new Set(keys);
    const rel = S.news
      .filter(x => x.id !== n.id)
      .map(x => {
        const shared = [].concat(x.direct || [], x.cn || []).filter(y => keySet.has(y.k)).length;
        const score = (x.cat === n.cat ? 2 : 0) + Math.min(3, shared);
        return { x, score };
      })
      .filter(o => o.score > 0)
      .sort((a, b) => (b.score - a.score) || (b.x.ts - a.x.ts))
      .slice(0, 5)
      .map(o => o.x);

    const relHTML = rel.length ? `<div class="ns-sec">
      <div class="ns-sec-h">同期相关</div>
      <div class="ns-rel">${rel.map(x => `
        <button class="ns-rel-i" data-news="${esc(x.id)}">
          <span class="lv ${LVCLS[x.level] || 'lv-b'}">${x.level}</span>
          ${liveBadge(x)}
          <div><p>${esc(plain(x.title))}</p><em>${hhmm(x.ts)} · ${esc(x.cat)}</em></div>
        </button>`).join('')}</div>
    </div>` : '';

    box.innerHTML = shell(
      bodyHTML + chainHTML
      + nsChips(n.direct, '直接关联标的')
      + nsChips(n.us, '美股映射')
      + nsChips(n.hk, '港股映射')
      + nsChips(n.cn, 'A股映射')
      + impHTML + relHTML
      + `<div class="ns-foot">${esc(n.src)} · ${hhmm(n.ts)} 发布 · 共 ${S.news.length} 条在库</div>`
    );

    /* v552【点开即译】存量条目（翻译上线前抓的、或标题中文但正文英文的）brief 还是英文原文。
     * 打开详情页时按需翻一次，翻完就地替换正文并写回池子 —— 否则用户只能对着英文正文看。
     * 只处理「汉字 < 4 且确有英文」的条目，纯中文零开销；翻译结果走服务端智谱缓存。 */
    try {
      const _b = String(body || '');
      const _cjk = (_b.match(/[\u4e00-\u9fa5]/g) || []).length;
      if (_b && _cjk < 4 && /[A-Za-z]{4}/.test(_b) && w.NewsZH && w.NewsZH.toZh) {
        w.NewsZH.toZh(_b.slice(0, 1500)).then(zh => {
          if (!zh) return;
          if ((String(zh).match(/[\u4e00-\u9fa5]/g) || []).length < 6) return;
          if (n.brief !== _b) return;            // 期间已被别的流程改过，不覆盖
          n.briefEn = n.briefEn || _b;
          n.brief = zh;
          try {
            if (box.className === 'nsheet on' && S.curNews === n) {
              const el = box.querySelector('.ns-text');
              if (el && el.textContent.trim() === _b.trim()) el.textContent = zh;
            }
          } catch (e) {}
          try { poolSync(); } catch (e) {}
        }).catch(() => {});
      }
    } catch (e) {}

    /* v411【走势异步补插】正文已秒开，这里才慢慢拉走势。
     * 用户口径：只有「触发该品种异动」（violent/clear，即 hit>0）才显示走势区；
     * flat / 几乎没动 → 整块不显示，不再占版面。 */
    if (needVerify) {
      w.NewsVerify.check(probe).then(rr => {
        // 窗口已关 / 已切到别的新闻 → 丢弃结果，防止串场
        if (box.className !== 'nsheet on' || S.curNews !== n || S.news.indexOf(n) < 0) return;
        const slot = box.querySelector('#nsVerifySlot');
        if (!slot) return;
        if (!rr || !rr.items || !rr.items.length || !rr.hit || rr.verdict === 'flat') {
          slot.remove();
          return;
        }
        // 只渲染真正触发异动的品种（moved），"几乎没动"的不再占用版面
        const moved = rr.items.filter(it => it.moved);
        const rows = moved.map(it => {
          const f = w.NewsVerify.fmt(it);
          const pre = (it.pre != null && Math.abs(it.pre) >= w.NewsVerify.scaleOf(it.k).clear
            && Math.sign(it.pre) === Math.sign(it.chg))
            ? '<i class="ns-pre">抢跑</i>' : '';
          return `<div class="ns-imp-r">
            <div class="ns-imp-h">
              <span class="ns-imp-n">${esc(f.name)}${pre}</span>
              <b class="${f.up ? 'up' : 'down'}">${f.text}</b>
              <em>${it.violent ? '剧烈异动' : '有效波动'}</em>
            </div>
            ${sparkBig(it.spark, f.up)}
          </div>`;
        }).join('');
        slot.innerHTML = `<div class="ns-sec">
          <div class="ns-sec-h">消息后 5 分钟的真实走势${n.noAsset ? '（风险偏好四探针）' : ''}
            <u>${rr.partial ? '数据还在积累' : rr.label + ' · 最大 ' + (rr.maxTxt || '')}</u></div>
          <div class="ns-imps">${rows}</div>
          <p class="ns-note">虚线是消息发布的那一刻。曲线在虚线之前就已经同向跑，说明资金抢跑；虚线之后才拉，才是这条消息打的。</p>
        </div>`;
      }).catch(() => {
        const slot = box.querySelector('#nsVerifySlot');
        if (slot) slot.remove();
      });
    }

    // 全文异步填充：不阻塞首屏，取到就贴进「全文」区
    const fullEl = box.querySelector('.ns-full');
    if (fullEl && n.url) loadFullText(fullEl, n.url);
  }

  /** 把源站正文贴进详情页的「全文」区 */
  function loadFullText(el, url) {
    const want = url;
    (w.LiveNews && w.LiveNews.readable ? w.LiveNews.readable(want) : Promise.resolve(''))
      .then(text => {
        if (!el.isConnected || el.dataset.full !== want) return;
        const box = el.querySelector('.ns-ftext');
        const head = el.querySelector('.ns-sec-h u');
        if (!box) return;
        if (!text) {
          el.hidden = true;      // 取不到就不占版面，正文段已经够读
          return;
        }
        /* 源站原文可能是**整页 HTML**（用户截图：详情页「全文」区显示
         * <!DOCTYPE html><html class=""><head><meta charset="utf-8">… 一坨源码）。
         * readable() 拿到的是页面源码，这里必须剥干净再渲染；剥完为空就整块隐藏。 */
        const cleanText = (w.LiveNews && typeof w.LiveNews._stripHtml === 'function')
          ? w.LiveNews._stripHtml(text) : text;
        if (!cleanText || cleanText.length < 20) {
          el.hidden = true;
          return;
        }
        // 正文段和全文高度重复时只留全文，避免同一段话出现两遍
        const brief = (el.parentNode && el.parentNode.querySelector('.ns-text')) ?
          (el.parentNode.querySelector('.ns-text').textContent || '') : '';
        const dup = brief.length > 40 && cleanText.indexOf(brief.trim().slice(0, 40)) >= 0;
        if (dup) {
          const bt = el.parentNode.querySelector('.ns-text');
          if (bt) bt.hidden = true;
        }
        if (head) head.textContent = '源站原文 · ' + cleanText.length + ' 字';
        box.innerHTML = `<div class="lv-text">${esc(plain(cleanText)).replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>')}</div>`;
      })
      .catch(() => { el.hidden = true; });
  }

  /* 统一管理 body 滚动锁。
   * 现在弹层可以叠开（行情面板上再开快讯详情小窗），如果每处各自
   * add/remove 'locked'，关掉上层会把下层的锁也解掉，页面在底层还开着
   * 的时候就能滚了 —— 观感上像「卡住一层透明膜」。改成按当前实际打开的
   * 弹层数量统一算。 */
  function syncLock() {
    const any = ['#sheet', '#newsSheet', '#linkView', '#keyPanel', '#picker']
      .some(sel => {
        const el = d.querySelector(sel);
        return el && (el.classList.contains('on') || el.className.indexOf(' on') >= 0);
      });
    if (any) d.body.classList.add('locked');
    else d.body.classList.remove('locked');
  }

  function closeNews() {
    const box = $('#newsSheet');
    box.className = 'nsheet';
    box.innerHTML = '';
    syncLock();
  }

  /* ---------------- 站内原文小窗 ----------------
   * 用户诉求：「点链接不要跳到浏览器、也不要开新页面，就在这个 H5 里开一个
   *   小窗显示原链接的内容，小窗有个叉可以关掉。」
   *
   * 实现分两层，自适应：
   *   ① 先嵌 iframe —— 站点允许被嵌（无 X-Frame-Options / CSP frame-ancestors）
   *      就直接显示原页面，和点开一模一样；
   *   ② 站点禁止嵌入（财联社等常见）→ 自动切到「正文」模式，用只读代理把
   *      原文转成纯文本渲染，仍然是原链接里的内容，仍在同一个页面里。
   *   底部永远留一个「在浏览器打开」的兜底 —— 有些页面（需要登录/重交互）
   *   嵌进来也不好用。
   */
  const LINK = { on: false, url: '', mode: 'frame', title: '', src: '' };

  function openLink(url, title, src, body, isChannel) {
    const u = String(url || '');
    if (!/^https?:\/\//i.test(u)) return;
    const box = $('#linkView');
    if (!box) return;
    LINK.on = true; LINK.url = u; LINK.title = title || u; LINK.src = src || '';
    LINK.body = String(body || '').trim();
    LINK.channel = !!isChannel;
    /* 默认给「正文」而不是原页面：
     * 国内财经站（东财 / 财联社 / 新浪 / 见闻 / 金十）几乎全部用
     * X-Frame-Options + CSP 禁止嵌入，而且被拒时 iframe 照样会触发 onload，
     * 根本没法用 onload 判断 —— 用户看到的就是一片白。
     *
     * 正文优先用「这条快讯本身抓到的全文」：
     * 财联社 / 金十 / 见闻的快讯正文本身就是完整一条，直接贴即可，
     * 不依赖任何代理，也不消耗额度。只有这条只有标题时，
     * 才去网上补（见 paintLinkMode）。 */
    /* 频道页（该源没给这条的原文）没有「正文」可言，直接开原页面；
     * 允许嵌入就正常显示，不允许就由页面底部的说明兜住。 */
    LINK.mode = LINK.channel ? 'frame' : 'text';
    box.className = 'lview on';
    /* 站内原文小窗同样支持「点任意处关闭」。 */
    bindTapClose(box, '.lv-body', closeLink);
    box.innerHTML = `<div class="lv-mask"></div>
      <div class="lv-body">
        <div class="lv-h">
          <button class="lv-x" aria-label="关闭">✕</button>
          <div class="lv-t">
            <b>${esc(plain(LINK.title)).slice(0, 90)}</b>
            <span>${esc(LINK.src || '原文')} · ${esc(hostOf(u))}</span>
          </div>
          <div class="lv-seg">
            <button data-lvm="text">正文</button>
            <button data-lvm="frame">原页面</button>
          </div>
        </div>
        <div class="lv-stage" id="lvStage">
          <div class="lv-load"><i></i><span>正在载入原文…</span></div>
        </div>
        <div class="lv-f">
          <span>${LINK.channel
            ? esc(hostOf(u)) + ' 快讯频道页 · 该源没给这条的原文链接；若这里空白，说明它不允许被嵌入'
            : '内容来自 ' + esc(hostOf(u)) + '，在本页内查看，不跳转'}</span>
          <button class="lv-out" data-lvout="1">在浏览器打开 ↗</button>
        </div>
      </div>`;
    syncLock();
    paintLinkMode();
  }

  function hostOf(u) {
    try { return new URL(u).host.replace(/^www\./, ''); } catch (e) { return u; }
  }

  function closeLink() {
    const box = $('#linkView');
    if (!box) return;
    LINK.on = false;
    box.className = 'lview';
    box.innerHTML = '';
    syncLock();
  }

  /* iframe 是否被站点拒绝，浏览器不会报错 —— 用「能不能拿到 contentWindow 的
   * 文档」+ 超时兜底：8 秒内没 onload 就认为被拦，自动切正文模式。 */
  function paintLinkMode() {
    const box = $('#linkView');
    const stage = box && $('#lvStage');
    if (!stage) return;
    $$('.lv-seg button', box).forEach(b => b.classList.toggle('on', b.dataset.lvm === LINK.mode));

    if (LINK.mode === 'frame') {
      stage.innerHTML = `<div class="lv-load"><i></i><span>正在载入原文…</span></div>`;
      const fr = d.createElement('iframe');
      fr.className = 'lv-frame';
      fr.setAttribute('referrerpolicy', 'no-referrer');
      fr.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-popups allow-forms');
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        // 超时没加载完 → 大概是被 X-Frame-Options 拦了，切正文
        LINK.mode = 'text';
        paintLinkMode();
      }, 9000);
      fr.onload = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const ph = stage.querySelector('.lv-load');
        if (ph) ph.remove();
      };
      stage.innerHTML = '';
      stage.appendChild(fr);
      fr.src = LINK.url;
      return;
    }

    // 正文模式
    /* 先把正文里的 HTML 剥干净 ——
     * 实测金十某条把**整页 HTML** 当正文塞进来，小窗里直接显示
     * `<!DOCTYPE html><html lang="zh-CN"><head>…` 一大坨源码（用户截图）。
     * 剥完为空就走下面的「网上补正文」或空态提示，不再展示源码。 */
    const cleanBody = (w.LiveNews && typeof w.LiveNews._stripHtml === 'function')
      ? w.LiveNews._stripHtml(LINK.body || '')
      : (LINK.body || '');
    LINK.bodyClean = cleanBody;
    // ① 这条快讯自己抓到的正文（多数源给的就是完整一条，最稳、零依赖）
    if (cleanBody && cleanBody.length >= 40) {
      stage.innerHTML = `<div class="lv-text">${esc(plain(cleanBody)).replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>')}</div>
        <div class="lv-note">以上是本站抓到的快讯正文。要核对原网页（含配图与后续更新），点右上角「原页面」或底部「在浏览器打开」。</div>`;
      stage.scrollTop = 0;
      return;
    }
    // ② 只有标题时，才联网补正文
    stage.innerHTML = `<div class="lv-load"><i></i><span>正在尝试补全原文正文…</span></div>`;
    const want = LINK.url;
    (w.LiveNews && w.LiveNews.readable ? w.LiveNews.readable(want) : Promise.resolve(''))
      .then(text => {
        if (!LINK.on || LINK.url !== want || LINK.mode !== 'text') return;
        const st = $('#lvStage');
        if (!st) return;
        /* 网上补回来的正文也可能是整页 HTML（同花顺/金十的频道页），
         * 同样先剥干净再显示，剥空了就按「拿不到正文」处理。 */
        const cleanText = (w.LiveNews && typeof w.LiveNews._stripHtml === 'function')
          ? w.LiveNews._stripHtml(text) : text;
        st.innerHTML = cleanText
          ? `<div class="lv-text">${esc(plain(cleanText)).replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>')}</div>`
          : `<div class="lv-fail">
              <b>这条只推了标题，原网页也不允许被嵌入</b>
              <span>国内财经站普遍用 X-Frame-Options 拒绝嵌入，浏览器端也拿不到它的正文。可以点上方「原页面」试试，或点右下角「在浏览器打开」。</span>
            </div>`;
        st.scrollTop = 0;
      })
      .catch(() => {
        const st = $('#lvStage');
        if (st) st.innerHTML = `<div class="lv-fail"><b>正文提取失败</b><span>可以点上方「原页面」试试，或点右下角「在浏览器打开」。</span></div>`;
      });
  }

  /** 详情页里的来源按钮 → 站内小窗 */
  function srcButton(url, label, cls) {
    if (!url) return '';
    return `<button class="ns-src-link ${cls || ''}" data-open="${esc(url)}">${esc(label)}</button>`;
  }

  /* ---------------- 天然气实时价（异步桥 · 仅详情页触发 · 不进主刷新链） ----------------
   * 背景：新浪 hf_NG 连续是远月口径（3.678），比主力高 13%；
   * hf_NG<YYMM>（带年月合约）才是主力实时价（hf_NG2612 = 3.266，实测在跳）。
   * 卡死教训：此前把 4 次同步 nativeFetch 塞进 batchQuote 主链 → JS 主线程卡死。
   * 现在：只在打开天然气详情页时调一次 ngQuoteAsync（Java 后台线程 + 回调），
   * 15 分钟缓存，失败静默用东财主力价，绝不阻塞渲染。 */
  let _ngLive = null;
  function ngSymNow() {
    const d = new Date();
    const m = new Date(d.getFullYear(), d.getMonth() + 1, 1);   // 主力一般是次月合约
    return 'NG' + String(m.getFullYear()).slice(2) + ('0' + (m.getMonth() + 1)).slice(-2);
  }
  function ngRealtimeOnce() {
    const np = w.NativePulse;
    if (!np || typeof np.ngQuoteAsync !== 'function') return;
    if (_ngLive && Date.now() - _ngLive.at < 15 * 60 * 1000) { applyNgLive(); return; }
    try { np.ngQuoteAsync(ngSymNow()); } catch (e) {}
  }
  window.__ngQuoteCb = function (sym, text) {
    try {
      const m = /="([^"]*)"/.exec(text || '');
      if (!m || !m[1]) return;
      const f = m[1].split(',');
      const price = +f[0], prev = +f[7];
      if (!(price > 0)) return;
      _ngLive = {
        sym: sym, price: price, prev: prev,
        pct: prev > 0 ? (price - prev) / prev * 100 : 0,
        at: Date.now()
      };
      applyNgLive();
    } catch (e) {}
  };
  function applyNgLive() {
    if (S.sheetKey !== 'NG' || !_ngLive) return;
    try {
      const lg = $('#shLegend');
      if (!lg) return;
      lg.querySelectorAll('.lg-item').forEach(it => {
        const b = it.querySelector('b');
        const txt = it.textContent || '';
        if (b && /^价/.test(txt)) {
          b.textContent = _ngLive.price.toFixed(3);
          b.className = _ngLive.pct >= 0 ? 'up' : 'down';
        } else if (/^全天/.test(txt)) {
          it.textContent = '全天 ' + (_ngLive.pct >= 0 ? '+' : '') + _ngLive.pct.toFixed(2) + '%';
          it.className = 'lg-item ' + (_ngLive.pct >= 0 ? 'up' : 'down');
        }
      });
    } catch (e) {}
  }

  function openSheet(key, from) {
    if (!U.get(key)) return;
    /* v359：记录详情从哪一层打开；'picker' 时 closeSheet 要退回搜索页。
     * 其余几十个调用点都不传 from，自动置 null，不会误触发。 */
    S.sheetFrom = from || null;
    S.sheetKey = key;
    /* v290-rev：打开天然气详情页时异步拉一次带年月合约的实时价（不阻塞） */
    if (key === 'NG') { try { ngRealtimeOnce(); } catch (e) {} }
    S.sheetMode = 'min';
    const a = U.get(key);
    const g = U.grp(key);
    const sess = w.Session.state(key);
    const sheet = $('#sheet');
    /* 【修复 11-06】行情面板可能被从「详情小窗 / 站内原文 / 选股器」等上层弹窗里点开，
     * 必须压在它们之上，否则行情会跑到小窗后面（用户反馈：详情小窗点布伦特原油，
     * 行情被小窗挡住，得关掉小窗才看得到）。动态取当前最上层弹窗的 z-index +10，
     * 比写死一个值更稳 —— 以后再加新的弹窗也不会漏。 */
    const topZ = (() => {
      let z = 0;
      ['.nsheet.on', '.lview.on', '.keyp.on', '.pk.on', '.smodal.on'].forEach(sel => {
        const el = document.querySelector(sel);
        if (el) { const v = Number(getComputedStyle(el).zIndex) || 0; if (v > z) z = v; }
      });
      return z;
    })();
    sheet.style.zIndex = String(Math.max(95, topZ + 10));
    sheet.classList.add('on');
    syncLock();

    const q = QuoteHub.get(key);
    /* v361【头部数据源标签】台股报价主源是 TWSE 证交所官方实时（twseQuote，v292 起），
     * 分钟线走钜亨/Yahoo；以前因 src:'em' 被写死显示「东方财富」，与实际链路不符
     * （用户 11-15 国巨截图）。如实标注，不再挂一个没在用的源名。 */
    /* v378【头部源标注整体移除·用户定】头部不再挂任何源名/策略字样（「腾讯优先」
     * 「东方财富」「腾讯 · 新浪」等全部删掉）——实际用了哪个源看**分时图图例末尾**
     * 的实时标注（charts.js SRC_NAME），头部只留 分组·时段·单位·延N分。 */
    /* v355【详情页自选按钮】状态以 S.own 为准（v316 口径：自选 = 用户手动加的，预设不进）。
     * v356：预设默认品种（MARKET_DEFAULT）未加自选时不显示按钮（它们本就不属于自选）；
     * 只有「已在自选」或「非预设（搜索添加）」的品种才显示。 */
    const _isDefault = (U.MARKET_DEFAULT || []).indexOf(key) >= 0;
    const _ownOn = S.own.indexOf(key) >= 0;
    const _showOwn = _ownOn || !_isDefault;
    /* v215：美股指数没有连续盘前/盘后成交，头部也不挂「盘前/盘后」，统一「已收盘」。
     * v255：与列表同口径 —— 拿到真实延展报价（VIX 的 CNBC 盘前）时不强制「已收盘」。
     * v792：usstock 同口径 —— 盘前/盘后/夜盘若 cnbcUsExtOf 无延展价（如 OTC ADR
     * KXIAY 无延展成交），头部不得误标「盘前」制造有盘前成交的假象；先按「已收盘」
     * 如实显示昨收，extQuotes 到位后 renderExtHead 会自动切回 盘前/盘后/夜盘。 */
    const _extNow = S.ext[key];
    const _idxExt = (a.grp === 'usstock' || (a.grp === 'us' && a.kind === 'index'))
      && (sess.phase === 'pre' || sess.phase === 'post')
      && !(_extNow && _extNow.phase);
    const _sessLbl = _idxExt ? '已收盘' : ((sess && sess.night) ? '夜盘' : sess.label);
    sheet.innerHTML = `
      <div class="sh-panel">
        <div class="sh-head">
          <button class="sh-x" aria-label="关闭">✕</button>
          <div class="sh-id">
            <div class="sh-name">${esc(a.name)}</div>
            <div class="sh-sub">
              <span style="color:${gColor(g)}">${esc(g.label)}</span>
              <span class="sh-sess ${_idxExt ? '' : (sess.open ? 'open' : '')}">${esc(_sessLbl)}</span>
              ${a.unit && a.kind !== 'index' ? '· ' + esc(a.unit) + ' ' : ''}${a.lag ? '· 延' + Math.round(a.lag / 60) + '分' : ''}
            </div>
          </div>
          <div class="sh-px">
            <b class="qpx" data-k="${esc(key)}">${q && q.price != null ? U.fmt(key, q.price) : '--'}</b>
            <span class="qp" data-k="${esc(key)}">${q ? U.pct(q.pct) : '--'}</span>
            <div class="sh-exthead" id="shHeadExt" hidden></div>
          </div>
        </div>
        <div class="sh-tabs">
          <!-- v357：tab 放进可横向滚动的子容器，自选按钮留在行内固定右侧 -->
          <div class="sh-tablist">
            <button data-m="min" class="on">分时</button>
            <button data-m="d">日K</button>
            <button data-m="w">周K</button>
            <button data-m="m">月K</button>
            <button data-m="ext">暗盘·链上</button>
          </div>
          ${_showOwn ? '<button class="sh-own ' + (_ownOn ? 'on' : '') + '" id="shOwn" data-own="' + esc(key) + '" type="button" title="' + (_ownOn ? '从自选列表移除该品种' : '把该品种加入自选列表') + '">' + (_ownOn ? '删自选' : '加自选') + '</button>' : ''}
        </div>
        <div class="sh-chartbar" id="shChartBar" hidden>
          <button class="cb-ind" id="cbInd" title="主图指标：裸K线 / 三五法则">裸K ▾</button>
          <button class="cb-cfg" id="cbGapCfg" title="跳空缺口设置：开关 / 显示几个缺口">缺口</button>
          <div class="cb-seg" id="cbScale">
            <button data-s="linear" class="on" title="等差坐标（普通坐标）：价格每变动同样数值，占同样高度">等差</button>
            <button data-s="log" title="对数坐标：价格每变动同样百分比，占同样高度（适合长周期、涨幅巨大的品种）">对数</button>
          </div>
          <button class="cb-draw" id="cbDraw" title="画图工具：线段 / 射线 / 波段延伸">画</button>
          <button class="cb-bell" id="cbAlert" title="股价预警：涨到 / 跌到 / 涨跌幅 / 创新高新低">🔔<i class="cb-badge" id="cbAlertN" hidden>0</i></button>
          <button class="cb-fs" id="cbFull" title="横屏全屏：图表铺满屏幕，方便画图">⛶</button>
        </div>
        <div class="sh-minbar" id="shMinBar" hidden>
          <button data-x="0" class="on" title="只看常规时段 09:30–16:00 ET">常规分时</button>
          <button data-x="1" title="按当前时段把盘前或盘后的成交接到分时图上">延展分时</button>
        </div>
        <div class="sh-minnote" id="shMinNote" hidden></div>
        <div class="sh-legend" id="shLegend"><span class="lg-loading">加载中…</span></div>
        <div class="chart-host" id="chartHost"></div>
        <div class="sh-ext" id="shExt" hidden></div>
        <div class="sh-news-h">关联快讯 <span>(${S.news.filter(n => [...(n.direct || []), ...(n.us || []), ...(n.cn || [])].some(x => x.k === key)).length})</span></div>
        <div class="sh-news" id="shNews">${relNewsHTML(key)}</div>
        <div class="sh-foot">数据来源：东方财富 · 腾讯 · 新浪 · CNBC · 币安 · TradingView · 链上（Hyperliquid / DEX）· 行情为真实数据，非交易时段显示最后成交价</div>
      </div>`;

    sheet.querySelector('.sh-x').onclick = closeSheet;
    sheet.onclick = (e) => { if (e.target === sheet) closeSheet(); };
    /* v355【详情页直接增减自选】不必再去搜索栏找该品种。
     * 与 openPicker 的 .pk-i 点击完全同一套状态：S.watch（全部/列表）+ S.own（自选）。
     * 预设品种本来就在 S.watch 里，加自选时只补 own，避免重复 push。
     * 按钮在 tabs 下方的公共行，切分时/日K/周K/月K 都不重建，状态实时同步。 */
    const ownBtn = sheet.querySelector('#shOwn');
    if (ownBtn) {
      ownBtn.onclick = () => {
        const k = ownBtn.dataset.own;
        if (!k) return;
        const has = S.own.indexOf(k) >= 0;
        if (has) {
          S.watch = S.watch.filter(x => x !== k);
          ownDel(k);
        } else {
          if (S.watch.indexOf(k) < 0) S.watch.push(k);
          ownAdd(k);
        }
        store.set('mm_watch2', S.watch);
        ownBtn.classList.toggle('on', !has);
        ownBtn.textContent = has ? '加自选' : '删自选';   /* v358：去掉 ＋/－ 符号，省宽度给「暗盘·链上」 */
        ownBtn.title = has ? '把该品种加入自选列表' : '从自选列表移除该品种';
        renderMarket();
      };
    }
    /* v164：等比/对数 + 画图工具 */
    const indBtn = sheet.querySelector('#cbInd');
    if (indBtn) indBtn.onclick = () => openIndMenu();
    const gapCfgBtn = sheet.querySelector('#cbGapCfg');
    if (gapCfgBtn) gapCfgBtn.onclick = () => openGapCfg();
    const scaleBox = sheet.querySelector('#cbScale');
    if (scaleBox) {
      scaleBox.querySelectorAll('button').forEach(b => {
        b.onclick = () => {
          const m = b.dataset.s;
          if (chart) chart.setScaleMode(m);
          else if (w.DRAW_SCALE) w.DRAW_SCALE.set(m);
          scaleBox.querySelectorAll('button').forEach(x => x.classList.toggle('on', x.dataset.s === m));
        };
      });
    }
    const drawBtn = sheet.querySelector('#cbDraw');
    if (drawBtn) {
      drawBtn.onclick = () => {
        const p = $('#drawPanel');
        if (p && !p.hidden) closeDrawPanel(); else openDrawPanel();
      };
    }
    const bellBtn = sheet.querySelector('#cbAlert');
    if (bellBtn) bellBtn.onclick = () => openAlertSheet(key);
    const fsBtn = sheet.querySelector('#cbFull');
    if (fsBtn) fsBtn.onclick = () => toggleChartFS();
    /* 【需求 2】行情面板（从矩阵卡片点开 / 从行情页点开）也能「点任意处关闭」，
     * 不用再去找左上角那个 ✕。判定口径见 bindTapClose 的注释。 */
    bindTapClose(sheet, '.sh-panel', closeSheet);

    const tabs = sheet.querySelectorAll('.sh-tabs button[data-m]');
    tabs.forEach(b => b.onclick = () => {
      tabs.forEach(x => x.classList.remove('on'));
      b.classList.add('on');
      S.sheetMode = b.dataset.m;
      syncSheetMode();
    });

    chart = chart || new w.AssetChart($('#chartHost'), $('#shLegend'));
    chart.host = $('#chartHost');
    chart.legendEl = $('#shLegend');

    /* 「盘后分时」开关：默认常规分时（＝点进去就是普通分时），
     * 打开了才把盘前/盘后接上去。选择记在本机，下次打开沿用。 */
    const minBar = sheet.querySelector('#shMinBar');
    if (minBar) {
      minBar.querySelectorAll('button').forEach(b => {
        b.onclick = () => {
          const on = b.dataset.x === '1';
          S.minExt = on;
          store.set('mm_minext', on);
          syncMinBar();
          if (S.sheetKey && chart && S.sheetMode === 'min') {
            chart.showExt = on;
            /* v620【切段后轴重铺】常规↔盘后切换后，render 内 _expandPanes 的
             * _refitMin 用的是旧 _pinTo / phase 判定，某些时段（如韩股盘后 post
             * 切回常规）covered 判不到，轴仍停在上一段的 16:00–18:00，常规线挤在左侧。
             * 这里在 render 完成后强制重铺一次轴（fitContent），对全部品种通用。 */
            try {
              const _r = chart.render(S.sheetKey, 'min');
              if (_r && typeof _r.then === 'function') {
                _r.then(() => { setTimeout(() => { try { if (chart._refitMin) chart._refitMin(true); } catch (e) {} }, 220); })
                  .catch(() => {});
              }
            } catch (e) {}
          }
        };
      });
    }
    syncSheetMode();

    /* 盘前 / 盘后：大号价格仍是「最近一次常规收盘价」，延展时段的成交单独挂在下面。
     * 先按缓存渲染一次（有就立刻出现），再异步补一次（打开时多半还没有）。 */
    renderExtHead(key);
    refreshExt([key]).then(() => {
      if (S.sheetKey !== key) return;
      renderExtHead(key);
      /* 延展价是异步到的：到了再决定「盘后分时」开关要不要露出来，
       * 否则台股这类没有盘后价差的品种会先闪一个点了没反应的按钮。 */
      try { syncMinBar(); } catch (e) {}
    });

    if (!q) QuoteHub.refresh([key]);
    if (a.grp === 'crypto') {
      w.API.dexQuote(key).then(dx => {
        const el = $('#shLegend');
        if (el) el.insertAdjacentHTML('beforeend',
          `<span class="lg-item">链上池子<b>$${U.fmt(key, dx.price)}</b></span>`);
      }).catch(() => {});
    }
  }

  /* 「盘后分时」开关只在分时页、且该品种确实有盘前/盘后数据时才露出来。
   * 指数（.SPX 之类）没有延展成交，给它一个点了没反应的开关没意义；
   * 但只要账户里有美股个股，就按品种逐个判断，而不是一刀切全站显示。
   *
   * 默认值：用户没手动选过时，按**当前时段**自动 —— 正处在盘前/盘后就把延展段接上，
   * 其余时候给普通分时（和富途一致）。手动点过之后就记住用户的选择。 */
  function effMinExt() {
    const a = S.sheetKey ? U.get(S.sheetKey) : null;
    if (!a) return false;
    const st = w.Session && w.Session.state ? w.Session.state(S.sheetKey) : null;
    let phase = (st && st.phase) || '';
    /* v609：与 syncMinBar 同一映射——美股休市日按 post 回看，点「盘后分时」才生效 */
    if (phase === 'closed' && a && (a.grp === 'usstock' || a.grp === 'us')) phase = 'post';
    /* v319 用户口径：盘中（常规时段）一律只显示盘中分时，即使用户手动
     * 开过「盘前分时」偏好也不接延展段 —— 开关按钮盘中本来就不出现
     * （v296），绘制结果必须和按钮口径一致。此前 S.minExt===true 会
     * 无条件生效，盘中打开 SK 海力士仍画出整段盘前黄线（11-13 22:33 截图）。
     * 盘前/盘后时段：手动偏好优先；没手动选过就自动接上（和富途一致）。 */
    if (phase === 'regular') return false;
    /* v576【韩股盘后闭市后仍可回看】Nextrade 20:00 KST 收市后 Session 变为 closed，
     * 但刚结束的 246 根左右真实盘后分钟仍然有效。此时尊重用户点击选择；
     * 否则按钮即使露出，点击后 syncMinBar 也会立刻把选中态打回「常规分时」。 */
    if (phase === 'closed' && a.grp === 'krstock') return S.minExt === true;
    if (phase === 'pre' || phase === 'post') {
      /* v813：纯夜盘数据（CNBC 1D 只剩夜盘段）——延展态是唯一可看视图，恒开。
       * 点「常规分时」也保持同一份点集（无常规段可回看），由 syncMinBar 的 note 说明。 */
      try { if (chart && chart._nightOnly) return true; } catch (eNO) {}
      if (S.minExt === true || S.minExt === false) return S.minExt;
      /* v394【用户口径纠正】盘前/盘后不再自动接延展段。原 v296 写「没手动选过就
       * 自动接上（和富途一致）」，结果用户没点「盘前分时」按钮，常规分时里却混进了
       * 当天盘前走势（截图：19:48 显示 18:00–19:30 盘前曲线）——而用户要的是
       * 「常规分时 = 上一个完整交易日、已收盘、满屏」。现在默认 false（只画常规段），
       * 想看盘前/盘后必须手动点按钮。 */
      return false;
    }
    return false;
  }

  function syncMinBar() {
    const bar = $('#shMinBar');
    if (!bar) return;
    const a = S.sheetKey ? U.get(S.sheetKey) : null;
    // v62：除了「这个品种理论上可能有延展时段」，还要求**确实拿到了延展价**。
    // 台积电这类：TV 的 postmarket_close 等于常规收盘（台股盘后是 14:00–14:30
    // 定盘单一价），合成出来没有任何一段，开关点开与不点一模一样 ——
    // 用户看到的是「盘后分时没加载出来吧」。没有数据就不给开关，别制造假象。
    /* v63：只有**美股**才提供「盘后分时」。
     * 韩股/台股的盘后是定盘单一价撮合，三个源（东财 / Yahoo / TV）都拿不到盘后逐笔，
     * 之前用「收盘价 → 盘后价」两点连线画出的斜坡是编的（用户截图里那条 90 度直线）。
     * 现在这两类市场不再合成任何盘后段，开关也不出现，盘后价只以真实成交价
     * 显示在页面顶部与「暗盘·链上」页，分时页用一行说明讲清原因。 */
    const isUS = !!(a && (a.grp === 'usstock' || a.grp === 'us'));
    /* v65：韩股盘后（Nextrade 애프터마켓 15:40–20:00）现在有真实分钟序列了
     * （Naver fchart 源，见 api.js krNaverMinutes），所以开关也对韩股开放。
     * 拿不到数据时 hasExt 会因 ext=false 自动隐藏，不会留个点了没反应的按钮。 */
    const isKr = !!(a && a.grp === 'krstock');
    /* 还要看这一条序列实际有没有延展段：纳斯达克取数失败会回退东财常规时段，
     * 那时 data.ext=false，开关点下去毫无变化（用户会以为「没加载出来」）。
     * chart.extAvailable 由 charts.js 在每次 render 后写入。
     * v236：改成「必须确认为 true 才显示」，并靠 chart.onRendered 在每次渲染后
     * 重新同步一次。以前用 !== false，渲染前读到的是上一场的旧值（或 undefined），
     * 于是「这一场压根没取到盘前数据」也照样亮着一个点了没反应的「盘前分时」。 */
    const dataOk = !chart || chart.extAvailable === true;
    /* v680：美股个股/ETF 只要有 extSym 就能走 Nasdaq 隔夜分时，不再强依赖 tv；
     * 韩股仍按原 tv 门控（Naver 链）。 */
    const hasExt = !!(a && (a.tv || (a.grp === 'usstock' && a.extSym)) && (isUS || isKr) && dataOk);
    /* v296【用户口径：延展开关只在延展时段出现】
     *   · 盘中（reg）—— 完全不出这个按钮（盘中就是普通分时）
     *   · 盘前（pre）—— 显示「盘前分时」，持续到开盘
     *   · 盘后（post）—— 显示「盘后分时」，持续到次日盘前开始
     * 此前「除盘前外一律显示盘后分时」，盘中会出现一个写着盘后分时、
     * 点开却是盘前数据的按钮，用户已两次指出。 */
    const phaseNow = (() => {
      try {
        const st0 = w.Session && w.Session.state ? w.Session.state(S.sheetKey) : null;
        let ph = (st0 && st0.phase) || '';
        /* v609【休市日沿用盘后逻辑·最小补丁】美股休市日(感恩节等) phase=closed，
         * 按用户口径「上一交易日盘后延续到下一交易日盘前」处理 → 当 post 看待。
         * 其余完全保留 v599 原逻辑：按钮文案按 phase、点开 drawExt 拼对应段。
         * 只在本处映射，不碰 view/mainPts/extSeg 等（那些改动已整体回退）。 */
        const _a = S.sheetKey ? U.get(S.sheetKey) : null;
        if (ph === 'closed' && _a && (_a.grp === 'usstock' || _a.grp === 'us')) ph = 'post';
        return ph;
      } catch (e) { return ''; }
    })();
    /* v796【夜盘窗口内「无成交」≠清算窗口】夜盘候选窗口（21:00–次日04:00 ET）里
     * 薄流动性品种（LYTE 类新 ETF/OTC）夜盘末点 >20 分钟无新成交 → judgeUsNight
     * 返回 closed（label 无成交）——上面 v609 映射会把它错当「盘后/清算窗口」：
     * note 误报「收盘后清算窗口」、按钮误叫「盘后分时」（12-18 用户截图实锤）。
     * 这里标记出来，按钮文案保持「夜盘分时」、note 走清淡成交专用文案。 */
    const _nightNoTrade = (() => {
      try {
        const st0 = w.Session && w.Session.state ? w.Session.state(S.sheetKey) : null;
        return !!(st0 && st0.phase === 'closed'
          && w.Session.usNightWindowNow && w.Session.usNightWindowNow()
          && U.get(S.sheetKey) && U.get(S.sheetKey).grp === 'usstock');
      } catch (e) { return false; }
    })();
    /* v576【用户 20:05 截图根因】韩股盘后 20:00 KST 一结束，phase 就从 post 变 closed；
     * 旧条件把按钮立刻隐藏，哪怕 Naver 已拿到完整盘后分钟、chart.extAvailable=true。
     * 韩股闭市后保留「常规分时 / 盘后分时」入口供回看；美股及其它品种门控不变。 */
    const krPostReview = isKr && phaseNow === 'closed';
    /* v690【隔夜分时序列不稳定 → 隐藏延展按钮】12-07 多轮实测确认：
     * Nasdaq chart 的 lastSalePrice/timeAsOf 是实时的，但 chart 分钟序列在隔夜段
     * 冻结且不完整——MU 22:24ET 末点停 22:02(滞后22分)、22:26ET 点数从63退到62；
     * NVDA 22:26ET 甚至只返回1根点(21:00)。用户真机截图：11:08→11:21 末点仅
     * 11:01→11:02，与接口实测一致。故隔夜时段的「隔夜分时」按钮点开是冻结/残缺
     * 曲线（用户看到「副图与列表价不一致」的根因），隔夜时段不再显示；
     * 列表隔夜价仍走实时 lastSalePrice + 常规收盘基准，保持准确。 */
    /* v792【夜盘分时复用单按钮】CNBC 1D 已提供 21:00–次日04:00 ET 夜盘分钟线，
     * 取消 v690 的夜盘隐藏门控：夜盘时段（phase 仍为 pre + night:true）与盘前/
     * 盘后共用同一互斥单按钮，文案「夜盘分时」；无延展数据仍由 dataOk 隐藏。 */
    const show = S.sheetMode === 'min' && hasExt &&
      (phaseNow === 'pre' || phaseNow === 'post' || krPostReview);
    bar.hidden = !show;
    const note = $('#shMinNote');
    if (note) {
      let text = '';
      if (S.sheetMode === 'min' && !show && a) {
        if (a.grp === 'twstock') text = '台股没有美股式盘前盘后（盘后仅 14:00–14:30 定盘单一价，与收盘同价），故不提供延展时段分时';
        else if (a.grp === 'krstock') {
          /* v574：带上取数诊断，下次「没有盘后按钮」时能直接看出断在代理还是解析。 */
          const dbg0 = w.__krMinDbg;
          const why = (dbg0 && dbg0.err) ? '（取数失败：' + String(dbg0.err).slice(0, 40) + '）' : '';
          text = '韩股盘后（Nextrade 애프터마켓 15:40–20:00）分钟数据暂未取到' + why + '；盘前 08:00–08:50 该源不提供';
        }
        else if (a.grp === 'jpstock') text = '日股东证主板没有盘前盘后；Japannext「夜間PTS」17:00–06:00 有真实成交，但只提供最新价（见行情页「夜盤PTS」行），没有逐笔分时';
        /* v214：美股指数（纳指/费半/标普等）本身没有盘前盘后逐笔 —— 实测东财 trends2、
         * Nasdaq 官方 chart、Yahoo 三个源对指数都只返回常规时段 9:30–16:00 ET。
         * 按「没有数据就不给开关」的口径隐藏按钮，并说明原因，不拿 ETF/期货代画。 */
        /* VIX 例外：它走 CNBC 的 1 分钟线，覆盖 03:15–16:15 ET 的 GTH 全时段，
         * 那条「只有常规时段」的说明对它不成立，挂上去反而自相矛盾。 */
        else if ((a.grp === 'us' || a.grp === 'usstock') && a.kind === 'index' && !a.minSpan) text = '美股指数没有盘前盘后逐笔行情（东财 / Nasdaq / Yahoo 三源均只提供常规时段 9:30–16:00 ET），故不提供延展时段分时';
      }
      /* v794：清算窗口（20:00–21:00 ET，北京 09:00–10:00）回看上一场盘后段时，
       * 提示夜盘即将开盘（官方清算 1 小时无成交）。
       * v796：夜盘窗口内的「无成交」（薄流动性品种夜盘末点 >20 分钟，如 LYTE）
       * 不是清算窗口——usNightWindowNow() 与清算窗口互斥（candidate 从 21:00 起），
       * 这里优先给清淡成交专用文案，不再误报清算窗口。 */
      if (S.sheetMode === 'min' && show && a && (a.grp === 'usstock' || (a.grp === 'us' && a.kind !== 'index'))) {
        try {
          const _stN = w.Session && w.Session.state ? w.Session.state(S.sheetKey) : null;
          /* v813：纯夜盘数据 —— 常规段已滚出 CNBC 1D 窗口，点「常规分时」也不空白
           * （仍是同一份夜盘点集），这里把口径讲清楚。 */
          if (chart && chart._nightOnly) {
            text = 'CNBC 当前只下发夜盘分钟线（上一交易日常规段已滚出 1D 窗口），常规分时暂不可看；夜盘线以最近一次常规收盘为 0% 基准';
          } else if (_nightNoTrade) {
            text = '该品种夜盘交投较清淡（免费源聚合延迟），当前显示最近一笔夜盘成交；夜盘持续至次日 04:00 ET';
          } else if (_stN && _stN.phase === 'closed' && phaseNow === 'post') {
            text = '现在是收盘后清算窗口（20:00–21:00 ET）；夜盘 21:00 ET（北京 10:00）开盘后自动切换夜盘分时';
          }
        } catch (eN2) { }
      }
      note.textContent = text;
      note.hidden = !text;
    }
    if (!show) return;
    /* v296：按钮只在盘前 / 盘后出现，文案与当前时段严格一致 */
    /* v616/v680：隔夜时段点开拼的是隔夜延展段，按钮写「隔夜分时」 */
    let _isNight = false;
    try {
      const _st = w.Session && w.Session.state ? w.Session.state(S.sheetKey) : null;
      _isNight = !!(_st && _st.night);
    } catch (e) {}
    /* v816【文案对齐】盘前时段（phase==='pre' 且非夜盘 _isNight）实际画的是「夜盘 + 盘前」
     * 连续延展黄线（图例标「含夜盘/盘前」），按钮文案改为「隔夜/盘前分时」；
     * 夜盘时段保持「夜盘分时」、盘后时段保持「盘后分时」不变。 */
    const secLabel = (_isNight || _nightNoTrade) ? '夜盘分时' : ((phaseNow === 'pre') ? '隔夜/盘前分时' : '盘后分时');
    const secBtn = bar.querySelector('button[data-x="1"]');
    if (secBtn) secBtn.textContent = secLabel;
    const on = effMinExt();
    bar.querySelectorAll('button').forEach(b => {
      b.classList.toggle('on', (b.dataset.x === '1') === on);
    });
  }

  function syncSheetMode() {
    const key = S.sheetKey;
    const mode = S.sheetMode;
    const host = $('#chartHost');
    const ext = $('#shExt');
    if (!host) return;
    if (mode === 'ext') {
      host.style.display = 'none';
      ext.hidden = false;
      ext.innerHTML = extPanelHTML(key);
      $('#shLegend').innerHTML = '';
      syncMinBar();
      renderExtInline(key);
      return;
    }
    host.style.display = '';
    ext.hidden = true;
    syncMinBar();
    syncChartBar();
    if (!chart) return;
    chart.host = host;
    chart.legendEl = $('#shLegend');
    chart.showExt = effMinExt();
    /* v236：每次渲染结束后重新判定「盘前分时」开关要不要露出来（见 syncMinBar 的 dataOk） */
    chart.onRendered = syncMinBar;
    /* 画图工具：数量变化与工具切换回传给面板 */
    chart.onDrawCount = (n) => {
      const b = $('#dpClear');
      if (b) { b.disabled = !n; b.textContent = n ? ('清空(' + n + ')') : '清空'; }
    };
    chart.onDrawTool = (t) => {
      const p = $('#drawPanel');
      if (p) p.querySelectorAll('.dp-tool').forEach(x => x.classList.toggle('on', x.dataset.tool === t));
      const cb = $('#cbDraw');
      if (cb) cb.classList.toggle('on', !!t);
      syncChartInter();
    };
    /* v166：点了哪条线 / 换了什么颜色，色板要跟着高亮，
     * 否则用户不知道「现在这条线是哪个色、下一条会用哪个色」。 */
    chart.onColor = (c) => syncPaletteUI(c);
    /* v167：选中状态变化 → 面板的「删除选中」可用性 + 提示 */
    chart.onDrawSelect = () => { syncDrawSel(); syncChartInter(); };
    /* v171：主图指标切换结果回传 → 右上角按钮文案/可用态 */
    chart.onMainInd = (m, canUse) => syncIndBtn(m, canUse);
    /* render 是异步的：拿到数据后才知道有没有延展段，再同步一次开关显隐 */
    const _p = chart.render(key, mode);
    /* v326：渲染异常必须显示出来，不能 .catch(()=>{}) 静默吞掉 ——
     * v320 那次「isMin 引用顺序错误」就是被这个 catch 藏住的，
     * 页面永远停「加载中」，查了 N 轮才用 CDP 抓到。 */
    if (_p && _p.then) _p.then(() => { if (S.sheetKey === key) { try { syncMinBar(); syncChartBar(); } catch (e) {} } }).catch((e) => {
      try {
        const lg = $('#shLegend');
        if (lg) lg.innerHTML = '<span class="lg-err">图表异常：' + esc(String((e && e.message) || e)) + '</span>';
      } catch (_) {}
    });
  }

  /* ---- v171：主图指标选择器（右上角） ----
   * 用户口径：要像图 2 那样有个明确的地方选「裸 K 线 / 主图公式」，
   * 之前那个浮在图上、10px 的小胶囊根本看不见。 */
  function syncIndBtn(m, canUse) {
    const b = $('#cbInd');
    if (!b) return;
    /* v184：参数齿轮已移进下拉菜单里的「三五法则」行，工具条不再单独占位 */
    b.textContent = (m === 's35' ? '三五法则' : '裸K') + ' ▾';
    b.classList.toggle('on', m === 's35' && !!canUse);
    b.classList.toggle('na', !canUse);
    b.title = canUse
      ? '主图指标：裸K线 / 三五法则（点击切换）'
      : '三五法则只在日线可用（分时/周线/月线先切回日K）';
  }

  function closeIndMenu() {
    const m = $('#indMenu');
    if (m) m.remove();
    if (S._indMenuDoc) {
      document.removeEventListener('pointerdown', S._indMenuDoc, true);
      S._indMenuDoc = null;
    }
  }

  function openIndMenu() {
    const b = $('#cbInd');
    if (!b || !chart) return;
    if ($('#indMenu')) { closeIndMenu(); return; }
    const cur = chart.mainInd || 'bare';
    const canUse = !!chart._ind;
    const m = document.createElement('div');
    m.id = 'indMenu'; m.className = 'ind-menu';
    /* v184：⚙ 放进「三五法则」这一行的右侧（图 2），工具条不再单列一个齿轮 */
    m.innerHTML =
      `<div class="ind-mi ${cur === 'bare' ? 'on' : ''}">`
      + `<button class="ind-mi-main" data-m="bare">裸 K 线<i>只画蜡烛，最干净</i></button></div>`
      + `<div class="ind-mi ${cur === 's35' ? 'on' : ''}${canUse ? '' : ' na'}">`
      + `<button class="ind-mi-main" data-m="s35">三五法则<i>RSI背离 · 计步 · 红黑棒${canUse ? '' : '（仅日线）'}</i></button>`
      + `<button class="ind-mi-cfg" id="indMenuCfg" title="三五法则参数设置（红黑棒 / 反向过滤）">⚙</button></div>`;
    document.body.appendChild(m);
    const r = b.getBoundingClientRect();
    m.style.top = Math.round(r.bottom + 6) + 'px';
    /* v211：竖屏下「三五法则」按钮贴在最左，原来用 right 锚定会让菜单从按钮右缘
     * 向左展开、溢出屏幕左边界被裁掉一半。改为按按钮左缘定位，再夹进视口
     * [8, innerWidth - 菜单宽 - 8]，右侧按钮也不会超出屏幕。 */
    const mw = m.offsetWidth || 200;
    const left = Math.max(8, Math.min(Math.round(r.left), Math.round(w.innerWidth - mw - 8)));
    m.style.left = left + 'px';
    m.style.right = 'auto';
    m.querySelectorAll('.ind-mi-main').forEach(x => {
      x.onclick = (e) => {
        e.stopPropagation();
        if (x.dataset.m === 's35' && !canUse) { toast2('三五法则只在日K可用，先切到日K'); closeIndMenu(); return; }
        chart.setMainInd(x.dataset.m);
        syncIndBtn(chart.mainInd, !!chart._ind);
        closeIndMenu();
      };
    });
    const cfgBtn = m.querySelector('#indMenuCfg');
    if (cfgBtn) cfgBtn.onclick = (e) => {
      e.stopPropagation();
      if (!canUse) { toast2('三五法则只在日K可用，先切到日K'); closeIndMenu(); return; }
      closeIndMenu();
      openIndCfg();
    };
    /* 点别处关掉（捕获阶段，避免被面板的「点空白关闭」抢走） */
    S._indMenuDoc = (e) => {
      if (!m.contains(e.target) && e.target !== b && !b.contains(e.target)) closeIndMenu();
    };
    setTimeout(() => document.addEventListener('pointerdown', S._indMenuDoc, true), 0);
  }

  /* ---- v172：指标参数设置（图三那种：参数名 / 最小值 / 当前值 / 最大值） ---- */
  function closeIndCfg() {
    const el = $('#indCfg');
    if (el) el.remove();
  }

  function openIndCfg() {
    if (!chart) return;
    const R = (w.Indicator && w.Indicator.paramRange) || {};
    const P = chart.indParams();
    const cur = Object.assign({}, P);
    const keys = Object.keys(R);
    if (!keys.length) { toast2('该指标没有可调参数'); return; }

    const rows = keys.map(k => {
      const r = R[k];
      return `<div class="icfg-row" data-k="${k}">
        <span class="icfg-n">${esc(r.label)}</span>
        <span class="icfg-min">${r.min}</span>
        <div class="icfg-step">
          <button data-d="-1" aria-label="减小">−</button>
          <b data-v>${cur[k]}</b>
          <button data-d="1" aria-label="增大">＋</button>
        </div>
        <span class="icfg-max">${r.max}</span>
      </div>`;
    }).join('');

    const tips = keys.map(k => `<li><b>${esc(R[k].label)}</b>（${R[k].min}~${R[k].max}）：${esc(R[k].desc || '')}</li>`).join('');

    const el = d.createElement('div');
    el.id = 'indCfg'; el.className = 'icfg';
    el.innerHTML = `<div class="icfg-hd">
        <button class="icfg-back" id="icfgBack">‹</button>
        <b>指标参数设置</b>
        <button class="icfg-save" id="icfgSave">保存</button>
      </div>
      <div class="icfg-body">
        <div class="icfg-name"><span>指标名称</span><b>三五法则</b><i class="icfg-tag">主图</i><i class="icfg-tag s">日线</i></div>
        <div class="icfg-sec">指标参数</div>
        <div class="icfg-head"><span>参数名</span><span>最小值</span><span>当前值</span><span>最大值</span></div>
        ${rows}
      </div>
      <div class="icfg-ft"><button id="icfgReset">恢复默认值</button></div>`;
    d.body.appendChild(el);

    el.querySelector('#icfgBack').onclick = closeIndCfg;
    el.querySelector('#icfgSave').onclick = () => {
      chart.setIndParams(cur);
      syncIndBtn(chart.mainInd, !!chart._ind);
      closeIndCfg();
      toast2('参数已保存：红黑棒 ' + cur.REDBLACK + ' · 反向过滤 ' + cur.REV_FILTER);
    };
    el.querySelector('#icfgReset').onclick = () => {
      const D = (w.Indicator && w.Indicator.paramDef) || { REDBLACK: 1, REV_FILTER: 1 };
      keys.forEach(k => { cur[k] = +D[k] ? 1 : 0; });
      el.querySelectorAll('.icfg-row').forEach(row => {
        const k = row.dataset.k;
        row.querySelector('[data-v]').textContent = cur[k];
      });
    };
    el.querySelectorAll('.icfg-step button').forEach(btn => {
      btn.onclick = () => {
        const row = btn.closest('.icfg-row');
        const k = row.dataset.k, r = R[k];
        const step = r.step || 1;
        let v = cur[k] + (btn.dataset.d === '1' ? step : -step);
        v = Math.max(r.min, Math.min(r.max, v));
        cur[k] = v;
        row.querySelector('[data-v]').textContent = v;
      };
    });
  }

  /* ---- v183：跳空缺口设置（开关 + 显示最近的几个未回补缺口） ---- */
  function gapCfgGet() {
    let c = {};
    try { c = JSON.parse(localStorage.getItem('mm_gap_cfg') || '{}') || {}; } catch (e) {}
    let n = (c.n == null) ? 3 : (+c.n || 3);
    return { on: c.on !== false, n: Math.max(1, Math.min(20, n)) };
  }
  function gapCfgSet(o) {
    try { localStorage.setItem('mm_gap_cfg', JSON.stringify(o)); } catch (e) {}
    if (chart && chart.drawLayer) chart.drawLayer.redraw();
  }
  function closeGapCfg() { const el = $('#gapCfg'); if (el) el.remove(); }

  function openGapCfg() {
    closeGapCfg();
    const cur = gapCfgGet();
    const el = d.createElement('div');
    el.id = 'gapCfg'; el.className = 'icfg';
    el.innerHTML = `<div class="icfg-hd">
        <button class="icfg-back" id="gapCfgBack">‹</button>
        <b>跳空缺口设置</b>
        <button class="icfg-save" id="gapCfgDone">完成</button>
      </div>
      <div class="icfg-body">
        <div class="icfg-name"><span>辅助显示</span><b>跳空缺口</b><i class="icfg-tag s">K 线</i></div>
        <div class="icfg-sec">显示设置（改动立即生效）</div>
        <div class="gapcfg-row">
          <div><b>显示跳空缺口</b><span>只显示尚未回补的缺口；已经回补的自动不再显示。</span></div>
          <button class="sw ${cur.on ? 'on' : ''}" id="gapCfgOn"><i></i></button>
        </div>
        <div class="gapcfg-row">
          <div><b>显示缺口数量</b><span>填 3 = 只显示最近的 3 个未回补跳空缺口（1~20）。</span></div>
          <div class="icfg-step gapcfg-step">
            <button data-d="-1" aria-label="减少">−</button>
            <input type="number" id="gapCfgN" min="1" max="20" step="1" value="${cur.n}" inputmode="numeric" aria-label="显示缺口数量">
            <button data-d="1" aria-label="增加">＋</button>
          </div>
        </div>
        <div class="icfg-sec">说明</div>
        <ul class="icfg-tips">
          <li><b>灰色实体横线</b>＝尚未回补的跳空缺口区间，从缺口那根 K 线向右延伸到现在。</li>
          <li>上涨跳空：当根最低价高于前一根最高价；下跌跳空：当根最高价低于前一根最低价。</li>
          <li>之后只要有 K 线把价格走回并穿越整个缺口区间，即视为已回补，不再显示。</li>
          <li>当前页面能看到的最高价 / 最低价用中性灰数字标在对应 K 线旁，深浅主题下都清晰。</li>
        </ul>
        <div class="icfg-note">设置保存在本机，只影响主图显示，不改 K 线数据。</div>
      </div>`;
    d.body.appendChild(el);

    el.querySelector('#gapCfgBack').onclick = closeGapCfg;
    el.querySelector('#gapCfgDone').onclick = closeGapCfg;
    const onBtn = el.querySelector('#gapCfgOn');
    onBtn.onclick = () => {
      cur.on = !cur.on;
      onBtn.classList.toggle('on', cur.on);
      gapCfgSet({ on: cur.on, n: cur.n });
    };
    const nInput = el.querySelector('#gapCfgN');
    const setN = (v) => {
      cur.n = Math.max(1, Math.min(20, isFinite(v) ? Math.round(v) : cur.n));
      nInput.value = cur.n;
      gapCfgSet({ on: cur.on, n: cur.n });
    };
    nInput.onchange = () => setN(parseInt(nInput.value, 10));
    nInput.onkeydown = (e) => { if (e.key === 'Enter') nInput.blur(); };
    el.querySelectorAll('.icfg-step button').forEach(btn => {
      btn.onclick = () => setN(cur.n + (btn.dataset.d === '1' ? 1 : -1));
    });
  }

  /* ---- v164：等比/对数 + 画图工具 的界面同步 ---- */
  function syncChartBar() {
    const bar = $('#shChartBar');
    if (!bar) return;
    const isK = S.sheetMode !== 'min';
    /* v167：分时也要能设预警 —— 只把「等差/对数」「画」收起来，铃铛与全屏常驻；
     * 「暗盘·链上」那一页没有图，整条工具条直接收起。 */
    bar.hidden = (S.sheetMode === 'ext');
    const seg = bar.querySelector('#cbScale');
    if (seg) seg.hidden = !isK;
    const dr = bar.querySelector('#cbDraw');
    if (dr) dr.hidden = !isK;
    const ib = bar.querySelector('#cbInd');
    if (ib) ib.hidden = !isK;
    const gb = bar.querySelector('#cbGapCfg');
    if (gb) gb.hidden = !isK;   // 缺口只在 K 线周期有意义
    if (isK) syncIndBtn((chart && chart.mainInd) || 'bare', !!(chart && chart._ind));
    syncAlertBadge();
    const cur = (chart && chart.scaleMode) || (w.DRAW_SCALE && w.DRAW_SCALE.get()) || 'linear';
    bar.querySelectorAll('#cbScale button').forEach(b => b.classList.toggle('on', b.dataset.s === cur));
    const cb = $('#cbDraw');
    if (cb) cb.classList.toggle('on', !!(chart && chart.drawLayer && (chart.drawLayer.tool || chart.drawLayer.editOnly)));
    /* v186：把右侧价格轴的实际宽度交给 CSS，工具条整体左移，别压在坐标轴数字上 */
    let axisW = 64;
    try {
      if (chart && chart.chart && chart.chart.priceScale) {
        const aw = chart.chart.priceScale('right').width();
        if (aw > 0 && isFinite(aw)) axisW = Math.round(aw);
      }
    } catch (e) {}
    bar.style.setProperty('--axis-w', axisW + 'px');
    if (!isK) closeDrawPanel();
  }

  function ensureDrawPanel() {
    if ($('#drawPanel')) return;
    const div = d.createElement('div');
    div.id = 'drawPanel';
    div.className = 'draw-panel';
    div.hidden = true;
    div.innerHTML =
      '<div class="dp-h">画图工具</div>'
      + '<button class="dp-tool" data-tool="seg"><i>╱</i>线段</button>'
      + '<button class="dp-tool" data-tool="ray"><i>↗</i>射线</button>'
      + '<button class="dp-tool" data-tool="ext"><i>⇈</i>波段延伸</button>'
      + '<label class="dp-chk"><input type="checkbox" id="dp200" checked><span>显示 200% 目标</span></label>'
      + '<div class="dp-colors" id="dpColors"></div>'
      + '<div class="dp-pts" id="dpPts" hidden></div>'
      + '<div class="dp-acts"><button id="dpDel" disabled>删除选中</button></div>'
      + '<div class="dp-acts"><button id="dpClear" disabled>清空</button><button id="dpDone" class="pri">完成</button></div>'
      + '<div class="dp-acts"><button id="dpDiag">诊断画线数据</button></div>'
      + '<div class="dp-diag" id="dpDiagOut" hidden></div>'
      + '<div class="dp-tip">' + drawTipFor(null) + '</div>';
    d.body.appendChild(div);

    div.querySelectorAll('.dp-tool').forEach(b => {
      b.onclick = () => {
        const t = b.dataset.tool;
        const on = b.classList.contains('on');
        div.querySelectorAll('.dp-tool').forEach(x => x.classList.remove('on'));
        try { if (!on) localStorage.setItem('mm_draw_tool', t); } catch (e) {}
        if (chart) {
          chart.setTool(on ? null : t);
          /* 再点一次取消工具：只是不画新线，面板仍在编辑态（已有线照样能选/拖/删） */
          if (chart.drawLayer) chart.drawLayer.setEditOnly(true);
        }
        if (!on) b.classList.add('on');
        const cb = $('#cbDraw');
        if (cb) cb.classList.add('on');
        const tip = div.querySelector('.dp-tip');
        if (tip) tip.innerHTML = on ? drawTipFor(null) : drawTipFor(t);
      };
    });
    const chk = div.querySelector('#dp200');
    if (chk) {
      const on = !(chart && chart.drawLayer && chart.drawLayer.ext200 === false);
      chk.checked = on;
      chk.onchange = () => { if (chart) chart.setExt200(chk.checked); };
    }
    /* v166：画线颜色（六色，记住上次选择；新线用它，选中线点色板直接换色） */
    const cbox = div.querySelector('#dpColors');
    if (cbox && w.DrawLayer) {
      const PAL = w.DrawLayer.PALETTE;
      let cur = null;
      try { cur = localStorage.getItem('mm_draw_color'); } catch (e) {}
      if (!cur || PAL.indexOf(cur) < 0) cur = PAL[0];
      cbox.innerHTML = PAL.map(c => `<span class="dp-c" data-c="${c}" style="background:${c}"></span>`).join('');
      cbox.querySelectorAll('.dp-c').forEach(el => {
        el.classList.toggle('on', el.dataset.c === cur);
        el.onclick = () => {
          cbox.querySelectorAll('.dp-c').forEach(x => x.classList.remove('on'));
          el.classList.add('on');
          if (chart && chart.drawLayer) chart.drawLayer.setColor(el.dataset.c);
        };
      });
    }
    const clr = div.querySelector('#dpClear');
    if (clr) clr.onclick = () => { if (chart) chart.clearDraw(); };
    const del = div.querySelector('#dpDel');
    if (del) del.onclick = () => {
      if (!chart) return;
      if (chart.deleteDraw()) toast2('已删除选中的画线');
      syncDrawSel();
    };
    const done = div.querySelector('#dpDone');
    if (done) done.onclick = () => closeDrawPanel();
    /* v423【画线诊断】把画线锚点与当前数据/坐标系的原始值显示出来，便于精确定位缩放漂移。
     * 用户点一下即可截图发回，无需控制台/导文件。 */
    const diag = div.querySelector('#dpDiag');
    if (diag) diag.onclick = () => {
      const out = div.querySelector('#dpDiagOut');
      if (!out) return;
      out.hidden = false;
      try {
        const dl = chart && chart.drawLayer;
        const fmtDay = (t) => {
          try { const z = new Date(+t * 1000), p = n => String(n).padStart(2, '0');
            return z.getUTCFullYear() + '-' + p(z.getUTCMonth() + 1) + '-' + p(z.getUTCDate()); }
          catch (e) { return '?'; }
        };
        const lines = [];
        lines.push('品种=' + (S.sheetKey || '?') + ' 周期=' + (S.sheetMode || '?'));
        if (dl && dl.series && dl.series.data) {
          const d = dl.series.data() || [];
          lines.push('数据根数=' + d.length);
          if (d.length) lines.push('数据首日=' + fmtDay(d[0].time) + ' 末日=' + fmtDay(d[d.length - 1].time));
        }
        if (dl && dl.chart && dl.chart.timeScale) {
          try { const r = dl.chart.timeScale().getVisibleLogicalRange();
            lines.push('可见范围=' + (r ? (r.from.toFixed(0) + '~' + r.to.toFixed(0)) : 'null')); } catch (e) {}
          try { lines.push('画布宽=' + dl._w + ' 绘图右界=' + dl._plotRight().toFixed(0)); } catch (e) {}
        }
        const arr = dl ? dl.list() : [];
        lines.push('线的条数=' + arr.length);
        arr.forEach((ln, k) => {
          lines.push('--- 线' + (k + 1) + ' [' + ln.tool + '] ---');
          (ln.pts || []).forEach((pt, i) => {
            let cx = 'null', idx = '-', barDay = '-';
            try { const v = dl._xOfPt ? dl._xOfPt(pt) : dl._xOf(pt.t); cx = v == null ? 'null' : v.toFixed(1); } catch (e) {}
            try {
              const d = dl.series.data(), li = dl._idxOfTime(pt.t, dl._dataTimes());
              idx = li == null ? '-' : li;
              barDay = (li != null && d[li]) ? fmtDay(d[li].time) : '越界';
              /* 关键：x 处对应的逻辑索引/日期（线实际画在了哪根K线上）。
               * v426：cx 是画布坐标，需先减 paneL 才是 LWC 绘图区坐标 */
              const ts = dl.chart.timeScale();
              const atLi = ts.coordinateToLogical(parseFloat(cx) - (dl._paneL ? dl._paneL() : 0));
              if (atLi != null && d[Math.round(atLi)]) barDay = 'x落在=' + fmtDay(d[Math.round(atLi)].time);
            } catch (e) {}
            lines.push(' 点' + i + ' 锚日=' + fmtDay(pt.t) + ' p=' + (pt.p == null ? '?' : pt.p.toFixed(2))
              + ' idx=' + idx + ' x=' + cx + ' ' + barDay
              + ' dx=' + (pt.dx == null ? '-' : pt.dx.toFixed(1)));
          });
        });
        out.textContent = lines.join('\n');
      } catch (e) { out.textContent = '诊断失败：' + String(e && e.message || e); }
    };
  }

  /* 选中线时锁住图表平移/缩放（v176） */
  function syncChartInter() {
    if (chart && chart.syncChartInteraction) { try { chart.syncChartInteraction(); } catch (e) {} }
  }

  /* v188：画图手势提示按当前工具给，避免选中/取消选中后提示串成「不点工具」 */
  function drawTipFor(t) {
    if (!t) return '<b>不点工具＝只编辑已有线</b>：可选中、拖动、删线、改点位，绝不会误画出新线。';
    if (t === 'ext') return '<b>波段延伸：在 A 点长按、拖到 B 点松手</b>定基准波段，'
      + '再<b>点一下 C</b>（回调结束的锚点），自动投射 100% / 200% 目标位；点一下不会落点。';
    return '<b>线段 / 射线：长按起笔、拖到终点松手</b>即成一条线（点一下不会落点）。';
  }

  /* 画图面板里「选中」相关状态（删除选中按钮 + 锚点价格输入框 + 提示文案） */
  function syncDrawSel() {
    const del = $('#dpDel');
    const id = (chart && chart.drawSelected) ? chart.drawSelected() : null;
    const has = !!id;
    if (del) del.disabled = !has;
    const box = $('#dpPts');
    if (box) {
      const item = has && chart.drawLayer ? chart.drawLayer.selectedItem() : null;
      if (!item || !item.pts || !item.pts.length) {
        box.hidden = true; box.innerHTML = '';
      } else {
        const dec = (chart && isFinite(chart.dec)) ? chart.dec : 2;
        const names = ['A', 'B', 'C', 'D', 'E'];
        const day = (t) => {
          try {
            const z = new Date(+t * 1000), p = (n) => String(n).padStart(2, '0');
            return z.getUTCFullYear() + '-' + p(z.getUTCMonth() + 1) + '-' + p(z.getUTCDate());
          } catch (e) { return ''; }
        };
        box.innerHTML = '<div class="dp-pts-h">锚点价格 · 可直接输入</div>'
          + item.pts.map((pt, i) => {
            const v = Number(pt.p);
            return '<div class="dp-pt"><label>' + (names[i] || (i + 1)) + '</label>'
              + '<input type="number" inputmode="decimal" step="' + Math.pow(10, -dec) + '"'
              + ' value="' + (isFinite(v) ? v.toFixed(dec) : '') + '"'
              + ' data-i="' + i + '" title="' + esc(day(pt.t)) + '"></div>';
          }).join('');
        box.hidden = false;
        box.querySelectorAll('input').forEach(inp => {
          inp.onchange = () => {
            const v = Number(inp.value);
            if (inp.value === '' || !isFinite(v)) { syncDrawSel(); return; }
            if (chart && chart.drawLayer && chart.drawLayer.setPointPrice(id, +inp.dataset.i, v)) {
              toast2('锚点价格已更新');
              syncDrawSel();
            } else syncDrawSel();
          };
          inp.onkeydown = (e) => { if (e.key === 'Enter') inp.blur(); };
        });
      }
    }
    const p = $('#drawPanel');
    const tip = p && p.querySelector('.dp-tip');
    if (tip && has) tip.innerHTML = '已选中一条线：可整体拖动、拖端点微调、改锚点价格、换色，点「删除选中」删除。';
    else if (tip) tip.innerHTML = drawTipFor(chart && chart.drawLayer ? chart.drawLayer.tool : null);
  }

  function toast2(msg) {
    const box = $('#toasts') || d.body;
    const el = d.createElement('div');
    el.className = 'toast mini';
    el.innerHTML = '<div class="t-b"><b>' + esc(msg) + '</b></div>';
    box.appendChild(el);
    requestAnimationFrame(() => el.classList.add('on'));
    setTimeout(() => { el.classList.remove('on'); setTimeout(() => el.remove(), 260); }, 1800);
  }

  function syncPaletteUI(c) {
    const box = $('#dpColors');
    if (!box || !c) return;
    box.querySelectorAll('.dp-c').forEach(x => x.classList.toggle('on', x.dataset.c === c));
  }

  function openDrawPanel() {
    ensureDrawPanel();
    const p = $('#drawPanel');
    if (!p) return;
    if (S.sheetMode === 'min') { toast('画图工具只在 K 线周期可用'); return; }
    p.hidden = false;
    d.body.classList.add('draw-open');      // 横屏时把图表让出右侧一列（v179）
    /* v182：打开面板**不自动选工具**（用户口径：不点工具就是为了避免误触画出新线）。
     * 但面板开着时 editOnly=true，已有线照样能选中 / 拖端点 / 整条拖 / 删除 / 改点位。 */
    if (chart && chart.drawLayer) {
      chart.setTool(null);
      chart.drawLayer.setEditOnly(true);
      p.querySelectorAll('.dp-tool').forEach(x => x.classList.remove('on'));
    }
    if (chart && chart.drawLayer) syncPaletteUI(chart.drawLayer.currentColor());
    syncDrawSel();
    const cb = $('#cbDraw');
    if (cb) cb.classList.add('on');
    const chk = $('#dp200');
    if (chk && chart && chart.drawLayer) chk.checked = chart.drawLayer.ext200On();
    const clr = $('#dpClear');
    if (clr && chart) { const n = chart.drawCount(); clr.disabled = !n; clr.textContent = n ? ('清空(' + n + ')') : '清空'; }
  }

  function closeDrawPanel() {
    const p = $('#drawPanel');
    if (p) p.hidden = true;
    d.body.classList.remove('draw-open');
    if (chart) {
      if (chart.drawLayer) chart.drawLayer.setEditOnly(false);
      chart.setTool(null);
    }
    const cb = $('#cbDraw');
    if (cb) cb.classList.remove('on');
    syncChartInter();
  }

  /* ================= v167：股价预警 =================
   * 用户口径：铃铛按钮放在「画」右边；页面参考同花顺预警页，但**左边那一列分类整列不要**
   * （盘口指标 / 技术指标 / 走势异动 / 财务指标 / 选股指标），只留「股价提醒」8 个条件。
   * 检测靠前端轮询（QuoteHub 25s 缓存 + 15s 心跳），页面关掉就没人盯了 ——
   * 这点必须在界面上写清楚，不能让人以为能后台推送。 */
  const AL = { k: null, tab: 'add' };
  let alertTick = null;

  function alertTypeDef(t) {
    if (!w.Alert) return null;
    return w.Alert.types.filter(x => x.id === t)[0] || null;
  }

  function syncAlertBadge() {
    const n = $('#cbAlertN');
    if (!n) return;
    const k = S.sheetKey;
    const c = (w.Alert && k) ? w.Alert.countFor(k) : 0;
    n.hidden = !c;
    n.textContent = c > 99 ? '99+' : String(c);
  }

  function ensureAlertSheet() {
    if ($('#alertSheet')) return;
    const div = d.createElement('div');
    div.id = 'alertSheet';
    div.className = 'al-sheet';
    div.hidden = true;
    d.body.appendChild(div);
  }

  function openAlertSheet(k) {
    if (!w.Alert) { toast2('预警模块未加载'); return; }
    ensureAlertSheet();
    AL.k = k;
    AL.tab = 'add';
    const el = $('#alertSheet');
    el.hidden = false;
    el.style.zIndex = String(Math.max(150, (Number(getComputedStyle($('#sheet')).zIndex) || 95) + 10));
    initAlertEngine();
    renderAlertSheet();
  }

  function closeAlertSheet() {
    const el = $('#alertSheet');
    if (el) el.hidden = true;
    syncAlertBadge();
  }

  function alertNotifyPerm() {
    try {
      if (w.Notification && Notification.permission === 'default') Notification.requestPermission();
    } catch (e) {}
  }

  function renderAlertSheet() {
    const el = $('#alertSheet');
    if (!el || el.hidden) return;
    const k = AL.k;
    const a = U.get(k) || { name: k };
    const q = QuoteHub.get(k);
    const dec = U.decimals(k);
    const items = w.Alert ? w.Alert.forKey(k) : [];
    const fired = items.filter(x => x.firedAt).length;
    const ups = q && q.pct != null && q.pct >= 0;

    el.innerHTML = `
      <div class="al-panel">
        <div class="al-head">
          <button class="al-x" id="alClose" aria-label="关闭">✕</button>
          <div class="al-t">
            <b>${esc(a.name)}</b>
            <span>${esc(k)} · 最新
              <em class="qpx" data-k="${esc(k)}">${q && q.price != null ? U.fmt(k, q.price) : '--'}</em>
              <em class="${ups ? 'up' : 'down'} qp" data-k="${esc(k)}">${q ? U.pct(q.pct) : '--'}</em>
            </span>
          </div>
        </div>
        <div class="al-tabs">
          <button data-t="add" class="${AL.tab === 'add' ? 'on' : ''}">添加预警</button>
          <button data-t="list" class="${AL.tab === 'list' ? 'on' : ''}">当前预警${items.length ? ' <i>' + items.length + '</i>' : ''}</button>
        </div>
        <div class="al-body" id="alBody"></div>
        <div class="al-foot">
          <span>已添加条件 <b>${items.length}</b>${fired ? '（已触发 ' + fired + '）' : ''}</span>
          <button class="al-done pri" id="alDone">${AL.tab === 'add' ? '确认添加' : '完成'}</button>
        </div>
      </div>`;

    el.querySelector('#alClose').onclick = closeAlertSheet;
    el.querySelector('#alDone').onclick = () => {
      if (AL.tab === 'add') { AL.tab = 'list'; renderAlertSheet(); return; }
      closeAlertSheet();
    };
    el.querySelectorAll('.al-tabs button').forEach(b => {
      b.onclick = () => { AL.tab = b.dataset.t; renderAlertSheet(); };
    });

    const body = el.querySelector('#alBody');
    if (AL.tab === 'add') body.innerHTML = alertAddHTML(items, q, k, dec);
    else body.innerHTML = alertListHTML(items, k, q, dec);
    if (AL.tab === 'add') wireAlertAdd(body, k, q);
    else wireAlertList(body, k);
  }

  function alertAddHTML(items, q, k, dec) {
    if (!w.Alert) return '';
    const has = (t) => items.some(x => x.type === t);
    const unitOf = (t) => t.unit === 'pct' ? '%' : (t.unit === 'days' ? '日' : '');
    const rows = w.Alert.types.map(t => `
      <div class="al-row" data-t="${t.id}">
        <span class="al-lb">${t.label}</span>
        <button class="al-add${has(t.id) ? ' has' : ''}" data-t="${t.id}">${has(t.id) ? '再加一条' : '添加'}</button>
        <div class="al-form" hidden>
          <input class="al-inp" type="number" step="any" inputmode="decimal">
          <span class="al-unit">${unitOf(t)}</span>
          <button class="al-ok">确定</button>
          <button class="al-cancel">取消</button>
        </div>
      </div>`).join('');
    return rows + `
      <div class="al-note">
        <b>提示</b>：预警只在「异动看板」打开时检测（浏览器限制，关掉页面就停了）。
        点一次「添加」会申请系统通知权限，允许后停在别的页面也能收到横幅。
      </div>`;
  }

  function wireAlertAdd(body, k, q) {
    body.querySelectorAll('.al-row').forEach(row => {
      const t = row.dataset.t;
      const def = alertTypeDef(t);
      if (!def) return;
      const addBtn = row.querySelector('.al-add');
      const form = row.querySelector('.al-form');
      const inp = row.querySelector('.al-inp');
      addBtn.onclick = () => {
        if (def.unit === 'none') { doAlertAdd(k, t, null); return; }
        addBtn.hidden = true;
        form.hidden = false;
        /* 默认值：价格给现价、百分比给 3、N 日新高低给 20（用户参考图 3 就是 20 日） */
        inp.value = def.unit === 'price'
          ? (q && q.price != null ? String(q.price) : '')
          : (def.unit === 'days' ? String(def.def || 20) : '3');
        inp.focus();
        try { inp.select(); } catch (e) {}
      };
      row.querySelector('.al-cancel').onclick = () => { form.hidden = true; addBtn.hidden = false; };
      row.querySelector('.al-ok').onclick = () => {
        const v = parseFloat(inp.value);
        if (!isFinite(v)) { toast2('请填一个数字'); return; }
        doAlertAdd(k, t, v);
      };
      inp.onkeydown = (e) => { if (e.key === 'Enter') row.querySelector('.al-ok').click(); };
    });
  }

  function doAlertAdd(k, t, v) {
    if (!w.Alert) return;
    const item = w.Alert.add(k, t, v);
    if (!item) { toast2('这个条件添加失败，请检查数值'); return; }
    alertNotifyPerm();
    toast2('已添加：' + w.Alert.text(item, U.decimals(k)));
    renderAlertSheet();
    syncAlertBadge();
  }

  function alertListHTML(items, k, q, dec) {
    if (!items.length) {
      return '<div class="al-empty">还没有设置预警。<br>切到「添加预警」选一个条件吧 —— 比如「股价涨到 1,200」。</div>';
    }
    const now = q && q.price != null ? q.price : null;
    const cards = items.map(x => {
      const t = alertTypeDef(x.type);
      const fired = !!x.firedAt;
      const freqTxt = { once: '仅一次', daily: '每日一次', multi: '每日多次' }[x.freq || 'once'] || '仅一次';
      const when = fired ? new Date(x.firedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
      return `
        <div class="al-item${fired ? ' fired' : ''}" data-id="${esc(x.id)}" title="点开编辑预警">
          <div class="al-i-b">
            <b>${esc(w.Alert.text(x, dec))}</b>
            <span>${fired ? ('已触发 · ' + when) : ('监控中 · ' + freqTxt + (now != null ? ' · 现价 ' + U.fmt(k, now) : ''))}</span>
          </div>
          ${fired ? '<button class="al-rearm">重新启用</button>' : ''}
          <button class="al-del">删除</button>
          <span class="al-i-arrow" aria-hidden="true">›</span>
        </div>`;
    }).join('');
    const log = (w.Alert.log() || []).filter(x => x.k === k).slice(-4).reverse();
    const logHTML = log.length ? `
      <div class="al-log">
        <div class="al-log-h">最近触发</div>
        ${log.map(x => `<div class="al-log-r"><span>${esc(w.Alert.text(x, dec))}</span><em>${new Date(x.at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</em></div>`).join('')}
      </div>` : '';
    return `<div class="al-list">${cards}</div>${logHTML}
      <div class="al-note"><b>说明</b>：点卡片可编辑条件数值与提醒频次。「仅提醒一次」触发后预警自动消失；
      「每日一次 / 每日多次」会一直保留并继续监控。提醒只在「异动看板」打开时检测。</div>
      <div class="al-clear"><button id="alClearKey">清空该品种全部预警</button></div>`;
  }

  function wireAlertList(body, k) {
    body.querySelectorAll('.al-item').forEach(el => {
      const id = el.dataset.id;
      /* v189：点卡片（不点按钮）→ 打开「编辑预警」窗口 */
      el.onclick = (e) => {
        if (e.target.closest('button')) return;
        openAlertEdit(id);
      };
      const del = el.querySelector('.al-del');
      if (del) del.onclick = () => { w.Alert.remove(id); renderAlertSheet(); syncAlertBadge(); };
      const re = el.querySelector('.al-rearm');
      if (re) re.onclick = () => { w.Alert.rearm(id); renderAlertSheet(); syncAlertBadge(); };
    });
    const clr = body.querySelector('#alClearKey');
    if (clr) clr.onclick = () => { w.Alert.clearKey(k); renderAlertSheet(); syncAlertBadge(); };
  }

  /* ================= v189：编辑预警窗口 =================
   * 用户口径：点「当前预警」里的某条 → 弹出「编辑预警」页（参考通达信截图），
   * 只保留「预警条件」和「提醒频次」两张卡片。
   * 「推送方式」（APP / 微信 / PC 推送）整卡不出现 —— 我们做不到后台推送，
   * 挂在那里没有意义，也不许假装支持。
   * 提醒频次默认且仅支持「仅提醒一次」：触发并提醒后这条预警自动消失。 */
  function closeAlertEdit() {
    const el = $('#alertEdit');
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }

  function openAlertEdit(id) {
    if (!w.Alert) return;
    const it = (w.Alert.all() || []).filter(x => x.id === id)[0];
    if (!it) return;
    const k = it.k;
    const a = U.get(k) || { name: k };
    const q = QuoteHub.get(k);
    const def = alertTypeDef(it.type) || { label: '预警条件', unit: 'price' };
    const unit = def.unit === 'pct' ? '%' : (def.unit === 'days' ? '日' : '元');
    const dec = U.decimals(k);
    const up = !!(q && q.pct != null && q.pct >= 0);
    const curFreq = it.freq || 'once';
    let pickFreq = curFreq;
    closeAlertEdit();
    const div = d.createElement('div');
    div.id = 'alertEdit';
    div.className = 'al-edit';
    div.innerHTML = `
      <div class="ae-panel">
        <div class="ae-head">
          <button class="ae-back" id="aeBack" aria-label="返回">‹</button>
          <b>编辑预警</b>
          <button class="ae-x" id="aeX" aria-label="关闭">✕</button>
        </div>
        <div class="ae-quote">
          <div class="ae-qname"><b>${esc(a.name)}</b><span>${esc(k)}</span></div>
          <div class="ae-qnum">最新价 <em class="${up ? 'up' : 'down'}">${q && q.price != null ? U.fmt(k, q.price) : '--'}</em>
            <span class="${up ? 'up' : 'down'}">${q ? U.pct(q.pct) : '--'}</span></div>
        </div>
        <div class="ae-body">
          <section class="ae-card">
            <h3>预警条件</h3>
            <div class="ae-cond">
              <span class="ae-lb">${esc(def.label)}</span>
              <input id="aeVal" type="number" step="any" inputmode="decimal" value="${it.val == null ? '' : it.val}">
              <span class="ae-unit">${unit}</span>
            </div>
            <button class="ae-more" id="aeMore">+ 继续添加预警</button>
          </section>
          <section class="ae-card">
            <h3>提醒频次</h3>
            <div class="ae-freq${curFreq === 'once' ? ' on' : ''}" data-f="once">
              <div><b>仅提醒一次</b><span>股价触发、提醒完成，这条预警会自动消失</span></div><i>✓</i>
            </div>
            <div class="ae-freq${curFreq === 'daily' ? ' on' : ''}" data-f="daily">
              <div><b>每日一次</b><span>每天最多提醒一次，次日自动重新生效</span></div><i>✓</i>
            </div>
            <div class="ae-freq${curFreq === 'multi' ? ' on' : ''}" data-f="multi">
              <div><b>每日多次</b><span>每次股价重新触及条件都提醒</span></div><i>✓</i>
            </div>
          </section>
          <div class="ae-note">提醒仅在「异动看板」打开时检测；每次触发会留一条「最近触发」记录。</div>
        </div>
        <div class="ae-foot"><button class="ae-save pri" id="aeSave">保存预警</button></div>
      </div>`;
    d.body.appendChild(div);
    const back = () => { closeAlertEdit(); renderAlertSheet(); };
    div.querySelector('#aeBack').onclick = back;
    div.querySelector('#aeX').onclick = back;
    div.querySelector('#aeMore').onclick = () => {
      closeAlertEdit();
      AL.tab = 'add';
      renderAlertSheet();
    };
    /* v191：三个频次互斥可选，默认「仅提醒一次」 */
    div.querySelectorAll('.ae-freq').forEach(row => {
      row.onclick = () => {
        pickFreq = row.dataset.f;
        div.querySelectorAll('.ae-freq').forEach(x => x.classList.toggle('on', x === row));
      };
    });
    div.querySelector('#aeSave').onclick = () => {
      const v = parseFloat(div.querySelector('#aeVal').value);
      if (!isFinite(v)) { toast2('请填一个有效数值'); return; }
      if (def.unit === 'days' && v < 2) { toast2('天数至少 2 日'); return; }
      w.Alert.update(id, v, pickFreq);
      toast2('预警已保存');
      closeAlertEdit();
      renderAlertSheet();
      syncAlertBadge();
    };
  }

  /* 预警触发的表现：页面内红色 toast + 可选系统通知 + 一声提示音 */
  function alertFire(item, q) {
    const k = item.k;
    const a = U.get(k) || { name: k };
    const cond = w.Alert ? w.Alert.text(item, U.decimals(k)) : '';
    const nowTxt = (q && q.price != null) ? U.fmt(k, q.price) : '--';
    try { beep(2, 'price'); } catch (e) {}

    const box = $('#toasts') || d.body;
    const el = d.createElement('div');
    el.className = 'toast alert';
    el.innerHTML = `<span class="t-dot"></span>
      <div class="t-b"><b>🔔 ${esc(a.name)} 预警触发</b>
      <span>${esc(cond)} · 现价 ${esc(nowTxt)}</span></div>
      <button class="t-go">看图</button>
      <button class="t-x">✕</button>`;
    box.appendChild(el);
    requestAnimationFrame(() => el.classList.add('on'));
    const kill = () => { el.classList.remove('on'); setTimeout(() => el.remove(), 260); };
    const timer = setTimeout(kill, 20000);
    el.querySelector('.t-x').onclick = () => { clearTimeout(timer); kill(); };
    el.querySelector('.t-go').onclick = () => { clearTimeout(timer); kill(); openSheet(k); };
    while (box.children.length > 3) box.firstChild.remove();

    /* v615：通知内嵌分时图——取图失败照旧发纯文字通知 */
    notifChartPng(k).then(png =>
      sysNotify('🔔 ' + a.name + ' 预警触发', cond + ' · 现价 ' + nowTxt, 'mm-alert-' + item.id, 'price', png)
    ).catch(() => sysNotify('🔔 ' + a.name + ' 预警触发', cond + ' · 现价 ' + nowTxt, 'mm-alert-' + item.id, 'price'));
  }

  function initAlertEngine() {
    if (!w.Alert || initAlertEngine._done) return;
    initAlertEngine._done = true;
    w.Alert.onFire = (item, q) => alertFire(item, q);
    w.Alert.onChange = () => { syncAlertBadge(); renderAlertSheet(); };
    /* N 日新高/新低要一个参照区间：用日 K 算「前 N 个交易日」的最高/最低
     * （把今天那根还没走完的剔掉，否则今天的高点永远等于现价，一加就触发）。 */
    const alertDailyCache = {};
    async function alertDailyRange(k, n) {
      const now = Date.now();
      let e = alertDailyCache[k];
      if (!e || now - e.at > 10 * 60000) {
        const d = await w.API.candles(k, 'd');
        e = alertDailyCache[k] = { at: now, pts: (d && d.points) || [] };
      }
      const pts = e.pts.slice();
      const today = new Date().toISOString().slice(0, 10);
      if (pts.length && new Date(pts[pts.length - 1].time * 1000).toISOString().slice(0, 10) === today) pts.pop();
      const arr = pts.slice(-Math.max(2, Math.round(n || 20)));
      let hi = null, lo = null;
      for (const p of arr) {
        if (isFinite(p.high) && p.high > 0) hi = (hi == null) ? p.high : Math.max(hi, p.high);
        if (isFinite(p.low) && p.low > 0) lo = (lo == null) ? p.low : Math.min(lo, p.low);
      }
      return { high: hi, low: lo };
    }

    const tick = async () => {
      markTask('预警扫描alertTick');
      try {
        const keys = w.Alert.activeKeys();
        if (!keys.length) return;
        await QuoteHub.refresh(keys.concat(S.sheetKey ? [S.sheetKey] : []));
        /* 先把「创新高/新低」的参照区间补齐 */
        const items = (w.Alert.all() || []).filter(x => !x.firedAt && (x.type === 'newHigh' || x.type === 'newLow'));
        const seen = {};
        for (const it of items) {
          const n = Math.max(2, Math.round(it.val || 20));
          const sk = it.k + ':' + n;
          if (seen[sk]) continue;
          seen[sk] = 1;
          try {
            const r = await alertDailyRange(it.k, n);
            if (r.high != null) w.Alert.daily[sk] = r;
          } catch (e) {}
        }
        /* v634【盘前误触发】预警原先直接吃 QuoteHub.cache，冷启动首屏快照
         * （loadQuoteSnap 的 12h 内旧价，q.snapped=true）会被当成现价参与比较：
         * A股 08:50 未开盘，昨收价触达用户设的「股价跌到 X」→ 一堆假预警。
         * 修：实时价类预警（above/below/涨跌幅/5分钟）只在「品种开盘 + 报价非快照
         * + TTL 内」才传进 check；留空即不判断，不误报。新高新低用日K算，
         * 收盘后仍可检查，保持原行为。 */
        const _aq = {};
        const _nowT = Date.now();
        const _priceTypes = { above: 1, below: 1, pctUp: 1, pctDown: 1, m5Up: 1, m5Down: 1 };
        try {
          (w.Alert.all() || []).forEach(it => {
            if (!it || !it.k || !_priceTypes[it.type]) return;
            const q = QuoteHub.cache[it.k];
            if (!q || q.snapped || q.price == null || !isFinite(q.price)) return;
            if (q.at && _nowT - q.at > 60000) return;      // 超过 1 分钟的旧报价不判
            let sess = null;
            try { sess = sessionOf(it.k); } catch (e) {}
            if (!sess || !sess.open) return;               // 休市/盘前不判价格预警
            _aq[it.k] = q;
          });
        } catch (e) {}
        w.Alert.check(_aq);
        syncAlertBadge();
      } catch (e) {}
    };
    if (!alertTick) alertTick = setInterval(tick, 15000);
    setTimeout(tick, 6000);
    d.addEventListener('visibilitychange', () => { if (!d.hidden) tick(); });
  }

  /* v686【全屏退出卡死 · 自检闭环】
   * 真机复现：原生已移除全屏 View / 回竖屏，但 body.chart-fs + 旧横屏 100vh 残留，
   * 用户看到「上半截 legend + 下半截纯黑」。v685 只靠原生 evaluateJavascript 单点清理，
   * 方向切换期间该回调会丢失/早退，于是清不掉。
   * 这里让 H5 自己闭环：记录「我进入了图表全屏」的意图 fsIntent，并周期性对照原生
   * NativePulse.isFullscreenActive()（mCustomView!=null || mLandscapeLocked）。
   * 原生说已退出、H5 却还留着 chart-fs → 判定残留，直接 __forceExitFs()。
   * 仅在 APK（有 NativePulse 桥）启用，纯浏览器环境仍走原 fullscreenchange 语义，避免误清。 */
  let fsIntent = false, fsEnterAt = 0;

  /* ---- v164：横屏全屏（画图时把图表铺满屏幕） ----
   * 用户的场景：手机竖屏 300px 高的图根本没法精细画线，参考图也是横屏大盘面。
   * 做法：body 挂 chart-fs 类 → 隐藏标题/周期条/资讯，图表 fixed 铺满；
   * 同时尝试原生全屏 + 锁横屏（Android Chrome 支持，WebView 里多半会被拒，拒了就只保留铺满效果）。 */
  function setFsBtn(on) {
    const btn = $('#cbFull');
    if (!btn) return;
    btn.classList.toggle('on', !!on);
    /* v186：全屏后不再放 ✕（太容易误触），退出统一用手机返回键 */
    btn.textContent = '⛶';
    btn.title = '横屏全屏：图表铺满屏幕，方便画图（按手机返回键退出）';
    btn.hidden = !!on;
  }

  function ensureFsHint() {
    const old = document.getElementById('fsHint');
    if (old) old.parentNode && old.parentNode.removeChild(old);
    const h = document.createElement('div');
    h.id = 'fsHint'; h.className = 'fs-hint';
    h.innerHTML = '<span>已全屏 · 把手机横过来即可横向看图（点此关闭提示）</span>';
    h.onclick = () => { if (h.parentNode) h.parentNode.removeChild(h); };
    d.body.appendChild(h);
    /* 3.6 秒后自己淡出，不做常驻遮罩 —— 之前那个 inset:0 的提示层
     * 会把整个图表盖住点不到，等于「进了全屏反而不能画」。 */
    setTimeout(() => { if (h && h.parentNode) h.classList.add('out'); }, 3600);
    setTimeout(() => { if (h && h.parentNode) h.parentNode.removeChild(h); }, 4600);
  }

  /* 手机横竖屏 / 进出全屏时，图表容器尺寸会变；lightweight-charts 的 autoSize
   * 会自己重排，但覆盖层 canvas 必须跟着重算一次，否则画笔坐标会整体偏移。 */
  function _fsResizeSoon() {
    const kick = () => { if (chart && chart.drawLayer) chart.drawLayer.resize(); };
    [80, 260, 520, 900].forEach(t => setTimeout(kick, t));
  }

  function _tryLockLandscape(tries) {
    try {
      const so = w.screen && w.screen.orientation;
      if (!so || !so.lock) return;
      const p = so.lock('landscape');
      if (p && p.catch) p.catch(() => {
        /* 部分浏览器要求「进入全屏之后」才能锁方向，失败就再等一拍重试 */
        if (tries > 0) setTimeout(() => _tryLockLandscape(tries - 1), 320);
      });
    } catch (e) {
      if (tries > 0) setTimeout(() => _tryLockLandscape(tries - 1), 320);
    }
  }

  function enterChartFS() {
    d.body.classList.add('chart-fs');
    fsIntent = true; fsEnterAt = Date.now();
    setFsBtn(true);
    /* v196：返回键交给统一分层返回栈；哨兵由全局 click / popstate 监听重算，
     * 这里不自己压，避免「关闭瞬间」多压一条导致返回键空转。 */
    const el = d.documentElement;
    let p = null;
    try {
      if (el.requestFullscreen) p = el.requestFullscreen({ navigationUI: 'hide' });
    } catch (e) { p = null; }
    /* 用户口径：「要横向全屏，不是竖着铺满」。
     * Android Chrome/Edge 在真全屏下能强制锁横屏（即使系统关了自动旋转），
     * 这是唯一能让「点一下就变横屏」的路径；PWA/WebView 里锁不动的，
     * 靠 manifest 的 orientation:"any" 让用户转手机就能横过来，此时给一条轻提示。 */
    const after = () => {
      _tryLockLandscape(2);
      /* v255：WebView 里 screen.orientation.lock 通常锁不动 —— 直接调原生桥
       * 强制横屏（APK v1.5.8 NativePulse.setLandscape）。浏览器里没这个桥，静默跳过。 */
      try {
        const np = w.NativePulse;
        if (np && np.setLandscape) np.setLandscape(true);
      } catch (e) {}
      const portrait = () => (w.innerHeight || 0) > (w.innerWidth || 0);
      setTimeout(() => { if (portrait() && d.body.classList.contains('chart-fs')) ensureFsHint(); }, 700);
    };
    if (p && p.then) p.then(after).catch(() => after()); else after();
    _fsResizeSoon();
  }

  function exitChartFS() {
    fsIntent = false;
    if (!d.body.classList.contains('chart-fs')) return;
    d.body.classList.remove('chart-fs');
    setFsBtn(false);
    /* v180：退出全屏时画图面板必须一起收起。
     * 原来只退全屏、面板留着 → 面板是 position:fixed 的，退出后还挂在页面上
     * 盖住行情列表（用户反馈「退出全屏后划线工具还在页面上面」）。
     * 面板本来就属于「全屏画图」场景，退出即结束画图，语义也一致。 */
    try { closeDrawPanel(); } catch (e) {}
    const h = document.getElementById('fsHint');
    if (h && h.parentNode) h.parentNode.removeChild(h);
    try { if (d.fullscreenElement && d.exitFullscreen) d.exitFullscreen(); } catch (e) {}
    try {
      if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock();
    } catch (e) {}
    /* v255：退出图表全屏 → 回竖屏（与进入时 setLandscape(true) 配对） */
    try {
      const np = w.NativePulse;
      if (np && np.setLandscape) np.setLandscape(false);
    } catch (e) {}
    _fsResizeSoon();
    /* v272：退出全屏必须回收/重算 history 哨兵。
     * v197 把配对逻辑挪进 bkSync 后，只在 click/Esc/popstate 触发；
     * 原生返回键走 handleBack() 直接退全屏（无 click、无 popstate），
     * 哨兵就残留在 history 里，第二次返回空转 —— 这里补上配对。
     * 延迟 60ms：等 fullscreenchange 把 fullscreenElement 清空再重算。 */
    setTimeout(() => { try { bkSync(); } catch (e) {} }, 60);
  }

  function toggleChartFS() {
    if (d.body.classList.contains('chart-fs')) exitChartFS(); else enterChartFS();
  }

  /* 横竖屏切换 / 用户按返回键退出系统全屏时，同步状态并重算画笔尺寸 */
  w.addEventListener('orientationchange', () => setTimeout(_fsResizeSoon, 280));
  d.addEventListener('fullscreenchange', () => {
    _fsResizeSoon();
    if (!d.fullscreenElement && d.body.classList.contains('chart-fs')) exitChartFS();
  });
  /* ============ v196：手机返回键分层退出 ============
   * 原生壳 onBackPressed → web.canGoBack() → web.goBack() → popstate。
   * 只要当前有「可关闭的层」，就保持一条哨兵 history 条目；
   * 按返回键弹出哨兵 → 只关最上面那一层，回到它的主界面（新闻页/事件页/行情页），
   * 而不是直接走「再按一次退出 APP」。所有层都关掉后不再补哨兵，
   * 此时再按返回键才轮到原生双击退出，符合手机习惯。
   * 用户口径：行情详情→行情页、事件详情→事件页、新闻详情→新闻页。 */
  let bkGuard = false, bkIgnore = 0;

  function bkTop() {
    if ($('#alertEdit')) return closeAlertEdit;
    if ($('#gapCfg')) return closeGapCfg;
    if ($('#indCfg')) return closeIndCfg;
    const lk = $('#linkView'); if (lk && lk.classList.contains('on')) return closeLink;
    const pk = $('#picker'); if (pk && pk.classList.contains('on')) return () => pk.classList.remove('on');
    const sm = $('#sModal'); if (sm && sm.classList.contains('on')) return () => sm.classList.remove('on');
    if (d.body.classList.contains('chart-fs')) return exitChartFS;
    /* v272【全屏返回按两次 · 网页侧配对】系统全屏（赚钱效应 iframe 全屏等）
     * 也要算一层。原来 bkTop 只认 chart-fs，iframe 全屏时顶层是 null、不压哨兵，
     * H5 层级与原生/浏览器的全屏状态对不齐。 */
    if (d.fullscreenElement || d.webkitFullscreenElement) {
      return function exitSysFs() { try { if (w.__exitFs) w.__exitFs(); } catch (e) {} };
    }
    const ns = $('#newsSheet'); if (ns && ns.classList.contains('on')) return closeNews;
    const sh = $('#sheet'); if (sh && sh.classList.contains('on')) return closeSheet;
    if (S.eventOpen) return () => { S.eventOpen = null; renderEvent(); };
    const dp = $('#drawPanel'); if (dp && !dp.hidden) return closeDrawPanel;
    return null;
  }

  function bkSync() {
    const has = !!bkTop();
    if (has && !bkGuard) {
      try { w.history.pushState({ mmGuard: 1 }, ''); bkGuard = true; } catch (e) {}
    } else if (!has && bkGuard) {
      bkGuard = false;
      bkIgnore++;
      try { w.history.back(); } catch (e) { bkIgnore--; }
    }
  }

  w.addEventListener('popstate', () => {
    if (bkIgnore > 0) { bkIgnore--; return; }
    if (!bkGuard) return;
    bkGuard = false;                 // 哨兵已被返回键弹出
    const fn = bkTop();
    if (fn) { try { fn(); } catch (e) {} }
    /* v257【返回键退出全屏要回竖屏】原生侧 onHideCustomView 已补方向恢复；
     * 这里再兜一层：任何一层被返回键关掉后，只要当前没有系统全屏元素，
     * 就把 WebView 方向恢复成竖屏，避免停在横屏要用户手动翻转。 */
    setTimeout(() => {
      try {
        const np = w.NativePulse;
        if (np && np.setLandscape && !d.fullscreenElement) np.setLandscape(false);
      } catch (e) {}
    }, 80);
    /* 关掉一层后重算：还有层 → 再压一条哨兵（下次继续逐层退）；
     * 没有层 → 不补，下一次返回键才轮到原生「再按一次退出 APP」。 */
    /* v362：等 WebView 把本次 goBack 事务落地再重算，避免与 popstate 期间的
     * pushState 抢同一个历史栈（真机手势返回第二次直接退出 APP 的根因）。 */
    setTimeout(() => { try { bkSync(); } catch (e) {} }, 80);
  });
  /* 任何点击 / Esc 之后重算哨兵（覆盖点 ×、点返回按钮、点空白关闭等所有入口） */
  d.addEventListener('click', () => setTimeout(() => { try { bkSync(); } catch (e) {} }, 0), true);
  d.addEventListener('keydown', (e) => { if (e.key === 'Escape') setTimeout(() => { try { bkSync(); } catch (er) {} }, 0); });
  /* v1.5.10：原生返回键会调它 —— 除了退出主站 chart-fs，还要通知赚钱效应
   * iframe 退出它自己的全屏（iframe 的 fullscreenElement 在 iframe 文档里，
   * 父页面 document.exitFullscreen() 管不到），否则竖屏回来了但页面还是全屏态。 */
  w.__exitFs = () => {
    if (d.body.classList.contains('chart-fs')) exitChartFS();
    /* v266：赚钱效应 iframe 的全屏由顶层文档发起，返回键要同时退全屏 + 回竖屏 */
    try {
      if (d.fullscreenElement || d.webkitFullscreenElement)
        (d.exitFullscreen || d.webkitExitFullscreen || function () {}).call(d);
    } catch (e) {}
    try { if (w.NativePulse && w.NativePulse.setLandscape) w.NativePulse.setLandscape(false); } catch (e) {}
    try {
      const f = $('#effectFrame');
      if (f && f.contentWindow) f.contentWindow.postMessage({ mm_exit_fs: 1 }, '*');
    } catch (e) {}
    const fb = $('#effFull'); if (fb) fb.textContent = '全屏';
    /* v272：原生返回键调这里退全屏，同样要重算哨兵（无 click / 无 popstate） */
    setTimeout(() => { try { bkSync(); } catch (e) {} }, 60);
  };

  /* v685【全屏退出半屏黑根治】部分 ROM 的 WebChromeClient 全屏回调顺序不确定：
   * 原生已把全屏 View 移除，H5 却仍留着 body.chart-fs + 旧横屏的 100vh 高度，
   * 用户看到的就是「上半截 K 线 + 下半截纯黑，点什么都没反应」。
   * 与 __exitFs 不同，这里**无条件**清状态（不依赖 fullscreenElement / class 判断），
   * 原生在退出全屏时与方向落定后再各调一次，确保残留状态不可能存活。 */
  w.__forceExitFs = () => {
    fsIntent = false;
    try {
      d.body.classList.remove('chart-fs');
      d.body.classList.remove('draw-open');
      if (chart && chart.drawLayer) {
        try { chart.drawLayer.setTool(null); } catch (e) {}
      }
      try { closeDrawPanel(); } catch (e) {}
      const hint = $('#fsHint');
      if (hint && hint.parentNode) hint.parentNode.removeChild(hint);
      if (d.fullscreenElement || d.webkitFullscreenElement)
        (d.exitFullscreen || d.webkitExitFullscreen || function () {}).call(d);
      if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock();
      /* 赚钱效应 iframe 的全屏在子文档里，顶层 exitFullscreen 管不到 */
      const f = $('#effectFrame');
      if (f && f.contentWindow) f.contentWindow.postMessage({ mm_exit_fs: 1 }, '*');
      /* 旧横屏视口高度可能写进内联 style / 变量，显式清空再强制重排 */
      const sh = $('#sheet'), host = $('#chartHost');
      if (sh) { sh.style.height = ''; sh.style.maxHeight = ''; sh.style.transform = ''; }
      if (host) { host.style.height = ''; host.style.minHeight = ''; }
      d.body.style.overflow = '';
      setFsBtn(false);
      try { w.dispatchEvent(new Event('resize')); } catch (e) {}
      _fsResizeSoon();
      setTimeout(() => { try { w.dispatchEvent(new Event('resize')); } catch (e) {} }, 360);
    } catch (e) {}
    try { if (w.NativePulse && w.NativePulse.setLandscape) w.NativePulse.setLandscape(false); } catch (e) {}
    setTimeout(() => { try { bkSync(); } catch (e) {} }, 80);
    return true;
  };

  /* v686【自检主函数】原生状态 vs H5 意图对照。
   * 触发源：①方向切换 ②resize ③页面重新可见 ④1.2s 周期兜底。
   * 判据：
   *   - 没有原生桥（浏览器）→ 不介入，交给现有 fullscreenchange。
   *   - H5 声称在全屏（body.chart-fs）但原生既无全屏 View 也未锁横屏 → 残留，清。
   *   - 进入全屏后 2.5s 宽限：等 setLandscape(true) 的桥调用与 onShowCustomView 落地，防误清。
   * 幂等：__forceExitFs 自身幂等，重复调用无副作用。 */
  let fsSyncBusy = false;
  w.__fsSync = function (force) {
    try {
      const np = w.NativePulse;
      if (!np || typeof np.isFullscreenActive !== 'function') return false;
      if (!d.body.classList.contains('chart-fs')) {
        /* H5 已不在全屏但原生还锁着横屏 → 补一次回竖屏（iframe 全屏由它自己管，这里只管图表） */
        if (!fsIntent) {
          try { if (typeof np.isFullscreenActive === 'function' && !np.isFullscreenActive()) return false; } catch (e) {}
        }
        return false;
      }
      if (!force && Date.now() - fsEnterAt < 2500) return false;
      let nativeActive = false;
      try { nativeActive = !!np.isFullscreenActive(); } catch (e) { return false; }
      if (nativeActive) return false;   /* 原生确实还在全屏 → 正常态 */
      /* 原生已退出、H5 还留着 chart-fs → 半屏黑残留 */
      w.__forceExitFs();
      return true;
    } catch (e) { return false; }
  };
  /* 方向切换：方向落定后 3 次对照（0/350/900），覆盖 ROM 回调错乱与 100vh 重算延迟 */
  w.addEventListener('orientationchange', () => {
    [0, 350, 900, 1500].forEach(t => setTimeout(() => { try { w.__fsSync(); } catch (e) {} }, t));
  });
  /* resize 节流：转屏期间 WebView 会连发多次 resize，只在最后一次后对照 */
  let fsResizeT = 0;
  w.addEventListener('resize', () => {
    clearTimeout(fsResizeT);
    fsResizeT = setTimeout(() => { try { w.__fsSync(); } catch (e) {} }, 420);
  });
  /* 周期兜底：只在 H5 处于 chart-fs 时才检查原生状态，开销可忽略 */
  if (!w.__fsTimer) {
    w.__fsTimer = setInterval(() => {
      if (d.body && d.body.classList.contains('chart-fs')) {
        try { w.__fsSync(); } catch (e) {}
      }
    }, 1200);
  }
  w.__bkSync = bkSync;
  /* 返回栈调试/测试句柄：只读，不参与业务逻辑（供 tools/check_back_fullscreen.py 实测） */
  w.__bkDebug = function () {
    const f = bkTop();
    return {
      guard: bkGuard, ignore: bkIgnore, top: f ? (f.name || 'anon') : null,
      fs: !!(d.fullscreenElement || d.webkitFullscreenElement),
      chartfs: d.body.classList.contains('chart-fs'),
      state: w.history.state || null
    };
  };

  function closeSheet() {
    try { closeDrawPanel(); } catch (e) {}
    try { exitChartFS(); } catch (e) {}
    const sheet = $('#sheet');
    sheet.classList.remove('on');
    sheet.style.zIndex = '';   // 还原内联 z-index，免得影响下次的层叠
    /* v359【后退回搜索页】从搜索结果点进的详情，✕ / 点遮罩 / 手机返回键
     * 都会走这里：重新打开搜索面板并恢复刚才的搜索词，而不是直接掉回行情列表。
     * 再按一次返回键才轮到 bkTop() 关 picker，形成「详情 → 搜索 → 行情」两级。 */
    const backToPicker = S.sheetFrom === 'picker';
    S.sheetFrom = null;
    syncLock();
    if (backToPicker) {
      S._pkRestore = S._pkQuery || '';
      try { openPicker(); } catch (e) {}
      /* v362【返回键第二层 · 真机修正】v361 在这里同步 bkSync() 压哨兵，
       * 但它发生在 WebView 的 goBack() → popstate 处理**期间**：此时同步
       * pushState 会撞上尚未完成的返回事务，WebView 可能不把它算进后退栈，
       * 于是第二次返回 canGoBack()=false，手势返回通道直接 finish() 退出 APP。
       * 改为等本次返回事务落地后再压（80ms），与 popstate 末尾的重算配合。 */
      setTimeout(() => { try { bkSync(); } catch (e) {} }, 80);
    }
  }

  /* ---------------- 真实快讯接入 ---------------- */
  let liveIds = new Set();

  function normItem(it) {
    /* 空值保护：hydrateFromPool / backfill / pollFlash 三条链路都会调它，
     * 任何一条传进半成品（null、无 id、无标题）都不能把整个首屏打崩 ——
     * 之前 normItem(null) 抛异常，直接导致「刷新后全屏空白 10 秒」。 */
    if (!it || !it.id || !it.title) return null;
    // v455【未来时间防护】源头若解析错时区会产生未来时间戳（昨夜10:16固定时间bug），
    // 超过当前5分钟的视为污染，钳制为当前时间，避免"10:16·刚刚"永远霸占顶部。
    let ts0 = it.ts ? new Date(it.ts).getTime() : Date.now();
    if (!isFinite(ts0) || ts0 > Date.now() + 5 * 60 * 1000) ts0 = Date.now();
    const item = {
      id: it.id,
      ts: ts0,
      level: (it.level || 'A').toUpperCase(),
      cat: it.cat || '快讯',
      // v452：云端KV池带来的 LLM 分级标记必须透传，否则 AI 角标丢失
      /* v132【LLM覆盖层抬级残留】LLM贴标停用（overlay.disabled）后，历史条目里的
       * aiGraded 不得再透传/保留，否则旧 LLM 判的 A/政治事件 会被 merge 永久保留、
       * 连 gv 升级重算都绕过去（本地规则已判 B，显示仍停在旧 LLM 覆盖的 A/其他分类）。 */
      aiGraded: (it.aiGraded === true) && !!(w.__llmNewsOverlay && !w.__llmNewsOverlay.disabled),
      /* v478b：判级来源版本标记必须随条目透传+回写池子，否则重算后标记丢失，
       * 下次启动又被当成旧贴标反复重算。 */
      gradeSrc: it.gradeSrc || '',
      region: it.region || '',
      title: it.title,
      brief: it.brief || '',
      /* 【中英对照】订阅源（川普推文 / 口罩哥）的英文原文必须带进信息流对象。
       * 池子和抓取链路都存了 titleEn / briefEn，但这里只映射固定字段，
       * 少这两行 → 卡片和详情页永远拿不到原文，中英对照等于没做。 */
      titleEn: it.titleEn || '',
      briefEn: it.briefEn || '',
      src: it.src || '实时源',
      url: it.url || '',
      /* 【关键】标红标记必须带进信息流对象。
       * 以前这里没有 important，导致 S.news 里每条 important 都是 undefined，
       * 「只显示标红」的 passRed 闸完全失效（red 统计永远是 0），
       * 用户才会看到 300+ 条非标红新闻 —— 这是「只标红没效果」的真正根因。 */
      important: !!it.important,
      impIdx: Number(it.impIdx || 0),
      direct: Array.isArray(it.direct) ? it.direct.filter(x => x && U.get(x.k)) : [],
      cn: Array.isArray(it.cn) ? it.cn.filter(x => x && U.get(x.k)) : [],
      us: Array.isArray(it.us) ? it.us.filter(x => x && U.get(x.k)) : [],
      hk: Array.isArray(it.hk) ? it.hk.filter(x => x && U.get(x.k)) : [],
      // 行情验证结果：新闻声称的「拉升/暴跌」是否被 K 线印证（由 news-spike 回写）
      assets: Array.isArray(it.assets) ? it.assets
        : (Array.isArray(it.direct) ? it.direct.map(x => x && x.k).filter(Boolean) : []),
      spike: it.spike || null,
      chain: Array.isArray(it.chain) ? it.chain : null,
      noAsset: !!it.noAsset,
      // 公司类新闻的标记要带进前端：合并/归因时不能给它挂宏观标的
      firm: !!(it.firm || it.cat === '公司事项' || it.cat === '公司重大'),
      // 分级规则版本：写进池子，下次启动时版本对不上就用新规则重算
      gv: it.gv || (w.LiveNews && w.LiveNews.GRADE_VER) || 0,
      live: true
    };
    /* 用户手改过的分级必须一路带着走：池子会按 gv 重算，
     * 不在这里覆盖的话，重启一次改判就白做了。 */
    return fixApply(item);
  }

  /* ---------------- 本地缓存池（localStorage · 72 小时 · 上限 800 条） ----------------
   * 用户诉求：「每次打开 H5 都是刷新抓取的，而且只抓取最近几条。
   *   如果我没打开页面的时候有暴涨暴跌我也不知道。」
   *
   * 所以打开页面不再等网络：先把上次落盘的**已富化**条目（已分级 / 已翻译 /
   * 已打标）按 ts 倒序铺到首屏，再去补增量。缓存模块在 pool.js。 */
  function hydrateFromPool() {
    const P = w.NewsPool;
    if (!P) return 0;
    let list = [];
    try { list = P.list(72) || []; } catch (e) { return 0; }
    if (!list.length) return 0;
    list.sort((a, b) => b.ts - a.ts);
    const out = [];
    const pending = [];   // v630：gv 不匹配、需后台重算的条目（见尾部异步重算器）
    const GV = (w.LiveNews && w.LiveNews.GRADE_VER) || 0;
    _syncTimed('hydrateForEach', () => {
    list.forEach(it => {
      try {
      if (!it || !it.id || !it.title) return;
      /* v455【未来时间脏数据】时区bug(UTC当北京)曾把时间戳推后8小时，
       * 这些条目 ts 在未来、按倒序永远霸占顶部。冷启动直接跳过。 */
      if (it.ts && new Date(it.ts).getTime() > Date.now() + 5 * 60 * 1000) return;
      /* 池子里历史残留的 C 级（v76 那版曾把「值得复核的 C」留过池，
       * 后来用户否掉了）直接跳过 —— 否则「C」档计数永远挂着个 1，
       * 用户看着就是「C 不是让你去掉了吗怎么还有」。 */
      if (String(it.level || '').toUpperCase() === 'C') return;
      /* v119 回退 v101：冷启动首屏也铺全部快讯（含非标红普通稿），
       * 不再按 important 过滤 —— 红闸已移到渲染层且默认关闭。仅 C 级不进流。 */
      let src = it;
      /* 分级口径升级过（gv 对不上）→ 用当前规则重算一遍再铺。
       * 不重算的话，池子里 72 小时的旧分级会一直生效：
       * 用户报「A 类 143 条」，其中大半是老口径放进来的，
       * 光改规则不改存量，用户永远看不到变化。 */
      /* v478b【清数据仍见旧S标】带 aiGraded 但无 gradeSrc 的条目 = 旧版LLM贴标，
       * 强制走本地v2.0重算并清掉 AI 角标，避免旧S级残留（统计显示S0但卡片显示S4的矛盾）。 */
      const _aiLive = !!(w.__llmNewsOverlay && !w.__llmNewsOverlay.disabled);
      const _staleAi = it.aiGraded === true && (it.gradeSrc !== 'v477' || !_aiLive);
      if (_staleAi) { it.aiGraded = false; it.level = undefined; it.aiLocked = false; }
      /* v630【冷启动卡死】原逻辑 gv 不匹配就同步 _enrich 重算：云端池 2000 条
       * 全是 gv=null，每次冷启动都对 2000 条跑完整 gradeCoreRules（581 个正则）
       * → 主线程被同步占死一两分钟，点啥都没反应。现在首屏**不重算**、直接用
       * 原级别铺满（保证秒开、可交互），把需要重算的条目收进 pending 队列，
       * 由下面的 setTimeout 分片在后台空闲时重算并原地更新（见函数尾部）。 */
      if (GV && (it.gv !== GV || _staleAi)) {
        pending.push(it);
        src = it;                 // 首屏先用原级别，不等重算
      }
      const n = normItem(src);
      if (!n) return;              // 单条数据不全就跳过，绝不让它拖垮整个首屏
      n.fromCache = true;          // 标记来源：这批是本地缓存，不是本轮抓到的
      /* 【口径版本写回】normItem 只映射固定字段，会把 gv 丢掉。
       * 这里补回当前口径版本，随后 poolSync() 会把它 merge 回池子 ——
       * 下次启动这条就不再被当成"旧口径"重算，缓存条数才能稳定不缩。 */
      /* v646【重算未完先写gv=永久旧级】原逻辑首屏就把 n.gv 写成 GV，
       * 但级别还是旧级（重算在后台排队未跑），随后 poolSync() 把
       * 「gv=新/level=旧」写回池子 → 下次重载 it.gv===GV 不再进 pending
       * → 旧级永久残留（用户实测 5 小时后哥伦比亚 FARC 稿仍标 S）。
       * 修：首屏保留条目原 gv（pending 条目不洗白），重算完成后再写 GV
       * 并 poolSync 持久化（见重算器 _step 尾部）。 */
      if (GV) n.gv = (it.gv === GV) ? GV : (Number(it.gv) || 0);   // 已是当前口径才写；pending 条目必保留旧 gv（防 normItem 默认填新 GV）
      /* v646【存量已洗白的自愈】历史版本曾把「旧S级+新gv」写回池子，这些条目
       * gv 已等于 GV、不会再进 pending，于是旧 S 永久残留（用户实测 5 小时
       * 前的哥伦比亚 FARC 稿仍标 S）。对 gv 已匹配的 S 条目做一次轻量 _grade
       * 校验（只跑判级，不跑完整 _enrich 581 正则，S 条数少成本可忽略）：
       * 当前规则不再判 S → 进 pending 由后台重算更正。 */
      if (GV && it.gv === GV && String(it.level || '').toUpperCase() === 'S'
          && w.LiveNews && typeof w.LiveNews._grade === 'function') {
        try {
          const _g = w.LiveNews._grade(it.title, it.brief, it.important, it.stocks, it.src);
          if (_g && _g[0] !== 'S') { pending.push(it); src = it; }
        } catch (eG) {}
      }
      out.push(n);
      liveIds.add(it.id);          // 后续轮询遇到同一个 id 不再重复插入
      } catch (e) { /* 单条脏数据只丢这一条，绝不让整池首屏陪葬 */ }
    });
    });
    /* 先把「已灌入的部分」落到 S.news —— 后面的处理即使出问题，
     * 首屏也绝不会是空的（这是「下拉后全屏空白」的最后一道兜底）。 */
    S.news = out;
    /* v146【台账 #158】清理旧版本遗留的「英文已翻中文」重复卡：
     * v770 非阻塞翻译在 dedupe 之后完成，旧池可能同时存了中文源稿与英文译文两条。
     * 只对带 titleEn 的已翻译条目跑统一去重内核（findDup/mergeNews 同一套），
     * 命中则合并进已有中文主条并移除被并条目；无 titleEn 的条目不动。 */
    try {
      const _LNT = w.LiveNews;
      if (_LNT && typeof _LNT.reDedupeTranslated === 'function') {
        const _tx = S.news.filter(x => x && x.titleEn).map(x => ({ id: x.id, title: x.title }));
        if (_tx.length) {
          const _rr = _LNT.reDedupeTranslated(S.news, _tx, 6 * 3600 * 1000);
          if (_rr && _rr.merged) {
            if (typeof fixApply === 'function') {
              _rr.keptIds.forEach(id => {
                const it = S.news.find(y => y && y.id === id);
                if (it) { try { fixApply(it); } catch (eFx) {} }
              });
            }
            try { if (w.NewsPool && typeof w.NewsPool.remove === 'function') w.NewsPool.remove(_rr.removedIds); } catch (eRm) {}
          }
        }
      }
    } catch (eTxDedupe) {}
    try { desensPool(); } catch (eDs) {}

    /* v630【后台分片重算】pending 里的条目 gv 与当前口径不符，需要重算更正分级，
     * 但绝不能再同步 forEach 占死主线程。用 setTimeout 每片处理 N 条后让出主线程，
     * 重算结果用 _enrich（判 C 返回 null 表示出清）+ v626 假 S 出清逻辑就地更新
     * S.news 对应条目。首屏早已可交互，这里是纯后台校正，卡顿感归零。 */
    if (pending.length) {
      /* v635【慢设备仍占轴→渲染进程被系统杀】OPPO 实测 WEBVIEW_RENDER_GONE
       * (didCrash=false, rendererPriorityAtExit=2)＝系统按内存压力回收渲染进程，
       * 用户体感「整个app非常卡」。v631 的「每条后查 25ms」对慢设备无效：
       * 单条 _enrich(581 正则)在移动端可到 ~200ms，第一条就超预算，
       * 占轴密度仍 ~83%；且 rIC timeout=1000 强制每秒至少跑一片，页面繁忙也抢线程。
       * v635 改为「前台让路、稀疏后台」：
       *   · 单片上限 12ms；片间让出 220ms（可见时）；页面隐藏即暂停重算；
       *   · rIC 不再设 timeout（纯空闲才跑），setInterval 兜底防饿死；
       *   · 重算总时长变长（约 6-8 分钟），但全程不与用户抢线程。 */
      const CHUNK = 1;          // v764：每片只处理 1 条（防单条 _enrich 秒级卡死放大）
      const SLICE_MS = 12;
      const GAP_MS = 220;
      let _pi = 0;
      let _stepRunning = false;   // v785 P0-3：防重入——rIC 与 setInterval 可能同帧触发 _step
      let _recalcTimer = null;    // v785 P0-3：10s 兜底定时器句柄，全部重算完即销毁
      let _gapMs = GAP_MS;     // v764：熔断后拉长
      let _syncAcc = 0;       // v763：poolSync 节流累计计数
      let _syncLastT = 0;     // v763：上次 poolSync 落盘时刻
      let _renderLastT = 0;   // v797b：重算改判后节流重绘
      const _bootT0 = Date.now();   // v764：冷启动时刻（60s 让路基准）
      /* v797b【升级洗池首屏仍见旧A】存量条目 gv 落后时首屏先按旧级渲染；
       * 以前一律等 60s 才重算，用户升级后立刻打开会看到旧 A 级（霍尔木兹等）
       * 挂在「重点」里几十秒。若待重算队列里有旧 S/A，跳过 60s 让路并优先
       * 处理 S/A（新口径下多降为 B），改判后立刻节流重绘。只对升级首次生效。 */
      const _rkPend = (x) => ({ S: 3, A: 2, B: 1 }[String((x && x.level) || '').toUpperCase()] || 0);
      const _legacyHot = pending.some(x => _rkPend(x) >= 2);
      if (_legacyHot) { try { pending.sort((a, b) => _rkPend(b) - _rkPend(a)); } catch (eSort) {} }
      const _byId = new Map();
      try { out.forEach(x => { if (x && x.id) _byId.set(x.id, x); }); } catch (e) {}
      /* 返回 true = 可见分级/分类变化（或出清），供 _step 触发重绘 */
      const _recalcOne = (it) => {
        let fresh = null;
        try {
          /* v764：正则匹配前截断到前 600 字符，防超长快讯触发灾难性正则回溯 */
          fresh = w.LiveNews._enrich({
            id: it.id, ts: it.ts,
            title: String(it.title || '').slice(0, 600),
            brief: String(it.brief || '').slice(0, 600),
            src: it.src, url: it.url, important: it.important,
            stocks: it.stocks, titleEn: it.titleEn, briefEn: it.briefEn,
          });
        } catch (e) { fresh = null; }
        if (fresh) {
          try {
            const n = normItem(fresh);
            if (n) {
              n.fromCache = true;
              if (GV) n.gv = GV;
              const idx = S.news.findIndex(x => x && x.id === it.id);
              if (idx >= 0) {
                const _prev = S.news[idx];
                S.news[idx] = n;
                return !_prev || String(_prev.level) !== String(n.level)
                  || String(_prev.cat || '') !== String(n.cat || '');
              }
            }
          } catch (e2) {}
        } else {
          /* 出清：_enrich 返回 null 即当前口径判 C（C 级一律不入流），
           * 无论旧级是 S/A/B 都必须从内存流与本地池同步删除。
           * 原逻辑只处理「旧 S 降级」，旧 A/B 升 v94 后新判 C 会永久留在池里
           * （每次启动重算又保留）→ 存量 C 残留展示。 */
          try {
            const _regrade = w.LiveNews._grade
              ? w.LiveNews._grade(it.title, it.brief, it.important, it.stocks, it.src) : null;
            if (_regrade && _regrade[0] === 'C') {
              const _had = S.news.some(x => x && x.id === it.id);
              S.news = S.news.filter(x => !(x && x.id === it.id));
              try {
                if (w.NewsPool && typeof w.NewsPool.remove === 'function') w.NewsPool.remove([it.id]);
              } catch (eRm) {}
              return _had;
            } else if (_regrade && String(it.level || '').toUpperCase() === 'S' && _regrade[0] !== 'S') {
              /* 异常兜底（_enrich 抛错但 _grade 可判非 C）：就地更新为当前规则级别 */
              const _idxR = S.news.findIndex(x => x && x.id === it.id);
              if (_idxR >= 0) {
                const _oldR = S.news[_idxR];
                const _newR = Object.assign({}, _oldR, { level: _regrade[0], cat: _regrade[1] || _oldR.cat, gv: GV });
                S.news[_idxR] = _newR;
                return true;
              }
            }
          } catch (eGrade) {}
        }
        return false;
      };
      const _idle = (fn, ms) => {
        /* v635：不设 timeout——不再强制 deadline，纯空闲才跑；
         * 外层 setInterval 兜底防某些 WebView rIC 饿死。 */
        try { if (w.requestIdleCallback) { w.requestIdleCallback(fn); return; } } catch (e) {}
        setTimeout(fn, ms);
      };
      const _step = () => {
        markTask('KV池enrich分片');
        if (_stepRunning) return;              // v785 P0-3：重入直接跳过，防定时器裂变并发
        _stepRunning = true;
        try {
        try { if (d.hidden) { _idle(_step, 1500); return; } } catch (e) {}   // 页面隐藏即暂停
        /* v764：冷启动前 60 秒让路——历史池子 enrich 重算延后（新来的实时快讯照常
         * 走 collect 即时处理），避免与启动关键路径（行情/缩略图/报价）抢主线程。
         * v797b：队列含旧 S/A（升级后首屏仍是旧 A）时不等，立即开始洗池。 */
        if (!_legacyHot && Date.now() - _bootT0 < 60000) { _idle(_step, 2000); return; }
        const t0 = Date.now();
        let n = 0;
        let _chunkChanged = false;
        while (_pi < pending.length && n < CHUNK && Date.now() - t0 < SLICE_MS) {
          /* v764：单条熔断——_recalcOne 单条 >500ms 记 ID 跳过并拉长片间间隔，
           * 绝不允许单条 8~16s 的 _enrich 占轴（真机 lt=16724ms 根因）。 */
          const _oneT0 = (w.performance && performance.now) ? performance.now() : Date.now();
          let _slow = false;
          try { _chunkChanged = !!_recalcOne(pending[_pi]) || _chunkChanged; } catch (e) {}
          const _oneMs = Math.round(((w.performance && performance.now) ? performance.now() : Date.now()) - _oneT0);
          if (_oneMs > 500) {
            _slow = true;
            _gapMs = 5000;
            try {
              (w.__mpEnrichSlow = w.__mpEnrichSlow || []).push({ id: String((pending[_pi] && pending[_pi].id) || '?').slice(0, 20), ms: _oneMs });
              if (w.__mpEnrichSlow.length > 5) w.__mpEnrichSlow.length = 5;
            } catch (eSlow) {}
          }
          _pi++; n++;
          if (_slow || Date.now() - t0 >= SLICE_MS) break;   // 慢条/单片硬上限
        }
        /* v646：每片重算完写回池子——否则更正后级别只在内存 S.news、重载被旧级覆盖。
         * v763【poolSync 节流】原每片都 poolSync，2000 条 pending = 1000 片 = 1000 次
         * poolSync（每次 merge+sortDesc 2000 条约 268ms）→ 主线程每 1s 被占一次、持续卡顿。
         * 改「每累计 20 条或距上次落盘 >10s 才写回」——写回频率降 ~50 倍，级别仍不丢。 */
        if (n > 0) {
          _syncAcc = (_syncAcc || 0) + n;
          const _nowT = Date.now();
          if (_syncAcc >= 20 || _nowT - (_syncLastT || 0) > 10000) {
            _syncAcc = 0; _syncLastT = _nowT;
            try { poolSync(); } catch (eSync) {}
          }
        }
        /* v797b：改判/出清后必须主动重绘，否则只是 S.news 数据变了，
         * 界面仍显示旧 A 卡（直到下一轮有新稿触发 renderFeed）。 */
        if (_chunkChanged && Date.now() - _renderLastT > 1200) {
          _renderLastT = Date.now();
          try { renderFeed(true); } catch (eRd) {}
        }
        if (_pi < pending.length) {
          _idle(_step, _gapMs);   // 片间让出（熔断后 _gapMs=5s），且只在空闲时继续
        } else {
          if ((_syncAcc || 0) > 0) {
            /* 全部重算完，把最后一批写回（不丢尾片） */
            try { _syncAcc = 0; poolSync(); } catch (eSync2) {}
          }
          if (_chunkChanged) { try { renderFeed(true); } catch (eRd2) {} }
        }
        } finally { _stepRunning = false; }   // v785 P0-3
      };
      _idle(_step, 800);   // 首屏渲染完且真空闲后再开始
      /* v785 P0-3：兜底定时器保存句柄，_pi 全部走完立即 clearInterval 销毁（防裂变） */
      try {
        _recalcTimer = setInterval(() => {
          if (_pi < pending.length && !d.hidden) _idle(_step, 0);
          else if (_recalcTimer) { clearInterval(_recalcTimer); _recalcTimer = null; }
        }, 10000);
      } catch (e) {}
    }
    /* 【v56 存量窄合并】只走「地缘同事件」一条判据（同实体 + 同动作 + 6h + 数字不冲突），
     * 用来清掉用户截图里那几对历史重复（也门爆炸声 / 霍尔木兹油轮起火 / 胡塞空袭）。
     * 不走全局 _dedupe —— 原因见下面那段（会误合真实不同的新闻、条数骤降）。 */
    try {
      if (w.LiveNews && typeof w.LiveNews.mergeGeoDup === 'function') {
        S.news = w.LiveNews.mergeGeoDup(S.news);
      }
    } catch (e) { /* 合并失败不影响首屏，保持原样 */ }
    /* 【不再在启动时全局 _dedupe —— 这就是「刷新后 73 条变 40 条、10 秒后又回 73」的根因】
     *
     * _dedupe（dedupe()）的判重比运行时 pollFlash 用的 findDup 激进得多：
     *   dedupe 用 3 天窗口 + sameNewsBody / sameMoveBurst / sameSyncEvent，
     *   findDup 用 6 小时窗口 + 长度预筛。
     * 结果就是：运行时能合法共存的条目（不同公司的回购、不同市场的熔断、
     *   不同人物的发言）被 findDup 判为「不是同一件事」而各自入库；
     *   重载时 _dedupe 却把它们当成「同一件事」合并掉 —— 条数骤降。
     * 10 秒后 pollFlash 又把这批「被误合并」的新闻抓回来，条数又涨回去。
     * 用户看到的就是「下拉后先变少、再等几秒变回来」，跟「只增不减」背道而驰。
     *
     * 而且 _dedupe 合并掉的是**真实不同的新闻**（中际旭创回购 ≠ 联讯仪器回购），
     * 属于误合并，不该保留。真正的跨源跨轮去重由运行时 findDup 负责，
     * 池子在写入前也已经过 collect 的 dedupe(kept)，这里再全局重排属于重复去重。
     *
     * 所以这里直接信任池子：池子有多少、页面就显示多少，与运行时保持一致，
     * 重载后条数不再跳变（唯一例外是 24 小时窗口自然滚动把旧闻推出列表）。 */
    /* 立刻把补好的 gv 写回池子：否则要等下一轮网络抓取才 merge，
     * 用户一重载又全部重算一遍（就是「刷新后条数骤降」）。 */
    try { poolSync(); } catch (e) { /* 落盘失败不影响首屏 */ }
    return out.length;
  }

  /** v128：同冲突动态脱敏闸（池/入池层）——同一冲突 24h 内第 3 条起常规战术打击 A→B。
   * 纯分级 gradeCore 不动，只在入流/落池前对内存池做一次幂等动态配额降级。 */
  function desensPool() {
    try {
      if (w.LiveNews && typeof w.LiveNews.applyConflictDesens === 'function') {
        return w.LiveNews.applyConflictDesens(S.news) || 0;
      }
    } catch (e) {}
    return 0;
  }

  /** 把当前信息流回写进池子（pool 内部 5 秒合并一次落盘，配额不足自动降级） */
  function poolSync() {
    markTask('池子同步poolSync');
    const P = w.NewsPool;
    if (!P) return;
    try {
      desensPool();
      P.prune(72);                 // 先清掉超过 3 天的
      P.merge(S.news.filter(n => n && !n.demo));
      /* v771【重开即见最新】pollFlash 拉回新快讯合并进内存后**立即同步落盘**——
       * OPPO ColorOS 上滑 SIGKILL 不触发 pagehide，任何延迟落盘都会丢新数据，
       * 导致重开只看到十几小时前的旧池子。真机实测 setItem 仅 1ms，无卡顿风险。 */
      if (typeof P.save === 'function') P.save();
    } catch (e) { /* 缓存坏了只是不落盘，不能影响信息流渲染 */ }
  }

  let bfStarted = false;

  /** 首屏之后做一次「过去 72 小时回溯」，补齐没打开页面时漏掉的暴涨暴跌 */
  function startBackfill() {
    if (bfStarted) return;
    /* v453：恢复 H5 原本的历史回溯（用户正常访问行为）。v452 误关，已撤回。
     * v540：回溯窗口 24h→72h，配合「版本清池只挂钩 DATA_VER」——清池/断档后
     * 一次把近 72h 拉回来，避免池子长时间处于低位。 */
    if (!w.LiveNews || !w.LiveNews.backfill) return;

    let st = null;
    try { st = w.NewsPool ? w.NewsPool.stats() : null; } catch (e) { st = null; }
    let lastAt = 0;
    try { lastAt = Number(store.get('mm_bfAt', 0)) || 0; } catch (e) { lastAt = 0; }
    // 池子已经覆盖满 72 小时、且 6 小时内回溯过 → 跳过，别每次刷新都去翻页
    if (st && st.total >= 20 && st.spanH >= 71 && Date.now() - lastAt < 6 * 3600 * 1000) return;

    bfStarted = true;
    try { store.set('mm_bfAt', Date.now()); } catch (e) {}

    w.LiveNews.backfill(72, async items => {
      if (!items || !items.length) return;
      let added = 0, merged = 0;
      /* v785 P0-3：回溯补入的 findDup 循环改 10 条/片异步让出 */
      for (let _bi = 0; _bi < items.length; _bi++) {
        const it = items[_bi];
        if (!it || !it.id || !it.title) continue;
        if (S.news.some(n => n.id === it.id)) continue;
        if (liveIds.has(it.id)) continue;
        // 缓存条目和网络新条目共用同一套判重内核，绝不会出现两张重复卡
        const dup = w.LiveNews.findDup(S.news, it, 6 * 3600 * 1000);
        if (dup) { w.LiveNews.mergeNews(dup, it); fixApply(dup); merged++; continue; }
        liveIds.add(it.id);
        const n = normItem(it);
        if (!n) continue;            // 半成品不入流，避免 null 进渲染
        S.news.push(n);
        added++;
        if (_bi && _bi % 10 === 0) await new Promise(r => setTimeout(r, 0));
      }
      desensPool();
      S.news.sort((a, b) => b.ts - a.ts);
      poolSync();
      if (added || merged) { renderFeed(); renderSNR(); renderSrcGrid(); }
    }).catch(() => { /* 回溯失败就维持现状，用户看到的是缓存 + 正常轮询 */ });
  }

  async function pollFlash(soft) {
    /* v785 P0-3【并发重入锁】定时 tick 撞上上一轮未结束→直接跳过；手动下拉/回前台
     * 撞上→置 pendingSoft，当前轮结束立即补跑一次。严禁两轮并发改 S.news（雪崩/丢数据）。 */
    if (pollFlash._running) { if (soft) pollFlash._pendingSoft = true; return; }
    pollFlash._running = true;
    try {
    /* v785 P0-3【GV 未定义修复】pollFlash 体内 8917/8952/8958/8968 处引用 GV，
     * 但 GV 只在 hydrateFromPool 内声明 → 每轮 ReferenceError 被 catch 吞、判级不升 gv。 */
    const GV = (w.LiveNews && w.LiveNews.GRADE_VER) || 0;
    markTask('快讯轮询pollFlash');
    const firstPoll = !pollFlash._inited;
    pollFlash._inited = true;
    /* v872 P0-3：首轮或回前台 soft 抓取若返回 null/空，5 秒后只补抓 1 次。
     * _emptyRetry 防重复补抓；拿到非空结果即复位，下次回前台仍可再兜一次。 */
    const _armEmptyRetry = () => {
      if (!(firstPoll || soft) || pollFlash._emptyRetry) return;
      pollFlash._emptyRetry = true;
      try {
        setTimeout(() => {
          if (document.hidden) { pollFlash._emptyRetry = false; return; }
          pollFlash(true);
        }, 5000);
      } catch (eRetry) {}
    };
    /* 冷启动（清过缓存/首次打开）先把状态置成「正在接入」，别让顶部显示「未接入」
     * 误导用户以为抓取坏了 —— 池子里本就有上次的内容在展示，只是源还在连。 */
    /* 【v201】只有「冷启动首次接入」才逐源刷状态区。
     * 以前 soft=true（用户主动下拉）也会 showStatus=true，于是 S._srcProg 被清空、
     * 每个源就绪就重绘一次 —— 用户看到「10 个源瞬间变 9 个、过一会又接回 10 个」，
     * 像把全部源重新连了一遍。快讯本就 25 秒自动轮询，下拉只负责「立刻拿最新」，
     * 源连接状态保持不动（后台轮询会照常如实更新，某源真挂了仍会显示）。 */
    const showStatus = firstPoll;
    if (firstPoll && S.flashState !== 'live') S.flashState = 'connecting';
    if (firstPoll) S._srcProg = [];
    /* 逐源进度：每个源一就绪就刷新源状态网格（1/11 → 11/11），避免「正在接入」死板不动 */
    const onProg = (p) => {
      if (!p || !showStatus) return;
      const i = S._srcProg.findIndex(d => d.name === p.name);
      const rec = { name: p.name, ok: p.ok, count: p.count, err: p.err || '', via: '' };
      if (i >= 0) S._srcProg[i] = rec; else S._srcProg.push(rec);
      S.liveStats = {
        srcDetail: S._srcProg.slice(),
        sources: S._srcProg.filter(d => d.ok).map(d => d.name + ':' + d.count),
        restored: false, connecting: true,
      };
      renderSrcGrid(); renderSNR();
    };
    /* soft = 应用内下拉刷新：跳过 25 秒 TTL 立刻拿最新，
     * 但绝不重载页面，也不重建任何已连通的源。 */
    /* v412b【档位聚焦 + 慢源迟到补入】onLate 在慢源超过 6s 才返回时触发：
     *  · 新消息一律并入池子（切档时都在，不丢数据）；
     *  · 但只有「当前档位可见」的消息才触发重绘/横幅——重点页(=S+A)收到纯 B 级
     *    迟到消息时静默入池、不重绘、不弹提醒，不打扰阅读；B 级在后台自动补齐。
     * 这正是用户口径：「重点页只刷 A+S，B 级后台轮询；哪个源快先出、慢的后台补」。 */
    const onLate = async (srcName, items) => {
      if (!Array.isArray(items) || !items.length) return;
      const LN = w.LiveNews;
      let changed = 0, visibleHere = 0;
      /* v785 P0-3：迟到源补入也走 10 条/片异步分片（findDup 是 O(池深) 多正则重活） */
      for (let _li = 0; _li < items.length; _li++) {
        const it = items[_li];
        if (!it || !it.id || !it.title) continue;
        if (S.news.some(n => n.id === it.id) || liveIds.has(it.id)) continue;
        const norm = normItem(it);
        if (!norm) continue;
        if (LN && LN.findDup) {
          const dup = LN.findDup(S.news, norm, 6 * 3600 * 1000);
          if (dup) {
            LN.mergeNews(dup, norm); fixApply(dup); liveIds.add(it.id); changed++;
            if (passGrade(dup)) visibleHere++;
            continue;
          }
        }
        liveIds.add(it.id);
        S.news.push(norm);
        changed++;
        if (passGrade(norm)) visibleHere++;
        if (_li && _li % 10 === 0) await new Promise(r => setTimeout(r, 0));
      }
      if (!changed) return;
      S.news.sort((a, b) => b.ts - a.ts);
      poolSync();
      if (!visibleHere) return;              // 全是别的档位 → 静默入池，不重绘/不提醒
      renderFeed();                          // 当前档位有新内容才重绘
      if (!S.modalOn) showSoftSBanner();     // 软横幅兜底（不弹全屏，避免打断）
    };
    const res = soft && w.API && typeof w.API.newsSoft === 'function'
      ? await w.API.newsSoft(showStatus ? onProg : null, onLate)
      : await w.API.news(false, showStatus ? onProg : null, onLate);
    if (!res) {
      /* 下拉抓取失败：保持现有「全部已连接」，别把顶栏打成「未接入」 */
      if (!soft) S.flashState = 'off';
      if (showStatus) { renderSNR(); renderSrcGrid(); }
      _armEmptyRetry();
      return;
    }
    // 统计先落库：即使这轮一条都没抓到，逐源状态也得能显示「哪些源挂了、为什么」
    if (res.stats) {
      saveSrcState(res.stats);
      /* v201：下拉期间不用本轮逐源进度覆盖（刚开抓时只完成了一部分源，
       * 覆盖就会短暂显示 9/N），保持 10/10；后台 25s 轮询照常更新，
       * 某源真挂了依然会如实显示掉线。 */
      if (!soft) S.liveStats = res.stats;
      if (showStatus) { renderSrcGrid(); renderSNR(); }
    }
    if (!res.items || !res.items.length) {
      const det = srcDetailList();
      const anyOk = det.some(d => d.ok);
      S.flashState = anyOk ? 'live' : 'off';
      if (showStatus) { renderSNR(); renderSrcGrid(); }
      /* v782/v872 P0-3【冷启动/回前台补抓】首轮或 soft 抓取返回空 → 5 秒后补抓 1 次，
       * 避免杀 APP 重开/回前台时源冷醒失败就永久停在旧池、须手动下拉。 */
      _armEmptyRetry();
      return;
    }
    pollFlash._emptyRetry = false;
    S.flashState = 'live';

    let added = 0, newS = null, merged = 0, changed = 0;
    const freshItems = [];
    const LN = w.LiveNews;
    const _syncT = (n, f) => (typeof w.__mpSyncTimed === 'function' ? w.__mpSyncTimed(n, f) : f());
    /* v767：id→index 缓存，替代每条 findIndex O(n)（首轮 368 条 × 全池 = 数万次查找） */
    const _idxMap = new Map();
    S.news.forEach((n, i) => { if (n && n.id) _idxMap.set(n.id, i); });
    const _pollItems = res.items || [];
    /* v767【分片】首轮 300~400 条新快讯禁止一口气同步 forEach——原每条 findDup 对
     * 全池 O(n) 去重 + _grade，368 条串行 = 数万次正则，真机 11.6s 阻塞。
     * 改每片 10 条、片间 setTimeout(0) 让出主线程。 */
    for (let _pi = 0; _pi < _pollItems.length; _pi += 10) {
      const _chunk = _pollItems.slice(_pi, _pi + 10);
      const _t0 = (w.performance && performance.now) ? performance.now() : Date.now();
      _syncT('poll:parse', () => {
        for (const it of _chunk) {
          if (!it || !it.id || !it.title) continue;
          const norm = normItem(it);
          if (!norm) continue;           // 兜底：normItem 有权拒收不合格条目
          const idx = _idxMap.get(it.id);
          if (idx !== undefined) {
            // 保留上一次的行情验证结果，别被重新拉取的原始条目冲掉
            const prev = S.news[idx];
            /* v132【LLM覆盖层抬级残留】只有覆盖层启用时才保留 prev 的 AI 判级；
             * 覆盖层停用（disabled）时必须用本地规则重算的 norm.level/cat 覆盖旧 AI 级，
             * 否则旧 A/政治事件 会随每轮 pull 一直续命（且 norm.gv 被刷新成当前版本）。 */
            const _aiOn = !!(w.__llmNewsOverlay && !w.__llmNewsOverlay.disabled);
            S.news[idx] = Object.assign(norm, {
              spike: (prev && prev.spike) || norm.spike || null,
              aiGraded: (_aiOn && ((prev && prev.aiGraded) || norm.aiGraded)) || false,
              level: (_aiOn && prev && prev.aiGraded && prev.level) || norm.level,
              cat: (_aiOn && prev && prev.aiGraded && prev.cat) || norm.cat,
              fixed: (prev && prev.fixed) || norm.fixed || false,
              aiLocked: (_aiOn && prev && prev.aiGraded && prev.aiLocked) || false,
              /* 【关键】fromCache 必须一起保留。 */
              fromCache: (prev && prev.fromCache) || false
            });
            /* v872 P0-4：同 id 原地更新若关键字段变了，也计入 changed 触发重绘 */
            const _cur = S.news[idx];
            if (prev && (prev.title !== _cur.title || prev.brief !== _cur.brief
                || prev.level !== _cur.level || prev.cat !== _cur.cat)) changed++;
            continue;
          }
          if (liveIds.has(it.id)) continue;
          /* 【跨轮去重】 */
          if (LN && LN.findDup) {
            const dup = LN.findDup(S.news, norm, 6 * 3600 * 1000);
            if (dup) {
              LN.mergeNews(dup, norm);
              fixApply(dup);
              if (dup.level === 'C') {
                const di = S.news.indexOf(dup);
                if (di >= 0) { S.news.splice(di, 1); _idxMap.delete(dup.id); }
              }
              liveIds.add(it.id);   // 记住这个 id，避免每轮重复合并
              merged++;
              continue;
            }
          }
          /* 【v716 云端一律B→本地规则纠偏】新增条目一律 B 级入池，本地规则判 A/S 就地升级。 */
          try {
            if (norm && !norm.aiGraded && !norm.aiLocked && !norm.fixed
                && w.LiveNews && typeof w.LiveNews._grade === 'function') {
              const _gNew = w.LiveNews._grade(norm.title, norm.brief, !!norm.important, norm.stocks, norm.src);
              const _ranks = { C: 1, B: 2, A: 3, S: 4 };
              if (_gNew && (_ranks[_gNew[0]] || 0) > (_ranks[norm.level] || 0)) {
                norm.level = _gNew[0];
                norm.cat = _gNew[1] || norm.cat;
                norm.gv = GV;
              }
            }
          } catch (eNewGrade) {}
          liveIds.add(it.id);
          S.news.push(norm);
          _idxMap.set(norm.id, S.news.length - 1);
          freshItems.push(norm);
          added++;
          if (norm.level === 'S' && !firstPoll) newS = norm;
        }
      });
      /* 片间让出主线程（单片 10 条，含 findDup 重活） */
      if (_pi + 10 < _pollItems.length) await new Promise(r => setTimeout(r, 0));
    }

    _syncT('poll:sort', () => { S.news.sort((a, b) => b.ts - a.ts); });
    /* 【v709 存量S全量自愈】上面同 id 分支只覆盖"本轮云端仍抓到"的条目；
     * 用户实测那条已被云端池移除、只剩本地池旧 S —— 同 id 分支永远不命中。
     * 这里每轮 poll 对**内存里全部 S 条目**做一次轻量 _grade 校验（S 极少，
     * 只跑判级不跑 _enrich），当前规则不再判 S 就地更正/出清，并立即写回池子。
     * 这样规则升级后无需冷启动、无需等 6-8 分钟后台分片，下一轮 poll 自动生效。
     * 保护：用户改判 fixed / AI 标 aiGraded / AI 锁 aiLocked 的条目不动。 */
    try {
      let _healed = 0;
      if (w.LiveNews && typeof w.LiveNews._grade === 'function') {
        _syncT('poll:dedup', () => {
        const _oldLen = S.news.length;
        const _cut = Date.now() - 24 * 3600 * 1000;
        let _bChecked = 0;
        S.news = S.news.filter(x => {
          const _aiOnH = !!(w.__llmNewsOverlay && !w.__llmNewsOverlay.disabled);
          if (!x || x.fixed || (_aiOnH && (x.aiGraded || x.aiLocked))) return true;
          const _lv = String(x.level || '').toUpperCase();
          /* v716：今天(24h内)且 gv 非当前口径的 B 条目——云端 v492 一律 B 的受害者。
           * 限 60 条/轮控制成本；本地判 A/S 则就地升级（不降级、不出清 B）。 */
          if (_lv === 'B' && _bChecked < 60 && (x.ts || 0) >= _cut && x.gv !== GV) {
            _bChecked++;
            let _gb = null;
            try { _gb = w.LiveNews._grade(x.title, x.brief, !!x.important, x.stocks, x.src); } catch (e) { return true; }
            const _rk = { A: 3, S: 4 };
            if (_gb && (_rk[_gb[0]] || 0) > 2) {
              x.level = _gb[0]; x.cat = _gb[1] || x.cat; x.gv = GV;
              _healed++;
            }
            return true;
          }
          if (_lv !== 'S') return true;
          let _ng = null;
          try { _ng = w.LiveNews._grade(x.title, x.brief, !!x.important, x.stocks, x.src); } catch (e) { return true; }
          if (!_ng || _ng[0] === 'S') return true;
          if (_ng[0] === 'C') { _healed++; return false; }   // 判C直接出清
          x.level = _ng[0]; x.cat = _ng[1] || x.cat; x.gv = GV;
          _healed++;
          return true;
        });
        if (S.news.length !== _oldLen || _healed) { if (typeof renderFeed === 'function') renderFeed(); }
        });
      }
    } catch (eHeal2) {}
    desensPool();
    if (added || merged || changed) renderFeed();
    _syncT('poll:merge', () => { poolSync(); });
    if (showStatus) { renderSNR(); renderSrcGrid(); }
    if (S.tab === 'set') renderSettings();
    // 事件页的「相关报道」要跟着快讯实时增长
    if (S.tab === 'event') renderEvent();
    if (newS) sAlert(newS);
    else if (firstPoll) {
      /* 冷启动：只有「本轮真实抓到、此前从未出现过」的 S 级才需要报。
       * 缓存里的旧条目（fromCache）不算新事件 —— 用户口径
       * 「出现过预警就不再出现，除非振幅持续扩大」。 */
      const freshS = S.news.filter(n => n.level === 'S' && n.live === true
        && !n.fromCache && !sLevelSeen(n.id));
      if (freshS.length) {
        if (S.modalOn) sAlert(freshS[0]);
        else showSoftSBanner();
      }
    }
    /* 全屏强提醒被用户关掉时，顶部软横幅是「新事件一定被报到」的兜底通道 */
    if (!S.modalOn) showSoftSBanner();

    // 新闻驱动异动：新到的新闻里若有「突然拉升/暴跌」表述，
    // 拿该品种真实分钟线验证，通过就生成「新闻已验证」异动并重绘信息流角标
    if (freshItems.length && radar) {
      radar.ingestNews(freshItems).then(list => {
        if (!list || !list.length) return;
        if (S.tab === 'flash') renderFeed();
        // 新闻补获的异动直接落到异动页，立即可见
        if (S.tab === 'radar') renderRadar(Object.values(radar.state), radar);
      }).catch(() => {});
    }
    } finally {
      /* v785 P0-3：清重入锁；等待期间有手动下拉/回前台请求 → 立即补跑一次 */
      pollFlash._running = false;
      if (pollFlash._pendingSoft) { pollFlash._pendingSoft = false; try { pollFlash(true); } catch (eP) {} }
    }
  }

  /* ---------------- 应用内下拉刷新（v101） ----------------
   * 用户口径（11-06）：「下拉刷新的时候所有的源会重新连接，其实不需要…
   * 我下拉刷新更多的用意还是为了让新闻显示到最新」。
   *
   * 根因：以前根本没有应用内下拉手势，用户下拉触发的是**浏览器原生整页重载**
   * （index.html 里那句「刷新是整页重载」说的就是它）。整页一重载，9 个源
   * 全部重新初始化，状态格又从「连接中」亮一遍。
   * 其实快讯本来就每 25 秒自动轮询、行情每 30 秒刷新，新闻一直在实时更新。
   *
   * 现在：用手势接管下拉，只做一次「立即拉取」，页面不重载、连接不重建；
   * 走 API.newsSoft → LiveNews.collect(soft) 跳过 TTL，并对上一轮失败的源
   * 清掉失败缓存强制重试。已有连接在正常轮询，不会被打断开。 */
  const PULL_TRIGGER = 72;
  let pullY0 = 0, pullDy = 0, pullActive = false, pullBusy = false;

  function pullHintSet(dy, ready, text) {
    const el = $('#pullHint');
    if (!el) return;
    el.style.height = Math.max(0, Math.min(dy, 92)) + 'px';
    if (text) el.textContent = text;
    else el.textContent = ready ? '松开立即刷新快讯' : '下拉刷新快讯';
    el.classList.toggle('ready', !!ready);
  }
  function pullToast(msg) {
    const box = $('#toasts');
    if (!box) return;
    const el = d.createElement('div');
    el.className = 'pull-toast';
    el.textContent = msg;
    box.appendChild(el);
    requestAnimationFrame(() => el.classList.add('on'));
    setTimeout(() => { el.classList.remove('on'); setTimeout(() => el.remove(), 260); }, 2200);
  }
  async function pullRefresh() {
    if (pullBusy) return;
    pullBusy = true;
    pullHintSet(46, false, '正在拉取最新快讯…');
    /* v541：顶部状态行显示「刷新中…」，刷新结束（成功/失败）立刻消失 ——
     * 给用户一个明确的「刷新完成」信号（原来那行是常驻的「实时抓取中」，
     * 从界面上看不出到底刷没刷完，用户反馈「一直显示抓取中」）。 */
    S.refreshing = true;
    try { renderSNR(); } catch (e) {}
    const before = S.news.length;
    try {
      await pollFlash(true);
      const delta = S.news.length - before;
      pullToast(delta > 0 ? '已拉取最新快讯 · 新增 ' + delta + ' 条' : '已是最新 · 无新增快讯');
    } catch (e) {
      pullToast('刷新未完成，25 秒后会自动重试');
    } finally {
      S.refreshing = false;
      try { renderSNR(); } catch (e) {}
      pullHintSet(0, false, '下拉刷新快讯');
      pullBusy = false;
    }
  }
  /* ---------------- 重载后恢复滚动位置 ----------------
   * 微信 X5/XWeb 等 webview 的下拉刷新是 webview 层实现的（不走浏览器的
   * overscroll 规则），前端 preventDefault 拦不住，只能真重载。
   * 那就把重载做成「用户感知不到」：内容由本地池 100ms 内铺满，
   * 滚动位置也回到原处 —— 用户看到的是「下拉一下，位置没动，多了几条新的」。 */
  const SCROLL_KEY = 'mm_scroll_v1';
  function bindScrollMemo() {
    try { if ('scrollRestoration' in history) history.scrollRestoration = 'manual'; } catch (e) {}
    const save = () => {
      try { sessionStorage.setItem(SCROLL_KEY, String(Math.round(window.scrollY || 0))); } catch (e) {}
    };
    /* 滚动时实时记（节流 300ms）。
     * 只靠 pagehide/beforeunload 不可靠：部分 webview 被下拉刷新重载时
     * 这两个事件不保证触发，位置就丢了。 */
    let stTimer = null;
    window.addEventListener('scroll', () => {
      if (stTimer) return;
      stTimer = setTimeout(() => { stTimer = null; save(); }, 300);
    }, { passive: true });
    window.addEventListener('pagehide', save);
    window.addEventListener('beforeunload', save);
    d.addEventListener('visibilitychange', () => {
      if (d.visibilityState === 'hidden') save();
    });
    const restore = () => {
      let y = 0;
      try { y = Number(sessionStorage.getItem(SCROLL_KEY)) || 0; } catch (e) { y = 0; }
      if (y <= 4) return;
      /* 用户已经开始自己滚了就别抢方向盘 */
      if ((window.scrollY || 0) > 4) return;
      try { window.scrollTo(0, y); } catch (e) {}
    };
    /* 【刷新一律回顶部】原本这里会在重载后把「上次滚动位置」恢复出来，
     * 但用户期望刷新后看到最新新闻（顶部），且上次若在底部会被再次
     * 甩到底部。所以不再恢复滚动位置 —— 重载后页面停在顶部。
     * （save() 仍保留，仅作记录，不再读回滚动。） */
  }

  function bindPullRefresh() {
    const atTop = () => (window.scrollY || document.documentElement.scrollTop || 0) <= 1;
    const overlay = () => !!document.querySelector('.nsheet.on, .sheet.on, #sheet.on, #sModal.on, .pk.on, .lview.on, .keyp.on');
    /* 【v201】只有「快讯」页需要下拉刷新。矩阵 / 事件 / 行情本来就 20~30 秒
     * 自动轮询实时更新，下拉既无意义，还会触发整页重载/重连、把用户甩回首页。
     * 其他页仍然要 preventDefault 吃掉 WebView 原生下拉（否则会真重载），
     * 只是松手不执行任何刷新动作、也不显示「下拉刷新快讯」提示。 */
    const feedOnly = () => S.tab === 'feed';
    d.addEventListener('touchstart', e => {
      if (e.touches.length !== 1 || overlay()) { pullActive = false; return; }
      /* 【关键修复】这里不再要求「touchstart 时已经在顶部」。
       * 用户真实动作常常是：在列表中部往上滑，滑到顶部后继续下拉 ——
       * 旧逻辑在 touchstart（中部）时就 return，pullActive 永远为 false，
       * 之后的 touchmove 直接 return、不 preventDefault，
       * 于是浏览器原生下拉刷新接管 → 整页重载 → 全屏空白 + 全部源重连。
       * 现在只记录起点，是否要拦 PTR 交给 touchmove 按「当前是否在顶部」实时判断。 */
      pullY0 = e.touches[0].clientY;
      pullDy = 0;
      pullActive = true;
    }, { passive: true });
    d.addEventListener('touchmove', e => {
      if (!pullActive) return;
      pullDy = e.touches[0].clientY - pullY0;
      /* 在顶部且向下拉 → 吃掉浏览器原生下拉刷新（这是「不再整页重载」的核心）。
       * 非快讯页照吃不误，但不显示下拉提示、松手也不刷新。 */
      if (atTop() && pullDy > 0) {
        if (e.cancelable) e.preventDefault();
        if (feedOnly() && !pullBusy) pullHintSet(pullDy * 0.55, pullDy >= PULL_TRIGGER);
        else pullHintSet(0, false);
      } else if (pullDy <= 0) {
        pullHintSet(0, false, feedOnly() ? '下拉刷新快讯' : '');
      }
    }, { passive: false });
    const end = () => {
      if (!pullActive) return;
      pullActive = false;
      if (feedOnly() && pullDy >= PULL_TRIGGER && atTop()) pullRefresh();
      else pullHintSet(0, false, feedOnly() ? '下拉刷新快讯' : '');
      pullDy = 0;
    };
    d.addEventListener('touchend', end, { passive: true });
    d.addEventListener('touchcancel', end, { passive: true });
  }

  /* ---------------- 演示推流 ----------------
   * 【重要】这里的数据 100% 是编造的演示样本，不是新闻。
   * 只在用户手动点「演示」按钮时注入，且会被强制打上 demo 标记：
   *   · 标题前缀「【演示】」
   *   · src 固定为「演示数据（非真实新闻）」
   *   · 渲染时显示橙色「演示」角标
   *   · 不触发 S 级全屏警报（避免冒充真实黑天鹅）
   * 任何时候都不允许把演示数据当作真实新闻呈现。 */
  const DEMO_POOL = [
    {
      id: 'D-001', level: 'A', cat: '演示', region: 'CN', heat: 0,
      title: '【演示】这是一条用于演示界面效果的示例数据，不是真实新闻',
      brief: '演示用途：仅用于展示快讯卡片、详情页与角标的渲染效果。内容为编造，不对应任何真实事件、真实时间或真实机构。',
      src: '演示数据（非真实新闻）',
      demo: true,
      direct: [{ k: 'SPX', d: 1, note: '演示关联标的' }],
      cn: [{ k: '600030', d: 1, note: '演示 A 股映射' }],
      chain: ['演示条目', '→ 仅用于界面演示', '→ 不代表任何真实传导关系']
    },
    {
      id: 'D-002', level: 'A', cat: '演示', region: 'US', heat: 0,
      title: '【演示】第二条示例数据，用于验证列表排序与筛选',
      brief: '演示用途：这条也是编造的示例数据，来源栏固定标注「演示数据（非真实新闻）」。',
      src: '演示数据（非真实新闻）',
      demo: true,
      direct: [{ k: 'GOLD', d: 1, note: '演示关联标的' }],
      cn: [],
      chain: ['演示条目', '→ 仅用于界面演示']
    }
  ];

  function demoPush() {
    const item = DEMO_POOL[S.demoIdx % DEMO_POOL.length];
    S.demoIdx++;
    const n = {
      ...item,
      ts: Date.now(),
      id: item.id + '-' + S.demoIdx,
      demo: true,
      src: '演示数据（非真实新闻）'
    };
    S.news.unshift(n);
    S.grade = 'all';
    S.topic = 'all';
    renderFeed();
    renderSNR();
    // 演示数据一律不触发 S 级全屏警报，避免被误当成真实黑天鹅
    beep(1);
  }

  /* ---------------- 事件追踪页 ----------------
   * 数据在 events.js 的 w.EVENTS；这里负责渲染卡片列表 / 单事件详情。
   * 多事件 → 卡片；单事件 → 直接平铺详情。相关报道从 S.news 按 newsKeys 匹配。
   *
   * 【动态化】
   * 事件卡片不再是纯静态快照：
   *   · 带 asset 的指标 → 用 QuoteHub 实时报价覆盖显示，标「实时」角标，
   *     并把人工快照值保留为对照（显示偏离幅度）；
   *   · 相关标的 → 直接显示当前报价与涨跌幅；
   *   · 相关报道 → 快讯轮询拿到新条目后重绘，实时增长；
   *   · 整页每 30 秒自动刷新一次行情，快讯每 25 秒刷新一次。
   * 不能实时化的部分（预测概率、人工指数、席位、民调）仍明确标注为人工快照。 */
  S.eventOpen = null;

  /* 事件 <> 快讯的匹配规则（v70 修「美联储事件抓到欧洲央行」）：
   * 原来只要命中 newsKeys 里任意一个词就算 —— 但 fed 的 keys 里有裸「加息」
   * 「降息」，于是「欧洲央行官员称12月加息的可能性」「欧元区10月通胀率创新高
   * 12月加息预期升温」全被塞进美联储的时间线。
   * 现在三层：
   *   newsExcl —— 出现即排除（别的央行）
   *   newsKeys —— 至少命中一个
   *   newsMust —— 若配置，还必须再命中其一（确认是本事件的主体）
   * 三者都只匹配标题，不用正文，避免正文里顺带提到就被抓。 */
  /* v349【卡片本身实时化】
   * 之前卡片正面只有三段静态信息：人工叙事(summary)、「叙事维护于 11-05」、
   * 兜底快讯数 8，外加会实时跳的行情。用户看不出「卡片本身」是否还在跟踪。
   * 这里补两样真实、不编造的东西：
   *   · 最新一条「实时」相关快讯（seed 人工核实条目不算）及其相对时间；
   *   · 最近一次检查的心跳时间。
   * 相对时间由轻量 tick 每分钟改写文字，不整页重绘，滚动位置不受影响。 */
  function relTime(ts, now) {
    const t = Number(ts || 0);
    if (!isFinite(t) || t <= 0) return '--';
    const d = Math.max(0, (now || Date.now()) - t);
    if (d < 60e3) return '刚刚';
    if (d < 3600e3) return Math.floor(d / 60e3) + ' 分钟前';
    if (d < 24 * 3600e3) return Math.floor(d / 3600e3) + ' 小时前';
    const x = new Date(t), p = (n) => String(n).padStart(2, '0');
    return p(x.getMonth() + 1) + '-' + p(x.getDate()) + ' ' + p(x.getHours()) + ':' + p(x.getMinutes());
  }
  /* 「多久没更新」始终显示成 N 天前，不退化成日期字符串 —— 用于人工叙事快照 */
  function ageText(ts) {
    const t = Number(ts || 0);
    if (!isFinite(t) || t <= 0) return '--';
    const d = Math.max(0, Date.now() - t);
    if (d < 60e3) return '刚刚';
    if (d < 3600e3) return Math.floor(d / 60e3) + ' 分钟前';
    if (d < 24 * 3600e3) return Math.floor(d / 3600e3) + ' 小时前';
    return Math.floor(d / 86400000) + ' 天前';
  }
  /** events.js 的 updated 是「YYYY-MM-DD HH:mm」北京时，转成真实时间戳 */
  function evNarrativeTs(ev) {
    const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/.exec(String((ev && ev.updated) || ''));
    if (!m) return 0;
    const t = Date.parse(m[1] + 'T' + m[2] + ':00+08:00');
    return isFinite(t) ? t : 0;
  }
  function evNarrativeHTML(ev) {
    const ts = evNarrativeTs(ev);
    const short = String((ev && ev.updated) || '').slice(5, 10);
    if (!ts) return esc(String((ev && ev.updated) || '--').slice(5, 16) || '--');
    return esc(short) + ' · <span data-age-ts="' + ts + '">' + ageText(ts) + '</span>';
  }
  /* v568【归档/休眠卡不显示"更新于"】内容已冻结，但云端归档/其它落盘会 bump
   * 顶层 generated，而归档卡没有 per-card updated → 旧逻辑回落 generated，
   * 把归档卡误刷成"48 分钟前更新"（2026-11-24 01:29 用户实测踩中）。
   * 归档卡显示「已归档 · 归档日期」，休眠卡显示「休眠观察」。 */
  function evUpdatedLabel(ev) {
    if (ev && (ev._archived || ev._dormant)) {
      const d = String((ev && ev._archivedAt) || (ev && ev.updated) || '').slice(5, 10);
      return (ev._archived ? '已归档' : '休眠观察') + (d ? ' · ' + esc(d) : '');
    }
    return '更新于 ' + evNarrativeHTML(ev);
  }
  /* v633：把 model_channel 转成简短可读标签。
   * 数据实例：gemini/gemini-3-flash-preview(deep)(deep-primary) → Gemini 3 Flash；
   * local-rule(all-llm-failed) → 本地规则。未知值取「/」后首段去括号兜底。 */
  function evModelLabel(ev) {
    const raw = String((ev && ev.modelChannel) || '');
    if (!raw) return '';
    if (/local-rule/i.test(raw)) return '本地规则';
    /* v679：Groq 截断重跑补全时 raw 同时含 gemini + groq，主输出实际来自 Groq，
     * 旧逻辑先判 gemini 会误标「Gemini 更新」，故必须先识别 Groq 重跑标记。 */
    if (/groq-retry-complete/i.test(raw)) return 'Groq 重跑补全';
    if (/gemini/i.test(raw)) {
      /* 取 gemini-X[-flash|-pro][-preview] 的主型号，去掉 preview/deep 等后缀 */
      const m = /gemini-([\d.]+(?:-[a-z]+)?)(?:-[a-z]+)*/i.exec(raw);
      if (m) {
        const name = m[1].replace(/-/g, ' ').replace(/\bpreview\b/i, '').trim();
        return 'Gemini ' + name.replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); });
      }
      return 'Gemini';
    }
    if (/groq/i.test(raw)) {
      const gm = /groq\/([^()]+)/i.exec(raw);
      if (gm) return 'Groq ' + gm[1].replace(/-/g, ' ').trim();
      return 'Groq';
    }
    /* v675：把内部标记翻成人话，避免详情页出现 "由 injected 更新" */
    if (/injected/i.test(raw)) return '离线补录';
    if (/zhipu|glm/i.test(raw)) return '智谱';
    let tail = raw.split('/').slice(-1)[0].replace(/\(.*/, '').trim();
    return tail || '';
  }
  /* v674【指标来源可观测】用户原话：「关键指标那里要写上由什么模型更新、哪一天更新的，
   * 不然这个机制如果没有正常运行 我都不知道」。
   * 三种状态一眼可辨：
   *   · 有云端方案 → 「由 Gemini 3 Flash 更新 · 12-05 01:20」
   *   · 没有任何方案（回落 events.js 写死的指标）→ 「内置指标 · 未接 LLM」（橙色）
   *   · 有方案但超过 8 天没再规划 → 追加「已超 8 天」（橙色）
   */
  function evPlanMeta(ev) {
    const at = String((ev && ev._planAt) || '').trim();
    if (!at) return { text: '内置指标 · 未接 LLM', cls: 'warn' };
    const chRaw = String((ev && ev._planModel) || '');
    const name = evModelLabel({ modelChannel: chRaw }) || 'LLM';
    /* 输出被截断、只救回完整项 → 放在最后作为附注，别把主句子撑断 */
    const tag = /salvaged/i.test(chRaw) ? '输出截断' : '';
    const when = at.length >= 16 ? at.slice(5, 16) : at;     // 2026-12-05 01:20 → 12-05 01:20
    let days = null;
    try {
      const d = new Date(at.replace(/-/g, '/'));
      if (isFinite(d.getTime())) days = (Date.now() - d.getTime()) / 86400000;
    } catch (e) {}
    const stale = days != null && days > 8;
    return { text: '由 ' + name + ' 更新 · ' + when + (stale ? ' · 已超 8 天' : '') + (tag ? ' · ' + tag : ''),
             cls: (stale || tag) ? 'warn' : 'ok' };
  }

  let _evLastCheck = 0;
  function evTouch() { _evLastCheck = Date.now(); }
  function evStageAt(id) {
    const v = evStageMap()[id];
    return (v && typeof v === 'object') ? (v.at || 0) : 0;  // 旧格式是纯字符串，无时间
  }
  /** 只改「N 分钟前」这类文字，不重建卡片 */
  function refreshEvRelTimes() {
    $$('[data-rel-ts]').forEach(el => {
      const ts = +el.getAttribute('data-rel-ts') || 0;
      if (ts > 0) el.textContent = relTime(ts);
    });
    $$('[data-age-ts]').forEach(el => {
      const ts = +el.getAttribute('data-age-ts') || 0;
      if (ts > 0) el.textContent = ageText(ts);
    });
    /* v872 P0-2：快讯卡相对时间自走（复用本 30s 定时器，不重建 DOM、不新增定时器） */
    $$('.c-time[data-ts]').forEach(el => {
      const ts = +el.getAttribute('data-ts') || 0;
      if (ts > 0) el.textContent = hhmm(ts) + ' · ' + agoText(ts);
    });
    /* v825：72h 宏观日历倒计时实时走字；过期自动隐藏整行 */
    $$('[data-mcd-ts]').forEach(el => {
      const ts = +el.getAttribute('data-mcd-ts') || 0;
      const txt = macroCdText(ts, Date.now());
      const row = el.closest ? el.closest('.ev-m') : null;
      if (!txt) { if (row) row.style.display = 'none'; return; }
      const v = el.querySelector('[data-mcd-v]');
      if (v) v.textContent = txt;
    });
  }

  function eventNews(ev) {
    const keys = (ev.newsKeys || []).map(k => String(k).toLowerCase());
    if (!keys.length) return [];
    const m = (w.evMatchNews) ? w.evMatchNews : function (e, title) {
      const tt = String(title || '').toLowerCase();
      return (e.newsKeys || []).some(k => tt.indexOf(String(k).toLowerCase()) >= 0);
    };
    const live = S.news.filter(n => m(ev, n.title));
    /* v271【相关资讯兜底】实时快讯源可能因 CORS / 代理限流一条都抓不到，
     * 这时用卡片内置的「人工核实」条目顶上，保证卡片不空。
     * ts 只用于排序（按当天 08:00 北京），对外只显示 dateLabel，
     * 绝不编造具体分钟。实时优先，同标题去重。 */
    const yr = new Date().getFullYear();
    const seed = (ev.seedNews || []).filter(n => m(ev, n.title)).map(n => {
      const dl = String(n.dateLabel || '').replace(/[^\d-]/g, '');
      const ts = Date.parse(yr + '-' + dl + 'T08:00:00+08:00');
      return {
        id: n.id, title: n.title, level: n.level || 'A', cat: n.cat || '快讯',
        src: n.src || '人工核实', dateLabel: n.dateLabel || '', seed: true,
        ts: isFinite(ts) ? ts : 0
      };
    });
    const seen = Object.create(null), out = [];
    live.concat(seed).sort((a, b) => (b.ts || 0) - (a.ts || 0)).forEach(n => {
      const key = String(n.title || '').replace(/\s+/g, '');
      if (!key || seen[key]) return;
      seen[key] = 1; out.push(n);
    });
    return out.slice(0, 8);
  }

  /* v271【自动更新 · 状态/头条】按快讯标题推进事件阶段。
   * 只作用在配了 autoProgress 的事件上，其它卡片完全不受影响。
   * 规则按优先级从高到低匹配；neg 是防误判闸门（「不会同意停火」不算达成）。
   * 返回浅拷贝，绝不污染 events.js 里的原始数据。 */
  /* v660：角标改由云端 LLM 判定，autoProgress 降级为「无云端角标」时的兜底。
   * bump 到 i6 作废旧 i5 锁（旧锁会让已归档/过时的阶段永久粘住）。 */
  const EV_STAGE_KEY = 'mm_yi_pndxl_i6';
  let _evStage = null;
  function evStageMap() {
    if (!_evStage) {
      try { _evStage = store.get(EV_STAGE_KEY, {}) || {}; } catch (e) { _evStage = {}; }
    }
    return _evStage;
  }
  function eventAutoView(ev, news) {
    const rules = ev.autoProgress || [];
    if (!rules.length) return ev;
    /* v660【角标以云端 LLM 为准】云端当日角标合法(清洗后 2~6 字)时直接采用，
     * 不再让 events.js 里写死的 autoProgress 正则 + 单调锁(localStorage)覆盖。
     * 旧长角标(>6 字)仍走下面原逻辑，保证上线首日零回归。 */
    const _csClean = String(ev._cloudStatus || '').replace(/[^\u4e00-\u9fffA-Za-z]/g, '');
    if (_csClean.length >= 2 && _csClean.length <= 6) return ev;
    const win = (ev.autoWindowH || 72) * 3600 * 1000;
    const recent = (news || []).filter(n => (n.ts || 0) >= Date.now() - win);
    /* v350：记下「触发该阶段的快讯」的真实时间，而不是 Date.now()。
     * 否则页面加载时才首次算出阶段，会把 26 分钟前的进展标成「刚刚」。 */
    let idx = -1, hitTs = 0;
    for (let i = 0; i < rules.length; i++) {
      const r = rules[i];
      let re, neg = null;
      try {
        re = new RegExp(r.re);
        if (r.neg) neg = new RegExp(r.neg);
      } catch (e) { continue; }
      const m = recent.find(n => {
        const t = String(n.title || '');
        return re.test(t) && !(neg && neg.test(t));
      });
      if (m) { idx = i; hitTs = +m.ts || Date.now(); break; }
    }
    /* v271【单调推进】快讯池每 25 秒刷新、前 8 条会变，若每次都按当下
     * 的匹配结果取阶段，卡片页与详情页会显示两个不同状态（实测复现）。
     * 阶段一旦推进到更高优先级就锁住不回退，并持久化到 localStorage，
     * 刷新页面也保持同一阶段；只有出现更高阶段的新快讯才继续推进。 */
    const memo = evStageMap();
    /* v349：memo 从纯字符串升级为 {s: 阶段, at: 变更时间}，兼容旧值。
     * 单调推进仍然保留（防卡片/详情页抖动），但卡片会显示「阶段更新于 X」，
     * 用户能看出这个状态是刚刚推进的，而不是写死的旧文案。 */
    const curMemo = memo[ev.id];
    const savedStatus = (curMemo && typeof curMemo === 'object') ? curMemo.s : curMemo;
    if (savedStatus) {
      const saved = rules.findIndex(r => r.status === savedStatus);
      if (saved >= 0 && (idx < 0 || saved < idx)) idx = saved;
    }
    if (idx < 0) return ev;
    const hit = rules[idx];
    if (savedStatus !== hit.status) {
      memo[ev.id] = { s: hit.status, at: hitTs || Date.now() };
      try { store.set(EV_STAGE_KEY, memo); } catch (e) { /* 隐私模式下只保内存 */ }
    }
    return Object.assign({}, ev, {
      status: hit.status || ev.status,
      statusCls: hit.statusCls || ev.statusCls,
      headline: Object.assign({}, ev.headline || {}, { value: hit.value || (ev.headline || {}).value })
    });
  }

  /* v271【自动更新 · 进度指标】auto.daysSince 按日期自动推算「已进行 N 天」，
   * 每天自己 +1，不需要人工改 events.js。 */
  function eventAutoMetric(m) {
    if (!m || !m.auto) return m;
    if (m.auto.type === 'daysSince') {
      const d = Date.parse(String(m.auto.date) + 'T00:00:00+08:00');
      if (!isFinite(d)) return m;
      const days = Math.max(1, Math.floor((Date.now() - d) / 86400000) + 1);
      return Object.assign({}, m, { value: days, max: Math.max(m.max || 7, days + 2) });
    }
    /* v531/v532：距未来某日的天数。date 可为单个日期或日期数组（如 FOMC 多次会议），
     * 自动挑「下一个未过期」的日期，随日历推进；全部过期才隐藏。 */
    if (m.auto.type === 'daysUntil') {
      const dates = Array.isArray(m.auto.date) ? m.auto.date : [m.auto.date];
      const now = Date.now();
      let best = null;
      for (const ds of dates) {
        const d = Date.parse(String(ds) + 'T00:00:00+08:00');
        if (isFinite(d) && d > now && (!best || d < best.d)) best = { d: d, ds: ds };
      }
      if (!best) return Object.assign({}, m, { _expired: true });
      const left = Math.ceil((best.d - now) / 86400000);
      // note 里 {date} 占位替换为实际选中的日期，让卡片显示具体哪天决策
      const noteTpl = m.auto.note || m.note || '';
      const note = noteTpl.replace('{date}', best.ds.slice(5).replace('-', '-'));
      /* 【v674】不再硬塞 max=30：FOMC 距下次可能 40~50 天，塞 30 会渲染成
       * 「49/30」分母比分子小（用户 12-09 截图实测）。倒计时用纯天数展示，
       * 不画进度条（_noBar 分支显示 `${value}天`）。 */
      return Object.assign({}, m, { value: left, max: null, note: note });
    }
    return m;
  }
  /* v351【headline 自动推算】卡片正面的「第 2 天 · 续谈中」原本写死在
   * events.js，日期一过就失真（11-14 看 11-10 启动的会谈仍显示第 2 天）。
   * metrics 里的 daysSince 只作用于详情页「关键指标」，卡片根本不渲染 metrics，
   * 所以必须在 headline 这一层也算一遍。卡片与详情共用本函数，值不会分叉。
   * 若 autoProgress 已把 headline 推进成「停火达成」这类真实进展，阶段值优先，
   * 天数退到副行，绝不覆盖真实进展。 */
  function eventAutoHeadline(ev, view) {
    const h = ev.headline;
    /* v434【大字只放状态，详细放小字】用户口径：蓝色大字是「一眼扫的状态」，几个字即可
     * （如 会谈进行中 / 领导人抵离中），详细态势全在上方简介小字里。
     * 此前把 progress_line 长句塞进大字 → 与简介重复且被截断，本末倒置。
     * 有实时行情(pred/asset)的卡不走这里、仍显示行情数字（图1美伊/美联储效果）。
     * 仅无行情的卡(俄乌/APEC)用 status 极简状态取代机械「第 N 天」。 */
    if (ev.progress_line) {
      /* phase 是稳定的阶段短语(会谈进行中/会议进行中)，放 events.js；
       * 没有就退回 headline.value(同样是人工短标签)，绝不用 status 长句或 progress_line 长句。 */
      const short = String(ev.phase || (h && h.value) || '跟踪中').slice(0, 12);
      return Object.assign({}, view, { headline: Object.assign({}, h || {}, {
        value: short,
        sub: (ev.updated ? 'LLM 态势 · ' + String(ev.updated).slice(5, 16) : 'LLM 态势演进')
      }) });
    }
    let a = h && h.auto;
    /* v352：用户端若缓存了旧版 events.js（headline 还没有 auto 字段），
     * 就从 metrics 里带 auto.daysSince 的进度指标推导，避免又显示写死的「第 2 天」。
     * 这条兜底不依赖新增配置，混合缓存下也能算对天数。 */
    if (!a && h && h.value && /第\s*2\s*天/.test(String(h.value)) && !h.asset && !h.pred) {
      const m = (ev.metrics || []).find(x => x.auto && x.auto.type === 'daysSince');
      if (m) a = { type: 'daysSince', date: m.auto.date,
                   template: '第 {n} 天 · {status}',
                   sub: '自 ' + String(m.auto.date).slice(5) + ' 启动 · 已进行 {n} 天',
                   terminal: ['停火达成', '首脑会晤', '谈判遇挫', '本轮会谈结束'] };
    }
    if (!a || a.type !== 'daysSince') return view;
    const d = Date.parse(String(a.date) + 'T00:00:00+08:00');
    if (!isFinite(d)) return view;
    const n = Math.max(1, Math.floor((Date.now() - d) / 86400000) + 1);
    /* view.status 已经包含 autoProgress 的阶段推进结果，直接拼进模板即可，
     * 不必再用 autoProgress 的 headline.value 覆盖（那会把「第 N 天」冲掉）。 */
    const status = String((view && view.status) || ev.status || '').trim();
    const terminal = (a.terminal || []).indexOf(status) >= 0;
    const value = terminal ? status
      : String(a.template || '第 {n} 天').replace(/\{n\}/g, n).replace(/\{status\}/g, status);
    const sub = String(a.sub || '自 {date} 起 · 已进行 {n} 天')
      .replace(/\{n\}/g, n).replace(/\{date\}/g, String(a.date).slice(5))
      .replace(/\{status\}/g, status);
    return Object.assign({}, view, { headline: Object.assign({}, h, { value, sub }) });
  }

  /* 兜底资讯不标「示例」（那是编造数据的角标），改成在副行写明来源与口径 */
  function evNewsWhen(n) {
    return n.seed ? (esc(n.dateLabel || '') + ' · 人工核实') : hhmm(n.ts);
  }
  /* 自动化实测句柄：不参与业务渲染，只用来验证阶段推进与进度推算 */
  w.evAutoView = eventAutoView;
  w.evAutoMetric = eventAutoMetric;

  /* 事件里所有能绑定到实时行情的键：相关标的 + 带 asset 的指标 + headline */
  function eventQuoteKeys() {
    const out = [];
    const add = k => { if (k && U.get(k) && out.indexOf(k) < 0) out.push(k); };
    (w.EVENTS || []).forEach(ev => {
      (ev.assets || []).forEach(add);
      (ev.metrics || []).forEach(m => add(m.asset));
      if (ev.headline) add(ev.headline.asset);
    });
    return out;
  }

  function evUnit(k) {
    const a = U.get(k);
    if (!a) return '';
    if (a.unit === '%') return '%';
    return a.unit ? ' ' + a.unit : '';
  }

  /* 实时报价（含与人工快照的偏离）—— 有报价才返回 */
  function evLive(k) {
    if (!k) return null;
    const q = QuoteHub.get(k);
    if (!q || q.price == null) return null;
    return q;
  }

  /* headline —— 卡片与详情页共用同一套渲染。
   *
   * 【关键】如果 headline 绑定了行情键（asset），就用 QuoteHub 的实时报价覆盖，
   * 绝不显示人工快照值。用户反馈：「卡片显示石油价格100是老数据，
   * 点进去显示的是实时价格，让卡片也显示实时」——
   * 说明同一个数在两处显示成两个值，比没显示更糟。
   *
   * @param ev   事件对象
   * @param cls  外层 class（'ev-hl' 详情页 / 'ev-card-hl' 卡片页） */
  function eventHeadlineHTML(ev, cls) {
    const h = ev.headline;
    if (!h) return '';
    /* v171：headline 也可以接预测市场（events.js 里配 pred 即可）。
     * 之前只有指标行接了，导致大数永远停在写死的值上。 */
    if (h.pred) {
      const cached = (w.Predict && w.Predict.instant) ? w.Predict.instant(h.pred) : null;
      /* v437：实时价未到之前不显示写死的快照 value（如美联储写死 77.5%，
       * 用户实录「刚进去 70 多、几秒后跳 90 多」的跳动感根源）。改成等待占位。 */
      const cur = cached ? (cached.noTrade
        ? '无成交'
        : (cached.settled
          ? ('已结算 · ' + (cached.p >= 50 ? 'Yes' : 'No'))
          : cached.p.toFixed(1) + '%')) : '读取中…';
      return `<div class="${cls}" data-pred="${esc(h.pred.slug || '')}"
        data-pred-q="${esc(h.pred.q || '')}"
        data-pred-ev="${esc(h.pred.event || '')}"
        data-pred-out="${esc(h.pred.outcome || '')}"
        data-pred-mk="${esc(h.pred.market || '')}"
        data-pred-mkid="${esc(h.pred.market_id || '')}"
        data-pred-mkslug="${esc(h.pred.market_slug || '')}">
        <span>${esc(h.label)}</span>
        <b data-pred-v${cached && cached.settled ? ' class="settled"' : ''}>${esc(cur)}${cached ? '' : '<i class="ev-livetag">预测市场</i>'}</b>
        <em data-pred-note>${esc(cached ? ('Polymarket 合约价 · ' + hhmm(cached.at)) : (h.sub || ''))}</em>
      </div>`;
    }
    const q = evLive(h.asset);
    if (!q) {
      /* v351：没实时报价时必须说清这个数有多旧。snapTs 是人工录入的真实时刻，
       * 「N 天前」由 30 秒 tick 自动走，不会冒充实时值。 */
      const snapTs = h.snapTs ? Date.parse(String(h.snapTs).replace(' ', 'T') + ':00+08:00') : 0;
      const age = (snapTs && isFinite(snapTs))
        ? ' · <span data-age-ts="' + snapTs + '">' + ageText(snapTs) + '</span>' : '';
      // 没有行情源 —— 人工快照，原样显示并标明
      return `<div class="${cls}"><span>${esc(h.label)}</span><b>${esc(h.value)}</b>`
        + `<em>${esc(h.sub || '')}${age}</em></div>`;
    }
    const up = q.pct >= 0;
    const disp = U.fmt(h.asset, q.price) + evUnit(h.asset);
    const chg = U.changeLabel(h.asset, q);
    // 快照对照：把维护时点的旧值和偏离幅度一并给出，用户能看出实时价 vs 快照差多少
    const snap = parseFloat(String(h.value || '').replace(/[^0-9.\-]/g, ''));
    let em;
    if (isFinite(snap)) {
      const dev = q.price - snap;
      em = `${chg} · 快照 ${snap} · 偏离 ${dev >= 0 ? '+' : ''}${dev.toFixed(2)}`;
    } else {
      em = chg;
    }
    const label = esc(String(h.label).replace(/（[^）]*快照[^）]*）/g, '').trim() || h.label);
    return `<div class="${cls}"><span>${label}</span>`
      + `<b class="${up ? 'up' : 'down'}">${disp}<i class="ev-livetag">实时</i></b>`
      + `<em>${em}</em></div>`;
  }

  function eventMetricBar(m, i) {
    /* —— 情形 A：该指标本身就是一个可实时报价的品种 —— */
    const q = evLive(m.asset);
    if (q) {
      const up = q.pct >= 0;
      const disp = U.fmt(m.asset, q.price) + evUnit(m.asset);
      const snap = (typeof m.value === 'number' && isFinite(m.value)) ? m.value : null;
      const dev = snap != null ? (q.price - snap) : null;
      const devTxt = dev == null ? '' :
        `快照 ${snap} · 偏离 ${dev >= 0 ? '+' : ''}${dev.toFixed(m.asset === 'US10Y' ? 3 : 2)}`;
      /* note 里的「维护时点值」在这个分支已经不成立了 ——
       * 显示的是实时价，不是维护时点的值。留着会自相矛盾。 */
      const liveNote = m.note
        ? String(m.note).replace(/·\s*维护时点值/g, '').replace(/维护时点值/g, '').replace(/^\s*·\s*/, '').trim()
        : '';
      return `<div class="ev-m ev-m-live">
        <div class="ev-mh"><span>${esc(String(m.name).replace(/（快照）$/, ''))}</span>`
        + `<b class="${up ? 'up' : 'down'}">${disp}<i class="ev-livetag">实时</i></b></div>
        <div class="ev-live-sub"><span class="${up ? 'up' : 'down'}">${U.changeLabel(m.asset, q)}</span>`
        + (devTxt ? `<em>${devTxt}</em>` : '') + '</div>'
        + (liveNote ? `<div class="ev-mn">${esc(liveNote)}</div>` : '')
        + '</div>';
    }
    /* —— 情形 B：接了预测市场的指标 ——
     * events.js 里配一行 `pred: { slug: 'xxx', outcome: 'Yes' }`，
     * 先按原值渲染，再异步换成 Polymarket 的实时概率。
     * 拿不到（无活跃合约 / 代理不通）就保留原值，不能让人以为那是活的。 */
    if (m.pred) {
      const max0 = m.max || 100;
      /* 首屏优先用「上一次拿到的实时值」垫底：
       * 页面每 30 秒整块重绘，若还用写死的快照值，屏幕上会先闪一下旧数。 */
      const cached = (w.Predict && w.Predict.instant) ? w.Predict.instant(m.pred) : null;
      /* v437：无缓存时不显示写死的快照 value（用户实录「刚进去 70 多、几秒后跳 90 多」）。
       * 改成读取中占位，实时价一到立即替换，杜绝旧值闪现。 */
      /* v667：零成交盘口不进首屏数值（否则会先闪一个假的 50.0%） */
      const cur = (cached && !cached.noTrade) ? cached.p : null;
      const _noTrade = !!(cached && cached.noTrade);
      const pct0 = cur == null ? 0 : Math.max(0, Math.min(100, (cur / max0) * 100));
      return `<div class="ev-m" data-pred="${esc(m.pred.slug || '')}"
        data-pred-q="${esc(m.pred.q || '')}"
        data-pred-ev="${esc(m.pred.event || '')}"
        data-pred-out="${esc(m.pred.outcome || '')}"
        data-pred-mk="${esc(m.pred.market || '')}"
        data-pred-mkid="${esc(m.pred.market_id || '')}"
        data-pred-mkslug="${esc(m.pred.market_slug || '')}">
        <div class="ev-mh"><span>${esc(m.name)}</span><b style="color:${m.color}" data-pred-v>${_noTrade ? '<i class="ev-settled">无成交</i>' : (cur == null ? '读取中…' : (cur + (cached ? '%<i class="ev-livetag">预测市场</i>' : (m.unit || ''))))}</b></div>
        <div class="ev-bar"><i data-pred-bar style="width:${pct0.toFixed(1)}%;background:${m.color}"></i></div>
        <div class="ev-mn" data-pred-note>${esc(_noTrade ? ('Polymarket · 该盘口尚无成交 · ' + hhmm(cached.at)) : (cached ? ('Polymarket 实时合约价 · ' + hhmm(cached.at)) : (cur == null ? '正在获取实时概率…' : (m.note || ''))))}</div>
      </div>`;
    }
    /* —— 情形 C：人工快照指标（预测 / 人工指数），无外部数据源 —— */
    /* v662：负值或没有上限的事实项不画进度条、不显示「/ max」，直接给数值+单位
     * （例：11月非农 -0.6 万人——旧版会画成 0/100 的空白条，读不出信息）。 */
    const _noBar = (m.max == null) || !(typeof m.value === 'number' && isFinite(m.value) && m.value >= 0);
    const max = m.max || 100;
    const pct = _noBar ? 0 : Math.max(0, Math.min(100, (m.value / max) * 100));
    const disp = _noBar ? `${m.value}${m.unit || ''}` : `${m.value}<i>/ ${m.max}</i>`;
    /* v661：静态事实过期判定（asof + ttl_days）→ 淡化并在 note 后标「待更新」 */
    let _stale = false;
    if (m.asof && m.ttl_days) {
      const _d = Date.parse(String(m.asof) + 'T00:00:00+08:00');
      if (isFinite(_d)) _stale = (Date.now() - _d) / 86400000 > (+m.ttl_days || 14);
    }
    const _note = m.note ? (esc(m.note) + (_stale ? ' · 待更新' : '')) : (_stale ? '待更新' : '');
    return `<div class="ev-m${_stale ? ' ev-m-stale' : ''}">
      <div class="ev-mh"><span>${esc(m.name)}</span><b style="color:${m.color}">${disp}</b></div>
      ${_noBar ? '' : `<div class="ev-bar"><i style="width:${pct.toFixed(1)}%;background:${m.color}"></i></div>`}
      ${_note ? `<div class="ev-mn">${_note}</div>` : ''}
    </div>`;
  }

  /* 相关标的按钮 —— 带上实时报价与涨跌幅 */
  function eventAssetBtn(k) {
    const a = U.get(k);
    if (!a) return '';
    const q = evLive(k);
    const cls = q ? (q.pct >= 0 ? 'up' : 'down') : '';
    const price = q ? U.fmt(k, q.price) + evUnit(k) : '--';
    const chg = q ? U.changeLabel(k, q) : '';
    return `<button class="ev-asset${q ? ' has-q' : ''}" data-evk="${esc(k)}">`
      + `<span>${esc(a.short || a.name)}${a.kind === 'index' ? '<i>指数</i>' : ''}</span>`
      + `<b class="${cls}">${price}</b>`
      + (chg ? `<em class="${cls}">${chg}</em>` : '')
      + '</button>';
  }

  function eventSeats(ev) {
    if (!ev.seats) return '';
    const s = ev.seats;
    const seatBar = (label, dem, rep) => {
      const tot = dem + rep;
      const dp = tot ? (dem / tot * 100) : 50;
      return `<div class="ev-seat">
        <div class="ev-sh">${esc(label)}<span>民主 ${dem} · 共和 ${rep}</span></div>
        <div class="ev-seat-bar"><i class="d" style="width:${dp.toFixed(1)}%"></i><i class="r" style="width:${(100 - dp).toFixed(1)}%"></i></div>
        <div class="ev-seat-lg"><b class="d">民主党 ${dem}</b><b class="r">共和党 ${rep}</b></div>
      </div>`;
    };
    return `<div class="ev-sec"><div class="ev-sec-h">两院席位态势</div>${seatBar('众议院（当前）', s.house.dem, s.house.rep)}${seatBar('参议院（当前）', s.senate.dem, s.senate.rep)}</div>`;
  }

  /* v825【未来72h重磅宏观日历 · 渲染层动态合并】
   * 周度重型大模型会整份重写 events_daily.json 的 metrics_plan.items，把倒计时写进
   * 该文件必被冲掉；因此数据独立落盘 data/macro_calendar.json（GHA 由 macro_calendar.py
   * 维护，独立于 events_daily.json），前端渲染 fed 卡「关键指标」时动态插入倒计时行。
   * events_daily.json 零改动；拉取失败/为空静默跳过、不占空白。 */
  const MACRO_CAL_TTL = 10 * 60e3;
  const MACRO_CAL_URLS = [
    'https://cdn.jsdelivr.net/gh/chrisliu1116-y/macropulse-news@main/data/macro_calendar.json',
    'https://raw.githubusercontent.com/chrisliu1116-y/macropulse-news/main/data/macro_calendar.json',
    'data/macro_calendar.json'
  ];
  const _macroCal = { events: [], gen: '', loadedAt: 0, triedAt: 0, loading: false };

  /* 倒计时文案：>=24h → X天Y小时；1h~24h → X小时；<1h → X分钟；过期返回 '' */
  function macroCdText(ts, now) {
    const left = (+ts) - (now || Date.now());
    if (!(left > 0)) return '';
    if (left >= 86400000) {
      const d = Math.floor(left / 86400000);
      const h = Math.floor((left % 86400000) / 3600000);
      return d + '天' + h + '小时';
    }
    if (left >= 3600000) return Math.floor(left / 3600000) + '小时';
    return Math.max(1, Math.floor(left / 60000)) + '分钟';
  }

  /* 生成倒计时行 HTML（最多 2 条未过期，按时间升序）；无有效数据返回 '' */
  function macroCalRowsHTML(now) {
    const _now = now || Date.now();
    const rows = (_macroCal.events || [])
      .filter(e => e && +e.ts_ms > _now && e.title_zh)
      .sort((a, b) => (+a.ts_ms) - (+b.ts_ms))
      .slice(0, 2);
    if (!rows.length) return '';
    return rows.map(e => {
      const cd = macroCdText(+e.ts_ms, _now);
      const sub = (e.forecast && e.previous)
        ? (String(e.bjt_label || '') + ' · 预期 ' + e.forecast + ' / 前值 ' + e.previous)
        : (String(e.bjt_label || '') + ' · 重磅日历');
      return `<div class="ev-m ev-m-mcd" data-mcd-ts="${+e.ts_ms}">
        <div class="ev-mh"><span>${esc(e.title_zh)}</span><b style="color:#ffd43b" data-mcd-v>${esc(cd)}</b></div>
        <div class="ev-mn">${esc(sub)}</div>
      </div>`;
    }).join('');
  }

  /* 把倒计时行并入「关键指标」列表：默认紧跟「距下次FOMC决策」下方；
   * 大模型若改名/删掉该条目（找不到同名项），自动插到列表顶部。仅 fed 卡启用。 */
  function mergeMacroCdRows(evId, list) {
    const arr = Array.isArray(list) ? list.slice() : [];
    if (String(evId) !== 'fed') return arr;
    const rows = macroCalRowsHTML();
    if (!rows) return arr;
    const i = arr.findIndex(x => x && x.name === '距下次FOMC决策');
    arr.splice(i >= 0 ? i + 1 : 0, 0, { name: '__macro_cd__', html: rows });
    return arr;
  }

  function ensureMacroCalendar() {
    if (_macroCal.loading) return;
    const now = Date.now();
    if (_macroCal.loadedAt && now - _macroCal.loadedAt < MACRO_CAL_TTL) return;
    if (_macroCal.triedAt && now - _macroCal.triedAt < 60e3) return;
    _macroCal.loading = true;
    _macroCal.triedAt = now;
    const tag = now;
    Promise.allSettled(MACRO_CAL_URLS.map(u => fetch(u + '?t=' + tag, { cache: 'no-store' })
      .then(r => r.ok ? r.json() : Promise.reject())
      .then(d => { if (!d || !Array.isArray(d.events)) throw new Error('no events'); return d; })))
      .then(results => {
        _macroCal.loading = false;
        let best = null;
        results.forEach(r => {
          if (r.status !== 'fulfilled') return;
          if (!best || String(r.value.generated_at || '') > String(best.generated_at || '')) best = r.value;
        });
        if (!best) return;                       /* 全挂：静默跳过，不占空白 */
        _macroCal.events = best.events;
        _macroCal.gen = String(best.generated_at || '');
        _macroCal.loadedAt = Date.now();
        try { if (S.tab === 'event' && S.eventOpen === 'fed') renderEvent(); } catch (eM) {}
      })
      .catch(() => { _macroCal.loading = false; });
  }

  function eventDetailHTML(ev) {
    const news = eventNews(ev);
    const view = eventAutoHeadline(ev, eventAutoView(ev, news));
    /* v825：fed 卡「关键指标」渲染层动态合并 72h 宏观日历倒计时（独立 JSON，不写入 events_daily） */
    const _mRows = (view.metrics || []).map(eventAutoMetric)
      .filter(m => !m._expired).map(m => ({ name: String(m.name || ''), html: eventMetricBar(m) }));
    if (ev.id === 'fed') {
      ensureMacroCalendar();
      const _mMerged = mergeMacroCdRows('fed', _mRows);
      _mRows.length = 0;
      _mRows.push.apply(_mRows, _mMerged);
    }
    const metrics = _mRows.map(x => x.html).join('');
    const battleground = (ev.battleground || []).map(x => `<span class="ev-chip">${esc(x)}</span>`).join('');
    // 时间线节点区分「已报道的既成事实」与「预期/关键节点」，避免把预测读成已发生
    const timeline = (ev.timeline || []).map(x => {
      const fc = x.k === 'forecast';
      return `<div class="ev-tl-i${fc ? ' is-fc' : ''}"><em>${esc(x.t)}</em>`
        + `<i class="ev-tl-k${fc ? ' fc' : ''}">${fc ? '预期' : '已报道'}</i>`
        + `<p>${esc(x.txt)}</p></div>`;
    }).join('');
    /* 自动进展：把该事件匹配到的 24 小时内快讯挂到人工时间线上方。
     * 用户要的是「俄乌和谈的进展能自己动」—— 人工时间线是叙事，不能天天手改，
     * 所以新进展直接由快讯池流入，标注「自动」，与人工节点分开。 */
    /* v439：相关报道与最新进展重复，合并为唯一新闻流。列出全部匹配快讯（时间倒序），
     * 每条可点(data-evn)打开快讯详情——用户实录「最新进展的新闻点不了」。 */
    const fresh = news.slice().sort((a, b) => (b.ts || 0) - (a.ts || 0));
    const autoTl = fresh.map(n =>
      `<div class="ev-tl-i is-auto ev-tl-click" data-evn="${esc(n.id)}"><em>${n.seed ? esc(n.dateLabel || '') : hhmm(n.ts)}</em>`
      + `<i class="ev-tl-k auto">${n.seed ? '核实' : '自动'}</i><p>${esc(plain(n.title))}</p></div>`).join('');
    const themes = (ev.themes || []).map(x => `<span class="ev-chip t">${esc(x)}</span>`).join('');
    const assets = (ev.assets || []).filter(k => U.get(k)).map(eventAssetBtn).join('');

    /* v435：详情页不再渲染蓝色大字 headline —— 完整陈述已在 ev-sum 小字里，
     * 大字会造成与列表/简介的重复。详情行情由下方关键指标与相关标的承载。 */

    const liveAt = evLastQuoteAt();

    return `<div class="ev-detail">
      <div class="ev-hd">
        <div class="ev-icon">${esc(ev.icon || '◉')}</div>
        <div class="ev-hdt">
          <div class="ev-tit">${esc(view.title)}<span class="ev-st ${esc(view.statusCls || 'watch')}">${esc(view.status || '')}</span></div>
          <div class="ev-cat">${esc(view.cat || '')} · ${evUpdatedLabel(ev)}${evModelLabel(ev) ? ' · 由 ' + esc(evModelLabel(ev)) + ' 更新' : ''}</div>
        </div>
        ${ev.id && !ev._archived && !ev._dormant
          ? `<button class="ev-refresh" data-evrefresh="${esc(ev.id)}" type="button" title="立即触发云端单卡更新（约1-3分钟）"><i class="ev-rf-ic">⟳</i><span>更新</span></button>`
          : ''}
      </div>
      <div class="ev-sum">${esc(plain(ev.summary))}</div>
      ${metrics ? `<div class="ev-sec"><div class="ev-sec-h ev-sec-h-split"><span>关键指标</span><em class="ev-sec-meta ${evPlanMeta(ev).cls}">${esc(evPlanMeta(ev).text)}</em></div>${metrics}</div>` : ''}
      ${eventSeats(ev)}
      ${autoTl ? `<div class="ev-sec"><div class="ev-sec-h">最新进展<span class="ev-hint-inline">实时 ${news.filter(n => !n.seed).length} 条 · 人工核实 ${news.filter(n => n.seed).length} 条 · 可点开详情</span></div><div class="ev-tlx">${autoTl}</div></div>` : ''}
      ${timeline ? `<div class="ev-sec"><div class="ev-sec-h">时间线</div><div class="ev-tlx">${timeline}</div></div>` : ''}
      ${battleground ? `<div class="ev-sec"><div class="ev-sec-h">关键变量 / 战场</div><div class="ev-chips">${battleground}</div></div>` : ''}
      ${themes ? `<div class="ev-sec"><div class="ev-sec-h">主题</div><div class="ev-chips">${themes}</div></div>` : ''}
      ${assets ? `<div class="ev-sec"><div class="ev-sec-h">相关标的</div><div class="ev-assets">${assets}</div></div>` : ''}
      ${(liveAt || view.src) ? `<div class="ev-src">${liveAt ? '<b>最近报价</b> ' + liveAt : ''}${liveAt && view.src ? ' · ' : ''}${view.src ? '参考来源：' + esc(view.src) : ''}</div>` : ''}
      ${ev.id && !ev._archived && !ev._dormant
        ? `<div class="ev-foot"><button class="ev-refresh ev-arch" data-evarchive="${esc(ev.id)}" type="button" title="归档后云端每日班次将不再更新此卡（可保留历史内容）"><i class="ev-rf-ic">▣</i><span>归档此卡</span></button></div>`
        : ''}
      <div class="ev-tapback">轻点页面任意处返回事件列表</div>
    </div>`;
  }

  function eventCardHTML(ev) {
    const news = eventNews(ev);
    const view = eventAutoHeadline(ev, eventAutoView(ev, news));
    /* v435：列表卡唯一正文 = 一句蓝色 briefing（倒金字塔首句，完整不截断）。
     * 详细陈述移到详情页；行情数字由下方 strip 连带显示。 */
    const firstLine = String(plain(ev.summary || '')).split(/[。！？]/)[0].trim();
    const brief = firstLine || String(ev.status || '跟踪中');
    const briefHTML = `<div class="ev-card-brief">${esc(brief)}</div>`;
    /* v436：美联储(加息概率)这类「事件本身围绕某个数字」的卡，必须把概率/行情大字
     * 单独突出显示（用户实录：塞进一句话里不够醒目）。仅 pred/asset 卡显示大字，
     * 纯叙事卡(俄乌/APEC)仍只有蓝色 briefing。 */
    const h0 = ev.headline || {};
    const hasLive = !!(h0.pred || (h0.asset && U.get(h0.asset)));
    /* 人工核实的 seed 条目是兜底叙事，不算「实时」；只有抓到的快讯才算。 */
    const liveNews = news.filter(n => !n.seed && (n.ts || 0) > 0);
    const picks = (ev.assets || []).filter(k => U.get(k) && evLive(k)).slice(0, 3);
    const strip = picks.length
      ? `<div class="ev-card-q"><span class="ev-qh">实时行情<i class="ev-livetag">实时</i></span>${picks.map(k => {
          const q = evLive(k);
          const cls = q.pct >= 0 ? 'up' : 'down';
          return `<span class="ev-qi"><em>${esc(U.name(k))}</em>`
            + `<b class="${cls}">${U.fmt(k, q.price)}${evUnit(k)}</b>`
            + `<i class="${cls}">${U.changeLabel(k, q)}</i></span>`;
        }).join('')}</div>`
      /* 原来无报价时整块消失，用户会以为卡片根本没接行情；改成诚实占位。 */
      : `<div class="ev-card-q is-idle"><span class="ev-qh">实时行情</span>`
        + `<i class="ev-q-idle">暂无实时报价 · 自动重试</i></div>`;
    /* v352【移除「最新动态」行】用户明确要求去掉：
     * ① 点进卡片本来就能看到相关报道，重复占版面；
     * ② 第一条相关快讯未必与事件强相关（如「英国央行…伊朗冲突」被归到美伊卡）；
     * ③ 大字号新闻标题与卡片 UI 不融合。
     * 相关信息保留为脚注里的「实时快讯 N 条」计数，正文仍由详情页承载。 */
    const checkTs = _evLastCheck || Date.now();
    /* 状态是 autoProgress 按快讯推进的，标出推进时间，避免被当成写死文案 */
    const stageAt = evStageAt(ev.id);
    /* v499: 去掉"本地阶段时间"显示——用户只认官方演进时间(GHA早晚两班),
     * 本地autoProgress照常推进状态,但不再单独标一个易混淆的时间。 */
    const stageTag = '';
    /* 脚注明确区分：人工叙事（静态）/ 实时快讯（动态）/ 最近检查（心跳）。
     * 旧文案「叙事维护于 2026-11-05 · 相关快讯 8」会把兜底条目也当成实时更新。 */
    /* v351：人工叙事的「多久没更新」也自动走（9 天前 → 10 天前），
     * 用户一眼能分清「静态快照有多旧」与「实时快讯/心跳有多新」。 */
    const narrative = evNarrativeHTML(view);
    const newsTag = (liveNews.length === news.length)
      ? `实时快讯 ${liveNews.length} 条`
      : `实时快讯 ${liveNews.length} 条 · 人工核实 ${news.length - liveNews.length} 条`;
    const ft = `${esc(view.cat || '')} · ${evUpdatedLabel(ev)}`
      + ` · ${newsTag}`
      + ` · 最近检查 <span data-rel-ts="${checkTs}">${relTime(checkTs)}</span>`;
    return `<button class="ev-card" data-evid="${esc(ev.id)}">
      <div class="ev-icon">${esc(ev.icon || '◉')}</div>
      <div class="ev-card-bd">
        <div class="ev-tit">${esc(view.title)}<span class="ev-st ${esc(view.statusCls || 'watch')}">${esc(view.status || '')}</span>${stageTag}</div>
        ${briefHTML}
        ${hasLive ? eventHeadlineHTML(view, 'ev-card-hl') : ''}
        ${strip}
        <div class="ev-card-ft">${ft}</div>
      </div>
      <i class="ev-arrow">›</i>
    </button>`;
  }

  /* 最近一次报价时间（用于在卡片上显示"数据新鲜度"） */
  function evLastQuoteAt() {
    let at = 0;
    eventQuoteKeys().forEach(k => {
      const q = QuoteHub.get(k);
      if (q && q.at && q.at > at) at = q.at;
    });
    return at ? hhmmss(at) : '';
  }

  /* ---------------- 事件卡片的「显示顺序 / 隐藏」----------------
   * 用户口径：「新事件的加入和旧事件剔除还是掌握在我手里，
   *   你负责现在事件的自动更新进度就行。卡片页面有一个编辑，
   *   点编辑可以把当前卡片选择删除或移动排序，这样我就可以自己剔除卡片了。」
   *
   * 所以这里只存两样东西：哪些 id 被隐藏了、显示顺序是什么。
   * 事件内容本身仍来自 events.js，我不动。 */
  const EV_LAYOUT_KEY = 'mm_ev_layout';
  function evLayout() {
    const d = store.get(EV_LAYOUT_KEY, null);
    if (d && typeof d === 'object') return { hidden: d.hidden || [], order: d.order || [] };
    return { hidden: [], order: [] };
  }
  function saveEvLayout(v) { store.set(EV_LAYOUT_KEY, v); }

  /** 按用户排布过滤 + 排序 */
  function applyEvLayout(list) {
    const L = evLayout();
    const hidden = L.hidden || [];
    const order = L.order || [];
    let out = list.filter(x => x && x.id && hidden.indexOf(x.id) < 0);
    if (order.length) {
      out = out.slice().sort((a, b) => {
        const ia = order.indexOf(a.id), ib = order.indexOf(b.id);
        if (ia < 0 && ib < 0) return 0;
        if (ia < 0) return 1;
        if (ib < 0) return -1;
        return ia - ib;
      });
    }
    return out;
  }

  /** 编辑模式下的工具条 + 每张卡的操作按钮 */
  /** 编辑按钮现在放在「事件追踪」标题那一行的右侧（用户反馈：原来太小、字挤在一起）。
   *  这里只保留状态提示和「恢复默认」，放列表上方。 */
  function evToolbar(allN, shownN) {
    const L = evLayout();
    const hidN = (L.hidden || []).length;
    if (!S.evEdit && !hidN) return '';
    return `<div class="ev-bar">
      <span class="ev-bar-t">显示 ${shownN}/${allN}${hidN ? ' · 已隐藏 ' + hidN : ''}</span>
      ${S.evEdit && (hidN || (L.order || []).length)
        ? '<button class="ev-bar-b" data-ev-reset>恢复默认</button>' : ''}
    </div>`;
  }

  /** 同步标题栏上那个「编辑 / 完成」按钮 */
  function syncEvEditBtn() {
    const b = $('#eventEdit');
    if (!b) return;
    b.hidden = !!S.eventOpen;                 // 详情页里不显示
    b.textContent = S.evEdit ? '完成' : '编辑';
    b.classList.toggle('on', !!S.evEdit);
  }

  /** 把带 data-pred 的指标换成预测市场的实时概率 */
  function hydratePredictions() {
    const P = w.Predict;
    if (!P || typeof P.prob !== 'function') return;
    $$('[data-pred]').forEach(el => {
      const slug = el.getAttribute('data-pred');
      const q = el.getAttribute('data-pred-q') || '';
      if (!slug && !q) return;
      P.prob({
        slug: slug,
        q: q,
        event: el.getAttribute('data-pred-ev') || '',
        outcome: el.getAttribute('data-pred-out') || '',
        market: el.getAttribute('data-pred-mk') || '',
        /* v667：稳定身份（Gamma market id / slug），后端写入；缺失时自动退回标题匹配 */
        market_id: el.getAttribute('data-pred-mkid') || '',
        market_slug: el.getAttribute('data-pred-mkslug') || ''
      }).then(r => {
        if (!el.isConnected) return;
        if (!r) { setPredStale(el); return; }
        const v = el.querySelector('[data-pred-v]');
        const bar = el.querySelector('[data-pred-bar]');
        const note = el.querySelector('[data-pred-note]');
        /* 概率本身是慢变量（用户口径：一天更新一次就够），真正有用的是
         * 「比昨天动了多少」—— 所以除了数值，再挂一个日变化标签。
         * 用中性色，不用红绿：概率上升不等于利好。 */
        /* 已结算盘口：价格是 0/1 定值，**不能**当「实时概率」显示 ——
         * 用户看到「停火延续至年底 0%」会以为抓取坏了，其实那是这个盘口
         * 已经结算为 No（停火没延续到年底）。明写「已结算」才不误导。 */
        if (r.noTrade) {
          /* v667：零成交盘口（50/50 默认值）不是概率，别拿它冒充实时 */
          if (v) v.innerHTML = '<i class="ev-settled">无成交</i>';
          if (bar) bar.style.width = '0%';
          if (note) note.textContent = 'Polymarket · 该盘口尚无成交，暂无有效概率 · ' + hhmm(r.at);
          return;
        }
        if (v) {
          if (r.settled) {
            v.classList.add('settled');
            v.innerHTML = '<i class="ev-settled">已结算 · ' + (r.p >= 50 ? 'Yes' : 'No') + '</i>';
          } else {
            v.classList.remove('settled');
            let delta = '';
            if (r.base && isFinite(r.base.p)) {
              const d = r.p - r.base.p;
              if (Math.abs(d) >= 0.1) {
                delta = `<i class="ev-delta" title="较 ${esc(r.base.d)}">${d > 0 ? '↑' : '↓'}${Math.abs(d).toFixed(1)}</i>`;
              }
            }
            v.innerHTML = r.p.toFixed(1) + '%<i class="ev-livetag">预测市场</i>' + delta;
          }
        }
        if (bar) bar.style.width = Math.max(0, Math.min(100, r.p)).toFixed(1) + '%';
        if (note) {
          note.textContent = r.settled
            ? ('Polymarket · 盘口已结算（' + (r.p >= 50 ? 'Yes' : 'No') + '）· ' + hhmm(r.at))
            : ('Polymarket · ' + hhmm(r.at) + ' 更新' + (r.base ? ` · 昨日 ${r.base.p}%` : ''));
        }
      }).catch(() => setPredStale(el));
    });
  }

  /* 实时源取不到时，**如实**告诉用户这是快照，别再假装「实时 · 某日更新」。
   * 事故：Polymarket 取数走 r.jina.ai，代理被限流后卡片一直显示 11-05 的值，
   * 界面上却写着「合约价（实时）」，用户以为数据坏了。 */
  function setPredStale(el) {
    if (!el || !el.isConnected) return;
    const note = el.querySelector('[data-pred-note]');
    if (note) note.textContent = 'Polymarket 实时源暂不可用 · 当前显示人工快照值';
    const tag = el.querySelector('.ev-livetag');
    if (tag) tag.textContent = '快照';
  }

  function renderEvent() {
    /* v349：每次重绘都是一次真实检查（新闻轮询 / 30s 行情 tick / 手动进入）。
     * 记下时间供卡片「最近检查」心跳与相对时间显示，不编造更新。 */
    evTouch();
    const body = $('#eventBody');
    const back = $('#eventBack');
    /* 【已回滚】v58 曾把这里换成 HotEvents 的「主题聚类」，用户明确否掉：
     *   「事件不要给我动，原来的事件就是最好的。那些是真实事件，
     *    比如中期选举、俄乌冲突，而不是像你现在的主题 —— 这主题没有任何意义。」
     * 恢复为人工维护的真实事件。
     * 以后要做自动进出，必须作用在**具名真实事件**上（俄乌冲突 / 中期选举），
     * 用主题把新闻归类（原油与能源 / 亚太股市）对用户没有意义。 */
    const evs = w.EVENTS || [];
    if (!evs.length) {
      body.innerHTML = '<div class="empty"><b>暂无重点事件</b><span>当出现全球瞩目的重大事件时，这里会自动生成追踪卡片</span></div>';
      if (back) back.hidden = true;
      return;
    }
    // 自动刷新时保留当前滚动位置，避免每 30 秒把用户位置弹回顶部
    const keepY = w.scrollY || 0;
    // 单事件直接平铺详情，多事件用卡片列表
    if (evs.length === 1) {
      S.eventOpen = evs[0].id;
    }
    if (S.eventOpen) {
      const ev = evs.find(x => x.id === S.eventOpen) || evs[0];
      if (back) back.hidden = false;
      body.innerHTML = eventDetailHTML(ev);
    } else {
      if (back) back.hidden = true;
      const shown = applyEvLayout(evs);
      if (!shown.length) {
        body.innerHTML = evToolbar(evs.length, 0)
          + '<div class="empty"><b>卡片都被你收起来了</b>'
          + '<span>点上面的「编辑 → 恢复默认」可以把它们放回来</span></div>';
      } else {
        /* v440：把休眠/归档卡从主列表移到折叠区（默认收起），保持首页清爽。
         * 顺序：活跃 → 休眠观察 → 历史归档。展开后卡片仍可正常点击进详情。 */
        const cardOf = ev => S.evEdit
            ? `<div class="ev-wrap" data-ev-wrap="${esc(ev.id)}">
                 <div class="ev-ops">
                   <button data-ev-op="up" title="上移">↑</button>
                   <button data-ev-op="down" title="下移">↓</button>
                   <button data-ev-op="del" class="del" title="从列表移除">移除</button>
                 </div>
                 ${eventCardHTML(ev)}
               </div>`
            : eventCardHTML(ev);
        const active   = shown.filter(e => !e._dormant && !e._archived);
        const dormant  = shown.filter(e => e._dormant && !e._archived);
        const archived = shown.filter(e => e._archived);
        body.innerHTML = evToolbar(evs.length, active.length)
          + active.map(cardOf).join('')
          + (dormant.length ? `<details class="ev-fold"><summary>休眠观察 · ${dormant.length} 张<span>连续7天无进展，有新动态会自动唤醒</span></summary>${dormant.map(cardOf).join('')}</details>` : '')
          + (archived.length ? `<details class="ev-fold"><summary>历史归档 · ${archived.length} 张<span>事件已完结</span></summary>${archived.map(cardOf).join('')}</details>` : '');
      }
    }
    syncEvEditBtn();
    hydratePredictions();
    if (keepY) w.scrollTo(0, keepY);
  }

  /* v448【LLM 分级迟到覆盖】后台 overlay 到达时，对已入库的新浪/同花顺条目补做
   * 分级覆盖+AI角标，并重绘（否则首屏秒出的本地分级永远拿不到 LLM 结果）。 */
  window.addEventListener('mp-llm-overlay-ready', (e) => {
    const ov = (e && e.detail) || w.__llmNewsOverlay;
    if (!ov || !ov.byTitle || ov.disabled) return;   // v492: AI贴标已停用，忽略所有overlay事件
    let changed = 0;
    const newS = [];   // v463：LLM 改判出来的 S 级，补触发通知
    (S.news || []).forEach(n => {
      /* v451：全10源覆盖（金十/财联社/华尔街见闻/格隆汇/东方财富/KZG/川普/新浪/同花顺）
       * 不再限制 src——凡标题命中边缘池的都贴 AI 角标。 */
      if (!n || !n.title) return;
      const key = String(n.title || '').replace(/\s+/g, '').slice(0, 20);
      const hit = ov.byTitle[key];
        if (hit && 'SABC'.indexOf(hit.level) >= 0) {
          if (n.level !== hit.level) {
            // LLM 把非S改判成S → 这条此前不会走 renderFeed 的 newS 分支，需手动补通知
            if (hit.level === 'S' && n.level !== 'S') newS.push(n);
            n.level = hit.level; changed++;
          }
          if (hit.category) n.cat = hit.category;
          // v476：AI贴标保护改用独立的 aiLocked 字段，防止下一轮 mergeNews 按本地规则
          // 重算 level/cat 冲掉 LLM 判级；绝不设 fixed —— fixed 专属于「用户手工改判」，
          // 两者共用会让 AI 标的也显示「已改判」，与用户真实改判混淆。
          n.aiLocked = true;
          // v463【关键修复】即使级别没变，只要新增了 AI 角标也必须重绘——
          if (!n.aiGraded) { n.aiGraded = true; changed++; }
        }
    });
    if (changed) {
      try { if (typeof renderGradeFilters === 'function') renderGradeFilters(); } catch (err) {}
      try { if (typeof renderFeed === 'function') renderFeed(); } catch (err) {}
      try { if (typeof poolSync === 'function') poolSync(); } catch (err) {}
    }
    // v463：LLM/fast-grade 新判出的 S 级，补走气泡+通知栏（同一条 id 由 sLevelSeen 去重）
    newS.forEach(n => { try { sAlert(n); } catch (err) {} });
  });

  /* v446【LLM 全断红灯】轮询 news-live-client 暴露的边缘状态：
   * 仅当智谱+Google全失效(down)时亮红灯「🚨 AI已断开·规则兜底」，恢复自动撤下。
   * 与事件卡 model_channel 告警独立，这是快讯分级链路的实时状态。 */
  /* v456【AI全断通知改造】不再用顶部红条（会把整个页面顶下去）。
   * 复用 S级/异动同款气泡(toast) + 系统通知栏(sysNotify)，只在 up→down 跃迁时触发一次。 */
  let __llmDownNotified = false;
  function checkLlmDownAlert() {
    const st = w.__llmStatus;
    if (!st) return;
    /* v476【过期状态防误报】KV 写入额度耗尽时，Worker 无法把 down:true 改回 false，
     * 导致每次打开 APP 都误报「AI已断开」。加10分钟新鲜度门槛：
     * 断联标记超过10分钟视为陈旧状态，不弹报，等下次真实状态更新。 */
    const _stale = st.down === true && st.ts && (Date.now() - st.ts > 10 * 60 * 1000);
    if (st.down === true && !_stale && !__llmDownNotified) {
      __llmDownNotified = true;
      // 气泡（复用 toast.mini.alert）
      try {
        const box = document.getElementById('toasts');
        if (box) {
          const el = d.createElement('div');
          el.className = 'toast mini';
          el.innerHTML = '<span class="t-dot"></span><div class="t-b"><b>🚨 AI 分级已断开</b>'
            + '<span>智谱+Gemini 双通道全断，快讯暂用本地规则</span></div>'
            + '<button class="t-x" title="关闭">✕</button>';   // v476：与异动toast同款关闭按钮
          box.appendChild(el);
          requestAnimationFrame(() => el.classList.add('on'));
          // v476：可手动关闭；关闭后本轮不再重复弹（__llmDownNotified 保持 true）
          const kill = () => { el.classList.remove('on'); setTimeout(() => el.remove(), 260); };
          const timer = setTimeout(kill, 12000);
          el.querySelector('.t-x').onclick = (e) => { e.stopPropagation(); clearTimeout(timer); kill(); };
        }
      } catch (e) {}
      // 通知栏（复用 sysNotify，tag=mm-ai-down 避免与其他通知混）
      try { sysNotify('🚨 MACRO PULSE · AI已断开', '双通道全断，快讯暂用本地规则，正在自动恢复', 'mm-ai-down', 's'); } catch (e) {}
    } else if (st.down === false && __llmDownNotified) {
      __llmDownNotified = false;   // 恢复后复位，下次再断还能提醒
    }
  }
  /* v785 P1-5：AI 贴标已停用（NEWS_AI_LABELING=false），checkLlmDownAlert 3s 定时器
   * 已废弃，不再启动（每 3s 一次 LLM 状态探测 + 可能的 DOM 查询是纯损耗）。 */
  // if (!window.__llmAlertTimer) {
  //   window.__llmAlertTimer = setInterval(checkLlmDownAlert, 3000);
  //   setTimeout(checkLlmDownAlert, 2000);
  // }

  /* 事件页自动刷新：拉最新报价 + 重绘。
   * 只在事件页可见时干活，避免无谓的接口消耗。 */
  let evTimer = null;
  function ensureEventTimer() {
    if (evTimer) return;
    evTimer = setInterval(async () => {
      /* v349：APP 退到后台时不再打行情请求（本机 IP 冷却期，减少无谓触碰） */
      if (S.tab !== 'event' || document.hidden) return;
      const keys = eventQuoteKeys();
      if (keys.length) {
        try { await QuoteHub.refresh(keys); } catch (e) { /* ignore */ }
      }
      renderEvent();
    }, 30000);
  }

  /* ---------------- 视图切换 ---------------- */
  /* ---------------- 赚钱效应指标（iframe 嵌入 /breadth/） ----------------
   * 独立页有自己的全局名与裸标签样式，直接搬进主站会冲突，用 iframe 隔离。
   * 懒加载：第一次点进 tab 才赋 src，避免拖慢首屏。主题经 postMessage 同步；
   * 同源 localStorage 的 mm_theme 也能被 iframe 读到，双保险。 */
  let _effectLoaded = false;
  let _effectRetry = 0;   // v755 P0k：iframe 加载失败重试计数（上限 2 次防死循环）
  function postEffectTheme() {
    try {
      const f = $('#effectFrame');
      if (f && f.contentWindow) f.contentWindow.postMessage({ mm_theme: S.theme }, location.origin);
    } catch (e) {}
  }
  function ensureEffectFrame() {
    const f = $('#effectFrame');
    if (!f || _effectLoaded) return;
    _effectLoaded = true;
    var src = f.dataset.src || './sse/index.html?embed=1';
    /* v504【赚钱效应加载不出来根因】WorkBuddy站点网关要求每个入口URL带sharecode,
     * 相对路径 ./sse/index.html?embed=1 不带 → 被网关拦成"链接不完整"错误页,iframe空白。
     * 从当前URL继承sharecode(分享码可能变),动态拼进iframe src。 */
    try {
      var sc = new URLSearchParams(location.search).get('sharecode') || '';
      if (sc && src.indexOf('sharecode=') < 0) {
        src += (src.indexOf('?') >= 0 ? '&' : '?') + 'sharecode=' + encodeURIComponent(sc);
      }
    } catch (e) {}
    f.src = src;
    /* v755 P0k：首次加载撞上卡顿窗口失败后，原 _effectLoaded 单次闸导致永不重试。
     * 加 15s 兜底——onload 未到即视为失败，重置 _effectLoaded=false 允许下次切 tab 重试，
     * 上限 2 次（_effectRetry<3）防死循环。 */
    let done = false;
    const _onloadOk = () => { done = true; try { postEffectTheme(); } catch (e) {} };
    f.onload = _onloadOk;
    const _retryId = ++_effectRetry;
    setTimeout(() => {
      if (!done && _effectRetry < 3) {
        _effectLoaded = false;   // 失败重置，下次 switchTab 重新赋 src
      }
    }, 15000);
  }

  function switchTab(tab) {
    S.tab = tab;
    /* v201：记下当前页，供 WebView 层下拉刷新整页重载后原地恢复。
     * 用 sessionStorage —— 彻底关掉 App 重开时自然失效，仍默认从快讯页起步。 */
    try { sessionStorage.setItem('mm_last_tab', tab); } catch (e) {}
    $$('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
    $$('.view').forEach(v => v.classList.remove('on'));
    const v = $('#view-' + tab);
    if (v) v.classList.add('on');
    if (tab === 'feed') {
      S.feedNewS = 0; updateFeedDot();
      /* v783【进场定位最新】切到/切回新闻页时滚到顶部（最新一条）并置标记，
       * 让本轮（含切回触发的补渲染）renderFeed 跳过 pin 补偿、固定顶部。
       * 已在 feed 页重复点 tab 也滚回顶部，符合「切到新闻页就是最新」。 */
      _wantTopOnNextFeed = true;
      try { window.scrollTo(0, 0); } catch (eTopFeed) {}
      /* v756 P0n：非快讯页期间 renderFeed 被跳过标脏，切回快讯页时补渲染 */
      if (_feedDirty) { _feedDirty = false; try { renderFeed(); } catch (eFeed) {} }
    }
    if (tab === 'market') renderMarket();
    if (tab === 'set') renderSettings();
    if (tab === 'event') {
      renderEvent();
      ensureEventTimer();
      // 进入事件页立刻拉一次行情，避免先看到空报价再等 30 秒
      const ks = eventQuoteKeys();
      if (ks.length) {
        QuoteHub.refresh(ks).then(() => {
          if (S.tab === 'event') renderEvent();
        }).catch(() => {});
      }
    }
    if (tab === 'radar') {
      Object.keys(S.session).forEach(k => delete S.session[k]);
      renderRadar(radar ? Object.values(radar.state) : [], radar);
    }
    if (tab === 'effect') {
      /* v623：本 view flex 铺满，宿主 window 不该滚动；切进来强制归零，
       * 防全局滚动记忆把 iframe 顶部「对比模式/全屏」按钮推到横栏下。 */
      try { window.scrollTo(0, 0); } catch (e) {}
      ensureEffectFrame();
      /* v290：切到本页时通知 iframe 重绘。隐藏容器里加载时 clientWidth=0，
       * draw() 会早退，用户首次进入看到的是空/旧帧、要拖一下才出图。
       * 0/600/1500ms 各发一次，覆盖首帧未加载完与慢加载两种情形。 */
      try {
        const f = $('#effectFrame');
        if (f && f.contentWindow) {
          /* v585：切回本 tab 时先把 iframe 内容滚回顶部，避免顶部「对比模式/全屏」
           * 按钮被宿主横栏遮住（iframe 隐藏期间 scrollY 不归零，旧版要杀进程才恢复）。
           * 同源 iframe 可直接写 scrollTop，双保险再发 mm_effect_show 让子页自己滚。 */
          const resetScroll = () => {
            try {
              const cw = f.contentWindow;
              if (cw && cw.scrollTo) cw.scrollTo(0, 0);
              const cd = cw && cw.document;
              if (cd) { if (cd.documentElement) cd.documentElement.scrollTop = 0; if (cd.body) cd.body.scrollTop = 0; }
            } catch (e0) {}
          };
          resetScroll();
          [0, 600, 1500].forEach(ms => setTimeout(() => {
            try {
              resetScroll(); f.contentWindow.postMessage({ mm_effect_show: 1 }, location.origin);
              /* v781：切回赚钱效应 tab 即时唤醒轮询——sse 子页收到后立即
               * shouldPoll 检查并按需 startPoll+tick，15:00 后从行情/新闻切回
               * 时 0 秒触发更新，不用等 60s 守护周期。 */
              f.contentWindow.postMessage({ type: 'mp_tab_active' }, location.origin);
            } catch (e) {}
          }, ms));
        }
      } catch (e) {}
    }
    syncAlerts(radar);
  }

  /* ---------------- 全局事件 ---------------- */
  function bind() {
    $('#tabs').onclick = (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      /* v412【快讯按钮两段式】用户口径：
       *   · 已在快讯页且滑到下面 → 第 1 点回到最顶，第 2 点才刷新；
       *   · 已在快讯页且已在最顶 → 点一下直接刷新。
       * 其他 tab 或首次进快讯仍走正常 switchTab。 */
      if (b.dataset.tab === 'feed' && S.tab === 'feed') {
        const y = window.scrollY || document.documentElement.scrollTop || 0;
        if (y > 2) {
          // 滑在下面：先回顶部，不刷新
          try { window.scrollTo({ top: 0, behavior: 'smooth' }); }
          catch (err) { try { window.scrollTo(0, 0); } catch (e2) {} }
          return;
        }
        // 已在顶部：直接刷新（复用已绑定的下拉刷新逻辑）
        if (typeof pullRefresh === 'function') { pullRefresh(); return; }
      }
      switchTab(b.dataset.tab);
    };
    $('#gradeFilters').onclick = (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      S.grade = b.dataset.g;
      S.limit = 60;              // 换档回到首屏 60 组
      /* v831：切档读取「该级别自己记忆的仅标红状态」（默认 B 开、其余关）；
       * 档内手动切换写回 redOnlyByGrade，切走再回来仍保持，各级别角标互不串扰。 */
      S.redOnly = (S.redOnlyByGrade && typeof S.redOnlyByGrade[S.grade] === 'boolean')
        ? S.redOnlyByGrade[S.grade] : gradeDefaultRedOnly(S.grade);
      store.set('mm_grade', S.grade);
      renderSNR();               // 在库数随仅标红口径变化 + 按钮双态同步
      renderFeed(false);         // 换档是用户主动换视角 → 回顶部
      try { window.scrollTo(0, 0); } catch (err) {}
    };

    /* v448【长按=列表多选】长按卡片 0.55s → 进入多选模式并勾选该条。
     * 多选模式下点其他卡片=切换勾选；勾1条显示「改判分级」、≥2条显示「去重」。
     * 勾选源就是当前列表渲染的卡片，不存在弹窗候选与列表不一致的问题。 */
    const multiSel = new Set();
    function renderMulti() {
      const list = $('#feedList');
      if (!list) return;
      list.classList.toggle('multi', multiSel.size > 0 || S.multiMode === true);
      // 同步每条卡勾选框（按 data-id / 折叠子卡 data-tlid）
      list.querySelectorAll('.card, .ev-tl[data-tlid]').forEach(el => {
        const id = el.dataset.id || el.dataset.tlid;
        const box = el.querySelector('.c-sel input') || (el.matches('.ev-tl') ? null : null);
        if (box) box.checked = multiSel.has(id);
        el.classList.toggle('sel', multiSel.has(id));
      });
      const bar = document.getElementById('multiBar');
      const n = multiSel.size;
      if (bar) bar.hidden = n === 0 && !S.multiMode;
      const nEl = document.getElementById('multiN');
      if (nEl) nEl.textContent = '已选 ' + n + ' 条';
      const fixB = document.getElementById('multiFix'), dupB = document.getElementById('multiDup');
      if (fixB) fixB.hidden = n !== 1;
      if (dupB) dupB.hidden = n < 2;
    }
    function exitMulti() {
      multiSel.clear();
      S.multiMode = false;
      renderMulti();
    }
    (function bindLongPress() {
      const list = $('#feedList');
      if (!list) return;
      let timer = null, sx = 0, sy = 0, target = null;
      const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } target = null; };
      list.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button, a, .chips, .c-imp, .c-sel')) return;
        const card = e.target.closest('.card');
        const sub = e.target.closest('.ev-tl[data-tlid]');
        const id = (card && card.dataset.id) || (sub && sub.dataset.tlid);
        if (!id) return;
        cancel();
        target = id;
        sx = e.clientX; sy = e.clientY;
        timer = setTimeout(() => {
          timer = null;
          const id = target;
          target = null;
          if (!id) return;
          fixGuardAt = Date.now();
          // 多选模式下点卡片=切换勾选；否则长按=进入多选并勾选该条
          if (S.multiMode) {
            if (multiSel.has(id)) multiSel.delete(id); else multiSel.add(id);
            renderMulti();
          } else {
            S.multiMode = true;
            multiSel.clear(); multiSel.add(id);
            try { if (navigator.vibrate) navigator.vibrate(30); } catch (err) {}
            renderMulti();
          }
        }, 550);
      }, { passive: true });
      list.addEventListener('pointermove', (e) => {
        if (!timer) return;
        if (Math.abs(e.clientX - sx) > 10 || Math.abs(e.clientY - sy) > 10) cancel();
      }, { passive: true });
      ['pointerup', 'pointercancel', 'pointerleave'].forEach(t => list.addEventListener(t, cancel, { passive: true }));
      /* 安卓长按会先弹系统的「选择/复制」菜单，等它弹出来面板就被盖住了 */
      list.addEventListener('contextmenu', (e) => { if (e.target.closest('.card')) e.preventDefault(); });
      /* 多选模式下普通点击=切换勾选（短按即可，不用长按） */
      list.addEventListener('click', (e) => {
        if (!S.multiMode) return;
        if (Date.now() - fixGuardAt < 700) return;
        const card = e.target.closest('.card');
        const sub = e.target.closest('.ev-tl[data-tlid]');
        const id = (card && card.dataset.id) || (sub && sub.dataset.tlid);
        if (!id || e.target.closest('button, a, .chips, .c-imp')) return;
        e.preventDefault(); e.stopPropagation();
        if (multiSel.has(id)) multiSel.delete(id); else multiSel.add(id);
        renderMulti();
      }, true);
    })();
    /* 多选操作栏：改判（1条）→ 复用原 openFixPanel；去重（≥2条）→ 主条=最新，其余合并。 */
    const multiCancel = document.getElementById('multiCancel');
    if (multiCancel) multiCancel.onclick = exitMulti;
    const multiFix = document.getElementById('multiFix');
    if (multiFix) multiFix.onclick = () => {
      const ids = [...multiSel];
      if (ids.length !== 1) return;
      const id = ids[0];
      exitMulti();
      fixGuardAt = Date.now();
      openFixPanel(id);
    };
    const multiDup = document.getElementById('multiDup');
    if (multiDup) multiDup.onclick = () => {
      const ids = [...multiSel];
      if (ids.length < 2) return;
      // 主条=时间最新的一条；其余为被合并的重复条
      const picked = S.news.filter(x => ids.indexOf(x.id) >= 0);
      picked.sort((a, b) => (b.ts || 0) - (a.ts || 0));
      const anchor = picked[0], dups = picked.slice(1);
      if (!anchor) { exitMulti(); return; }
      // 去重理由用统一默认（用户可在纠错单里补）；页面合并+进纠错单
      const ok = fixDupRecord(anchor, dups, '手动勾选去重：' + dups.length + ' 条重复快讯合并');
      exitMulti();
      if (ok) {
        if (typeof renderFeed === 'function') renderFeed();
        if (S.tab === 'set' && typeof renderSettings === 'function') renderSettings();
        try { toast && toast('已合并 ' + dups.length + ' 条并记入纠错单'); } catch (e) {}
      }
    };
    $('#topicFilters').onclick = (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      S.topic = b.dataset.t;
      renderFeed();
    };
    /* v199：按涨跌独立按钮，循环 关闭→组内涨幅降序→组内涨幅升序；
     * 只动各组卡片内部的行序，分组卡片位置不动。 */
    const chgBtn2 = $('#mktChg');
    if (chgBtn2) chgBtn2.onclick = () => {
      S.marketSort = S.marketSort === 'fixed' ? 'desc' : (S.marketSort === 'desc' ? 'asc' : 'fixed');
      store.set('mm_msort', S.marketSort);
      if (S.marketSort !== 'fixed') store.set('mm_watch_ordered', '');  // 用户主动切排序→清手动顺序标记
      renderMarket();
    };
    $('#mktEdit').onclick = () => {
      S.marketEdit = !S.marketEdit;
      // ▲▼ 只在默认组内顺序下有意义
      if (S.marketEdit && S.marketSort !== 'fixed') {
        S.marketSort = 'fixed';
        store.set('mm_msort', 'fixed');
      }
      renderMarket();
    };
    const sessBtn = $('#mktSess');
    if (sessBtn) sessBtn.onclick = () => {
      S.sessFirst = !S.sessFirst;
      store.set('mm_sessfirst', S.sessFirst);
      renderMarket();
    };
    /* v198：分时预览开关从分类栏移到「时段优先」旁边，避免和横栏打架 */
    const spTog = $('#mktSpTog');
    if (spTog) spTog.onclick = () => {
      mktSparkOn = !mktSparkOn;
      store.set('mm_mktspark', mktSparkOn);
      renderMarket();
    };
    $('#mktAdd').onclick = openPicker;

    // 快讯卡片 → 详情。点标的标签仍然走品种详情，不进新闻详情
    $('#feedList').onclick = (e) => {
      // 刚才是长按（改判面板），这一个 click 不要当成「点开详情」
      if (fixGuardAt && Date.now() - fixGuardAt < 800) { fixGuardAt = 0; return; }
      // 「N 条进展」气泡：展开 / 收起同事件的时间轴
      const evb = e.target.closest('.ev-badge');
      if (evb) {
        e.stopPropagation();
        const g = evb.closest('.ev-group');
        const on = g.classList.toggle('on');
        evb.setAttribute('aria-expanded', on ? 'true' : 'false');
        /* v723：展开/收起改变组高度 → 重新测量校正（不重建 DOM，保持展开状态） */
        try { feedMeasure($('#feedList'), _feed.visible || []); } catch (eM) {}
        return;
      }
      // 「C 级待复核」折叠区：展开 / 收起（状态记在本地，重绘后不跳回）
      const crh = e.target.closest('.c-review-h');
      if (crh) {
        e.stopPropagation();
        const sec = crh.closest('.c-review');
        const on = sec.dataset.cr !== '1';
        sec.dataset.cr = on ? '1' : '0';
        crh.setAttribute('aria-expanded', on ? 'true' : 'false');
        const cb = sec.querySelector('.c-review-b');
        if (cb) cb.hidden = !on;
        store.set('mm_crev', on ? '1' : '0');
        return;
      }
      // 「加载更多」：B / 全部档每次多铺 60 组（见 renderFeed 的 PAGE）
      const more = e.target.closest('[data-more]');
      if (more) {
        S.limit = Math.max(60, S.limit || 60) + 60;
        renderFeed();
        return;
      }
      // 「显示全部来源」：退出按源筛选
      if (e.target.closest('[data-src-clear]')) {
        S.srcFilter = '';
        renderSrcGrid();
        renderFeed();
        return;
      }
      if (e.target.closest('.chip')) return;
      /* 子卡（折叠时间轴里的每一条）：小字被截成 34 个字，看不全 ——
       * 用户 11-05 要求「下面的子卡也要能点开看详情」。
       * 走的是和母卡一样的新闻详情页（完整标题 + 正文段 + 来源 + 关联标的）。 */
      const tl = e.target.closest('.ev-tl[data-tlid]');
      if (tl && tl.dataset.tlid) { openNews(tl.dataset.tlid); return; }
      // 点来源按钮 → 页内小窗（不打开这条新闻的详情）
      const op = e.target.closest('[data-open]');
      if (op && op.dataset.open) {
        const nn = S.news.find(x => x.url === op.dataset.open);
        openLink(op.dataset.open, nn ? nn.title : '',
          (op.textContent || '').replace(/[↗\s]/g, '').trim(), nn ? nn.brief : '', op.dataset.ch === '1');
        return;
      }
      const c = e.target.closest('.card');
      if (c && c.dataset.id) openNews(c.dataset.id);
    };
    $('#newsSheet').onclick = (e) => {
      if (e.target.closest('.ns-mask') || e.target.closest('.ns-x')) { closeNews(); return; }
      const op = e.target.closest('[data-open]');
      if (op && op.dataset.open) {
        const cur = S.curNews || {};
        openLink(op.dataset.open, cur.title || '', cur.src || '', cur.brief || '', op.dataset.ch === '1');
        return;
      }
      const chip = e.target.closest('[data-k]');
      if (chip && chip.dataset.k) { openSheet(chip.dataset.k); return; }
      const rel = e.target.closest('[data-news]');
      if (rel && rel.dataset.news) openNews(rel.dataset.news);
    };

    $('#linkView').onclick = (e) => {
      if (e.target.closest('.lv-mask') || e.target.closest('.lv-x')) { closeLink(); return; }
      const seg = e.target.closest('[data-lvm]');
      if (seg) { LINK.mode = seg.dataset.lvm; paintLinkMode(); return; }
      if (e.target.closest('[data-lvout]')) {
        try { w.open(LINK.url, '_blank', 'noopener'); } catch (err) {}
      }
    };

    $('#marketBody').onclick = (e) => {
      const mv = e.target.closest('[data-mv]');
      if (mv && mv.dataset.k) { moveKey(mv.dataset.k, mv.dataset.mv === 'up' ? -1 : 1); return; }
      const del = e.target.closest('.mk-x');
      if (del && del.dataset.del) {
        S.watch = S.watch.filter(k => k !== del.dataset.del);
        ownDel(del.dataset.del);   // v316：删自己加的品种也要从 mm_own 移除
        store.set('mm_watch2', S.watch);
        renderMarket();
        return;
      }
      const row = e.target.closest('.mk-row');
      if (row && !S.marketEdit) openSheet(row.dataset.k);
    };

    /* v441：编辑态 ☰ 拖拽排序（触屏/鼠标通用，替代点不中的▲▼）。
     * pointermove 只移动 DOM 节点，pointerup 时按 DOM 顺序一次性写回 S.watch。 */
    (function initMarketDrag() {
      const body = $('#marketBody');
      if (!body) return;
      let dragRow = null, dragKey = null;
      body.addEventListener('pointerdown', (e) => {
        const h = e.target.closest('.mk-drag');
        if (!h || !S.marketEdit) return;
        dragRow = h.closest('.mk-row');
        if (!dragRow) return;
        dragKey = h.dataset.drag;
        dragRow.classList.add('mk-dragging');
        // 不用 setPointerCapture——它会让 elementFromPoint 只会返回手柄自身，
        // 找不到目标行。改为在 body 上监听 move/up，指针移出手柄照样收到。
        e.preventDefault();
      });
      body.addEventListener('pointermove', (e) => {
        if (!dragRow) return;
        const el = document.elementFromPoint(e.clientX, e.clientY);
        const over = el && el.closest('.mk-row');
        if (!over || over === dragRow) return;
        // 只在同一分组内拖动（同 sessionKey），避免跨组乱序
        const sk = sessionKeyOf(dragKey);
        if (sessionKeyOf(over.dataset.k) !== sk) return;
        body.querySelectorAll('.mk-row.mk-dragover').forEach(x => x.classList.remove('mk-dragover'));
        over.classList.add('mk-dragover');
        const rect = over.getBoundingClientRect();
        const before = e.clientY < rect.top + rect.height / 2;
        over.parentNode.insertBefore(dragRow, before ? over : over.nextSibling);
      });
      const finish = () => {
        if (!dragRow) return;
        dragRow.classList.remove('mk-dragging');
        body.querySelectorAll('.mk-row.mk-dragover').forEach(x => x.classList.remove('mk-dragover'));
        // 按 DOM 中 .mk-row 的 data-k 顺序重排 S.watch（保持非展示项在末尾）
        const order = [...body.querySelectorAll('.mk-row')].map(r => r.dataset.k).filter(Boolean);
        const rest = S.watch.filter(k => order.indexOf(k) < 0);
        S.watch = order.concat(rest);
        store.set('mm_watch2', S.watch);
        store.set('mm_watch_ordered', '1');   // v443：标记用户拖过，fixed 排序改按 S.watch
        dragRow = null; dragKey = null;
      };
      body.addEventListener('pointerup', finish);
      body.addEventListener('pointercancel', finish);
    })();

    $('#radarActive').onclick = (e) => {
      /* v497②【手动重查】跳过冷却,用当前最新快讯重调一次归因 */
      const rc = e.target.closest('[data-ai-recheck]');
      if (rc) {
        e.stopPropagation();
        var k = rc.dataset.aiRe, a = S.activeAlerts && S.activeAlerts[k];
        if (a) { a.aiChecked = false; a.aiPending = true; try { requestAnomalyAI(a, true); } catch (er) {} }
        return;
      }
      /* v100：「归因：新闻标题」/「新闻补获」的链接要先于卡片本身处理，
       * 否则会冒泡到 .ra 的 data-k，点开的是行情面板而不是新闻详情。 */
      const rel = e.target.closest('[data-news]');
      if (rel && rel.dataset.news) { openNews(rel.dataset.news); return; }
      const op = e.target.closest('[data-open]');
      if (op && op.dataset.open) {
        const nn = S.news.find(x => x.url === op.dataset.open);
        openLink(op.dataset.open, nn ? nn.title : (op.textContent || '').trim(),
          nn ? nn.src : '', nn ? nn.brief : '', false);
        return;
      }
      const go = e.target.closest('[data-k]');
      if (go) { openSheet(go.dataset.k); return; }
      const card = e.target.closest('.ra');
      if (card) openSheet(card.dataset.k);
    };
    /* 方块：轻点 → 直接打开该商品的行情详情（分时/K线）；长按 600ms → 倒查该品种最近消息 */
    let mxPress = null, mxHeld = false;
    const mxClear = () => { if (mxPress) { clearTimeout(mxPress.t); mxPress = null; } };
    $('#mxGrid').addEventListener('pointerdown', (e) => {
      const b = e.target.closest('.mx-cell');
      if (!b) return;
      mxHeld = false;
      mxClear();
      mxPress = {
        k: b.dataset.k,
        t: setTimeout(() => { mxHeld = true; mxPress = null; openKeyPanel(b.dataset.k); }, 600),
      };
      b.classList.add('pressing');
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => {
      $('#mxGrid').addEventListener(ev, (e) => {
        mxClear();
        const b = e.target.closest && e.target.closest('.mx-cell');
        if (b) b.classList.remove('pressing');
      });
    });
    $('#mxGrid').onclick = (e) => {
      const b = e.target.closest('.mx-cell');
      if (!b) return;
      if (mxHeld) { mxHeld = false; return; }   // 长按已经弹过消息面板
      // 直接打开对应商品的行情详情（分时/K线），而不是只跳到「行情」列表页。
      openSheet(b.dataset.k);
    };

    // 事件追踪页：卡片→详情、返回、相关标的→行情、相关报道→新闻详情
    $('#eventBack').onclick = () => { S.eventOpen = null; renderEvent(); };

    /* 详情页「再点一下就退出」——用户口径：「退出目前只能用右上角按钮，
     * 我觉得可以设置成再点一下页面就退出」。
     * 只认「轻点」：手指/鼠标按下到抬起位移不超过 12px、且期间页面没滚动、
     * 间隔在 1.5 秒内，才算一次退出点击。翻详情时的滑动、拖拽不会误退。 */
    const evBody = $('#eventBody');
    let evTap = null;
    evBody.addEventListener('pointerdown', (e) => {
      evTap = { x: e.clientX, y: e.clientY, top: w.scrollY || 0, ts: Date.now() };
    }, { passive: true });
    /* 标题栏的「编辑 / 完成」 */
    const editBtn = $('#eventEdit');
    if (editBtn) {
      editBtn.onclick = () => { S.evEdit = !S.evEdit; renderEvent(); };
    }

    evBody.onclick = (e) => {
      /* ---- v564 详情页「更新」按钮：触发云端单卡重写 ---- */
      const rf = e.target.closest('[data-evrefresh]');
      if (rf) { evManualRefresh(rf.dataset.evrefresh, rf); return; }
      /* ---- v565b 详情页底部「归档」按钮：两段确认 → dispatch card-archive.yml ---- */
      const ab = e.target.closest('[data-evarchive]');
      if (ab) { evManualArchive(ab.dataset.evarchive, ab); return; }
      /* ---- 编辑模式的操作（v61）---- */
      if (e.target.closest('[data-ev-edit]')) {
        S.evEdit = !S.evEdit;
        renderEvent();
        return;
      }
      if (e.target.closest('[data-ev-reset]')) {
        saveEvLayout({ hidden: [], order: [] });
        renderEvent();
        toast('已恢复默认顺序');
        return;
      }
      const op = e.target.closest('[data-ev-op]');
      if (op) {
        const wrap = op.closest('[data-ev-wrap]');
        const id = wrap && wrap.dataset.evWrap;
        if (!id) return;
        const L = evLayout();
        const all = w.EVENTS || [];
        // 以「当前可见顺序」为基础维护 order
        let cur = applyEvLayout(all).map(x => x.id);
        const i = cur.indexOf(id);
        const kind = op.dataset.evOp;
        if (kind === 'del') {
          L.hidden = (L.hidden || []).concat([id]);
          saveEvLayout(L);
          renderEvent();
          toast('已从列表移除，可在「编辑 → 恢复默认」放回来');
          return;
        }
        if (i < 0) return;
        const j = kind === 'up' ? i - 1 : i + 1;
        if (j < 0 || j >= cur.length) return;
        const tmp = cur[i]; cur[i] = cur[j]; cur[j] = tmp;
        L.order = cur;
        saveEvLayout(L);
        renderEvent();
        return;
      }
      /* 编辑模式下点卡片不进入详情，避免误触 */
      if (S.evEdit && e.target.closest('.ev-card')) return;

      const card = e.target.closest('.ev-card');
      if (card && card.dataset.evid) {
        S.eventOpen = card.dataset.evid;
        renderEvent();
        w.scrollTo(0, 0);
        return;
      }
      const ak = e.target.closest('.ev-asset');
      if (ak && ak.dataset.evk) { openSheet(ak.dataset.evk); return; }
      const nk = e.target.closest('.ev-news');
      if (nk && nk.dataset.evn) { openNews(nk.dataset.evn); return; }
      /* v439：最新进展里的新闻也可点开详情 */
      const tk = e.target.closest('.ev-tl-click');
      if (tk && tk.dataset.evn) { openNews(tk.dataset.evn); return; }
      // 详情页里点空白 / 正文 → 直接回列表
      if (S.eventOpen) {
        const moved = evTap ? Math.hypot(e.clientX - evTap.x, e.clientY - evTap.y) : 0;
        const scrolled = evTap ? Math.abs((w.scrollY || 0) - evTap.top) > 4 : false;
        const fresh = evTap ? Date.now() - evTap.ts < 1500 : true;
        if (moved <= 12 && !scrolled && fresh) {
          S.eventOpen = null;
          renderEvent();
          w.scrollTo(0, 0);
        }
      }
    };

    d.addEventListener('click', (e) => {
      // 任何「来源链接」都在页内小窗打开，不跳浏览器
      const op = e.target.closest('[data-open]');
      if (op && op.dataset.open && !e.target.closest('#newsSheet')) {
        const nn = S.news.find(x => x.url === op.dataset.open);
        openLink(op.dataset.open, nn ? nn.title : (e.target.textContent || '').trim(),
          (e.target.textContent || '').replace(/[↗\s]/g, '').trim(), nn ? nn.brief : '',
          op.dataset.ch === '1');
        return;
      }
      const chipEl = e.target.closest('.chip');
      if (chipEl && chipEl.dataset.k) { openSheet(chipEl.dataset.k); return; }
      const tk = e.target.closest('.tk');
      if (tk && tk.dataset.k) { openSheet(tk.dataset.k); return; }
      const rel = e.target.closest('.rel-n');
      if (rel) {
        /* 【需求 3】个股行情里的「关联快讯」要能点开看详情，
         * 跟第一个页面（快讯流）点开卡片是同一个小窗。
         *
         * 原来的行为是跳去 openSheet(f.k) —— 也就是跳到这条快讯关联的
         * 另一个品种的行情面板（用户点 A 股票的关联快讯，却跳到了 B 品种，
         * 根本看不到这条快讯说了什么，等于「点了没反应」）。
         * 现在直接开这条快讯自己的详情小窗。 */
        const n = S.news.find(x => x.id === rel.dataset.id);
        if (n) { openNews(n.id); return; }
      }
    });

    d.addEventListener('click', (e) => {
      if (e.target.id === 'demoAlarm' || e.target.id === 'radarTest') {
        radar.fire('BRENT', -1.82);
        beep(2);
        if (e.target.id === 'demoAlarm') {
          switchTab('radar');
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
        return;
      }
      const apBtn = e.target.closest('.sw[data-atype]');
      if (apBtn) {
        const t = apBtn.dataset.atype, k = apBtn.dataset.ap;
        const cur = alertPrefs(t);
        setAlertPref(t, k, !cur[k]);
        apBtn.classList.toggle('on', !cur[k]);
        return;
      }
      if (e.target.id === 'btnMockAnomaly') {
        try { switchTab('radar'); } catch (e) {}
        toast2('已模拟黄金急跌，观察异动看板归因状态与通知栏');
        setTimeout(() => { try {
          if (typeof w.__mockAnomalyExplain === 'function') w.__mockAnomalyExplain('黄金', 'down', -3.2);
          else toast2('模拟入口未就绪，请刷新页面后重试');
        } catch (er) { toast2('模拟失败：' + er); } }, 600);
        return;
      }
      /* v616：夜盘重新检测（两段确认） */
      /* v615：测试通知带分时缩略图（取不到图则走原 testNotify） */
      if (e.target.id === 'btnTestNotify') {
        if (store.get('mm_notif_chart', true)) {
          const _mk = S.own && S.own.find(k => _mkSpark.get(k));
          const _key = _mk || (S.own && S.own[0]) || 'NVDA';
          notifChartPng(_key).then(png => {
            if (!png) { /* 无图回落原路径 */ const np0 = w.NativePulse; if (np0 && np0.testNotify) { const pf0 = alertPrefs('s'); toast2(np0.testNotify(pf0.sound, pf0.vib) || '已发送测试通知'); } return; }
            const pf0 = alertPrefs('s');
            sysNotify('🔔 缩略图测试 · ' + _key, '通知展开后应看到分时图', 'mm-test-chart', 'price', png);
            toast2('已发送带图测试通知');
          }).catch(() => {});
          return;
        }
      }
      if (e.target.id === 'btnTestNotify') {
        const np = w.NativePulse;
        if (np && typeof np.testNotify === 'function') {
          try {
            const pf = alertPrefs('s');
            const why = np.testNotify(pf.sound, pf.vib);
            toast2(why || '已发送测试通知');
          }
          catch (err) { toast2('测试通知失败：' + err); }
        } else {
          sysNotify('🔔 测试通知', '这是一条测试：请检查声音与震动表现', 'mm-test-notify', 's');
          alertNotifyPerm();
          toast2('已在浏览器发送测试通知');
        }
        return;
      }
      if (e.target.id === 'btnTestDelayed') {
        const np = w.NativePulse;
        if (np && typeof np.scheduleTest === 'function') {
          try {
            const pf = alertPrefs('s');
            np.scheduleTest(5, pf.sound, pf.vib);
            toast2('已设定：5 秒后响，请立刻切到后台');
          } catch (err) { toast2('设定失败：' + err); }
        } else {
          /* 浏览器没有原生计时通道，只能前台验证；明确告知别误判成后台通过 */
          toast2('浏览器模式：5 秒后发（请保持页面在前台，切后台测请用 APP）');
          setTimeout(() => {
            sysNotify('⏱ 后台通知测试', '5 秒延时测试（浏览器前台）', 'mm-test-delay', 's');
            alertNotifyPerm();
          }, 5000);
        }
        return;
      }
      if (e.target.id === 'btnCrashLog') { renderCrashLogs(); return; }
      if (e.target.id === 'btnBattery') {
        const np = w.NativePulse;
        if (np && typeof np.openBattery === 'function') {
          try { np.openBattery(); } catch (err) { toast2('跳转失败，请到系统设置 → 电池手动设置'); }
        } else {
          toast2('仅手机 APP 支持此功能，请在 APP 内操作');
        }
        return;
      }
      if (e.target.id === 'fixCopy') {
        const label = '复制修复指令';
        const txt = fixPrompt();
        if (!txt) return;
        const done = () => { e.target.textContent = '已复制'; setTimeout(() => { e.target.textContent = label; }, 1600); };
        const fallback = () => {
          /* 非安全上下文 / 老 WebView 没有 clipboard API：塞进一个只读文本域让用户长按复制 */
          const ta = d.createElement('textarea');
          ta.value = txt;
          ta.style.cssText = 'position:fixed;left:-9999px;top:0';
          d.body.appendChild(ta);
          ta.select();
          try { d.execCommand('copy'); done(); } catch (err) { alert(txt); }
          setTimeout(() => ta.remove(), 300);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txt).then(done).catch(fallback);
        } else { fallback(); }
        return;
      }
      if (e.target.id === 'fixClear') {
        appConfirm('清空纠错记录',
          '将删除 <b>' + fixStore.list.length + '</b> 条纠错记录。改判本身仍然生效，但回传样本会没了。',
          '清空记录', (ok) => {
            if (!ok) return;
            fixStore.list = [];
            fixStore.map = {};
            store.set(FIX_KEY, []);
            S.news.forEach(n => { delete n.fixed; });
            renderSettings();
          });
        return;
      }
/* 【v706 主题确认弹窗】原生 confirm() 与 APP 深色 UI 不一致（用户 01:48 截图），
 * 改用与 aca-box 同族的居中卡片弹窗。cb(true)=确认 cb(false)=取消；支持回调式异步流程。 */
  function appConfirm(title, bodyHtml, okText, cb) {
    const mask = d.createElement('div');
    mask.className = 'cfm-mask';
    mask.innerHTML = '<div class="cfm-box">' +
      '<div class="cfm-h">' + esc(title) + '</div>' +
      '<div class="cfm-body">' + bodyHtml + '</div>' +
      '<div class="cfm-btns"><button class="cfm-cancel">取消</button>' +
      '<button class="cfm-ok">' + esc(okText || '确定') + '</button></div></div>';
    const close = () => mask.remove();
    mask.addEventListener('click', (e) => {
      if (e.target === mask || e.target.closest('.cfm-cancel')) { close(); cb(false); return; }
      if (e.target.closest('.cfm-ok')) { close(); cb(true); return; }
    });
    d.body.appendChild(mask);
  }
  w.appConfirm = appConfirm;

      if (e.target.id === 'resetAll') {
        /* 【2026-12-09 用户误点致数据丢失】两级确认 + 重置前自动快照：
         * ① confirm 明确告知将清掉哪些偏好、且不可撤销；
         * ② 重置前先把全部 mm_ 偏好写一份带时间戳的备份到 Download/MacroPulse/，
         *    即便误点也能从「从本地文件还原」一键找回。
         * 快照失败时不阻断，但会二次 confirm 让用户知晓风险。 */
        const RESET_KEYS = ['mm_sound', 'mm_modal', 'mm_toast', 'mm_vib', 'mm_thr', 'mm_watch2', 'mm_own',
          'mm_msort', 'mm_notif_chart', 'mm_seenS', 'mm_grade', 'mm_sessfirst', 'mm_mxmode', 'mm_theme'];
        appConfirm('清空本地偏好',
          '将删除：<b>行情自选、阈值、提醒开关、主题、已读标记</b>等 ' + RESET_KEYS.length + ' 项设置，且不可撤销。\n' +
          '确认后系统会先自动备份一份到 Download/MacroPulse/，误点后可在「本地备份」里还原。',
          '清空并重置', (ok) => {
            if (!ok) return;
            const doReset = () => { RESET_KEYS.forEach(k => localStorage.removeItem(k)); location.reload(); };
            /* 自动快照：复用 MPAccount 备份通道，时间戳后缀避免同日覆盖 */
            try {
              if (w.MPAccount && typeof w.MPAccount.localBackup === 'function') {
                const dt = new Date(), p2 = n => String(n).padStart(2, '0');
                const suffix = '-reset-' + p2(dt.getHours()) + p2(dt.getMinutes()) + p2(dt.getSeconds());
                const r = w.MPAccount.localBackup(suffix);
                if (r && r.failed) throw new Error('native save failed');
                doReset();
                return;
              }
            } catch (er) { /* 快照失败 → 走下方风险确认 */ }
            appConfirm('自动备份失败',
              '重置前的自动备份没有写入成功。<b>继续重置将无法找回当前设置</b>。仍要继续吗？',
              '仍要重置', (ok2) => { if (ok2) doReset(); });
          });
        return;
      }
      const thm = e.target.closest('[data-thm]');
      if (thm) {
        applyTheme(thm.dataset.thm);
        $$('[data-thm]').forEach(b => b.classList.toggle('on', b.dataset.thm === S.theme));
        return;
      }
      const mxm = e.target.closest('[data-mxm]');
      if (mxm) {
        S.mxMode = mxm.dataset.mxm;
        store.set('mm_mxmode', S.mxMode);
        $$('[data-mxm]').forEach(b => b.classList.toggle('on', b.dataset.mxm === S.mxMode));
        renderRadar(radar ? Object.values(radar.state) : [], radar);
        return;
      }
      const sw = e.target.closest('.sw');
      if (!sw) return;
      const map = { sound: 'sound', toast: 'toastOn', modal: 'modalOn', vib: 'vibrate', notify: 'notify', notifchart: 'notifChart' };
      const key = map[sw.dataset.sw];
      if (!key) return;
      S[key] = !S[key];
      const SK = { vib: 'mm_vib', notify: 'mm_notify', notifchart: 'mm_notif_chart' };
      store.set(SK[sw.dataset.sw] || ('mm_' + sw.dataset.sw), S[key]);
      sw.classList.toggle('on', S[key]);
      /* v194：声音/震动开关变化时同步原生（渠道/铃声/震动的即时开关） */
      if (sw.dataset.sw === 'sound' || sw.dataset.sw === 'vib') {
        try {
          const np = w.NativePulse;
          if (np && typeof np.setNotifyPrefs === 'function') np.setNotifyPrefs(S.sound, S.vibrate);
        } catch (e) {}
      }
    });

    /* v137：灵敏度滑杆已移除 —— 阈值完全由波动率库自适应决定，
     * 不再保留人工系数入口（旧版存过的 mm_thr 也不再读取）。 */

    /* v612：右上角「演」演示按钮已移除（用户口径：没什么用），demoPush 函数保留但无入口 */
    const tb = $('#btnTheme');
    if (tb) tb.onclick = () => applyTheme(S.theme === 'light' ? 'dark' : 'light');
    d.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (LINK.on) { closeLink(); return; }
        closeNews();
        /* v359：Esc 同样遵守「详情 → 搜索页」；非搜索来源才把 picker 一起关掉 */
        const backToPicker = S.sheetFrom === 'picker';
        closeSheet();
        $('#sModal').classList.remove('on');
        if (!backToPicker) $('#picker').classList.remove('on');
      }
    });
  }

  /* ---------------- 启动 ---------------- */
  function startClock() {
    const el = $('#clock');
    const tick = () => {
      const t = new Date();
      el.textContent = [t.getHours(), t.getMinutes(), t.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
      /* v287：这行原来只是页面时钟，用户会误当成「行情刚更新」。
       * 现在把真实数据时间写进 title，并在数据陈旧时标出来。 */
      const st = w.API && w.API.status;
      const at = st && st.lastOk ? st.lastOk : 0;
      if (!at) {
        el.title = '本机时钟 · 行情数据尚未成功刷新';
        el.classList.remove('clock-stale');
        return;
      }
      const ago = Math.max(0, Math.round((Date.now() - at) / 1000));
      const hhmm = new Date(at);
      const hms = [hhmm.getHours(), hhmm.getMinutes(), hhmm.getSeconds()]
        .map(n => String(n).padStart(2, '0')).join(':');
      const stale = ago > 180;
      el.title = '本机时钟（上行为当前时间）· 行情数据最后更新 ' + hms
        + (stale ? ' · 已 ' + Math.round(ago / 60) + ' 分钟未刷新，报价可能延迟' : ' · 数据 ' + ago + ' 秒前');
      el.classList.toggle('clock-stale', stale);
    };
    tick(); setInterval(tick, 1000);
  }

  function trackTopbarHeight() {
    const bar = $('.topbar');
    const mktBar = $('#mktBar');
    const apply = () => {
      d.documentElement.style.setProperty('--topH', bar.offsetHeight + 'px');
      /* v198：分类栏要吸在 .mkt-bar 下面，得知道 .mkt-bar 的实际高度 */
      if (mktBar) d.documentElement.style.setProperty('--mktBarH', mktBar.offsetHeight + 'px');
    };
    apply();
    if (w.ResizeObserver) {
      const ro = new ResizeObserver(apply);
      ro.observe(bar);
      if (mktBar) ro.observe(mktBar);
    } else {
      w.addEventListener('resize', apply);
    }
  }

  /* ---------------- 底部菜单栏夹紧 ----------------
   *
   * 用户反馈：「最下面那一行菜单栏，下滑的时候会被隐藏掉」。
   *
   * 根因不是 z-index，而是移动端的视口高度差：
   *   position:fixed; bottom:0 是相对 **layout viewport** 定位的，
   *   而 Android WebView / 手机浏览器在地址栏收放、状态栏变化、软键盘弹出时，
   *   visualViewport 会比 layout viewport 矮一截（甚至错位 offsetTop）。
   *   菜单栏于是被顶到「可见区域下方」——看着就是滑一下整个底栏不见了。
   *
   * 修法：用 visualViewport 算出视觉视口底部和布局视口底部的差，
   *   把底栏整体上移同样的距离，任何视口变化都重新夹一次。
   *   顺手保证 .main 的底部留白 ≥ 底栏高度，最后一条内容不会被盖住。 */
  let pinTick = 0;
  function pinTabbar(force) {
    const bar = $('#tabs');
    if (!bar) return;
    // 万一被某个带 transform 的祖先「劫持」了定位上下文，直接挪回 body
    if (bar.parentNode && bar.parentNode !== d.body) {
      try { d.body.appendChild(bar); } catch (e) {}
    }
    const vv = w.visualViewport;
    let bottom = 0;
    if (vv && vv.height) {
      bottom = Math.max(0, (w.innerHeight - vv.height - (vv.offsetTop || 0)));
    }
    const newBottom = bottom > 0.5 ? bottom + 'px' : '0px';
    const h = bar.getBoundingClientRect().height || 46;
    const newPad = (h + 30) + 'px';
    /* v785 P1-5：先读后写，bottom/paddingBottom 均未变就不重写，仅 force（resize/
     * orientationchange）强制刷新——消除滚动/点击每帧 getBoundingClientRect 强制重排。 */
    const main = d.querySelector('.main');
    if (!force && bar.style.bottom === newBottom && main && main.style.paddingBottom === newPad) return;
    bar.style.bottom = newBottom;
    if (main) main.style.paddingBottom = newPad;
  }
  function startPinTabbar() {
    pinTabbar(true);
    [120, 400, 1200].forEach(t => setTimeout(() => pinTabbar(), t));
    if (w.visualViewport) {
      w.visualViewport.addEventListener('resize', () => pinTabbar(true));
      w.visualViewport.addEventListener('scroll', pinTabbar);
    }
    w.addEventListener('resize', () => pinTabbar(true));
    w.addEventListener('orientationchange', () => setTimeout(() => pinTabbar(true), 350));
    // 滚动时也夹一次：WebView 里地址栏收起/展开只触发 scroll 不触发 resize
    w.addEventListener('scroll', () => {
      if (pinTick) return;
      pinTick = 1;
      (w.requestAnimationFrame || setTimeout)(() => { pinTick = 0; pinTabbar(); });
    }, { passive: true });
    /* v785 P1-5：移除全局 document.click 的 pinTabbar 绑定（每次点击都触发一次
     * getBoundingClientRect + 可能的重写，是点击路径的隐性重排源）。 */
  }

  function startSrcPill() {
    const el = $('#srcStatus');
    const tick = () => {
      const st = w.API.status;
      const ok = st.em === 'ok' || st.binance === 'ok';
      const bad = st.em === 'fail' && st.binance === 'fail';
      /* v284：批量报价在线、但历史接口（分时/K线）挂了 —— 这是 11-12 那次
       * 「顶部报价是真的、点进分时全是假的」的真实状态，以前顶栏只会显示「在线」。 */
      const hisBad = st.emHis === 'fail';
      const short = bad ? '离线' : ok ? (hisBad ? '分时异常' : '在线') : '连接中';
      const lbl = bad ? '数据离线' : ok ? (hisBad ? '报价在线 · 分时异常' : '数据在线') : '连接中';
      // 快讯维度：显示「N/M 源在线」，一眼看出有没有源没抓到
      const det = srcDetailList();
      const okN = det.filter(x => x.ok).length;
      let flashTxt = '', flashTip = '';
      if (det.length) {
        flashTxt = `快讯 ${okN}/${det.length}`;
        flashTip = '\n' + det.map(d => (d.ok ? '✓ ' : '✕ ') + d.name
          + (d.ok ? `：${d.count} 条（${d.via || '直连'}）` : `：${d.err || '不可用'}`)).join('\n');
      } else if (S.flashState === 'live') {
        flashTxt = '快讯实时';
      }
      const fs = flashTxt ? ' · ' + flashTxt : '';
      const fss = flashTxt ? '·' + flashTxt : '';
      // v431：LLM 提纯通道（事件卡演进实际命中的模型），一眼核对是否免费通道
      const llmDown = /local-rule|规则|all-llm-failed/.test(S.llmChannel || '');
      const llmTxt = S.llmChannel ? ' · AI:<span style="color:' + (llmDown ? '#ff6b6b' : 'inherit') + '">' + S.llmChannel + '</span>' : '';
      el.title = '快讯逐源状态' + flashTip
        + (S.llmChannel ? '\n事件卡提纯通道：' + S.llmChannel : '');
      // 窄屏只留短标签，避免顶栏被挤成两行
      el.innerHTML = `<span class="sp-l">${lbl}${fs}${llmTxt}</span>`
        + `<span class="sp-s">${short}${fss}</span>`;
      el.className = 'src-pill ' + (bad ? 'bad' : ok || S.flashState === 'live' ? 'ok' : '');
    };
    tick(); setInterval(tick, 4000);
  }

  function buildNews() {
    // 信息流不从任何硬编码种子起手 —— 只有真实抓取到的快讯才会进入 S.news。
    // 抓不到就是空列表，让用户看到「没有快讯」，而不是用编造的新闻填空。
    //
    // 唯一例外是**本地缓存**：那是上一次真实抓取并已富化的条目（见 pool.js），
    // 打开就渲染，用户不必盯着空屏等第一批网络数据。
    S.news = [];
    try { hydrateFromPool(); } catch (e) { /* 单条已保护；不清空，保住已灌入的部分 */ }
  }

  function showSoftSBanner() {
    if (S.bannerDismissed) return;
    const bar = $('#alarmBanner');
    if (bar.classList.contains('soft')) return;   // 软横幅已经挂着，别重复渲染
    /* 【防重播】用户反馈：「关掉 app 再打开，S 级预警又跑出来」。
     *
     * 根因（两处，缺一不可）：
     *   ① showSoftSBanner() 在**首次轮询**时调用，而 S.news 此刻
     *      已经由 hydrateFromPool() 灌入了本地缓存里的历史条目 ——
     *      每次冷启动都会把那条**旧 S 级快讯**重新挂到顶部。
     *   ② pollFlash 合并同 id 条目时用新拉的 norm 覆盖整个对象，
     *      把 fromCache 标记冲掉了 —— 于是旧条目被当成「本轮新抓到」。
     *
     * 修法：只有「本会话真实抓到、且此前从未出现过」的 S 级才配顶横幅。
     *   · fromCache === true → 这条在之前的会话里就出现过（它在缓存池里），
     *     按用户口径「出现过预警就不再出现」，不再顶。
     *   · seen 表（mm_s_seen_v1）再兜一层：同一条 id 只提醒一次。
     */
    const sItems = S.news.filter(n => n.level === 'S' && n.live === true && !n.fromCache);
    if (!sItems.length) return;
    const unseen = sItems.filter(n => !sLevelSeen(n.id));
    if (!unseen.length) return;
    const top = unseen[0];
    if (bar.classList.contains('on')) {
      /* 顶部被**硬横幅**（行情异动）占着 —— 硬预警优先级更高。
       * 这条 S 级先不标记，等硬横幅退下后由 flushSoftBanner() 补挂，
       * 否则就会「永远不出现」（既没展示、又被 seen 表记上）。 */
      S.pendingSoftS = top.id;
      return;
    }
    S.pendingSoftS = '';
    bar.className = 'alarm on soft';
    bar.dataset.k = '';        // 软横幅不占任何品种的 key（否则会被误判成「这条已在屏」）
    bar.innerHTML = `<div class="al-ic">S</div>
      <div class="al-tx"><b>最新 S 级：${esc(top.title)}</b>
      <span>${esc(top.cat)} · ${hhmm(top.ts)} · 点此查看关联标的</span></div>
      <button class="al-x">✕</button>`;
    markAllSSeen([top]);
    bar.onclick = (e) => {
      if (e.target.classList.contains('al-x')) {
        bar.className = 'alarm';
        S.bannerDismissed = true;
        return;
      }
      const f = (top.cn && top.cn[0]) || (top.direct && top.direct[0]);
      if (f) openSheet(f.k);
    };
  }

  /** 硬横幅退下后，把被挡住的 S 级补挂上去 */
  function flushSoftBanner() {
    if (!S.pendingSoftS) return;
    const bar = $('#alarmBanner');
    if (bar.classList.contains('on')) return;
    const hit = S.news.find(n => n.level === 'S' && n.live === true && !n.fromCache
      && String(n.id) === String(S.pendingSoftS));
    if (!hit) { S.pendingSoftS = ''; return; }
    S.pendingSoftS = '';
    showSoftSBanner();
  }

  /* ---------------- S 级快讯「已展示过」记忆 ----------------
   * 落盘，跨重启生效。同一条 S 级快讯只提醒一次；
   * 新到的 S 级不在记录里，照常提醒。 */
  function sSeenStore() { return 'mm_s_seen_v1'; }
  function sSeenList() {
    try {
      const raw = localStorage.getItem(sSeenStore());
      const a = raw ? JSON.parse(raw) : [];
      return Array.isArray(a) ? a : [];
    } catch (e) { return []; }
  }
  function sLevelSeen(id) {
    if (!id) return false;
    return sSeenList().indexOf(String(id)) >= 0;
  }
  /** 把这批 S 级快讯全部标记为「已展示」，只保留最近 60 条 */
  function markAllSSeen(items) {
    try {
      const a = sSeenList();
      items.forEach(n => { if (n.id && a.indexOf(String(n.id)) < 0) a.push(String(n.id)); });
      localStorage.setItem(sSeenStore(), JSON.stringify(a.slice(-60)));
    } catch (e) { /* 静默降级 */ }
  }

  /* 版本戳只认一个来源：sw.js 里的缓存版本号。
   * 之前 index.html 手写死 "v18"，代码早升到 v23，用户点开一看还是 v18，
   * 完全没法判断自己装的是不是新包 —— 这种「凭记忆同步两处」的约定一定会漂。
   * 现在 index.html 的字面量由 tools/bump_version.py 统一写，页面再读 sw.js 校验；
   * 两边对不上（说明走到了旧缓存）就清一次 CacheStorage 重载，自己爬出新版。 */
  /* v415【免手动清缓存】带版本 buster 的强制重载：换一个新 URL 击穿
   * WebView 的 HTTP 缓存（APP 壳 LOAD_DEFAULT 那层 SW 清不到）。
   * buster 用版本号：同版本只换一次，配合 sessionStorage 防死循环。 */
  function hardReloadWithBuster(ver) {
    try {
      const u = new URL(location.href);
      u.searchParams.set('_hv', ver || ('r' + Date.now()));
      location.replace(u.toString());
    } catch (e) {
      try { location.reload(true); } catch (e2) {}
    }
  }

  function syncVerPill() {
    const el = $('#verPill');
    if (!el || !w.fetch) return;
    /* v61：除了启动时查一次，回到前台 / 重新聚焦也要查（下面 checkUpd 会调）。
     * 手机上的 PWA 从后台恢复时不会触发导航，SW 也就不会去检查更新 ——
     * 用户看到的一直是几天前的旧包（截图版本戳 v148、线上早已 v153）。
     * 30 秒节流，避免频繁切前后台时反复请求。 */
    const now = Date.now();
    if (syncVerPill._t && now - syncVerPill._t < 30000) return;
    syncVerPill._t = now;
    const local = (el.textContent || '').trim();
    fetch('sw.js', { cache: 'no-store' })
      .then(r => (r.ok ? r.text() : ''))
      .then(t => {
        const m = /macro-pulse-(v\d+)/.exec(t || '');
        if (!m) return;
        const remote = m[1];
        // 页面是旧缓存、sw.js 已经是新版本：清缓存重载一次（sessionStorage 防死循环）。
        // v315：本地是「…」这类占位符时不触发重载，只直接写入远端版本；
        // 占位符本身不代表旧缓存，把它当版本号会造成无意义刷新。
        const isVer = /^v\d+$/.test(local);
        if (isVer && local !== remote) {
          let done = false;
          try { done = sessionStorage.getItem('mm_ver_fix') === remote; } catch (e) {}
          if (!done) {
            try { sessionStorage.setItem('mm_ver_fix', remote); } catch (e) {}
            /* v415【免手动清缓存】原来只清 SW 的 CacheStorage 再 location.reload()，
             * 但 APK WebView 还有一层独立的 HTTP 缓存（LOAD_DEFAULT）清不到 ——
             * 偶尔 reload 回来的还是缓存里的旧 index.html，用户只能去系统应用详情
             * 点「清除缓存」（点「清除数据」又会把自选全清掉）。
             * 修法：清 SW 缓存 + 给 URL 加版本 buster（_hv=vNNN）换一个全新 URL，
             * WebView 对没见过的新 URL 必然走网络，三层缓存一起击穿。
             * buster 用版本号而非时间戳：同一版本只 replace 一次，配合 sessionStorage
             * 防死循环；版本再变时 buster 又不同，能再次触发。 */
            const hardReload = () => hardReloadWithBuster(remote);
            if (w.caches && caches.keys) {
              caches.keys()
                .then(ks => Promise.all(ks.map(k => caches.delete(k))))
                .then(hardReload)
                .catch(() => { hardReload(); el.textContent = remote; });
              return;
            }
            hardReload();
            return;
          }
        }
        el.textContent = remote;
      })
      .catch(() => {});
  }

  /* v431→v432：读事件卡每日演进产物——既提取 LLM 通道供顶栏显示，
   * 也把 LLM 重写的 summary/status/progress_line merge 进 w.EVENTS，让演进真正上屏。
   * 还处理自动建卡（新增卡）、双轨归档（archived/dormant 标记下沉）。失败静默。 */
  /* v448：新事件卡提醒改为「铃铛+红点」——LLM 聚合出新卡不再自动弹窗，
   * 只入队并存 localStorage（刷新/误关都不丢），底部事件菜单显示红点数字；
   * 用户切到事件页点🔔才弹出确认框，逐个处理（加入 / 7天/30天/永远不再提醒）。 */
  const PENDING_KEY = 'mm_pending_cards';
  function getPendingCards() {
    try { const r = store.get(PENDING_KEY, []); return Array.isArray(r) ? r : (typeof r === 'string' ? JSON.parse(r) : []); }
    catch (e) { return []; }
  }
  function savePendingCards(list) { store.set(PENDING_KEY, list); updatePendingBadges(list.length); }
  function updatePendingBadges(n) {
    const dot = document.getElementById('eventTabDot'), bell = document.getElementById('eventBell'), bellN = document.getElementById('eventBellN');
    if (dot) { dot.textContent = n > 99 ? '99+' : String(n); dot.hidden = n <= 0; }
    if (bell) bell.hidden = n <= 0;
    if (bellN) bellN.textContent = n > 99 ? '99+' : String(n);
  }
  /* v538【末位淘汰APP确认】GHA 标记 _archive_candidate 的卡，由用户勾选确认归档。 */
  const ARCHIVE_KEY = 'mm_archive_candidates';
  function askArchiveConfirm(cands) {
    const mask = document.getElementById('archiveAsk');
    if (!mask || !cands || !cands.length) return;
    mask.hidden = false;
    const list = document.getElementById('acaArList');
    if (list) {
      list.innerHTML = cands.map(x =>
        '<label class="aca-ar-item"><input type="checkbox" value="' + esc(x.cid) + '">' +
        '<span>' + esc(x.title || x.cid) + '</span></label>').join('');
      /* v538b：勾选高亮走 class（:has() 在旧 WebView 不支持，双保险） */
      Array.from(list.querySelectorAll('input[type=checkbox]')).forEach(cb => {
        cb.addEventListener('change', () => {
          const lab = cb.closest('.aca-ar-item');
          if (lab) lab.classList.toggle('on', cb.checked);
        });
      });
    }
    const yes = document.getElementById('acaArYes'), later = document.getElementById('acaArLater');
    const cleanup = () => { mask.hidden = true; if (yes) yes.onclick = null; if (later) later.onclick = null; };
    if (yes) yes.onclick = () => {
      const picked = Array.from((list || {}).querySelectorAll ? list.querySelectorAll('input:checked') : [])
        .map(x => x.value);
      if (picked.length) {
        try {
          fetch('https://macropulse-api.pages.dev/__card-archive-confirm', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ items: picked.map(cid => ({ cid,
              title: (cands.find(c => c.cid === cid) || {}).title || '', ts: Date.now() })) })
          }).catch(() => {});
        } catch (e) {}
      }
      cleanup();
    };
    if (later) later.onclick = cleanup;
  }
  function queueAutoCardConfirm(items) {
    const pending = getPendingCards();
    let added = 0;
    items.forEach(it => {
      if (pending.some(p => p.cid === it.cid) || (w.EVENTS || []).some(ev => ev.id === it.cid)) return;
      pending.push(it); added++;
    });
    if (added) savePendingCards(pending);   // 只入队+亮红点，绝不自动弹窗
  }
  // 点铃铛才打开确认框，逐个处理队列
  function nextAutoCardAsk() {
    const mask = document.getElementById('autoCardAsk');
    if (!mask) return;
    const pending = getPendingCards();
    if (!pending.length) { mask.hidden = true; updatePendingBadges(0); return; }
    mask.hidden = false;
    const item = pending[0];
    const c = item.c, cid = item.cid;
    /* 【v671】type='revive' 表示「归档卡命中新进展，等用户确认是否复活」，
     * 与新建卡共用本弹窗；文案与按钮按类型切换，确认后走 action=revive。 */
    const isRevive = item.type === 'revive';
    const nm = document.getElementById('acaName'), s = document.getElementById('acaSum'), ic = document.getElementById('acaIcon');
    const hd = document.querySelector('#autoCardAsk .aca-h');
    if (hd) hd.textContent = isRevive ? '归档卡出现新进展 · 确认复活' : '发现新事件 · 确认加入';
    if (nm) nm.value = (c.proposed_name || c.title || '新事件').slice(0, 16);
    if (s) s.textContent = c.proposed_desc || c.summary || 'LLM 聚合到一组新快讯，建议建卡跟踪。';
    if (ic) ic.textContent = c.icon || (isRevive ? '♻️' : '📌');
    try {
      const nl = document.querySelector('#autoCardAsk .aca-namelabel');
      if (nl) nl.style.display = isRevive ? 'none' : '';
      if (nm) nm.style.display = isRevive ? 'none' : '';
      const tipEl = document.getElementById('acaTip');
      if (tipEl) tipEl.textContent = isRevive
        ? '该卡此前已归档。检测到同主题出现新快讯，确认后将解除归档并按常规节奏更新；暂不复活则继续归档。'
        : '确认后将在下一班次由 Gemini 撰写完整内容。名称可改。';
    } catch (e) {}
    /* v538：展示预整理详情——Polymarket链接 + 关联新闻 + 关注看点 */
    const detail = document.getElementById('acaDetail');
    if (detail) {
      const parts = [];
      if (c.poly_url) parts.push('<a href="' + esc(c.poly_url) + '" target="_blank" rel="noopener">🔗 Polymarket 盘口</a>');
      if (c.polymarket && c.polymarket.volume) parts.push('24h成交额 <b>$' + Number(c.polymarket.volume).toLocaleString() + '</b>');
      if (c.scope && c.scope.stage_focus && c.scope.stage_focus.length) parts.push('看点：' + esc(c.scope.stage_focus.slice(0,3).join(' / ')));
      if (c.related_news && c.related_news.length) parts.push('<span class="aca-nws">关联新闻：' + c.related_news.map(n => '<i>· ' + esc(String(n).slice(0,50)) + '</i>').join('') + '</span>');
      detail.innerHTML = parts.join(' · ');
      detail.hidden = !parts.length;
    }
    const yes = document.getElementById('acaYes'), no = document.getElementById('acaToggle');
    const later = document.getElementById('acaLater'), opts = document.getElementById('acaRejectOpts');
    if (opts) opts.hidden = true;
    if (yes) yes.textContent = isRevive ? '确认复活' : '确认加入';
    if (no) no.textContent = isRevive ? '暂不复活' : '不加入';
    const cleanup = () => {
      if (yes) yes.onclick = null; if (no) { no.onclick = null; no.textContent = '不加入'; }
      if (later) later.onclick = null; if (opts) opts.hidden = true;
    };
    const popAndNext = () => {
      const rest = getPendingCards().filter(p => p.cid !== cid);
      savePendingCards(rest);
      cleanup();
      nextAutoCardAsk();
    };
    if (yes) yes.onclick = () => {
      if (isRevive) {
        /* 【v671】确认复活：走 card-archive.yml 的 action=revive（解归档 + 写 pinned_active） */
        yes.disabled = true;
        if (yes) yes.textContent = '复活中…';
        fetch('https://macropulse-api.pages.dev/__card-archive', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ card: cid, action: 'revive' })
        }).then(r => r.json()).then(dd => {
          if (!dd || !dd.ok) {
            toast2('复活失败 ' + ((dd && (dd.err || dd.status)) || ''));
          } else {
            toast2('已确认复活，约 1 分钟生效');
            try { loadLlmChannel && loadLlmChannel(); } catch (e) {}
          }
          yes.disabled = false;
          popAndNext();
        }).catch(() => { yes.disabled = false; toast2('网络异常，稍后重试'); });
        return;
      }
      /* v538：用户在APP改的名——本地卡片立即用改后的名，并回传GHA供下班Gemini写内容用 */
      const newName = (document.getElementById('acaName') || {}).value;
      const finalEv = item.ev;
      if (finalEv && newName && newName.trim()) finalEv.title = newName.trim().slice(0, 16);
      if (!(w.EVENTS || []).some(ev => ev.id === cid)) w.EVENTS.push(finalEv);
      /* v570【审批通过持久化】写 mm_approved_cards：否则下次 applyCardData 又会把
       * 这张卡当未审批从 EVENTS 剔除（11-24 审批绕过修复的配套）。 */
      try {
        const ap = store.get('mm_approved_cards', []);
        const al = Array.isArray(ap) ? ap : [];
        if (al.indexOf(cid) < 0) { al.push(cid); store.set('mm_approved_cards', al); }
      } catch (e) {}
      /* v526【Phase3·确认回执】点「加入」才回传 GHA：未确认前 GHA 绝不调 Gemini。
       * v538：回执带 name（用户改名）。POST CF /__card-confirm，失败静默。 */
      try {
        fetch('https://macropulse-api.pages.dev/__card-confirm', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ items: [{ cid: cid, title: item.c && item.c.title || '',
            name: (newName || '').trim().slice(0, 16), source: 'polyradar', ts: Date.now() }] })
        }).catch(() => {});
      } catch (e) {}
      try { renderEvent && renderEvent(); } catch (e) {}
      popAndNext();
    };
    // 稍后再说：直接关弹窗，队列保留（红点仍在，可从铃铛复现）
    if (later) later.onclick = () => { mask.hidden = true; cleanup(); };
    // 两步拒绝：第一次展开时限选项；第二次按选中的时限写入精确事件黑名单
    let rejectArmed = false;
    if (no && isRevive) no.onclick = () => { popAndNext(); };
    if (no && !isRevive) no.onclick = () => {
      if (!rejectArmed) {
        rejectArmed = true;
        if (opts) opts.hidden = false;
        no.textContent = '确认拒绝';
        return;
      }
      let term = '30';
      const sel = document.querySelector('input[name=acaTerm]:checked');
      if (sel) term = sel.value;
      let rejected = [];
      try { const r0 = store.get('mm_card_rejected', []); rejected = Array.isArray(r0) ? r0 : (typeof r0 === 'string' ? JSON.parse(r0) : []); } catch (e) { rejected = []; }
      // 精确事件：只按 card id 拒绝，绝不按标题前缀（避免误杀俄乌/美伊等不同事件）
      rejected = rejected.filter(x => !(x && x.cid === cid));
      rejected.push({ cid: cid, title: String(c.title || ''),
        until: term === 'forever' ? 0 : Date.now() + parseInt(term, 10) * 86400000 });
      store.set('mm_card_rejected', rejected);   // store 内部已 JSON.stringify，勿重复
      popAndNext();
    };
  }
  // 铃铛点击 → 打开待确认队列；切到事件页时初始化角标
  const bellBtn = document.getElementById('eventBell');
  if (bellBtn) bellBtn.onclick = () => nextAutoCardAsk();
  updatePendingBadges(getPendingCards().length);

  /* v456【卡片自动同步·复用赚钱效应多源竞速+追新】
   * 旧版串行 tryNext 且本地优先 → 本地旧产物(发版时的)抢先成功就 return，
   * 永远挡住 CDN 上 GHA 每天更新的新产物 → 卡片显示十几个小时前。
   * 新版：远端为主并发竞速，按 generated 新鲜度选最新；本地只做全挂兜底；
   * 发现更新才 merge+重绘（幂等），配合 boot 里 10min 定时自动追新。 */
  let __cardLoadedAt = '';   // 已加载产物 generated，追新判据
  const CARD_URLS = [
    'https://cdn.jsdelivr.net/gh/chrisliu1116-y/macropulse-news@main/data/events_daily.json',
    'https://raw.githubusercontent.com/chrisliu1116-y/macropulse-news/main/data/events_daily.json',
    'data/events_daily.json'
  ];
  function loadLlmChannel() {
    const tag = Date.now();
    /* 全源并发，按 generated 选最新——不能用 Promise.any（第一个成功可能
     * 是 jsdelivr 旧缓存），必须比新鲜度。追新幂等由 applyCardData 保证。 */
    Promise.allSettled(CARD_URLS.map(u => fetch(u + '?t=' + tag, { cache: 'no-store' })
      .then(r => r.ok ? r.json() : Promise.reject())
      .then(d => { if (!d || !d.cards) throw new Error('no cards'); return d; })))
      .then(results => {
        let best = null;
        results.forEach(r => {
          if (r.status !== 'fulfilled') return;
          const gen = String(r.value.generated || '');
          if (!best || gen > String(best.generated || '')) best = r.value;
        });
        if (best) applyCardData(best);
      })
      .catch(() => { /* 全挂：保留现有卡，不影响展示 */ });
  }
  /* v564【单卡手动更新】详情页「更新」按钮 → CF /__card-refresh（worker 用
   * secret token dispatch GHA evolve-events.yml inputs.card）→ GHA 云端跑单卡
   * LLM 重写并 commit → 这里每 15s 调 loadLlmChannel()（三源竞速+幂等落地），
   * generated 变化即重绘详情。全程前端零凭据；worker 侧每卡 5 分钟冷却。 */
  function evManualRefresh(cid, btn) {
    if (!cid || !btn || btn.dataset.busy) return;
    btn.dataset.busy = '1';
    const old = btn.innerHTML;
    const finish = (msg) => { btn.innerHTML = old; delete btn.dataset.busy; if (msg) toast(msg); };
    btn.innerHTML = '<i class="ev-rf-ic is-busy">⟳</i><span>触发中…</span>';
    fetch('https://macropulse-api.pages.dev/__card-refresh', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ card: cid })
    }).then(r => r.json()).then(d => {
      if (!d.ok) {
        finish(d.err === 'cooldown'
          ? '刚更新过，约 ' + Math.ceil((d.retry_after || 300) / 60) + ' 分钟后可再触发'
          : '触发失败 ' + (d.err || d.status || ''));
        return;
      }
      btn.innerHTML = '<i class="ev-rf-ic is-busy">⟳</i><span>云端更新中…</span>';
      toast('已触发云端单卡更新，约 1-3 分钟');
      const gen0 = __cardLoadedAt;
      const t0 = Date.now();
      const up0 = ((w.EVENTS || []).find(x => x.id === cid) || {}).updated || '';
      const timer = setInterval(() => {
        loadLlmChannel();                     /* 幂等：generated 更新才落地 */
        if (__cardLoadedAt === gen0) {        /* 云端产物未刷新：继续等 */
          if (Date.now() - t0 > 6 * 60e3) {
            clearInterval(timer);
            finish('云端更新超时，稍后会自动同步');
          }
          return;
        }
        clearInterval(timer);
        _evLastCheck = Date.now();
        const st = (w.EVENTS || []).find(x => x.id === cid);
        const up1 = (st && st.updated) || '';
        /* v565：以该卡自身 updated 是否前进为准。顶层 generated 变只代表整批产物
         * 刷新了，不代表这张卡真的重写成功（LLM 全 429 时会保留旧文案）。 */
        if (up1 && up0 && up1 === up0) {
          finish('本轮未产出新内容，已保留原文');
        } else {
          finish('已更新' + (st && st.status ? '：' + st.status : ''));
        }
        renderEvent();
      }, 15000);
    }).catch(e => finish('网络异常 ' + (e && e.message || '')));
  }

  /* v565b【单卡手动归档】详情页底部「归档」按钮 → CF /__card-archive
   * （worker dispatch card-archive.yml，无 LLM 几秒提交）→ 每 15s 轮询该卡
   * archived 状态，落地后重绘（卡进折叠区、按钮消失）。
   * 归档是终态操作，用两段确认防误触：首点变「确认归档？」，5 秒内再点才执行。 */
  function evManualArchive(cid, btn) {
    if (!cid || !btn || btn.dataset.busy) return;
    const old = btn.innerHTML;
    const finish = (msg) => { btn.innerHTML = old; delete btn.dataset.busy; btn.classList.remove('is-confirm'); if (msg) toast(msg); };
    if (!btn.dataset.confirming) {          /* 第一段：进入确认态 */
      btn.dataset.confirming = '1';
      btn.classList.add('is-confirm');
      btn.innerHTML = '<i class="ev-rf-ic">!</i><span>确认归档？再点一次</span>';
      btn._confirmTimer = setTimeout(() => {  /* 5 秒不点自动还原 */
        delete btn.dataset.confirming;
        btn.classList.remove('is-confirm');
        btn.innerHTML = old;
      }, 5000);
      return;
    }
    clearTimeout(btn._confirmTimer);
    delete btn.dataset.confirming;
    btn.dataset.busy = '1';
    btn.innerHTML = '<i class="ev-rf-ic is-busy">⟳</i><span>归档中…</span>';
    fetch('https://macropulse-api.pages.dev/__card-archive', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ card: cid })
    }).then(r => r.json()).then(d => {
      if (!d.ok) {
        finish(d.err === 'cooldown'
          ? '刚操作过，' + Math.ceil((d.retry_after || 60)) + ' 秒后可再触发'
          : '归档失败 ' + (d.err || d.status || ''));
        return;
      }
      toast('已触发云端归档，约 1 分钟');
      const t0 = Date.now();
      const timer = setInterval(() => {
        loadLlmChannel();                   /* 幂等：云端 archived=true 落地才重绘 */
        const st = (w.EVENTS || []).find(x => x.id === cid);
        if (st && (st._archived || st.archived)) {
          clearInterval(timer);
          finish('已归档：此卡不再随每日班次更新');
          renderEvent();
        } else if (Date.now() - t0 > 5 * 60e3) {
          clearInterval(timer);
          finish('归档指令已提交，状态稍后自动同步');
        }
      }, 15000);
    }).catch(e => finish('网络异常 ' + (e && e.message || '')));
  }

  /* v661【指标方案数据驱动】events_daily.json 的 metrics_plan.items → events.js 的 metrics 结构。
   * 颜色优先沿用 events.js 同名指标（换方案后视觉一致），没有就用类型默认色。
   * 前端渲染层（pred/asset/fact/countdown/since）零改动。 */
  function planToMetrics(items, fallback) {
    const DEF = { pred: '#8ce99a', asset: '#63e6be', fact: '#91a7ff', countdown: '#ffd43b', since: '#b197fc' };
    const colOf = (name) => {
      const f = (fallback || []).find(x => x && x.name === name);
      return (f && f.color) || null;
    };
    const out = [];
    /* 【v672 指标顺序 · 2026-12-08 用户拍板】实时行情最前 → 预测市场次之 →
     * 静态事实 → 倒计时/计时；官方置顶项（pinned=true，如 FOMC 倒计时）恒第一。
     * 事故：huang 的 Polymarket 离职概率被两条静态事实挤到最末，用户要求修正并固化规则。 */
    const RANK = { asset: 0, pred: 1, fact: 2, countdown: 3, since: 4 };
    (items || []).forEach(it => {
      if (!it || !it.name) return;
      const c = colOf(it.name) || DEF[it.type] || '#91a7ff';
      const note = String(it.note || '');
      /* 【v674】存量方案无 pinned 标记（v672 才写入）→ 按已知官方置顶项名称兜底，
       * 否则「距下次FOMC决策」被当普通 countdown 排到末尾（用户 12-09 截图实测）。 */
      const PINNED_NAMES = ['距下次FOMC决策'];
      const base = { _type: it.type, _pinned: !!it.pinned || PINNED_NAMES.indexOf(it.name) >= 0 };
      if (it.type === 'pred' && it.pred) {
        out.push(Object.assign({ name: it.name, unit: '%', note: note, color: c, pred: it.pred }, base));
      } else if (it.type === 'asset' && it.asset) {
        out.push(Object.assign({ name: it.name, note: note, color: c, asset: it.asset }, base));
      } else if (it.type === 'fact') {
        const m = Object.assign({ name: it.name, value: it.value, unit: it.unit || '', note: note, color: c,
                    asof: it.asof || '', ttl_days: it.ttl_days || 14 }, base);
        if (it.max != null) m.max = it.max;
        out.push(m);
      } else if (it.type === 'countdown' && it.dates) {
        out.push(Object.assign({ name: it.name, value: 0, unit: '天', note: note, color: c,
                   auto: { type: 'daysUntil', date: it.dates, note: note } }, base));
      } else if (it.type === 'since' && it.date) {
        out.push(Object.assign({ name: it.name, value: 0, unit: '天', note: note, color: c, max: it.max || 60,
                   auto: { type: 'daysSince', date: it.date } }, base));
      }
    });
    /* 稳定排序：pinned 恒前置，其余按 RANK（同类型保持原相对顺序） */
    const _pin = out.filter(x => x._pinned);
    const _rest = out.filter(x => !x._pinned)
      .sort((a, b) => ((RANK[a._type] != null ? RANK[a._type] : 9) - (RANK[b._type] != null ? RANK[b._type] : 9)));
    return _pin.concat(_rest);
  }

  function applyCardData(d) {
          /* 【v720 本地pending与云端对齐】必须放在幂等 return **之前**：
           * 之前 v719 写在 return 后，云端 generated 没变时整段跳过（无头实测残留队列未清）。
           * 云端 revive_candidates 是真相；已无该 card 的本地 revive pending 就地移除，
           * 这样数据侧清候选后无需用户手动点「暂不复活」也能立即停止弹窗。
           * 新建卡 pending 不受影响。 */
          try {
            const _rcsNow = Array.isArray(d && d.revive_candidates) ? d.revive_candidates : [];
            const _liveRC = new Set(_rcsNow.map(x => x && x.card).filter(Boolean));
            const _curAll = getPendingCards();
            const _kept = _curAll.filter(p => !(p && p.type === 'revive' && !_liveRC.has(p.cid)));
            if (_kept.length !== _curAll.length) savePendingCards(_kept);
          } catch (eAlign) {}
          const gen = String(d && d.generated || '');
          // 新鲜度校验：云端产物不比已加载的更新 → 幂等跳过（本地旧档永不回退新档）
          if (__cardLoadedAt && gen && gen <= __cardLoadedAt) return;
          if (gen) __cardLoadedAt = gen;
          const cards = Object.assign({}, (d && d.cards) || {});
          /* 【v671 复活候选 · 2026-12-08 用户要求】incubator 检测到「与归档卡同主题且有
           * 新进展」时，不再静默丢弃，而是写入 d.revive_candidates（不建新卡、不调 LLM）。
           * 这里转成本地待确认队列，与新建卡**共用同一个弹窗与铃铛红点**，
           * 由用户拍板是否复活——复活是终态的反向操作，不能自动执行。 */
          try {
            const _rcs = Array.isArray(d.revive_candidates) ? d.revive_candidates : [];
            if (_rcs.length) {
              const cur = getPendingCards();
              let changed = false;
              _rcs.forEach(rc => {
                if (!rc || !rc.card) return;
                const rid = String(rc.card);
                if (cur.some(x => x && x.cid === rid && x.type === 'revive')) return;
                if (cards[rid] && !cards[rid].archived) return;   // 已复活/活跃卡，无需提示
                cur.push({ cid: rid, type: 'revive',
                  c: { title: rid, proposed_name: rid,
                    summary: '归档卡命中新进展：' + ((rc.matched || []).join(' / ') || '同主题')
                      + '（' + (rc.n_candidates || 0) + ' 条快讯）',
                    _revive: rc },
                  ev: null });
                changed = true;
              });
              if (changed) savePendingCards(cur);
            }
          } catch (e) {}
          /* 【v675 归档卡落档可见 · 2026-12-08】incubator 的「归档超 14 天」策略会把卡从
           * cards 移入 d.archive(dict)。原前端只遍历 cards → 该卡从「历史归档」区凭空消失，
           * 用户看到的是"归档的卡不见了"，随后云端重建同主题新卡又"复活"（huang 12-08 实锤）。
           * 这里把 archive 并入**遍历副本**（不污染 d.cards 原对象），统一标记 archived，
           * 使归档卡始终可在「历史归档 · 事件已完结」折叠区查到。 */
          try {
            const _arch = (d && d.archive && typeof d.archive === 'object' && !Array.isArray(d.archive)) ? d.archive : {};
            Object.keys(_arch).forEach(cid => {
              if (cards[cid]) return;
              const c = _arch[cid];
              if (c && typeof c === 'object') cards[cid] = Object.assign({}, c, { archived: true });
            });
          } catch (e) {}
          const ch = (cards.apec || cards.iran || {}).model_channel;
          if (ch) S.llmChannel = String(ch).split('/')[0].replace(/-rule.*/, '规则');
          /* v448：事件卡 model_channel 只用于顶栏显示，不再控制红灯。
           * 红灯统一由 CF 边缘快讯链路的 __llmStatus 驱动（checkLlmDownAlert），
           * 避免事件卡偶发用本地规则就误亮"AI全断"。 */
          /* v507【数据驱动·与赚钱效应同款】以云端 cards 为准遍历:
           * 云端有的卡 → 更新演进字段(保留前端专属 icon/metrics/timeline/assets);
           * 云端新增的卡 → 自动构造 EVENTS 条目,不再需要手动改 events.js 静态列表。
           * 这样新增卡只改云端数据+SCOPES 即可,APP 自动显示。 */
          const _evs = w.EVENTS || (w.EVENTS = []);
          /* v570【审批绕过修复】原写法无条件把云端所有卡 push 进 _evs，含未审批的
           * auto_ 卡 → 下面第 9790 行的审批守卫 `some(ev=>ev.id===cid)` 永远命中，
           * 新卡直接进主列表、铃铛红点永远不亮（11-24 用户实测：黄仁勋
           * 复职风波没审批早上就在列表里）。改为:auto_ 卡一律不在这里 push，
           * 只走下面的待审批队列；用户点铃铛「加入」才 push（nextAutoCardAsk）。 */
          const _approvedSet = new Set((() => {
            try { const a = store.get('mm_approved_cards', []); return Array.isArray(a) ? a : []; }
            catch (e) { return []; }
          })());
          /* v570 迁移：旧机制下已审批的卡（云端 confirmed_at 或 _radar_pending=false）
           * 没有本地 approved 记录，补写一次，避免修复后被误踢出主列表。
           * incubator 建的卡两个字段都没有 → 保持未审批，进铃铛队列。 */
          Object.keys(cards).forEach(cid => {
            if (cid.indexOf('auto_') !== 0 || _approvedSet.has(cid)) return;
            const c = cards[cid] || {};
            if (c.confirmed_at || c._radar_pending === false) {
              _approvedSet.add(cid);
              const ap = store.get('mm_approved_cards', []);
              const al = Array.isArray(ap) ? ap : [];
              if (al.indexOf(cid) < 0) { al.push(cid); store.set('mm_approved_cards', al); }
            }
          });
          Object.keys(cards).forEach(cid => {
            const c = cards[cid];
            if (!c) return;
            if (cid.indexOf('auto_') === 0 && !_approvedSet.has(cid)) return;  // 未审批新卡：不进主列表
            let ev = _evs.find(e => e.id === cid);
            if (!ev) {
              ev = { id: cid, icon: c.icon || '📌', title: c.title || c.short || cid,
                phase: c.status || '跟踪中', cat: c.cat || '事件跟踪',
                status: c.status || '跟踪中', statusCls: c.statusCls || 'watch',
                hot: c.hot || 2, updated: '', summary: '',
                headline: null, metrics: [], timeline: [],
                newsKeys: c.newsKeys || [], newsMust: [], newsExcl: [],
                assets: c.assets || [], src: c.src || '云端事件卡',
                scope: c.scope || null, _cloud: true };
              _evs.push(ev);
            }
            /* v633：透传本卡实际更新所用的 LLM 通道，供详情页「由 X 更新」显示 */
            if (c.model_channel) ev.modelChannel = String(c.model_channel);
            if (c.summary) ev.summary = c.summary;
            if (c.status) ev.status = c.status;
            /* v660【角标以 LLM 为准】记录云端当日角标的原始串，供 eventAutoView 判断是否跳过正则锁。
             * 旧数据里 status 可能 7~9 字（如「对峙升级与外交试探」），长度>6 时仍走原逻辑，零回归。 */
            ev._cloudStatus = c.status ? String(c.status) : '';
            if (c.statusCls) ev.statusCls = c.statusCls;
            else if (c.status_cls) ev.statusCls = c.status_cls;   // v660 后端字段名是下划线
            if (!ev.phase || ev._cloud) ev.phase = c.status || ev.phase;
            if (c.progress_line) ev.progress_line = c.progress_line;
            /* v661：云端带指标方案时覆盖 events.js 的写死指标；无方案完全不变（零回归） */
            if (c.metrics_plan && Array.isArray(c.metrics_plan.items) && c.metrics_plan.items.length) {
              ev.metrics = planToMetrics(c.metrics_plan.items, ev.metrics);
              ev._planAt = String(c.metrics_plan.plan_at || '');
              /* v674：把产出该方案的模型通道也记住，详情页「关键指标」右侧要显示来源 */
              ev._planModel = String(c.metrics_plan.model_channel || '');
              /* 【v712 首页/详情一致】原逻辑只覆盖 ev.metrics（详情页用），
               * ev.headline（卡片正面大数）仍是 events.js 写死的「12月加息概率」+ pred，
               * 被实时 Poly 覆盖成 97.6%；详情已是云端方案的「1月加息25bp概率」——
               * 用户 12-09 截图实测两处不一致。这里把云端方案的主 pred 指标同步到
               * headline：label 用指标名、pred 用该指标合约（字段与 events.js 兼容，
               * 实时价仍走 Predict.instant），这样首页与详情共用同一数据源。
               * 无 pred 的方案不动 headline（零回归）。 */
              try {
                const _hp = (c.metrics_plan.items || []).find(x => x && x.type === 'pred' && x.pred);
                if (_hp && ev.headline && ev.headline.pred) {
                  ev.headline = Object.assign({}, ev.headline, {
                    label: String(_hp.name || ev.headline.label).slice(0, 16),
                    pred: _hp.pred,
                    sub: String(_hp.note || 'Polymarket 合约价').slice(0, 60)
                  });
                  ev._headlineFromPlan = true;
                }
              } catch (eHl) {}
            }
            /* v565【每卡独立更新时间】原写法永远取顶层 d.generated，导致所有卡
             * 显示同一个"更新于 X 分钟前"，既看不出单卡更新效果，也掩盖某卡掉了
             * fallback（内容没变但时间被刷新）。改为 per-card c.updated 优先，
             * 仅老数据缺该字段时回落 generated。
             * v568：归档/休眠卡绝不回落 generated——云端归档等落盘会 bump
             * generated，回落会把冻结卡的时间假刷新（01:29 用户实测踩中）。 */
            if (c.updated || ((c.archived || ev._archived || c.dormant || ev._dormant) ? '' : d.generated)) {
              ev.updated = String(c.updated || d.generated || '');
            }
            if (c.icon && ev._cloud) ev.icon = c.icon;
            if (c.title && ev._cloud) ev.title = c.title;
            if (c.assets && ev._cloud) ev.assets = c.assets;
            ev._archived = !!c.archived;
            ev._dormant = !!c.dormant;
            if (c.archived_at) ev._archivedAt = String(c.archived_at);
            else if (!ev._archived) ev._archivedAt = '';
          });
          // v442 自动建卡：不再静默追加——新 auto_ 卡先进待确认队列并弹窗问用户。
          // 用户拒绝的主题写入 mm_card_rejected 黑名单，以后同类事件不再弹/不再建。
          let rejected = [];
          try { const r0 = store.get('mm_card_rejected', []); rejected = Array.isArray(r0) ? r0 : (typeof r0 === 'string' ? JSON.parse(r0) : []); } catch (e) { rejected = []; }
          // v443：精确事件(cid)+时限判断。until=0 永远；否则过期后自动失效可再提示。
          const now = Date.now();
          const isRejected = (cid, c) => rejected.some(x => {
            if (!x) return false;
            if (typeof x === 'string') return x === cid;   // 兼容旧格式(精确id)
            if (x.cid !== cid) return false;                // 只认精确 card id，绝不按标题前缀
            return !x.until || x.until > now;
          });
          const pending = [];
          const archiveCands = [];   // v538：末位淘汰候选，推APP确认
          Object.keys(cards).forEach(cid => {
            // v538：GHA 标记的淘汰候选 → 收集（不管是不是 auto_ 卡）
            if (cards[cid] && cards[cid]._archive_candidate) {
              archiveCands.push({ cid, title: cards[cid].title || cid });
            }
            if (cid.indexOf('auto_') !== 0) return;
            /* v570：不再因"卡已在 EVENTS"就跳过——未审批的 auto_ 卡现在不会进 EVENTS；
             * 已审批的走 _approvedSet 判定，也不该再入队。 */
            if (_approvedSet.has(cid)) return;
            const c = cards[cid];
            if (isRejected(cid, c)) return;   // 用户拒绝过的主题，永久跳过
            pending.push({ cid, c,
              ev: { id: cid, icon: c.icon || '📌', title: c.title || '新事件',
                cat: c.cat || '自动发现', status: c.status || '跟踪中',
                statusCls: c.statusCls || 'watch', hot: 2,
                updated: String(d.generated || ''), summary: c.summary || '',
                scope: c.scope || null, auto_created: true,
                _dormant: !!c.dormant, _archived: !!c.archived } });
          });
          if (pending.length) queueAutoCardConfirm(pending);
          // v538：末位淘汰候选——避免每班次重复弹，用 sessionStorage 记录已提示过的批次
          if (archiveCands.length) {
            try {
              const sig = archiveCands.map(x => x.cid).sort().join(',');
              const shown = sessionStorage.getItem('mm_archive_shown');
              if (shown !== sig) { askArchiveConfirm(archiveCands); sessionStorage.setItem('mm_archive_shown', sig); }
            } catch (e) { askArchiveConfirm(archiveCands); }
          }
          // 排序：活跃卡在前，休眠/归档下沉
          w.EVENTS.sort((a, b) => {
            const rank = e => (e._archived ? 2 : e._dormant ? 1 : 0);
            return rank(a) - rank(b);
          });
          // 发现云端有更新 → 若当前在事件页，原地重绘（像赚钱效应那样无感追新）
          try { if (S.tab === 'event' && typeof renderEvent === 'function') renderEvent(); } catch (e) {}
  }
  /* 【v735 行车记录仪 + 安全模式】崩溃根因定位的最后一块拼图：
   * markPhase 把「现在执行到哪一步」汇报给原生（prefs），异常终止报告直接带上
   * 「崩在哪个阶段、该阶段已运行几秒」——不再猜。阶段清单：
   *   boot = 启动初始化开始；thumb-queue = 缩略图拉取队列开跑；thumb-done = 队列跑完。
   * SAFE = 上次可见期被杀 → 本次启动轻载模式：缩略图并发 8→3（削启动风暴），
   * 下一次正常退出由原生自动解除。 */
  function markPhase(p) {
    try { w.__mpLastPhase = p; } catch (e) {}
    try { const np = w.NativePulse; if (np && np.markPhase) np.markPhase(p); } catch (e) {}
  }
  /* v754【P0i 任务入口打点】零 DOM 开销的轻量内存变量，探针抓到阻塞时点名元凶任务。
   * 在各高频/大块异步任务入口调用。
   * v756 P3：赋值后安排微任务自动清除——同步阻塞期间微任务不执行，解冻后探针读到的
   * 仍是该任务名（正确点名）；正常完成则微任务把 task 清为 idle，避免后续非打点函数
   * 卡死时误报上一个已结束的任务名（token 匹配防串台）。 */
  function markTask(name) {
    /* v758【修 v756 时序 bug】原微任务清除(Promise.then)会在探针的宏任务 tick 之前执行，
     * 导致阻塞解冻后探针永远读到已清除的 idle——「idle(非打点任务)」其实是探测机制自废，
     * 不是元凶在打点之外。改为「只记 name + 时间戳」，探针读 task 时用时间戳判定归属
     * （taskAge <= drift + 容差 = 阻塞窗口内设置 = 可信；否则 = 残留旧任务 → idle）。 */
    try { w.__mpLastTask = name; w.__mpLastTaskAt = Date.now(); } catch (e) {}
  }

  /* v763：真实同步耗时榜——严格只测单次同步执行段（绝不跨 await），
   * dt>=200ms 记入 __mpSyncTop Top3，终结「taskAge 把 1ms 函数当替罪羊」的误判。 */
  function _recordSyncTop(name, ms) {
    if (!(ms >= 200)) return;
    try {
      const top = w.__mpSyncTop || (w.__mpSyncTop = []);
      top.push({ name: String(name || '?').slice(0, 34), ms: ms, at: Math.round(Date.now() / 1000) });
      top.sort((a, b) => b.ms - a.ms);
      if (top.length > 3) top.length = 3;
    } catch (e) {}
  }
  function _syncTimed(name, fn) {
    const _t0 = (w.performance && performance.now) ? performance.now() : Date.now();
    try { return fn(); }
    finally {
      try {
        const _dt = Math.round(((w.performance && performance.now) ? performance.now() : Date.now()) - _t0);
        _recordSyncTop(name, _dt);
      } catch (eT) {}
    }
  }
  /* v764：暴露给 pool.js / news-live-client.js 等独立文件使用 */
  try { w.__mpSyncTimed = _syncTimed; } catch (e) {}

  /* v758 P0u：全局 setInterval 兜底追踪——任何漏手工打点的定时器，回调执行前若当前
   * __mpLastTask 为 idle，临时标为 timer:<函数名>，与 markTask 同用时间戳方案（探针
   * 按时间戳判定归属，无需清除）。彻底杜绝「阻塞来自未知定时器」的盲区。
   * v763：追加单次同步耗时测量（_syncTimed），>=200ms 记 syncTop。 */
  /* v785 P1-5：重型全局包装探针总开关——保留轻量 watchLongTask，停用 setInterval/
   * setTimeout/rAF/rIC/JSON.parse/Response.text/Response.json/fetch 的 monkey-patch
   * （每个请求/定时器/JSON 解析都过一层包装，是 6x 降频下固定损耗）。 */
  const _PROBES_ON = false;
  (function wrapSetInterval() {
    try {
      if (!_PROBES_ON) return;
      const _orig = w.setInterval;
      if (!_orig || _orig.__mpWrapped) return;
      /* v758：暴露原始 setInterval 给 startBlockMonitor 专用——探针自己的 100ms tick
       * 若被包装，会每 100ms 覆盖 __mpLastTask 为 timer:tick，污染打点任务名。 */
      w.__mpRawSetInterval = _orig;
      const _wrap = function (fn, delay) {
        const _args = Array.prototype.slice.call(arguments, 2);
        let _name = 'timer';
        try {
          if (fn && fn.name) _name = fn.name;
          else { const s = String(fn || ''); _name = s.replace(/\s+/g, ' ').slice(0, 40); }
        } catch (eN) {}
        const _wrapped = function () {
          try {
            if (!w.__mpLastTask || w.__mpLastTask === 'idle(非打点任务)') {
              w.__mpLastTask = 'timer:' + _name;
              w.__mpLastTaskAt = Date.now();
            }
          } catch (eW) {}
          return _syncTimed('timer:' + _name, () => (typeof fn === 'function') ? fn.apply(this, _args) : undefined);
        };
        return _orig.call(w, _wrapped, delay);
      };
      _wrap.__mpWrapped = true;
      w.setInterval = _wrap;
    } catch (e) {}
  })();

  /* v763：包装 setTimeout 同样测单次同步耗时（启动期的 setTimeout 回调是重灾区） */
  (function wrapSetTimeout() {
    try {
      if (!_PROBES_ON) return;
      const _orig = w.setTimeout;
      if (!_orig || _orig.__mpWrapped) return;
      const _wrap = function (fn, delay) {
        const _args = Array.prototype.slice.call(arguments, 2);
        let _name = 'timeout';
        try { _name = (fn && fn.name) || 'timeout'; } catch (eN) {}
        return _orig.call(w, function () {
          return _syncTimed('timeout:' + _name, () => (typeof fn === 'function') ? fn.apply(this, _args) : undefined);
        }, delay);
      };
      _wrap.__mpWrapped = true;
      w.setTimeout = _wrap;
    } catch (e) {}
  })();

  /* v764：包装 requestIdleCallback + requestAnimationFrame——enrich 分片 _step 正是跑在
   * rIC 里（v763 syncTop 盲区，真机 lt=16724ms 疑似 _enrich 单条卡死未被点名）。 */
  (function wrapRIC() {
    try {
      if (!_PROBES_ON) return;
      const _orig = w.requestIdleCallback;
      if (!_orig || _orig.__mpWrapped) return;
      const _wrap = function (fn, opts) {
        let _name = 'ric';
        try { _name = (fn && fn.name) || 'ric'; } catch (eN) {}
        return _orig.call(w, function (ddl) {
          return _syncTimed('ric:' + _name, () => (typeof fn === 'function') ? fn.call(this, ddl) : undefined);
        }, opts);
      };
      _wrap.__mpWrapped = true;
      w.requestIdleCallback = _wrap;
    } catch (e) {}
  })();
  (function wrapRAF() {
    try {
      if (!_PROBES_ON) return;
      const _orig = w.requestAnimationFrame;
      if (!_orig || _orig.__mpWrapped) return;
      const _wrap = function (fn) {
        let _name = 'raf';
        try { _name = (fn && fn.name) || 'raf'; } catch (eN) {}
        return _orig.call(w, function (t) {
          return _syncTimed('raf:' + _name, () => (typeof fn === 'function') ? fn.call(this, t) : undefined);
        });
      };
      _wrap.__mpWrapped = true;
      w.requestAnimationFrame = _wrap;
    } catch (e) {}
  })();
  function _wrapNativePulse() {
    try {
      const np = w.NativePulse;
      if (!np || np.__mpWrapped) return;
      ['notify', 'notifyRoute', 'notifyChart', 'beep', 'saveBackup', 'nativeHttp',
       'nativeSearch', 'markPhase', 'appVer', 'getSafeMode', 'crashReport', 'setNotifyPrefs']
      .forEach(function (name) {
        try {
          const _orig = np[name];
          if (typeof _orig !== 'function') return;
          np[name] = function () {
            const _t0 = (w.performance && performance.now) ? performance.now() : Date.now();
            try {
              return _orig.apply(np, arguments);
            } finally {
              try {
                const _ms = Math.round(((w.performance && performance.now) ? performance.now() : Date.now()) - _t0);
                if (_ms > (w.__mpBridgeMs | 0)) { w.__mpBridgeMs = _ms; w.__mpBridgeName = name; }
              } catch (eB) {}
            }
          };
        } catch (eWrap) {}
      });
      np.__mpWrapped = true;
    } catch (e) {}
  }

  /* v762：同步写盘监控——包装 Storage.prototype.setItem，记录除已迁走快照外最慢的一次
   * 同步写入（key/kb/ms），定位残余 localStorage 同步写卡顿。 */
  (function wrapSetItem() {
    try {
      const _orig = w.Storage && w.Storage.prototype && w.Storage.prototype.setItem;
      if (!_orig || _orig.__mpWrapped) return;
      const _wrap = function (k, v) {
        const _t0 = (w.performance && performance.now) ? performance.now() : Date.now();
        try {
          return _orig.call(this, k, v);
        } finally {
          try {
            const _ms = Math.round(((w.performance && performance.now) ? performance.now() : Date.now()) - _t0);
            const _kb = Math.round((typeof v === 'string' ? v.length : 0) / 1024);
            const _prev = w.__mpLsMax;
            if (_ms > ((_prev && _prev.ms) || 0)) w.__mpLsMax = { key: String(k).slice(0, 24), kb: _kb, ms: _ms };
          } catch (eL) {}
        }
      };
      _wrap.__mpWrapped = true;
      w.Storage.prototype.setItem = _wrap;
    } catch (e) {}
  })();

  /* v762：长任务兜底监控——PerformanceObserver longtask 记录最长单次 JS 长任务
   * v765：顺带记录 entry.name + attribution[0].containerType（self/iframe），面板显示 lt=<M>ms(<ctx>)
   * v768：补全完整归属（name + containerType + containerId + containerSrc），区分纯 JS 执行 vs 引擎层/iframe */
  (function watchLongTask() {
    try {
      if (!w.PerformanceObserver) return;
      const _po = new w.PerformanceObserver(function (list) {
        try {
          const _es = list.getEntries();
          for (let i = 0; i < _es.length; i++) {
            const _d = _es[i].duration;
            if (_d > (w.__mpLongTaskMaxMs | 0)) {
              w.__mpLongTaskMaxMs = Math.round(_d);
              /* v768：完整归属——name/containerType/containerId/containerSrc */
              try {
                const _e = _es[i];
                const _attr = _e.attribution;
                const _a0 = (_attr && _attr[0]) || {};
                const _name = String(_e.name || '');
                const _ct = String(_a0.containerType || '');
                const _cid = String(_a0.containerId || '');
                const _csrc = String(_a0.containerSrc || '').replace(/^https?:\/\//, '').slice(0, 40);
                /* 纯 JS 主线程长任务：attribution 有 script containerSrc；无 attribution 或
                 * containerType 非 window = 引擎层绘制/iframe 冻结 */
                const _parts = [_name, _ct, _cid, _csrc].filter(Boolean);
                w.__mpLongTaskCtx = _parts.join('/') || _name || _ct || '';
                w.__mpLongTaskDetail = { name: _name, type: _ct, id: _cid, src: _csrc };
              } catch (eCtx) {}
            }
          }
        } catch (eL) {}
      });
      try { _po.observe({ type: 'longtask', buffered: true }); } catch (eO) {}
    } catch (e) {}
  })();

  /* v768：包装 Response.prototype.text——大文本（>20KB）返回时记录源（供定位大文本解析），
   * 且 >=200ms 的同步段仍走 _syncTimed 上榜（text:<host>(KB)） */
  (function wrapResponseText() {
    try {
      if (!_PROBES_ON) return;
      const _orig = w.Response && w.Response.prototype && w.Response.prototype.text;
      if (!_orig || _orig.__mpWrapped) return;
      const _wrap = function () {
        const _self = this;
        let _host = '?';
        try { if (_self && _self.url) _host = String(_self.url).replace(/^https?:\/\//, '').split('?')[0].slice(0, 60); } catch (eU) {}
        return _orig.call(_self).then(function (txt) {
          const _kb = Math.round((txt ? txt.length : 0) / 1024);
          if (_kb < 20) return txt;
          return _syncTimed('text:' + _host + '(' + _kb + 'KB)', function () { return txt; });
        });
      };
      _wrap.__mpWrapped = true;
      w.Response.prototype.text = _wrap;
    } catch (e) {}
  })();

  /* v769：包装 DOMParser.prototype.parseFromString——RSS/XML/HTML 大文本同步解析
   * （WebView 的 XML/HTML 解析器，不走 JSON.parse，是 14.8s 的头号盲区） */
  (function wrapDOMParser() {
    try {
      const _orig = w.DOMParser && w.DOMParser.prototype && w.DOMParser.prototype.parseFromString;
      if (!_orig || _orig.__mpWrapped) return;
      const _wrap = function (str, mime) {
        const _len = (typeof str === 'string') ? str.length : 0;
        if (_len <= 20000) return _orig.call(this, str, mime);
        const _t0 = (w.performance && performance.now) ? performance.now() : Date.now();
        try { return _orig.call(this, str, mime); }
        finally {
          try {
            const _ms = Math.round(((w.performance && performance.now) ? performance.now() : Date.now()) - _t0);
            _recordSyncTop('px:parse:' + String(mime || 'xml') + '(' + Math.round(_len / 1024) + 'KB)', _ms);
          } catch (eP) {}
        }
      };
      _wrap.__mpWrapped = true;
      w.DOMParser.prototype.parseFromString = _wrap;
    } catch (e) {}
  })();

  /* v765：包装 JSON.parse——输入 >20KB 时测真实同步耗时，>200ms 上榜 syncTop（parse:<KB>KB） */
  (function wrapJSONParse() {
    try {
      if (!_PROBES_ON) return;
      const _orig = w.JSON && w.JSON.parse;
      if (!_orig || _orig.__mpWrapped) return;
      const _wrap = function (txt) {
        const _len = (typeof txt === 'string') ? txt.length : 0;
        if (_len <= 20000) return _orig.apply(this, arguments);
        const _t0 = (w.performance && performance.now) ? performance.now() : Date.now();
        try { return _orig.apply(this, arguments); }
        finally {
          try {
            const _ms = Math.round(((w.performance && performance.now) ? performance.now() : Date.now()) - _t0);
            _recordSyncTop('parse:' + Math.round(_len / 1024) + 'KB', _ms);
          } catch (eP) {}
        }
      };
      _wrap.__mpWrapped = true;
      w.JSON.parse = _wrap;
    } catch (e) {}
  })();

  /* v765：包装 Response.prototype.json——先 text() 再包 _syncTimed 执行 JSON.parse，
   * 让大响应的 JSON 解析耗时 100% 上榜 syncTop（json:<host>(<KB>KB)）。
   * 语义与原生 res.json() 完全一致（含空体抛 SyntaxError）。 */
  (function wrapResponseJson() {
    try {
      if (!_PROBES_ON) return;
      const _origJson = w.Response && w.Response.prototype && w.Response.prototype.json;
      const _origText = w.Response && w.Response.prototype && w.Response.prototype.text;
      if (!_origJson || !_origText || _origJson.__mpWrapped) return;
      const _wrap = function () {
        const _self = this;
        let _host = '?';
        try {
          if (_self && _self.url) _host = String(_self.url).replace(/^https?:\/\//, '').split('?')[0].slice(0, 60);
        } catch (eU) {}
        try {
          return _origText.call(_self).then(function (txt) {
            const _kb = Math.round((txt ? txt.length : 0) / 1024);
            return _syncTimed('json:' + _host + '(' + _kb + 'KB)', function () {
              /* 与原生 res.json() 一致：空体抛 SyntaxError（rejected Promise） */
              if (txt == null || txt === '') throw new SyntaxError('Unexpected end of JSON input');
              return JSON.parse(txt);
            });
          });
        } catch (e) {
          return _origJson.call(_self);
        }
      };
      _wrap.__mpWrapped = true;
      w.Response.prototype.json = _wrap;
    } catch (e) {}
  })();

  /* v765：包装 window.fetch——记录最近 5 条已完成请求到 __mpLastFetches 环形数组，
   * 供 startBlockMonitor 捕获阻塞时拍快照 __mpBlockFetches，定位「卡前刚完成的是哪个接口」。 */
  (function wrapFetch() {
    try {
      if (!_PROBES_ON) return;
      const _orig = w.fetch;
      if (!_orig || _orig.__mpWrapped) return;
      const _wrap = function (url, opts) {
        let _hp = '?';
        try {
          const _u = (typeof url === 'string') ? url : (url && url.url ? url.url : '');
          _hp = String(_u).replace(/^https?:\/\//, '').split('?')[0].slice(0, 80);
        } catch (eU) {}
        const _p = _orig.apply(this, arguments);
        try {
          Promise.resolve(_p).then(function () {
            const arr = w.__mpLastFetches || (w.__mpLastFetches = []);
            arr.push({ hostPath: _hp, at: Math.round(Date.now() / 1000) });
            if (arr.length > 5) arr.shift();
          }, function () {});
        } catch (e) {}
        return _p;
      };
      _wrap.__mpWrapped = true;
      w.fetch = _wrap;
    } catch (e) {}
  })();
  const MP_SAFE = (() => {
    try { const np = w.NativePulse; return !!(np && np.getSafeMode && np.getSafeMode()); }
    catch (e) { return false; }
  })();

  /* v743 壳内诊断：boot 之前采样 localStorage 与 UA（冷启动缓存是否还在的判据） */
  w.__mpDiag = {
    ver: '',
    uaShell: /MacroPulseShell/.test(navigator.userAgent),
    cacheAX: (function () { try { return (localStorage.getItem('mp_min_cache_v3:AX') || '').length; } catch (e) { return -1; } })(),
    at: Date.now()
  };

  function boot() {
    markPhase('boot');
    /* v750【冷启动分段耗时打点】诊断条 boot 行用。performance.now() 精确到亚毫秒，
     * 只测主线程同步段，用于判断 10~20s 卡顿是否发生在 H5 主线程。 */
    const _now0 = (w.performance && performance.now) ? performance.now() : 0;
    const _bootStat = { hydrate: 0, render: 0, session: 0, total: 0 };
    try { w.__mpDiag.boot = _bootStat; } catch (eBoot) {}
    /* v457【时间bug污染缓存一次性清理】 Worker 时区bug曾把新闻 ts 推后8小时（未来时间），
     * v452纯读KV那版把脏时间写进了本地 NewsPool。这里一次性检测并清空被污染的池子，
     * 让下次抓取重建正确时间的新闻。只执行一次（localStorage 标记），不反复清用户数据。 */
    try {
      if (!localStorage.getItem('mm_pool_timeclean_v457')) {
        let dirty = 0;
        try { const pl = w.NewsPool && w.NewsPool.list ? (w.NewsPool.list(72) || []) : [];
          dirty = pl.filter(x => x && x.ts && new Date(x.ts).getTime() > Date.now() + 5 * 60 * 1000).length;
        } catch (e) {}
        if (dirty) {
          if (w.NewsPool && typeof w.NewsPool.clear === 'function') w.NewsPool.clear();
          try { localStorage.removeItem('mp_llm_news_overlay'); } catch (e) {}  // overlay缓存也清(含旧ts)
          console.log('[v457] 已清理未来时间污染缓存 ' + dirty + ' 条，将重新抓取');
        }
        localStorage.setItem('mm_pool_timeclean_v457', '1');
      }
    } catch (e) {}
    /* v492【新闻AI贴标停用·清洗本地池AI字段】只移除AI角标相关字段，不清空新闻本体，
     * 保证首屏仍由本地池秒铺。一次性执行，重启项目时把标记删掉即可重跑。 */
    try {
      if (!localStorage.getItem('mm_ai_pool_clean_v492')) {
        const raw = localStorage.getItem('mm_pool_v2');
        if (raw) {
          const pd = JSON.parse(raw);
          const AI = ['aiGraded','aiLocked','gradeSrc','fixed','s_code','regraded_v'];
          if (pd && Array.isArray(pd.items)) {
            pd.items = pd.items.map(x => {
              if (!x || typeof x !== 'object') return x;
              const y = {}; Object.keys(x).forEach(k => { if (AI.indexOf(k) < 0) y[k] = x[k]; }); return y;
            });
            localStorage.setItem('mm_pool_v2', JSON.stringify(pd));
            console.log('[v492] 已清洗本地新闻池AI贴标字段 ' + pd.items.length + ' 条');
          }
        }
        localStorage.setItem('mm_ai_pool_clean_v492', '1');
      }
    } catch (e) {}
    /* v505【清除模拟归因假新闻】此前 __mockAnomalyExplain 把测试快讯写进真实池
     * 并被poolSync持久化,用户会在信息流看到"美联储加息25bp"等假新闻。按id前缀清洗。 */
    try {
      if (!localStorage.getItem('mm_mock_news_clean_v505')) {
        var raw2 = localStorage.getItem('mm_pool_v2');
        var removed = 0;
        if (raw2) {
          var pd2 = JSON.parse(raw2);
          if (pd2 && Array.isArray(pd2.items)) {
            var before = pd2.items.length;
            pd2.items = pd2.items.filter(x => !(x && typeof x.id === 'string' && x.id.indexOf('__mock_') === 0));
            removed = before - pd2.items.length;
            localStorage.setItem('mm_pool_v2', JSON.stringify(pd2));
          }
        }
        try { S.news = (S.news || []).filter(x => !(x && typeof x.id === 'string' && x.id.indexOf('__mock_') === 0)); } catch (e) {}
        localStorage.setItem('mm_mock_news_clean_v505', '1');
        console.log('[v505] 已清除模拟测试假新闻 ' + removed + ' 条');
      }
    } catch (e) {}
    /* v546【清存量川普空壳帖】v73 抓取端已把纯媒体/RT 空壳帖整条过滤；
     * 但设备池里之前抓到的空壳卡不会自动消失（用户报「点进去都是没正文的链接」）。
     * 一次性清洗：川普源里 title 为 RT 链接 / Quoted 占位 / 模板式标题的条目直接移除。 */
    try {
      if (!localStorage.getItem('mm_trump_shell_clean_v546')) {
        const isShell = (x) => {
          if (!x || !/川普/.test(String(x.src || ''))) return false;
          const t = String(x.title || '');
          return /truthsocial\.com/i.test(t) || /^\s*RT\s*[:：]/i.test(t)
            || /\bQuoted\s+/i.test(t) || /^(Image|Video|Quote)\s+post\s+from/i.test(t);
        };
        let removedT = 0;
        const raw3 = localStorage.getItem('mm_pool_v2');
        if (raw3) {
          const pd3 = JSON.parse(raw3);
          if (pd3 && Array.isArray(pd3.items)) {
            const before = pd3.items.length;
            pd3.items = pd3.items.filter(x => !isShell(x));
            removedT = before - pd3.items.length;
            localStorage.setItem('mm_pool_v2', JSON.stringify(pd3));
          }
        }
        try { S.news = (S.news || []).filter(x => !isShell(x)); } catch (e) {}
        localStorage.setItem('mm_trump_shell_clean_v546', '1');
        console.log('[v546] 已清除川普空壳快讯 ' + removedT + ' 条');
      }
    } catch (e) {}
    /* v552【存量英文正文后台补翻】新抓的条目在 collect 里（zhPass）入池前就翻了；
     * 但池子里「翻译上线前抓到的」条目 brief 仍是英文原文。这里后台小批量补翻：
     * 每 60 秒最多 3 条、不重绘列表（列表只看标题，标题本来就中文），不打扰阅读。
     * 详情页另有「点开即译」兜底，用户不必等这批。 */
    let _zhBfBusy = false;
    let _zhSyncTimer = 0;   // v766：翻译回填 poolSync 防抖
    async function backfillZhPool() {
      markTask('补翻backfillZhPool');
      if (_zhBfBusy) return;
      const Z = w.NewsZH;
      if (!Z || typeof Z.toZh !== 'function') return;
      _zhBfBusy = true;
      try {
        const todo = (S.news || []).filter(x => {
          if (!x || !x.brief) return false;
          const b = String(x.brief);
          return !x.briefEn
            && (b.match(/[\u4e00-\u9fa5]/g) || []).length < 4
            && /[A-Za-z]{4}/.test(b);
        }).slice(0, 3);
        let changed = 0;
        for (const it of todo) {
          try {
            const zh = await Z.toZh(String(it.brief).slice(0, 1500));
            if (zh && (zh.match(/[\u4e00-\u9fa5]/g) || []).length >= 6) {
              it.briefEn = it.brief;
              it.brief = zh;
              changed++;
            }
          } catch (e) {}
          /* v766：每条翻译后让出主线程，再处理下一条（避免多条返回连成微任务链） */
          await new Promise(r => setTimeout(r, 100));
        }
        /* v766：翻译回填后不每条都 poolSync——改成 10s 防抖合并，避免频繁全池 merge+sortDesc */
        if (changed) {
          if (!_zhSyncTimer) {
            _zhSyncTimer = 1;
            setTimeout(() => { _zhSyncTimer = 0; try { poolSync(); } catch (e) {} }, 10000);
          }
        }
      } finally { _zhBfBusy = false; }
    }
    try {
      /* v766：冷启动让路——补翻延后到启动 45s 后，避免在首屏加载窗口抢占主线程 */
      setTimeout(backfillZhPool, 45000);
      setInterval(backfillZhPool, 60000);
    } catch (e) {}
    /* v627【运行时版本自检】终止「左上角 vN 是新的、app.js 还是旧缓存」的分裂状态：
     * version.json(实时接口) 与 index.html 实际加载的 ?v= 指纹不一致 →
     * 说明 SW/WebView/HTTP 某层给了旧代码，强制 reload 一次拉真版本。
     * sessionStorage 防循环；主站与镜像部署同源，version.json 由 sync_mirror 生成。 */
    try {
      const _pageV = (function () {
        const sc = document.querySelector('script[src*="app.js"]');
        const m = sc && /[?&]v=(\d+)/.exec(sc.src || '');
        return m ? m[1] : '';
      })();
      fetch('version.json?_t=' + Date.now(), { cache: 'no-store' })
        .then(r => r.ok ? r.json() : null)
        .then(j => {
          const remoteV = j && String(j.ver || '').replace(/^v/i, '');
          if (!remoteV || !_pageV) return;
          if (remoteV === _pageV) return;
          const K = 'mm_verguard';
          if (sessionStorage.getItem(K) === remoteV) return;   // 已重载过仍不匹配 → 放行避免死循环
          sessionStorage.setItem(K, remoteV);
          location.reload();
        })
        .catch(() => {});
    } catch (eVer) {}
    try { initAlertEngine(); } catch (e) {}
    try { loadLlmChannel(); setInterval(loadLlmChannel, 10 * 60 * 1000); } catch (e) {}
    /* 自动化/调试抓手：闭包读模块级 chart，任何时候调用都指向「当前真正在用的」图表 */
    w.__chart = () => chart;
    w.__draw = () => (chart ? chart.drawLayer : null);
    // 允许 ?theme=light 直接进浅色（方便分享 / 截图 / 打印）
    try {
      const q = new URLSearchParams(location.search).get('theme');
      if (q === 'light' || q === 'dark') S.theme = q;
    } catch (e) {}
    applyTheme(S.theme, true);
    syncVerPill();
    /* 【版本更新 → 只清新闻缓存，不动设置】
     * 用户口径（11-06）：「检测版本更新后新闻缓存要清空，不然就会出现修复的去重
     *   还存在的问题，我现在每次都要手动到 app 后台清除数据，很麻烦，
     *   而且这样操作我的设置也会被重置」。
     *
     * v540（2026-11-22 快讯在库 700-800→167 排查）：清池只挂钩 DATA_VER（挂载映射
     *   规则），**不再挂钩 GRADE_VER**。原因：池子里每条已存 gv，hydrateFromPool 对
     *   gv 不匹配的条目会按当前口径重算，且判 C / 失败都保留原级不丢（见 hydrateFromPool），
     *   分级微调本就不需要清池；而纠错单制度让 GRADE_VER 高频 +1，若继续清池，
     *   每台设备的 72h 池会被反复归零、永远攒不满（用户原话「以前 700-800 条，现在 167」）。
     *   去重规则变更的「旧合并残留」由 72h 自然滚动兜底，最坏只残留 72h。
     * 只删 mm_pool_v2 这一个键：主题、档位、标红开关、标级纠错全部原样保留。 */
    try {
      const dv = DATA_VER;
      const prev = store.get('mm_data_ver', null);
      if (prev !== null && prev !== dv) {
        if (w.NewsPool && typeof w.NewsPool.clear === 'function') w.NewsPool.clear();
        S.news = [];
      }
      store.set('mm_data_ver', dv);
    } catch (e) { /* 存储不可用（隐私模式）→ 跳过，不影响正常抓取 */ }
    buildNews();
    /* v750：hydrate 段（buildNews 内含 hydrateFromPool 同步灌池） */
    try { _bootStat.hydrate = Math.round((w.performance && performance.now ? performance.now() : 0) - _now0); } catch (eBoot2) {}
    /* 【改造1·首屏快照】在首次渲染行情前，回填上次的报价 + 分时线，
     * 让打开瞬间即有价格和分时，不等首轮网络。随后 refresh 会静默覆盖。 */
    try { loadQuoteSnap(); } catch (e) {}
    try { loadSparkSnap(); } catch (e) {}
    /* v761：异步从 IndexedDB 读快照（saveSparkSnap 已迁 IndexedDB，localStorage 只留旧快照兼容） */
    try { loadSparkSnapAsync(); } catch (e) {}
    /* 先把上一轮的逐源状态铺上（重载后立刻显示「已接入 N/N」，不闪"未接入"） */
    try { restoreSrcState(); } catch (e) { /* 恢复失败就按空状态起步 */ }
    /* 微信 / 部分 webview 的下拉刷新由 webview 自己实现，前端拦不住。
     * 既然重载拦不住，就把「重载」做得跟没重载一样：内容从本地池秒出（见
     * hydrateFromPool），滚动位置也回到原处，用户才不会有「新闻全被重刷一遍」的感觉。 */
    bindScrollMemo();
    bind();
    startClock();
    trackTopbarHeight();
    startPinTabbar();
    startSrcPill();
    renderTicker();
    renderSNR();
    renderSrcGrid();
    renderFeed();
    /* v750：render 段（首屏列表渲染完成） */
    try { _bootStat.render = Math.round((w.performance && performance.now ? performance.now() : 0) - _now0); } catch (eBoot3) {}
    /* v785 P1-5：移除冷启动同步 renderSettings()（设置页不可见，切 tab 时才渲染）；
     * 移除同步遍历 U.ASSETS 调 sessionOf(k) 的预热循环（sessionOf 本有懒缓存，
     * 首次访问时才算，启动关键路径不再被几十次 judge 阻塞）。 */
    updateShellPill();

    /* v750：session 段已移除（预热循环删除），total 直接记到 render 后 */
    try {
      const _now2 = (w.performance && performance.now) ? performance.now() : 0;
      _bootStat.session = 0;
      _bootStat.total = Math.round(_now2 - _now0);
    } catch (eBoot4) {}

    /* v823【P1 通知兜底】指数/美债（kind=index/yield）无真实夜盘成交：
     * 休市（Session.open=false，含 pre/post）一律拦截异动通知/activeAlerts，
     * 与 anomaly 侧 _tradable 闸构成双保险（防其它数据源怪癖绕过）。 */
    const _radarBlockedIdx = (k) => {
      try {
        const a0 = U.get(k);
        if (!a0 || (a0.kind !== 'index' && a0.kind !== 'yield')) return false;
        const s0 = w.Session.state(k);
        return !s0 || !s0.open;
      } catch (e) { return false; }
    };
    radar = new w.Radar({
      /* v820【P1-2】首轮扫描前先预热雷达池报价（QuoteHub.refresh 走 batchQuote
       * 并写 API q: 缓存），消除冷启动 25 秒内 cachedQuote 缺失导致的整屏错位。 */
      /* v824【矩阵自驱动】每轮扫描前对过期报价批量补刷（QuoteHub 25s TTL + busy 队列
       * 天然防抖去重，与行情页/快讯页触发共享同一队列不重复请求）。 */
      refreshQuotes: async (keys) => {
        try { await QuoteHub.refresh((keys || []).filter(k => U.get(k))); } catch (e) {}
      },
      warmQuotes: async (keys) => {
        /* v820：QuoteHub 正忙于首屏刷新时 refresh() 会把 key 入队后立即返回；
         * 这里等待队列排空 / API q: 缓存填满（上限 6s），保证首轮 scan 拿到报价，
         * 不再出现「首屏 25 秒内全品种 dayPct unknown」。 */
        const ks = (keys || []).filter(k => U.get(k));
        const wait = ms => new Promise(r => setTimeout(r, ms));
        try { await QuoteHub.refresh(ks); } catch (e) {}
        const deadline = Date.now() + 6000;
        while (Date.now() < deadline) {
          const miss = ks.filter(k => !w.API.cachedQuote(k));
          if (!miss.length) break;
          if (!QuoteHub.busy) {
            try { await QuoteHub.refresh(miss, true); } catch (e2) {}
          }
          await wait(250);
        }
      },
      // 归因只认「事件型」快讯；行情播报（跌超/跳水/跌幅扩大）是结果，不是原因
      newsLookup: (key, min) => newsFor(key, min, ['cause']).length > 0,
      /* v100：把「具体是哪条事件新闻」交给 Radar，卡片/列表才能写出归因。
       * 只取 cause 类型（行情播报已被 newsKind 排掉），按时间倒序取最新一条。 */
      newsCause: (key, min) => {
        /* v863：newsFor 已按「一手原发优先、二手复述降权」排序，直接取第一条（不再按 ts 覆盖顺序） */
        const list = newsFor(key, min, ['cause']);
        return list[0] || null;
      },
      newsEchoOnly: (key, min) => newsEchoOnly(key, min),
      onUpdate: (results, inst) => {
        S.activeAlerts = {};
        results.forEach(r => { if ((r.status === 'unattributed' || r.status === 'attributed') && !_radarBlockedIdx(r.key)) S.activeAlerts[r.key] = r; });
        /* v497: 回填sessionStorage里30分钟内的AI归因结果(刷新页面不丢失) */
        try { aiRestore(); } catch (e) {}
        if (S.tab === 'radar') renderRadar(results, inst);
        else syncAlerts(inst);
      },
      onAlert: (r) => {
        /* v823【P1 通知兜底】休市指数/美债一律拦截（r.key 为 mock 等未知键不拦） */
        if (r && r.key && _radarBlockedIdx(r.key)) return;
        /* v197：网页内深红 .toast 浮窗已下线（用户口径「黑色弹窗」）。
         * 异动只保留顶部粉色 alarm 横幅 + 系统通知栏那条通知，
         * 不再同一件事弹两个网页浮窗。新闻驱动异动同样不弹全屏黑天鹅。 */
        /* v497: 先发起AI归因(拿Promise给通知栏2.5s合并),再0ms渲染页面卡片。
         * 本地newsCause()仍0ms占位;AI命中后原地升级卡片,失败静默不影响报警。 */
        var _aiP = null;
        try { _aiP = requestAnomalyAI(r, false, true); } catch (e) {}
        if (!(r && r.kind === 'news')) showAlarm(r, _aiP);
        if (S.tab === 'set') renderSettings();
      }
    });
    radar.setThresholdScale(S.thrScale);
    radar.start(20000);
    /* v497①【切回前台即时唤醒】原生onResume已调forceScan,但有15s节流;
     * 这里前端补一个5s节流的visibilitychange唤醒,消除切回时的等待感。 */
    var _lastWake = Date.now();
    try {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) return;
        var now = Date.now();
        if (now - _lastWake < 5000) return;   // 5s节流,避免与原生forceScan重复
        _lastWake = now;
        try { aiRestore(); } catch (e) {}     // 回前台回填AI归因(刷新/后台期间的结果)
        try { if (w.__forceAnomalyScan) w.__forceAnomalyScan(); } catch (e) {}
      });
    } catch (e) {}
    /* v497①【模拟归因入口】控制台 w.__mockAnomalyExplain(name,dir,chg) 手动模拟一次异动归因,
     * 亲眼验证归因状态流转+通知栏2.5s合并效果(不改生产数据,纯前端模拟)。 */
    try {
      w.__mockAnomalyExplain = function (name, dir, chg) {
        name = name || '黄金'; dir = dir || 'down'; chg = chg == null ? -3.2 : chg;
        var mock = { key: '__mock__', name: name, kind: 'mock', chg: chg,
          status: 'unattributed', statusCls: 'watch' };
        /* v505: 测试快讯只放局部数组,绝不进S.news(此前unshift进真实池被poolSync
         * 持久化到localStorage,导致假新闻显示在信息流且重启不消失)。
         * 用 mockNews 临时替换 S.news 供 collectRawNews 捞取,调用后立即恢复。 */
        var savedNews = S.news;
        var now = Date.now();
        S.news = [
          { id: '__mock_n1', title: '美联储宣布加息25个基点，美元指数走强', live: true, ts: now - 60000,
            level: 'S', direct: [{ k: '__mock__' }], us: [], cn: [], hk: [] },
          { id: '__mock_n2', title: '美国CPI数据超预期升至3.5%', live: true, ts: now - 120000,
            level: 'A', direct: [], us: [], cn: [], hk: [] }
        ];
        S.activeAlerts = S.activeAlerts || {};
        S.activeAlerts[mock.key] = mock;
        try { aiReuseOrFetch(mock); } catch (e) {}   // v501: 先试复用缓存归因
        var p = mock._aiReused ? null : requestAnomalyAI(mock, true);  // 复用则不调AI
        // 同步部分已执行完(collectRawNews已捞到测试快讯),立即恢复真实新闻池
        try { S.news = savedNews; } catch (e) {}
        showAlarm(mock, p);                      // 触发通知栏2.5s合并
        // AI异步回调里若再读S.news已是真实池(归因摘要已随job保存,不依赖S.news)
        if (S.tab === 'radar') { try { renderRadar(Object.values(radar.state), radar); } catch (e) {} }
        return { mock: mock, promise: !!p };
      };
    } catch (e) {}
    /* v201：WebView 原生下拉刷新有时会整页重载（前端 preventDefault 拦不住），
     * 重载后 S.tab 默认回 'feed'，用户就被甩回首页。这里等 radar 等依赖都就绪后，
     * 把重载前的 tab 原地恢复 —— 在矩阵/事件/行情页下拉也不再跳页。 */
    try {
      const lastTab = sessionStorage.getItem('mm_last_tab');
      if (lastTab && lastTab !== 'feed' && $('#view-' + lastTab)) switchTab(lastTab);
    } catch (e) {}

    // 调试/自检句柄：让用户能在控制台直接查看当前每个品种的实际阈值、
    // 阈值来源与历史画像，便于核对「为什么这条会亮/不亮」
    window.__radar = radar;
    // 归因分类是「不许拿结果当原因」的核心规则，暴露出来便于逐条用例核对
    window.__newsKind = newsKind;
    window.__newsEchoOnly = newsEchoOnly;
    // 预警措辞是「口径正确性」的关键，单独暴露出来便于逐条用例核对
    window.__alarmWords = alarmWords;
    window.__state = S;
    // 折叠口径自检句柄：同一商品 12h 母卡的分组与切窗，便于逐条用例核对
    window.__fold = { eventKeyOf, foldEvents, foldByTopic, commodityKeyOf, renderFeed, CM_WINDOW };
    window.__pull = { pullRefresh, bindPullRefresh, PULL_TRIGGER };
    /* 标红口径自检句柄：统计池子里有多少条带平台红标（含各源分布），
     * 用来确认「只跑标红」这一刀到底切掉了什么，不必翻 localStorage。 */
    window.__red = {
      passRed: passRed,
      /* v830：仅标红快捷开关自检句柄（默认态 / 重绘 / 模拟点击） */
      gradeDefaults: gradeDefaultRedOnly,
      toggle: toggleRedOnly,
      render: renderSNR,
      stat: () => {
        const since = Date.now() - 24 * 3600 * 1000;
        const all = S.news.filter(n => n.ts >= since);
        const reds = all.filter(n => n.important);
        const by = {}, allBy = {}, byLevel = {}, allByLevel = {};
        all.forEach(n => {
          const k = String(n.src || '').split(' / ')[0];
          allBy[k] = (allBy[k] || 0) + 1;
          if (n.important) by[k] = (by[k] || 0) + 1;
          const lv = String(n.level || '?').toUpperCase();
          allByLevel[lv] = (allByLevel[lv] || 0) + 1;
          if (n.important) byLevel[lv] = (byLevel[lv] || 0) + 1;
        });
        return {
          redOnly: S.redOnly,
          gateOn: redGateOn(),
          grade: S.grade,
          in24: all.length,
          red: reds.length,
          kept: all.filter(passRed).length,
          visible: all.filter(n => passRed(n) && matchFilter(n)).length,
          bySrc: by,
          allBySrc: allBy,
          redByLevel: byLevel,
          allByLevel: allByLevel,
          noLevel: all.filter(n => !n.level).length,
        };
      },
    };
    // 原生壳点通知 / 常驻服务「通知设置」时，就地切到设置页（不整页重载）
    window.__switchTab = switchTab;
    // 弹层句柄：便于自检脚本直接打开/关闭某个弹层，核对「点任意处关闭」的行为
    window.__openSheet = openSheet;
    window.__closeSheet = closeSheet;
    window.__openNews = openNews;
    /* v288：原生通知点击路由。s→那条新闻；anom/price→对应品种行情详情（分时图）。
     * v519【通知跳转必达】用户实测点通知没跳。链路审计：原生 notifyRoute→PendingIntent
     * →captureRoute→onNewIntent→__notifyRoute 完整，H5 单测 __notifyRoute('anom','BTC')
     * 返回 true 且 #sheet.on。真机无响应最可能是详情被上层弹窗(nsheet/lview/keyp)遮住，
     * 或品种未注册导致 openSheet 静默 return。稳健增强（不动既有成功路径）：
     * ① 打开前先关掉所有上层弹窗；② openSheet 内部已置 sheetMode='min' 且按最高
     * z-index+10 置顶；③ 品种未注册时切行情 tab 兜底，不让点击变成"没反应"。
     * 注意 openSheet 成功时无返回值，不能用返回值判成败，改用 U.get + sheet.on。 */
    window.__notifyRoute = function (rtype, rkey) {
      try {
        if (!rkey) return false;
        rkey = String(rkey);
        /* ① 清掉可能盖住详情/新闻的上层弹层 */
        try {
          ['.nsheet.on', '.lview.on', '.keyp.on', '.pk.on', '.smodal.on'].forEach(function (sel) {
            var el = document.querySelector(sel);
            if (el) {
              var btn = el.querySelector('[data-close],.sh-x,.nsheet-x,.lview-x,.pk-x,.smodal-x,.close');
              if (btn && typeof btn.click === 'function') btn.click();
              else el.classList.remove('on');
            }
          });
        } catch (e0) {}
        if (rtype === 's') {
          if (typeof openNews === 'function') { openNews(rkey); return true; }
          return false;
        }
        if (rtype === 'anom' || rtype === 'price') {
          var known = (typeof U !== 'undefined' && U.get) ? !!U.get(rkey) : true;
          if (!known) { try { switchTab('market'); } catch (e2) {} return false; }
          if (typeof openSheet === 'function') {
            openSheet(rkey);                    // 内部置 sheetMode='min' + 最高 z-index
            return true;
          }
        }
      } catch (e) {}
      return false;
    };
    // 事件页的实时报价与渲染句柄，便于核对「卡片上的实时值到底取自哪
    window.__quoteHub = QuoteHub;
    window.__event = { eventQuoteKeys, eventMetricBar, eventCardHTML, eventDetailHTML,
      renderEvent, eventNews, relTime, ageText, evNarrativeHTML, eventAutoHeadline,
      refreshEvRelTimes, lastCheck: () => _evLastCheck,
      /* v825：72h 宏观日历倒计时（渲染层动态合并）验证句柄 */
      macroCdText, macroCalRowsHTML, mergeMacroCdRows, ensureMacroCalendar, _macroCal };
    /* v349：相对时间自己走（「刚刚 → 1 分钟前 → 2 分钟前」），
     * 只改文字不重建 DOM，卡片在两次重绘之间也能看出是活的。 */
    setInterval(refreshEvRelTimes, 30000);

    setInterval(() => { QuoteHub.refresh(allNewsKeys().slice(0, 12)); }, 60000);
    /* v242：v241 的 15 秒 force 全量轮询会和缩略图的 intraday 请求抢东财连接，
     * 一旦 intraday 失败又被永久缓存 null，整页缩略图就都变成灰块。
     * 「上次」标签的真正根因是 paintQuote 没清 snap 类，跟刷新频率无关，
     * 所以这里退回温和轮询：25 秒、按 TTL 自然过期、不强制全量。
     * 既把报价从 120 秒提到 25 秒，又不额外制造请求压力。 */
    setInterval(() => {
      if (document.hidden) return;
      /* v380：矩阵（radar）tab 也刷报价 —— 原来只在行情页刷，矩阵页报价缓存
       * 过期/缺失 → 卡片涨跌幅用 bars 旧数据，与行情对不上（用户实测）。 */
      if (S.tab === 'market') QuoteHub.refresh(mktCatKeys().filter(k => U.get(k)));
      else if (S.tab === 'radar') QuoteHub.refresh((U.RADAR || []).map(x => x.k).filter(k => U.get(k)));
    }, 25000);
    /* v284：报价停止更新时，「延迟」标记要能自动亮起来 —— 只重画缓存，不发请求 */
    setInterval(() => {
      if (S.tab !== 'market' || document.hidden) return;
      QuoteHub.repaintAll();
      /* v599【缩略图颜色不跟涨跌】用户 11-26 01:50 截图：Anthropic +2.51%
       * (数字红)但缩略图绿——缩略图只在分时数据加载时着色一次(q.pct 当时还是
       * 昨收负值/未到)，之后报价翻红也不重画。这里随报价重绘(15s)同步颜色：
       * 只换 SVG 的 .up/.down/.flat class，不重画折线、不发任何请求。 */
      try {
        document.querySelectorAll('#marketBody svg.mk-sp[data-mksp]').forEach(svg => {
          const q = QuoteHub.get(svg.dataset.mksp);
          if (!q || q.pct == null) return;
          const pct = +q.pct;
          const tone = Math.abs(pct) < 0.005 ? 'flat' : (pct > 0 ? 'up' : 'down');
          if (svg.classList.contains(tone)) return;
          svg.classList.remove('up', 'down', 'flat');
          svg.classList.add(tone);
          /* 渐变 stop 用 currentColor，换 class 即自动跟随，无需改 defs */
        });
      } catch (eSpColor) { /* 颜色同步失败不影响报价重绘 */ }
    }, 15000);
    /* v242：残留占位符定时补拉。任何一次网络抖动都能自愈，不必等 120 秒整页重绘。 */
    setInterval(() => {
      if (S.tab !== 'market' || document.hidden || !mktSparkOn) return;
      if (!document.querySelector('.mk-sp-ph[data-mksp]')) return;
      fillMkSparks();
    }, 12000);
    setInterval(() => { if (S.tab === 'market') renderMarket(); }, 120000);
    /* 盘前/盘后价 60 秒刷一次：延展时段成交稀、变化快，
     * 等 120 秒整页重绘太慢；这里只就地改那一行，不重排列表。 */
    setInterval(() => { if (S.tab === 'market') refreshExt(S.watch); }, 60000);
    // 交易时段重算：v753 P0f 由「30s 全量清缓存」改「分片轮转」——每次只清 1/3，
    // 摊薄每 30s 一次的全量 Session 重算尖峰（Intl 已缓存，重算为纯内存，仍削峰值）。
    let _sessShard = 0;
    setInterval(() => {
      markTask('session30s重算');
      try {
        const ks = Object.keys(S.session);
        if (!ks.length) return;
        const step = Math.max(1, Math.ceil(ks.length / 3));
        const off = (_sessShard++ % 3) * step;
        for (let i = off; i < ks.length && i < off + step; i++) delete S.session[ks[i]];
      } catch (e) { /* 分片清理异常不影响主流程 */ }
    }, 30000);

    /* v872 P0-3：先置「进场定位」标记，再立即首轮 pollFlash(true)（绕开 18s cache /
     * 源级缓存），首屏 hydrate 旧池渲染保留标记、拉回最新后 renderFeed 固定顶部并清标记。 */
    _wantTopOnNextFeed = true;
    pollFlash(true);
    /* v782【新闻轮询·回前台双保险唤醒 + 时间跳变兜底】
     * ① 25s 轮询记录上次 tick 时间戳，若本次距上次 >45s（刚从系统后台冻结
     *    醒来，Android WebView onPause 冻 setInterval、且可能不派发 visibilitychange），
     *    立即强制执行 pollFlash(true) 拿最新——无需改壳。
     * ② visibilitychange / focus / pageshow 三监听回前台触发带 6s 节流的
     *    pollFlash(true)，双保险覆盖「后台回前台 / 杀重开即见最新」。 */
    let _lastPollTick = Date.now();
    let _lastWakeAt = 0;
    function _pollTickGuarded() {
      const _now = Date.now();
      if (_now - _lastPollTick > 45000) {
        _lastPollTick = _now;
        /* v872 P0-3：后台冻结醒来若正停在快讯页，回顶并允许本轮 renderFeed 固定顶部 */
        if (S.tab === 'feed') {
          _wantTopOnNextFeed = true;
          try { window.scrollTo(0, 0); } catch (eTopWakeTick) {}
        }
        pollFlash(true);      // 时间跳变兜底：直接从后台冻结醒来 → 强制真抓
        return;
      }
      _lastPollTick = _now;
      pollFlash();
    }
    function _wakePoll() {
      const _now = Date.now();
      if (_now - _lastWakeAt < 6000) return;   // 6s 节流，防与 setInterval 重叠并发
      _lastWakeAt = _now;
      /* v783：后台切回时若当前在新闻页，滚到顶部（最新一条）+ 置标记，
       * 让 pollFlash(true) 拉回新数据后的 renderFeed 跳过 pin、固定顶部。 */
      if (S.tab === 'feed') {
        _wantTopOnNextFeed = true;
        try { window.scrollTo(0, 0); } catch (eTopWake) {}
      }
      pollFlash(true);
    }
    /* v872 P0-3：预留 APK 壳 onResume 直调钩子（本轮纯 H5 先暴露，壳暂不改） */
    w.__onAppResume = function () { try { _wakePoll(); } catch (e) {} };
    setInterval(_pollTickGuarded, 25000);
    try {
      document.addEventListener('visibilitychange', () => { if (!document.hidden) _wakePoll(); });
      window.addEventListener('focus', () => _wakePoll());
      window.addEventListener('pageshow', (ev) => { if (ev && ev.persisted) _wakePoll(); });
      /* v872 P0-3：不再在 touchstart 时无条件清「进场定位」标记——刚打开碰一下屏
       * 不应丢掉回顶豁免；只保留用户真正向下滚动（scrollY>20）后清标记、恢复 pin。 */
      window.addEventListener('scroll', () => { if (window.scrollY > 20) _wantTopOnNextFeed = false; }, { passive: true });
    } catch (eWake) {}
    bindPullRefresh();   // v101：接管浏览器原生下拉（整页重载 → 只拉最新新闻）

    // 启动 2 秒后主动探一遍四个数据通道，让设置页的
    // 「在线 / 异常 / 待连接」立刻是真实状态，而不是一直挂着「待连接」。
    // 链上价平时只有休市才调用，不主动探的话永远不知道通不通。
    setTimeout(() => {
      if (!w.API || typeof w.API.probeSources !== 'function') return;
      markTask('通道探测probeSources');
      w.API.probeSources().then(r => {
        S.probe = r;
        if (S.tab === 'set') renderSettings();
      }).catch(() => {});
    }, 2000);
    setInterval(() => {
      if (!w.API || typeof w.API.probeSources !== 'function') return;
      markTask('通道探测probeSources');
      w.API.probeSources().then(r => {
        S.probe = r;
        if (S.tab === 'set') renderSettings();
      }).catch(() => {});
    }, 5 * 60 * 1000);

    // 首屏（缓存）已经画完，再在后台补「过去 24 小时」—— 不阻塞渲染
    setTimeout(startBackfill, 1200);

    setTimeout(showSoftSBanner, 1500);

    /* 从推送通知 / 常驻服务通知点进来（壳内带 &tab=set）→ 直接落在通知设置卡片。
     * 就地切 Tab 失败时原生会退回带这个参数的整页导航，所以两条路径都覆盖。 */
    try {
      const qs = new URLSearchParams(location.search);
      if (qs.get('tab') === 'set') switchTab('set');
      /* v288：通知冷启动带 rtype/rkey → 落地到对应新闻或品种 */
      if (qs.get('rtype') && qs.get('rkey')) {
        setTimeout(() => { try { window.__notifyRoute(qs.get('rtype'), qs.get('rkey')); } catch (e) {} }, 900);
      }
    } catch (e) {}

    // 注册 Service Worker：手机「添加到主屏幕」后能秒开、弱网也不白屏
    // （file:// 协议下浏览器不允许注册，静默跳过即可）
    if ('serviceWorker' in navigator && location.protocol.indexOf('http') === 0) {
      /* v574【发版即时生效】updateViaCache:'none' 强制浏览器每次走网络检查 sw.js ——
       * 默认策略下 sw.js 可能被 HTTP 缓存 24h，旧 SW 会持续用旧 CORE 列表，
       * 这是历次「改了线上没生效、截图还停在旧版本」的系统性根因之一。
       * 注册后立即 update() 主动拉一次，配合 sw.js 里的 skipWaiting+clients.claim，
       * 用户下次打开即是最新版。 */
      navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
        .then(r => { try { r.update(); } catch (e) {} })
        .catch(() => {});
      /* v151：回到前台就主动查一次新版本。
       * 用户反复报「你说的都没改」，实际是 PWA 从后台恢复时不会自动触发
       * SW 更新检查，页面一直停在旧缓存（截图里版本戳 v148，线上早已 v150）。
       * 这里在 visibilitychange 恢复时 update()，新 SW 接管后重载一次。 */
      try {
        const checkUpd = () => {
          /* v61：先做一次「页面版本 vs sw.js 版本」比对 —— 不一致就清缓存重载。
           * 这一步比 reg.update() 更关键：SW 更新只在导航时触发，
           * 从后台恢复的场景下永远等不到，用户就一直卡在旧包。 */
          try { syncVerPill(); } catch (e) {}
          const r = navigator.serviceWorker.controller && navigator.serviceWorker.getRegistration
            ? navigator.serviceWorker.getRegistration() : null;
          (r && r.catch ? r : Promise.resolve(null)).then(reg => {
            if (!reg) return;
            if (reg.waiting) { try { sessionStorage.setItem('mm_sw_pending', '1'); } catch (e) {} }
            if (reg.update) reg.update();
          }).catch(() => {});
        };
        d.addEventListener('visibilitychange', () => { if (!d.hidden) checkUpd(); });
        w.addEventListener('focus', checkUpd);
        setTimeout(checkUpd, 8000);
        /* 新 SW 接管后自动刷一次（只刷一次，避免死循环）。
         * 首次安装时 controllerchange 也会触发，此时页面本来就是最新版，
         * 靠 hadController 把它排除掉。
         * v365：去掉 mm_sw_pending 时序条件 —— 真实事故：reg.waiting 的存在
         * 与 controllerchange 之间是竞态（checkUpd 恰好没赶上 waiting 窗口
         * 就永远不 reload），用户手机因此连卡 v361/v362 三轮「改了还是有」。
         * 新 SW activate 必然触发一次 controllerchange，reload 后新页面的
         * controller 就是新 SW，不会再触发 —— 无死循环。 */
        const hadController = !!navigator.serviceWorker.controller;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (!hadController) return;
          /* v415：同样带 buster 换 URL，避免 WebView HTTP 缓存回吐旧 index。
           * 优先用 syncVerPill 已写入的目标版本，取不到就用时间戳兜底。 */
          let v = '';
          try { v = sessionStorage.getItem('mm_ver_fix') || ''; } catch (e) {}
          hardReloadWithBuster(v);
        });
      } catch (e) {}
    }
  }

  /* ============ v266：赚钱效应工具条（主站原生控制，iframe 只出内容） ============ */
  function effectPost(msg) {
    try {
      const f = $('#effectFrame');
      if (f && f.contentWindow) f.contentWindow.postMessage(msg, '*');
    } catch (e) {}
  }
  let _effCompareOn = false;
  function toggleEffectFS() {
    const f = $('#effectFrame');
    if (!f) return;
    if (d.fullscreenElement || d.webkitFullscreenElement) {
      try { (d.exitFullscreen || d.webkitExitFullscreen || function () {}).call(d); } catch (e) {}
      return;
    }
    /* 顶层文档对 iframe 元素发起全屏 → WebView 走 onShowCustomView，
     * 比 iframe 内部自己 requestFullscreen 可靠；同时锁横屏。 */
    try {
      const req = f.requestFullscreen || f.webkitRequestFullscreen;
      if (req) req.call(f);
    } catch (e) {}
    try { if (w.NativePulse && w.NativePulse.setLandscape) w.NativePulse.setLandscape(true); } catch (e) {}
    _tryLockLandscape(2);
    const fb = $('#effFull'); if (fb) fb.textContent = '退出';
  }
  /* 底栏高度写死 64 会多留 20px 空白：直接量 tabbar 顶边，
   * 把「视口高 - 顶边」写进 --tabHReal，含安全区，一次算准。 */
  function syncEffectH() {
    try {
      const t = $('#tabs');
      if (!t) return;
      const h = Math.max(44, Math.round(w.innerHeight - t.getBoundingClientRect().top));
      d.documentElement.style.setProperty('--tabHReal', h + 'px');
    } catch (e) {}
  }
  function initEffectBar() {
    markTask('赚钱效应initEffectBar');
    syncEffectH();
    setTimeout(syncEffectH, 300);
    w.addEventListener('resize', syncEffectH);
    try { if (w.visualViewport) w.visualViewport.addEventListener('resize', syncEffectH); } catch (e) {}
    const cmp = $('#effCompare'), full = $('#effFull');
    if (cmp) cmp.onclick = () => {
      _effCompareOn = !_effCompareOn;
      effectPost({ mm_compare: _effCompareOn });
      cmp.classList.toggle('on', _effCompareOn);
      /* v521：对比指数下拉仅对比模式可见（sse 内 header 在 embed 下被隐藏，放这里） */
      d.body.classList.toggle('eff-cmp-on', _effCompareOn);
    };
    /* v524：自定义下拉——按钮展开菜单，点选项切换并转发给 iframe */
    const idxBox = $('#effIdx'), idxBtn = $('#effIdxBtn'), idxMenu = $('#effIdxMenu');
    if (idxBtn && idxMenu) {
      idxBtn.onclick = (e) => {
        e.stopPropagation();
        const open = idxBox.classList.toggle('open');
        idxBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      };
      Array.prototype.forEach.call(idxMenu.querySelectorAll('button[data-v]'), (b) => {
        b.onclick = (e) => {
          e.stopPropagation();
          const key = b.dataset.v, label = b.textContent.trim();
          idxBtn.innerHTML = label + ' <i class="caret">▾</i>';
          Array.prototype.forEach.call(idxMenu.querySelectorAll('button'), (x) => x.classList.remove('on'));
          b.classList.add('on');
          idxBox.classList.remove('open');
          idxBtn.setAttribute('aria-expanded', 'false');
          effectPost({ mm_compare_index: key });
        };
      });
      d.addEventListener('click', () => {
        idxBox.classList.remove('open');
        idxBtn.setAttribute('aria-expanded', 'false');
      });
    }
    if (full) full.onclick = toggleEffectFS;
    w.addEventListener('message', (e) => {
      /* v768：message 回调包 _syncTimed 封死盲区（跨 iframe 通信数据处理） */
      _syncTimed('msg:iframe', () => {
        const m = e.data || {};
        if (typeof m.mm_compare_state === 'boolean') {
          _effCompareOn = m.mm_compare_state;
          if (cmp) cmp.classList.toggle('on', _effCompareOn);
          d.body.classList.toggle('eff-cmp-on', _effCompareOn);
        }
        if (m.mm_theme_req) effectPost({ mm_theme: S.theme });
        if (m.mm_status) {
          const st = $('#effStatusText'), dot = $('#effDot');
          if (st) st.textContent = m.mm_status.text || '';
          if (dot) dot.classList.toggle('old', !m.mm_status.fresh);
        }
      });
    });
    d.addEventListener('fullscreenchange', () => {
      const on = !!(d.fullscreenElement || d.webkitFullscreenElement);
      if (full) full.textContent = on ? '退出' : '全屏';
      if (!on) {
        try { if (w.NativePulse && w.NativePulse.setLandscape) w.NativePulse.setLandscape(false); } catch (e) {}
      }
      /* v272：系统全屏进出都重算哨兵，保证返回键按一次层级就对齐 */
      setTimeout(() => { try { bkSync(); } catch (e) {} }, 60);
    });
  }

  /* v754【P0i 主线程阻塞探针】弃 rAF 长帧监控（180s 后停 + 不可见暂停，漏掉 2~3 分钟后
   * 的十几秒卡死）。改用全程常驻 setInterval(100ms) 漂移探针：主线程被同步任务占住期间
   * 定时器回调不执行，解冻后下一次回调的 drift = 实际执行时刻 - (上次时刻+100) 即为阻塞
   * 时长。drift>=3000 记一次阻塞事件（次数 n / 最大 max ms / 距启动秒 at / 当时任务 task）。
   * 相比 rAF：①无窗口上限全程有效；②页面不可见时 setInterval 仍被节流为≥1s 触发但不会停，
   *   且真机卡死都发生在可见态；③主线程真被占死时 rAF 与 interval 都停，但 interval 解冻
   *   后必触发一次带回完整 drift，rAF 解冻后 loop 可能已因超窗口而终止。 */
  function startBlockMonitor() {
    try {
      const st = { n: 0, max: 0, at: 0, task: '' };
      w.__mpBlocks = st;
      const t0 = Date.now();
      let lastTick = Date.now();
      const tick = () => {
        try {
          const now = Date.now();
          /* v755 P0m：页面切后台（document.hidden）时暂停计漂移——Android WebView 后台
           * setInterval 被节流甚至暂停，切回前台后第一个 tick 会把「后台时长」误算成
           * drift 巨值 → 误报卡顿。hidden 时直接重置基准并返回。 */
          if (d.hidden) { lastTick = now; return; }
          const drift = now - (lastTick + 100);
          if (drift >= 3000) {
            st.n++;
            /* v765：捕获阻塞瞬间拍「卡前请求」快照（最近 3 条已完成 fetch） */
            try { w.__mpBlockFetches = (w.__mpLastFetches || []).slice(-3); } catch (eBf) {}
            if (drift > st.max) {
              st.max = Math.round(drift);
              st.at = Math.round((now - t0) / 1000);   // 距启动秒数（墙钟）
              /* v758：task 归属用时间戳判定——阻塞窗口内设置的 task 才可信
               * （taskAge <= drift + 容差），阻塞前残留的旧 task 判 idle。 */
              const _ta = w.__mpLastTaskAt || 0;
              const _age = now - _ta;
              st.task = (_age <= drift + 500)
                ? (w.__mpLastTask || w.__mpLastPhase || '')
                : 'idle(非打点任务)';
            }
            /* P0j：>=5000ms 阻塞 → 角标变红提示「已抓到卡顿」 */
            if (drift >= 5000) { try { flagBlockBadge(); } catch (e) {} }
          }
          lastTick = now;
        } catch (e) {}
      };
      /* v758：探针用原始 setInterval（不被包装），避免每次 tick 覆盖 __mpLastTask */
      (w.__mpRawSetInterval || w.setInterval)(tick, 100);
      /* v755 P0m：切回前台时重置基准，确保后台时长绝不计入 drift（双保险） */
      try {
        d.addEventListener('visibilitychange', () => {
          if (!d.hidden) lastTick = Date.now();
        });
      } catch (e) {}
    } catch (e) {}
  }

  /* v833：删除左下角诊断角标/面板（#mpShellDiag）。旧实现是 12px 圆点 + 点击展开长诊断面板，
   * 展开后无法可靠收起、且只记录不定位根因（用户反馈「没有什么用」）。
   * 阻塞探针 startBlockMonitor 仍保留，只在内存里记录 __mpBlocks / __mpBlockEvent 供源码级排查，
   * 不再创建任何 DOM 元素、不再渲染任何可见角标或面板。 */
  function flagBlockBadge() {
    try {
      w.__mpBlocked = true;
      try {
        const st = w.__mpBlocks;
        if (st) {
          w.__mpBlockEvent = {
            at: st.at, ms: st.max,
            task: st.task || w.__mpLastTask || w.__mpLastPhase || ''
          };
        }
      } catch (eEv) {}
    } catch (e) {}
  }
  const _start = () => {
    _wrapNativePulse();   // v761：桥接耗时监控（须在 boot 前包装，覆盖 boot 内的桥调用）
    boot(); initEffectBar();
    /* v833：阻塞探针保留（只在内存记录 __mpBlocks / __mpBlockEvent，供源码级排查）；
     * 左下角诊断角标与诊断面板（#mpShellDiag / renderShellDiag）已整体删除，不再挂任何可见角标。 */
    try { startBlockMonitor(); } catch (e) {}
    /* v358：启动 1.2s 后后台预热 VIX 的 CNBC 报价 + 1D 分钟线（仅 2 个请求，
     * 与东财无关、不影响行情风控）；点进 VIX 详情时直接命中缓存，不再等冷启动。 */
    setTimeout(() => { try { w.API && w.API.warmVix && w.API.warmVix(); } catch (e) {} }, 1200);
    /* v773【启动期防膨胀】冷启动完成 15s 后在空闲回调里做一次性缓存瘦身：
     * 删废弃键 + 快讯池 72h 裁剪 + 去重映射条数上限。低优先级、不阻塞首屏、绝不碰用户数据。 */
    setTimeout(() => {
      const run = () => {
        try { if (w.MPAccount && typeof w.MPAccount.autoHygiene === 'function') w.MPAccount.autoHygiene(); } catch (e) {}
      };
      try {
        if (w.requestIdleCallback) w.requestIdleCallback(run, { timeout: 2000 });
        else run();
      } catch (e) { run(); }
    }, 15000);
  };
  if (d.readyState === 'loading') d.addEventListener('DOMContentLoaded', _start);
  else _start();
})(window, document);
