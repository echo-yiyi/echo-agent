// 设置文件（D7，`settings.ts`）的判据：**读不动不挡启动、写不进不打断切换**——两头都是口信，不是异常。
// 「记住 → 重启还能用」的端到端在 `cli.test.ts`；这里只测文件本身。

import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSettings, readSettingsFile, settingsPath, writeSettings, SETTINGS_FILE } from "../src/settings.ts";

let home: string;
let savedHome: string | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "echo-settings-"));
  savedHome = process.env["ECHO_HOME"];
  process.env["ECHO_HOME"] = home;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env["ECHO_HOME"];
  else process.env["ECHO_HOME"] = savedHome;
  rmSync(home, { recursive: true, force: true });
});

test("路径跟着 ECHO_HOME 走，在根上（跨 agent，与 credentials.json 同级）", () => {
  expect(settingsPath()).toBe(join(home, SETTINGS_FILE));
});

test("没有文件 = 没有设置（常态，不是错，没有口信）", async () => {
  expect(await readSettings()).toEqual({ settings: {} });
});

test("写 → 读一轮；合并写不丢别的键；写完不留临时文件", async () => {
  expect(await writeSettings({ model: { provider: "deepseek", id: "deepseek-reasoner" } })).toEqual({});
  expect((await readSettings()).settings.model).toEqual({ provider: "deepseek", id: "deepseek-reasoner" });

  // 文件里手加一个将来的键，再写 model：那个键要还在（合并写整份，不是覆盖成只剩 model）
  const raw = JSON.parse(readFileSync(settingsPath(), "utf8")) as Record<string, unknown>;
  raw["futureKey"] = true;
  writeFileSync(settingsPath(), JSON.stringify(raw));
  await writeSettings({ model: { provider: "kimi", id: "kimi-k3" } });
  const after = JSON.parse(readFileSync(settingsPath(), "utf8")) as Record<string, unknown>;
  expect(after["model"]).toEqual({ provider: "kimi", id: "kimi-k3" });
  expect(after["futureKey"]).toBe(true); // 认不出的键读的时候不进 settings，写的时候原样留着
  expect(readdirSync(home).filter((n) => n.endsWith(".tmp"))).toEqual([]);
});

test("整份读不动（不是合法 JSON、顶层不是对象）：口信、不抛，并标明沙箱与分类器的设置没读到", async () => {
  for (const [text, why] of [["{ 这不是 JSON", "不是合法 JSON"], ['{ "sandbox": true, }', "不是合法 JSON"], ["[1]", "应当是一个对象"]] as const) {
    writeFileSync(settingsPath(), text);
    const r = await readSettings();
    expect([text, r.settings]).toEqual([text, {}]);
    expect(r.problem).toContain(why);
    expect([text, (await readSettingsFile()).safetyUnread]).toEqual([text, true]);
  }
});

test("一条写坏了只丢那一条、口信点名它，其余照用——模型或 MCP 写错不该把沙箱一起关了", async () => {
  writeFileSync(settingsPath(), JSON.stringify({ sandbox: true, safetyClassifier: true, model: { provider: 42 }, trustedWorkspaces: "/a", mcpServers: { ok: { command: "x" }, bad: { command: "" } } }));
  const r = await readSettingsFile();
  expect(r.settings).toEqual({ sandbox: true, safetyClassifier: true, mcpServers: { ok: { command: "x" } } });
  for (const named of ["model", "trustedWorkspaces", "'bad'"]) expect(r.problem).toContain(named);
  expect(r.safetyUnread).toBe(false);
});

test("写回时整份读不动就不写：手写的内容多一个逗号，不该换来被整份覆盖；一条写坏的也原样留着", async () => {
  const typo = '{ "sandbox": true, "mcpServers": { "fs": { "command": "npx" } }, }';
  writeFileSync(settingsPath(), typo);
  expect((await writeSettings({ model: { provider: "kimi", id: "kimi-k3" } })).problem).toContain("没有动它");
  expect(readFileSync(settingsPath(), "utf8")).toBe(typo);

  writeFileSync(settingsPath(), JSON.stringify({ sandbox: "on" }));
  expect(await writeSettings({ model: { provider: "kimi", id: "kimi-k3" } })).toEqual({});
  expect(JSON.parse(readFileSync(settingsPath(), "utf8"))).toEqual({ sandbox: "on", model: { provider: "kimi", id: "kimi-k3" } });
});

test("信任的工作区（2026-11-03）：写 → 读回；与 model 互不覆盖", async () => {
  await writeSettings({ model: { provider: "kimi", id: "kimi-k3" } });
  await writeSettings({ trustedWorkspaces: ["/work/a", "/work/b"] });
  expect((await readSettings()).settings).toEqual({ model: { provider: "kimi", id: "kimi-k3" }, trustedWorkspaces: ["/work/a", "/work/b"] });
  await writeSettings({ model: { provider: "deepseek", id: "deepseek-v4-pro" } });
  expect((await readSettings()).settings.trustedWorkspaces).toEqual(["/work/a", "/work/b"]);
});

test("安全分类器开关（2026-11-15）：手写进文件读得回；切模型写回时不丢；不是布尔就口信 + 不用它", async () => {
  writeFileSync(settingsPath(), JSON.stringify({ safetyClassifier: false }));
  expect(await readSettings()).toEqual({ settings: { safetyClassifier: false } });
  await writeSettings({ model: { provider: "kimi", id: "kimi-k3" } }); // 界面里切模型会走这一下
  expect((await readSettings()).settings).toEqual({ safetyClassifier: false, model: { provider: "kimi", id: "kimi-k3" } });

  writeFileSync(settingsPath(), JSON.stringify({ safetyClassifier: "off" }));
  const r = await readSettings();
  expect(r.settings).toEqual({});
  expect(r.problem).toContain("safetyClassifier");
  expect((await readSettingsFile()).safetyUnread).toBe(true); // 写过、但不知道写的是开还是关
});

test("沙箱开关（2026-11-16）：手写进文件读得回；切模型写回时不丢；不是布尔就口信 + 不用它", async () => {
  writeFileSync(settingsPath(), JSON.stringify({ sandbox: true }));
  expect(await readSettings()).toEqual({ settings: { sandbox: true } });
  await writeSettings({ model: { provider: "kimi", id: "kimi-k3" } });
  expect((await readSettings()).settings).toEqual({ sandbox: true, model: { provider: "kimi", id: "kimi-k3" } });
  writeFileSync(settingsPath(), JSON.stringify({ sandbox: "on" }));
  const r = await readSettings();
  expect(r.settings).toEqual({});
  expect(r.problem).toContain("sandbox");
  expect((await readSettingsFile()).safetyUnread).toBe(true);
});

test("MCP 服务器（2026-12-07）：stdio 与 HTTP 两种、可带 type，手写进文件读得回；切模型写回时整条不丢（条目里认不出的键也留着）", async () => {
  const mcpServers = {
    fs: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"], env: { DEBUG: "1" }, cwd: "/tmp" },
    gh: { type: "http" as const, url: "https://example.com/mcp", headers: { Authorization: "Bearer x" } },
    local: { type: "stdio" as const, command: "my-server", timeout: 30 }, // 别家配置里多出来的键：不用，但不抹
  };
  writeFileSync(settingsPath(), JSON.stringify({ mcpServers }));
  expect(await readSettings()).toEqual({ settings: { mcpServers } });
  await writeSettings({ model: { provider: "kimi", id: "kimi-k3" } }); // 界面里切模型会走这一下
  expect((await readSettings()).settings).toEqual({ mcpServers, model: { provider: "kimi", id: "kimi-k3" } });
  expect((JSON.parse(readFileSync(settingsPath(), "utf8")) as { mcpServers: unknown }).mcpServers).toEqual(mcpServers);
});

test("MCP 服务器形状不对：口信点名哪一台、哪里不对，不抛；别的设置照用", async () => {
  const cases: [unknown, string][] = [
    [["fs"], "名字 → 配置"],
    [{ fs: "npx" }, "'fs'：应是一个对象"],
    [{ fs: {} }, "'fs'：要么给 command"],
    [{ fs: { command: "" } }, "command 应是非空字符串"],
    [{ fs: { command: "npx", args: "-y" } }, "args 应是字符串列表"],
    [{ fs: { command: "npx", env: { A: 1 } } }, "env 应是"],
    [{ fs: { command: "npx", url: "https://x" } }, "只能给一个"],
    [{ fs: { type: "http", command: "npx" } }, "type 是 http 却给了 command"],
    [{ web: { url: "ftp://x" } }, "'web'：url 应是 http(s) 地址"],
    [{ web: { url: "https://x", headers: { A: true } } }, "headers 应是"],
    [{ web: { type: "sse", url: "https://x/sse" } }, "SSE 传输不支持"],
    [{ web: { type: "ws", url: "https://x" } }, "type 只能是 stdio 或 http"],
    [{ "": { command: "npx" } }, "服务器名不能是空串"],
  ];
  for (const [value, why] of cases) {
    writeFileSync(settingsPath(), JSON.stringify({ sandbox: true, mcpServers: value }));
    const r = await readSettings();
    expect([why, r.settings.sandbox, Object.keys(r.settings.mcpServers ?? {})]).toEqual([why, true, []]);
    expect(r.problem).toContain("mcpServers");
    expect(r.problem).toContain(why);
  }
});

test("trustedWorkspaces 形状不对：口信 + 不用它（不是字符串列表就一条都不信）", async () => {
  writeFileSync(settingsPath(), JSON.stringify({ trustedWorkspaces: ["/ok", 42] }));
  const r = await readSettings();
  expect(r.settings).toEqual({});
  expect(r.problem).toContain("trustedWorkspaces");
});

test("写失败：口信、不抛——记住上次选择是便利不是承诺，不打断正在切换的用户", async () => {
  writeFileSync(settingsPath(), "{}");
  chmodSync(home, 0o500); // 目录只读：rename 进不去
  try {
    const w = await writeSettings({ model: { provider: "kimi", id: "kimi-k3" } });
    expect(w.problem).toContain("设置没存上");
  } finally {
    chmodSync(home, 0o700);
  }
});

test("写会先建目录：全新 ECHO_HOME 也写得进", async () => {
  process.env["ECHO_HOME"] = join(home, "fresh", "nested");
  expect(await writeSettings({ model: { provider: "kimi", id: "kimi-k3" } })).toEqual({});
  expect(existsSync(join(home, "fresh", "nested", SETTINGS_FILE))).toBe(true);
});
