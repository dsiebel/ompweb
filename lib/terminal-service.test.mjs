import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";

const { killAllTerminals, terminalCwdPolicy, terminalLimits, terminalLink } = await import("./terminal-service.ts");
const { decodeTerminalFrame } = await import("./terminal-protocol.ts");

const workspace = realpathSync(mkdtempSync(join(tmpdir(), "omp-terminal-test-")));
terminalCwdPolicy.roots = async () => new Set([workspace]);

const decoder = new TextDecoder();

function fakeSocket(owner = "session:test") {
  const frames = [];
  let buffered = 0;
  return {
    data: { kind: "terminal", owner },
    frames,
    getBufferedAmount: () => buffered,
    send(data) {
      frames.push(data);
      buffered += typeof data === "string" ? data.length : data.length;
      return buffered;
    },
    close() {},
    /** Let a test pretend the socket drained. */
    drained() {
      buffered = 0;
    },
    messages() {
      return frames.filter((frame) => typeof frame === "string").map((frame) => JSON.parse(frame));
    },
    outputFor(id) {
      return frames
        .filter((frame) => typeof frame !== "string")
        .map((frame) => decodeTerminalFrame(frame))
        .filter((frame) => frame && frame.id === id)
        .map((frame) => decoder.decode(frame.data))
        .join("");
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeoutMs = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = predicate();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function sendJson(socket, message) {
  terminalLink.message(socket, JSON.stringify(message));
}

function sendInput(socket, id, text) {
  const idBytes = new TextEncoder().encode(id);
  const payload = new TextEncoder().encode(text);
  const frame = new Uint8Array(1 + idBytes.length + payload.length);
  frame[0] = idBytes.length;
  frame.set(idBytes, 1);
  frame.set(payload, 1 + idBytes.length);
  terminalLink.message(socket, frame);
}

async function openTerminal(socket, id, overrides = {}) {
  sendJson(socket, { t: "open", id, cwd: workspace, cols: 80, rows: 24, ...overrides });
  return waitFor(
    () => socket.messages().find((message) => message.id === id && (message.t === "ready" || message.t === "error")),
    `open of ${id}`,
  );
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

beforeEach(() => {
  killAllTerminals();
  terminalLimits.maxTerminals = 4;
  terminalLimits.pendingBytes = 4 * 1024 * 1024;
  terminalLimits.totalPendingBytes = 64 * 1024 * 1024;
  terminalLimits.graceMs = 30_000;
  terminalLimits.idleMs = 30 * 60_000;
});

after(() => {
  killAllTerminals();
  rmSync(workspace, { recursive: true, force: true });
});

test("spawns a real pty in the workspace and delivers output", async () => {
  const socket = fakeSocket();
  const ready = await openTerminal(socket, "alpha0001");
  assert.equal(ready.t, "ready", JSON.stringify(ready));
  assert.ok(Number.isInteger(ready.pid) && ready.pid > 0);
  assert.equal(ready.resumed, false);

  sendInput(socket, "alpha0001", "printf 'pwd=%s\\n' \"$PWD\"; printf 'term=%s\\n' \"$TERM\"\n");
  await waitFor(() => socket.outputFor("alpha0001").includes(`pwd=${workspace}`), "pwd output");
  await waitFor(() => socket.outputFor("alpha0001").includes("term=xterm-256color"), "TERM output");
});

test("resize reaches the shell's terminal size", async () => {
  const socket = fakeSocket();
  await openTerminal(socket, "bravo0001", { cols: 80, rows: 24 });
  sendInput(socket, "bravo0001", "printf 'size=%s\\n' \"$(stty size)\"\n");
  await waitFor(() => socket.outputFor("bravo0001").includes("size=24 80"), "initial stty size");

  sendJson(socket, { t: "resize", id: "bravo0001", cols: 100, rows: 40 });
  sendInput(socket, "bravo0001", "printf 'resized=%s\\n' \"$(stty size)\"\n");
  await waitFor(() => socket.outputFor("bravo0001").includes("resized=40 100"), "resized stty size");
});

test("closing the tab kills the shell process", async () => {
  const socket = fakeSocket();
  const ready = await openTerminal(socket, "charlie01");
  sendJson(socket, { t: "close", id: "charlie01" });
  await waitFor(() => !processAlive(ready.pid), "shell exit", 8000);
});

test("a cwd outside the workspace roots is refused", async () => {
  const socket = fakeSocket();
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "omp-terminal-outside-")));
  try {
    const answer = await openTerminal(socket, "delta0001", { cwd: outside });
    assert.equal(answer.t, "error");
    assert.equal(answer.code, "cwd_outside_workspace");
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("the concurrent terminal cap is enforced per owner", async () => {
  terminalLimits.maxTerminals = 1;
  const socket = fakeSocket();
  const first = await openTerminal(socket, "echo00001");
  assert.equal(first.t, "ready");
  const second = await openTerminal(socket, "foxtrot01");
  assert.equal(second.t, "error");
  assert.equal(second.code, "too_many_terminals");

  // Another web session has its own budget.
  const other = fakeSocket("session:other");
  const third = await openTerminal(other, "golf00001");
  assert.equal(third.t, "ready");
});

test("a dropped socket keeps the shell through the grace and reattaches it", async () => {
  const owner = "session:grace";
  const first = fakeSocket(owner);
  await openTerminal(first, "hotel0001");
  sendInput(first, "hotel0001", "export OMP_TERMINAL_MARK=kept\n");
  await sleep(100);

  terminalLink.close(first);
  await sleep(150);
  const second = fakeSocket(owner);
  const resumed = await openTerminal(second, "hotel0001", { attach: true });
  assert.equal(resumed.t, "ready", JSON.stringify(resumed));
  assert.equal(resumed.resumed, true);

  sendInput(second, "hotel0001", "printf 'mark=%s\\n' \"$OMP_TERMINAL_MARK\"\n");
  await waitFor(() => second.outputFor("hotel0001").includes("mark=kept"), "surviving shell state");
});

test("attach for an unknown shell never spawns a new one", async () => {
  const socket = fakeSocket();
  const answer = await openTerminal(socket, "india0001", { attach: true });
  assert.equal(answer.t, "error");
  assert.equal(answer.code, "terminal_gone");
});

test("output queued while the socket is congested is delivered on drain", async () => {
  const socket = fakeSocket();
  terminalLimits.bufferedHighWater = 0;
  await openTerminal(socket, "juliet001");
  sendInput(socket, "juliet001", "printf 'queued-output\\n'\n");
  await waitFor(() => socket.messages().length >= 1, "ready message");
  // Output is held while the socket reports buffered data.
  await sleep(150);
  assert.equal(socket.outputFor("juliet001").includes("queued-output"), false);
  terminalLimits.bufferedHighWater = 1024 * 1024;
  socket.drained();
  terminalLink.drain(socket);
  await waitFor(() => socket.outputFor("juliet001").includes("queued-output"), "flushed queued output");
});

test("another web session cannot see or attach a terminal it did not open", async () => {
  const owner = fakeSocket("session:owner-a");
  const ready = await openTerminal(owner, "kilo00001");
  assert.equal(ready.t, "ready");

  const stranger = fakeSocket("session:owner-b");
  const attached = await openTerminal(stranger, "kilo00001", { attach: true });
  assert.equal(attached.t, "error");
  assert.equal(attached.code, "terminal_gone");

  // Input from the stranger's socket reaches nothing.
  sendInput(stranger, "kilo00001", "printf 'leaked\\n'\n");
  await sleep(100);
  assert.equal(stranger.outputFor("kilo00001").includes("leaked"), false);
});

test("Ctrl-C interrupts the foreground command", async () => {
  const socket = fakeSocket();
  await openTerminal(socket, "lima00001");
  sendInput(socket, "lima00001", "sleep 30\n");
  await sleep(150);
  sendInput(socket, "lima00001", "\x03");
  await sleep(150);
  sendInput(socket, "lima00001", "printf 'after-interrupt\\n'\n");
  await waitFor(() => socket.outputFor("lima00001").includes("after-interrupt"), "prompt back after Ctrl-C");
});

test("a shell attached to one tab is not stolen by another; it can reattach once released", async () => {
  const owner = "session:two-tabs";
  const first = fakeSocket(owner);
  await openTerminal(first, "mike00001");

  const second = fakeSocket(owner);
  const refused = await openTerminal(second, "mike00001", { attach: true });
  assert.equal(refused.t, "error");
  assert.equal(refused.code, "terminal_in_use");

  // The original tab still drives it.
  sendInput(first, "mike00001", "printf 'owner-kept\\n'\n");
  await waitFor(() => first.outputFor("mike00001").includes("owner-kept"), "original tab keeps the shell");

  // Once the first tab is gone, a reattach adopts the same shell (a fresh
  // socket, so the earlier refusal is not mistaken for the answer).
  terminalLink.close(first);
  await sleep(100);
  const third = fakeSocket(owner);
  const resumed = await openTerminal(third, "mike00001", { attach: true });
  assert.equal(resumed.t, "ready");
  assert.equal(resumed.resumed, true);
});

test("a restored emulator gets the recent screen replayed, a plain reconnect does not", async () => {
  const owner = "session:replay";
  const first = fakeSocket(owner);
  await openTerminal(first, "november01");
  sendInput(first, "november01", "printf 'HISTORY_MARK\\n'\n");
  await waitFor(() => first.outputFor("november01").includes("HISTORY_MARK"), "history output");

  terminalLink.close(first);
  await sleep(100);
  const restored = fakeSocket(owner);
  const ready = await openTerminal(restored, "november01", { attach: true, replay: true });
  assert.equal(ready.t, "ready");
  assert.equal(ready.resumed, true);
  await waitFor(() => restored.outputFor("november01").includes("HISTORY_MARK"), "replayed history");

  // The same page reconnecting (history already on screen) asks for no replay.
  terminalLink.close(restored);
  await sleep(100);
  const reconnected = fakeSocket(owner);
  const again = await openTerminal(reconnected, "november01", { attach: true });
  assert.equal(again.t, "ready");
  // A newer marker proves the socket is live before asserting the old screen
  // did not arrive (a delayed flush would otherwise slip past a bare sleep).
  sendInput(reconnected, "november01", "printf 'NEWER_MARK\\n'\n");
  await waitFor(() => reconnected.outputFor("november01").includes("NEWER_MARK"), "newer output");
  assert.equal(reconnected.outputFor("november01").includes("HISTORY_MARK"), false);
});

test("every restore replays the screen; the ring survives replays", async () => {
  const owner = "session:replay-twice";
  const first = fakeSocket(owner);
  await openTerminal(first, "oscar00001");
  sendInput(first, "oscar00001", "printf 'TWICE_MARK\\n'\n");
  await waitFor(() => first.outputFor("oscar00001").includes("TWICE_MARK"), "history output");
  terminalLink.close(first);

  for (const attempt of [1, 2]) {
    const socket = fakeSocket(owner);
    const ready = await openTerminal(socket, "oscar00001", { attach: true, replay: true });
    assert.equal(ready.t, "ready", `restore ${attempt}`);
    await waitFor(() => socket.outputFor("oscar00001").includes("TWICE_MARK"), `replay ${attempt}`);
    terminalLink.close(socket);
    await sleep(80);
  }
});
