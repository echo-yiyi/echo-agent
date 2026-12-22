/**
 * 浏览器打包入口：给只拿得到回答原文的页面（例如 observe 面板）一个 `preview()`，
 * 在页面里现场编译、在 QuickJS 沙箱里运行、用网页参考渲染器画出来。
 * 打包产物与 QuickJS 的 wasm 由 `@echo-agent/genui/assets` 交给提供页面的服务端。
 */
import { ECHO_BASE_CATALOG } from "../compiler/index.ts";
import { createQuickJSEngine } from "../quickjs/index.ts";
import { createAnswerView, createSourcePolicy, type UiEngine } from "../runtime/index.ts";
import { GENUI_CSS, mountAnswer, themeClass, type ThemeName } from "./index.ts";

/** 预览里的用户操作：不进会话，交给页面自己决定怎么提示。 */
export type PreviewAction =
  | { readonly kind: "send"; readonly text: string }
  | { readonly kind: "note"; readonly data: unknown }
  | { readonly kind: "openUrl"; readonly url: string }
  | { readonly kind: "call"; readonly capability: string }
  | { readonly kind: "tool"; readonly name: string };

export interface PreviewOptions {
  /** QuickJS wasm 的地址。 */
  readonly wasmUrl: string;
  /** 回答消息的 `at`；给了块 id 就和会话里一致。 */
  readonly messageAt?: number;
  readonly theme?: ThemeName;
  readonly onAction?: (action: PreviewAction) => void;
  /** 按调用 id 取工具结果；不给就当这次调用不存在（绑定了工具结果的块会显示后备文字）。 */
  readonly toolResult?: (toolCallId: string) => { readonly content: string; readonly structured?: unknown } | null;
}

let engine: Promise<UiEngine> | null = null;
let styled = false;

/** 把一条回答（Markdown 加界面块）画进容器，返回卸载函数。 */
export async function preview(container: HTMLElement, text: string, options: PreviewOptions): Promise<() => void> {
  if (!styled) {
    const style = document.createElement("style");
    style.textContent = GENUI_CSS;
    document.head.append(style);
    styled = true;
  }
  engine ??= fetch(options.wasmUrl)
    .then((r) => {
      if (!r.ok) throw new Error(`QuickJS wasm: HTTP ${r.status}`);
      return r.arrayBuffer();
    })
    .then((wasmBinary) => createQuickJSEngine({ wasmBinary }));
  const eng = await engine;
  const act = options.onAction ?? (() => {});
  const view = createAnswerView({
    engine: eng,
    catalog: ECHO_BASE_CATALOG,
    visible: false, // 挂上页面之后由渲染器报告
    ...(options.messageAt !== undefined ? { messageAt: options.messageAt } : {}),
    host: {
      send: (t) => act({ kind: "send", text: t }),
      note: (d) => act({ kind: "note", data: d }),
      openUrl: (u) => act({ kind: "openUrl", url: u }),
      call: async (capability) => {
        act({ kind: "call", capability });
        throw new Error(`capability ${capability} is not available in this preview`);
      },
      toolResult: options.toolResult ?? (() => null),
      tool: async ({ name }) => {
        act({ kind: "tool", name });
        throw new Error(`${name}: tools are not available in this preview`);
      },
    },
  });
  const root = document.createElement("div");
  root.className = themeClass(options.theme ?? "panel");
  container.replaceChildren(root);
  const mount = mountAnswer(root, view, { policy: createSourcePolicy() });
  view.update(text, true, options.messageAt);
  mount.refresh();
  return () => {
    mount.dispose();
    view.dispose();
    root.remove();
  };
}
