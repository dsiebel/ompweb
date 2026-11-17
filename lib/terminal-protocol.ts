/**
 * Wire contract for the terminal socket (`/api/terminal/link`).
 *
 * Terminals are device-local shells: one WebSocket per browser tab that opened
 * one, text frames carrying JSON control messages, binary frames carrying
 * keystrokes and PTY output. A binary frame is `[idLength][id][payload]`, so up
 * to `TERMINAL_LIMITS.maxTerminals` shells share one socket without a JSON or
 * base64 round trip per chunk of a `yes`-style stream.
 *
 * Pure and client-safe: imported by the server service, the browser client and
 * their tests.
 */

import { isRecord } from "./type-guards";

export const TERMINAL_LINK_PATH = "/api/terminal/link";

/** Client-generated ids, which also name the tab (`terminal:<id>`). */
export const TERMINAL_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export const TERMINAL_LIMITS = {
  /** Concurrent live shells per browser session (its web session, so a reconnect cannot bypass it). */
  maxTerminals: 4,
  minCols: 2,
  maxCols: 1000,
  minRows: 1,
  maxRows: 500,
  /** Longest `cwd` a client may name; validated against the workspace roots server-side. */
  maxCwdLength: 4096,
  /** Longest single binary frame either way (a paste, or one PTY chunk). */
  maxFrameBytes: 1024 * 1024,
  /** How long the server keeps a shell whose socket is gone (and the browser keeps redialling). */
  graceMs: 120_000,
} as const;

export interface TerminalReadyMessage {
  t: "ready";
  id: string;
  pid: number;
  cols: number;
  rows: number;
  /** True when this reattached a shell kept through a reconnect, not a new one. */
  resumed: boolean;
}

export interface TerminalExitMessage {
  t: "exit";
  id: string;
  code: number;
}

export interface TerminalErrorMessage {
  t: "error";
  /** Empty for an error that concerns the socket, not one shell. */
  id: string;
  code: TerminalErrorCode;
  message: string;
}

export type TerminalServerMessage = TerminalReadyMessage | TerminalExitMessage | TerminalErrorMessage;

/** What a pane should do with a server error: replace the shell, or end input. */
export type TerminalErrorAction = "recover" | "fatal";

const RECOVERABLE_TERMINAL_ERRORS: ReadonlySet<string> = new Set([
  "terminal_gone",
  "terminal_in_use",
  "terminal_exists",
  "terminal_not_open",
]);

export function terminalErrorAction(code: string): TerminalErrorAction {
  return RECOVERABLE_TERMINAL_ERRORS.has(code) ? "recover" : "fatal";
}

export type TerminalErrorCode =
  | "invalid_message"
  | "invalid_terminal_id"
  | "invalid_size"
  | "invalid_cwd"
  | "cwd_not_found"
  | "cwd_not_directory"
  | "cwd_outside_workspace"
  | "frame_too_large"
  | "too_many_terminals"
  | "terminal_exists"
  | "terminal_gone"
  | "terminal_in_use"
  | "terminal_not_open"
  | "terminal_unsupported"
  | "spawn_failed"
  | "output_overflow";

export interface TerminalOpenMessage {
  t: "open";
  id: string;
  cwd: string;
  cols: number;
  rows: number;
  /** Reattach a shell kept through the reconnect grace; never spawn a new one. */
  attach?: boolean;
  /** With `attach`: replay the shell's recent output into a fresh emulator (a restored tab). */
  replay?: boolean;
}

export interface TerminalResizeMessage {
  t: "resize";
  id: string;
  cols: number;
  rows: number;
}

export interface TerminalCloseMessage {
  t: "close";
  id: string;
}

export type TerminalClientMessage = TerminalOpenMessage | TerminalResizeMessage | TerminalCloseMessage;

export type TerminalParseResult =
  | { ok: true; message: TerminalClientMessage }
  | { ok: false; code: TerminalErrorCode; message: string; id: string | null };

export function isValidTerminalId(value: unknown): value is string {
  return typeof value === "string" && TERMINAL_ID_RE.test(value);
}

/** A client-side id (insecure LAN origins have no `crypto.randomUUID`), matching `TERMINAL_ID_RE`. */
export function newTerminalId(): string {
  return `${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`;
}

/** A cols/rows pair inside the bounds, or null. */
export function normalizeTerminalSize(cols: unknown, rows: unknown): { cols: number; rows: number } | null {
  if (!Number.isInteger(cols) || !Number.isInteger(rows)) return null;
  const c = cols as number;
  const r = rows as number;
  if (c < TERMINAL_LIMITS.minCols || c > TERMINAL_LIMITS.maxCols) return null;
  if (r < TERMINAL_LIMITS.minRows || r > TERMINAL_LIMITS.maxRows) return null;
  return { cols: c, rows: r };
}

const invalid = (code: TerminalErrorCode, message: string, id: string | null = null): TerminalParseResult =>
  ({ ok: false, code, message, id });

/** Parse one text frame from the browser. Never throws. */
export function parseTerminalClientMessage(raw: string): TerminalParseResult {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return invalid("invalid_message", "The terminal message is not JSON");
  }
  if (!isRecord(value)) return invalid("invalid_message", "The terminal message is not an object");
  const id = isValidTerminalId(value.id) ? value.id : null;
  if (!id) return invalid("invalid_terminal_id", "The terminal id is missing or malformed");

  switch (value.t) {
    case "open": {
      if (typeof value.cwd !== "string" || value.cwd === "" || value.cwd.length > TERMINAL_LIMITS.maxCwdLength) {
        return invalid("invalid_cwd", "The working directory is missing or too long", id);
      }
      const size = normalizeTerminalSize(value.cols, value.rows);
      if (!size) return invalid("invalid_size", "The terminal size is out of range", id);
      const replay = value.replay === true;
      return {
        ok: true,
        message: { t: "open", id, cwd: value.cwd, ...size, attach: value.attach === true, ...(replay ? { replay: true } : {}) },
      };
    }
    case "resize": {
      const size = normalizeTerminalSize(value.cols, value.rows);
      if (!size) return invalid("invalid_size", "The terminal size is out of range", id);
      return { ok: true, message: { t: "resize", id, ...size } };
    }
    case "close":
      return { ok: true, message: { t: "close", id } };
    default:
      return invalid("invalid_message", "Unknown terminal message type", id);
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** One binary frame: `[idLength][id UTF-8][payload]`. */
export function encodeTerminalFrame(id: string, data: Uint8Array): Uint8Array {
  const idBytes = encoder.encode(id);
  if (idBytes.length === 0 || idBytes.length > 255) throw new Error("Terminal id does not fit a frame header");
  const frame = new Uint8Array(1 + idBytes.length + data.length);
  frame[0] = idBytes.length;
  frame.set(idBytes, 1);
  frame.set(data, 1 + idBytes.length);
  return frame;
}

/** Decode a binary frame; null for a truncated header or a malformed id. */
export function decodeTerminalFrame(bytes: Uint8Array): { id: string; data: Uint8Array } | null {
  if (bytes.length < 2) return null;
  const idLength = bytes[0];
  if (idLength === 0 || bytes.length < 1 + idLength) return null;
  const id = decoder.decode(bytes.subarray(1, 1 + idLength));
  if (!isValidTerminalId(id)) return null;
  return { id, data: bytes.subarray(1 + idLength) };
}
