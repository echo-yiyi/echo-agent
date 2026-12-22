import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// **Distribution Gate**（第二层门）：`@echo-agent/core` 这个 npm 包**真的可消费吗**。
//
// 它回答的问题与另一道门不同：
//   · `packages/cli/test/package-isolation.test.ts` 看的是**拷出去的目录**能不能独立 typecheck；
//   · 本门看的是**打包产物**——`pack` 出来的 tarball 装到一个干净项目里，
//     照着 `exports` 表 import，能不能真的跑起来。
//
// 为什么那道门盖不住这一条：它还在 workspace 里，`@echo-agent/core` 是软链，
// `exports` 写错、`files` 漏文件、依赖漏声明——**一个都发现不了**，因为源码就在旁边。
// 只有装一次真实产物才谈得上「用户拿到的东西能用」。
//
// **Node 与 Bun 两侧都覆盖**。
// Node 侧一度只能 skip——`exports` 直接指向 `.ts`，Node 不转译 TypeScript。
// 2026-08-18 补上 build（`tsc` 出 `.js` + `.d.ts`，`exports` 改条件导出：
// `bun` 支给 workspace 与 Bun，`import`/`default` 支给 Node），这条才真跑得起来。

const ROOT = join(import.meta.dir, "..");
const CORE = join(ROOT, "packages", "core");

/** `env` 盖在本进程环境之上。会执行 echo 代码的调用要给 `ECHO_HOME`，否则写进开发机真的 `~/.echo`。 */
function sh(cmd: string[], cwd: string, env: Record<string, string> = {}): { ok: boolean; out: string } {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env } });
  return { ok: r.exitCode === 0, out: `${r.stdout.toString()}\n${r.stderr.toString()}`.trim() };
}

/** build → pack。返回工作目录与 tarball 的**绝对**路径。 */
function packCore(): { work: string; tarball: string; cleanup: () => void } {
  const work = mkdtempSync(join(tmpdir(), "echo-dist-"));
  const cleanup = (): void => rmSync(work, { recursive: true, force: true });

  // **先 build**：产物不在仓库里，`files` 只收 `dist/`，不 build 就 pack 出一个空壳。
  const built = sh(["bun", "run", "build"], CORE);
  if (!built.ok) {
    cleanup();
    throw new Error(`build 失败（拿不到产物就是红，不跳过）：${built.out}`);
  }
  const packed = sh(["bun", "pm", "pack", "--destination", work], CORE);
  if (!packed.ok) {
    cleanup();
    throw new Error(`pack 失败（拿不到产物就是红，不跳过）：${packed.out}`);
  }
  const tarball = readdirSync(work).find((f) => f.endsWith(".tgz"));
  if (tarball === undefined) {
    cleanup();
    throw new Error(`pack 没产出 .tgz：${readdirSync(work).join("、")}`);
  }
  return { work, tarball: join(work, tarball), cleanup };
}

/** 打包 → 建一个只依赖它的消费者项目。返回消费者目录。 */
function packAndInstall(): { consumer: string; cleanup: () => void } {
  const { work, tarball, cleanup } = packCore();

  const consumer = join(work, "consumer");
  mkdirSync(consumer, { recursive: true });
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({ name: "dist-gate-consumer", private: true, dependencies: { "@echo-agent/core": `file:${tarball}` } }),
  );
  const installed = sh(["bun", "install", "--no-save"], consumer);
  if (!installed.ok) {
    cleanup();
    throw new Error(`装产物失败：${installed.out}`);
  }
  return { consumer, cleanup };
}

/**
 * 装好的包里，exports 表每条指向 `./dist/` 的路径是否都在。返回缺的路径与检过的条数——
 * 检过 0 条说明判据自己失效了（比如 exports 结构变了），调用方要断言它大于 0。
 */
function distGaps(installed: string): { missing: string[]; checked: number } {
  const table = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")).exports as Record<
    string,
    string | Record<string, string>
  >;
  const missing: string[] = [];
  let checked = 0;
  for (const [key, target] of Object.entries(table)) {
    if (typeof target === "string") continue; // `./package.json` 这种单串条目
    for (const [cond, path] of Object.entries(target)) {
      if (!path.startsWith("./dist/")) continue;
      checked++;
      if (!existsSync(join(installed, path))) missing.push(`${key}(${cond}) → ${path}`);
    }
  }
  return { missing, checked };
}

/** core + mcp 两个 tarball 装进一个干净项目。mcp 的 tarball 里对 core 写的是版本号，由 overrides 落到本地 tarball（见 `pinAll`）。 */
function packMcpAndInstall(): { consumer: string; cleanup: () => void } {
  const { work, tarball, cleanup } = packCore();
  try {
    const core = { "@echo-agent/core": tarball };
    const all = { ...core, "@echo-agent/mcp": packWorkspace(work, "packages/mcp", core) };
    const consumer = join(work, "mcp-consumer");
    mkdirSync(consumer, { recursive: true });
    writeFileSync(
      join(consumer, "package.json"),
      JSON.stringify({ name: "dist-gate-mcp-consumer", private: true, dependencies: pinAll(all), overrides: pinAll(all) }),
    );
    const installed = sh(["bun", "install"], consumer);
    expect([installed.ok, installed.out.slice(-400)]).toEqual([true, installed.out.slice(-400)]);
    return { consumer, cleanup };
  } catch (e) {
    cleanup();
    throw e;
  }
}

/**
 * 把一个包的 **git tracked** 文件原样拷进目标目录（同 `packages/cli/test/package-isolation.test.ts`）。
 * 只拷 tracked 的，顺带证明「这个包在 git 里是完整的」——漏 add 一个文件，这里会红在缺文件上。
 */
function copyTracked(pkgRel: string, dest: string): number {
  const listed = sh(["git", "ls-files", pkgRel], ROOT);
  if (!listed.ok) throw new Error(`git ls-files 失败（取不到文件清单就是红）：${listed.out}`);
  const files = listed.out.split("\n").filter(Boolean);
  for (const f of files) {
    const target = join(dest, f.slice(pkgRel.length + 1));
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(ROOT, f), target);
  }
  return files.length;
}

/**
 * pack 一个 workspace 包：拷 tracked 文件、把它对**别的 workspace 包**的 `workspace:*` 换成那些包的
 * **版本号**、`bun pm pack`。返回 tarball 的绝对路径。
 *
 * 换成版本号而不是 `file:` 路径，是因为真发布物里就是版本号——tarball 的依赖形状因此与发出去的逐字
 * 一致；版本号落到哪个本地 tarball，由 consumer 那一层的 `overrides` 决定（见 `pinAll`）。
 * 2026-09-09 拆包之后这是一条**链**：core → base → tui → 产品，所以每一层都得先有自己的 tarball，
 * 下一层的 consumer 才装得出来。
 */
function packWorkspace(work: string, pkgRel: string, tarballs: Readonly<Record<string, string>>, expectBin?: string): string {
  const name = pkgRel.split("/").at(-1)!;
  const src = join(work, `${name}-src`);
  expect(copyTracked(pkgRel, src)).toBeGreaterThan(3);
  const srcPkgPath = join(src, "package.json");
  const srcPkg = JSON.parse(readFileSync(srcPkgPath, "utf8")) as {
    version: string;
    bin?: Record<string, string>;
    dependencies?: Record<string, string>;
    scripts?: Record<string, string>;
  };
  if (srcPkg.scripts?.["build"] !== undefined) {
    // 有 build 的包（mcp）：dist 是构建产物、不在 git 里，拷 tracked 拷不到它。在仓里原地 build
    // （它读 core 的 dist 类型，调用方已经 packCore 过），再把 dist 拷进副本。
    const built = sh(["bun", "run", "build"], join(ROOT, pkgRel));
    expect([pkgRel, built.ok, built.out.slice(-400)]).toEqual([pkgRel, true, built.out.slice(-400)]);
    cpSync(join(ROOT, pkgRel, "dist"), join(src, "dist"), { recursive: true });
  }
  if (expectBin !== undefined) {
    // bin 字段是分发门的前提：它没了，`.bin` 那条断言的失败原因会指向别处
    expect(Object.keys(srcPkg.bin ?? {})).toEqual([expectBin]);
  }
  const deps = srcPkg.dependencies ?? {};
  for (const [dep, spec] of Object.entries(deps)) {
    if (spec !== "workspace:*") continue;
    // 链上少一环就是红：这里说清是哪一环，别让失败指向 npm 404
    expect([pkgRel, dep, tarballs[dep] !== undefined]).toEqual([pkgRel, dep, true]);
    deps[dep] = workspaceVersion(dep);
  }
  srcPkg.dependencies = deps;
  writeFileSync(srcPkgPath, JSON.stringify(srcPkg, null, 2));

  const out = join(work, `${name}-pack`);
  mkdirSync(out, { recursive: true });
  // 副本里没有 node_modules，prepack（`bun run build`）跑不起来；要 build 的上面已经 build 好拷进来了
  const packed = sh(["bun", "pm", "pack", "--destination", out, "--ignore-scripts"], src);
  expect([packed.ok, packed.out.slice(-400)]).toEqual([true, packed.out.slice(-400)]);
  const tgz = readdirSync(out).find((f) => f.endsWith(".tgz"));
  expect([out, tgz !== undefined]).toEqual([out, true]);
  const abs = join(out, tgz!);
  expectNoNestedFileDeps(abs, work);
  return abs;
}

/**
 * 装配层与壳的 tarball：产品要装出来就得先有它们（core 的那份由调用方给）。
 * 顺序即依赖顺序，一层套一层。
 */
/** 各 workspace 包的发布版本。它们锁步发版，`bun pm pack` 写进 tarball 的就是这个数。 */
function workspaceVersion(name: string): string {
  const dir = readdirSync(join(ROOT, "packages")).find((d) => {
    const m = join(ROOT, "packages", d, "package.json");
    return existsSync(m) && (JSON.parse(readFileSync(m, "utf8")) as { name: string }).name === name;
  });
  expect([name, dir !== undefined]).toEqual([name, true]);
  return (JSON.parse(readFileSync(join(ROOT, "packages", dir!, "package.json"), "utf8")) as { version: string }).version;
}

/**
 * consumer 那一层的 `overrides`：把每个 workspace 包的版本号解析到它的真 tarball。
 *
 * **为什么 tarball 里烤版本号而不是 `file:` 路径**（2026-09-10）：烤路径时，一个 tarball 的
 * package.json 里会嵌着指向另一个 tarball 的绝对 `file:`。bun 对「**自己带 `file:` 依赖、又被
 * 两个依赖方够到**」的 tarball 解析是坏的——CI 的 macOS runner 上实测反复红，报
 * `@echo-agent/base@file:... failed to resolve`，而 `@echo-agent/core`(被三方引用但自己没依赖)
 * 与 `@echo-agent/tui`(自己带依赖但只被一方引用)从不出错。只有 base 两条同时成立。
 *
 * 烤版本号之后**全链一个嵌套 `file:` 都没有**，那个构造由构造消失；`file:` 只出现在 consumer
 * 这一层。附带好处是保真度更高：tarball 的依赖形状与真发布物**逐字一致**，不再是被改过的变体。
 */
function pinAll(tarballs: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(tarballs).map(([name, tgz]) => [name, `file:${tgz}`]));
}

/** tarball 里不许再出现 `file:` 依赖——上面那个坏构造的机器判据，写回去就当场红。 */
function expectNoNestedFileDeps(tgz: string, work: string): void {
  const shown = sh(["tar", "-xzOf", tgz, "package/package.json"], work);
  expect([tgz, shown.ok]).toEqual([tgz, true]);
  const deps = (JSON.parse(shown.out) as { dependencies?: Record<string, string> }).dependencies ?? {};
  expect([tgz, Object.entries(deps).filter(([, v]) => v.startsWith("file:"))]).toEqual([tgz, []]);
}

function packStack(work: string, coreTgz: string): Record<string, string> {
  const t: Record<string, string> = { "@echo-agent/core": coreTgz };
  // MCP 客户端只依赖 core（外加 MCP SDK），排在 base 之前：base 依赖它（设置里配了服务器才动态 import）
  t["@echo-agent/mcp"] = packWorkspace(work, "packages/mcp", t);
  // 生成式 UI 只依赖 core（外加 acorn 与 QuickJS），排在 base 与 tui 之前：observe 面板的界面预览
  // （有页面要时才动态 import）与终端壳都依赖它
  t["@echo-agent/genui"] = packWorkspace(work, "packages/genui", t);
  t["@echo-agent/base"] = packWorkspace(work, "packages/base", t);
  // 工具包只依赖 core 与 base，排在 base 之后；只有挂它的产品（coding）会真装到它，别的消费者多 pack 一个不碍事
  t["@echo-agent/tools"] = packWorkspace(work, "packages/tools", t);
  t["@echo-agent/tui"] = packWorkspace(work, "packages/tui", t);
  return t;
}

/**
 * **点名的消费者，逐个验一遍**。
 *
 * 它们平时靠 workspace 软链吃到 `@echo-agent/core` 的**源码**，于是「只用公开面」「产物够它用」
 * 两句话都没验过：软链下面 `exports` 写漏、`files` 漏文件、深 import 越界——一个都暴露不出来。
 *
 * 这里把那条软链换成**真 tarball**，其余一律不动（各自的 tsconfig、各自的单测），
 * 然后跑它**既有的**两道门。故意不另写 smoke：能 typecheck 说明 `src` 与 `.d.ts` 两条解析
 * 路径都在产物里，全套单测绿说明运行时也真跑得起来，比现编一个 hello-world 强。
 *
 * @param minFiles 该包 tracked 文件数的下限，防「拷了个空目录然后一切皆绿」。
 */
function isolatedConsumer(pkgRel: string, minFiles: number, extraDeps: readonly string[] = []): void {
  const { work, tarball, cleanup } = packCore();
  try {
    const dir = join(work, pkgRel.split("/").at(-1)!);
    expect(copyTracked(pkgRel, dir)).toBeGreaterThan(minFiles);

    // `workspace:*` 在没有 workspace 的地方解析不了——换成同等语义的 `file:` 指 tarball。
    // **改的是协议不是依赖**：依赖仍恰好是「`@echo-agent/core` + 显式登记的那几条」，这里当场断言住。
    //
    // `extraDeps` 是 2026-08-31 加的，只为 TUI 一家：它有一条真实的外部运行时依赖
    // （`@earendil-works/pi-tui`，终端渲染库）。**不是把判据放宽成「随便几条都行」**——
    // 要多一条就得在调用处写出来，写不出来就是红。判据仍然是「恰好等于」，只是等号右边由调用方声明。
    const pkgPath = join(dir, "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { dependencies: Record<string, string> };
    expect([pkgRel, Object.keys(pkg.dependencies).sort()]).toEqual([pkgRel, ["@echo-agent/core", ...extraDeps].sort()]);
    // 2026-09-09 拆包：链上每一环都换成真 tarball（core → base → tui → 产品）。
    // 只换 core 是不够的——base / tui 的 `workspace:*` 在这里同样解析不了。
    const stack = packStack(work, tarball);
    for (const [dep, spec] of Object.entries(pkg.dependencies)) {
      if (spec !== "workspace:*") continue;
      const tgz = dep === "@echo-agent/core" ? tarball : stack[dep];
      expect([pkgRel, dep, tgz !== undefined]).toEqual([pkgRel, dep, true]);
      pkg.dependencies[dep] = `file:${tgz!}`;
    }
    pkg.dependencies["@echo-agent/core"] = `file:${tarball}`;
    // tarball 里的传递依赖是版本号（真发布物的样子），这里把它们落到本地 tarball，理由见 `pinAll`
    (pkg as { overrides?: Record<string, string> }).overrides = pinAll(stack);
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));

    const install = sh(["bun", "install"], dir);
    expect([install.ok, install.out.slice(-400)]).toEqual([true, install.out.slice(-400)]);

    const tsc = sh(["bunx", "tsc", "--noEmit"], dir);
    expect([tsc.ok, tsc.out.slice(0, 800)]).toEqual([true, tsc.out.slice(0, 800)]);

    // 包自己的测试大多自己隔离 ECHO_HOME；兜底指到 work 下，漏了的那条也写不进开发机的 `~/.echo`
    const t = sh(["bun", "test", "test"], dir, { ECHO_HOME: join(work, "echo-home") });
    expect([t.ok, t.out.slice(-800)]).toEqual([true, t.out.slice(-800)]);
  } finally {
    cleanup();
  }
}

/**
 * examples 是第三个消费者。它们**不是 workspace 成员**——判据就是「装 tarball 能用」，
 * 进了 workspace 会被软链掉，那句话当场失效。所以这里的 `file:` 替换是它们**唯一**的装法。
 *
 * 两档判据，分开是因为**诚实**：需要模型凭据的样例在 CI 里跑不了，那就只验它 typecheck，
 * 不假装跑过；不需要凭据的样例**真的执行**并检查输出。
 *
 * @param runnable 不需要凭据、可以真跑的样例：额外执行 `bun index.ts` 并把 stdout 交给校验。
 */
function isolatedExample(name: string, runnable?: (stdout: string) => void): void {
  const { work, tarball, cleanup } = packCore();
  try {
    const dir = join(work, `example-${name}`);
    expect(copyTracked(`examples/${name}`, dir)).toBeGreaterThan(2);

    const pkgPath = join(dir, "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { dependencies: Record<string, string>; devDependencies?: Record<string, string> };
    // 样例只许依赖这一个包——多一条就说明「装一个包就能用」这句话是假的
    expect([name, Object.keys(pkg.dependencies)]).toEqual([name, ["@echo-agent/core"]]);
    // scripted 连 `@types/bun` 都不装、tsconfig 不点 `types`、**也不 skipLibCheck**（2026-09-09 拍板，review 2026-09-07 #80）：
    // 它是「包的类型面不靠 bun 的全局类型也能编译」的判据——skipLibCheck 会把 tarball 里 .d.ts 的错全压掉，判据就没牙了。
    // hello / extension 用到 `process` / `import.meta`，不做这条
    if (name === "scripted") {
      expect(Object.keys(pkg.devDependencies ?? {})).toEqual(["typescript"]);
      const tsconfig = JSON.parse(readFileSync(join(dir, "tsconfig.json"), "utf8")) as { compilerOptions?: { types?: unknown; skipLibCheck?: unknown } };
      expect([tsconfig.compilerOptions?.types, tsconfig.compilerOptions?.skipLibCheck]).toEqual([undefined, false]);
    }
    pkg.dependencies["@echo-agent/core"] = `file:${tarball}`;
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));

    const install = sh(["bun", "install"], dir);
    expect([install.ok, install.out.slice(-400)]).toEqual([true, install.out.slice(-400)]);

    // 样例的 tsconfig 是**普通用户会写的那种**（没有 `customConditions`），
    // 于是这里走的是 `types` 支的 `.d.ts`——顺带验了产物的类型面对外真能用。
    const tsc = sh(["bunx", "tsc", "--noEmit"], dir);
    expect([tsc.ok, tsc.out.slice(0, 800)]).toEqual([true, tsc.out.slice(0, 800)]);

    if (runnable !== undefined) {
      // 样例装了记忆：project 层落在 `$ECHO_HOME/projects/<哈希>/`。不隔离就写进开发机真的 `~/.echo`
      //（每跑一次 work 目录都换一个，哈希跟着换，攒下几百个目录）。放在 work 下，cleanup 一起删。
      const home = join(work, "echo-home");
      const r = sh(["bun", "index.ts"], dir, { ECHO_HOME: home });
      expect([r.ok, r.out.slice(-800)]).toEqual([true, r.out.slice(-800)]);
      runnable(r.out);
      // 写到了隔离的那个 home：没写到这里，就是写到了别处
      expect([name, existsSync(join(home, "projects"))]).toEqual([name, true]);
    }
  } finally {
    cleanup();
  }
}

describe("Distribution Gate：打包产物能被真实消费", () => {
  test(
    "Bun：装 tarball → 走 exports 表 import → 跑通一次模型调用 + 工具调用",
    () => {
      const { consumer, cleanup } = packAndInstall();
      try {
        // 消费脚本**只走公开 specifier**：根入口 + `/testing` 子路径。
        // 一旦 exports 表写错或产物漏文件，这里会直接 import 失败。
        writeFileSync(
          join(consumer, "run.ts"),
          [
            'import { mkdtempSync } from "node:fs";',
            'import { tmpdir } from "node:os";',
            'import { join } from "node:path";',
            'import { createEcho, createProvider, createProviderStreams, toolOk } from "@echo-agent/core";',
            'import { scriptedDialect, textTurn, toolTurn } from "@echo-agent/core/testing";',
            "",
            'process.env.ECHO_HOME = mkdtempSync(join(tmpdir(), "echo-dist-home-"));',
            "const echo = await createEcho({",
            '  provider: createProvider({ id: "s", auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } }, models: [{ id: "only", api: "fake" }], api: createProviderStreams(scriptedDialect([toolTurn("c1", "ping", {}), textTurn("done")])) }),',
            '  stateDir: mkdtempSync(join(tmpdir(), "echo-dist-state-")),',
            "  allowNetwork: false,",
            "  withoutMemory: true,",
            "  extensionDirs: [],",
            "  agent: {",
            "    tools: [{",
            '      kind: "model" as const,',
            '      name: "ping",',
            '      label: "ping",',
            '      description: "回一个 pong",',
            '      parameters: { type: "object" as const, properties: {} },',
            '      execute: async () => toolOk("pong"),',
            "    }],",
            "  },",
            "});",
            "await echo.start();",
            'const result = await echo.send("跑一次");',
            "const messages = echo.agent.state.messages;",
            "await echo.stop();",
            "console.log(JSON.stringify({",
            "  outcome: result.outcome.kind,",
            "  messages: messages.length,",
            '  sawTool: messages.some((m) => m.role === "toolResult"),',
            "}));",
          ].join("\n"),
        );

        const run = sh(["bun", "run", "run.ts"], consumer);
        expect(run.ok, `消费产物跑失败：\n${run.out}`).toBe(true);

        const line = run.out.split("\n").filter(Boolean).at(-1) ?? "{}";
        const got = JSON.parse(line) as { outcome: string; messages: number; sawTool: boolean };
        expect(got.outcome).toBe("completed");
        expect(got.messages).toBeGreaterThan(2); // user + assistant + tool_result 至少三条
        expect(got.sawTool).toBe(true); // 工具真的被执行了，不只是发出了 tool_use
      } finally {
        cleanup();
      }
    },
    120_000,
  );

  test(
    "产物里没有 node_modules，也没把 workspace 依赖打进去（零运行时依赖要在产物上成立）",
    () => {
      const { consumer, cleanup } = packAndInstall();
      try {
        const pkgDir = join(consumer, "node_modules", "@echo-agent", "core");
        const inner = readdirSync(pkgDir);
        expect(inner).not.toContain("node_modules");
        // `dependencies` 恒空这条，在装完的产物上再验一次——manifest 说空、装出来却带东西，
        // 那才是用户会踩到的形态
        const manifest = JSON.parse(
          Bun.spawnSync(["cat", join(pkgDir, "package.json")]).stdout.toString(),
        ) as Record<string, unknown>;
        expect(manifest["dependencies"] ?? {}).toEqual({});
        expect(manifest["optionalDependencies"] ?? {}).toEqual({});
        expect(manifest["peerDependencies"] ?? {}).toEqual({});
      } finally {
        cleanup();
      }
    },
    120_000,
  );

  test(
    "Node：装 tarball → 走 exports 表 import → 跑通一次模型调用 + 工具调用",
    () => {
      const { consumer, cleanup } = packAndInstall();
      try {
        // **与 Bun 那条同一份判据**，只换运行时。Node 走 `import`/`default` 支（dist 产物），
        // Bun 走 `bun` 支（源码）——两条路都得真能跑，否则「谁装谁能用」只对一半人成立。
        writeFileSync(
          join(consumer, "run.mjs"),
          [
            'import { mkdtempSync } from "node:fs";',
            'import { tmpdir } from "node:os";',
            'import { join } from "node:path";',
            'import { createEcho, createProvider, createProviderStreams, toolOk } from "@echo-agent/core";',
            'import { scriptedDialect, textTurn, toolTurn } from "@echo-agent/core/testing";',
            "",
            'process.env.ECHO_HOME = mkdtempSync(join(tmpdir(), "echo-dist-home-"));',
            "const echo = await createEcho({",
            '  provider: createProvider({ id: "s", auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } }, models: [{ id: "only", api: "fake" }], api: createProviderStreams(scriptedDialect([toolTurn("c1", "ping", {}), textTurn("done")])) }),',
            '  stateDir: mkdtempSync(join(tmpdir(), "echo-dist-state-")),',
            "  allowNetwork: false,",
            "  withoutMemory: true,",
            "  extensionDirs: [],",
            "  agent: {",
            "    tools: [{",
            '      kind: "model",',
            '      name: "ping",',
            '      label: "ping",',
            '      description: "回一个 pong",',
            '      parameters: { type: "object", properties: {} },',
            '      execute: async () => toolOk("pong"),',
            "    }],",
            "  },",
            "});",
            "await echo.start();",
            'const result = await echo.send("跑一次");',
            "const messages = echo.agent.state.messages;",
            "await echo.stop();",
            "console.log(JSON.stringify({",
            "  outcome: result.outcome.kind,",
            "  messages: messages.length,",
            '  sawTool: messages.some((m) => m.role === "toolResult"),',
            "}));",
          ].join("\n"),
        );

        const run = sh(["node", "run.mjs"], consumer);
        expect(run.ok, `Node 消费产物跑失败：\n${run.out}`).toBe(true);

        const line = run.out.split("\n").filter(Boolean).at(-1) ?? "{}";
        const got = JSON.parse(line) as { outcome: string; messages: number; sawTool: boolean };
        expect(got.outcome).toBe("completed");
        expect(got.messages).toBeGreaterThan(2);
        expect(got.sawTool).toBe(true);
      } finally {
        cleanup();
      }
    },
    180_000,
  );

  test(
    "Node：装 tarball → createEcho 完整装配 → send → echo.observations 读得回；stop 不等观测，进程写完才退，下一个进程离线读得到",
    () => {
      const { consumer, cleanup } = packAndInstall();
      try {
        // 观测改文档存储之后 createEcho 能在 Node 下起来（此前观测库走 bun:sqlite）；2026-09-14 观测挪进观测线程：
        // 线程入口要跟着 dist 产物走（observation-worker.js），进程要等它写完才退出、而 stop() 不等。
        writeFileSync(
          join(consumer, "echo.mjs"),
          [
            "import { mkdtempSync } from \"node:fs\";",
            "import { tmpdir } from \"node:os\";",
            "import { join } from \"node:path\";",
            "import { createEcho, createProvider, createProviderStreams } from \"@echo-agent/core\";",
            "import { scriptedDialect, textTurn } from \"@echo-agent/core/testing\";",
            "",
            "process.env.ECHO_HOME = mkdtempSync(join(tmpdir(), \"echo-dist-home-\"));",
            "const stateDir = process.argv[2];",
            "const echo = await createEcho({",
            "  provider: createProvider({ id: \"s\", auth: { apiKey: { resolve: async () => ({ apiKey: \"x\" }) } }, models: [{ id: \"only\", api: \"fake\" }], api: createProviderStreams(scriptedDialect([textTurn(\"hi\"), textTurn(\"again\")])) }),",
            "  stateDir,",
            "  allowNetwork: false,",
            "  withoutMemory: true,",
            "  extensionDirs: [],",
            "});",
            "await echo.start();",
            "const r = await echo.send(\"x\");",
            "const live = await echo.observations.getRun(r.runId);",
            "const last = await echo.send(\"y\");",
            "// 不 flush：stop 不等观测写完，进程要等观测线程写完才退",
            "await echo.stop();",
            "console.log(JSON.stringify({ outcome: r.outcome.kind, live: live.kind === \"found\" ? live.observation.status : live.kind, last: last.runId }));",
          ].join("\n"),
        );
        writeFileSync(
          join(consumer, "read.mjs"),
          [
            "import { openObservationReader } from \"@echo-agent/core\";",
            "const reader = await openObservationReader({ stateRoot: process.argv[2] });",
            "const found = await reader.getRun(process.argv[3]);",
            "await reader.close();",
            "console.log(JSON.stringify({ offline: found.kind === \"found\" ? found.observation.status : found.kind }));",
          ].join("\n"),
        );
        const stateDir = join(consumer, "state");

        const run = sh(["node", "echo.mjs", stateDir], consumer);
        expect(run.ok, `Node 下 createEcho 跑失败：\n${run.out}`).toBe(true);
        const line = JSON.parse(run.out.split("\n").filter(Boolean).at(-1) ?? "{}") as { outcome: string; live: string; last: string };
        // live 面读得回这个 run，而且已经封口（读之前 getRun 自己先 flush）
        expect({ outcome: line.outcome, live: line.live }).toEqual({ outcome: "completed", live: "completed" });

        // 最后一个 run 在 stop 之前才封口、没人等它：它出现在盘上，说明进程是等观测线程写完才退的
        const read = sh(["node", "read.mjs", stateDir, line.last], consumer);
        expect(read.ok, `离线读失败：\n${read.out}`).toBe(true);
        expect(JSON.parse(read.out.split("\n").filter(Boolean).at(-1) ?? "{}")).toEqual({ offline: "completed" });
      } finally {
        cleanup();
      }
    },
    180_000,
  );

  test(
    "Node：热部署——createEcho 发现子目录扩展，改了相对依赖之后 reloadExtensions() 拿到新代码、旧代先卸新代后装",
    () => {
      // 热部署的 Node 侧证据，走第三方能走的那条路（`createEcho()` + `Echo.reloadExtensions()`）：
      // Node 独有的两截——`fs.cp` 整棵复制成快照 + 经 realpath 的 `file:` URL import 拿到新模块、`./helper.mjs` 也是新的——
      // 都在装配层里。只在 Bun 上绿就只对一半人成立。
      const { consumer, cleanup } = packAndInstall();
      try {
        writeFileSync(
          join(consumer, "reload.mjs"),
          [
            'import { mkdtempSync } from "node:fs";',
            'import { mkdir, writeFile } from "node:fs/promises";',
            'import { tmpdir } from "node:os";',
            'import { join } from "node:path";',
            'import { createEcho, createProvider, createProviderStreams } from "@echo-agent/core";',
            'import { scriptedDialect } from "@echo-agent/core/testing";',
            'process.env.ECHO_HOME = mkdtempSync(join(tmpdir(), "echo-dist-home-"));',
            'const dir = join(process.cwd(), "extensions");',
            'await mkdir(join(dir, "pack"), { recursive: true });',
            "globalThis.applied = [];",
            "const entry = [",
            '  \'import { defineExtension } from "@echo-agent/core/extension";\',',
            '  \'import { VALUE } from "./helper.mjs";\',',
            '  \'export default defineExtension({ name: "pack", hostAbiVersion: 1, reload: "run", apply(ctx) {\',',
            '  \'  globalThis.applied.push(VALUE);\',',
            '  \'  void ctx.effect({ boundary: "turn", start: () => ({ value: VALUE, dispose: () => { globalThis.applied.push("dispose:" + VALUE); } }) });\',',
            "  '} });',",
            '].join("\\n");',
            'await writeFile(join(dir, "pack", "helper.mjs"), \'export const VALUE = "h1";\\n\');',
            'await writeFile(join(dir, "pack", "index.mjs"), entry);',
            "const echo = await createEcho({",
            '  provider: createProvider({ id: "s", auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } }, models: [{ id: "only", api: "fake" }], api: createProviderStreams(scriptedDialect([])) }),',
            '  stateDir: join(process.cwd(), "state"),',
            "  allowNetwork: false,",
            "  withoutMemory: true,",
            "  extensionDirs: [dir],",
            "});",
            "await echo.start();",
            // 只改相对依赖，入口文件不动：装配层整棵复制快照再 import，`./helper.mjs` 必须跟着是新的
            'await writeFile(join(dir, "pack", "helper.mjs"), \'export const VALUE = "h2";\\n\');',
            "const result = await echo.reloadExtensions();",
            "const applied = [...globalThis.applied];",
            "await echo.stop();",
            'console.log(JSON.stringify({ result: result.kind, changes: result.kind === "done" ? result.report.changes.map((c) => c.kind) : [], applied, diagnostics: echo.diagnostics.length }));',
          ].join("\n"),
        );

        const run = sh(["node", "reload.mjs"], consumer);
        expect(run.ok, `Node 热部署跑失败：\n${run.out}`).toBe(true);
        const line = run.out.split("\n").filter(Boolean).at(-1) ?? "{}";
        const got = JSON.parse(line) as { result: string; changes: string[]; applied: string[]; diagnostics: number };
        expect({ result: got.result, changes: got.changes, diagnostics: got.diagnostics }).toEqual({ result: "done", changes: ["replaced"], diagnostics: 0 });
        // 新模块拿到了新的 helper（h2），旧代先卸、新代后装
        expect(got.applied).toEqual(["h1", "dispose:h1", "h2"]);
      } finally {
        cleanup();
      }
    },
    180_000,
  );

  test(
    "exports 的每条 dist 支在装完之后都真实存在（含 .d.ts，不然 TS 用户拿到 any）",
    () => {
      // **仓内的静态检查守不到这一半**：仓库里只有源码（`bun` 支指源码），`dist/` 是 build
      // 产出、不在仓库，静态检查只能跳过。跳过的部分必须有人接着——就是这里：
      // build + pack + install 之后，逐条 dist 路径落地检查。
      // 少了这条，`./mcp` 之类子路径的 dist 写错了也没人管，直到 Node 用户 import 才炸。
      const { consumer, cleanup } = packAndInstall();
      try {
        const installed = join(consumer, "node_modules", "@echo-agent", "core");
        const { missing, checked } = distGaps(installed);
        expect(missing).toEqual([]);
        // 一条都没检到 = 判据自己失效了（比如 exports 结构变了），别静默通过。
        expect(checked).toBeGreaterThan(0);

        // 类型不只是「文件在」，还得真带出符号来。
        expect(readFileSync(join(installed, "dist", "index.d.ts"), "utf8")).toContain("createEcho");
      } finally {
        cleanup();
      }
    },
    180_000,
  );

  test(
    "Node：装 core + mcp 的 tarball → 走 exports 表 import mcp → 真 stdio 连一台 MCP 服务器、调一次工具、收摊",
    () => {
      // 0.14.0 的 mcp 只发了 TS 源码、exports 只有 `bun` 支，Node 装上 import 不了（2026-12-09）。
      // 这条是它的机器判据：dist 每条都在 + Node 真走一遍 stdio 连接，不只是 import 得到。
      const { consumer, cleanup } = packMcpAndInstall();
      try {
        const installed = join(consumer, "node_modules", "@echo-agent", "mcp");
        const { missing, checked } = distGaps(installed);
        expect(missing).toEqual([]);
        expect(checked).toBeGreaterThan(0);
        expect(readFileSync(join(installed, "dist", "index.d.ts"), "utf8")).toContain("createMcpPort");

        // 最小 stdio MCP 服务器：一行一条 JSON-RPC，只有一个 echo 工具
        writeFileSync(
          join(consumer, "server.mjs"),
          [
            'import { createInterface } from "node:readline";',
            'const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");',
            'createInterface({ input: process.stdin }).on("line", (line) => {',
            "  if (!line.trim()) return;",
            "  const m = JSON.parse(line);",
            "  if (m.id === undefined) return;",
            '  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "gate", version: "0.0.0" } } });',
            '  if (m.method === "tools/list") return send({ id: m.id, result: { tools: [{ name: "echo", description: "echo back", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } });',
            '  if (m.method === "tools/call") return send({ id: m.id, result: { content: [{ type: "text", text: `echo:${m.params.arguments.text}` }] } });',
            "  send({ id: m.id, result: {} });",
            "});",
          ].join("\n"),
        );
        writeFileSync(
          join(consumer, "run.mjs"),
          [
            'import { fileURLToPath } from "node:url";',
            'import { createMcpPort } from "@echo-agent/mcp";',
            "",
            "const tools = new Map();",
            "const reports = [];",
            "const host = { tools, onChanged: () => {}, report: (d) => void reports.push(d.code), deliver: () => {} };",
            'const port = createMcpPort({ gate: { command: process.execPath, args: [fileURLToPath(new URL("./server.mjs", import.meta.url))] } });',
            "port.attach(host);",
            "const outcomes = await port.connectAll();",
            'const tool = tools.get("mcp__gate__echo");',
            'const call = tool === undefined ? null : await tool.execute({ text: "hi" }, { runId: "r", turnId: "t", toolCallId: "c", workspace: "/", sessionId: null, iteration: 0 });',
            "await port.dispose();",
            "console.log(JSON.stringify({ outcomes, tools: [...tools.keys()], call, status: port.list().map((s) => s.status), reports }));",
          ].join("\n"),
        );

        // 进程能自己退出也是判据：dispose 没关掉 stdio 子进程，这里会挂到超时
        const run = sh(["node", "run.mjs"], consumer);
        expect(run.ok, `Node 下 mcp 跑失败：\n${run.out}`).toBe(true);

        const line = run.out.split("\n").filter(Boolean).at(-1) ?? "{}";
        expect(JSON.parse(line)).toEqual({
          outcomes: [{ ok: true, name: "gate", tools: 1 }],
          tools: ["mcp__gate__echo"],
          call: { content: "echo:hi", isError: false, metadata: null },
          status: ["disconnected"],
          reports: [],
        });
      } finally {
        cleanup();
      }
    },
    180_000,
  );
  // 两个消费者。判据同形，理由见下面 coding 那条。
  // examples 是第三个：它们不是 workspace 成员，走的路不同，本门不覆盖。
  //
  // **`旧 runner 包` 2026-08-31 删包**（拍板方案 ③：两个 CLI 并成一个，`echo-agent` 归 `echo-agent`）。
  // 它守着的那两件事一件没丢，都并进 tui 这一条：
  //   · **`echo-agent` 真的能装出来并 spawn**——`bin` 参数，装完在隔离目录里真执行一次；
  //   · **`@echo-agent/core/extension` 扩展面够不够用**——tui 是它第一个隔离消费者。
  // 归并落点不选 `@echo-agent/core`：core 的运行时依赖恒空是硬门，而交互式终端要 `pi-tui`。
  test(
    "tui 隔离消费：把 workspace 链接换成 tarball 之后，它的 typecheck 与全套单测仍绿",
    () => {
      // base、tools 与 tui 是它真实的依赖（启动器部件、文件 / shell / web 工具、终端壳），显式写出来——判据仍是「恰好等于」
      isolatedConsumer("packages/cli", 3, ["@echo-agent/base", "@echo-agent/genui", "@echo-agent/tools", "@echo-agent/tui"]);
    },
    300_000,
  );

  // **`echo-agent` 的分发门**（2026-08-31 review 三轮 P1）。
  //
  // 上一版把它挂在 `isolatedConsumer` 上，那是**假门**：那条路径 pack 的只有 core，
  // TUI 本身是 `copyTracked()` 拷进临时目录、然后直接 `bun bin/echo-agent.ts` 跑**源文件**。
  // 于是三件真正要证明的事一件都没证明——
  //   · `echo-agent` 的 tarball 里到底收没收 `bin/` 与它 import 到的 `src/`；
  //   · 装完之后有没有生成 `node_modules/.bin/echo-agent`（`bin` 字段写错就没有）；
  //   · 用户敲那个命令时走的入口能不能执行（shebang、可执行位、依赖解析）。
  // 拷目录跑源文件对这三件事全都恒绿。这一条走真路：
  // patch 依赖 → **pack `echo-agent` 自己** → 干净 consumer 装 tarball → 从**装出来的** `.bin` 执行。
  test(
    "echo-agent 分发：pack `echo-agent` → 干净项目安装 → 从 `node_modules/.bin` 真执行",
    () => {
      const { work, tarball: coreTgz, cleanup } = packCore();
      try {
        // ①② 链上每一环各出一个真 tarball（core → base → tui），再拷一份 `echo-agent`、把它的
        //    `workspace:*` 换成版本号、pack 它自己——不换的话，pack 出来的包装到别处会解析不了 `workspace:*`。
        const stack = packStack(work, coreTgz);
        const tuiTgz = packWorkspace(work, "packages/cli", stack, "echo-agent");
        // tarball 里必须有 bin——`files` 字段写漏时这里当场红，而不是等用户装完发现没这个命令
        const listed = sh(["tar", "-tzf", tuiTgz], work);
        expect(listed.out).toContain("bin/echo-agent.ts");

        // ③ 干净项目，只依赖这一个 tarball——**用户拿到的就是这个**
        const consumer = join(work, "cli-consumer");
        mkdirSync(consumer, { recursive: true });
        writeFileSync(
          join(consumer, "package.json"),
          JSON.stringify({ name: "echo-cli-consumer", private: true, dependencies: { "echo-agent": `file:${tuiTgz}` }, overrides: pinAll(stack) }),
        );
        const install = sh(["bun", "install"], consumer);
        expect([install.ok, install.out.slice(-400)]).toEqual([true, install.out.slice(-400)]);

        // ④ 装出来必须有这个命令
        const binPath = join(consumer, "node_modules", ".bin", "echo-agent");
        expect([binPath, existsSync(binPath)]).toEqual([binPath, true]);

        // ⑤ **从装出来的入口执行**，不是从源码目录。`--help` 是唯一不需要凭据也不起 Agent 的路径，
        //    它验的正是「这条命令能被执行」：shebang 找得到 bun、相对 import 一路解析到装进来的 core。
        const help = sh([binPath, "--help"], consumer);
        expect([help.ok, help.out.slice(0, 600)]).toEqual([true, help.out.slice(0, 600)]);
        expect(help.out).toContain("用法：echo-agent");
        expect(help.out).toContain("--provider");
      } finally {
        cleanup();
      }
    },
    300_000,
  );

  test(
    "tools 隔离消费：把 workspace 链接换成 tarball 之后，它的 typecheck 与全套单测仍绿",
    () => {
      // base 是它真实的依赖（read_file 读图片用 base 的图片加载），显式写出来——判据仍是「恰好等于」。
      // 它不依赖任何产品与壳：这条绿着，就是「工具不属于哪个产品」的机器判据
      isolatedConsumer("packages/tools", 5, ["@echo-agent/base"]);
    },
    300_000,
  );

  test(
    "genui 隔离消费：把 workspace 链接换成 tarball 之后，它的 typecheck 与全套单测仍绿",
    () => {
      // 外部运行时依赖恰好三条：acorn 与 acorn-jsx（编译器）、quickjs-emscripten（沙箱），显式写出来——判据仍是「恰好等于」
      isolatedConsumer("packages/genui", 5, ["acorn", "acorn-jsx", "quickjs-emscripten"]);
    },
    300_000,
  );

  test(
    "genui：tarball 依赖恰好是 core + acorn + QuickJS；Node 与 Bun 都能经 exports 编译界面块、在 QuickJS 沙箱里渲染并响应事件",
    () => {
      // 编译器与运行时要进浏览器和 React Native（docs/design/generative-ui.md §2），不碰 core（compiler.test.ts 的可移植性用例守）；
      // 根入口的 extension 依赖 core。Node 走 dist 支、Bun 走 src 支，两条都要真跑一次，不只是文件在。
      const { work, tarball: coreTgz, cleanup } = packCore();
      try {
        const core = { "@echo-agent/core": coreTgz };
        const all = { ...core, "@echo-agent/genui": packWorkspace(work, "packages/genui", core) };
        const consumer = join(work, "genui-consumer");
        mkdirSync(consumer, { recursive: true });
        writeFileSync(
          join(consumer, "package.json"),
          JSON.stringify({ name: "dist-gate-genui-consumer", private: true, type: "module", dependencies: pinAll(all), overrides: pinAll(all) }),
        );
        const installed = sh(["bun", "install"], consumer);
        expect([installed.ok, installed.out.slice(-400)]).toEqual([true, installed.out.slice(-400)]);

        const pkgDir = join(consumer, "node_modules", "@echo-agent", "genui");
        const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
        expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual(["@echo-agent/core", "acorn", "acorn-jsx", "quickjs-emscripten"]);
        const { missing, checked } = distGaps(pkgDir);
        expect(missing).toEqual([]);
        expect(checked).toBeGreaterThan(0);
        expect(readFileSync(join(pkgDir, "dist", "compiler", "index.d.ts"), "utf8")).toContain("compileBlock");
        expect(readFileSync(join(pkgDir, "dist", "runtime", "index.d.ts"), "utf8")).toContain("createBlockRuntime");
        expect(readFileSync(join(pkgDir, "dist", "web", "index.d.ts"), "utf8")).toContain("mountAnswer");
        expect(readFileSync(join(pkgDir, "dist", "index.d.ts"), "utf8")).toContain("genuiEntry");
        // 浏览器打包产物随包发出：observe 面板在 Node 下没法现场打包，靠的就是它
        expect(existsSync(join(pkgDir, "dist", "browser", "genui-web.js"))).toBe(true);

        writeFileSync(
          join(consumer, "run.mjs"),
          [
            'import { compileBlock, ECHO_BASE_CATALOG, stripUiBlocks } from "@echo-agent/genui/compiler";',
            'import { createBlockRuntime } from "@echo-agent/genui/runtime";',
            'import { createQuickJSEngine } from "@echo-agent/genui/quickjs";',
            'import { genuiEntry, genuiInstructions } from "@echo-agent/genui";',
            'import { loadGenuiBrowserAssets } from "@echo-agent/genui/assets";',
            "",
            "const source = [",
            "  'const [people, setPeople] = useState(2)',",
            "  '<Stack>',",
            "  '  <Slider label=\"People\" value={people} min={1} max={8} onChange={setPeople} />',",
            "  '  <Text>Flour {people * 125} g</Text>',",
            "  '</Stack>',",
            '].join("\\n");',
            'const block = compileBlock(source, { blockId: "1-0", final: true, catalog: ECHO_BASE_CATALOG });',
            "const engine = await createQuickJSEngine();",
            'const rt = createBlockRuntime({ engine, blockId: "1-0", catalog: ECHO_BASE_CATALOG, host: { send() {}, note() {} } });',
            "rt.update(block);",
            'const texts = () => [...rt.snapshot().nodes.values()].filter((n) => n.type === "#text").map((n) => n.props.value);',
            "const before = texts();",
            'const slider = [...rt.snapshot().nodes.values()].find((n) => n.type === "Slider");',
            'await rt.dispatch(slider.id, "onChange", [3]);',
            "const after = texts();",
            "rt.dispose();",
            'const rejected = compileBlock("<div>hi</div>", { blockId: "1-1", final: true, catalog: ECHO_BASE_CATALOG }).problems.map((p) => p.code);',
            'const stripped = stripUiBlocks("Hi.\\n\\n```ui\\n<Text>x</Text>\\n```\\n\\nBye.");',
            "console.log(JSON.stringify({",
            "  before, after, rejected,",
            '  stripped: !stripped.includes("```") && stripped.includes("Bye."),',
            '  prompt: genuiInstructions(ECHO_BASE_CATALOG).startsWith("# Generative UI"),',
            "  entry: genuiEntry().entryId,",
            "  assets: (() => { const a = loadGenuiBrowserAssets(); return /export\\s*\\{[^}]*\\bpreview\\b/.test(a.script) && a.wasm[1] === 0x61 && a.wasm[2] === 0x73 && a.wasm[3] === 0x6d; })(),",
            "}));",
          ].join("\n"),
        );
        for (const runtime of ["node", "bun"]) {
          const run = sh([runtime, "run.mjs"], consumer);
          expect(run.ok, `${runtime} 下 genui 跑失败：\n${run.out}`).toBe(true);
          const line = run.out.split("\n").filter(Boolean).at(-1) ?? "{}";
          expect([runtime, JSON.parse(line)]).toEqual([
            runtime,
            { before: ["Flour 250 g"], after: ["Flour 375 g"], rejected: ["html_tag"], stripped: true, prompt: true, entry: "echo:genui", assets: true },
          ]);
        }
      } finally {
        cleanup();
      }
    },
    300_000,
  );

  test(
    "mcp 隔离消费：把 workspace 链接换成 tarball 之后，它的 typecheck 与全套单测仍绿",
    () => {
      // MCP SDK 是它唯一的外部运行时依赖（钉死 2.4.0），显式写出来——判据仍是「恰好等于」。
      // 它不依赖 base、tools 与任何产品：这条绿着，就是「MCP 客户端谁都能单独装」的机器判据
      isolatedConsumer("packages/mcp", 5, ["@modelcontextprotocol/client"]);
    },
    300_000,
  );

  test(
    "coding 隔离消费：把 workspace 链接换成 tarball 之后，它的 typecheck 与全套单测仍绿",
    () => {
      // base、tools 与 tui 是它真实的依赖（启动器部件来自 base、文件 / shell / web 工具来自 tools、壳来自 tui，见 `packages/coding/src/cli.ts` 与 `agent.ts`），显式写出来——判据仍是「恰好等于」
      isolatedConsumer("packages/coding", 5, ["@echo-agent/base", "@echo-agent/tools", "@echo-agent/tui"]);
    },
    300_000,
  );

  // **`echo-coding` 的分发门**：与 `echo-agent` 那条同形——它依赖装配层与壳，于是装出来的包要经过
  // **多级**依赖（coding → tui / tools → base → mcp → core）才谈得上「用户拿到的能用」。
  // 拷目录跑源文件对这一条同样恒绿（workspace 软链会把多级依赖全抹平），所以照样走真路。
  test(
    "echo-coding 分发：pack `echo-coding` → 干净项目安装 → 从 `node_modules/.bin` 真执行",
    () => {
      const { work, tarball: coreTgz, cleanup } = packCore();
      try {
        // ① 链上每一环各出一个真 tarball（core → mcp → base → tools → tui），再 pack coding 自己。
        // **coding 不再依赖 `echo-agent`**（2026-09-09 拆包：产品之间平级），所以这里没有它。
        const stack = packStack(work, coreTgz);
        const codingTgz = packWorkspace(work, "packages/coding", stack, "echo-coding");
        // `files` 漏了 `bin` 就是发出去一个没有命令的包——在 tarball 上当场红
        const listed = sh(["tar", "-tzf", codingTgz], work);
        expect(listed.out).toContain("bin/echo-coding.ts");

        // ③ 干净项目，只依赖这一个 tarball——**用户拿到的就是这个**
        const consumer = join(work, "coding-consumer");
        mkdirSync(consumer, { recursive: true });
        writeFileSync(
          join(consumer, "package.json"),
          JSON.stringify({ name: "echo-coding-consumer", private: true, dependencies: { "@echo-agent/coding": `file:${codingTgz}` }, overrides: pinAll(stack) }),
        );
        const install = sh(["bun", "install"], consumer);
        expect([install.ok, install.out.slice(-400)]).toEqual([true, install.out.slice(-400)]);

        // ④ 装出来必须有这个命令
        const binPath = join(consumer, "node_modules", ".bin", "echo-coding");
        expect([binPath, existsSync(binPath)]).toEqual([binPath, true]);

        // ⑤ **从装出来的入口执行**。`--help` 打的必须是**本产品**的用法：名字走的是 `Product`，
        //    所以这一步顺带证明 `@echo-agent/base` 的 `mainFor()` 在装出来的包上真被复用了（三级依赖都解析到了）。
        const help = sh([binPath, "--help"], consumer);
        expect([help.ok, help.out.slice(0, 600)]).toEqual([true, help.out.slice(0, 600)]);
        expect(help.out).toContain("用法：echo-coding");
        expect(help.out).toContain("--provider");
      } finally {
        cleanup();
      }
    },
    300_000,
  );
  test(
    "examples/scripted：装 tarball → typecheck → **真的跑一遍**并检查输出",
    () => {
      isolatedExample("scripted", (out) => {
        const line = out.split("\n").filter(Boolean).at(-1) ?? "{}";
        const got = JSON.parse(line) as { outcome: string; toolOutput: string; toolErrored: boolean };
        expect(got.outcome).toBe("completed");
        // **判据落在工具真正返回的内容上**。第一版只数「有没有一条 toolResult」，
        // 于是把样例的工具整个摘掉它照样绿——工具不存在时循环也会回一条 toolResult
        // （内容是「没这个工具」）。摘工具能红，这条判据才算数。
        expect(got.toolErrored, "工具报错了（多半是压根没注册上）").toBe(false);
        expect(got.toolOutput, "工具没把 2026 返回回来").toContain("2026");
      });
    },
    300_000,
  );

  test(
    "examples/extension：装 tarball → typecheck → **真的跑一遍**，证明扩展自动发现在装出来的包上也成立",
    () => {
      isolatedExample("extension", (out) => {
        const line = out.split("\n").filter(Boolean).at(-1) ?? "{}";
        const got = JSON.parse(line) as {
          extensions: string[];
          tools: string[];
          outcome: string;
          toolOutput: string;
          toolErrored: boolean;
        };
        // ① 内建的 `echo:*` 在前、扫到的 `extensions/current-year.ts` 在后——
        //    这就是「内部 extension 先、外部 extension 后」那条顺序在**装出来的包上**的样子。
        //    内建也走 extension 机制（生命周期 owner），所以它们出现在清单里不是噪音，是契约。
        //    `echo:agent`（provide `AgentRuntime`）2026-08-31 起也在这份清单里：**清单就是 Host
        //    实际挂上的那一份**，它挂了却不报，清单与真相就分了家（review 二轮 P1）。
        //    `echo:compaction`（缺省压缩阶梯 + transcript_read）2026-09-02 起同理。
        expect(got.extensions).toEqual([
          "echo:agent",
          "echo:tasks",
          "echo:skills",
          "echo:memory",
          "echo:scheduler",
          "echo:tool-search",
          // `echo:tool-output`（2026-11-02）恒在：大工具结果外存之后的读回工具
          "echo:tool-output",
          // 没有 `echo:ask`：样例没给 `questions` 策略 = 没人能答，那件工具不装（2026-09-09）
          "echo:subagent",
          // `echo:reload`（2026-09-14）：`createEcho()` 有扩展目录可扫就给模型 `extension_reload`
          "echo:reload",
          "echo:compaction",
          // 没有 `echo:sessions`：挂不挂会话面是**容器的开关**（`CreateEchoOptions.sessions`），
          // 这个样例没要，所以一件都不多。
          "current-year",
        ]);
        // ② 工具**进了模型看得见的那一面**（样例一个工具都没显式传，全靠扩展）
        expect(got.tools).toContain("current_year");
        // ③ **真被行使**：不看条数看内容——工具不存在时也会回一条 toolResult（内容是「没这个工具」）。
        //    这条同时是 `@echo-agent/core/extension` 这条公共面真的能用的证明：装出来的包里若没有它，
        //    扩展文件在 typecheck 那一步就红了。
        expect(got.outcome).toBe("completed");
        expect(got.toolErrored, "工具报错了（多半是压根没注册上）").toBe(false);
        expect(got.toolOutput, "工具没把 2026 返回回来").toContain("2026");
      });
    },
    300_000,
  );

  test(
    "examples/hello：装 tarball → typecheck（需要凭据，**不假装跑过**）",
    () => {
      isolatedExample("hello");
    },
    300_000,
  );
  test(
    "LICENSE 随发布包走：tarball 里有，且与仓库根那份字节一致；声明了 license 的包目录里也有同一份",
    () => {
      // 2026-08-25 review：`license: "MIT"` 只是 SPDX 元数据，仓库根的 LICENSE **不会**自动进
      // workspace 子包——实跑 `npm pack --dry-run` 两个包都没带 LICENSE，core README 里
      // 「见仓库根 LICENSE」到了安装包里也不可达。这里从产物上断言，防以后再掉。
      const rootLicense = readFileSync(join(ROOT, "LICENSE"), "utf8");
      expect(rootLicense, "根 LICENSE 不是 MIT 正文").toContain("MIT License");

      // ① 每个声明了 license 的包目录里必须有同一份（不然 pack 出来的就没有）
      for (const name of readdirSync(join(ROOT, "packages"))) {
        const manifest = join(ROOT, "packages", name, "package.json");
        if (!existsSync(manifest)) continue;
        const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { license?: string };
        if (pkg.license === undefined) continue;
        const copy = join(ROOT, "packages", name, "LICENSE");
        expect(existsSync(copy), `packages/${name} 声明了 license 却没有 LICENSE 文件`).toBe(true);
        expect(readFileSync(copy, "utf8") === rootLicense, `packages/${name}/LICENSE 与根不一致`).toBe(true);
      }

      // ② 真 pack 真装：装出来的 @echo-agent/core 里有它
      const { consumer, cleanup } = packAndInstall();
      try {
        const installed = join(consumer, "node_modules", "@echo-agent", "core", "LICENSE");
        expect(existsSync(installed), "tarball 里没有 LICENSE").toBe(true);
        expect(readFileSync(installed, "utf8") === rootLicense, "tarball 里的 LICENSE 与根不一致").toBe(true);
      } finally {
        cleanup();
      }
    },
    180_000,
  );
});
