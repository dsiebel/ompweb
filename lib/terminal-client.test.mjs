import assert from "node:assert/strict";
import test, { afterEach } from "node:test";

const { decodeTerminalFrame, TERMINAL_LIMITS } = await import("./terminal-protocol.ts");
const { TerminalClient } = await import("./terminal-client.ts");

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    FakeWebSocket.instances.push(this);
  }

  send(data) {
    this.sent.push(data);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: 1000 });
  }

  accept() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.({});
  }

  deliver(data) {
    this.onmessage?.({ data });
  }

  drop() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: 1006 });
  }

  json() {
    return this.sent.filter((data) => typeof data === "string").map((data) => JSON.parse(data));
  }

  binary() {
    return this.sent.filter((data) => typeof data !== "string").map((data) => decodeTerminalFrame(data));
  }
}

globalThis.WebSocket = FakeWebSocket;
FakeWebSocket.OPEN = 1;
FakeWebSocket.CONNECTING = 0;
FakeWebSocket.CLOSED = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeoutMs = 1000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = predicate();
    if (value) return value;
    await sleep(5);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function newClient(overrides = {}) {
  const events = { output: [], ready: [], exit: [], error: [], status: [] };
  const client = new TerminalClient({
    onStatus: (status) => events.status.push(status),
    onOutput: (id, data) => events.output.push({ id, data }),
    onReady: (id, pid, resumed) => events.ready.push({ id, pid, resumed }),
    onExit: (id, code) => events.exit.push({ id, code }),
    onError: (id, code, message) => events.error.push({ id, code, message }),
  }, {
    url: "ws://omp.test/api/terminal/link",
    connect: (url) => new FakeWebSocket(url),
    reconnectStartMs: 5,
    reconnectMaxMs: 10,
    ...overrides,
  });
  return { client, events, socket: () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1] };
}

afterEach(() => {
  FakeWebSocket.instances = [];
});

test("open, keystrokes and resize go out as protocol messages", async () => {
  const { client, socket } = newClient();
  client.open("abcdefgh", "/work", 80, 24);
  const ws = socket();
  ws.accept();
  assert.deepEqual(ws.json().at(-1), { t: "open", id: "abcdefgh", cwd: "/work", cols: 80, rows: 24, attach: false });

  client.write("abcdefgh", "ls\r");
  const frame = ws.binary().at(-1);
  assert.equal(frame.id, "abcdefgh");
  assert.equal(new TextDecoder().decode(frame.data), "ls\r");

  client.resize("abcdefgh", 80, 24);
  assert.equal(ws.json().filter((message) => message.t === "resize").length, 0);
  client.resize("abcdefgh", 100, 40);
  assert.deepEqual(ws.json().at(-1), { t: "resize", id: "abcdefgh", cols: 100, rows: 40 });

  client.close("abcdefgh");
  assert.deepEqual(ws.json().at(-1), { t: "close", id: "abcdefgh" });
  assert.equal(ws.readyState, FakeWebSocket.CLOSED);
});

test("server frames reach the pane", async () => {
  const { client, events, socket } = newClient();
  client.open("abcdefgh", "/work", 80, 24);
  const ws = socket();
  ws.accept();

  ws.deliver(JSON.stringify({ t: "ready", id: "abcdefgh", pid: 42, cols: 80, rows: 24, resumed: false }));
  assert.deepEqual(events.ready.at(-1), { id: "abcdefgh", pid: 42, resumed: false });

  const idBytes = new TextEncoder().encode("abcdefgh");
  const payload = new TextEncoder().encode("hello");
  const frame = new Uint8Array(1 + idBytes.length + payload.length);
  frame[0] = idBytes.length;
  frame.set(idBytes, 1);
  frame.set(payload, 1 + idBytes.length);
  ws.deliver(frame.buffer);
  assert.equal(events.output.length, 1);
  assert.equal(new TextDecoder().decode(events.output[0].data), "hello");

  ws.deliver(JSON.stringify({ t: "error", id: "abcdefgh", code: "terminal_gone", message: "gone" }));
  assert.equal(events.error.at(-1).code, "terminal_gone");

  ws.deliver(JSON.stringify({ t: "exit", id: "abcdefgh", code: 3 }));
  assert.deepEqual(events.exit.at(-1), { id: "abcdefgh", code: 3 });
});

test("a dropped socket reconnects and reattaches instead of spawning", async () => {
  const { client, socket } = newClient();
  client.open("abcdefgh", "/work", 80, 24);
  socket().accept();
  socket().drop();

  await waitFor(() => FakeWebSocket.instances.length === 2, "redial");
  socket().accept();
  const opens = socket().json().filter((message) => message.t === "open");
  assert.equal(opens.length, 1);
  assert.equal(opens[0].attach, true);
  assert.equal(opens[0].id, "abcdefgh");
});

test("a socket that never returns ends the terminal after the grace", async () => {
  const { client, events } = newClient({
    resumeMs: 20,
    connect: (url) => {
      const ws = new FakeWebSocket(url);
      ws.accept();
      setTimeout(() => ws.drop(), 0);
      return ws;
    },
  });
  client.open("abcdefgh", "/work", 80, 24);
  await waitFor(() => events.error.length > 0, "grace expiry", 2000);
  assert.equal(events.error[0].code, "disconnected");
});

test("dispose closes every open shell", () => {
  const { client, socket } = newClient();
  client.open("abcdefgh", "/work", 80, 24);
  client.open("ijklmnop", "/work", 80, 24);
  socket().accept();
  client.dispose();
  const closes = socket().json().filter((message) => message.t === "close").map((message) => message.id);
  assert.deepEqual(closes.sort(), ["abcdefgh", "ijklmnop"]);
});

test("a restored tab asks to attach first, and a fresh open replaces the shell", async () => {
  const { client, socket } = newClient();
  client.open("abcdefgh", "/work", 80, 24, { attach: true });
  const ws = socket();
  ws.accept();
  assert.equal(ws.json().at(-1).attach, true);

  client.open("abcdefgh", "/work", 80, 24, { fresh: true });
  assert.equal(ws.json().at(-1).attach, false);
});

test("forget drops a shell another tab owns without closing it", () => {
  const { client, socket } = newClient();
  client.open("abcdefgh", "/work", 80, 24);
  socket().accept();
  client.forget("abcdefgh");
  client.dispose();
  assert.equal(socket().json().some((message) => message.t === "close"), false);
});

test("the default redial window matches the server's grace", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const errors = [];
  try {
    const client = new TerminalClient({
      onStatus: () => {},
      onOutput: () => {},
      onReady: () => {},
      onExit: () => {},
      onError: (_id, code) => errors.push(code),
    }, {
      url: "ws://omp.test/api/terminal/link",
      // Every dial fails right after its handlers are attached.
      connect: (url) => {
        const ws = new FakeWebSocket(url);
        setTimeout(() => ws.drop(), 0);
        return ws;
      },
      reconnectStartMs: 10,
      reconnectMaxMs: 100,
    });
    client.open("abcdefgh", "/work", 80, 24);
    t.mock.timers.tick(0);
    t.mock.timers.tick(TERMINAL_LIMITS.graceMs - 10);
    assert.deepEqual(errors, []);
    t.mock.timers.tick(200);
    assert.deepEqual(errors, ["disconnected"]);
    client.dispose();
  } finally {
    t.mock.timers.reset();
  }
});

test("a restored tab requests the replay; a reconnect never does", async () => {
  const { client, socket } = newClient();
  client.open("abcdefgh", "/work", 80, 24, { attach: true, replay: true });
  socket().accept();
  const open = socket().json().at(-1);
  assert.equal(open.attach, true);
  assert.equal(open.replay, true);

  socket().drop();
  await waitFor(() => FakeWebSocket.instances.length === 2, "redial");
  socket().accept();
  const reopened = socket().json().filter((message) => message.t === "open").at(-1);
  assert.equal(reopened.attach, true);
  assert.notEqual(reopened.replay, true);
});

test("drop closes an idle socket after the last shell is given up", () => {
  const { client, socket } = newClient();
  client.open("abcdefgh", "/work", 80, 24);
  socket().accept();
  client.drop("abcdefgh");
  assert.equal(socket().readyState, FakeWebSocket.CLOSED);
  assert.equal(socket().json().some((message) => message.t === "close"), false);
});
