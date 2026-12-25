/** 两次中断检查之间最多算多久。正常隔不到 1 毫秒；隔得更久多半是整个进程被系统挂起了，不是沙箱在跑。 */
const MAX_COUNTED_GAP_MS = 5;
/** 墙上时间的硬上限，是 CPU 期限的几倍：单个很慢的内建操作中间没有检查点，会被上面那条少算。 */
const WALL_FACTOR = 10;

/**
 * CPU 期限的中断回调：QuickJS 每跑一小段就来问一次，返回 true 就中断。只看墙上时间的话，机器忙的时候
 * 一个按钮也会被误杀（真模型评测里出过一次），而界面一旦失败就不再恢复。
 */
export function cpuDeadline(ms: number, now: () => number = Date.now): () => boolean {
  const start = now();
  let last = start;
  let used = 0;
  return () => {
    const t = now();
    used += Math.min(t - last, MAX_COUNTED_GAP_MS);
    last = t;
    return used > ms || t - start > ms * WALL_FACTOR;
  };
}
