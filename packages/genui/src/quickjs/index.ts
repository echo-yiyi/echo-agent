/**
 * `@echo-agent/genui/quickjs`：基于 quickjs-emscripten（wasm）的沙箱引擎，给网页、Bun、Node 用（设计 §5.1）。
 * 每个隔离环境是一个独立的 QuickJS runtime：有内存上限、栈上限和按次设置的 CPU 期限，
 * 全局只有 ECMAScript 标准内建对象，没有 fetch、定时器、模块加载或宿主对象。
 */
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  RELEASE_SYNC,
  shouldInterruptAfterDeadline,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from "quickjs-emscripten";
import type { UiEngine, UiEvalResult, UiIsolate, UiLimits } from "../runtime/engine.ts";

export interface QuickJSEngineOptions {
  /** 已经加载好的 QuickJS 模块；不给就加载 release-sync 变体。 */
  readonly module?: QuickJSWASMModule;
  /** 浏览器里 wasm 文件的地址；Bun 与 Node 不需要。 */
  readonly wasmLocation?: string;
  /** 直接给 wasm 的字节（例如内嵌在单文件页面里）；给了就不再按地址加载。 */
  readonly wasmBinary?: ArrayBuffer;
}

/** 栈上限：防深递归把宿主栈撑爆。 */
const MAX_STACK_BYTES = 512 * 1024;

/** 加载 QuickJS 并建一个引擎。加载是异步的（wasm 编译），之后建隔离环境都是同步的。 */
export async function createQuickJSEngine(options: QuickJSEngineOptions = {}): Promise<UiEngine> {
  const custom =
    options.wasmBinary !== undefined
      ? newVariant(RELEASE_SYNC, { wasmBinary: options.wasmBinary })
      : options.wasmLocation !== undefined
        ? newVariant(RELEASE_SYNC, { wasmLocation: options.wasmLocation })
        : RELEASE_SYNC;
  const mod = options.module ?? (await newQuickJSWASMModuleFromVariant(custom));
  return { createIsolate: (limits) => new QuickJSIsolate(mod, limits) };
}

function errorText(vm: QuickJSContext, handle: QuickJSHandle): string {
  const e = vm.dump(handle) as unknown;
  if (typeof e === "object" && e !== null) {
    const o = e as { name?: unknown; message?: unknown };
    if (typeof o.message === "string") return typeof o.name === "string" ? `${o.name}: ${o.message}` : o.message;
  }
  return String(e);
}

class QuickJSIsolate implements UiIsolate {
  readonly #rt: QuickJSRuntime;
  readonly #vm: QuickJSContext;
  readonly #limits: UiLimits;
  readonly #jsonParse: QuickJSHandle;
  /** 超内存之后 QuickJS 的状态不可信：之后的求值一律报错。 */
  #broken: string | null = null;
  #disposed = false;

  constructor(mod: QuickJSWASMModule, limits: UiLimits) {
    this.#limits = limits;
    this.#rt = mod.newRuntime();
    this.#rt.setMemoryLimit(limits.memoryBytes);
    this.#rt.setMaxStackSize(MAX_STACK_BYTES);
    this.#vm = this.#rt.newContext();
    const json = this.#vm.getProp(this.#vm.global, "JSON");
    this.#jsonParse = this.#vm.getProp(json, "parse");
    json.dispose();
  }

  /** 把一个宿主值按 JSON 搬进沙箱。 */
  #toHandle(value: unknown): QuickJSHandle {
    const vm = this.#vm;
    if (value === undefined) return vm.undefined;
    const text = JSON.stringify(value);
    if (text === undefined) return vm.undefined;
    const s = vm.newString(text);
    const r = vm.callFunction(this.#jsonParse, vm.undefined, s);
    s.dispose();
    return vm.unwrapResult(r);
  }

  evaluate(code: string): UiEvalResult {
    if (this.#disposed) return { ok: false, error: "The isolate was disposed." };
    if (this.#broken !== null) return { ok: false, error: this.#broken };
    const vm = this.#vm;
    this.#rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + this.#limits.deadlineMs));
    try {
      const r = vm.evalCode(code, "ui-block.js");
      let out: UiEvalResult;
      if (r.error !== undefined) {
        out = { ok: false, error: errorText(vm, r.error) };
        r.error.dispose();
      } else {
        out = { ok: true, value: vm.dump(r.value) };
        r.value.dispose();
      }
      // 求值排下的微任务（异步事件处理、能力调用的结算）在同一个期限内跑完。
      const jobs = this.#rt.executePendingJobs();
      if (jobs.error !== undefined) {
        const jobError = errorText(vm, jobs.error);
        jobs.error.dispose();
        if (out.ok) out = { ...out, jobError };
      }
      if (!out.ok && /out of memory/i.test(out.error)) this.#broken = out.error;
      return out;
    } catch (e) {
      // wasm 层面的失败（例如内存耗尽时的内部断言）：这个隔离环境不再可用。
      this.#broken = e instanceof Error ? e.message : String(e);
      return { ok: false, error: this.#broken };
    } finally {
      this.#rt.removeInterruptHandler();
    }
  }

  expose(name: string, fn: (...args: unknown[]) => unknown): void {
    const vm = this.#vm;
    const handle = vm.newFunction(name, (...args) => {
      const values = args.map((a) => vm.dump(a) as unknown);
      try {
        return this.#toHandle(fn(...values));
      } catch (e) {
        return { error: vm.newError(e instanceof Error ? e.message : String(e)) };
      }
    });
    vm.setProp(vm.global, name, handle);
    handle.dispose();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#jsonParse.dispose();
    this.#vm.dispose();
    this.#rt.dispose();
  }
}
