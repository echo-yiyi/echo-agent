// 任务清单的模型可见面：四个**内核工具**（对 agent 自己的能力面动手）。
//
// 名字**逐字沿用生态**（TaskCreate / TaskGet / TaskList / TaskUpdate）：模型见过这四个名字
// 和它们的参数形状，换名字换来的是工具调用准确率下降，零收益。
//
// 边操作**并进 TaskUpdate 的 patch**，不设第五个工具。
//
// ⚠️ description 是**模型逐字读的 prompt 资产**，这里是临时措辞；
// 定稿与治理（版本、指纹）归 prompt 那一轮。

import { environmentMessage, type AgentMessage } from "../messages.ts";
import { toolError, toolOk, type ModelTool } from "../tools/types.ts";
import { createTasks, getTask, listTasks, removeTask, taskSnapshot, updateTask, type TaskMap } from "./harness.ts";
import type { TaskBrief, TaskSnapshot, TaskSpec, TaskStatus } from "./types.ts";

const TASK_CREATE = "TaskCreate";
const TASK_UPDATE = "TaskUpdate";
const TASK_LIST = "TaskList";

export function makeTaskTools(tasks: TaskMap): ModelTool[] {
  return [createTool(tasks), listTool(tasks), getTool(tasks), updateTool(tasks)] as ModelTool[];
}

const STATUS_DESC = "pending (not started) / in_progress (being worked on) / done (finished) / cancelled (dropped)";

function createTool(tasks: TaskMap): ModelTool<{ tasks: TaskSpec[] }> {
  return {
    kind: "model",
    name: TASK_CREATE,
    label: "建任务",
    description:
      "Write the work ahead down as a task list. Create it before starting a multi-step task: the list survives context compaction and sessions, " +
      "and it is how you later tell what is done and what remains. " +
      "Several tasks can be created in one call; give a task a temporary name with ref so blocks / blockedBy in the same batch can reference it. " +
      "Do not create a list for a single small step.",
    parameters: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          description: "Tasks to create (one or more, in a single call)",
          items: {
            type: "object",
            properties: {
              title: { type: "string", description: "One line saying what has to be done" },
              detail: { type: "string", description: "Optional: expanded notes (hidden in TaskList, shown by TaskGet)" },
              ref: { type: "string", description: "Optional: temporary name within this batch, for blocks/blockedBy of sibling tasks" },
              status: { type: "string", description: `Optional, default pending. ${STATUS_DESC}` },
              blocks: {
                type: "array",
                items: { type: "string" },
                description: "Tasks this one blocks (they wait for it). Existing task ids or refs from this batch",
              },
              blockedBy: {
                type: "array",
                items: { type: "string" },
                description: "Tasks that block this one (it waits for them). Existing task ids or refs from this batch",
              },
            },
            required: ["title"],
          },
        },
      },
      required: ["tasks"],
    },
    async execute({ tasks: specs }, ctx) {
      if (!Array.isArray(specs) || specs.length === 0) return toolError("tasks must not be empty");
      const r = createTasks(tasks, specs, { toolCallId: ctx.toolCallId });
      if (!r.ok) return toolError(r.error);
      const lines = r.tasks.map((t) => `#${t.id} ${t.title}`);
      return toolOk(`Created ${r.tasks.length} task(s):\n${lines.join("\n")}\n\n${renderList(listTasks(tasks))}`);
    },
  };
}

function listTool(tasks: TaskMap): ModelTool<{ status?: string[]; ready?: boolean }> {
  return {
    kind: "model",
    name: TASK_LIST,
    label: "看任务清单",
    description:
      "List all tasks with their status. Blocked tasks show what they wait for; tasks that can start now are marked [ready]. " +
      "Expanded notes are not included (use TaskGet for one task's details).",
    parameters: {
      type: "object",
      properties: {
        status: { type: "array", items: { type: "string" }, description: `Optional: only these statuses. ${STATUS_DESC}` },
        ready: { type: "boolean", description: "Optional: only tasks that are not blocked and can start now" },
      },
    },
    async execute({ status, ready }) {
      const items = listTasks(tasks, {
        ...(Array.isArray(status) ? { status } : {}),
        ...(ready === true ? { ready: true } : {}),
      });
      if (items.length === 0) return toolOk("The task list is empty.");
      return toolOk(renderList(items));
    },
  };
}

function getTool(tasks: TaskMap): ModelTool<{ id: string }> {
  return {
    kind: "model",
    name: "TaskGet",
    deferred: true, // 冷门：不上菜单，模型 tool_search 取过再用（2026-09-02，缺省那一批）
    label: "看任务详情",
    description: "Show one task in full: expanded notes, status, what it waits for, what it blocks.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Task id (the part after # in TaskList)" } },
      required: ["id"],
    },
    async execute({ id }) {
      const t = getTask(tasks, id);
      if (t === undefined) return toolError(`Unknown task '${id}'`);
      const blocks = t.links.filter((l) => l.kind === "blocks").map((l) => `#${l.to}`);
      const lines = [
        `#${t.id} ${t.title}`,
        `Status: ${t.status}${t.executor !== undefined ? ` (executor: ${t.executor})` : ""}`,
        t.derived.blockedBy.length > 0 ? `Waiting for: ${t.derived.blockedBy.map((b) => `#${b}`).join(", ")}` : "Waiting for: none",
        blocks.length > 0 ? `Blocks: ${blocks.join(", ")}` : "Blocks: none",
        t.derived.unreachable ? "Warning: a prerequisite was cancelled; the premise of this task may have changed" : "",
        t.detail !== undefined ? `\n${t.detail}` : "",
      ].filter((l) => l !== "");
      return toolOk(lines.join("\n"));
    },
  };
}

type UpdateParams = {
  id: string;
  title?: string;
  detail?: string;
  status?: TaskStatus;
  executor?: string;
  addBlocks?: string[];
  addBlockedBy?: string[];
  removeBlocks?: string[];
  removeBlockedBy?: string[];
  delete?: boolean;
};

function updateTool(tasks: TaskMap): ModelTool<UpdateParams> {
  return {
    kind: "model",
    name: TASK_UPDATE,
    label: "改任务",
    description:
      "Change one task: mark it in_progress before starting, done when finished, cancelled when dropped. " +
      "Also edits the title or notes, adds or removes dependencies, or deletes the task. " +
      "Marking in_progress while prerequisites are unfinished is rejected, and the reply says what it waits for.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Task id" },
        status: { type: "string", description: STATUS_DESC },
        title: { type: "string" },
        detail: { type: "string" },
        executor: { type: "string", description: "Optional: who is working on it" },
        addBlockedBy: { type: "array", items: { type: "string" }, description: "Add: wait for these tasks to finish" },
        addBlocks: { type: "array", items: { type: "string" }, description: "Add: these tasks wait for this one" },
        removeBlockedBy: { type: "array", items: { type: "string" }, description: "Stop waiting for these tasks" },
        removeBlocks: { type: "array", items: { type: "string" } },
        delete: { type: "boolean", description: "Delete this task (dependencies pointing at it are removed too)" },
      },
      required: ["id"],
    },
    async execute(params, ctx) {
      const { id, delete: del, ...rest } = params;
      if (del === true) {
        return removeTask(tasks, id, { toolCallId: ctx.toolCallId }) ? toolOk(`Deleted task #${id}\n\n${renderList(listTasks(tasks))}`) : toolError(`Unknown task '${id}'`);
      }
      const r = updateTask(tasks, id, rest, { toolCallId: ctx.toolCallId });
      if (!r.ok) return toolError(r.error);
      return toolOk(`#${r.task.id} → ${r.task.status}\n\n${renderList(listTasks(tasks))}`);
    },
  };
}

/**
 * 补进对话的那份清单：`snapshot()` 的 `ready` + `active`，不是全量——做完的和被卡住的是噪音，要看全量模型自己 `TaskList`。
 * 两组各自截断，超出的只报条数。空清单返回空串。
 */
export function renderTaskNote(snapshot: TaskSnapshot, limit = 10): string {
  const pick = (items: readonly TaskBrief[]): { shown: readonly TaskBrief[]; rest: number } => ({
    shown: items.slice(0, limit),
    rest: Math.max(0, items.length - limit),
  });
  const active = pick(snapshot.active);
  const ready = pick(snapshot.ready);
  if (active.shown.length === 0 && ready.shown.length === 0) return "";

  const parts: string[] = ["# Task list"];
  if (active.shown.length > 0) {
    parts.push(`In progress:\n${renderList(active.shown)}${active.rest > 0 ? `\n…and ${active.rest} more` : ""}`);
  }
  if (ready.shown.length > 0) {
    parts.push(`Ready:\n${renderList(ready.shown)}${ready.rest > 0 ? `\n…and ${ready.rest} more` : ""}`);
  }
  parts.push(`(${snapshot.total} total; TaskList for the full list, TaskGet for details)`);
  return parts.join("\n\n");
}

/** 补清单那条消息的来源标签。 */
const TASK_NOTE_SOURCE = "task";

/**
 * 清单此刻要不要补一条进对话（2026-12-25）。**模型看不见的能力不算能力**，所以现行的清单总得在它看得到的对话里：
 * 建 / 改任务的结果本来就带全量清单，平时不用补；它被压缩折掉或清掉了、`/clear` 了、或清单被工具之外的人改过，才补。
 *
 * 补的是一条**进 transcript 的消息**，不是每次请求临时贴在末尾：贴在末尾的那份每次都挪位置，要自己打缓存断点的
 * 厂商（Anthropic）上，整段对话次次按写缓存的价重付。
 *
 * `view` 是模型看得到的那份（压缩投影之后）。从后往前找最近一份带清单的消息，跟现状比：一致就不补。
 */
export function taskNote(tasks: TaskMap, view: readonly AgentMessage[]): AgentMessage | null {
  const text = renderTaskNote(taskSnapshot(tasks));
  if (text === "") return null;
  const full = renderList(listTasks(tasks));
  for (let i = view.length - 1; i >= 0; i--) {
    const m = view[i]!;
    if (m.role === "environment" && m.source === TASK_NOTE_SOURCE) {
      if (m.content.some((b) => b.type === "text" && b.text === text)) return null;
      break;
    }
    if (m.role !== "toolResult" || m.isError) continue;
    if (m.toolName === TASK_CREATE || m.toolName === TASK_UPDATE) {
      if (m.content.includes(full)) return null;
      break;
    }
    // 带过滤条件的 TaskList 只是一部分清单：对得上全量才算数，对不上接着往前找
    if (m.toolName === TASK_LIST && m.content === full) return null;
  }
  return environmentMessage(text, TASK_NOTE_SOURCE);
}

/** 一份清单渲染成模型能读的紧凑文本。**渲染是纯函数**，与 harness 分开（最该被单独测）。 */
export function renderList(items: readonly TaskBrief[]): string {
  if (items.length === 0) return "(the task list is empty)";
  return items
    .map((t) => {
      const marks: string[] = [];
      if (t.derived.blockedBy.length > 0) marks.push(`waiting for ${t.derived.blockedBy.map((b) => `#${b}`).join(", ")}`);
      else if (t.derived.ready) marks.push("ready");
      if (t.derived.unreachable) marks.push("prerequisite cancelled");
      if (t.executor !== undefined) marks.push(`by ${t.executor}`);
      const suffix = marks.length > 0 ? ` [${marks.join("; ")}]` : "";
      return `${STATUS_MARK[t.status] ?? "•"} #${t.id} ${t.title}${suffix}`;
    })
    .join("\n");
}

const STATUS_MARK: Record<string, string> = {
  pending: "○",
  in_progress: "◐",
  done: "●",
  cancelled: "✕",
};
