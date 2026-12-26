/**
 * 沙箱引擎接口（设计 §5.1）。平台适配器实现：网页、Bun、Node 用 quickjs-emscripten
 * （`@echo-agent/genui/quickjs`）；React Native 用原生模块。
 */
export interface UiEngine {
  createIsolate(limits: UiLimits): UiIsolate;
}

export interface UiLimits {
  /** 每个界面块的内存上限，字节。 */
  readonly memoryBytes: number;
  /** 一次渲染或一次事件处理的 CPU 期限，毫秒。 */
  readonly deadlineMs: number;
  /** 一次渲染产出的节点数上限。 */
  readonly maxNodes: number;
  /** 定时器的最短间隔，毫秒；写得更短的按它走（设计 §5.4）。 */
  readonly minTimerMs: number;
  /** 每个界面块同时存在的定时器个数上限。 */
  readonly maxTimers: number;
}

/** 上限初值（设计 §5.1）：每块 16 MB 内存，每次渲染或事件 50 ms，每块 500 个节点；定时器最短 1 秒、最多 8 个。 */
export const DEFAULT_UI_LIMITS: UiLimits = {
  memoryBytes: 16 * 1024 * 1024,
  deadlineMs: 50,
  maxNodes: 500,
  minTimerMs: 1000,
  maxTimers: 8,
};

/**
 * `jobError`：脚本本身成功了，它排下的微任务里有一个被期限打断或耗尽了内存。
 * `fatal`：这个隔离环境不能再用了（内存耗尽、引擎内部出错），整块要按失败处理，不只是这一次求值没成。由引擎说，界面运行时不看文字猜。
 */
export type UiEvalResult =
  | { readonly ok: true; readonly value: unknown; readonly jobError?: string }
  | { readonly ok: false; readonly error: string; readonly fatal?: boolean };

export interface UiIsolate {
  /** 求值一段脚本，并跑完它排下的微任务。值以 JSON 跨越边界；超期、超内存、抛异常都返回错误，不抛出。 */
  evaluate(code: string): UiEvalResult;
  /** 把一个宿主函数暴露进沙箱的全局。参数与返回值以 JSON 跨越边界。 */
  expose(name: string, fn: (...args: unknown[]) => unknown): void;
  dispose(): void;
}
