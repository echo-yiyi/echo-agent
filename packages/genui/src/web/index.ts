/**
 * `@echo-agent/genui/web`：网页参考渲染器（设计 §11 R4）。把一条回答（Markdown 段 + 界面块）画进 DOM，
 * 界面块按补丁增量更新；长相交给主题（`GENUI_CSS` + `themeClass()`）。
 */
import type { AnswerView } from "../runtime/answer-view.ts";
import { markdownToHtml } from "./markdown.ts";
import { mountBlock, type MountOptions } from "./renderer.ts";

export { mountBlock, type MountOptions } from "./renderer.ts";
export { GENUI_CSS, THEME_LABELS, THEMES, themeClass, type ThemeName } from "./theme.ts";
export { markdownToHtml } from "./markdown.ts";

export interface AnswerMount {
  /** `view.update()` 之后调一次：段落有变就重排，新出现的界面块挂上。 */
  refresh(): void;
  dispose(): void;
}

/** 把一条回答挂进容器。流式时每次 `view.update()` 之后调 `refresh()`。 */
export function mountAnswer(container: HTMLElement, view: AnswerView, options: MountOptions = {}): AnswerMount {
  type Slot = { kind: "markdown"; el: HTMLElement; text: string } | { kind: "ui"; el: HTMLElement; index: number; unmount: (() => void) | null };
  const slots: Slot[] = [];

  const refresh = () => {
    const segs = view.segments;
    segs.forEach((seg, i) => {
      let slot = slots[i];
      if (slot !== undefined && (slot.kind !== seg.kind || (seg.kind === "ui" && slot.kind === "ui" && slot.index !== seg.index))) {
        if (slot.kind === "ui") slot.unmount?.();
        slot.el.remove();
        slot = undefined;
      }
      if (slot === undefined) {
        const el = document.createElement("div");
        el.className = seg.kind === "markdown" ? "gx-md" : "gx-slot";
        const before = slots[i + 1]?.el ?? null;
        container.insertBefore(el, before !== null && before.parentNode === container ? before : null);
        slot = seg.kind === "markdown" ? { kind: "markdown", el, text: "" } : { kind: "ui", el, index: seg.index, unmount: null };
        slots[i] = slot;
      }
      if (slot.kind === "markdown" && seg.kind === "markdown" && slot.text !== seg.text) {
        slot.text = seg.text;
        slot.el.innerHTML = markdownToHtml(seg.text);
      }
      if (slot.kind === "ui" && slot.unmount === null) {
        const rt = view.blocks[slot.index];
        if (rt !== undefined) slot.unmount = mountBlock(slot.el, rt, options);
      }
    });
    for (let i = segs.length; i < slots.length; i++) {
      const s = slots[i]!;
      if (s.kind === "ui") s.unmount?.();
      s.el.remove();
    }
    slots.length = Math.min(slots.length, segs.length);
  };

  refresh();
  return {
    refresh,
    dispose() {
      for (const s of slots) {
        if (s.kind === "ui") s.unmount?.();
        s.el.remove();
      }
      slots.length = 0;
    },
  };
}
