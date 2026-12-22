/**
 * 界面块源码的扫描器（设计 §4.1 第 2 步）。不建语法树，只跟踪字符串、模板、注释、括号栈与 JSX 标签栈，
 * 产出两样东西：
 *
 * - **安全位置**：每个完整的 JSX 元素之后、每条完整的顶层语句之后，各记一个位置和「从这里补全要追加的闭合串」。
 *   流式时从最后一个安全位置往前试，第一个补全后能解析的就是这一版。
 * - **补分号的位置**：顶层一行以 `<大写字母` 或 `<>` 开头、上一个记号是值的时候，JS 的自动分号不会插进来
 *   （`f(n)\n<Stack>` 会被当成小于号）。在上一个记号末尾补一个 `;`。
 *
 * 扫描是近似的：正则字面量按「前一个记号是运算符」判断。判错只会让某个安全位置补全后解析失败，退到更早的位置。
 */

type Frame =
  | { readonly t: "js"; readonly close: ")" | "]" | "}" | "${" | null }
  | { readonly t: "tmpl" }
  | { readonly t: "tag"; readonly name: string }
  | { readonly t: "children"; readonly name: string };

export interface Checkpoint {
  /** 源码切到这里（不含）。 */
  readonly pos: number;
  /** 追加在切口后面的闭合串。 */
  readonly closers: string;
}

export interface ScanResult {
  readonly checkpoints: readonly Checkpoint[];
  /** 要插 `;` 的位置，升序。 */
  readonly asiPoints: readonly number[];
  /** 扫到末尾时栈是空的、不在字符串或注释里：整段源码本身就是一个完整的切口。 */
  readonly balanced: boolean;
}

const EXPR_KEYWORDS = new Set([
  "return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "yield", "await", "instanceof",
]);

function isIdStart(c: string | undefined): boolean {
  return c !== undefined && /[A-Za-z_$\u00c0-\uffff]/.test(c);
}
function isIdPart(c: string | undefined): boolean {
  return c !== undefined && /[A-Za-z0-9_$\u00c0-\uffff]/.test(c);
}

function closersOf(stack: readonly Frame[]): string {
  let s = "";
  for (let i = stack.length - 1; i >= 1; i--) {
    const f = stack[i]!;
    switch (f.t) {
      case "js":
        s += f.close === "${" ? "}" : (f.close ?? "");
        break;
      case "tmpl":
        s += "`";
        break;
      case "tag":
        s += "/>";
        break;
      case "children":
        s += `</${f.name}>`;
        break;
    }
  }
  return s;
}

export function scanBlock(src: string): ScanResult {
  const stack: Frame[] = [{ t: "js", close: null }];
  const checkpoints: Checkpoint[] = [];
  const asiPoints: number[] = [];
  /** 上一个有效记号：值（标识符、数字、字符串、右括号）还是运算符。 */
  let prev: "value" | "op" = "op";
  let prevEnd = 0;
  let lineHasToken = false;
  let i = 0;
  const n = src.length;
  let truncated = false;

  const top = () => stack[stack.length - 1]!;
  const mark = (pos: number) => checkpoints.push({ pos, closers: closersOf(stack) });

  /** 跳过引号字符串；返回结束位置（不含），没闭合返回 -1。 */
  const skipQuoted = (start: number, q: string, escapes: boolean): number => {
    let j = start + 1;
    while (j < n) {
      const c = src[j]!;
      if (escapes && c === "\\") {
        j += 2;
        continue;
      }
      if (c === q) return j + 1;
      if (escapes && c === "\n") return -1;
      j++;
    }
    return -1;
  };

  const elementDone = (pos: number) => {
    prev = "value";
    prevEnd = pos;
    mark(pos);
  };

  while (i < n) {
    const f = top();
    const c = src[i]!;

    if (f.t === "tmpl") {
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "`") {
        stack.pop();
        i++;
        prev = "value";
        prevEnd = i;
        continue;
      }
      if (c === "$" && src[i + 1] === "{") {
        stack.push({ t: "js", close: "${" });
        i += 2;
        prev = "op";
        continue;
      }
      i++;
      continue;
    }

    if (f.t === "children") {
      if (c === "{") {
        stack.push({ t: "js", close: "}" });
        i++;
        prev = "op";
        continue;
      }
      if (c === "<") {
        if (src[i + 1] === "/") {
          const end = src.indexOf(">", i + 2);
          if (end === -1) {
            truncated = true;
            break;
          }
          stack.pop();
          i = end + 1;
          elementDone(i);
          continue;
        }
        if (!openTag()) break;
        continue;
      }
      i++;
      continue;
    }

    if (f.t === "tag") {
      if (/\s/.test(c)) {
        i++;
        continue;
      }
      if (c === "/" && src[i + 1] === ">") {
        stack.pop();
        i += 2;
        elementDone(i);
        continue;
      }
      if (c === ">") {
        stack.pop();
        stack.push({ t: "children", name: f.name });
        i++;
        continue;
      }
      if (c === "{") {
        stack.push({ t: "js", close: "}" });
        i++;
        prev = "op";
        continue;
      }
      if (c === '"' || c === "'") {
        const end = skipQuoted(i, c, false);
        if (end === -1) {
          truncated = true;
          break;
        }
        i = end;
        continue;
      }
      // 属性名、`=` 等。
      i++;
      continue;
    }

    // js 帧
    if (c === "\n") {
      if (stack.length === 1) mark(i);
      lineHasToken = false;
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      const end = src.indexOf("\n", i);
      i = end === -1 ? n : end;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end === -1) {
        truncated = true;
        break;
      }
      i = end + 2;
      continue;
    }
    const startOfLine = !lineHasToken;
    lineHasToken = true;
    if (c === '"' || c === "'") {
      const end = skipQuoted(i, c, true);
      if (end === -1) {
        truncated = true;
        break;
      }
      i = end;
      prev = "value";
      prevEnd = i;
      continue;
    }
    if (c === "`") {
      stack.push({ t: "tmpl" });
      i++;
      continue;
    }
    if (c === "/" && prev === "op") {
      // 正则字面量。
      let j = i + 1;
      let inClass = false;
      while (j < n) {
        const d = src[j]!;
        if (d === "\\") {
          j += 2;
          continue;
        }
        if (d === "\n") break;
        if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) break;
        j++;
      }
      if (j >= n || src[j] !== "/") {
        truncated = true;
        break;
      }
      j++;
      while (isIdPart(src[j])) j++;
      i = j;
      prev = "value";
      prevEnd = i;
      continue;
    }
    if (isIdStart(c)) {
      let j = i + 1;
      while (isIdPart(src[j])) j++;
      const word = src.slice(i, j);
      i = j;
      prev = EXPR_KEYWORDS.has(word) ? "op" : "value";
      prevEnd = i;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      let j = i + 1;
      while (/[0-9A-Za-z_.]/.test(src[j] ?? "")) j++;
      i = j;
      prev = "value";
      prevEnd = i;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      stack.push({ t: "js", close: c === "(" ? ")" : c === "[" ? "]" : "}" });
      i++;
      prev = "op";
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      if (f.close === c || (c === "}" && f.close === "${")) {
        stack.pop();
        i++;
        if (f.close === "${") {
          // 回到模板文字。
          continue;
        }
        prev = "value";
        prevEnd = i;
        continue;
      }
      // 括号不配对：源码本身有错，后面的位置都不安全。
      truncated = true;
      break;
    }
    if (c === "<") {
      const next = src[i + 1];
      const jsxStart = next === ">" || isIdStart(next);
      if (jsxStart && stack.length === 1 && startOfLine && prev === "value" && (next === ">" || /[A-Z]/.test(next!))) {
        asiPoints.push(prevEnd);
        prev = "op";
      }
      if (jsxStart && prev === "op") {
        if (!openTag()) break;
        continue;
      }
      i++;
      prev = "op";
      continue;
    }
    if (c === ";") {
      i++;
      prev = "op";
      prevEnd = i;
      if (stack.length === 1) mark(i);
      continue;
    }
    // 其余标点都当运算符。
    i++;
    prev = "op";
    continue;
  }

  /** 从 `<` 读开始标签名，压入 tag 帧；`<>` 直接进 children。名字没写完返回 false。 */
  function openTag(): boolean {
    let j = i + 1;
    if (src[j] === ">") {
      stack.push({ t: "children", name: "" });
      i = j + 1;
      return true;
    }
    while (j < n && /[A-Za-z0-9_$.:-]/.test(src[j]!)) j++;
    if (j >= n) {
      truncated = true;
      return false;
    }
    stack.push({ t: "tag", name: src.slice(i + 1, j) });
    i = j;
    return true;
  }

  const balanced = !truncated && stack.length === 1;
  return { checkpoints, asiPoints, balanced };
}

/** 在 `pos` 之前的补分号位置插上 `;`，再接上闭合串。 */
export function candidateAt(src: string, scan: ScanResult, pos: number, closers: string): string {
  let out = "";
  let last = 0;
  for (const p of scan.asiPoints) {
    if (p > pos) break;
    out += src.slice(last, p) + ";";
    last = p;
  }
  return out + src.slice(last, pos) + closers;
}
