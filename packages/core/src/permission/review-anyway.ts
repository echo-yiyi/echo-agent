// 免判名单里的工具，哪几步仍然要过安全分类器。
//
// 免判名单（`KERNEL_SAFE_TOOLS` + 产品的 `safeTools`）只看工具名，前提是「这件工具只读，或者只动工作区里的文件、
// agent 自己的状态」。有两种步骤名字在名单上、前提却不成立，只有看参数才知道：
//   · 写进去的文件之后会被当代码执行：落在扩展目录里的（下次启动或热部署时在 agent 进程里跑）、落在 `.git` 里的
//     （钩子与配置，下一条 git 命令就会跑）；
//   · 给新会话开一个不在自己工作区里的工作目录：文件工具的边界、沙箱的可写范围都跟着工作目录走，这一步等于放宽边界。
//
// 要碰文件系统（软链要展开），所以由装配层（`createEcho`）接到 Agent 上，不进 `classifier.ts`。

import { readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** 判一步要用到的现场。 */
export type ReviewedAction = Readonly<{
  toolName: string;
  params: unknown;
  /** 工具声明自己可以并行（`ToolBase.concurrent`，按约定只读工具才标）：读不算写进去。 */
  readOnly: boolean;
  /** 调用方此刻的工作区。 */
  workspace: string;
  /** 装配时去发现扩展的那几个目录（绝对路径）。 */
  extensionDirs: readonly string[];
}>;

/** 这一步名字在免判名单上，也照样要判吗。读不出真实位置时按要判算。 */
export async function needsReviewAnyway(action: ReviewedAction): Promise<boolean> {
  const p = typeof action.params === "object" && action.params !== null ? (action.params as { path?: unknown; workspace?: unknown }) : {};
  if (action.toolName === "session_create") {
    return typeof p.workspace === "string" && !(await isInside(resolve(action.workspace, p.workspace), action.workspace));
  }
  if (action.readOnly || typeof p.path !== "string") return false;
  const target = await realTarget(resolve(action.workspace, p.path));
  if (target === null) return true;
  // macOS 与 Windows 的盘缺省不分大小写：`.GIT/hooks` 与 `.git/hooks` 是同一个地方，所以按小写比
  if (target.toLowerCase().split(sep).includes(".git")) return true;
  for (const dir of action.extensionDirs) if (await isInside(target, dir)) return true;
  return false;
}

/** `target` 的真实位置是不是 `dir` 本身或在它下面。两边都展开软链再比。 */
async function isInside(target: string, dir: string): Promise<boolean> {
  const [t, d] = [await realTarget(resolve(target)), await realTarget(resolve(dir))];
  if (t === null || d === null) return false;
  const rel = relative(d.toLowerCase(), t.toLowerCase());
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

/**
 * 真实位置：最近的已存在祖先取 realpath，再接上还不存在的那几段（要写的文件多半还不存在）。null = 读不出来。
 * 链接在、它指的文件还不在，也要跟过去：写文件时系统会顺着它在那一头建出来。
 */
async function realTarget(abs: string): Promise<string | null> {
  let cursor = abs;
  let rest = ""; // cursor 后面还不存在的那几段
  let hops = 0;
  for (;;) {
    try {
      return join(await realpath(cursor), rest);
    } catch (e) {
      if ((e as { code?: string }).code !== "ENOENT") return null;
    }
    const link = await readlink(cursor).catch(() => null);
    if (link !== null) {
      const parent = await realpath(dirname(cursor)).catch(() => null);
      if (parent === null || ++hops > 40) return null;
      cursor = resolve(parent, link);
      continue;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return abs; // 一路到文件系统根都不存在
    rest = join(basename(cursor), rest);
    cursor = parent;
  }
}
