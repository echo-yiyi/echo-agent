// 受限 JSX 的解析器：手写递归下降，词法按需扫描（JSX 文本与模板字符串要按上下文读原文）。
//
// 为什么自写（设计 §11）：语法本来就是 JS 的子集；报错要写成给模型看的英文、指出怎么改；
// 后续批次要能解析写到一半的源码；零依赖，才能进 React Native。
//
// 遇到第一处错误即抛 `CompileFailure`。子集之外但成句的 JS 写法（function、循环、正则……）
// 在这里就拒，报 `E_UNSUPPORTED_SYNTAX` 等专门的码，不笼统地报语法错误。

import type { Block, DeclarationTarget, Expression, JSXAttribute, JSXChild, JSXElement, JSXFragment, Name, Program, Property, Statement } from "./ast.ts";
import { CompileFailure, type ProblemCode } from "./errors.ts";

type TokenKind = "name" | "num" | "str" | "punct" | "eof";

interface Token {
  readonly kind: TokenKind;
  /** name / punct 的原文；str 的解码后内容；num 的原文。 */
  readonly value: string;
  readonly number?: number;
  readonly start: number;
  readonly end: number;
  /** 这个记号与前一个记号之间隔着换行：语句可以靠换行结束。 */
  readonly newlineBefore: boolean;
}

// 最长匹配优先。子集之外的运算符也要认出来，才能报出准确的原因。
const PUNCTUATORS = [
  ">>>=", "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=",
  "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "**", "<<", ">>",
  "{", "}", "(", ")", "[", "]", ";", ",", "<", ">", "+", "-", "*", "/", "%", "!", "?", ":", "=", ".", "&", "|", "^", "~", "@", "#", "`",
];

const ASSIGNMENT_OPERATORS = new Set(["=", "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=", "&=", "|=", "^=", "&&=", "||=", "??="]);

const BINARY_PRECEDENCE: Readonly<Record<string, number>> = {
  "??": 1, "||": 2, "&&": 3, "|": 4, "^": 5, "&": 6,
  "===": 7, "!==": 7, "==": 7, "!=": 7,
  "<": 8, ">": 8, "<=": 8, ">=": 8, instanceof: 8, in: 8,
  "<<": 9, ">>": 9, ">>>": 9,
  "+": 10, "-": 10, "*": 11, "/": 11, "%": 11, "**": 12,
};

/** JS 的保留字：不能当名字用。`.` 后面的属性名不受此限。 */
const RESERVED_WORDS = new Set([
  "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "enum", "export", "extends",
  "false", "finally", "for", "function", "if", "import", "in", "instanceof", "new", "null", "return", "super", "switch", "this", "throw",
  "true", "try", "typeof", "var", "void", "while", "with", "yield", "let", "static", "implements", "interface", "package", "private",
  "protected", "public", "await",
]);

const STATEMENT_KEYWORDS = new Set(["if", "for", "while", "do", "switch", "try", "throw", "return", "break", "continue", "with", "debugger", "function", "class", "import", "let", "var", "const", "export"]);

/** 子集之外的关键字，各配一句给模型的说明。 */
function unsupportedKeyword(word: string): string {
  switch (word) {
    case "function":
      return "`function` is not supported. Use an arrow function only as an event handler (onPress={() => ...}) or as a .map/.filter callback.";
    case "let":
    case "var":
      return `\`${word}\` is not supported: use \`const\`. Cards have no reassignable variables; use state() for values the user can change.`;
    case "if":
    case "for":
    case "while":
    case "do":
    case "switch":
      return `\`${word}\` statements are not supported. Use a conditional expression (cond ? a : b), && for optional parts, or array.map for lists.`;
    case "async":
    case "await":
      return "async code is not supported: a card cannot wait for anything. Declare data with source(...) instead.";
    case "this":
    case "new":
    case "class":
    case "super":
    case "import":
    case "typeof":
    case "void":
    case "delete":
    case "yield":
    case "in":
    case "instanceof":
    case "try":
    case "throw":
    case "return":
      return `\`${word}\` is not supported in a card.`;
    default:
      return `\`${word}\` is not supported in a card.`;
  }
}

/** 解析器递归的硬上限：先于编译器的精确深度检查，防止病态输入把栈打穿。 */
const MAX_PARSE_DEPTH = 160;

const isIdentStart = (c: string | undefined): boolean => c !== undefined && /[A-Za-z_$]/.test(c);
const isIdentPart = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9_$]/.test(c);
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith("#x")) return String.fromCodePoint(Number.parseInt(body.slice(2), 16));
    if (body.startsWith("#")) return String.fromCodePoint(Number.parseInt(body.slice(1), 10));
    return ENTITIES[body] ?? whole;
  });
}

/** JSX 文本的空白规则（与 React 相同）：跨行的缩进与行尾空白去掉，行与行之间留一个空格。 */
function cleanJsxText(value: string): string {
  const lines = value.split(/\r\n|\n|\r/);
  let lastNonEmpty = 0;
  for (let i = 0; i < lines.length; i++) if (/[^ \t]/.test(lines[i]!)) lastNonEmpty = i;
  let out = "";
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!.replace(/\t/g, " ");
    if (i !== 0) line = line.replace(/^[ ]+/, "");
    if (i !== lines.length - 1) line = line.replace(/[ ]+$/, "");
    if (line) {
      if (i !== lastNonEmpty) line += " ";
      out += line;
    }
  }
  return out;
}

class Parser {
  private pos = 0;
  private ahead: Token | null = null;
  private depth = 0;
  /** 带括号的表达式：`??` 与 `||` / `&&` 混写时，只有带括号的一边才算合法（与 JS 相同）。 */
  private readonly parenthesized = new WeakSet<Expression>();

  constructor(private readonly src: string) {}

  /* ───────── 词法 ───────── */

  private fail(code: ProblemCode, message: string, at: number): never {
    throw new CompileFailure(code, message, at);
  }

  /** 跳过空白与注释，返回下一个有效字符的位置以及其间是否有换行。 */
  private skipTrivia(from: number): { index: number; newline: boolean } {
    const s = this.src;
    let i = from;
    let newline = false;
    while (i < s.length) {
      const c = s[i]!;
      if (c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029") {
        newline = true;
        i++;
      } else if (c === " " || c === "\t" || c === "\v" || c === "\f" || c === "\u00a0" || c === "\ufeff") {
        i++;
      } else if (c === "/" && s[i + 1] === "/") {
        while (i < s.length && s[i] !== "\n" && s[i] !== "\r") i++;
      } else if (c === "/" && s[i + 1] === "*") {
        const close = s.indexOf("*/", i + 2);
        if (close < 0) this.fail("E_SYNTAX", "Unterminated comment: add the closing */.", i);
        if (/[\r\n]/.test(s.slice(i, close))) newline = true;
        i = close + 2;
      } else {
        break;
      }
    }
    return { index: i, newline };
  }

  private scan(): Token {
    const s = this.src;
    const { index: start, newline } = this.skipTrivia(this.pos);
    const c = s[start];
    if (c === undefined) return { kind: "eof", value: "", start, end: start, newlineBefore: newline };
    if (isIdentStart(c)) {
      let end = start + 1;
      while (isIdentPart(s[end])) end++;
      return { kind: "name", value: s.slice(start, end), start, end, newlineBefore: newline };
    }
    if (isDigit(c) || (c === "." && isDigit(s[start + 1]))) return this.scanNumber(start, newline);
    if (c === '"' || c === "'") return this.scanString(start, newline);
    for (const p of PUNCTUATORS) {
      if (s.startsWith(p, start)) {
        // `a?.5:1` 里的 `?.` 不是可选链
        if (p === "?." && isDigit(s[start + 2])) continue;
        return { kind: "punct", value: p, start, end: start + p.length, newlineBefore: newline };
      }
    }
    this.fail("E_SYNTAX", `Unexpected character ${JSON.stringify(c)}.`, start);
  }

  private scanNumber(start: number, newline: boolean): Token {
    const s = this.src;
    if (s[start] === "0" && /[xXoObB]/.test(s[start + 1] ?? "")) {
      this.fail("E_UNSUPPORTED_SYNTAX", "Only decimal numbers are supported, such as 12 or 0.5.", start);
    }
    let end = start;
    while (isDigit(s[end])) end++;
    if (s[end] === ".") {
      end++;
      while (isDigit(s[end])) end++;
    }
    if (s[end] === "e" || s[end] === "E") {
      let e = end + 1;
      if (s[e] === "+" || s[e] === "-") e++;
      if (!isDigit(s[e])) this.fail("E_SYNTAX", "Malformed number exponent.", start);
      while (isDigit(s[e])) e++;
      end = e;
    }
    if (s[end] === "_" || s[end] === "n" || isIdentStart(s[end])) {
      this.fail("E_SYNTAX", `Malformed number ${JSON.stringify(s.slice(start, end + 1))}.`, start);
    }
    const raw = s.slice(start, end);
    return { kind: "num", value: raw, number: Number(raw), start, end, newlineBefore: newline };
  }

  /** 读一个转义序列（`\` 之后）。返回解出的字符与下一个位置。 */
  private readEscape(at: number): { text: string; next: number } {
    const s = this.src;
    const c = s[at];
    switch (c) {
      case "n":
        return { text: "\n", next: at + 1 };
      case "t":
        return { text: "\t", next: at + 1 };
      case "r":
        return { text: "\r", next: at + 1 };
      case "b":
        return { text: "\b", next: at + 1 };
      case "f":
        return { text: "\f", next: at + 1 };
      case "v":
        return { text: "\v", next: at + 1 };
      case "0":
        if (isDigit(s[at + 1])) this.fail("E_UNSUPPORTED_SYNTAX", "Octal escapes are not supported.", at - 1);
        return { text: "\0", next: at + 1 };
      case "x": {
        const hex = s.slice(at + 1, at + 3);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) this.fail("E_SYNTAX", "Malformed \\x escape: write two hex digits, such as \\x41.", at - 1);
        return { text: String.fromCharCode(Number.parseInt(hex, 16)), next: at + 3 };
      }
      case "u": {
        if (s[at + 1] === "{") {
          const close = s.indexOf("}", at + 2);
          const hex = close < 0 ? "" : s.slice(at + 2, close);
          if (!/^[0-9a-fA-F]{1,6}$/.test(hex) || Number.parseInt(hex, 16) > 0x10ffff) this.fail("E_SYNTAX", "Malformed \\u{...} escape.", at - 1);
          return { text: String.fromCodePoint(Number.parseInt(hex, 16)), next: close + 1 };
        }
        const hex = s.slice(at + 1, at + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail("E_SYNTAX", "Malformed \\u escape: write four hex digits, such as \\u00e9.", at - 1);
        return { text: String.fromCharCode(Number.parseInt(hex, 16)), next: at + 5 };
      }
      case "\r":
        return { text: "", next: s[at + 1] === "\n" ? at + 2 : at + 1 };
      case "\n":
      case "\u2028":
      case "\u2029":
        return { text: "", next: at + 1 };
      case undefined:
        this.fail("E_SYNTAX", "Unterminated escape at the end of the card source.", at - 1);
      default:
        if (isDigit(c)) this.fail("E_UNSUPPORTED_SYNTAX", "Octal escapes are not supported.", at - 1);
        return { text: c, next: at + 1 };
    }
  }

  private scanString(start: number, newline: boolean): Token {
    const s = this.src;
    const quote = s[start]!;
    let i = start + 1;
    let out = "";
    for (;;) {
      const c = s[i];
      if (c === undefined || c === "\n" || c === "\r") this.fail("E_SYNTAX", "Unterminated string: add the closing quote on the same line.", start);
      if (c === quote) return { kind: "str", value: out, start, end: i + 1, newlineBefore: newline };
      if (c === "\\") {
        const { text, next } = this.readEscape(i + 1);
        out += text;
        i = next;
      } else {
        out += c;
        i++;
      }
    }
  }

  private peek(): Token {
    if (this.ahead === null) this.ahead = this.scan();
    return this.ahead;
  }

  private next(): Token {
    const t = this.peek();
    this.pos = t.end;
    this.ahead = null;
    return t;
  }

  /** 回到某个偏移量重新扫描：试探箭头函数失败、或切换到 JSX / 模板字符串的原文读取时用。 */
  private rewindTo(offset: number): void {
    this.pos = offset;
    this.ahead = null;
  }

  private isPunct(t: Token, value: string): boolean {
    return t.kind === "punct" && t.value === value;
  }

  private describe(t: Token): string {
    if (t.kind === "eof") return "end of input";
    if (t.kind === "str") return "a string";
    if (t.kind === "num") return `number ${t.value}`;
    return `"${t.value}"`;
  }

  private expect(value: string, hint = ""): Token {
    const t = this.peek();
    if (!this.isPunct(t, value)) this.fail("E_SYNTAX", `Expected "${value}" but found ${this.describe(t)}.${hint ? ` ${hint}` : ""}`, t.start);
    return this.next();
  }

  private nest<T>(at: number, run: () => T): T {
    if (++this.depth > MAX_PARSE_DEPTH) this.fail("E_LIMIT_DEPTH", "The card is nested too deeply. Split it into smaller pieces.", at);
    try {
      return run();
    } finally {
      this.depth--;
    }
  }

  /* ───────── 语句 ───────── */

  parseProgram(): Program {
    const body: Statement[] = [];
    for (;;) {
      const t = this.peek();
      if (t.kind === "eof") break;
      if (this.isPunct(t, ";")) {
        this.next();
        continue;
      }
      body.push(this.parseStatement());
    }
    return { body };
  }

  private endStatement(): void {
    const t = this.peek();
    if (this.isPunct(t, ";")) {
      this.next();
      return;
    }
    if (t.kind === "eof" || t.newlineBefore) return;
    if (this.isPunct(t, ",")) this.fail("E_UNSUPPORTED_SYNTAX", "Declare one name per const: write a separate `const` line for each.", t.start);
    this.fail("E_SYNTAX", `Unexpected ${this.describe(t)}: end the statement with a newline or ";".`, t.start);
  }

  private parseStatement(): Statement {
    const t = this.peek();
    if (t.kind === "name") {
      if (t.value === "const") {
        this.next();
        const target = this.parseTarget();
        this.expect("=", "A const needs an initial value.");
        const init = this.parseAssignment();
        this.endStatement();
        return { type: "Const", at: t.start, target, init };
      }
      if (t.value === "export") {
        this.next();
        const d = this.next();
        if (d.kind !== "name" || d.value !== "default") this.fail("E_UNSUPPORTED_SYNTAX", "Only `export default <JSX>` is supported.", d.start);
        const after = this.peek();
        if (after.kind === "name" && (after.value === "function" || after.value === "class")) {
          this.fail("E_UNSUPPORTED_SYNTAX", "Export the card as JSX: export default (<Card>...</Card>).", after.start);
        }
        const expression = this.parseAssignment();
        this.endStatement();
        return { type: "ExportDefault", at: t.start, expression };
      }
      if (STATEMENT_KEYWORDS.has(t.value) || t.value === "async") this.fail("E_UNSUPPORTED_SYNTAX", unsupportedKeyword(t.value), t.start);
    }
    const expression = this.parseAssignment();
    this.endStatement();
    return { type: "ExpressionStatement", at: t.start, expression };
  }

  private parseTarget(): DeclarationTarget {
    const t = this.next();
    if (t.kind === "name") {
      if (RESERVED_WORDS.has(t.value)) this.fail("E_SYNTAX", `\`${t.value}\` is a reserved word and cannot be a name.`, t.start);
      return { kind: "name", name: t.value, at: t.start };
    }
    if (this.isPunct(t, "[")) {
      const names: Name[] = [];
      for (;;) {
        const n = this.peek();
        if (this.isPunct(n, "]")) break;
        if (this.isPunct(n, "...") || this.isPunct(n, ",")) this.fail("E_UNSUPPORTED_SYNTAX", "Only plain names are allowed in array destructuring: const [value, setValue] = state(initial).", n.start);
        if (n.kind !== "name" || RESERVED_WORDS.has(n.value)) this.fail("E_SYNTAX", `Expected a name but found ${this.describe(n)}.`, n.start);
        this.next();
        names.push({ name: n.value, at: n.start });
        const sep = this.peek();
        if (this.isPunct(sep, "=")) this.fail("E_UNSUPPORTED_SYNTAX", "Default values in destructuring are not supported.", sep.start);
        if (this.isPunct(sep, ",")) this.next();
        else break;
      }
      this.expect("]");
      return { kind: "pair", names, at: t.start };
    }
    if (this.isPunct(t, "{")) this.fail("E_UNSUPPORTED_SYNTAX", "Object destructuring is not supported. Read fields with dot access instead, such as data.title.", t.start);
    this.fail("E_SYNTAX", `Expected a name after const but found ${this.describe(t)}.`, t.start);
  }

  /* ───────── 表达式 ───────── */

  /** 赋值表达式这一层：箭头函数、条件表达式；赋值运算在这里拒。 */
  parseAssignment(): Expression {
    const t = this.peek();
    return this.nest(t.start, () => {
      const arrow = this.tryArrow();
      if (arrow) return arrow;
      const e = this.parseConditional();
      const op = this.peek();
      if (op.kind === "punct" && ASSIGNMENT_OPERATORS.has(op.value)) {
        this.fail("E_ASSIGNMENT", "Assignment is not supported: cards cannot change variables. Use state() and call its setter inside an event handler.", op.start);
      }
      return e;
    });
  }

  private tryArrow(): Expression | null {
    const t = this.peek();
    if (t.kind === "name" && t.value === "async") {
      this.next();
      const n = this.peek();
      if (this.isPunct(n, "(") || n.kind === "name") this.fail("E_UNSUPPORTED_SYNTAX", unsupportedKeyword("async"), t.start);
      this.rewindTo(t.start);
      return null;
    }
    if (t.kind === "name" && !RESERVED_WORDS.has(t.value)) {
      this.next();
      const arrow = this.peek();
      if (this.isPunct(arrow, "=>") && !arrow.newlineBefore) {
        this.next();
        return { type: "Arrow", at: t.start, params: [{ name: t.value, at: t.start }], body: this.parseArrowBody() };
      }
      this.rewindTo(t.start);
      return null;
    }
    if (!this.isPunct(t, "(")) return null;
    this.next();
    const params: Name[] = [];
    let shaped = true;
    for (;;) {
      const p = this.peek();
      if (this.isPunct(p, ")")) break;
      if (p.kind !== "name" || RESERVED_WORDS.has(p.value)) {
        shaped = false;
        break;
      }
      this.next();
      params.push({ name: p.value, at: p.start });
      const sep = this.peek();
      if (this.isPunct(sep, ",")) this.next();
      else if (!this.isPunct(sep, ")")) {
        shaped = false;
        break;
      }
    }
    if (shaped && this.isPunct(this.peek(), ")")) {
      this.next();
      const arrow = this.peek();
      if (this.isPunct(arrow, "=>") && !arrow.newlineBefore) {
        this.next();
        return { type: "Arrow", at: t.start, params, body: this.parseArrowBody() };
      }
    }
    this.rewindTo(t.start);
    return null;
  }

  private parseArrowBody(): Expression | Block {
    const t = this.peek();
    if (!this.isPunct(t, "{")) return this.parseAssignment();
    this.next();
    const body: Expression[] = [];
    for (;;) {
      const s = this.peek();
      if (this.isPunct(s, "}")) break;
      if (this.isPunct(s, ";")) {
        this.next();
        continue;
      }
      if (s.kind === "eof") this.fail("E_SYNTAX", 'Unterminated function body: add the closing "}".', t.start);
      if (s.kind === "name" && (STATEMENT_KEYWORDS.has(s.value) || s.value === "async")) {
        this.fail(
          "E_UNSUPPORTED_SYNTAX",
          `\`${s.value}\` is not allowed in a function body. An event handler body lists action calls, such as setCount(count + 1); a .map or .filter callback is one expression, such as item => item.name.`,
          s.start,
        );
      }
      body.push(this.parseAssignment());
      const end = this.peek();
      if (this.isPunct(end, ";")) this.next();
      else if (!this.isPunct(end, "}") && !end.newlineBefore) this.fail("E_SYNTAX", `Unexpected ${this.describe(end)}: put each action call on its own line or end it with ";".`, end.start);
    }
    this.next();
    return { type: "Block", at: t.start, body };
  }

  private parseConditional(): Expression {
    const test = this.parseBinary(0);
    const q = this.peek();
    if (!this.isPunct(q, "?")) return test;
    this.next();
    const consequent = this.parseAssignment();
    this.expect(":", "A conditional expression needs both branches: cond ? a : b.");
    const alternate = this.parseAssignment();
    return { type: "Conditional", at: test.at, test, consequent, alternate };
  }

  private binaryOperator(t: Token): string | null {
    if (t.kind === "punct" && BINARY_PRECEDENCE[t.value] !== undefined) return t.value;
    if (t.kind === "name" && (t.value === "in" || t.value === "instanceof")) return t.value;
    return null;
  }

  private parseBinary(minPrecedence: number): Expression {
    let left = this.parseUnary();
    // 左结合的长串（a + b + c …）在这里是循环，不经过 nest()；照样计入深度，语法树才不会深到压垮后面的递归。
    let links = 0;
    for (;;) {
      const t = this.peek();
      const op = this.binaryOperator(t);
      if (op === null) return left;
      const precedence = BINARY_PRECEDENCE[op]!;
      if (precedence < minPrecedence) return left;
      if (op === "==" || op === "!=") {
        this.fail("E_LOOSE_EQUALITY", `\`${op}\` is not supported: use \`${op}=\`.`, t.start);
      }
      if (op === "in" || op === "instanceof") this.fail("E_UNSUPPORTED_SYNTAX", unsupportedKeyword(op), t.start);
      if (op === "**") this.fail("E_UNSUPPORTED_SYNTAX", "`**` is not supported: multiply instead.", t.start);
      if (op === "&" || op === "|" || op === "^" || op === "<<" || op === ">>" || op === ">>>") {
        this.fail("E_UNSUPPORTED_SYNTAX", `Bitwise operator \`${op}\` is not supported.${op === "&" || op === "|" ? ` Did you mean \`${op}${op}\`?` : ""}`, t.start);
      }
      if (this.depth + ++links > MAX_PARSE_DEPTH) this.fail("E_LIMIT_DEPTH", "The expression is nested too deeply. Split it into smaller const declarations.", t.start);
      this.next();
      const right = this.parseBinary(precedence + 1);
      if (op === "??" || op === "&&" || op === "||") {
        const clash = (e: Expression): boolean =>
          e.type === "Logical" && !this.parenthesized.has(e) && (op === "??" ? e.operator !== "??" : e.operator === "??");
        if (clash(left) || clash(right)) this.fail("E_SYNTAX", "Mixing ?? with || or && needs parentheses, such as (a || b) ?? c.", t.start);
      }
      left =
        op === "&&" || op === "||" || op === "??"
          ? { type: "Logical", at: left.at, operator: op, left, right }
          : { type: "Binary", at: left.at, operator: op as "+", left, right };
    }
  }

  private parseUnary(): Expression {
    const t = this.peek();
    return this.nest(t.start, () => {
      if (t.kind === "punct") {
        if (t.value === "!" || t.value === "-" || t.value === "+") {
          this.next();
          return { type: "Unary", at: t.start, operator: t.value, argument: this.parseUnary() };
        }
        if (t.value === "++" || t.value === "--") this.fail("E_ASSIGNMENT", `\`${t.value}\` is not supported: cards cannot change variables. Use state() and its setter.`, t.start);
        if (t.value === "~") this.fail("E_UNSUPPORTED_SYNTAX", "Bitwise operator `~` is not supported.", t.start);
      }
      if (t.kind === "name" && (t.value === "typeof" || t.value === "void" || t.value === "delete" || t.value === "await")) {
        this.fail("E_UNSUPPORTED_SYNTAX", unsupportedKeyword(t.value), t.start);
      }
      const e = this.parseCallMember();
      const after = this.peek();
      if ((this.isPunct(after, "++") || this.isPunct(after, "--")) && !after.newlineBefore) {
        this.fail("E_ASSIGNMENT", `\`${after.value}\` is not supported: cards cannot change variables. Use state() and its setter.`, after.start);
      }
      return e;
    });
  }

  private propertyName(): Token {
    const t = this.next();
    if (t.kind !== "name") this.fail("E_SYNTAX", `Expected a property name but found ${this.describe(t)}.`, t.start);
    return t;
  }

  private parseCallMember(): Expression {
    let e = this.parsePrimary();
    let links = 0;
    for (;;) {
      const t = this.peek();
      if (this.depth + links++ > MAX_PARSE_DEPTH) this.fail("E_LIMIT_DEPTH", "The expression is nested too deeply. Split it into smaller const declarations.", t.start);
      if (this.isPunct(t, ".")) {
        this.next();
        const p = this.propertyName();
        e = { type: "Member", at: e.at, object: e, property: p.value, propertyAt: p.start, optional: false };
      } else if (this.isPunct(t, "?.")) {
        this.next();
        const n = this.peek();
        if (this.isPunct(n, "(")) e = { type: "Call", at: e.at, callee: e, args: this.parseArguments(), optional: true };
        else if (this.isPunct(n, "[")) {
          this.next();
          const index = this.parseAssignment();
          this.expect("]");
          e = { type: "Index", at: e.at, object: e, index, optional: true };
        } else {
          const p = this.propertyName();
          e = { type: "Member", at: e.at, object: e, property: p.value, propertyAt: p.start, optional: true };
        }
      } else if (this.isPunct(t, "[") && !t.newlineBefore) {
        this.next();
        const index = this.parseAssignment();
        this.expect("]");
        e = { type: "Index", at: e.at, object: e, index, optional: false };
      } else if (this.isPunct(t, "(")) {
        e = { type: "Call", at: e.at, callee: e, args: this.parseArguments(), optional: false };
      } else if (this.isPunct(t, "`")) {
        this.fail("E_UNSUPPORTED_SYNTAX", "Tagged templates are not supported.", t.start);
      } else {
        return e;
      }
    }
  }

  private parseArguments(): Expression[] {
    this.expect("(");
    const args: Expression[] = [];
    for (;;) {
      const t = this.peek();
      if (this.isPunct(t, ")")) break;
      if (this.isPunct(t, "...")) this.fail("E_UNSUPPORTED_SYNTAX", "Spread arguments (...x) are not supported.", t.start);
      args.push(this.parseAssignment());
      const sep = this.peek();
      if (this.isPunct(sep, ",")) this.next();
      else break;
    }
    this.expect(")", "Arguments are separated by commas.");
    return args;
  }

  private parsePrimary(): Expression {
    const t = this.peek();
    switch (t.kind) {
      case "num":
        this.next();
        return { type: "Literal", at: t.start, value: t.number! };
      case "str":
        this.next();
        return { type: "Literal", at: t.start, value: t.value };
      case "eof":
        this.fail("E_SYNTAX", "Unexpected end of the card source: something is unfinished.", t.start);
      case "name": {
        this.next();
        if (t.value === "true" || t.value === "false") return { type: "Literal", at: t.start, value: t.value === "true" };
        if (t.value === "null") return { type: "Literal", at: t.start, value: null };
        if (RESERVED_WORDS.has(t.value) || t.value === "async") this.fail("E_UNSUPPORTED_SYNTAX", unsupportedKeyword(t.value), t.start);
        return { type: "Identifier", at: t.start, name: t.value };
      }
      case "punct":
        break;
    }
    switch (t.value) {
      case "(": {
        this.next();
        const e = this.parseAssignment();
        const c = this.peek();
        if (this.isPunct(c, ",")) this.fail("E_UNSUPPORTED_SYNTAX", "The comma operator is not supported.", c.start);
        this.expect(")");
        this.parenthesized.add(e);
        return e;
      }
      case "[":
        return this.parseArrayLiteral();
      case "{":
        return this.parseObjectLiteral();
      case "`":
        return this.parseTemplate();
      case "<": {
        this.rewindTo(t.start);
        const element = this.parseJsx();
        this.rewindTo(this.pos);
        return element;
      }
      case "/":
      case "/=":
        this.fail("E_UNSUPPORTED_SYNTAX", "Regular expression literals are not supported.", t.start);
      case "...":
        this.fail("E_UNSUPPORTED_SYNTAX", "Spread (...x) is not supported.", t.start);
      default:
        this.fail("E_SYNTAX", `Unexpected ${this.describe(t)}.`, t.start);
    }
  }

  private parseArrayLiteral(): Expression {
    const open = this.next();
    const elements: Expression[] = [];
    for (;;) {
      const t = this.peek();
      if (this.isPunct(t, "]")) break;
      if (this.isPunct(t, ",")) this.fail("E_SYNTAX", "Empty array slots are not supported.", t.start);
      if (this.isPunct(t, "...")) this.fail("E_UNSUPPORTED_SYNTAX", "Spread (...x) is not supported.", t.start);
      elements.push(this.parseAssignment());
      const sep = this.peek();
      if (this.isPunct(sep, ",")) this.next();
      else break;
    }
    this.expect("]", "Array items are separated by commas.");
    return { type: "Array", at: open.start, elements };
  }

  private parseObjectLiteral(): Expression {
    const open = this.next();
    const properties: Property[] = [];
    for (;;) {
      const t = this.peek();
      if (this.isPunct(t, "}")) break;
      if (this.isPunct(t, "...")) this.fail("E_UNSUPPORTED_SYNTAX", "Spread (...x) is not supported.", t.start);
      if (this.isPunct(t, "[")) this.fail("E_UNSUPPORTED_SYNTAX", "Computed keys ([key]: value) are not supported.", t.start);
      let key: string;
      if (t.kind === "name" || t.kind === "str") key = t.value;
      else if (t.kind === "num") key = String(t.number);
      else this.fail("E_SYNTAX", `Expected a property name but found ${this.describe(t)}.`, t.start);
      this.next();
      const after = this.peek();
      if (this.isPunct(after, ":")) {
        this.next();
        properties.push({ key, at: t.start, value: this.parseAssignment() });
      } else if (this.isPunct(after, "(")) {
        this.fail("E_UNSUPPORTED_SYNTAX", "Object methods are not supported.", t.start);
      } else if (t.kind === "name" && !RESERVED_WORDS.has(t.value)) {
        // 简写 `{ id }` 即 `{ id: id }`
        properties.push({ key, at: t.start, value: { type: "Identifier", at: t.start, name: t.value } });
      } else {
        this.fail("E_SYNTAX", `Expected ":" after ${this.describe(t)}.`, after.start);
      }
      const sep = this.peek();
      if (this.isPunct(sep, ",")) this.next();
      else break;
    }
    this.expect("}", "Object properties are separated by commas.");
    return { type: "Object", at: open.start, properties };
  }

  /** 模板字符串按原文读；`${` 处切回表达式解析，读完 `}` 再接着读原文。 */
  private parseTemplate(): Expression {
    const open = this.peek();
    const s = this.src;
    let i = open.start + 1;
    const quasis: string[] = [];
    const expressions: Expression[] = [];
    let cooked = "";
    for (;;) {
      const c = s[i];
      if (c === undefined) this.fail("E_SYNTAX", "Unterminated template literal: add the closing backtick.", open.start);
      if (c === "`") {
        quasis.push(cooked);
        this.rewindTo(i + 1);
        return { type: "Template", at: open.start, quasis, expressions };
      }
      if (c === "\\") {
        const { text, next } = this.readEscape(i + 1);
        cooked += text;
        i = next;
      } else if (c === "\r") {
        // 与 JS 相同：模板里的 CRLF 与 CR 都读成 LF
        cooked += "\n";
        i += s[i + 1] === "\n" ? 2 : 1;
      } else if (c === "$" && s[i + 1] === "{") {
        quasis.push(cooked);
        cooked = "";
        this.rewindTo(i + 2);
        expressions.push(this.parseAssignment());
        const close = this.peek();
        if (!this.isPunct(close, "}")) this.fail("E_SYNTAX", `Expected "}" to close \${...} but found ${this.describe(close)}.`, close.start);
        i = close.end;
      } else {
        cooked += c;
        i++;
      }
    }
  }

  /* ───────── JSX（按原文读） ───────── */

  private skipJsxTrivia(): void {
    this.pos = this.skipTrivia(this.pos).index;
    this.ahead = null;
  }

  private readJsxName(): string {
    const m = /^[A-Za-z_$][A-Za-z0-9_$\-:.]*/.exec(this.src.slice(this.pos, this.pos + 200));
    if (!m) return "";
    this.pos += m[0].length;
    return m[0];
  }

  /** 读 `{表达式}` 里的表达式，结束时停在 `}` 之后。 */
  private parseJsxExpression(open: number): Expression {
    this.rewindTo(open + 1);
    const e = this.parseAssignment();
    const close = this.peek();
    if (!this.isPunct(close, "}")) this.fail("E_SYNTAX", `Expected "}" to close {...} but found ${this.describe(close)}.`, close.start);
    this.rewindTo(close.end);
    return e;
  }

  parseJsx(): JSXElement | JSXFragment {
    const start = this.pos;
    return this.nest(start, () => {
      const s = this.src;
      this.pos++; // "<"
      this.skipJsxTrivia();
      if (s[this.pos] === ">") {
        this.pos++;
        return { type: "JSXFragment", at: start, children: this.parseJsxChildren(null, start) };
      }
      const nameAt = this.pos;
      const name = this.readJsxName();
      if (!name) this.fail("E_SYNTAX", "Expected a component name after <.", nameAt);
      if (/[-:.]/.test(name)) this.fail("E_JSX", `<${name}> is not a valid component name: use a plain catalog component name such as <Text>.`, nameAt);
      if (!/^[A-Z]/.test(name)) {
        this.fail("E_JSX", `<${name}> is not a component: lowercase tags are HTML elements, which cards cannot use. Use a catalog component such as <Text> or <Stack>.`, nameAt);
      }
      const attributes: JSXAttribute[] = [];
      const seen = new Set<string>();
      for (;;) {
        this.skipJsxTrivia();
        const c = s[this.pos];
        if (c === undefined) this.fail("E_SYNTAX", `Unclosed <${name}>: the tag never ends.`, start);
        if (c === "/") {
          if (s[this.pos + 1] !== ">") this.fail("E_SYNTAX", `Expected "/>" to close <${name}>.`, this.pos);
          this.pos += 2;
          return { type: "JSXElement", at: start, name, attributes, children: [] };
        }
        if (c === ">") {
          this.pos++;
          return { type: "JSXElement", at: start, name, attributes, children: this.parseJsxChildren(name, start) };
        }
        if (c === "{") {
          const after = this.skipTrivia(this.pos + 1).index;
          if (s.startsWith("...", after)) this.fail("E_UNSUPPORTED_SYNTAX", "Spread attributes ({...props}) are not supported: write each prop.", this.pos);
          this.fail("E_SYNTAX", `Expected an attribute name in <${name}> but found "{".`, this.pos);
        }
        const attrAt = this.pos;
        const attr = this.readJsxName();
        if (!attr) this.fail("E_SYNTAX", `Unexpected ${JSON.stringify(c)} in <${name}>.`, attrAt);
        if (/[-:.]/.test(attr)) this.fail("E_JSX", `Attribute "${attr}" is not supported: prop names are plain identifiers such as tone or onPress.`, attrAt);
        if (seen.has(attr)) this.fail("E_JSX", `<${name}> has the attribute "${attr}" twice.`, attrAt);
        seen.add(attr);
        this.skipJsxTrivia();
        if (s[this.pos] !== "=") {
          attributes.push({ name: attr, at: attrAt, value: { type: "Literal", at: attrAt, value: true } });
          continue;
        }
        this.pos++;
        this.skipJsxTrivia();
        const v = s[this.pos];
        if (v === '"' || v === "'") {
          const close = s.indexOf(v, this.pos + 1);
          if (close < 0) this.fail("E_SYNTAX", `Unterminated attribute value for "${attr}".`, this.pos);
          attributes.push({ name: attr, at: attrAt, value: { type: "Literal", at: this.pos, value: decodeEntities(s.slice(this.pos + 1, close)) } });
          this.pos = close + 1;
        } else if (v === "{") {
          const inner = this.skipTrivia(this.pos + 1).index;
          if (s[inner] === "}") this.fail("E_JSX", `The value of "${attr}" is empty: write a value inside {...}.`, this.pos);
          attributes.push({ name: attr, at: attrAt, value: this.parseJsxExpression(this.pos) });
        } else if (v === "<") {
          this.fail("E_JSX", `The value of "${attr}" cannot be a JSX element: pass it as a child instead.`, this.pos);
        } else {
          this.fail("E_SYNTAX", `Expected a quoted string or {...} as the value of "${attr}".`, this.pos);
        }
      }
    });
  }

  private parseJsxChildren(name: string | null, openAt: number): JSXChild[] {
    const s = this.src;
    const children: JSXChild[] = [];
    const label = name === null ? "<>" : `<${name}>`;
    for (;;) {
      const c = s[this.pos];
      if (c === undefined) this.fail("E_SYNTAX", `Unclosed ${label}: add </${name ?? ""}>.`, openAt);
      if (c === "<") {
        if (s[this.pos + 1] === "/") {
          const closeAt = this.pos;
          this.pos += 2;
          this.skipJsxTrivia();
          const closing = this.readJsxName();
          this.skipJsxTrivia();
          if (s[this.pos] !== ">") this.fail("E_SYNTAX", `Expected ">" to finish </${closing}>.`, this.pos);
          this.pos++;
          if (closing !== (name ?? "")) {
            this.fail("E_SYNTAX", `Expected </${name ?? ""}> to close ${label} but found </${closing}>.`, closeAt);
          }
          return children;
        }
        children.push(this.parseJsx());
        continue;
      }
      if (c === "{") {
        const at = this.pos;
        const inner = this.skipTrivia(this.pos + 1).index;
        if (s[inner] === "}") {
          // 空的 {} 或只有注释的 {/* … */}
          this.pos = inner + 1;
          continue;
        }
        if (s.startsWith("...", inner)) this.fail("E_UNSUPPORTED_SYNTAX", "Spread children ({...items}) are not supported: use items.map(...).", at);
        children.push({ type: "JSXExpression", at, expression: this.parseJsxExpression(at) });
        continue;
      }
      if (c === "}") this.fail("E_SYNTAX", "Unexpected \"}\" in JSX text. To show a brace, write {\"}\"}.", this.pos);
      const at = this.pos;
      let end = this.pos;
      while (end < s.length && s[end] !== "<" && s[end] !== "{" && s[end] !== "}") end++;
      const value = cleanJsxText(decodeEntities(s.slice(this.pos, end)));
      this.pos = end;
      if (value) children.push({ type: "JSXText", at, value });
    }
  }
}

/** 把卡片源码解析成语法树。第一处错误即抛 `CompileFailure`。 */
export function parse(source: string): Program {
  return new Parser(source).parseProgram();
}
