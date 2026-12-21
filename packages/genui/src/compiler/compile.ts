import type { UiCatalog } from "../catalog/types.ts";
import { splitAnswer, type AnswerSegment } from "./fence.ts";
import { candidateAt, scanBlock } from "./scan.ts";
import { transformBlock, type UiProblem } from "./transform.ts";

/** 编译器对一个界面块给出的结果（设计 §4.1）。流式过程中同一块会多次产出，`final` 只在围栏闭合后为 true。 */
export interface CompiledBlock {
  /** 所在回答的 `at` 加序号（设计 §1）。 */
  readonly blockId: string;
  readonly final: boolean;
  /** 可在沙箱里执行的程序：一个函数表达式的源码。这一版没有可执行的部分时为 null。 */
  readonly program: string | null;
  /** 给模型看的英文问题，带行列和固定的错误码。 */
  readonly problems: readonly UiProblem[];
}

export interface CompileBlockOptions {
  readonly blockId: string;
  readonly final: boolean;
  readonly catalog: UiCatalog;
}

/** 流式时最多往回试多少个安全位置。 */
const MAX_ATTEMPTS = 40;

/**
 * 块 id：所在回答消息的 `at` 加上它在这条回答里的序号。`at` 在回答定稿时才有（core 在 `message_end` 赋值），
 * 流式期间传 null，得到临时 id `pending-<序号>`；定稿那一版换成正式 id。
 */
export function blockIdOf(messageAt: number | null, index: number): string {
  return messageAt === null ? `pending-${index}` : `${messageAt}-${index}`;
}

/**
 * 编译一个界面块。`final` 时按整段源码编译，编不过就没有程序；
 * 否则从最后一个安全位置往前试，补全后第一个能编过的就是这一版（设计 §4.1）。
 */
export function compileBlock(source: string, options: CompileBlockOptions): CompiledBlock {
  const { blockId, final, catalog } = options;
  const scan = scanBlock(source);
  if (final) {
    const full = transformBlock(candidateAt(source, scan, source.length, ""), catalog);
    if (full.code !== null || scan.balanced) {
      return { blockId, final, program: full.code, problems: full.problems };
    }
    // 回答停在了块中间（例如输出被截断）：退回到最后一个能编过的安全位置，问题仍按整段报。
    const partial = fromCheckpoints(source, scan, catalog);
    return { blockId, final, program: partial?.code ?? null, problems: full.problems };
  }
  const r = fromCheckpoints(source, scan, catalog);
  return { blockId, final, program: r?.code ?? null, problems: r?.problems ?? [] };
}

function fromCheckpoints(source: string, scan: ReturnType<typeof scanBlock>, catalog: UiCatalog) {
  const cps = scan.checkpoints;
  for (let k = cps.length - 1, tries = 0; k >= 0 && tries < MAX_ATTEMPTS; k--, tries++) {
    const cp = cps[k]!;
    const r = transformBlock(candidateAt(source, scan, cp.pos, cp.closers), catalog);
    if (r.code !== null) return r;
  }
  return null;
}

export interface CompiledAnswer {
  readonly segments: readonly AnswerSegment[];
  /** 每个界面块一项，顺序同 `segments` 里的 `ui` 段。 */
  readonly blocks: readonly CompiledBlock[];
}

export interface CompileAnswerOptions {
  /** 所在回答消息的 `at`，用来生成块 id；流式期间还没有，传 null。 */
  readonly messageAt: number | null;
  readonly catalog: UiCatalog;
  /** 回答已经写完。 */
  readonly final: boolean;
}

/** 编译一整条回答：切段，逐块编译。块的围栏闭合了就算定稿，哪怕回答还在继续。 */
export function compileAnswer(text: string, options: CompileAnswerOptions): CompiledAnswer {
  return new AnswerCompiler(options.catalog, options.messageAt).update(text, options.final);
}

/**
 * 流式编译一条回答。每来一段新文字调一次 {@link update}；源码和定稿状态没变的块直接复用上一次的结果
 * （同一个对象），调用方可以按引用判断「这一块有没有新的一版」。
 *
 * 流式期间回答还没有 `at`，块 id 是临时的 `pending-<序号>`；定稿时把 `messageAt` 传进 {@link update}，
 * 之后的结果都带正式 id。渲染端按序号认块，id 变了不用换沙箱（`UiBlockRuntime.update` 会跟着改 id）。
 */
export class AnswerCompiler {
  readonly #catalog: UiCatalog;
  #messageAt: number | null;
  readonly #cache = new Map<number, { readonly key: string; readonly block: CompiledBlock }>();

  constructor(catalog: UiCatalog, messageAt: number | null = null) {
    this.#catalog = catalog;
    this.#messageAt = messageAt;
  }

  update(text: string, final: boolean, messageAt?: number): CompiledAnswer {
    if (messageAt !== undefined && messageAt !== this.#messageAt) {
      this.#messageAt = messageAt;
      this.#cache.clear();
    }
    const segments = splitAnswer(text, { streaming: !final });
    const blocks: CompiledBlock[] = [];
    for (const s of segments) {
      if (s.kind !== "ui") continue;
      const blockFinal = final || s.closed;
      const key = `${blockFinal ? 1 : 0}\u0000${s.source}`;
      const hit = this.#cache.get(s.index);
      if (hit !== undefined && hit.key === key) {
        blocks.push(hit.block);
        continue;
      }
      let block = compileBlock(s.source, { blockId: blockIdOf(this.#messageAt, s.index), final: blockFinal, catalog: this.#catalog });
      // 新文字没让安全位置前进：沿用上一版对象，不让下游重跑。
      if (hit !== undefined && !block.final && block.program === hit.block.program) block = hit.block;
      if (hit !== undefined && !block.final && block.program === null && hit.block.program !== null) block = hit.block;
      this.#cache.set(s.index, { key, block });
      blocks.push(block);
    }
    return { segments, blocks };
  }
}
