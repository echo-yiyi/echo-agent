import { ICON_NAMES } from "./icons.ts";
import type { UiCatalog, UiSchema } from "./types.ts";

const gap: UiSchema = { type: "string", enum: ["s", "m", "l"] };
const option: UiSchema = {
  type: "object",
  properties: { value: { type: "string" }, label: { type: "string" } },
  required: ["value", "label"],
};

const string: UiSchema = { type: "string" };
const number: UiSchema = { type: "number" };

/**
 * 基础组件 `echo.base` v2（设计 §6）。Echo 只定名字、属性和语义，不定长相：
 * 属性只表达语义，不出现颜色、字号、像素。渲染端实现这一套，就能显示大多数界面。
 */
export const ECHO_BASE_CATALOG: UiCatalog = {
  id: "echo.base",
  version: 2,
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
    Card: {
      description: "A box that groups related content, with an optional heading.",
      props: { title: { schema: string }, subtitle: { schema: string } },
      children: "any",
    },
    Grid: {
      description: "Lays out its children in equal columns; on narrow screens fewer fit in a row. Use it for rows of Card or Stat.",
      props: { columns: { schema: { type: "integer", minimum: 1, maximum: 6 }, required: true }, gap: { schema: gap } },
      children: "any",
    },
    Tabs: {
      description: "Tab buttons with the current tab's content below. Render only that content as children, e.g. {tab === \"a\" && <Stack>...</Stack>}.",
      props: { value: { schema: string, required: true }, tabs: { schema: { type: "array", items: option }, required: true } },
      events: { onChange: { description: "The chosen tab's value.", params: [string] } },
      children: "any",
    },
    Collapse: {
      description: "A heading that shows or hides its children.",
      props: { title: { schema: string, required: true }, open: { schema: { type: "boolean" }, required: true } },
      events: { onChange: { description: "Whether it should be open now.", params: [{ type: "boolean" }] } },
      children: "any",
    },
    Stat: {
      description: "One headline figure. `value` is a number or formatted text; `delta` is the change, such as \"+12%\" or \"-9%\": up is colored positive and down negative unless `tone` says otherwise.",
      props: {
        label: { schema: string, required: true },
        value: { required: true },
        delta: { schema: string },
        tone: { schema: { type: "string", enum: ["positive", "negative", "neutral"] } },
      },
      children: "none",
    },
    Badge: {
      description: "A short status label.",
      props: { tone: { schema: { type: "string", enum: ["neutral", "accent", "positive", "warning", "negative"] } } },
      children: "text",
    },
    Progress: {
      description: "A progress bar with its percentage. `max` defaults to 100.",
      props: { label: { schema: string }, value: { schema: number, required: true }, max: { schema: number } },
      children: "none",
    },
    List: {
      description: "Rows with a title. `icon` is an <Icon> name; `trailing` is text or an element at the right end, such as a Badge or Button.",
      props: {
        items: {
          schema: { type: "array", items: { type: "object", properties: { title: string, subtitle: string, icon: string, trailing: {} }, required: ["title"] } },
          required: true,
        },
      },
      children: "none",
    },
    Timeline: {
      description: "Steps or events in order, such as an itinerary.",
      props: {
        items: {
          schema: {
            type: "array",
            items: {
              type: "object",
              properties: { title: string, time: string, description: string, status: { type: "string", enum: ["done", "current", "upcoming"] } },
              required: ["title"],
            },
          },
          required: true,
        },
      },
      children: "none",
    },
    Callout: {
      description: "A highlighted note. Children are text or components.",
      props: { tone: { schema: { type: "string", enum: ["info", "positive", "warning", "negative"] } }, title: { schema: string } },
      children: "any",
    },
    Icon: {
      description: "A small line icon in the text color. There are no other icons.",
      props: { name: { schema: { type: "string", enum: ICON_NAMES }, required: true } },
      children: "none",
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
    TextArea: {
      description: "A text field with several lines.",
      props: { label: { schema: string }, value: { schema: string, required: true }, placeholder: { schema: string } },
      events: { onChange: { description: "The new text.", params: [string] } },
      children: "none",
    },
    DatePicker: {
      description: "Picks a date, a time or both. The value is text: \"2026-03-05\", \"14:30\" or \"2026-03-05T14:30\"; \"\" means not chosen yet.",
      props: {
        label: { schema: string },
        mode: { schema: { type: "string", enum: ["date", "time", "datetime"] } },
        value: { schema: string, required: true },
        min: { schema: string },
        max: { schema: string },
      },
      events: { onChange: { description: "The new value, in the same format.", params: [string] } },
      children: "none",
    },
    Checkbox: {
      description: "A box to tick, for checklists and choosing several things.",
      props: { label: { schema: string, required: true }, value: { schema: { type: "boolean" }, required: true } },
      events: { onChange: { description: "The new state.", params: [{ type: "boolean" }] } },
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
      description: "A table. Each row is an object keyed by column key. A cell is text, a number, or an element such as <Badge> or <Button>.",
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
      description: "A chart of labelled numbers. For one series each data item is { label, value }. For several (bar, line, area), give `series` and put one number per series key in each item: { label: \"Jan\", a: 3, b: 5 }. At most 8 series; a pie takes one.",
      props: {
        kind: { schema: { type: "string", enum: ["bar", "line", "area", "pie"] } },
        data: {
          schema: {
            type: "array",
            items: { type: "object", properties: { label: { type: "string" }, value: { type: "number" } }, required: ["label"] },
          },
          required: true,
        },
        series: { schema: { type: "array", items: { type: "object", properties: { key: string, label: string }, required: ["key", "label"] } } },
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
