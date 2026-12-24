/**
 * 注入沙箱的一段 JS（设计 §5.2）：`h()`、`useState`、`useMemo`、`format`、`ui` 对象的沙箱一侧，
 * 以及把组件树摊平成节点表、和上一版比较产出界面补丁的渲染循环。
 *
 * 宿主先 `expose` 五个 `__host_*` 函数和 `__echo_maxNodes`，再求值这段代码；这段代码把它们收进闭包后从全局删掉，
 * 界面块的代码只能经 `ui` 对象碰到宿主。对外只留 `__echo`（宿主控制器用）。
 */
export const PRELUDE = String.raw`
(function () {
  "use strict";
  var g = globalThis;
  var hostSend = g.__host_send, hostNote = g.__host_note, hostCall = g.__host_call,
      hostOpenUrl = g.__host_openUrl, hostToolResult = g.__host_toolResult;
  var maxNodes = g.__echo_maxNodes;
  delete g.__host_send; delete g.__host_note; delete g.__host_call;
  delete g.__host_openUrl; delete g.__host_toolResult; delete g.__echo_maxNodes;

  var FRAGMENT = "#fragment";

  function h(type, props) {
    var children = [];
    for (var i = 2; i < arguments.length; i++) children.push(arguments[i]);
    var p = props || {};
    var key = p.key;
    return { $$echo: true, type: type, props: p, children: children, key: key === undefined || key === null ? null : String(key) };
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
    if (current === null) throw new Error("Hooks (useState, useMemo) can only be called at the top level of the ui block or of a component function.");
    var s = current.slot, i = current.index++;
    if (i < s.kinds.length && s.kinds[i] !== kind) {
      // hook 序列从这里起变了：丢掉这之后的状态。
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
  var ui = Object.freeze({
    send: function (text) { hostSend(String(text), rendering); },
    note: function (data) { hostNote(json(data)); },
    call: function (name, input) {
      var id = ++callSeq;
      return new Promise(function (resolve, reject) {
        calls.set(id, { resolve: resolve, reject: reject });
        hostCall(id, String(name), json(input), rendering);
      });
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

  function render() {
    if (block === null) return null;
    rendering = true;
    try { return renderBlock(); } finally { rendering = false; }
  }
  function renderBlock() {
    var nodes = new Map();
    var nextHandlers = new Map();
    var count = 0;

    function addNode(node) {
      if (++count > maxNodes) throw new Error("The ui block produced more than " + maxNodes + " nodes.");
      nodes.set(node.id, node);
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
        var result;
        try { result = type(props); } finally { current = saved; }
        visit(result, compPath, out);
        return;
      }
      if (typeof type !== "string") throw new Error("Unknown element type.");
      var id = path + ":" + type;
      var props2 = {}, events = [], fns = null;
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
          props2[name] = pv;
        }
      }
      var node = { id: id, type: type, props: JSON.parse(JSON.stringify(props2)), events: events, children: [] };
      if (fns !== null) nextHandlers.set(id, fns);
      addNode(node);
      out.push(id);
      visitList(v.children, id, node.children);
    }

    var rootOut = [];
    var passes = 0;
    for (;;) {
      dirty = false;
      nodes.clear(); nextHandlers.clear(); count = 0; rootOut = [];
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
    handlers = nextHandlers;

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
      fn.apply(null, Array.isArray(args) ? args : []);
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
  // 编译器把 JSX 改写成这两个名字（compiler/transform.ts 的 JSX_FACTORY / JSX_FRAGMENT）；不可改写、不可删。
  Object.defineProperty(g, "__echo_jsx", { value: h, writable: false, configurable: false });
  Object.defineProperty(g, "__echo_fragment", { value: FRAGMENT, writable: false, configurable: false });
  g.useState = useState;
  g.useMemo = useMemo;
  g.format = format;
  g.ui = ui;
})();
`;
