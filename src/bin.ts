#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { main } from "./cli.js";

const controller = new AbortController();
let interrupts = 0;
process.on("SIGINT", () => {
  // First Ctrl+C: stop starting trials, kill the running ones, write the partial report. Second: quit now.
  if (++interrupts > 1) process.exit(130);
  process.stderr.write("\nStopping: finishing up and writing a partial report (Ctrl+C again to quit now)…\n");
  controller.abort();
});
const tty = Boolean(process.stderr.isTTY);
let pending = false;
const code = await main(process.argv.slice(2), {
  stdout: (s) => {
    if (pending) process.stderr.write("\r\x1b[K"), (pending = false);
    process.stdout.write(`${s}\n`);
  },
  stderr: (s) => {
    if (pending) process.stderr.write("\r\x1b[K"), (pending = false);
    process.stderr.write(`${s}\n`);
  },
  env: process.env,
  cwd: process.cwd(),
  isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  signal: controller.signal,
  confirm: async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return /^y(es)?$/i.test((await rl.question(question)).trim());
    } finally {
      rl.close();
    }
  },
  ...(tty ? { progress: (s: string) => (process.stderr.write(`\r\x1b[K${s.slice(0, (process.stderr.columns || 120) - 1)}`), (pending = true)) } : {}),
});
if (pending) process.stderr.write("\r\x1b[K");
process.exitCode = code;
