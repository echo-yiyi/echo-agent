/**
 * 评测专用：经本机的 `claude` 命令行（Claude Code 的打印模式）调用 Anthropic 的模型，
 * 包成 Echo 的 provider，好让第二家模型也走 Echo 的整条管线（system prompt 里的界面块说明、
 * 流式事件、客户端编译与沙箱）。只在评测里用，不随包发布。
 *
 * 限制，评测报告里要写明：
 * - 命令行里的模型自己调不了 Echo 的工具（`--tools ""`），所以要它先调工具的场景跳过。界面去调工具的场景
 *   照跑：工具的定义和一份样例结果由 `extraSystem` 写进系统提示。
 * - 命令行会往上下文里放一段账户信息（含邮箱）。为了不让它进评测记录，输出里的邮箱地址
 *   一律换成 `[email]`；按空白切分后再替换，所以被流式切开的地址也能整个换掉。
 * - 多轮对话写成一段文字记录交给模型（命令行不收助手消息）。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProvider, createProviderStreams, type Dialect, type Provider, type ProviderEvent } from "@echo-agent/core";

type Ctx = Parameters<Dialect["request"]>[1];

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const redact = (s: string) => s.replace(EMAIL, "[email]");

function blockText(b: unknown): string {
  const x = b as { type?: string; text?: string; name?: string; content?: unknown };
  if (x.type === "text") return x.text ?? "";
  if (x.type === "tool_use") return `[called tool ${x.name ?? "?"}]`;
  if (x.type === "tool_result") return `[tool result] ${typeof x.content === "string" ? x.content : JSON.stringify(x.content)}`;
  return "";
}

/** 把多轮对话写成一段文字：最后一条用户消息之前的内容作为记录，最后一条照原样给。 */
function promptOf(ctx: Ctx): string {
  const msgs = ctx.messages.map((m) => ({ role: m.role, text: m.content.map(blockText).filter((t) => t !== "").join("\n\n") }));
  const last = msgs.pop();
  if (msgs.length === 0) return last?.text ?? "";
  const history = msgs.map((m) => `<${m.role}>\n${m.text}\n</${m.role}>`).join("\n\n");
  return `<conversation_so_far>\n${history}\n</conversation_so_far>\n\nThe user now says:\n\n${last?.text ?? ""}`;
}

/** `modelId` 要写完整型号，不用 `sonnet` 这类别名：别名指向哪一版会变，评测记录就对不上了。 */
export function claudeCliProvider(modelId: string, extraSystem = ""): Provider {
  const work = mkdtempSync(join(tmpdir(), "genui-claude-cli-"));
  const dialect: Dialect = {
    api: "claude-cli",
    async *request(_model, ctx, options) {
      const sysFile = join(work, `system-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
      writeFileSync(sysFile, [ctx.systemPrompt ?? "", extraSystem].filter((s) => s !== "").join("\n\n"));
      const child = spawn(
        "claude",
        [
          "-p",
          "--model", modelId,
          "--tools", "",
          "--system-prompt-file", sysFile,
          "--output-format", "stream-json",
          "--include-partial-messages",
          "--verbose",
          "--no-session-persistence",
          "--strict-mcp-config",
          "--setting-sources", "",
        ],
        { cwd: work, stdio: ["pipe", "pipe", "pipe"] },
      );
      options?.signal?.addEventListener("abort", () => child.kill("SIGTERM"));
      const prompt = promptOf(ctx);
      if (process.env["CLI_DEBUG"] !== undefined) console.error(`[claude-cli] ${ctx.messages.length} messages, roles ${ctx.messages.map((m) => m.role).join(",")}\n--- prompt tail ---\n${prompt.slice(-400)}`);
      child.stdin.end(prompt);
      let stderr = "";
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
      const exited = new Promise<number>((r) => child.on("close", (code) => r(code ?? 1)));

      yield { type: "start" } satisfies ProviderEvent;
      let started = false;
      let full = "";
      let pending = "";
      let buf = "";
      for await (const chunk of child.stdout) {
        buf += (chunk as Buffer).toString();
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.trim() === "") continue;
          const ev = JSON.parse(line) as { type: string; subtype?: string; model?: string; event?: { type: string; delta?: { type: string; text?: string } } };
          if (ev.type === "system" && ev.subtype === "init" && ev.model !== modelId) throw new Error(`claude ran ${ev.model}, not ${modelId}`);
          if (ev.type !== "stream_event" || ev.event?.type !== "content_block_delta" || ev.event.delta?.type !== "text_delta") continue;
          if (!started) {
            started = true;
            yield { type: "text_start" };
          }
          pending += ev.event.delta.text ?? "";
          // 只放出到最后一个空白为止的部分，邮箱地址不会被切成两半。
          const cut = Math.max(pending.lastIndexOf(" "), pending.lastIndexOf("\n"));
          if (cut >= 0) {
            const out = redact(pending.slice(0, cut + 1));
            pending = pending.slice(cut + 1);
            full += out;
            yield { type: "text_delta", text: out };
          }
        }
      }
      const code = await exited;
      if (process.env["CLI_DEBUG"] !== undefined) console.error(`[claude-cli] exit ${code}, ${full.length + pending.length} chars, stderr ${stderr.slice(0, 200)}`);
      if (code !== 0 && full === "" && pending === "") throw new Error(`claude exited ${code}: ${stderr.slice(0, 300)}`);
      if (!started) yield { type: "text_start" };
      if (pending !== "") {
        const out = redact(pending);
        full += out;
        yield { type: "text_delta", text: out };
      }
      yield { type: "text_end" };
      yield { type: "done", message: { role: "assistant", content: [{ type: "text", text: full }], stopReason: "end_turn", usage: null } };
    },
  };
  return createProvider({
    id: "claude-cli",
    auth: { apiKey: { resolve: async () => ({ apiKey: "cli" }) } },
    defaultModelId: modelId,
    models: [{ id: modelId, api: "claude-cli" }],
    api: createProviderStreams(dialect),
  });
}
