import { Parser } from "acorn";
import jsx from "acorn-jsx";
import { styleProblem } from "../catalog/style.ts";
import { checkSchema, type ComponentSpec, type UiCatalog } from "../catalog/types.ts";

/**
 * 编译器给出的问题码。前五个是致命的：这一版没有可执行的程序；其余是属性级问题，程序照常产出，
 * 渲染端会丢掉不认识或不合法的属性。
 */
/**
 * 改写后的 JSX 调用的工厂函数名与片段标记名，由运行时的序言（`PRELUDE`）定义在沙箱全局上。
 * 故意不用 `h` / `Fragment`：模型常写 `const [h, setH] = useState()`、`items.map((h) => …)`，
 * 局部变量会遮住同名工厂，界面块当场「not a function」（真实模型评测里两家各撞一次）。
 */
export const JSX_FACTORY = "__echo_jsx";
export const JSX_FRAGMENT = "__echo_fragment";
/**
 * `async` 函数的返回值包一层它（设计 §5.5）：`load()` 失败又没人接时，沙箱才发现得了。QuickJS 的绑定没有实现
 * 「未处理的 Promise 拒绝」通知。同样由序言定义。
 */
export const ASYNC_TRACK = "__echo_track";

export type UiProblemCode =
  | "syntax_error"
  | "no_jsx"
  | "html_tag"
  | "unknown_component"
  | "unsupported_jsx"
  | "unknown_prop"
  | "unknown_event"
  | "invalid_prop_value"
  | "missing_prop"
  | "invalid_children";

const FATAL: ReadonlySet<UiProblemCode> = new Set(["syntax_error", "no_jsx", "html_tag", "unknown_component", "unsupported_jsx"]);

export function isFatal(code: UiProblemCode): boolean {
  return FATAL.has(code);
}

/** 给模型看的英文问题，行列从 1 起，相对界面块源码。 */
export interface UiProblem {
  readonly code: UiProblemCode;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

// acorn 的节点类型对 JSX 一无所知；这里按需要的字段描述，统一当宽松对象读。
interface Node {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly loc?: { readonly start: { readonly line: number; readonly column: number } };
  readonly [key: string]: unknown;
}

const JsxParser = Parser.extend(jsx());

export interface TransformResult {
  /** 一个函数表达式的源码：`(function () { ...; return __echo_jsx(...); })`。致命问题时为 null。 */
  readonly code: string | null;
  readonly problems: readonly UiProblem[];
}

function problemAt(node: Node, code: UiProblemCode, message: string): UiProblem {
  const loc = node.loc?.start;
  return { code, line: loc?.line ?? 1, column: (loc?.column ?? 0) + 1, message };
}

function isNode(v: unknown): v is Node {
  return typeof v === "object" && v !== null && typeof (v as { type?: unknown }).type === "string";
}

/** 深度优先遍历所有子节点。 */
function walk(node: Node, visit: (n: Node, parent: Node | null) => void, parent: Node | null = null): void {
  visit(node, parent);
  for (const key of Object.keys(node)) {
    if (key === "loc") continue;
    const v = node[key];
    if (Array.isArray(v)) {
      for (const item of v) if (isNode(item)) walk(item, visit, node);
    } else if (isNode(v)) {
      walk(v, visit, node);
    }
  }
}

/** React 的 JSX 文字空白规则：跨行的缩进与换行折叠掉，行内空格保留。 */
function cleanJsxText(text: string): string {
  const lines = text.split(/\r\n|\n|\r/);
  let lastNonEmpty = 0;
  for (let i = 0; i < lines.length; i++) if (/[^ \t]/.test(lines[i]!)) lastNonEmpty = i;
  let out = "";
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!.replace(/\t/g, " ");
    if (i !== 0) line = line.replace(/^ +/, "");
    if (i !== lines.length - 1) line = line.replace(/ +$/, "");
    if (line.length > 0) {
      if (i !== lastNonEmpty) line += " ";
      out += line;
    }
  }
  return out;
}

const NOT_STATIC = Symbol("not static");

/** 字面量属性值的静态求值：字符串、数字、布尔、null、负数、由它们组成的数组和对象。其余返回 NOT_STATIC。 */
function staticValue(node: Node): unknown {
  switch (node.type) {
    case "Literal":
      return (node as unknown as { value: unknown }).value instanceof RegExp ? NOT_STATIC : (node as unknown as { value: unknown }).value;
    case "UnaryExpression": {
      const u = node as unknown as { operator: string; argument: Node };
      if (u.operator !== "-") return NOT_STATIC;
      const v = staticValue(u.argument);
      return typeof v === "number" ? -v : NOT_STATIC;
    }
    case "ArrayExpression": {
      const out: unknown[] = [];
      for (const el of (node as unknown as { elements: (Node | null)[] }).elements) {
        if (el === null || el.type === "SpreadElement") return NOT_STATIC;
        const v = staticValue(el);
        if (v === NOT_STATIC) return NOT_STATIC;
        out.push(v);
      }
      return out;
    }
    case "ObjectExpression": {
      const out: { [k: string]: unknown } = {};
      for (const p of (node as unknown as { properties: Node[] }).properties) {
        if (p.type !== "Property") return NOT_STATIC;
        const prop = p as unknown as { computed: boolean; key: Node; value: Node; kind: string };
        if (prop.computed || prop.kind !== "init") return NOT_STATIC;
        const k = prop.key.type === "Identifier" ? (prop.key as unknown as { name: string }).name : (prop.key as unknown as { value: unknown }).value;
        if (typeof k !== "string" && typeof k !== "number") return NOT_STATIC;
        const v = staticValue(prop.value);
        if (v === NOT_STATIC) return NOT_STATIC;
        out[String(k)] = v;
      }
      return out;
    }
    case "TemplateLiteral": {
      const t = node as unknown as { expressions: Node[]; quasis: { value: { cooked: string } }[] };
      return t.expressions.length === 0 ? t.quasis[0]!.value.cooked : NOT_STATIC;
    }
    default:
      return NOT_STATIC;
  }
}

function isJsx(n: Node): boolean {
  return n.type === "JSXElement" || n.type === "JSXFragment";
}

/** 要包一层 {@link ASYNC_TRACK} 的 async 函数。对象方法与类方法不改写（它们的源码区间不是一个完整的函数）。 */
function isTrackedAsync(n: Node, parent: Node | null): boolean {
  if (n["async"] !== true || n["generator"] === true) return false;
  if (n.type === "ArrowFunctionExpression" || n.type === "FunctionDeclaration") return true;
  if (n.type !== "FunctionExpression") return false;
  return !(parent !== null && (parent.type === "MethodDefinition" || (parent.type === "Property" && (parent["method"] === true || parent["kind"] !== "init"))));
}

/**
 * 解析一段（已补全的）界面块源码，把 JSX 改写成工厂函数调用（{@link JSX_FACTORY}），并按目录校验。
 * 最后一条表达式语句成为块函数的返回值；最后一条已经是 `return` 也行。
 */
export function transformBlock(source: string, catalog: UiCatalog): TransformResult {
  let program: Node;
  try {
    program = JsxParser.parse(source, {
      ecmaVersion: "latest",
      sourceType: "script",
      locations: true,
      allowReturnOutsideFunction: true,
    }) as unknown as Node;
  } catch (err) {
    const e = err as { message?: string; loc?: { line: number; column: number } };
    return {
      code: null,
      problems: [
        {
          code: "syntax_error",
          line: e.loc?.line ?? 1,
          column: (e.loc?.column ?? 0) + 1,
          message: String(e.message ?? err).replace(/ \(\d+:\d+\)$/, ""),
        },
      ],
    };
  }

  const problems: UiProblem[] = [];
  const jsxNodes: Node[] = [];
  /** 要改写的节点：JSX，加上 async 函数。 */
  const rewrites: Node[] = [];
  const declared = new Set<string>();
  /** 块里自己写的函数。和目录组件重名时用自己写的那个，同 JS 的就近规则：模型常顺手写 `function Card(…)`。 */
  const own = new Set<string>();
  walk(program, (n, parent) => {
    if (isJsx(n)) jsxNodes.push(n);
    if (isJsx(n) || isTrackedAsync(n, parent)) rewrites.push(n);
    if (n.type === "FunctionDeclaration" || n.type === "VariableDeclarator" || n.type === "ClassDeclaration") {
      const id = n.id as Node | null;
      if (id !== null && id.type === "Identifier") {
        const name = (id as unknown as { name: string }).name;
        declared.add(name);
        const init = n["init"] as Node | null | undefined;
        if (n.type === "FunctionDeclaration" || init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression") own.add(name);
      }
    }
  });
  rewrites.sort((a, b) => a.start - b.start || b.end - a.end);
  if (jsxNodes.length === 0) {
    return { code: null, problems: [{ code: "no_jsx", line: 1, column: 1, message: "The ui block has no JSX. End it with a JSX expression such as <Stack>...</Stack>." }] };
  }

  // 找最后一条有效语句。
  const body = (program.body as Node[]).filter((s) => s.type !== "EmptyStatement");
  const last = body[body.length - 1];
  let finalExpr: Node | null = null;
  let finalStmt: Node | null = null;
  if (last !== undefined && last.type === "ExpressionStatement") {
    finalExpr = last.expression as Node;
    finalStmt = last;
  } else if (last !== undefined && last.type === "ReturnStatement" && last.argument !== null) {
    finalStmt = null;
  } else {
    const at = last ?? program;
    return {
      code: null,
      problems: [problemAt(at, "no_jsx", "The ui block must end with a JSX expression (the UI to show), after any statements.")],
    };
  }

  const componentNames = Object.keys(catalog.components);
  const available = componentNames.join(", ");

  /** 把 [start, end) 这段源码输出成 JS，其中最外层的待改写节点换成改写后的样子。`self`：正在改写的这个节点自己，跳过。 */
  const emit = (start: number, end: number, self?: Node): string => {
    let out = "";
    let cursor = start;
    let coveredUntil = -1;
    for (const node of rewrites) {
      if (node === self || node.start < start || node.end > end) continue;
      if (node.start < coveredUntil) continue;
      out += source.slice(cursor, node.start) + (isJsx(node) ? emitJsx(node) : emitAsync(node));
      cursor = node.end;
      coveredUntil = node.end;
    }
    return out + source.slice(cursor, end);
  };

  /** 原函数一字不动，外面套一个同步函数，把它返回的 Promise 交给 {@link ASYNC_TRACK}。声明仍是声明，提升照旧。 */
  const emitAsync = (node: Node): string => {
    const inner = `(${emit(node.start, node.end, node)})`;
    if (node.type === "ArrowFunctionExpression") return `((...__a) => ${ASYNC_TRACK}(${inner}(...__a)))`;
    const call = `return ${ASYNC_TRACK}(${inner}.apply(this, __a));`;
    if (node.type === "FunctionDeclaration") return `function ${(node.id as unknown as { name: string }).name}(...__a) { ${call} }`;
    return `(function (...__a) { ${call} })`;
  };

  const emitJsx = (node: Node): string => {
    if (node.type === "JSXFragment") {
      const kids = emitChildren(node.children as Node[]);
      return `${JSX_FACTORY}(${JSX_FRAGMENT}, null${kids})`;
    }
    const opening = node.openingElement as Node;
    const nameNode = opening.name as Node;
    let typeExpr: string;
    let spec: ComponentSpec | undefined;
    if (nameNode.type !== "JSXIdentifier") {
      problems.push(problemAt(nameNode, "unsupported_jsx", "Only plain component names are allowed, such as <Stack>; not <a.b> or <a:b>."));
      typeExpr = "null";
    } else {
      const name = (nameNode as unknown as { name: string }).name;
      spec = own.has(name) ? undefined : catalog.components[name];
      if (spec !== undefined) {
        typeExpr = JSON.stringify(name);
      } else if (/^[a-z]/.test(name)) {
        problems.push(problemAt(nameNode, "html_tag", `<${name}> is an HTML tag; HTML is not available. Use the catalog components: ${available}.`));
        typeExpr = "null";
      } else if (declared.has(name)) {
        typeExpr = name;
      } else {
        problems.push(problemAt(nameNode, "unknown_component", `Unknown component <${name}>. Available components: ${available}.`));
        typeExpr = "null";
      }
    }

    const attrs = opening.attributes as Node[];
    const parts: string[] = [];
    let hasSpread = false;
    const given = new Set<string>();
    for (const attr of attrs) {
      if (attr.type === "JSXSpreadAttribute") {
        hasSpread = true;
        const arg = attr.argument as Node;
        parts.push(`...(${emit(arg.start, arg.end)})`);
        continue;
      }
      const an = attr.name as Node;
      if (an.type !== "JSXIdentifier") {
        problems.push(problemAt(an, "unsupported_jsx", "Namespaced attributes such as a:b are not allowed."));
        continue;
      }
      const propName = (an as unknown as { name: string }).name;
      given.add(propName);
      const value = attr.value as Node | null;
      let valueCode: string;
      let staticVal: unknown = NOT_STATIC;
      if (value === null) {
        valueCode = "true";
        staticVal = true;
      } else if (value.type === "Literal") {
        const v = (value as unknown as { value: unknown }).value;
        valueCode = JSON.stringify(v);
        staticVal = v;
      } else if (value.type === "JSXExpressionContainer") {
        const expr = value.expression as Node;
        if (expr.type === "JSXEmptyExpression") {
          continue;
        }
        valueCode = `(${emit(expr.start, expr.end)})`;
        staticVal = staticValue(expr);
      } else if (isJsx(value)) {
        valueCode = emitJsx(value);
      } else {
        valueCode = "undefined";
      }
      parts.push(`${JSON.stringify(propName)}: ${valueCode}`);

      if (spec !== undefined && propName !== "key") {
        const isEvent = /^on[A-Z]/.test(propName);
        const name = (nameNode as unknown as { name: string }).name;
        if (isEvent) {
          if (spec.events?.[propName] === undefined) {
            const known = Object.keys(spec.events ?? {});
            problems.push(
              problemAt(an, "unknown_event", `<${name}> has no event ${propName}.${known.length > 0 ? ` Its events: ${known.join(", ")}.` : " It has no events."}`),
            );
          }
        } else if (propName === "style") {
          // 每个组件都有；写死的值当场查一遍（不致命：不合规的条目运行时丢掉）
          if (staticVal !== NOT_STATIC) {
            const entries = typeof staticVal === "object" && staticVal !== null && !Array.isArray(staticVal) ? Object.entries(staticVal) : null;
            if (entries === null) problems.push(problemAt(value ?? an, "invalid_prop_value", `<${name}> style must be an object such as style={{ padding: 12 }}.`));
            for (const [k, v] of entries ?? []) {
              const p = styleProblem(k, v);
              if (p !== null) problems.push(problemAt(value ?? an, "invalid_prop_value", `<${name}> ${p}.`));
            }
          }
        } else {
          const ps = spec.props?.[propName];
          if (ps === undefined) {
            const known = Object.keys(spec.props ?? {});
            problems.push(
              problemAt(an, "unknown_prop", `<${name}> has no prop ${propName}.${known.length > 0 ? ` Its props: ${known.join(", ")}.` : " It takes no props."}`),
            );
          } else if (ps.schema !== undefined && staticVal !== NOT_STATIC) {
            const p = checkSchema(staticVal, ps.schema, propName);
            if (p !== null) problems.push(problemAt(value ?? an, "invalid_prop_value", `<${name}> ${p}.`));
          }
        }
      }
    }

    if (spec !== undefined && !hasSpread && nameNode.type === "JSXIdentifier") {
      const name = (nameNode as unknown as { name: string }).name;
      for (const [propName, ps] of Object.entries(spec.props ?? {})) {
        if (ps.required === true && !given.has(propName)) {
          problems.push(problemAt(opening, "missing_prop", `<${name}> needs the prop ${propName}.`));
        }
      }
    }

    const children = node.children as Node[];
    if (spec !== undefined && nameNode.type === "JSXIdentifier") {
      const name = (nameNode as unknown as { name: string }).name;
      const meaningful = children.filter((c) => !(c.type === "JSXText" && cleanJsxText(c.value as string) === "") && !(c.type === "JSXExpressionContainer" && (c.expression as Node).type === "JSXEmptyExpression"));
      if (spec.children === "none" && meaningful.length > 0) {
        problems.push(problemAt(meaningful[0]!, "invalid_children", `<${name}> takes no children; pass data through its props.`));
      } else if (spec.children === "text") {
        const el = meaningful.find((c) => isJsx(c));
        if (el !== undefined) problems.push(problemAt(el, "invalid_children", `<${name}> only takes text and {expressions} as children, not components.`));
      }
    }

    const props = parts.length > 0 ? `{${parts.join(", ")}}` : "null";
    return `${JSX_FACTORY}(${typeExpr}, ${props}${emitChildren(children)})`;
  };

  const emitChildren = (children: readonly Node[]): string => {
    let out = "";
    for (const c of children) {
      if (c.type === "JSXText") {
        const t = cleanJsxText(c.value as string);
        if (t !== "") out += `, ${JSON.stringify(t)}`;
      } else if (c.type === "JSXExpressionContainer") {
        const e = c.expression as Node;
        if (e.type !== "JSXEmptyExpression") out += `, (${emit(e.start, e.end)})`;
      } else if (c.type === "JSXSpreadChild") {
        const e = c.expression as Node;
        out += `, ...(${emit(e.start, e.end)})`;
      } else if (isJsx(c)) {
        out += `, ${emitJsx(c)}`;
      }
    }
    return out;
  };

  let code: string;
  if (finalStmt !== null && finalExpr !== null) {
    code = emit(0, finalStmt.start) + `return (${emit(finalExpr.start, finalExpr.end)});` + emit(finalStmt.end, source.length);
  } else {
    code = emit(0, source.length);
  }
  if (problems.some((p) => isFatal(p.code))) return { code: null, problems };
  return { code: `(function () {\n${code}\n})`, problems };
}
