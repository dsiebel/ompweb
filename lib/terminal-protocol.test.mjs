import assert from "node:assert/strict";
import test from "node:test";

const {
  TERMINAL_LIMITS,
  decodeTerminalFrame,
  encodeTerminalFrame,
  isValidTerminalId,
  newTerminalId,
  normalizeTerminalSize,
  parseTerminalClientMessage,
} = await import("./terminal-protocol.ts");

test("open/resize/close messages parse with valid bounds", () => {
  const open = parseTerminalClientMessage(JSON.stringify({ t: "open", id: "abcdefgh", cwd: "/work", cols: 80, rows: 24 }));
  assert.deepEqual(open, { ok: true, message: { t: "open", id: "abcdefgh", cwd: "/work", cols: 80, rows: 24, attach: false } });
  const attach = parseTerminalClientMessage(JSON.stringify({ t: "open", id: "abcdefgh", cwd: "/work", cols: 80, rows: 24, attach: true }));
  assert.equal(attach.ok && attach.message.t === "open" && attach.message.attach, true);
  const restore = parseTerminalClientMessage(JSON.stringify({ t: "open", id: "abcdefgh", cwd: "/work", cols: 80, rows: 24, attach: true, replay: true }));
  assert.equal(restore.ok && restore.message.t === "open" && restore.message.replay, true);
  const resize = parseTerminalClientMessage(JSON.stringify({ t: "resize", id: "abcdefgh", cols: 100, rows: 40 }));
  assert.deepEqual(resize, { ok: true, message: { t: "resize", id: "abcdefgh", cols: 100, rows: 40 } });
  assert.deepEqual(parseTerminalClientMessage(JSON.stringify({ t: "close", id: "abcdefgh" })), { ok: true, message: { t: "close", id: "abcdefgh" } });
});

test("malformed messages are rejected, never thrown", () => {
  assert.deepEqual(parseTerminalClientMessage("not json"), {
    ok: false, code: "invalid_message", message: "The terminal message is not JSON", id: null,
  });
  assert.equal(parseTerminalClientMessage(JSON.stringify({ t: "open", id: "bad id!", cwd: "/w", cols: 80, rows: 24 })).ok, false);
  assert.equal(parseTerminalClientMessage(JSON.stringify({ t: "open", id: "abcdefgh", cwd: "", cols: 80, rows: 24 })).code, "invalid_cwd");
  assert.equal(parseTerminalClientMessage(JSON.stringify({ t: "nope", id: "abcdefgh" })).code, "invalid_message");
});

test("cols/rows bounds reject zero, negatives and huge sizes", () => {
  assert.equal(normalizeTerminalSize(80, 24).cols, 80);
  assert.equal(normalizeTerminalSize(0, 24), null);
  assert.equal(normalizeTerminalSize(80, 0), null);
  assert.equal(normalizeTerminalSize(TERMINAL_LIMITS.maxCols + 1, 24), null);
  assert.equal(normalizeTerminalSize(80, TERMINAL_LIMITS.maxRows + 1), null);
  assert.equal(normalizeTerminalSize(80.5, 24), null);
  assert.equal(parseTerminalClientMessage(JSON.stringify({ t: "resize", id: "abcdefgh", cols: 1, rows: 24 })).code, "invalid_size");
});

test("binary frames round-trip ids and payloads byte for byte", () => {
  const payload = new TextEncoder().encode("héllo\r\n\x1b[31mred\x1b[0m");
  const frame = encodeTerminalFrame("abcdefgh", payload);
  const decoded = decodeTerminalFrame(frame);
  assert.equal(decoded.id, "abcdefgh");
  assert.deepEqual([...decoded.data], [...payload]);

  const empty = decodeTerminalFrame(encodeTerminalFrame("abcdefgh", new Uint8Array()));
  assert.equal(empty.data.length, 0);
});

test("truncated or malformed frames decode to null", () => {
  assert.equal(decodeTerminalFrame(new Uint8Array([])), null);
  assert.equal(decodeTerminalFrame(new Uint8Array([8])), null);
  assert.equal(decodeTerminalFrame(new Uint8Array([0, 1, 2])), null);
  assert.equal(decodeTerminalFrame(new Uint8Array([3, 0x61, 0x62, 0x63, 0x21])), null);
});

test("generated ids are unique enough and match the wire format", () => {
  const ids = new Set();
  for (let index = 0; index < 200; index += 1) ids.add(newTerminalId());
  assert.equal(ids.size, 200);
  for (const id of ids) assert.equal(isValidTerminalId(id), true, id);
});

test("server errors split into recover (new shell) and fatal (end input)", async () => {
  const { terminalErrorAction } = await import("./terminal-protocol.ts");
  for (const code of ["terminal_gone", "terminal_in_use", "terminal_exists", "terminal_not_open"]) {
    assert.equal(terminalErrorAction(code), "recover", code);
  }
  for (const code of [
    "too_many_terminals", "spawn_failed", "cwd_not_found", "cwd_not_directory", "cwd_outside_workspace",
    "frame_too_large", "output_overflow", "disconnected", "invalid_message", "invalid_size", "invalid_cwd",
    "invalid_terminal_id", "terminal_unsupported",
  ]) {
    assert.equal(terminalErrorAction(code), "fatal", code);
  }
});
