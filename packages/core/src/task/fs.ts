// 任务清单的文件落盘 —— **node-only，住子路径 `@echo-agent/core/task/fs`**。
//
// 为什么单独一个入口：它 import `node:fs/promises`。落盘默认件按子路径分开住，
// 能力模块本身不拖 `node:`——与 MCP 同一个先例：core 只留端口（`mcp/port.ts`），stdio 子进程这类 node-only 的实现在 `@echo-agent/mcp`。
//
// **它只搬字节**（D3）：JSON 编解码、逐条验形、「不存在算空清单」这些语义
// 收在 `loadTasks()` 里。这里剩下的唯一职责是**原子写**——那是存储介质的事，
// Store 的 conformance 要求「一次 write 要么整份生效、要么完全不生效，不留半份」。
//
// 用法：
// ```ts
// import { fileTaskStore } from "@echo-agent/core/task/fs";
// const agent = new Agent({ …, taskStore: fileTaskStore("./.echo/tasks.json") });
// await loadTasks(agent.tasks, store);   // 跨会话：上次的清单回来了
// ```

import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileAtomic } from "../storage/atomic-write.ts";
import type { TaskStore } from "./types.ts";

export function fileTaskStore(path: string): TaskStore {
  return {
    async read(): Promise<string | null> {
      try {
        return await readFile(path, "utf8");
      } catch (e) {
        // 还没有这个文件 = 还没有清单，不是错误。其余 IO 错照抛（**不静默降级**）。
        if ((e as { code?: string }).code === "ENOENT") return null;
        throw e;
      }
    },

    async write(text: string): Promise<void> {
      await mkdir(dirname(path), { recursive: true });
      // 唯一临时名 → fsync → rename：**这就是本 Store 对「要么整份生效」的兑现**。
      // 中途崩掉留下的是 .tmp，不是半份清单；断电也不会留下零长的清单。
      await writeFileAtomic(path, text);
    },
  };
}
