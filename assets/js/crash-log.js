/* ============================================================
 * crash-log.js — 崩溃日志兜底（v670）
 * ------------------------------------------------------------
 * 用户原话（2026-12-05）：
 *   「通知栏就是崩溃了 长按可以复制 但是我变成单点了 因为正常逻辑你看到通知栏
 *     有消息 你都是会去单点的 单点之后这个消息就没有掉了 所以这条崩溃日志我也
 *     没有复制到。一方面单点就可以复制了，另一方面是它直接就复制到我的剪贴板了，
 *     等于是单点是一个兜底。你正常如果发生崩溃了，它应该就直接复制到我手机上。」
 *
 * 做法（不依赖重新打包 APK，改网页即生效）：
 *   1) 捕获 window.onerror / unhandledrejection → 组装一条紧凑报告；
 *   2) **写入 localStorage（保留最近 5 条，带 copied 标记）** —— 这是最关键的一层：
 *      进程被杀、页面重载后日志还在，下次打开立刻能取；
 *   3) 立刻尝试自动复制（Android bridge → navigator.clipboard → execCommand 兜底）；
 *   4) 底部出现常驻条：「⚠️ 崩溃日志已记录　点此复制」。**单点即复制**（有用户手势，
 *      剪贴板一定放行），复制成功变「✓ 已复制」再自动消失；长按同样复制（兼容旧习惯）。
 *   5) 心跳：每 20s 写一次 mm_beat；若下次启动发现上次心跳异常中断（>45s 且 <10min），
 *      说明是「无 JS 报错的进程级崩溃」（WebView renderer / OOM / 被系统杀），
 *      也补一条日志，避免"什么都没留下"。
 * ============================================================ */
(function (w, d) {
  'use strict';

  var KEY = 'mm_crash_log';
  var BEAT = 'mm_beat';
  var MAX = 5;

  function ver() {
    try {
      var m = d.querySelector('meta[name="app-version"]');
      if (m && m.content) return m.content;
      if (w.APP_VER) return String(w.APP_VER);
      var s = d.querySelector('script[src*="assets/js/app.js?v="]');
      if (s) {
        var mm = /[?&]v=([0-9]+)/.exec(s.getAttribute('src') || '');
        if (mm) return 'v' + mm[1];
      }
    } catch (e) {}
    return '';
  }

  function read() {
    try {
      var a = JSON.parse(w.localStorage.getItem(KEY) || '[]');
      return Array.isArray(a) ? a : [];
    } catch (e) { return []; }
  }

  function write(a) {
    try { w.localStorage.setItem(KEY, JSON.stringify(a.slice(-MAX))); } catch (e) {}
  }

  var KIND_CN = { 'js-error': '脚本报错', 'unhandled-rejection': '异步异常',
                  'process-kill': '上次异常退出', 'error': '异常' };

  /* v673【时区修正】toISOString() 是 UTC；用户在睡觉却显示"早上5点"就是这个坑。
   * 全部改为北京时间（UTC+8），与设备本地一致。 */
  function bj(ts) {
    var d = ts ? new Date(ts) : new Date();
    return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
  }

  function pack(msg, stack, kind) {
    return {
      t: bj(),
      kind: kind || 'error',
      msg: String(msg == null ? '' : msg).slice(0, 300),
      stack: String(stack == null ? '' : stack).slice(0, 1600),
      ver: ver(),
      ua: String(navigator.userAgent || '').slice(0, 180),
      url: String(w.location && w.location.href || '').slice(0, 200),
      copied: false
    };
  }

  function text(e) {
    return [
      '[MACRO PULSE 崩溃日志]',
      '时间: ' + e.t,
      '类型: ' + e.kind,
      '版本: ' + (e.ver || '未知'),
      '地址: ' + e.url,
      'UA: ' + e.ua,
      '',
      e.msg,
      '',
      e.stack
    ].join('\n');
  }

  /* ---------- 剪贴板：三条通道，任一成功即可 ---------- */
  function copyViaTextarea(t) {
    try {
      var el = d.createElement('textarea');
      el.value = t;
      el.setAttribute('readonly', '');
      el.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      d.body.appendChild(el);
      el.select();
      try { el.setSelectionRange(0, t.length); } catch (e) {}
      var ok = d.execCommand && d.execCommand('copy');
      d.body.removeChild(el);
      return !!ok;
    } catch (e) { return false; }
  }

  function copyText(t) {
    return new Promise(function (res) {
      var done = false;
      function fin(ok) { if (!done) { done = true; res(!!ok); } }
      try {
        /* ① 壳内原生桥（若 APK 后续加了 MPCopy，自动走这条，最稳） */
        if (w.MPCopy && typeof w.MPCopy.copy === 'function') {
          try { w.MPCopy.copy(t); return fin(true); } catch (e) {}
        }
        /* ② 标准剪贴板 */
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(t).then(function () { fin(true); },
            function () { fin(copyViaTextarea(t)); });
          /* 某些 WebView 的 Promise 永不 settle，400ms 后用旧 API 兜底 */
          w.setTimeout(function () { fin(copyViaTextarea(t)); }, 400);
          return;
        }
        /* ③ 旧 API */
        fin(copyViaTextarea(t));
      } catch (e) { fin(false); }
    });
  }

  /* ---------- 底部常驻条：单点即复制 ---------- */
  var bar = null;
  var current = null;
  var hideTimer = 0;

  function ensureBar() {
    if (bar && bar.isConnected) return bar;
    bar = d.createElement('div');
    bar.id = 'mpCrashBar';
    bar.innerHTML = '<span class="mpc-msg"></span><b class="mpc-act">点此复制</b><i class="mpc-x">×</i>';
    d.body.appendChild(bar);
    var act = bar.querySelector('.mpc-act');
    var x = bar.querySelector('.mpc-x');
    act.addEventListener('click', function (ev) {
      ev.stopPropagation();
      doCopy();
    });
    /* 整条可点，等同单点复制 */
    bar.addEventListener('click', function (ev) {
      if (ev.target === x) return;
      doCopy();
    });
    /* 长按也复制（兼容用户原有习惯） */
    bar.addEventListener('contextmenu', function (ev) { ev.preventDefault(); doCopy(); });
    x.addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (current) current.dismissed = true;
      persist();
      hideBar(0);
    });
    return bar;
  }

  function persist() {
    var a = read();
    if (!current) return;
    var idx = -1;
    for (var i = a.length - 1; i >= 0; i--) {
      if (a[i].t === current.t && a[i].msg === current.msg) { idx = i; break; }
    }
    if (idx >= 0) a[idx] = current; else a.push(current);
    write(a);
  }

  function showBar(e, label) {
    current = e;
    ensureBar();
    bar.querySelector('.mpc-msg').textContent = label || '崩溃日志已记录';
    bar.querySelector('.mpc-act').textContent = '点此复制';
    bar.classList.add('on');
    if (hideTimer) { w.clearTimeout(hideTimer); hideTimer = 0; }
  }

  function hideBar(ms) {
    if (!bar) return;
    if (hideTimer) { w.clearTimeout(hideTimer); hideTimer = 0; }
    var go = function () { bar.classList.remove('on'); };
    if (ms > 0) hideTimer = w.setTimeout(go, ms); else go();
  }

  function doCopy() {
    if (!current) return;
    var t = text(current);
    copyText(t).then(function (ok) {
      if (!bar) return;
      if (ok) {
        current.copied = true;
        persist();
        bar.querySelector('.mpc-msg').textContent = '已复制到剪贴板';
        bar.querySelector('.mpc-act').textContent = '✓';
        hideBar(2600);
      } else {
        /* 剪贴板被拒（极少数 WebView）→ 明确告诉用户可以长按选中复制 */
        bar.querySelector('.mpc-msg').textContent = '复制被系统拒绝，请长按本条选中复制';
        bar.querySelector('.mpc-act').textContent = '再试一次';
      }
    });
  }

  /* ---------- 记录 ---------- */
  function record(msg, stack, kind) {
    var e = pack(msg, stack, kind);
    var a = read();
    a.push(e);
    write(a);
    /* v692【去掉底部横条】用户明确要求不要弹窗/横条打扰：异常只静默复制 + 通知栏。
     * 报告仍写 localStorage（MPCrash.list 可查），仅不展示 UI。 */
    /* 立刻尝试自动复制（原生 MPCopy 桥前台免手势，通常直接成功） */
    copyText(text(e)).then(function (ok) {
      if (!ok) return;
      e.copied = true;
      var b = read();
      for (var i = b.length - 1; i >= 0; i--) {
        if (b[i].t === e.t && b[i].msg === e.msg) { b[i].copied = true; break; }
      }
      write(b);
      current = null;
    });
    return e;
  }

  /* ---------- 1) JS 运行时错误 ---------- */
  w.addEventListener('error', function (ev) {
    try {
      /* 资源加载失败（img/script）没有 message，别当崩溃刷屏 */
      if (!ev || !ev.message) return;
      var stack = (ev.error && ev.error.stack) || (ev.filename ? (ev.filename + ':' + ev.lineno + ':' + ev.colno) : '');
      record(ev.message, stack, 'js-error');
    } catch (e) {}
  }, true);

  /* ---------- 2) Promise 未处理拒绝 ---------- */
  w.addEventListener('unhandledrejection', function (ev) {
    try {
      var r = ev && ev.reason;
      var msg = (r && (r.message || r.stack)) || String(r || 'unhandledrejection');
      var stack = (r && r.stack) || '';
      record(msg, stack, 'unhandled-rejection');
    } catch (e) {}
  });

  /* ---------- 4) 启动时：把上次没复制走的日志顶出来（单点即复制） ---------- */
  function boot() {
    /* v692：不再弹「上次崩溃日志」横条，静默尝试补复制最近一条未复制的报告。 */
    var a = read();
    for (var i = a.length - 1; i >= 0; i--) {
      if (a[i] && !a[i].copied) {
        current = a[i];
        copyText(text(a[i])).then(function (ok) {
          if (!ok) return;
          var b = read();
          for (var j = b.length - 1; j >= 0; j--) {
            if (b[j].t === a[i].t && b[j].msg === a[i].msg) { b[j].copied = true; break; }
          }
          write(b);
        });
        return;
      }
    }
  }

  if (d.readyState === 'loading') d.addEventListener('DOMContentLoaded', boot);
  else boot();

  w.MPCrash = {
    list: merged,
    h5List: read,
    nativeList: nativeList,
    last: function () { var a = merged(); return a.length ? a[a.length - 1] : null; },
    copyLast: function () { var a = read(); if (!a.length) return Promise.resolve(false); current = a[a.length - 1]; return copyText(text(current)); },
    clear: function () { try { w.localStorage.removeItem(KEY); } catch (e) {} hideBar(0); },
    record: record
  };
})(window, document);
