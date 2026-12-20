// 测试共用的产品声明：一一式的小目录。compiler.test.ts 按它查卡片，tool.test.ts 用它生成工具说明快照。

import type { CardDeclarations } from "../src/declarations.ts";

/** 一一式的小目录：读数只接受数据来源，列表只收行，按钮有 onPress，步进器有 onChange(value)。 */
export const DECLARATIONS: CardDeclarations = {
  catalog: {
    id: "test.cards",
    version: 2,
    components: [
      { name: "Card", description: "A card.", props: { title: { schema: { type: "string" } } }, children: "any" },
      { name: "Text", description: "Text.", props: { tone: { schema: { enum: ["plain", "muted"] } } }, children: "any" },
      {
        name: "Metric",
        description: "A measured number.",
        props: { label: { schema: { type: "string" }, required: true }, value: { required: true, accepts: ["source"] }, unit: { schema: { type: "string" } } },
        children: "none",
      },
      { name: "List", description: "Rows.", children: ["Row"] },
      { name: "Row", description: "A row.", props: { label: { schema: { type: "string" } } }, children: "any" },
      { name: "Button", description: "A button.", props: { label: { schema: { type: "string" }, required: true } }, children: "none", events: { onPress: {} } },
      {
        name: "Stepper",
        description: "A number stepper.",
        props: { value: { schema: { type: "number" }, accepts: ["input", "literal"] }, max: { schema: { type: "integer" } } },
        children: "none",
        events: { onChange: { params: [{ name: "value", schema: { type: "number" } }] } },
      },
      {
        name: "Compare",
        description: "Compares two things; every row cites a source.",
        props: { rows: { schema: { type: "array" } } },
        children: "none",
        check: (el, ctx) => (el.props.rows?.k === "ref" && ctx.sources[(el.props.rows as { name: string }).name] !== undefined ? [] : ["<Compare rows> must be a source so every row has a citation."]),
      },
    ],
  },
  sources: [
    { kind: "record", description: "One record.", params: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } },
    { kind: "list", description: "Records.", params: { type: "object", properties: { limit: { type: "integer" } } } },
  ],
  capabilities: [{ name: "record.open", description: "Open a record.", input: { type: "object" }, confirm: "none" }],
};
