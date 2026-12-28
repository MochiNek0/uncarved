// 问连接还通不通（webui/src/socket.ts 的 probe）：正在传大的消息时不当成断了

import { expect, test } from "bun:test";
import { sockets } from "../src/socket.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function link() {
  const ws = { readyState: WebSocket.OPEN as number, bufferedAmount: 0, sent: [] as string[], closed: false, send: (l: string) => void (ws.sent.push(l), (ws.bufferedAmount += l.length)), close: () => void (ws.closed = true), addEventListener() {} } as any;
  let lost = false;
  const { spawn, probe } = sockets({ open: () => ws, lost: () => "lost", pongMs: 40 });
  const child = await spawn("/w", { line() {}, exit: () => void (lost = true) } as never);
  ws.onopen();
  return { ws, child, probe, lost: () => lost };
}

test("a silent connection is given up after one wait", async () => {
  const { ws, probe, lost } = await link();
  probe();
  // 断了的连接上系统照样把 $ping 收走：不算有进展
  ws.bufferedAmount = 0;
  await sleep(100);
  expect(lost()).toBe(true);
});

test("while a big message is still going out the connection is kept; the next silence after its pong counts again", async () => {
  const { ws, child, probe, lost } = await link();
  child.write("x".repeat(200_000));
  ws.bufferedAmount = 200_000;
  probe();
  for (let i = 0; i < 6; i++) {
    await sleep(35);
    ws.bufferedAmount -= 30_000;
  }
  expect(lost()).toBe(false);
  ws.onmessage({ data: '{"$pong":true}' });
  ws.bufferedAmount = 0;
  await sleep(200);
  expect(lost()).toBe(false);
  probe();
  await sleep(100);
  expect(lost()).toBe(true);
});

test("a big message that stops moving is given up too", async () => {
  const { ws, child, probe, lost } = await link();
  child.write("x".repeat(200_000));
  ws.bufferedAmount = 200_000;
  probe();
  await sleep(90);
  expect(lost()).toBe(false);
  await sleep(250);
  expect(lost()).toBe(true);
});
