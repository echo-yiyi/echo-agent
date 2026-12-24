#!/usr/bin/env -S bun --no-env-file --config=/dev/null
// `echo-coding` —— coding agent 产品的**唯一**可执行入口。形状照 `echo-agent` 的 `bin/echo-agent.ts`。
//
// **这里只做一件事**：把 argv 交给 `main()`，把它的返回值当退出码。
// 逻辑一行都不放这儿——放了就只能靠 spawn 才测得到。

import { main } from "../src/cli.ts";

// 不在顶层 await：停在那里时，bun 对定时器里抛出来、没人接的错误只打印不退出，界面崩了进程还在后台接着跑
void main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
