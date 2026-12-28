// 产品给定时工具加的参数（docs/decisions/implemented/2026-12-25-schedule-extras.md，
// 分成两类见 docs/decisions/implemented/2026-12-27-schedule-call-fields.md）。
//
// 两类，差别只在值去哪：
//   · 任务的参数（`scheduleFields`）：描述这条提醒本身（提醒谁、什么用途），随任务存进 `Schedule.extra`；
//   · 调用的参数（`scheduleCallFields`）：只属于这一次调用（哪条消息引起的、按什么筛），放在 `ScheduleCall.extra` 交给实现方，不存。
// core 只写进参数表给模型看、按声明校验、原样转交，**不解释它们的意思**——什么时候响仍只由内建的那几种触发方式决定。

/** 四个工具各对应一种操作。 */
export type ScheduleOperation = "create" | "update" | "list" | "cancel";

type FieldShape = Readonly<{
  /** 封闭的四种：值要当纯 JSON 交给别人的系统，形状越简单越接得住。 */
  type: "string" | "number" | "boolean" | "string[]";
  /** 模型逐字读的说明，英文。 */
  description: string;
  /** 只许这几个值。`type` 是 `"string"` 或 `"string[]"`（逐项查）才能给。 */
  enum?: readonly string[];
}>;

/** 任务的参数的声明。 */
export type ScheduleField = FieldShape &
  Readonly<{
    /** 建任务时必须给。缺省可以不给；改任务时没给就是不改。 */
    required?: boolean;
    /** 出现在哪几个工具上，缺省建和改都有。只写 `["create"]` = 建好之后不许改。 */
    on?: readonly ("create" | "update")[];
  }>;

/** 调用的参数的声明。 */
export type ScheduleCallField = FieldShape &
  Readonly<{
    /** 它出现的那几个工具，每次调用都必须给。缺省可以不给。 */
    required?: boolean;
    /** 出现在哪几个工具上，缺省四个都有。 */
    on?: readonly ScheduleOperation[];
  }>;

/** 任务的参数：参数名 → 声明。 */
export type ScheduleFields = Readonly<Record<string, ScheduleField>>;
/** 调用的参数：参数名 → 声明。 */
export type ScheduleCallFields = Readonly<Record<string, ScheduleCallField>>;

/** 这些参数的值。任务的在 `Schedule.extra`，调用的在 `ScheduleCall.extra`。 */
export type ScheduleExtra = Readonly<Record<string, string | number | boolean | readonly string[]>>;

/** 两类声明放在一起，四个工具共用。 */
export type ScheduleFieldSet = Readonly<{ task: ScheduleFields; call: ScheduleCallFields }>;

/** 内建参数占着的名字：产品不许重名。 */
const RESERVED = new Set(["id", "prompt", "in_seconds", "at", "every_seconds", "cron"]);
/** 各家 provider 都收的参数名。 */
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const TYPES: readonly string[] = ["string", "number", "boolean", "string[]"];
const OPERATIONS = { task: ["create", "update"], call: ["create", "update", "list", "cancel"] } as const satisfies Record<string, readonly ScheduleOperation[]>;
const OPTION = { task: "scheduleFields", call: "scheduleCallFields" } as const;
const KINDS = ["task", "call"] as const;

const isOn = (kind: (typeof KINDS)[number], field: ScheduleField | ScheduleCallField, op: ScheduleOperation): boolean => (field.on ?? OPERATIONS[kind] as readonly ScheduleOperation[]).includes(op as never);

/** 声明不对就抛——装配时就该知道，不留到模型第一次建任务。 */
export function assertScheduleFields(set: ScheduleFieldSet): void {
  for (const kind of KINDS) {
    for (const [name, field] of Object.entries(set[kind]) as [string, ScheduleField | ScheduleCallField][]) {
      const bad = (why: string): Error => new Error(`${OPTION[kind]}.${name}：${why}`);
      if (!NAME.test(name)) throw bad("参数名只能是字母、数字、下划线，不以数字开头，最多 64 个字符");
      if (RESERVED.has(name)) throw bad("与定时任务自己的参数重名");
      if (kind === "call" && Object.hasOwn(set.task, name)) throw bad("与 scheduleFields 里的重名：一个参数要么跟着任务存，要么只属于这次调用");
      if (!TYPES.includes(field.type)) throw bad(`type 只能是 ${TYPES.join(" / ")}`);
      if (typeof field.description !== "string" || field.description.trim() === "") throw bad("缺 description：模型靠它知道填什么");
      if (field.enum !== undefined && ((field.type !== "string" && field.type !== "string[]") || field.enum.length === 0 || !field.enum.every((v) => typeof v === "string"))) {
        throw bad('enum 只能配 type: "string" 或 "string[]"，而且至少给一个字符串');
      }
      if (field.on !== undefined && (field.on.length === 0 || !field.on.every((op) => (OPERATIONS[kind] as readonly string[]).includes(op)))) {
        throw bad(`on 至少给一个，只能是 ${OPERATIONS[kind].join(" / ")}${kind === "task" ? "；列表和取消的参数不跟着任务存，写在 scheduleCallFields 里" : ""}`);
      }
      if (kind === "task" && field.required === true && !isOn(kind, field, "create")) throw bad("required 说的是建任务时必须给，on 里却没有 create");
    }
  }
}

/** 某个工具参数表里多出来的那几项，与其中必填的名字。 */
export function fieldSchemas(set: ScheduleFieldSet, op: ScheduleOperation): { properties: Record<string, unknown>; required: string[] } {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const kind of KINDS) {
    for (const [name, f] of Object.entries(set[kind]) as [string, ScheduleField | ScheduleCallField][]) {
      if (!isOn(kind, f, op)) continue;
      const allowed = f.enum === undefined ? {} : { enum: [...f.enum] };
      properties[name] = f.type === "string[]" ? { type: "array", items: { type: "string", ...allowed }, description: f.description } : { type: f.type, description: f.description, ...allowed };
      if (isRequired(kind, f, op)) required.push(name);
    }
  }
  return { properties, required };
}

/** 任务的参数只在建的时候查必填（改的时候没给就是不改）；调用的参数每次都查。 */
const isRequired = (kind: (typeof KINDS)[number], f: ScheduleField | ScheduleCallField, op: ScheduleOperation): boolean => f.required === true && (kind === "call" || op === "create");

/**
 * 从模型给某个工具的参数里取出声明过的那些并校验，按两类分开；`null` 当没给。声明过、但不归这个工具的，给了就是错——
 * 悄悄忽略的话，模型会以为改成了。不合法返回给模型看的英文说明。
 */
export function readFields(set: ScheduleFieldSet, op: ScheduleOperation, params: Readonly<Record<string, unknown>>): { task: ScheduleExtra; call: ScheduleExtra } | { error: string } {
  const out: Record<(typeof KINDS)[number], Record<string, ScheduleExtra[string]>> = { task: {}, call: {} };
  for (const kind of KINDS) {
    for (const [name, f] of Object.entries(set[kind]) as [string, ScheduleField | ScheduleCallField][]) {
      const value = params[name];
      if (value === undefined || value === null) {
        if (isOn(kind, f, op) && isRequired(kind, f, op)) return { error: `Missing required parameter '${name}': ${f.description}` };
        continue;
      }
      if (!isOn(kind, f, op)) return { error: `Parameter '${name}' cannot be given to schedule_${op}` };
      if (!fits(f.type, value)) return { error: `Parameter '${name}' must be ${f.type === "string[]" ? "a list of strings" : `a ${f.type}`}, got ${JSON.stringify(value) ?? String(value)}` };
      const stray = f.enum === undefined ? undefined : (Array.isArray(value) ? value : [value]).find((v) => !f.enum!.includes(v as string));
      if (stray !== undefined) return { error: `Parameter '${name}' must be one of ${f.enum!.join(", ")}, got '${String(stray)}'` };
      out[kind][name] = value as ScheduleExtra[string];
    }
  }
  return out;
}

function fits(type: FieldShape["type"], value: unknown): boolean {
  if (type === "string[]") return Array.isArray(value) && value.every((v) => typeof v === "string");
  // NaN / Infinity 进不了 JSON，存下来会变成 null
  return typeof value === type && (typeof value !== "number" || Number.isFinite(value));
}
