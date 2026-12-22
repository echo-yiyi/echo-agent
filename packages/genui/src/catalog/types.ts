/**
 * 组件目录：渲染端发布的 JSON（设计 §6）。agent 侧用它生成 prompt 段，编译器用它校验，
 * 渲染端用它实现组件并做运行时检查。只用 JSON 能表达的值，任何平台都能读。
 */

/** JSON Schema 的一个子集：`type`、`enum`、`minimum`、`maximum`、`items`、`properties`、`required`。 */
export interface UiSchema {
  readonly type?: "string" | "number" | "integer" | "boolean" | "array" | "object" | "null";
  readonly enum?: readonly unknown[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly items?: UiSchema;
  readonly properties?: { readonly [name: string]: UiSchema };
  readonly required?: readonly string[];
  readonly description?: string;
}

export interface PropSpec {
  readonly schema?: UiSchema;
  readonly required?: boolean;
  readonly description?: string;
}

export interface EventSpec {
  readonly description?: string;
  /** 处理函数收到的参数，按位置。 */
  readonly params?: readonly UiSchema[];
}

export interface ComponentSpec {
  readonly description: string;
  readonly props?: { readonly [name: string]: PropSpec };
  readonly events?: { readonly [name: string]: EventSpec };
  /** `none`：不收子节点；`text`：只收文字与 `{表达式}`；`any`：任意子节点。 */
  readonly children: "none" | "text" | "any";
}

export interface CapabilitySpec {
  readonly description: string;
  readonly input: UiSchema;
  readonly output?: UiSchema;
  /** true：只能在用户手势触发的事件处理里调用（设计 §7.2）。 */
  readonly requiresGesture: boolean;
}

export interface UiCatalog {
  readonly id: string;
  /** 正整数：有不兼容的改动就加一。 */
  readonly version: number;
  /** 给模型看的整体说明，原样进 prompt 段。 */
  readonly instructions?: string;
  readonly components: { readonly [name: string]: ComponentSpec };
  readonly capabilities?: { readonly [name: string]: CapabilitySpec };
}

/** 按 {@link UiSchema} 子集检查一个 JSON 值；返回英文问题描述，合法时返回 null。 */
export function checkSchema(value: unknown, schema: UiSchema, path = "value"): string | null {
  if (schema.enum !== undefined && !schema.enum.some((v) => v === value)) {
    return `${path} must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`;
  }
  switch (schema.type) {
    case undefined:
      break;
    case "string":
      if (typeof value !== "string") return `${path} must be a string`;
      break;
    case "number":
    case "integer":
      if (typeof value !== "number" || !Number.isFinite(value)) return `${path} must be a number`;
      if (schema.type === "integer" && !Number.isInteger(value)) return `${path} must be an integer`;
      if (schema.minimum !== undefined && value < schema.minimum) return `${path} must be >= ${schema.minimum}`;
      if (schema.maximum !== undefined && value > schema.maximum) return `${path} must be <= ${schema.maximum}`;
      break;
    case "boolean":
      if (typeof value !== "boolean") return `${path} must be a boolean`;
      break;
    case "null":
      if (value !== null) return `${path} must be null`;
      break;
    case "array":
      if (!Array.isArray(value)) return `${path} must be an array`;
      if (schema.items !== undefined) {
        for (let i = 0; i < value.length; i++) {
          const p = checkSchema(value[i], schema.items, `${path}[${i}]`);
          if (p !== null) return p;
        }
      }
      break;
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return `${path} must be an object`;
      const obj = value as { readonly [k: string]: unknown };
      for (const req of schema.required ?? []) {
        if (!(req in obj)) return `${path}.${req} is required`;
      }
      for (const [k, sub] of Object.entries(schema.properties ?? {})) {
        if (k in obj) {
          const p = checkSchema(obj[k], sub, `${path}.${k}`);
          if (p !== null) return p;
        }
      }
      break;
    }
  }
  return null;
}

/** 把多个目录合成一个：后面的同名组件或能力覆盖前面的。产品在 `echo.base` 上加自己的组件时用。 */
export function mergeCatalogs(id: string, version: number, ...catalogs: readonly UiCatalog[]): UiCatalog {
  const components: { [name: string]: ComponentSpec } = {};
  const capabilities: { [name: string]: CapabilitySpec } = {};
  const instructions: string[] = [];
  for (const c of catalogs) {
    Object.assign(components, c.components);
    Object.assign(capabilities, c.capabilities ?? {});
    if (c.instructions !== undefined) instructions.push(c.instructions);
  }
  return {
    id,
    version,
    ...(instructions.length > 0 ? { instructions: instructions.join("\n\n") } : {}),
    components,
    ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
  };
}
