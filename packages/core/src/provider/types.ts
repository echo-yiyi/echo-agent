// 模型调用层的声明与接口。
//
// 五个物件各一句：
//   Provider        端点对象——「怎么连」+ 模型目录 + 生成能力
//   Model           某端点上的一个模型——「用哪个、它能干什么」
//   ProviderStreams 方言实现面——一家 API 格式怎么发、怎么翻
//   Dialect         写方言的人真正要写的东西（→ 过工厂变成 ProviderStreams）
//   StreamFn        循环唯一认识的东西：给 model + context，得事件流

import type { AssistantMessageEventStream } from "../event-stream.ts";
import type { Context } from "../messages.ts";

/* ───────────────── Model ───────────────── */

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type ModelCost = {
  /** 每百万 token 的价钱。账的原生单位仍是 token，cost 是**派生值**。 */
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
};

export type ModelCapabilities = {
  /** 有无思考通道——消费端据此判断 thinking 块缺席是正常还是异常。 */
  reasoning?: boolean;
  /**
   * 能不能单独交出工具调用之间的进度说明（Claude 的 `thinking.display: "updates"`）。是 `true`，anthropic 方言就要它、
   * 记成 `phase: "commentary"` 的正文，推理摘要不再返回；不是，照旧要推理摘要。不支持的型号填了会被端点拒掉。
   */
  progressUpdates?: boolean;
  /** 收不收 image 块。目录信息；方言据此本地拒绝（openai 方言：不是 true 就不发 image_url，直接抛）。 */
  vision?: boolean;
  /** **承重字段**：压缩预算的根。 */
  contextWindow?: number;
  maxOutputTokens?: number;
};

export type Model = {
  /** 所属端点 id（与 Provider.id 对应）。落盘只存 `provider/id` 两个字符串。 */
  readonly provider: string;
  readonly id: string;
  /** 方言 id：适配器路由键（"openai-completions" | "anthropic-messages" | "cli" …）。 */
  readonly api: string;
  readonly name?: string;
  readonly capabilities?: ModelCapabilities;
  readonly cost?: ModelCost;
  readonly params?: Record<string, unknown>;
  /**
   * thinking 档位 → 要合并进请求体的参数（目录数据，按各家官方文档填；方言只合并、不认字段名）。
   * `null` / 没映射 = 这一档不发参数（服务端缺省）。`off` 有映射 = 这家能关、发的就是关的参数；没有 = 关不掉。
   * 七档折三档时几档同值，壳按值去重轮换。见 `docs/decisions/implemented/2026-09-08-thinking-level-off.md`。
   */
  readonly thinkingLevelMap?: Partial<Record<ThinkingLevel, Readonly<Record<string, unknown>> | null>>;
};

/* ───────────────── 鉴权 ───────────────── */

/**
 * 凭据只有 api key 一种（2026-09-09 拍板摘掉 OAuth：此前类型里有 `oauth` 变体、盘上能存、`resolveAuth` 认，
 * 但没有一家 provider 实现过 refresh / login，请求路径也从不用它——半接线，见
 * `docs/decisions/implemented/2026-09-09-oauth-removed.md`）。`type` 留着做判别，将来真接第二种时不改调用方。
 * `env` 是来源标签（从哪个环境变量解析出来的），只在进程内有意义、不落盘。
 */
export type Credential = { type: "api_key"; key: string; env?: string };

export type ProviderAuth = {
  /**
   * 每个 provider 都有鉴权语义——**连本地无 key 的服务也有**：
   * 它的 resolve 报告「配好了没」，`undefined` = 未配置。
   */
  apiKey?: {
    resolve(ctx: { credential?: Credential }): Promise<{ apiKey?: string; env?: string } | undefined>;
    login?(interaction: unknown): Promise<Credential>;
  };
};

/** 凭据的落盘归产品层；接口在 core，缺省内存版。 */
export interface CredentialStore {
  read(providerId: string): Promise<Credential | undefined>;
  write(providerId: string, credential: Credential): Promise<void>;
  delete(providerId: string): Promise<void>;
}

/* ───────────────── 流选项与 StreamFn ───────────────── */

export type StreamOptions = {
  signal?: AbortSignal;
  /** 每轮重解析：key 由 `Models.stream()` 按「环境变量 → 凭据文件」现取，不进装备——换 key 不用重装。 */
  apiKey?: string;
  headers?: Record<string, string>;
  thinkingLevel?: ThinkingLevel;
  /**
   * 看这次请求实际发出的请求体（这家线上的形状，各方言不同）。内建的三个方言在请求体成形之后、发出之前同步调一次，
   * 重试的每一次各调一次。只供看（调试、评测）：发出的是调用之前序列化好的那份，改这个对象不影响请求；回调抛错被吞掉。
   */
  onPayload?: (payload: unknown) => void;
  /**
   * 看这次请求的 HTTP 响应：内建的三个方言在 fetch 拿到响应之后、判状态码之前同步调一次（4xx / 5xx 也调；
   * 连接没建起来、fetch 抛错的不调），重试的每一次各调一次。交的是一个**没有 body 的 `Response`**：状态码、状态文字、
   * 响应头（限流头、request id 都在这里）；body 是方言要读的流，不给。只供看，回调抛错被吞掉。
   */
  onResponse?: (response: unknown) => void;
};

/** 循环与模型世界之间的**唯一**接缝。 */
export type StreamFn = (
  model: Model,
  context: Context,
  options?: StreamOptions,
) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>;

/* ───────────────── ProviderStreams / Provider ───────────────── */

export interface ProviderStreams {
  stream(model: Model, context: Context, options?: StreamOptions): AssistantMessageEventStream;
}

export interface Provider {
  readonly id: string;
  readonly name: string;
  readonly baseUrl?: string;
  readonly headers?: Record<string, string>;
  readonly auth: ProviderAuth;

  /**
   * 这个 provider 的缺省模型 id（D17 解析顺序的第 2 级）。
   *
   * **没有它，「一行启动」对多模型 provider 不成立**：`await createAgent({ provider })`
   * 会走到第 3 级「目录里恰好一个」，而官方两个 provider 各有两个模型，必然 fail-loud。
   * 声明它是**显式表态**——比「默认拿数组第 0 个」强，因为目录会变
   * （`refreshModels?()` 就是为此存在的），第 0 个换了没有任何信号。
   */
  readonly defaultModelId?: string;

  /** 同步返回当前已知模型。**不许抛**——抛了等同于没有模型。 */
  getModels(): readonly Model[];
  /** 动态端点才实现：目录会变的（网关类）。失败必须保留旧清单。 */
  refreshModels?(ctx: { credential?: Credential; allowNetwork: boolean; signal?: AbortSignal }): Promise<void>;
  /** 凭据决定的可用子集（目录仍是完整的，可用性另算）。 */
  filterModels?(models: readonly Model[], credential?: Credential): readonly Model[];

  stream(model: Model, context: Context, options?: StreamOptions): AssistantMessageEventStream;
}
