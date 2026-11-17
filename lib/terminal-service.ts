/**
 * Device-local terminal shells (handoff B).
 *
 * One WebSocket (`/api/terminal/link`, `app/api/terminal/link/route.ts`) per
 * browser tab that opened a terminal; each shell is a Bun PTY spawned in the
 * workspace the tab belongs to. Nothing here is durable: a shell lives only as
 * long as its PTY, dies with the tab, after the reconnect grace (2 min) or after
 * `idleMs` (30 min) without input or output, and never touches the host daemon
 * or a database.
 *
 * Server-only: imports `Bun.spawn`, `sanitizeProjectCommandEnvironment` and the
 * workspace allow-list. The browser only sees `lib/terminal-protocol.ts`.
 */

import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { getConfigAgentRoots, getAllowedFileRoots, isPathWithinRoots, normalizeSlashes } from "./file-access";
import { createChildProcessEnvironment } from "./project-command-env";
import {
  decodeTerminalFrame,
  encodeTerminalFrame,
  parseTerminalClientMessage,
  TERMINAL_LIMITS,
  type TerminalErrorMessage,
  type TerminalErrorCode,
  type TerminalExitMessage,
  type TerminalServerMessage,
} from "./terminal-protocol";
import { requestOwner } from "./web-auth";

/** Mutable so tests can shorten or tighten the limits. */
export const terminalLimits = {
  maxTerminals: TERMINAL_LIMITS.maxTerminals as number,
  graceMs: TERMINAL_LIMITS.graceMs as number,
  idleMs: 30 * 60_000,
  /** Output queued per shell while its socket is congested or gone; past it the shell ends. */
  pendingBytes: 4 * 1024 * 1024,
  /** Recent output kept so a restored tab (fresh emulator) can replay its prompt and screen. */
  replayBytes: 256 * 1024,
  /** Output queued across every shell of this server process. */
  totalPendingBytes: 64 * 1024 * 1024,
  /** Above this much unsent socket data, output waits for `drain` instead of growing the socket buffer. */
  bufferedHighWater: 1024 * 1024,
  /** Longest single user frame we write to a PTY. */
  maxInputBytes: TERMINAL_LIMITS.maxFrameBytes as number,
};

/** Workspace roots a terminal may start in. Mutable so tests need no daemon or session list. */
export const terminalCwdPolicy = {
  roots: async (): Promise<Set<string>> => {
    const roots = await getAllowedFileRoots();
    // The browser may view omp's own config/agent files through /api/files, but
    // a shell there would read the credentials those roots exist to protect.
    return new Set([...roots].filter((root) => !isPathWithinRoots(root, new Set(getConfigAgentRoots()))));
  },
};

/** What Bun keeps on a terminal socket; `server/app.ts` dispatches on `kind`. */
export interface TerminalSocketData {
  kind: "terminal";
  /** The web session that opened it (`requestOwner`), so a reconnect keeps only its own shells. */
  owner: string;
}

/** The part of Bun's ServerWebSocket the terminal handler uses, so tests drive it with a plain object. */
export interface TerminalSocket {
  readonly data: TerminalSocketData;
  send(data: string | Uint8Array): number;
  close(code?: number, reason?: string): void;
  getBufferedAmount?: () => number;
}

interface TerminalSession {
  id: string;
  owner: string;
  cwd: string;
  cols: number;
  rows: number;
  pid: number;
  proc: Bun.Subprocess;
  socket: TerminalSocket | null;
  /** Output not yet written to a socket (congested or detached), in arrival order. */
  pending: Uint8Array[];
  pendingBytes: number;
  /** Recent output, including what was already sent, for a restored tab's replay. */
  replay: Uint8Array[];
  replayBytes: number;
  graceTimer: NodeJS.Timeout | undefined;
  idleTimer: NodeJS.Timeout | undefined;
  /** Ended (exit, close, kill); late output and exit notifications are dropped. */
  done: boolean;
}

interface TerminalRegistry {
  byOwner: Map<string, Map<string, TerminalSession>>;
  pendingBytes: number;
}

declare global {
  var __ompTerminals: TerminalRegistry | undefined;
  var __ompTerminalExitHook: boolean | undefined;
}

/** Sockets whose close has been handled: a spawn resolved after that must not attach to a dead socket. */
const closedSockets = new WeakSet<TerminalSocket>();

function registry(): TerminalRegistry {
  if (!globalThis.__ompTerminals) globalThis.__ompTerminals = { byOwner: new Map(), pendingBytes: 0 };
  return globalThis.__ompTerminals;
}

function ownerSessions(owner: string): Map<string, TerminalSession> {
  const byOwner = registry().byOwner;
  let sessions = byOwner.get(owner);
  if (!sessions) {
    sessions = new Map();
    byOwner.set(owner, sessions);
  }
  return sessions;
}

function send(socket: TerminalSocket | null, message: TerminalServerMessage): void {
  if (!socket) return;
  try {
    socket.send(JSON.stringify(message));
  } catch {
    // A closed socket's send throws; the close handler already detached its shells.
  }
}

function errorMessage(id: string, code: TerminalErrorCode, message: string): TerminalErrorMessage {
  return { t: "error", id, code, message };
}

function appendReplay(session: TerminalSession, chunk: Uint8Array): void {
  session.replay.push(chunk);
  session.replayBytes += chunk.length;
  while (session.replayBytes > terminalLimits.replayBytes && session.replay.length > 1) {
    const dropped = session.replay.shift();
    if (!dropped) break;
    session.replayBytes -= dropped.length;
  }
}

function unbuffer(session: TerminalSession): void {
  if (session.pendingBytes === 0) return;
  registry().pendingBytes -= session.pendingBytes;
  session.pending = [];
  session.pendingBytes = 0;
}

function clearReplay(session: TerminalSession): void {
  session.replay = [];
  session.replayBytes = 0;
}

function forget(session: TerminalSession): void {
  clearTimeout(session.graceTimer);
  clearTimeout(session.idleTimer);
  session.graceTimer = undefined;
  session.idleTimer = undefined;
  unbuffer(session);
  clearReplay(session);
  const sessions = registry().byOwner.get(session.owner);
  sessions?.delete(session.id);
  if (sessions && sessions.size === 0) registry().byOwner.delete(session.owner);
}

function endSession(session: TerminalSession, code: number, notify: TerminalSocket | null): void {
  if (session.done) return;
  session.done = true;
  const socket = notify ?? session.socket;
  session.socket = null;
  forget(session);
  const exit: TerminalExitMessage = { t: "exit", id: session.id, code };
  send(socket, exit);
}

/** Kill the PTY and its foreground process group; close() hangs up the pty even when kill is ignored. */
function killProcess(session: TerminalSession): void {
  try {
    session.proc.kill();
  } catch {
    // already gone
  }
  try {
    session.proc.terminal?.close();
  } catch {
    // already closed
  }
}

function stopSession(session: TerminalSession, code: number, reason: string, notify = true): void {
  if (session.done) return;
  const socket = notify ? session.socket : null;
  session.done = true;
  session.socket = null;
  forget(session);
  if (socket) {
    send(socket, errorMessage(session.id, reason === "idle" ? "terminal_gone" : "output_overflow",
      reason === "idle" ? "The terminal closed after inactivity." : "The terminal produced more output than it could deliver."));
    send(socket, { t: "exit", id: session.id, code });
  }
  killProcess(session);
}

function touchIdle(session: TerminalSession): void {
  clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    // Only an idle shell (no input or output for idleMs) is closed.
    stopSession(session, 0, "idle");
  }, terminalLimits.idleMs);
  session.idleTimer.unref?.();
}

function socketCongested(socket: TerminalSocket | null): boolean {
  if (!socket) return true;
  return (socket.getBufferedAmount?.() ?? 0) > terminalLimits.bufferedHighWater;
}

function flush(session: TerminalSession): void {
  const socket = session.socket;
  if (!socket || session.done || session.pending.length === 0) return;
  if (socketCongested(socket)) return;
  const pending = session.pending;
  session.pending = [];
  session.pendingBytes = 0;
  registry().pendingBytes -= pending.reduce((total, chunk) => total + chunk.length, 0);
  for (let index = 0; index < pending.length; index += 1) {
    try {
      socket.send(encodeTerminalFrame(session.id, pending[index]));
    } catch {
      // Keep the chunks that did not go out, in order, for the next drain.
      queueOutput(session, pending.slice(index));
      return;
    }
  }
}

function queueOutput(session: TerminalSession, chunks: Uint8Array[]): void {
  const bytes = chunks.reduce((total, chunk) => total + chunk.length, 0);
  if (session.pendingBytes + bytes > terminalLimits.pendingBytes) {
    stopSession(session, 1, "output_overflow");
    return;
  }
  if (registry().pendingBytes + bytes > terminalLimits.totalPendingBytes) {
    stopSession(session, 1, "output_overflow");
    return;
  }
  session.pending.push(...chunks);
  session.pendingBytes += bytes;
  registry().pendingBytes += bytes;
}

function emitOutput(session: TerminalSession, chunk: Uint8Array): void {
  if (session.done || chunk.length === 0) return;
  touchIdle(session);
  appendReplay(session, chunk);
  const socket = session.socket;
  if (!socket) {
    queueOutput(session, [chunk]);
    return;
  }
  // Recover queued output as soon as the socket has room again, even when no
  // drain callback arrives for it.
  if (session.pending.length > 0) flush(session);
  if (socketCongested(socket)) {
    queueOutput(session, [chunk]);
    return;
  }
  try {
    socket.send(encodeTerminalFrame(session.id, chunk));
  } catch {
    queueOutput(session, [chunk]);
  }
}

function defaultShell(): string | null {
  const configured = process.env.SHELL;
  if (configured && path.isAbsolute(configured) && existsSync(configured)) return configured;
  for (const candidate of ["/bin/bash", "/bin/zsh", "/bin/sh"]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** A cwd inside a workspace root (and outside omp's own config roots), canonicalized, or null. */
export function validateTerminalCwd(cwd: string, roots: Set<string>): string | null {
  if (!path.isAbsolute(cwd)) return null;
  let real: string;
  try {
    real = normalizeSlashes(realpathSync(cwd));
  } catch {
    return null;
  }
  if (!isPathWithinRoots(real, roots)) return null;
  try {
    if (!statSync(real).isDirectory()) return null;
  } catch {
    return null;
  }
  return real;
}

async function spawnTerminal(
  socket: TerminalSocket,
  id: string,
  cwd: string,
  cols: number,
  rows: number,
): Promise<void> {
  if (process.platform === "win32") {
    send(socket, errorMessage(id, "terminal_unsupported", "Terminals are not supported on this host."));
    return;
  }
  const owner = socket.data.owner;
  const sessions = ownerSessions(owner);
  if (sessions.size >= terminalLimits.maxTerminals) {
    send(socket, errorMessage(id, "too_many_terminals", `At most ${terminalLimits.maxTerminals} terminals can run at once.`));
    return;
  }
  const roots = await terminalCwdPolicy.roots();
  const resolvedCwd = validateTerminalCwd(cwd, roots);
  if (!resolvedCwd) {
    send(socket, errorMessage(id, "cwd_outside_workspace", "The terminal must start inside a workspace on this machine."));
    return;
  }
  const shell = defaultShell();
  if (!shell) {
    send(socket, errorMessage(id, "terminal_unsupported", "No shell was found on this host."));
    return;
  }
  // The web session that owns this socket may have reconnected while the cwd was
  // resolving: reuse the fresh map so the cap and the registry agree.
  const current = ownerSessions(owner);
  if (closedSockets.has(socket)) return;
  if (current.has(id)) {
    send(socket, errorMessage(id, "terminal_exists", "That terminal was already opened."));
    return;
  }
  if (current.size >= terminalLimits.maxTerminals) {
    send(socket, errorMessage(id, "too_many_terminals", `At most ${terminalLimits.maxTerminals} terminals can run at once.`));
    return;
  }

  let proc: Bun.Subprocess;
  try {
    proc = Bun.spawn([shell, "-l"], {
      cwd: resolvedCwd,
      env: createChildProcessEnvironment({
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        TERM_PROGRAM: "omp-web",
      }),
      terminal: {
        cols,
        rows,
        name: "xterm-256color",
        data: (_terminal, chunk) => {
          const session = registry().byOwner.get(owner)?.get(id);
          if (session) emitOutput(session, chunk);
        },
      },
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    send(socket, errorMessage(id, "spawn_failed", `The shell could not start: ${detail}`));
    return;
  }

  const session: TerminalSession = {
    id,
    owner,
    cwd: resolvedCwd,
    cols,
    rows,
    pid: proc.pid,
    proc,
    socket,
    pending: [],
    pendingBytes: 0,
    replay: [],
    replayBytes: 0,
    graceTimer: undefined,
    idleTimer: undefined,
    done: false,
  };
  current.set(id, session);
  touchIdle(session);
  send(socket, { t: "ready", id, pid: proc.pid, cols, rows, resumed: false });

  void proc.exited.then((code) => {
    // The socket may have changed (a reconnect) while the shell was running.
    endSession(session, code, session.socket);
  });
}

function attachTerminal(socket: TerminalSocket, id: string, replay: boolean): void {
  const session = registry().byOwner.get(socket.data.owner)?.get(id);
  if (!session || session.done) {
    send(socket, errorMessage(id, "terminal_gone", "The terminal ended while the connection was down."));
    return;
  }
  // A shell has one live owner. Another page (same browser session, another
  // tab) may not adopt a shell that is still attached: it starts its own.
  if (session.socket && session.socket !== socket) {
    send(socket, errorMessage(id, "terminal_in_use", "That terminal is open in another tab."));
    return;
  }
  clearTimeout(session.graceTimer);
  session.graceTimer = undefined;
  session.socket = socket;
  send(socket, { t: "ready", id, pid: session.pid, cols: session.cols, rows: session.rows, resumed: true });
  if (replay) {
    // A fresh emulator (restored tab): paint the recent screen instead of
    // leaving it blank until the next keypress. Queued output is inside the
    // ring, so dropping the queue here trades bytes older than `replayBytes`
    // for a duplicate-free screen. The ring survives, so every later restore
    // repaints too.
    unbuffer(session);
    for (const chunk of session.replay) {
      try {
        socket.send(encodeTerminalFrame(id, chunk));
      } catch {
        break;
      }
    }
  } else {
    flush(session);
  }
  touchIdle(session);
}

function inputBytes(socket: TerminalSocket, bytes: Uint8Array): void {
  const frame = decodeTerminalFrame(bytes);
  if (!frame) return;
  if (frame.data.length > terminalLimits.maxInputBytes) {
    send(socket, errorMessage(frame.id, "frame_too_large", "The terminal input frame is too large."));
    return;
  }
  const session = registry().byOwner.get(socket.data.owner)?.get(frame.id);
  if (!session || session.done || session.socket !== socket) {
    send(socket, errorMessage(frame.id, "terminal_not_open", "The terminal is not open on this connection."));
    return;
  }
  touchIdle(session);
  try {
    session.proc.terminal?.write(frame.data);
  } catch {
    // The pty closed; its exit notification follows.
  }
}

function detachSocket(socket: TerminalSocket): void {
  const sessions = registry().byOwner.get(socket.data.owner);
  if (!sessions) return;
  for (const session of sessions.values()) {
    if (session.socket !== socket) continue;
    session.socket = null;
    clearTimeout(session.graceTimer);
    session.graceTimer = setTimeout(() => {
      stopSession(session, 0, "gone", false);
    }, terminalLimits.graceMs);
    session.graceTimer.unref?.();
  }
}

/** Every triggered between the process's last tick and exit: shells die with the server. */
export function killAllTerminals(): void {
  for (const sessions of registry().byOwner.values()) {
    for (const session of [...sessions.values()]) {
      stopSession(session, 0, "shutdown", false);
    }
  }
  registry().byOwner.clear();
  registry().pendingBytes = 0;
}

function installExitHook(): void {
  if (globalThis.__ompTerminalExitHook) return;
  globalThis.__ompTerminalExitHook = true;
  process.once("exit", killAllTerminals);
}

/** `GET /api/terminal/link`: bind the socket to its web session before the upgrade. */
export function handleTerminalUpgrade(request: Request, upgrade: (data: TerminalSocketData) => boolean): Response | undefined {
  installExitHook();
  const data: TerminalSocketData = { kind: "terminal", owner: requestOwner(request) };
  return upgrade(data) ? undefined : Response.json({ error: "The terminal link is a WebSocket", code: "upgrade_required" }, { status: 426 });
}

/** Bun's `websocket` handlers for terminal sockets (`server/app.ts` dispatches on `ws.data.kind`). */
export const terminalLink = {
  open(): void {
    installExitHook();
  },

  message(ws: TerminalSocket, data: string | Uint8Array): void {
    if (typeof data !== "string") {
      inputBytes(ws, data);
      return;
    }
    const parsed = parseTerminalClientMessage(data);
    if (!parsed.ok) {
      send(ws, errorMessage(parsed.id ?? "", parsed.code, parsed.message));
      return;
    }
    const message = parsed.message;
    if (message.t === "open") {
      const existing = registry().byOwner.get(ws.data.owner)?.get(message.id);
      if (existing) {
        if (!message.attach) {
          send(ws, errorMessage(message.id, "terminal_exists", "That terminal is already open."));
          return;
        }
        attachTerminal(ws, message.id, message.replay === true);
        return;
      }
      if (message.attach) {
        send(ws, errorMessage(message.id, "terminal_gone", "The terminal ended while the connection was down."));
        return;
      }
      void spawnTerminal(ws, message.id, message.cwd, message.cols, message.rows);
      return;
    }
    const session = registry().byOwner.get(ws.data.owner)?.get(message.id);
    if (!session || session.done || session.socket !== ws) {
      send(ws, errorMessage(message.id, "terminal_not_open", "The terminal is not open on this connection."));
      return;
    }
    if (message.t === "resize") {
      session.cols = message.cols;
      session.rows = message.rows;
      try {
        session.proc.terminal?.resize(message.cols, message.rows);
      } catch {
        // exit notification follows
      }
      touchIdle(session);
      return;
    }
    // close: the tab is gone, so the shell ends now rather than after the grace.
    stopSession(session, 0, "close", false);
  },

  /** Bun wrote out what it had queued: deliver what waited for room. */
  drain(ws: TerminalSocket): void {
    const sessions = registry().byOwner.get(ws.data.owner);
    if (!sessions) return;
    for (const session of sessions.values()) {
      if (session.socket === ws) flush(session);
    }
  },

  /** The socket is gone (reload, sleep, network): keep each shell through `graceMs` so a reconnect can reattach. */
  close(ws: TerminalSocket): void {
    closedSockets.add(ws);
    detachSocket(ws);
  },
};
