/** 回答文字切成的一段：普通 Markdown，或一个界面块（设计 §3）。 */
export type AnswerSegment =
  | { readonly kind: "markdown"; readonly text: string }
  | {
      readonly kind: "ui";
      /** 这个界面块在回答里的序号，从 0 起。 */
      readonly index: number;
      /** 围栏里的源码，不含围栏行。 */
      readonly source: string;
      /** 结束围栏已经出现。 */
      readonly closed: boolean;
    };

export interface SplitOptions {
  /**
   * true：文字还在增长。最后一行没写完、又可能是围栏行时，先不归入任何一段，
   * 免得 `` ``` `` 半截闪成正文。
   */
  readonly streaming?: boolean;
}

interface Fence {
  readonly char: "`" | "~";
  readonly length: number;
  readonly indent: number;
  readonly info: string;
}

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;

function parseFenceOpen(line: string): Fence | null {
  const m = FENCE_OPEN.exec(line);
  if (m === null) return null;
  const marks = m[2]!;
  const info = m[3]!;
  const char = marks[0] as "`" | "~";
  // CommonMark：反引号围栏的信息串里不能再有反引号。
  if (char === "`" && info.includes("`")) return null;
  return { char, length: marks.length, indent: m[1]!.length, info: info.trim() };
}

function isFenceClose(line: string, open: Fence): boolean {
  const m = /^( {0,3})(`{3,}|~{3,})\s*$/.exec(line);
  return m !== null && m[2]![0] === open.char && m[2]!.length >= open.length;
}

function isUiInfo(info: string): boolean {
  return info.split(/\s+/)[0] === "ui";
}

/** 可能还会长成围栏行的半行：只有缩进和反引号或波浪号，或者是开围栏但信息串可能没写完。 */
function mayBecomeFence(partial: string): boolean {
  return /^ {0,3}(`|~)/.test(partial);
}

function stripIndent(line: string, n: number): string {
  let i = 0;
  while (i < n && line[i] === " ") i++;
  return line.slice(i);
}

/** 把回答文字切成 Markdown 段与界面块。非 `ui` 围栏里的内容原样归入 Markdown，里面的 ```` ```ui ```` 不算。 */
export function splitAnswer(text: string, options: SplitOptions = {}): AnswerSegment[] {
  // 写完的回答：最后一行即使没有换行也是完整的一行（例如结尾的结束围栏）。补一个换行按整行处理，最后再去掉。
  if (options.streaming !== true && text.length > 0 && !text.endsWith("\n")) {
    const segs = splitAnswer(text + "\n", { streaming: true });
    const last = segs[segs.length - 1];
    if (last !== undefined && last.kind === "markdown") segs[segs.length - 1] = { kind: "markdown", text: last.text.slice(0, -1) };
    return segs.filter((s) => s.kind !== "markdown" || s.text.length > 0);
  }
  const segments: AnswerSegment[] = [];
  const lines = text.split("\n");
  // 最后一个元素是没有换行结尾的半行（文字以换行结尾时为空串）。
  const partial = lines.pop()!;
  let md = "";
  let index = 0;
  let open: Fence | null = null;
  let openIsUi = false;
  let body: string[] = [];

  const flushMd = () => {
    if (md.length > 0) segments.push({ kind: "markdown", text: md });
    md = "";
  };

  for (const line of lines) {
    if (open === null) {
      const f = parseFenceOpen(line);
      if (f !== null && isUiInfo(f.info)) {
        flushMd();
        open = f;
        openIsUi = true;
        body = [];
        continue;
      }
      if (f !== null) {
        open = f;
        openIsUi = false;
      }
      md += line + "\n";
      continue;
    }
    if (isFenceClose(line, open)) {
      if (openIsUi) {
        segments.push({ kind: "ui", index: index++, source: body.join("\n"), closed: true });
      } else {
        md += line + "\n";
      }
      open = null;
      openIsUi = false;
      continue;
    }
    if (openIsUi) body.push(stripIndent(line, open.indent));
    else md += line + "\n";
  }

  const streaming = options.streaming === true;
  if (open !== null && openIsUi) {
    // 没闭合的界面块：流式时半行若可能是结束围栏就先扣下。
    if (partial.length > 0 && !(streaming && /^ {0,3}(`|~)+\s*$/.test(partial))) {
      body.push(stripIndent(partial, open.indent));
    }
    segments.push({ kind: "ui", index: index++, source: body.join("\n"), closed: false });
    return segments;
  }
  if (partial.length > 0) {
    if (open === null && streaming && mayBecomeFence(partial)) {
      // 扣下，等这一行写完再判。
    } else {
      md += partial;
    }
  }
  flushMd();
  return segments;
}

/** 去掉回答里的界面块，只留 Markdown 文字。给只显示文字的地方用（设计 §9）。 */
export function stripUiBlocks(text: string): string {
  const parts = splitAnswer(text).flatMap((s) => (s.kind === "markdown" ? [s.text] : []));
  return parts.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
