import type { UiCatalog, UiSchema } from "./types.ts";

const gap: UiSchema = { type: "string", enum: ["s", "m", "l"] };
const option: UiSchema = {
  type: "object",
  properties: { value: { type: "string" }, label: { type: "string" } },
  required: ["value", "label"],
};

/**
 * 基础组件 `echo.base` v1（设计 §6）。Echo 只定名字、属性和语义，不定长相：
 * 属性只表达语义，不出现颜色、字号、像素。渲染端实现这一套，就能显示大多数界面。
 */
export const ECHO_BASE_CATALOG: UiCatalog = {
  id: "echo.base",
  version: 1,
  components: {
    Stack: {
      description: "Lays out its children in a column (default) or a row.",
      props: {
        direction: { schema: { type: "string", enum: ["row", "column"] } },
        gap: { schema: gap },
        align: { schema: { type: "string", enum: ["start", "center", "end", "stretch"] } },
      },
      children: "any",
    },
    Text: {
      description: "A run of plain text. Children are text and {expressions}, never elements such as <b> or another <Text>; to emphasize part of a line, put several <Text> side by side in <Stack direction=\"row\" gap=\"s\">.",
      props: {
        variant: { schema: { type: "string", enum: ["body", "caption", "title"] } },
        tone: { schema: { type: "string", enum: ["default", "muted", "positive", "negative"] } },
      },
      children: "text",
    },
    Button: {
      description: "A button. Children are its label text.",
      props: {
        variant: { schema: { type: "string", enum: ["primary", "secondary"] } },
        disabled: { schema: { type: "boolean" } },
      },
      events: { onPress: { description: "The user pressed the button." } },
      children: "text",
    },
    Slider: {
      description: "Picks a number in a range.",
      props: {
        label: { schema: { type: "string" } },
        value: { schema: { type: "number" }, required: true },
        min: { schema: { type: "number" }, required: true },
        max: { schema: { type: "number" }, required: true },
        step: { schema: { type: "number" } },
      },
      events: { onChange: { description: "The new value.", params: [{ type: "number" }] } },
      children: "none",
    },
    Input: {
      description: "A single-line text field.",
      props: {
        label: { schema: { type: "string" } },
        value: { schema: { type: "string" }, required: true },
        placeholder: { schema: { type: "string" } },
      },
      events: { onChange: { description: "The new text.", params: [{ type: "string" }] } },
      children: "none",
    },
    Toggle: {
      description: "An on/off switch.",
      props: {
        label: { schema: { type: "string" } },
        value: { schema: { type: "boolean" }, required: true },
      },
      events: { onChange: { description: "The new state.", params: [{ type: "boolean" }] } },
      children: "none",
    },
    Select: {
      description: "Picks one of a few options.",
      props: {
        label: { schema: { type: "string" } },
        value: { schema: { type: "string" }, required: true },
        options: { schema: { type: "array", items: option }, required: true },
      },
      events: { onChange: { description: "The chosen option's value.", params: [{ type: "string" }] } },
      children: "none",
    },
    Table: {
      description: "A table. Each row is an object keyed by column key. Cells hold text and numbers only, not components; lay out a grid of controls with Stack rows.",
      props: {
        columns: {
          schema: {
            type: "array",
            items: { type: "object", properties: { key: { type: "string" }, label: { type: "string" } }, required: ["key", "label"] },
          },
          required: true,
        },
        rows: { schema: { type: "array", items: { type: "object" } }, required: true },
      },
      children: "none",
    },
    Chart: {
      description: "A small bar or line chart of labelled numbers.",
      props: {
        kind: { schema: { type: "string", enum: ["bar", "line"] } },
        data: {
          schema: {
            type: "array",
            items: { type: "object", properties: { label: { type: "string" }, value: { type: "number" } }, required: ["label", "value"] },
          },
          required: true,
        },
        unit: { schema: { type: "string" } },
      },
      children: "none",
    },
    Image: {
      description: "An image. The renderer may refuse sources it does not trust.",
      props: {
        src: { schema: { type: "string" }, required: true },
        alt: { schema: { type: "string" }, required: true },
      },
      children: "none",
    },
    Divider: {
      description: "A horizontal rule between groups.",
      children: "none",
    },
  },
};
