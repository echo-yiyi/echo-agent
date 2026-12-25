/**
 * 测试用的最小 DOM：只实现网页渲染器（`src/web/renderer.ts`）用到的那些接口，外加把树序列化成 HTML 的 `html()`。
 * 不引第三方 DOM 库；渲染器多用了一个接口，这里就要跟着补，测试会直接报错提醒。
 */
type Listener = () => void;

export class FakeNode {
  parentNode: FakeElement | FakeFragment | null = null;
  childNodes: FakeNode[] = [];
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this.replaceChildren(new FakeText(String(v)));
  }
  append(...nodes: (FakeNode | string)[]): void {
    for (const n of nodes) this.adopt(typeof n === "string" ? new FakeText(n) : n);
  }
  appendChild(n: FakeNode): FakeNode {
    this.adopt(n);
    return n;
  }
  insertBefore(n: FakeNode, ref: FakeNode | null): FakeNode {
    const kids = n instanceof FakeFragment ? [...n.childNodes] : [n];
    for (const k of kids) k.detach();
    const i = ref === null ? this.childNodes.length : this.childNodes.indexOf(ref);
    this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, ...kids);
    for (const k of kids) k.parentNode = this as unknown as FakeElement;
    return n;
  }
  replaceChildren(...nodes: (FakeNode | string)[]): void {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  remove(): void {
    this.detach();
  }
  private detach(): void {
    const p = this.parentNode;
    if (p !== null) p.childNodes = p.childNodes.filter((c) => c !== this);
    this.parentNode = null;
  }
  private adopt(n: FakeNode): void {
    if (n instanceof FakeFragment) {
      const kids = [...n.childNodes];
      n.childNodes = [];
      for (const k of kids) this.adopt(k);
      return;
    }
    n.detach();
    n.parentNode = this as unknown as FakeElement;
    this.childNodes.push(n);
  }
  html(): string {
    return this.childNodes.map((c) => c.html()).join("");
  }
}

export class FakeText extends FakeNode {
  constructor(public data: string) {
    super();
  }
  override get textContent(): string {
    return this.data;
  }
  override set textContent(v: string) {
    this.data = v;
  }
  override html(): string {
    return this.data.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  }
}

export class FakeFragment extends FakeNode {}

/** 序列化时带上的元素属性（渲染器直接赋值、不走 setAttribute 的那些）。 */
const PROPS = ["value", "disabled", "hidden", "min", "max", "step", "placeholder"] as const;

export class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Listener[]>();
  readonly styles = new Map<string, string>();
  [prop: string]: unknown;
  readonly style: Record<string, unknown> & { setProperty(k: string, v: string): void; removeProperty(k: string): void };
  readonly dataset: Record<string, string | undefined>;
  readonly classList: { add(...c: string[]): void; remove(...c: string[]): void; contains(c: string): boolean; toggle(c: string, on?: boolean): boolean };

  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
    const styles = this.styles;
    const methods = { setProperty: (k: string, v: string) => void styles.set(k, v), removeProperty: (k: string) => void styles.delete(k) };
    this.style = new Proxy(methods as FakeElement["style"], {
      set(t, k, v) {
        if (typeof k === "string") styles.set(k, String(v));
        return true;
      },
      get(t, k) {
        return k === "setProperty" ? t.setProperty : k === "removeProperty" ? t.removeProperty : typeof k === "string" ? styles.get(k) : undefined;
      },
    });
    const attrs = this.attributes;
    const key = (k: string) => `data-${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
    this.dataset = new Proxy({} as Record<string, string | undefined>, {
      set(_t, k, v) {
        if (typeof k === "string") attrs.set(key(k), String(v));
        return true;
      },
      get(_t, k) {
        return typeof k === "string" ? attrs.get(key(k)) : undefined;
      },
    });
    const classes = () => (attrs.get("class") ?? "").split(/\s+/).filter((c) => c !== "");
    const setClasses = (c: string[]) => (c.length === 0 ? attrs.delete("class") : attrs.set("class", c.join(" ")));
    this.classList = {
      add: (...c) => setClasses([...new Set([...classes(), ...c])]),
      remove: (...c) => setClasses(classes().filter((x) => !c.includes(x))),
      contains: (c) => classes().includes(c),
      toggle: (c, on) => {
        const want = on ?? !classes().includes(c);
        if (want) setClasses([...new Set([...classes(), c])]);
        else setClasses(classes().filter((x) => x !== c));
        return want;
      },
    };
  }
  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(v: string) {
    this.attributes.set("class", v);
  }
  setAttribute(k: string, v: string): void {
    this.attributes.set(k, String(v));
  }
  getAttribute(k: string): string | null {
    return this.attributes.get(k) ?? null;
  }
  removeAttribute(k: string): void {
    this.attributes.delete(k);
  }
  addEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  /** 测试里模拟用户操作。 */
  fire(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }
  /** 支持 `tag`、`.class`、`tag.class` 三种选择器。 */
  querySelector(sel: string): FakeElement | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  querySelectorAll(sel: string): FakeElement[] {
    const m = /^([a-z0-9]*)((?:\.[\w-]+)*)$/i.exec(sel);
    if (m === null) throw new Error(`fake-dom: unsupported selector ${sel}`);
    const tag = m[1]!.toUpperCase();
    const cls = m[2]!.split(".").filter((c) => c !== "");
    const out: FakeElement[] = [];
    const walk = (n: FakeNode) => {
      for (const c of n.childNodes) {
        if (c instanceof FakeElement) {
          if ((tag === "" || c.tagName === tag) && cls.every((x) => c.classList.contains(x))) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
  override html(): string {
    const tag = this.tagName.toLowerCase();
    const attrs = [...this.attributes].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => ` ${k}="${v}"`);
    for (const p of PROPS) {
      const v = this[p];
      if (v === undefined || v === false || v === "") continue;
      attrs.push(v === true ? ` .${p}` : ` .${p}="${String(v)}"`);
    }
    const style = [...this.styles].map(([k, v]) => `${k}:${v}`).join(";");
    if (style !== "") attrs.push(` .style="${style}"`);
    return `<${tag}${attrs.join("")}>${super.html()}</${tag}>`;
  }
}

export const fakeDocument = {
  createElement: (tag: string) => new FakeElement(tag),
  createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
  createDocumentFragment: () => new FakeFragment(),
  createTextNode: (text: string) => new FakeText(text),
  /** 页面在不在前台；测试改它再 `fire("visibilitychange")`。 */
  visibilityState: "visible",
  listeners: new Map<string, Set<Listener>>(),
  addEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(fn));
  },
  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn);
  },
  fire(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn();
  },
};

/** 把 `document` 换成假的，返回还原函数。 */
export function installFakeDocument(): () => void {
  const g = globalThis as { document?: unknown };
  const had = "document" in g;
  const prev = g.document;
  g.document = fakeDocument;
  return () => {
    if (had) g.document = prev;
    else delete g.document;
  };
}
