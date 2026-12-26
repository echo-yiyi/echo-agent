/**
 * 注入沙箱的一段 JS（设计 §5.2）：`h()`、`useState`、`useMemo`、`useEffect`、定时器、`format`、`ui` 对象的沙箱一侧，
 * 以及把组件树摊平成节点表、和上一版比较产出界面补丁的渲染循环。
 *
 * 宿主先 `expose` 一组 `__host_*` 函数和 `__echo_limits`，再求值这段代码；这段代码把它们收进闭包后从全局删掉，
 * 界面块的代码只能经 `ui` 对象和定时器碰到宿主。对外只留 `__echo`（宿主控制器用）。
 *
 * 权限判断（是不是用户点的、能调几次、定时器最短多久）全在宿主一侧：这里的代码和界面块的代码在同一个沙箱里，信不过。
 */
export const PRELUDE = String.raw`
(function () {
  "use strict";
  var g = globalThis;
  var hostSend = g.__host_send, hostNote = g.__host_note, hostCall = g.__host_call,
      hostOpenUrl = g.__host_openUrl, hostToolResult = g.__host_toolResult, hostTool = g.__host_tool,
      hostTimer = g.__host_timer, hostClearTimer = g.__host_clearTimer, hostProblem = g.__host_problem;
  var maxNodes = g.__echo_limits.maxNodes, maxTimers = g.__echo_limits.maxTimers;
  delete g.__host_send; delete g.__host_note; delete g.__host_call;
  delete g.__host_openUrl; delete g.__host_toolResult; delete g.__host_tool;
  delete g.__host_timer; delete g.__host_clearTimer; delete g.__host_problem; delete g.__echo_limits;

  var FRAGMENT = "#fragment";

  function h(type, props) {
    var children = [];
    for (var i = 2; i < arguments.length; i++) children.push(arguments[i]);
    var p = props || {};
    var key = p.key;
    return { $$echo: true, type: type, props: p, children: children, key: key === undefined || key === null ? null : String(key) };
  }

  // ---- 出错：界面保持上一版，原因交给宿主（设计 §5.5） ----
  function errText(e) {
    // 内存用尽时报错本身也可能申请不出来：抛的是 null，或者没有文字的 InternalError（同 quickjs/index.ts 的 errorText）
    if (e === null || (e instanceof InternalError && !e.message)) return "out of memory";
    if (e !== null && typeof e === "object" && typeof e.message === "string") return e.message;
    return String(e);
  }
  function problem(where, e) { hostProblem(where === "" ? errText(e) : where + ": " + errText(e)); }

  // Promise 失败又没人接时报出来（同浏览器的 unhandledrejection）。await 与 .then / .catch 都会取这个对象自己的 then：
  // constructor 换掉之后 await 不再走捷径，也会取它。派生出来的 Promise 接着包，所以 load().then(f) 没写 catch 也报。
  var promiseThen = Promise.prototype.then;
  var NEUTRAL = {};
  Object.defineProperty(NEUTRAL, Symbol.species, { value: Promise });
  function later(n, fn) { promiseThen.call(Promise.resolve(), function () { if (n > 0) later(n - 1, fn); else fn(); }); }
  function track(p) {
    if (!(p instanceof Promise) || Object.prototype.hasOwnProperty.call(p, "then")) return p;
    var handled = false;
    promiseThen.call(p, undefined, function (e) { later(2, function () { if (!handled) problem("", e); }); });
    Object.defineProperty(p, "constructor", { value: NEUTRAL });
    Object.defineProperty(p, "then", { value: function (a, b) { handled = true; return track(promiseThen.call(p, a, b)); } });
    return p;
  }
  /** 跑一段界面块的回调（事件处理、effect、定时器）：抛错报出来，不往外抛；返回的 Promise 失败了也报。 */
  function guarded(where, fn, args) {
    try { return track(fn.apply(null, args)); } catch (e) { problem(where, e); return undefined; }
  }

  // ---- hooks ----
  var store = new Map();      // 组件路径 -> { kinds, values, setters }
  var current = null;          // { slot, index }
  var dirty = false;
  var rendering = false;       // 正在画界面：此刻调到的 ui.send / openUrl / call 不算用户的操作

  function slotFor(path) {
    var s = store.get(path);
    if (!s) { s = { kinds: [], values: [], setters: [] }; store.set(path, s); }
    return s;
  }
  function nextHook(kind) {
    if (current === null) throw new Error("Hooks (useState, useMemo, useEffect) can only be called at the top level of the ui block or of a component function.");
    var s = current.slot, i = current.index++;
    if (i < s.kinds.length && s.kinds[i] !== kind) {
      // hook 序列从这里起变了：丢掉这之后的状态。
      for (var k = i; k < s.kinds.length; k++) if (s.kinds[k] === "effect") cleanup(s.values[k]);
      s.kinds.length = i; s.values.length = i; s.setters.length = i;
    }
    return { s: s, i: i };
  }
  function useState(init) {
    var r = nextHook("state"), s = r.s, i = r.i;
    if (i >= s.kinds.length) {
      s.kinds[i] = "state";
      s.values[i] = typeof init === "function" ? init() : init;
    }
    if (!s.setters[i]) {
      s.setters[i] = function (v) {
        var nv = typeof v === "function" ? v(s.values[i]) : v;
        if (!Object.is(nv, s.values[i])) { s.values[i] = nv; dirty = true; }
      };
    }
    return [s.values[i], s.setters[i]];
  }
  function sameDeps(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var k = 0; k < a.length; k++) if (!Object.is(a[k], b[k])) return false;
    return true;
  }
  function useMemo(fn, deps) {
    var r = nextHook("memo"), s = r.s, i = r.i;
    var prev = i < s.kinds.length ? s.values[i] : null;
    if (prev && deps && sameDeps(prev.deps, deps)) return prev.value;
    var value = fn();
    s.kinds[i] = "memo";
    s.values[i] = { deps: deps ? deps.slice() : null, value: value };
    return value;
  }

  function useEffect(fn, deps) {
    if (typeof fn !== "function") throw new Error("useEffect needs a function.");
    var r = nextHook("effect"), s = r.s, i = r.i;
    if (i >= s.kinds.length) { s.kinds[i] = "effect"; s.values[i] = { ran: false, deps: null, clean: null, next: null, nextDeps: null }; }
    var e = s.values[i];
    var same = e.ran && deps && sameDeps(e.deps, deps);
    e.next = same ? null : fn;
    e.nextDeps = deps ? deps.slice() : null;
  }
  function cleanup(e) {
    var c = e.clean;
    e.clean = null;
    e.ran = false;
    if (typeof c === "function") guarded("useEffect cleanup", c, []);
  }
  /** 界面算完之后跑该跑的 effect；所在组件已经不在界面上的，清理掉。 */
  function runEffects(visited) {
    store.forEach(function (s, path) {
      for (var i = 0; i < s.kinds.length; i++) {
        if (s.kinds[i] !== "effect") continue;
        var e = s.values[i];
        if (!visited.has(path)) { if (e.ran) cleanup(e); e.next = null; continue; }
        if (e.next === null) continue;
        var fn = e.next;
        if (e.ran) cleanup(e);
        e.next = null; e.ran = true; e.deps = e.nextDeps;
        var out = guarded("useEffect", fn, []);
        e.clean = typeof out === "function" ? out : null;
      }
    });
  }

  // ---- 定时器：计时在宿主，这里只记回调（设计 §5.4） ----
  var timers = new Map();
  var timerSeq = 0;
  function startTimer(fn, ms, repeat, args) {
    if (current !== null) throw new Error("Timers cannot be started while rendering. Start them inside useEffect or an event handler.");
    if (typeof fn !== "function") throw new Error("Timers need a function.");
    if (timers.size >= maxTimers) throw new Error("A ui block can have at most " + maxTimers + " timers at a time. Clear old ones, for example in the function your useEffect returns.");
    var id = ++timerSeq;
    timers.set(id, { fn: fn, args: args, repeat: repeat });
    hostTimer(id, Number(ms) || 0, repeat);
    return id;
  }
  function setTimeoutUi(fn, ms) { return startTimer(fn, ms, false, Array.prototype.slice.call(arguments, 2)); }
  function setIntervalUi(fn, ms) { return startTimer(fn, ms, true, Array.prototype.slice.call(arguments, 2)); }
  function clearTimer(id) { if (timers.delete(id)) hostClearTimer(id); }

  // ---- format：QuickJS 没有 Intl ----
  function group(intPart) {
    return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }
  function formatNumber(n, opts) {
    var x = Number(n);
    if (!isFinite(x)) return String(x);
    var explicit = opts && typeof opts.digits === "number";
    var digits = explicit ? opts.digits : (Number.isInteger(x) ? 0 : 2);
    var fixed = Math.abs(x).toFixed(Math.max(0, Math.min(10, digits)));
    if (!explicit && fixed.indexOf(".") !== -1) fixed = fixed.replace(/0+$/, "").replace(/\.$/, "");
    var parts = fixed.split(".");
    var out = group(parts[0]) + (parts[1] ? "." + parts[1] : "");
    return (x < 0 ? "-" : "") + out;
  }
  var SYMBOLS = { USD: "$", CNY: "¥", RMB: "¥", JPY: "¥", EUR: "€", GBP: "£", HKD: "HK$", KRW: "₩", INR: "₹" };
  function formatCurrency(n, code) {
    var c = String(code || "USD").toUpperCase();
    var digits = c === "JPY" || c === "KRW" ? 0 : 2;
    var x = Number(n);
    var body = formatNumber(Math.abs(x), { digits: digits });
    var sym = SYMBOLS[c];
    var s = sym ? sym + body : body + " " + c;
    return x < 0 ? "-" + s : s;
  }
  function pad(v) { return v < 10 ? "0" + v : String(v); }
  function formatDate(d, style) {
    var date = d instanceof Date ? d : new Date(d);
    if (isNaN(date.getTime())) return String(d);
    var ymd = date.getUTCFullYear() + "-" + pad(date.getUTCMonth() + 1) + "-" + pad(date.getUTCDate());
    var hm = pad(date.getUTCHours()) + ":" + pad(date.getUTCMinutes());
    if (style === "time") return hm;
    if (style === "datetime") return ymd + " " + hm;
    return ymd;
  }
  function formatPercent(n, digits) {
    return formatNumber(Number(n) * 100, { digits: typeof digits === "number" ? digits : 0 }) + "%";
  }
  var format = Object.freeze({ number: formatNumber, currency: formatCurrency, date: formatDate, percent: formatPercent });

  // ---- ui 对象 ----
  var calls = new Map();
  var callSeq = 0;
  function json(v) { return v === undefined ? null : v; }
  /** 一次要等宿主回话的请求。 */
  function request(start) {
    var id = ++callSeq;
    return track(new Promise(function (resolve, reject) {
      calls.set(id, { resolve: resolve, reject: reject });
      start(id);
    }));
  }
  var ui = Object.freeze({
    send: function (text) { hostSend(String(text), rendering); },
    note: function (data) { hostNote(json(data)); },
    call: function (name, input) { return request(function (id) { hostCall(id, String(name), json(input), rendering); }); },
    tool: function (name, input) {
      // 渲染时不许调：界面每重画一次就会再调一次
      if (rendering) return track(Promise.reject(new Error("ui.tool cannot be called while rendering. Call it inside useEffect or an event handler.")));
      return request(function (id) { hostTool(id, String(name), json(input)); });
    },
    openUrl: function (url) { hostOpenUrl(String(url), rendering); },
    toolResult: function (id) { var r = hostToolResult(String(id)); return r === undefined ? null : r; }
  });

  // ---- 渲染 ----
  var block = null;
  var handlers = new Map();   // 节点 id -> { 事件名: 函数 }
  var prev = new Map();       // 节点 id -> 节点 JSON
  var prevRoot = null;

  function isElement(v) { return v !== null && typeof v === "object" && v.$$echo === true; }

  var live = false;            // 界面写完并且看得见了：effect 从这时起才跑

  /** 把界面算一遍：节点表、处理函数、这一遍里出现过的组件。 */
  function build() {
    rendering = true;
    try { return buildTree(); } finally { rendering = false; }
  }
  function buildTree() {
    var nodes = new Map();
    var nextHandlers = new Map();
    var visited = new Set();
    var count = 0;

    function addNode(node) {
      if (++count > maxNodes) throw new Error("The ui block produced more than " + maxNodes + " nodes.");
      nodes.set(node.id, node);
    }

    // 属性值里的组件（表格单元格、列表行尾）也画成节点：记进 out，原位换成 { $nodes: [id] }。
    // 界面块自己写的 $nodes 不收，引用只由这里产出。
    function lower(v, path, out) {
      if (v === null || typeof v !== "object") return v;
      if (isElement(v) || (Array.isArray(v) && v.some(isElement))) {
        var ids = [];
        visit(v, path, ids);
        for (var n = 0; n < ids.length; n++) out.push(ids[n]);
        return { $nodes: ids };
      }
      if (typeof v.toJSON === "function") return v;
      if (Array.isArray(v)) return v.map(function (x, i) { return lower(x, path + "." + i, out); });
      var o = {}, ks = Object.keys(v);
      for (var j = 0; j < ks.length; j++) if (ks[j] !== "$nodes") o[ks[j]] = lower(v[ks[j]], path + "." + ks[j], out);
      return o;
    }

    // 把一个子节点列表展开成节点 id，追加到 out；相邻的文字合成一个文字节点。
    function visitList(list, base, out) {
      var text = null, textAt = 0;
      function flush() {
        if (text !== null) {
          var id = base + "/" + textAt + ":#text";
          addNode({ id: id, type: "#text", props: { value: text }, events: [], children: [] });
          out.push(id);
          text = null;
        }
      }
      for (var i = 0; i < list.length; i++) {
        var v = list[i];
        if (v === null || v === undefined || typeof v === "boolean") continue;
        if (typeof v === "string" || typeof v === "number") {
          if (text === null) { text = ""; textAt = i; }
          text += String(v);
          continue;
        }
        flush();
        var seg = isElement(v) && v.key !== null ? "k=" + v.key : String(i);
        visit(v, base + "/" + seg, out);
      }
      flush();
    }

    function visit(v, path, out) {
      if (Array.isArray(v)) { visitList(v, path, out); return; }
      if (!isElement(v)) {
        if (v === null || v === undefined || typeof v === "boolean") return;
        if (typeof v === "string" || typeof v === "number") { visitList([v], path, out); return; }
        throw new Error("A ui block can only render elements, text and numbers, not " + (typeof v) + ".");
      }
      var type = v.type;
      if (type === FRAGMENT) { visitList(v.children, path, out); return; }
      if (typeof type === "function") {
        var compPath = path + ":" + (type.name || "Component");
        var props = Object.assign({}, v.props);
        props.children = v.children.length === 1 ? v.children[0] : v.children;
        var saved = current;
        current = { slot: slotFor(compPath), index: 0 };
        visited.add(compPath);
        var result;
        try { result = type(props); } finally { current = saved; }
        visit(result, compPath, out);
        return;
      }
      if (typeof type !== "string") throw new Error("Unknown element type.");
      var id = path + ":" + type;
      var props2 = {}, events = [], fns = null, slots = [];
      var keys = Object.keys(v.props);
      for (var k = 0; k < keys.length; k++) {
        var name = keys[k];
        if (name === "key" || name === "children") continue;
        var pv = v.props[name];
        if (typeof pv === "function") {
          events.push(name);
          if (fns === null) fns = {};
          fns[name] = pv;
        } else if (pv !== undefined) {
          props2[name] = lower(pv, id + "@" + name, slots);
        }
      }
      var node = { id: id, type: type, props: JSON.parse(JSON.stringify(props2)), events: events, children: slots };
      if (fns !== null) nextHandlers.set(id, fns);
      addNode(node);
      out.push(id);
      visitList(v.children, id, node.children);
    }

    var rootOut = [];
    var passes = 0;
    for (;;) {
      dirty = false;
      nodes.clear(); nextHandlers.clear(); visited.clear(); count = 0; rootOut = [];
      visited.add("root");
      current = { slot: slotFor("root"), index: 0 };
      var tree;
      try { tree = block(); } finally { current = null; }
      visit(tree, "r", rootOut);
      if (!dirty) break;
      if (++passes > 5) throw new Error("The ui block keeps updating state while rendering.");
    }

    // 根：只有一个节点时就是它；多个时包一层 Stack。
    var root = null;
    if (rootOut.length === 1) root = rootOut[0];
    else if (rootOut.length > 1) {
      root = "r:#root";
      nodes.set(root, { id: root, type: "Stack", props: {}, events: [], children: rootOut });
    }
    return { root: root, nodes: nodes, handlers: nextHandlers, visited: visited };
  }

  /** 算一遍界面、跑该跑的 effect（effect 改了状态就再算），和上一版比较，返回补丁；没有变化时返回 null。 */
  function render() {
    if (block === null) return null;
    var built;
    for (var rounds = 1; ; rounds++) {
      built = build();
      handlers = built.handlers;
      if (!live) break;
      runEffects(built.visited);
      if (!dirty) break;
      if (rounds >= 5) {
        dirty = false;
        problem("useEffect", new Error("it changes state every time it runs. Give it a dependency array."));
        break;
      }
    }
    var root = built.root, nodes = built.nodes;

    var upsert = [], remove = [];
    var seen = new Map();
    nodes.forEach(function (node, id) {
      var s = JSON.stringify(node);
      seen.set(id, s);
      if (prev.get(id) !== s) upsert.push(node);
    });
    prev.forEach(function (_s, id) { if (!seen.has(id)) remove.push(id); });
    prev = seen;
    var rootChanged = root !== prevRoot;
    prevRoot = root;
    if (upsert.length === 0 && remove.length === 0 && !rootChanged) return null;
    return { root: root, upsert: upsert, remove: remove };
  }

  g.__echo = Object.freeze({
    setBlock: function (fn) { block = fn; return render(); },
    render: function () { return render(); },
    dispatch: function (nodeId, event, args) {
      var hs = handlers.get(nodeId);
      var fn = hs ? hs[event] : undefined;
      if (typeof fn !== "function") return null;
      guarded(event, fn, Array.isArray(args) ? args : []);
      return dirty ? render() : null;
    },
    start: function () { live = true; return render(); },
    timer: function (id) {
      var t = timers.get(id);
      if (!t) return null;
      if (!t.repeat) timers.delete(id);
      guarded("timer", t.fn, t.args);
      return dirty ? render() : null;
    },
    flush: function () { return dirty ? render() : null; },
    settle: function (id, ok, value) {
      var c = calls.get(id);
      if (!c) return;
      calls.delete(id);
      if (ok) c.resolve(value); else c.reject(new Error(String(value)));
    }
  });
  // 编译器改写出来的名字（compiler/transform.ts 的 JSX_FACTORY / JSX_FRAGMENT / ASYNC_TRACK）；不可改写、不可删。
  Object.defineProperty(g, "__echo_jsx", { value: h, writable: false, configurable: false });
  Object.defineProperty(g, "__echo_fragment", { value: FRAGMENT, writable: false, configurable: false });
  Object.defineProperty(g, "__echo_track", { value: track, writable: false, configurable: false });
  g.useState = useState;
  g.useMemo = useMemo;
  g.useEffect = useEffect;
  g.setTimeout = setTimeoutUi;
  g.setInterval = setIntervalUi;
  g.clearTimeout = clearTimer;
  g.clearInterval = clearTimer;
  g.format = format;
  g.ui = ui;
})();
`;
