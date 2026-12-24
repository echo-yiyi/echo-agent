import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needsReviewAnyway } from "../src/permission/review-anyway.ts";

// 免判名单只看工具名；这里验「名字在名单上、看了参数仍要判」的那几步：写进会被当代码执行的地方、把新会话开到工作区外面。

let base: string;
let ws: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "echo-review-"));
  ws = join(base, "ws");
  await mkdir(join(ws, ".git", "hooks"), { recursive: true });
  await mkdir(join(ws, "src"));
  await mkdir(join(base, "other"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const write = (path: unknown, readOnly = false, extensionDirs = [join(ws, "extensions")]) =>
  needsReviewAnyway({ toolName: "write_file", params: { path, content: "x" }, readOnly, workspace: ws, extensionDirs });

test("写进扩展目录、.git 的要判——还不存在的文件、绕着写的路径、经软链的都一样；普通文件与只读工具不判", async () => {
  await mkdir(join(ws, "extensions"));
  await symlink(join(ws, "extensions"), join(ws, "src", "ext-link"));
  await symlink(join(ws, ".git"), join(ws, "src", "git-link"));
  await symlink("../.git/hooks/post-merge", join(ws, "src", "to-new-hook")); // 指的文件还不存在
  for (const p of [
    "extensions/new-tool.ts",
    "extensions/pack/index.ts",
    "src/../extensions/x.ts",
    join(ws, "extensions", "x.ts"),
    "src/ext-link/x.ts",
    ".git/hooks/pre-commit",
    ".git/config",
    "src/git-link/hooks/pre-commit",
    "src/to-new-hook",
    "vendor/lib/.git/config",
  ]) {
    expect([p, await write(p)]).toEqual([p, true]);
  }
  for (const p of ["src/a.ts", "notes/extensions/a.ts", "extensions.md", ".github/workflows/ci.yml", ".gitignore", "src/deep/new/file.ts"]) {
    expect([p, await write(p)]).toEqual([p, false]);
  }
  expect(await write("extensions/x.ts", true)).toBe(false); // 读不算
  expect(await write("extensions/x.ts", false, [])).toBe(false); // 这次没有扩展目录（工作区不受信）：不会被装
  expect(await write(undefined)).toBe(false); // 没有 path 参数的工具
});

test("扩展目录还不存在时照样认得出；不分大小写的盘上换个大小写也一样", async () => {
  expect(await write("extensions/first.ts")).toBe(true);
  expect(await write(".GIT/hooks/pre-commit")).toBe(true);
});

test("session_create：工作目录在自己工作区里（或没给）不判；在外面、经软链出去的要判", async () => {
  await symlink(join(base, "other"), join(ws, "out"));
  await writeFile(join(ws, "a.txt"), "x");
  const create = (workspace?: unknown) =>
    needsReviewAnyway({ toolName: "session_create", params: { message: "m", ...(workspace === undefined ? {} : { workspace }) }, readOnly: false, workspace: ws, extensionDirs: [] });
  for (const w of [undefined, ws, join(ws, "src"), "src"]) expect([w, await create(w)]).toEqual([w, false]);
  for (const w of [base, join(base, "other"), "/", "..", join(ws, "out"), `${ws}-sibling`]) expect([w, await create(w)]).toEqual([w, true]);
});
