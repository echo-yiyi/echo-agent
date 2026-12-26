/**
 * `@echo-agent/genui/quickjs`：基于 quickjs-emscripten（wasm）的沙箱引擎，给网页、Bun、Node 用（设计 §5.1）。
 * 每个隔离环境是一个独立的 QuickJS runtime：有内存上限、栈上限和按次设置的 CPU 期限，
 * 全局只有 ECMAScript 标准内建对象，没有 fetch、定时器、模块加载或宿主对象。
 */
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  RELEASE_SYNC,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from "quickjs-emscripten";
import type { UiEngine, UiEvalResult, UiIsolate, UiLimits } from "../runtime/engine.ts";
import { cpuDeadline } from "./deadline.ts";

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

/**
 * 一个引擎里所有界面块共用的内存上限。QuickJS 的 `setMemoryLimit` 只拦得住单次申请：反复建小数组能一路涨到
 * wasm 的 2 GB，途中几乎没有中断检查点，期限也拦不住，页面会卡住几秒。封在这里，涨到头就当场报内存不足。
 * 一个正常的块占一百多 KB，够放一两千个。
 */
const ENGINE_MEMORY_BYTES = 256 * 1024 * 1024;
const WASM_PAGE = 64 * 1024;
/** 这个适配器本来就要有 WebAssembly 才跑得起来；可移植性门不给它的类型，这里按用到的写。 */
type WasmMemory = NonNullable<NonNullable<Parameters<typeof newVariant>[1]>["wasmMemory"]>;
const wasm = () => (globalThis as unknown as { WebAssembly: { Memory: new (size: { initial: number; maximum: number }) => WasmMemory } }).WebAssembly;

/** 加载 QuickJS 并建一个引擎。加载是异步的（wasm 编译），之后建隔离环境都是同步的。 */
export async function createQuickJSEngine(options: QuickJSEngineOptions = {}): Promise<UiEngine> {
  const variant = () =>
    newVariant(RELEASE_SYNC, {
      // 初值是这份 wasm 编译时定的 16 MB，小于它加载不了
      wasmMemory: new (wasm().Memory)({ initial: (16 * 1024 * 1024) / WASM_PAGE, maximum: ENGINE_MEMORY_BYTES / WASM_PAGE }),
      ...(options.wasmBinary !== undefined ? { wasmBinary: options.wasmBinary } : options.wasmLocation !== undefined ? { wasmLocation: options.wasmLocation } : {}),
    });
  const mod = options.module ?? (await newQuickJSWASMModuleFromVariant(variant()));
  return { createIsolate: (limits) => new QuickJSIsolate(mod, limits) };
}

const OUT_OF_MEMORY = "InternalError: out of memory";

function errorText(vm: QuickJSContext, handle: QuickJSHandle): string {
  const e = vm.dump(handle) as unknown;
  // 内存用尽时报错本身也可能申请不出来：抛的是 null，或者是没有文字的 InternalError。界面代码自己 `throw null` 分不开，也按它算
  if (e === null) return OUT_OF_MEMORY;
  if (typeof e === "object") {
    const o = e as { name?: unknown; message?: unknown };
    if (o.name === "InternalError" && (typeof o.message !== "string" || o.message === "")) return OUT_OF_MEMORY;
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
    if (this.#disposed) return { ok: false, error: "The isolate was disposed.", fatal: true };
    if (this.#broken !== null) return { ok: false, error: this.#broken, fatal: true };
    const vm = this.#vm;
    this.#rt.setInterruptHandler(cpuDeadline(this.#limits.deadlineMs));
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
      if (!out.ok && out.error === OUT_OF_MEMORY) {
        this.#broken = out.error;
        return { ...out, fatal: true };
      }
      return out;
    } catch (e) {
      // wasm 层面的失败（例如内存耗尽时的内部断言）：这个隔离环境不再可用。
      this.#broken = e instanceof Error ? e.message : String(e);
      return { ok: false, error: this.#broken, fatal: true };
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
