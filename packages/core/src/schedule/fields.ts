// 产品给定时任务加的参数（2026-12-25，docs/decisions/implemented/2026-12-25-schedule-extras.md）。
//
// core 只做四件：写进 `schedule_create` / `schedule_update` 的参数表给模型看、按声明校验、随任务原样存下并交给调度系统、
// 列表和到点的那句话里带上。**不解释它们的意思**——什么时候响仍只由内建的那几种触发方式决定。

/** 一个参数的声明。`type` 是封闭的三种：任务要当纯 JSON 存进别人的系统，形状越简单越接得住。 */
export type ScheduleField = Readonly<{
  type: "string" | "number" | "boolean";
  /** 模型逐字读的说明，英文。 */
  description: string;
  /** 只许这几个值（`type: "string"` 才能给）。 */
  enum?: readonly string[];
  /** 建任务时必须给。缺省可以不给。 */
  required?: boolean;
}>;

/** 参数名 → 声明。 */
export type ScheduleFields = Readonly<Record<string, ScheduleField>>;

/** 一条任务上这些参数的值，存在 `Schedule.extra`。 */
export type ScheduleExtra = Readonly<Record<string, string | number | boolean>>;

/** 内建参数占着的名字：产品不许重名。 */
const RESERVED = new Set(["id", "prompt", "in_seconds", "at", "every_seconds", "cron"]);
/** 各家 provider 都收的参数名。 */
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const TYPES: readonly string[] = ["string", "number", "boolean"];

/** 声明不对就抛——装配时就该知道，不留到模型第一次建任务。 */
export function assertScheduleFields(fields: ScheduleFields): void {
  for (const [name, field] of Object.entries(fields)) {
    const bad = (why: string): Error => new Error(`scheduleFields.${name}：${why}`);
    if (!NAME.test(name)) throw bad("参数名只能是字母、数字、下划线，不以数字开头，最多 64 个字符");
    if (RESERVED.has(name)) throw bad("与定时任务自己的参数重名");
    if (!TYPES.includes(field.type)) throw bad(`type 只能是 ${TYPES.join(" / ")}`);
    if (typeof field.description !== "string" || field.description.trim() === "") throw bad("缺 description：模型靠它知道填什么");
    if (field.enum !== undefined && (field.type !== "string" || field.enum.length === 0 || !field.enum.every((v) => typeof v === "string"))) {
      throw bad("enum 只能配 type: \"string\"，而且至少给一个字符串");
    }
  }
}

/** 声明 → 参数表里的几项。 */
export function fieldSchemas(fields: ScheduleFields): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).map(([name, f]) => [name, { type: f.type, description: f.description, ...(f.enum === undefined ? {} : { enum: [...f.enum] }) }]),
  );
}

/** 建任务时必须给的那几个名字。 */
export function requiredFields(fields: ScheduleFields): string[] {
  return Object.entries(fields).flatMap(([name, f]) => (f.required === true ? [name] : []));
}

/**
 * 从模型给的参数里取出声明过的那几个并校验；`null` 当没给。`needRequired`：建任务时缺必填的算错，改任务时没给就是不改。
 * 不合法返回给模型看的英文说明。
 */
export function readFields(fields: ScheduleFields, params: Readonly<Record<string, unknown>>, needRequired: boolean): { extra: ScheduleExtra } | { error: string } {
  const extra: Record<string, string | number | boolean> = {};
  for (const [name, f] of Object.entries(fields)) {
    const value = params[name];
    if (value === undefined || value === null) {
      if (needRequired && f.required === true) return { error: `Missing required parameter '${name}': ${f.description}` };
      continue;
    }
    // NaN / Infinity 进不了 JSON，存下来会变成 null
    if (typeof value !== f.type || (typeof value === "number" && !Number.isFinite(value))) return { error: `Parameter '${name}' must be a ${f.type}, got ${JSON.stringify(value) ?? String(value)}` };
    if (f.enum !== undefined && !f.enum.includes(value as string)) return { error: `Parameter '${name}' must be one of ${f.enum.join(", ")}, got '${String(value)}'` };
    extra[name] = value as string | number | boolean;
  }
  return { extra };
}
