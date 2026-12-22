/**
 * 极简 Markdown → HTML：段落、标题、列表、引用、表格（GFM）、行内代码、粗斜体、非 ui 的代码块。
 * 先整体转义再加标记，输出可以直接放进 innerHTML。参考渲染端只需要把界面块周围的文字排得体面。
 */
function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function inline(s: string): string {
  return esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>");
}

const cells = (row: string): string[] =>
  row
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());

const isTableRule = (line: string | undefined): boolean => line !== undefined && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);

export function markdownToHtml(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  let list: { tag: "ul" | "ol"; items: string[] } | null = null;
  let code: string[] | null = null;
  const flushPara = () => {
    if (para.length > 0) out.push(`<p>${inline(para.join(" "))}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list !== null) out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${list.tag}>`);
    list = null;
  };
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]!;
    if (code !== null) {
      if (/^\s*(```|~~~)/.test(line)) {
        out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
        code = null;
      } else code.push(line);
      continue;
    }
    if (/^\s*(```|~~~)/.test(line)) {
      flushPara();
      flushList();
      code = [];
      continue;
    }
    if (line.includes("|") && isTableRule(lines[li + 1])) {
      flushPara();
      flushList();
      const head = cells(line);
      const align = cells(lines[li + 1]!).map((c) => (c.endsWith(":") ? (c.startsWith(":") ? "center" : "right") : "left"));
      const rows: string[][] = [];
      li += 2;
      while (li < lines.length && lines[li]!.includes("|") && lines[li]!.trim() !== "") rows.push(cells(lines[li++]!));
      li--;
      const td = (tag: string, c: string, i: number) => `<${tag} style="text-align:${align[i] ?? "left"}">${inline(c)}</${tag}>`;
      out.push(
        `<table><thead><tr>${head.map((c, i) => td("th", c, i)).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${head.map((_, i) => td("td", r[i] ?? "", i)).join("")}</tr>`).join("")}</tbody></table>`,
      );
      continue;
    }
    const hm = /^(#{1,6})\s+(.*)$/.exec(line);
    if (hm !== null) {
      flushPara();
      flushList();
      const lvl = Math.min(3, hm[1]!.length);
      out.push(`<h${lvl}>${inline(hm[2]!)}</h${lvl}>`);
      continue;
    }
    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ul !== null || ol !== null) {
      flushPara();
      const tag = ul !== null ? "ul" : "ol";
      if (list === null || list.tag !== tag) {
        flushList();
        list = { tag, items: [] };
      }
      list.items.push((ul ?? ol)![1]!);
      continue;
    }
    const bq = /^>\s?(.*)$/.exec(line);
    if (bq !== null) {
      flushPara();
      flushList();
      out.push(`<blockquote>${inline(bq[1]!)}</blockquote>`);
      continue;
    }
    if (line.trim() === "") {
      flushPara();
      flushList();
      continue;
    }
    flushList();
    para.push(line.trim());
  }
  if (code !== null) out.push(`<pre><code>${esc((code as string[]).join("\n"))}</code></pre>`);
  flushPara();
  flushList();
  return out.join("\n");
}
