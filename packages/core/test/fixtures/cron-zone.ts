// 由 schedule-port.test.ts 起子进程、带不同的 `TZ` 跑：同一批 cron 指明时区算出来的触发时刻，不该随进程的时区变。
// 单独的进程，理由同 cron-dst.ts 头注。
import { latestMatchBefore, nextMatchAfter } from "../../src/schedule/cron.ts";

const ZONE = "America/New_York";
const exprs = ["0 9 * * *", "30 1 * * *", "30 2 * * *", "0,30 2 * * *", "*/30 * * * *", "0 0 1 */3 *", "*/7 1-3 * * 0"];
// 平日、回拨日（2026-11-01）与拨快日（2026-03-08）前后
const afters = ["2026-08-05T09:00:30Z", "2026-10-31T16:00:00Z", "2026-11-01T06:10:00Z", "2026-03-07T17:00:00Z", "2026-03-08T07:00:40Z"].map((s) => Date.parse(s));

const run = (timeZone: string | undefined): (number | null)[] =>
  exprs.flatMap((expr) => afters.flatMap((t) => [nextMatchAfter(expr, t, timeZone), latestMatchBefore(expr, t, 120, timeZone)]));

console.log(JSON.stringify({ named: run(ZONE), process: run(undefined) }));
