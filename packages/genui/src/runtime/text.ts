// 文字渲染器（设计 §8）：把节点树渲染成纯文本，给终端壳和测试用；它也证明运行时核心不偏向任何平台。
// 不认识任何具体组件：每个组件一行「名字 属性」，子节点缩进两格；只有文字子节点的组件把文字接在同一行。

import { BoundHandler, CardElement, type CardNode } from "./interpreter.ts";
import type { CardView } from "./card-runtime.ts";

function propText(name: string, value: unknown): string {
  if (value instanceof BoundHandler) return name;
  if (value instanceof CardElement) return `${name}=<${value.name}>`;
  if (value === undefined) return `${name}=undefined`;
  return `${name}=${JSON.stringify(value)}`;
}

function lines(node: CardNode, indent: string): string[] {
  if (typeof node === "string") return node.split("\n").map((l) => indent + l);
  const props = Object.entries(node.props).map(([k, v]) => propText(k, v));
  const head = [node.name, ...props].join(" ");
  if (node.children.length > 0 && node.children.every((c) => typeof c === "string")) {
    return [`${indent}${head}: ${(node.children as readonly string[]).join("")}`];
  }
  return [`${indent}${head}`, ...node.children.flatMap((c) => lines(c, `${indent}  `))];
}

/** 节点树渲染成文本，一个节点一行起。 */
export function renderText(nodes: readonly CardNode[]): string {
  return nodes.flatMap((n) => lines(n, "")).join("\n");
}

/** 运行时核心的当前卡片渲染成文本：加载中、只显示 altText、或节点树。 */
export function renderViewText(view: CardView): string {
  switch (view.status) {
    case "loading":
      return "…";
    case "fallback":
      return view.altText;
    case "ready":
      return renderText(view.nodes);
  }
}
