// schedule 模块的契约门。
//
// 锁的不变量:
//   ① cron 子集语义(含日/星期双约束 OR、*/N、区间、步长、0/7 都是周日)
//   ② 创建闸:cron 非法/周期过短/时刻已过/超上限/撞 id 都在创建时拒
//   ③ tick:到期投递(source "schedule" + ref id)、同分钟防重、一次性触发即删、
//      单条坏不杀 tick、变更落盘(schedules.json)
//   ④ 重启接续:同一 dir 建新 harness → 窗口内补跑、超窗对齐不追欠账、
//      过期一次性删除留痕、坏档逐条丢弃不拖垮启动
//   ⑤ deliver 按 (source, ref) 去重(inbox 防积压)
//   ⑥ Agent 接线:三工具注册、schedule_create → tick → inbox → consumeInbox 跑一轮
//   ⑦ FileDir:原子写、递归 list、ENOENT 语义(tmp 目录,不碰 ~/.echo)
//
// 全部零真实等待:tick(now)/start(now) 手动喂时刻,不开 interval(开了立刻 stop)。

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "../src/agent.ts";
import { mountBuiltinTools } from "../src/extension/builtin.ts";
import type { AgentMessage } from "../src/messages.ts";
import { environmentMessage } from "../src/messages.ts";
import { FAKE_MODEL, scriptedStreamFn, textTurn, toolTurn } from "../src/testing.ts";
import type { Diagnostic } from "../src/errors.ts";
import type { ScheduleDeps } from "../src/schedule/harness.ts";
import { InMemoryDir } from "../src/storage/in-memory-dir.ts";
import { FileDir } from "../src/storage/file-dir.ts";
import type { StorageDir } from "../src/storage/types.ts";
import { cronMatches, nextMatchAfter, processTimeZone, validateCron } from "../src/schedule/cron.ts";
import type { ScheduleFact } from "../src/schedule/observe.ts";
import type { Decision } from "../src/observability/decision.ts";

/** 跳过欠账的决定（`schedule.fire` 的跳过 · missed）。 */
function missedOf(facts: readonly ScheduleFact[]): Decision[] {
  return facts.flatMap((f) => (f.kind === "decision" && f.decision.point.id === "schedule.fire" && f.decision.outcome === "skip" ? [f.decision] : []));
}
import {
  createAgentSchedule, addSchedule, cancelSchedule, listSchedules, tickSchedule,
  startSchedule, stopSchedule, disposeSchedule, SCHEDULE_FILE, type AgentSchedule,
} from "../src/schedule/harness.ts";
import type { Schedule } from "../src/schedule/types.ts";
import { inProcessSchedule } from "../src/schedule/backend.ts";
import { localIso, makeScheduleTools } from "../src/schedule/tools.ts";
import { FakeClock } from "../src/schedule/clock.ts";

const T0 = Date.parse("2026-08-05T09:00:00"); // 本地时区周三 09:00

function fakeHost() {
  const delivered: AgentMessage[] = [];
  const reports: Diagnostic[] = [];
  const host: ScheduleDeps = {
    deliver: (m) => void delivered.push(m),
    report: (d) => reports.push(d),
  };
  return { host, delivered, reports };
}

function harness(dir: StorageDir = new InMemoryDir()) {
  const { host, delivered, reports } = fakeHost();
  const h = createAgentSchedule(dir);
  Object.assign(h, host);
  return { h, dir, delivered, reports };
}

function sched(partial: Partial<Schedule> & { kind: Schedule["kind"] }, id = "j1"): Schedule {
  return { id, prompt: "做点事", createdAt: T0, ...(partial.kind === "cron" ? { timeZone: processTimeZone() } : {}), ...partial } as Schedule;
}

/* ───────────────────────── ① cron ───────────────────────── */

describe("cron 子集", () => {
  test("匹配语义", () => {
    const at = (s: string) => new Date(Date.parse(s));
    expect(cronMatches("* * * * *", at("2026-08-05T09:03:00"))).toBe(true);
    expect(cronMatches("0 9 * * *", at("2026-08-05T09:00:00"))).toBe(true);
    expect(cronMatches("0 9 * * *", at("2026-08-05T10:00:00"))).toBe(false);
    expect(cronMatches("*/15 * * * *", at("2026-08-05T09:30:00"))).toBe(true);
    expect(cronMatches("*/15 * * * *", at("2026-08-05T09:20:00"))).toBe(false);
    expect(cronMatches("0 9 * * 1-5", at("2026-08-05T09:00:00"))).toBe(true); // 周三
    expect(cronMatches("0 9 * * 0", at("2026-08-09T09:00:00"))).toBe(true); // 周日
    expect(cronMatches("0 9 * * 7", at("2026-08-09T09:00:00"))).toBe(true); // 7 也是周日
    // 日/星期双约束 = OR:8 月 1 日是周六;规则「1 号 或 周三」→ 1 号(周六)也该触发
    expect(cronMatches("0 9 1 * 3", at("2026-08-01T09:00:00"))).toBe(true);
    expect(cronMatches("0 9 1 * 3", at("2026-08-05T09:00:00"))).toBe(true); // 周三(5 号)也触发
    expect(cronMatches("0 9 1 * 3", at("2026-08-04T09:00:00"))).toBe(false); // 4 号周二,都不占
    // `*/N` 的起点是字段下界(标准 cron):日、月从 1 起,不是 0(review 2026-09-07)
    expect(cronMatches("0 0 */2 * *", at("2026-08-01T00:00:00"))).toBe(true);
    expect(cronMatches("0 0 */2 * *", at("2026-08-02T00:00:00"))).toBe(false);
    expect(cronMatches("0 0 */2 * *", at("2026-08-03T00:00:00"))).toBe(true);
    expect(cronMatches("0 0 1 */3 *", at("2026-01-01T00:00:00"))).toBe(true);
    expect(cronMatches("0 0 1 */3 *", at("2026-03-01T00:00:00"))).toBe(false);
    expect(cronMatches("0 0 1 */3 *", at("2026-04-01T00:00:00"))).toBe(true);
    expect(cronMatches("0 0 1/2 * *", at("2026-08-31T00:00:00"))).toBe(true); // 裸 N/S 的上界是字段上界
  });

  test("nextMatchAfter 按字段跳的结果与逐分钟扫描一致;永不命中的表达式返回 null", () => {
    const bruteNext = (expr: string, after: number, days: number): number | null => {
      const start = Math.floor(after / 60_000) * 60_000 + 60_000;
      for (let t = start; t <= start + days * 86_400_000; t += 60_000) if (cronMatches(expr, new Date(t))) return t;
      return null;
    };
    const exprs = ["* * * * *", "0 9 * * *", "*/15 * * * *", "0 9 * * 1-5", "0 9 1 * 3", "0 0 */2 * *", "30 23 31 * *", "5,35 */6 * 1-3,8 0"];
    const afters = ["2026-08-05T09:00:00", "2026-08-05T09:00:30", "2026-08-31T23:59:59", "2026-12-31T23:30:00"].map((s) => Date.parse(s));
    for (const expr of exprs) {
      for (const after of afters) {
        const fast = nextMatchAfter(expr, after);
        const brute = bruteNext(expr, after, 60);
        // 扫描窗内没有:只能断言跳出来的结果也在窗外
        if (brute === null) expect([expr, after, fast === null || fast > after + 60 * 86_400_000]).toEqual([expr, after, true]);
        else expect([expr, after, fast]).toEqual([expr, after, brute]);
      }
    }
    expect(nextMatchAfter("0 0 29 2 *", Date.parse("2026-08-05T09:00:00"))).toBe(Date.parse("2028-02-29T00:00:00"));
    expect(nextMatchAfter("0 0 30 2 *", Date.parse("2026-08-05T09:00:00"))).toBeNull();
  });

  test("夏令时(America/New_York,cronie 语义):固定时刻在回拨的那一小时只触发一次、拨快跳过的补在间隙之后第一刻;通配时刻照真实时间走", async () => {
    // 换时区要单独一个进程(fixtures/cron-dst.ts 头注);`bun test` 自己缺省 UTC,没有夏令时
    const child = Bun.spawn(["bun", "test", join(import.meta.dir, "fixtures/cron-dst.ts")], {
      env: { ...process.env, TZ: "America/New_York" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, out + err).toBe(0);
    expect(out + err).toContain(" 6 pass");
  }, 60_000);

  test("校验:坏表达式给模型看得懂的拒因（模型面，英文）", () => {
    expect(validateCron("0 9 * * *")).toBeNull();
    expect(validateCron("0 9 * *")).toContain("five fields");
    expect(validateCron("60 * * * *")).toContain("out of range");
    expect(validateCron("* * * * 8")).toContain("out of range");
    expect(validateCron("*/0 * * * *")).toContain("step");
    expect(validateCron("5-2 * * * *")).toContain("starts after it ends");
  });
});

/* ───────────────────────── ② 创建闸 ───────────────────────── */

describe("创建闸", () => {
  test("坏任务创建时拒:非法 cron / 周期过短 / 时刻已过 / 撞 id / 超上限", async () => {
    const { h } = harness();
    await expect(addSchedule(h, sched({ kind: "cron", cron: "bad" } as never))).rejects.toThrow("five fields");
    await expect(addSchedule(h, sched({ kind: "every", everyMs: 5000 } as never))).rejects.toThrow("at least");
    // 非有限数绕闸（review 2026-09-07）：`x < min` 对 NaN 为 false 会放过去；Infinity 过了闸落盘成 null，重启后每一拍都到期
    await expect(addSchedule(h, sched({ kind: "every", everyMs: Number.NaN } as never, "nan"))).rejects.toThrow("at least");
    await expect(addSchedule(h, sched({ kind: "every", everyMs: Number.POSITIVE_INFINITY } as never, "inf"))).rejects.toThrow("at least");
    await expect(addSchedule(h, sched({ kind: "at", at: Date.now() - 600_000 } as never))).rejects.toThrow("already in the past");
    await addSchedule(h, sched({ kind: "every", everyMs: 60_000 } as never, "dup"));
    await expect(addSchedule(h, sched({ kind: "every", everyMs: 60_000 } as never, "dup"))).rejects.toThrow("already exists");

    const small = createAgentSchedule(new InMemoryDir(), { maxSchedules: 1 });
    Object.assign(small, fakeHost().host);
    await addSchedule(small, sched({ kind: "every", everyMs: 60_000 } as never, "a"));
    await expect(addSchedule(small, sched({ kind: "every", everyMs: 60_000 } as never, "b"))).rejects.toThrow("limit reached");
  });
});

/* ───────────────────────── ③ tick ───────────────────────── */

describe("tick", () => {
  test("every:到期投递(带 source/ref),未到期不投;触发后按 lastFiredAt 推进", async () => {
    const { h, delivered } = harness();
    await addSchedule(h, sched({ kind: "every", everyMs: 60_000 } as never));
    await tickSchedule(h, T0 + 30_000);
    expect(delivered.length).toBe(0);
    await tickSchedule(h, T0 + 61_000);
    expect(delivered.length).toBe(1);
    const m = delivered[0] as { role: string; source: string; ref?: string };
    expect(m.role).toBe("environment");
    expect(m.source).toBe("schedule");
    expect(m.ref).toBe("j1");
    await tickSchedule(h, T0 + 90_000); // 距上次仅 29s,不到下个周期
    expect(delivered.length).toBe(1);
  });

  test("投递期间被取消的条目不复活：await 回来后按当前表簿记，不按快照（review 2026-09-07）", async () => {
    const { h, dir, delivered } = harness();
    await addSchedule(h, sched({ kind: "every", everyMs: 60_000 } as never));
    Object.assign(h, {
      deliver: async (m: AgentMessage) => {
        delivered.push(m);
        await cancelSchedule(h, "j1"); // schedule_cancel 在投递还没返回时到达
      },
    });
    await tickSchedule(h, T0 + 61_000);
    expect(delivered.length).toBe(1); // 投递确实发生了
    // 此前簿记按 tick 开始时的快照 set 回去：取消的那条复活、还被写回盘上
    expect((await listSchedules(h)).map((e) => e.schedule.id)).toEqual([]);
    expect((await dir.read(SCHEDULE_FILE)) ?? "").not.toContain("j1");
  });

  test("at:一次性触发即删且落盘;cron:同分钟不重复", async () => {
    const { h, dir, delivered } = harness();
    await addSchedule(h, sched({ kind: "at", at: T0 + 5_000 } as never, "once"), T0);
    await addSchedule(h, sched({ kind: "cron", cron: "* * * * *" } as never, "everymin"));
    await tickSchedule(h, T0 + 6_000);
    expect(delivered.map((m) => (m as { ref?: string }).ref).sort()).toEqual(["everymin", "once"]);
    await tickSchedule(h, T0 + 20_000); // 同一分钟:cron 不重复;once 已删
    expect(delivered.length).toBe(2);
    expect((await listSchedules(h)).map((e) => e.schedule.id)).toEqual(["everymin"]);
    expect(await dir.read(SCHEDULE_FILE)).not.toContain("once"); // 删除已落盘
    await tickSchedule(h, T0 + 65_000); // 下一分钟:cron 再触发
    expect(delivered.length).toBe(3);
  });

  test("一次性任务投递后落盘失败:不再投第二次,之后每拍只重试落盘;写成之后才从表里删", async () => {
    // 2026-11-13:此前「下次 tick 再投一次并重试落盘」——那条提醒被消费之后去重键没了,落盘持续失败期间每拍都重新响一次、
    // 每次多跑一轮模型。现在投过就在内存里记上,不再到期;重启时盘上那份还在,照常再提醒一次(至少一次)
    const inner = new InMemoryDir();
    let diskDown = false;
    const dir: StorageDir = {
      read: (p) => inner.read(p),
      write: (p, c) => (diskDown ? Promise.reject(new Error("EIO write")) : inner.write(p, c)),
      remove: (p) => inner.remove(p),
      list: (p) => inner.list(p),
    };
    const { h, delivered } = harness(dir);
    await addSchedule(h, sched({ kind: "at", at: T0 + 5_000 } as never, "once"), T0);
    diskDown = true;
    await expect(tickSchedule(h, T0 + 6_000)).rejects.toThrow("EIO write");
    await expect(tickSchedule(h, T0 + 7_000)).rejects.toThrow("EIO write"); // 只重试写盘
    await expect(tickSchedule(h, T0 + 8_000)).rejects.toThrow("EIO write");
    expect(delivered.length).toBe(1);
    expect((await listSchedules(h)).map((e) => e.schedule.id)).toEqual([]); // 投过的不再列出
    expect(await inner.read(SCHEDULE_FILE)).toContain("once"); // 盘上还在：没写成
    diskDown = false;
    await tickSchedule(h, T0 + 9_000);
    expect(delivered.length).toBe(1);
    expect(await inner.read(SCHEDULE_FILE)).not.toContain("once");
  });

  test("登记表第一次读盘失败:不把它当成已加载的空表——下次重读,盘上原有的任务还在,新加一条不会把它们盖掉", async () => {
    // 此前读盘之前就置 loaded = true:读失败后表是「已加载、空的」,下一次 addSchedule 只写新这一条,盘上原有的全丢
    const inner = new InMemoryDir();
    const seed = harness(inner);
    await addSchedule(seed.h, sched({ kind: "every", everyMs: 60_000 } as never, "old"), T0);
    let readDown = true;
    const dir: StorageDir = {
      read: (p) => (readDown ? Promise.reject(new Error("EIO read")) : inner.read(p)),
      write: (p, c) => inner.write(p, c),
      remove: (p) => inner.remove(p),
      list: (p) => inner.list(p),
    };
    const { h } = harness(dir);
    await expect(listSchedules(h)).rejects.toThrow("EIO read");
    readDown = false;
    await addSchedule(h, sched({ kind: "every", everyMs: 60_000 } as never, "new"), T0);
    expect((await listSchedules(h)).map((e) => e.schedule.id).sort()).toEqual(["new", "old"]);
    const onDisk = await inner.read(SCHEDULE_FILE);
    expect(onDisk).toContain("old");
    expect(onDisk).toContain("new");
  });

  test("单条坏不杀 tick:前一条投递炸了,后一条照常", async () => {
    const dir = new InMemoryDir();
    const delivered: AgentMessage[] = [];
    const reports: Diagnostic[] = [];
    const host: ScheduleDeps = {
      deliver: (m) => {
        if ((m as { ref?: string }).ref === "boom") throw new Error("投递炸了");
        delivered.push(m);
      },
      report: (d) => reports.push(d),
    };
    const h = createAgentSchedule(dir);
    Object.assign(h, host);
    await addSchedule(h, sched({ kind: "every", everyMs: 60_000 } as never, "boom"));
    await addSchedule(h, sched({ kind: "every", everyMs: 60_000 } as never, "fine"));
    await tickSchedule(h, T0 + 61_000);
    expect(delivered.map((m) => (m as { ref?: string }).ref)).toEqual(["fine"]);
    expect(reports.some((r) => r.code === "schedule_fire_failed")).toBe(true);
  });

  test("cron 投递失败撑过匹配的那一分钟:恢复后接着投、只投一次,游标记应发生时刻", async () => {
    // 此前 cron 每拍只问「现在是不是 09:00 这一分钟」:09:00 整分钟都投不进去,09:01 起就不再尝试,今天这次静默丢失
    const { h, delivered } = harness();
    let accepting = false;
    Object.assign(h, {
      deliver: (m: AgentMessage) => {
        if (!accepting) throw new Error("inbox 拒收:stopping");
        delivered.push(m);
      },
    });
    const at = (s: string) => Date.parse(`2026-08-05T${s}`);
    await addSchedule(h, sched({ kind: "cron", cron: "0 9 * * *", createdAt: at("08:00:00") } as never, "daily"), at("08:00:00"));
    await tickSchedule(h, at("09:00:10"));
    await tickSchedule(h, at("09:00:50"));
    expect(delivered.length).toBe(0);
    accepting = true;
    await tickSchedule(h, at("09:01:30"));
    expect(delivered.length).toBe(1);
    expect((await listSchedules(h))[0]!.lastFiredAt).toBe(at("09:00:00"));
    await tickSchedule(h, at("09:02:00"));
    expect(delivered.length).toBe(1);
  });

  test("cron 欠着的那次超过宽限仍投不进去:不投、游标跳到 now、记 schedule.fire 跳过 · missed(tick),下一次照常", async () => {
    const { h, delivered } = harness();
    const facts: ScheduleFact[] = [];
    let accepting = false;
    Object.assign(h, {
      deliver: (m: AgentMessage) => {
        if (!accepting) throw new Error("inbox 拒收:stopping");
        delivered.push(m);
      },
      observe: { offer: (f: ScheduleFact) => void facts.push(f) },
    });
    const at = (s: string) => Date.parse(`2026-08-05T${s}`);
    await addSchedule(h, sched({ kind: "cron", cron: "0 9 * * *", createdAt: at("08:00:00") } as never, "daily"), at("08:00:00"));
    await tickSchedule(h, at("10:59:30")); // 距 09:00 不到 2h:还欠着,继续试
    expect(missedOf(facts)).toEqual([]);
    accepting = true;
    await tickSchedule(h, at("11:00:30")); // 超宽限:恢复了也不补这一次
    expect(delivered.length).toBe(0);
    expect(missedOf(facts)).toMatchObject([{ outcome: "skip", reason: "missed", attrs: { scheduleId: "daily", scheduleKind: "cron", via: "tick" } }]);
    expect((await listSchedules(h))[0]!.lastFiredAt).toBe(at("11:00:30"));
    await tickSchedule(h, Date.parse("2026-08-06T09:00:05"));
    expect(delivered.length).toBe(1);
  });

  test("没有 deliver 就 tick = 装配错误,fail-loud（到期了没人收）", async () => {
    const h = createAgentSchedule(new InMemoryDir());
    await expect(tickSchedule(h)).rejects.toThrow("没有 deliver");
  });
});

/* ───────────────────────── ④ 重启接续 ───────────────────────── */

describe("重启接续(同一 dir 建新 harness)", () => {
  test("every 超窗不追欠账(对齐下次);窗口内交给首次 tick 补", async () => {
    const dir = new InMemoryDir();
    const a = harness(dir);
    await addSchedule(a.h, sched({ kind: "every", everyMs: 3_600_000 } as never, "hourly")); // 每小时,窗口 30min
    await tickSchedule(a.h, T0 + 3_600_001);
    expect(a.delivered.length).toBe(1);

    // 停机 2 小时(超窗):start 对齐,不补、tick 也不立即触发
    const b = harness(dir);
    await startSchedule(b.h, T0 + 3 * 3_600_000 + 60_000);
    stopSchedule(b.h);
    await tickSchedule(b.h, T0 + 3 * 3_600_000 + 120_000);
    expect(b.delivered.length).toBe(0);

    // 停机 70 分钟后错过 10 分钟(窗口内):首次 tick 正常补一次
    const c = harness(dir);
    await tickSchedule(c.h, T0 + 3 * 3_600_000 + 60_000 + 3_600_000 + 600_000);
    expect(c.delivered.length).toBe(1);
  });

  test("迟到的一次性任务:不删也不静默丢,照投并在正文里说明迟了多久（2026-09-15 拍板）", async () => {
    // 此前:错过 120s 宽限就在补跑里删掉,只留一条诊断——提醒本身没了,人什么都收不到
    const dir = new InMemoryDir();
    const a = harness(dir);
    await addSchedule(a.h, sched({ kind: "at", at: T0 + 60_000 } as never, "late"), T0);
    const b = harness(dir);
    await startSchedule(b.h, T0 + 3 * 3_600_000 + 60_000); // 停机三小时后重启
    stopSchedule(b.h);
    expect(b.delivered.length).toBe(0); // 补跑不裁决一次性任务
    expect((await listSchedules(b.h)).length).toBe(1); // 还在,没被删
    await tickSchedule(b.h, T0 + 3 * 3_600_000 + 60_000); // 首次 tick 照投
    expect(b.delivered.length).toBe(1);
    const text = JSON.stringify(b.delivered[0]);
    expect(text).toContain(new Date(T0 + 60_000).toISOString());
    expect(text).toContain("3h 0m late");
    expect(b.reports.length).toBe(0);
    expect((await listSchedules(b.h)).length).toBe(0); // 投完即删
  });

  test("一次性任务只有迟到超过一分钟才加说明", async () => {
    const { h, delivered } = harness();
    await addSchedule(h, sched({ kind: "at", at: T0 + 60_000 } as never, "ontime"), T0);
    await tickSchedule(h, T0 + 61_000);
    expect(JSON.stringify(delivered[0])).not.toContain("late");
  });

  test("cron 补跑:错过窗口内最近一次匹配,start 补投一次", async () => {
    const dir = new InMemoryDir();
    const a = harness(dir);
    await addSchedule(a.h, sched({ kind: "cron", cron: "0 * * * *" } as never, "hourly-cron")); // 每小时整点
    // 停机跨过 10:00,10:20 启动(错过 20 分钟 < 2h 扫描窗)
    const b = harness(dir);
    await startSchedule(b.h, Date.parse("2026-08-05T10:20:00"));
    stopSchedule(b.h);
    expect(b.delivered.length).toBe(1);
  });

  test("cron 补跑看 createdAt:刚建的 cron 不补投它诞生之前的那一次(review 2026-09-07)", async () => {
    // 09:30 建的「每天 09:00」,09:40 重启:诞生前的 09:00 不是欠账
    const dir = new InMemoryDir();
    const a = harness(dir);
    await addSchedule(a.h, sched({ kind: "cron", cron: "0 9 * * *", createdAt: Date.parse("2026-08-05T09:30:00") } as never, "daily"));
    const b = harness(dir);
    await startSchedule(b.h, Date.parse("2026-08-05T09:40:00"));
    stopSchedule(b.h);
    expect(b.delivered.length).toBe(0);
    // 对照:08:30 建的就欠 09:00 那一次
    const dir2 = new InMemoryDir();
    const c = harness(dir2);
    await addSchedule(c.h, sched({ kind: "cron", cron: "0 9 * * *", createdAt: Date.parse("2026-08-05T08:30:00") } as never, "daily"));
    const d = harness(dir2);
    await startSchedule(d.h, Date.parse("2026-08-05T09:40:00"));
    stopSchedule(d.h);
    expect(d.delivered.length).toBe(1);
  });

  test("cron 停机超过宽限:补跑不投、记 schedule.fire 跳过 · missed(catch-up),此前没有任何痕迹", async () => {
    const dir = new InMemoryDir();
    const a = harness(dir);
    await addSchedule(a.h, sched({ kind: "cron", cron: "0 9 * * *", createdAt: Date.parse("2026-08-05T08:00:00") } as never, "daily"));
    const b = harness(dir);
    const facts: ScheduleFact[] = [];
    b.h.observe = { offer: (f) => void facts.push(f) };
    await startSchedule(b.h, Date.parse("2026-08-05T12:00:00"));
    stopSchedule(b.h);
    expect(b.delivered.length).toBe(0);
    expect(facts).toMatchObject([{ kind: "decision", decision: { point: { id: "schedule.fire" }, outcome: "skip", reason: "missed", attrs: { scheduleId: "daily", via: "catch-up" } } }]);
    // 游标已落盘:再重启一次不会重复报
    const c = harness(dir);
    const again: ScheduleFact[] = [];
    c.h.observe = { offer: (f) => void again.push(f) };
    await startSchedule(c.h, Date.parse("2026-08-05T12:05:00"));
    stopSchedule(c.h);
    expect(again).toEqual([]);
  });

  test("坏档逐条丢弃,不拖垮启动", async () => {
    const dir = new InMemoryDir();
    await dir.write(
      SCHEDULE_FILE,
      JSON.stringify([
        { schedule: { kind: "cron", id: "bad", prompt: "x", cron: "not valid", createdAt: T0 }, lastFiredAt: null },
        { schedule: { kind: "every", id: "good", prompt: "x", everyMs: 60_000, createdAt: T0 }, lastFiredAt: null },
      ]),
    );
    const { h, reports } = harness(dir);
    expect((await listSchedules(h)).map((e) => e.schedule.id)).toEqual(["good"]);
    expect(reports.some((r) => r.code === "schedule_bad_entry")).toBe(true);

    const broken = new InMemoryDir();
    await broken.write(SCHEDULE_FILE, "{ 不是 JSON");
    const { h: h2 } = harness(broken);
    expect((await listSchedules(h2)).length).toBe(0); // 按空表启动,不炸
  });
});

/* ───────────────────────── 改一条（2026-12-24） ───────────────────────── */

describe("schedule_update", () => {
  const LONG = "看一下昨天合进去的那几个 PR，把失败的检查列出来，按仓库分组，每组写清负责人与下一步，最后问要不要重跑；周末不用列，遇到假期顺延到下一个工作日再发。";
  function setup(dir: StorageDir = new InMemoryDir()) {
    const clock = new FakeClock(T0);
    const h = createAgentSchedule(dir, { clock });
    const delivered: AgentMessage[] = [];
    h.deliver = (m) => void delivered.push(m);
    const tools = makeScheduleTools(inProcessSchedule(h));
    const run = async (name: string, params: Record<string, unknown>) => {
      const r = await tools.find((t) => t.name === name)!.execute(params as never, { toolCallId: "c" } as never);
      return { isError: r.isError, text: String(r.content), metadata: r.metadata };
    };
    const texts = () => delivered.map((m) => JSON.stringify(m));
    return { h, dir, clock, delivered, texts, run };
  }
  const only = async (h: Parameters<typeof listSchedules>[0]) => {
    const entries = await listSchedules(h);
    expect(entries).toHaveLength(1);
    return entries[0]!;
  };

  test("换触发时间：id 与没给的 prompt 都不变；从现在重新算，新规则今天已过的那次不补", async () => {
    const { h, dir, clock, delivered, texts, run } = setup();
    await run("schedule_create", { prompt: LONG, cron: "0 9 * * *" });
    const { id } = (await only(h)).schedule;
    await tickSchedule(h); // T0 = 09:00，今天那次投了
    expect(delivered).toHaveLength(1);

    clock.advance(23.5 * 3_600_000); // 第二天 08:30：把 9 点改成 8 点
    const r = await run("schedule_update", { id, cron: "0 8 * * *" });
    expect(r).toMatchObject({ isError: false, text: `Updated schedule ${id}: cron '0 8 * * *' (local time); next fire ${localIso(T0 + 47 * 3_600_000)}.` });
    expect((r.metadata as { schedule: unknown }).schedule).toMatchObject({ id, prompt: LONG, status: "waiting", nextFireAt: T0 + 47 * 3_600_000 });
    expect((JSON.parse((await dir.read(SCHEDULE_FILE))!) as { schedule: Schedule }[]).map((e) => e.schedule)).toEqual([(await only(h)).schedule]);

    await tickSchedule(h);
    clock.advance(3_600_000); // 09:30：旧规则的 9 点也不再响
    await tickSchedule(h);
    expect(delivered).toHaveLength(1);
    clock.advance(22.5 * 3_600_000); // 第三天 08:00
    await tickSchedule(h);
    expect(delivered).toHaveLength(2);
    expect(texts()[1]).toContain(LONG);
  });

  test("schedule_list 给 prompt 全文：改 prompt 是整句替换，看不全就会改丢", async () => {
    const { run } = setup();
    await run("schedule_create", { prompt: LONG, every_seconds: 3600 });
    expect((await run("schedule_list", {})).text).toEndWith(`: ${LONG}`);
  });

  test("只改 prompt：触发节奏不变，下一次响的是新的那句；已到点还没投出去的一次性任务也改得了", async () => {
    const { h, clock, texts, run } = setup();
    await run("schedule_create", { prompt: "旧话", every_seconds: 3600 });
    const { id } = (await only(h)).schedule;
    clock.advance(3_600_000);
    await tickSchedule(h);
    clock.advance(1_800_000);
    const r = await run("schedule_update", { id, prompt: "新话" });
    expect(r.text).toBe(`Updated schedule ${id}: every 3600s; next fire ${localIso(T0 + 2 * 3_600_000)}.`);
    await tickSchedule(h);
    expect(texts()).toHaveLength(1); // 没有因为改了一句话就提前响
    clock.advance(1_800_000);
    await tickSchedule(h);
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toContain("新话");
    await run("schedule_cancel", { id });

    await run("schedule_create", { prompt: "旧提醒", at: localIso(clock.now() + 60_000) });
    const once = (await only(h)).schedule.id;
    clock.advance(3_600_000); // 迟了一小时还没投：迟到也照投，改的只是那句话
    expect((await run("schedule_update", { id: once, prompt: "新提醒" })).isError).toBe(false);
    await tickSchedule(h);
    expect(texts()[2]).toContain("新提醒");
    expect(await listSchedules(h)).toEqual([]);
  });

  test("响过的周期任务改成一次性：到点照响一次，然后删掉", async () => {
    const { h, clock, delivered, run } = setup();
    await run("schedule_create", { prompt: "p", every_seconds: 60 });
    const { id } = (await only(h)).schedule;
    clock.advance(60_000);
    await tickSchedule(h);
    expect((await run("schedule_update", { id, at: localIso(clock.now() + 300_000) })).isError).toBe(false);
    clock.advance(120_000);
    await tickSchedule(h);
    expect(delivered).toHaveLength(1);
    clock.advance(180_000);
    await tickSchedule(h);
    expect(delivered).toHaveLength(2);
    expect(await listSchedules(h)).toEqual([]);
    expect(await run("schedule_update", { id, prompt: "晚了" })).toMatchObject({ isError: true, text: `No schedule '${id}'` });
  });

  test("改得不合法：说清原因，旧的那条一个字不动", async () => {
    const { h, dir, run } = setup();
    await run("schedule_create", { prompt: "p", every_seconds: 3600 });
    const before = await only(h);
    const saved = await dir.read(SCHEDULE_FILE);
    const { id } = before.schedule;
    for (const [params, says] of [
      [{}, "Nothing to change"],
      [{ every_seconds: 60, cron: "* * * * *" }, "at most one"],
      [{ prompt: "  " }, "must not be empty"],
      [{ every_seconds: 5 }, "at least 60 seconds"],
      [{ every_seconds: "1h" }, "finite number"],
      [{ at: "明天早上" }, "Unrecognized timestamp"],
      [{ at: "2020-01-01T00:00:00Z" }, "already in the past"],
      [{ cron: "nope" }, ""],
    ] as const) {
      const r = await run("schedule_update", { id, ...params });
      expect(r.isError, JSON.stringify(params)).toBe(true);
      expect(r.text).toContain(says);
    }
    expect(await only(h)).toBe(before);
    expect(await dir.read(SCHEDULE_FILE)).toBe(saved);
  });

  test("落盘失败：工具报错，到点响的还是旧的那条", async () => {
    const inner = new InMemoryDir();
    let down = false;
    const dir: StorageDir = {
      read: (p) => inner.read(p),
      write: async (p, c) => {
        if (down) throw new Error("disk full");
        await inner.write(p, c);
      },
      remove: (p) => inner.remove(p),
      list: (p) => inner.list(p),
    };
    const { h, clock, texts, run } = setup(dir);
    await run("schedule_create", { prompt: "旧话", every_seconds: 3600 });
    const { id } = (await only(h)).schedule;
    down = true;
    expect(await run("schedule_update", { id, prompt: "新话", every_seconds: 60 })).toMatchObject({ isError: true, text: "disk full" });
    down = false;
    clock.advance(60_000);
    await tickSchedule(h);
    expect(texts()).toEqual([]);
    clock.advance(3_540_000);
    await tickSchedule(h);
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain("旧话");
  });

  test("正在投递时把一次性任务改到以后：那次照投，改后的留着、到点再响", async () => {
    const { h, clock, run } = setup();
    await run("schedule_create", { prompt: "p", at: localIso(T0 + 60_000) });
    const { id } = (await only(h)).schedule;
    let fires = 0;
    h.deliver = async () => {
      if (++fires === 1) await run("schedule_update", { id, at: localIso(clock.now() + 3_600_000) });
    };
    clock.advance(60_000);
    await tickSchedule(h);
    expect((await only(h)).schedule).toMatchObject({ id, at: T0 + 3_660_000 });
    clock.advance(3_600_000);
    await tickSchedule(h);
    expect(fires).toBe(2);
    expect(await listSchedules(h)).toEqual([]);
  });
});

/* ───────────────────────── ⑤ deliver 去重 ───────────────────────── */

describe("Agent.deliver 按 (source, ref) 去重", () => {
  test("同源同 ref 未消费不重复入队;不同 ref 照常", async () => {
    const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([]) });
    await mountBuiltinTools(agent); // 内建工具经 `echo:*` builtin Extension 注册
    const sizes: number[] = [];
    agent.subscribe((e) => {
      if (e.type === "queue_update" && e.queue === "inbox") sizes.push(e.size);
    });
    agent.deliver(environmentMessage("到点了", "schedule", "j1"));
    agent.deliver(environmentMessage("到点了", "schedule", "j1")); // 重复:静默丢,连事件都不发
    agent.deliver(environmentMessage("到点了", "schedule", "j2"));
    await new Promise((r) => setTimeout(r, 5)); // 落盘/账本与 queue_update 都是异步的
    // 判据是**「重复那条连事件都不发」**：三次投递只有两个 queue_update。
    // 事件里的 size 是「队列此刻多大」的快照，不是「第 N 条进来时多大」——O2c 之后账本的 accept 是异步的，
    // 并发投递会让两个事件都读到最终值，这不影响订阅方看到的队列大小。
    expect(sizes).toHaveLength(2);
    expect(sizes.at(-1)).toBe(2);
  });
});

/* ───────────────────────── ⑥ Agent 集成 ───────────────────────── */

describe("Agent 接线", () => {
  test("四工具注册(source schedule);模型建任务 → tick → inbox → consumeInbox 跑一轮", async () => {
    const dir = new InMemoryDir();
    const schedule = createAgentSchedule(dir);
    const agent = new Agent({
      model: FAKE_MODEL,
      streamFunction: scriptedStreamFn([
        // schedule_* 是延迟工具（2026-09-02，`deferred: true`）：模型得先经 tool_search 取 schema，下一轮才能调
        toolTurn("t0", "tool_search", { names: ["schedule_create"] }),
        toolTurn("t1", "schedule_create", { prompt: "检查 CI", every_seconds: 60 }),
        textTurn("已安排"),
        textTurn("好的我去检查 CI"),
      ]),
      schedule,
    });
    await mountBuiltinTools(agent); // 内建工具经 `echo:*` builtin Extension 注册
    expect(agent.state.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["schedule_create", "schedule_update", "schedule_list", "schedule_cancel"]),
    );
    expect(agent.tools.has("schedule_create")).toBe(true);

    await agent.prompt("每分钟检查一下 CI");
    const entries = await listSchedules(schedule);
    expect(entries.length).toBe(1);
    expect(await dir.read(SCHEDULE_FILE)).toContain("检查 CI"); // 已落盘

    // 到期 → 投递 → 消费(不开 interval,手动 tick)
    await tickSchedule(schedule, Date.now() + 61_000);
    const result = await agent.consumeInbox();
    expect(result?.outcome.kind).toBe("completed");
    const last = agent.messages.find((m) => m.role === "environment");
    expect(JSON.stringify(last)).toContain("检查 CI");
  });

  test("dispose 链停掉定时器(不留野 interval)", async () => {
    const schedule = createAgentSchedule(new InMemoryDir(), { tickMs: 5 });
    const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([]), schedule });
    await mountBuiltinTools(agent); // 内建工具经 `echo:*` builtin Extension 注册
    await startSchedule(schedule);
    await agent.dispose(); // 内含 stopSchedule(schedule)——测试进程能退出本身就是断言
  });
});

/* ───────────────────────── 工具回显时间与状态（2026-11-17） ───────────────────────── */

describe("调度工具的时间与状态", () => {
  const ctx = { runId: "r1", turnId: "t1", toolCallId: "c1", workspace: "/", sessionId: null, iteration: 0 };

  test("localIso：本地时区、带偏移，读回来是同一刻", () => {
    for (const ms of [T0, Date.parse("2026-01-15T23:30:00"), Date.parse("2026-07-01T00:00:00Z")]) {
      const s = localIso(ms);
      expect(s).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
      expect(Date.parse(s)).toBe(ms);
    }
    expect(localIso(T0).slice(0, 19)).toBe("2026-08-05T09:00:00"); // 墙上时刻就是本地的 9 点
  });

  test("create 回显解析出的触发规则与下次触发（本地时区带偏移）；list 每条带状态与下次触发——没到点 waiting、到点没投 due、cron 超宽限 missed；同样的字段进 metadata", async () => {
    const clock = new FakeClock(T0 + 3_600_000); // 周三 10:00
    const { host } = fakeHost();
    const h = createAgentSchedule(new InMemoryDir(), { clock });
    Object.assign(h, host);
    const [create, , list] = makeScheduleTools(inProcessSchedule(h));

    const at = Date.parse("2026-08-05T10:30:00");
    const once = await create!.execute({ prompt: "看 CI", at: "2026-08-05T10:30:00" }, ctx);
    expect(once.isError).toBe(false);
    expect(once.content).toContain(`once at ${localIso(at)}; next fire ${localIso(at)}`);
    expect(once.metadata).toMatchObject({ schedule: { kind: "at", status: "waiting", nextFireAt: at, lastFiredAt: null } });

    const thursday9 = Date.parse("2026-08-06T09:00:00");
    const daily = await create!.execute({ prompt: "日报", cron: "0 9 * * 1-5" }, ctx);
    expect(daily.content).toContain(`cron '0 9 * * 1-5' (local time); next fire ${localIso(thursday9)}`);

    const every = await create!.execute({ prompt: "巡检", every_seconds: 300 }, ctx);
    expect(every.content).toContain(`every 300s; next fire ${localIso(T0 + 3_600_000 + 300_000)}`);

    const statuses = async (): Promise<string[]> => {
      const r = await list!.execute({}, ctx);
      const views = (r.metadata as { schedules: { prompt: string; status: string }[] }).schedules;
      expect(r.content.split("\n")).toHaveLength(1 + views.length); // 第一行是现在几点
      for (const v of views) expect(r.content).toContain(`] ${v.status}, next `);
      return views.map((v) => `${v.prompt}:${v.status}`);
    };
    expect(await statuses()).toEqual(["看 CI:waiting", "日报:waiting", "巡检:waiting"]);

    clock.advance(26 * 3_600_000); // 周四 12:00，一拍都没走：一次性与周期到点没投，cron 9 点那次已超两小时宽限
    expect(await statuses()).toEqual(["看 CI:due", "日报:missed", "巡检:due"]);
  });
});

/* ───────────────────────── ⑦ FileDir ───────────────────────── */

describe("FileDir(tmp 目录,不碰 ~/.echo)", () => {
  test("写读删列 + 递归相对路径 + ENOENT 语义", async () => {
    const root = mkdtempSync(join(tmpdir(), "echo-filedir-"));
    try {
      const dir = new FileDir(root);
      expect(await dir.read("nope.md")).toBeNull();
      await dir.write("agent.md", "你好");
      await dir.write("memory/deep/a.md", "内容");
      expect(await dir.read("agent.md")).toBe("你好");
      expect(await dir.list("")).toEqual(["agent.md", "memory/deep/a.md"]);
      expect(await dir.list("memory/")).toEqual(["memory/deep/a.md"]);
      expect(await dir.remove("agent.md")).toBe(true);
      expect(await dir.remove("agent.md")).toBe(false);
      await dir.write("agent.md", "覆写一");
      await dir.write("agent.md", "覆写二"); // 原子替换:读到的永远是完整内容
      expect(await dir.read("agent.md")).toBe("覆写二");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
