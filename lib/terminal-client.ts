/**
 * Browser side of the terminal socket (`lib/terminal-service.ts`).
 *
 * One client per terminal pane, one WebSocket per client. A dropped socket is
 * redialled inside the server's reconnect grace (`resumeMs`) and each live
 * terminal is reattached by id, so a backgrounded phone keeps its shell. Once
 * the grace is over the pane is told the shell is gone.
 *
 * Keystrokes are binary frames (`encodeTerminalFrame`) and control messages are
 * JSON, matching `lib/terminal-protocol.ts`.
 */

import {
  decodeTerminalFrame,
  encodeTerminalFrame,
  TERMINAL_LIMITS,
  TERMINAL_LINK_PATH,
  type TerminalClientMessage,
  type TerminalServerMessage,
} from "./terminal-protocol";

export type TerminalClientStatus = "connecting" | "open" | "closed";

export interface TerminalClientEvents {
  onStatus(status: TerminalClientStatus): void;
  onOutput(id: string, data: Uint8Array): void;
  onReady(id: string, pid: number, resumed: boolean): void;
  onExit(id: string, code: number): void;
  onError(id: string, code: string, message: string): void;
}

export interface TerminalClientOptions {
  url?: string;
  /** Test seam: build the socket (the real one is `new WebSocket(url)`). */
  connect?: (url: string) => WebSocket;
  /** Keep redialling for this long without a socket; defaults to the server's grace. */
  resumeMs?: number;
  reconnectStartMs?: number;
  reconnectMaxMs?: number;
}

interface TerminalEntry {
  cwd: string;
  cols: number;
  rows: number;
  /** At least one open message went out; a redial must attach, never create. */
  sent: boolean;
  /** The next open must attach even though nothing was sent yet (a restored tab). */
  attachFirst: boolean;
  /** The next attach must also replay the shell's recent output (a fresh emulator). */
  replayNext: boolean;
}

function socketUrl(): string {
  const url = new URL(TERMINAL_LINK_PATH, window.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

export class TerminalClient {
  private readonly events: TerminalClientEvents;
  private readonly url: string;
  private readonly connect: (url: string) => WebSocket;
  private readonly resumeMs: number;
  private readonly reconnectStartMs: number;
  private readonly reconnectMaxMs: number;
  private readonly terminals = new Map<string, TerminalEntry>();
  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay: number;
  /** When the socket first went down without a replacement; null while connected or never dialled. */
  private downSince: number | null = null;
  private disposed = false;
  private status: TerminalClientStatus = "closed";

  constructor(events: TerminalClientEvents, options: TerminalClientOptions = {}) {
    this.events = events;
    this.url = options.url ?? socketUrl();
    this.connect = options.connect ?? ((url) => new WebSocket(url));
    this.resumeMs = options.resumeMs ?? TERMINAL_LIMITS.graceMs;
    this.reconnectStartMs = options.reconnectStartMs ?? 1_000;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 10_000;
    this.reconnectDelay = this.reconnectStartMs;
  }

  /**
   * Create (first call), reattach (after a reconnect or a restored tab) or
   * replace (`fresh`, for a shell that is gone or owned by another tab) one
   * shell.
   */
  open(id: string, cwd: string, cols: number, rows: number, options: { attach?: boolean; fresh?: boolean; replay?: boolean } = {}): void {
    if (this.disposed) return;
    const existing = this.terminals.get(id);
    if (existing) {
      existing.cwd = cwd;
      existing.cols = cols;
      existing.rows = rows;
      if (options.fresh) existing.sent = false;
      if (options.attach === true) existing.attachFirst = true;
      if (options.fresh) existing.attachFirst = false;
      if (options.replay === true) existing.replayNext = true;
      if (options.fresh) existing.replayNext = false;
    } else {
      this.terminals.set(id, {
        cwd, cols, rows, sent: false,
        attachFirst: options.attach === true,
        replayNext: options.replay === true,
      });
    }
    this.dial();
    const entry = this.terminals.get(id);
    if (!entry || !this.isOpen()) return;
    const attach = options.fresh ? false : (options.attach ?? (entry.sent || entry.attachFirst));
    const replay = attach && (options.replay === true || entry.replayNext);
    this.send({ t: "open", id, cwd: entry.cwd, cols: entry.cols, rows: entry.rows, attach, ...(replay ? { replay: true } : {}) });
    entry.sent = true;
    entry.attachFirst = false;
    entry.replayNext = false;
  }

  /** Stop tracking a shell without closing it (it belongs to another tab). */
  forget(id: string): void {
    this.terminals.delete(id);
  }

  /** Give up on a shell that can never be used: drop it and close an idle socket. */
  drop(id: string): void {
    this.terminals.delete(id);
    if (this.terminals.size === 0) this.shutdownSocket(1000);
  }

  write(id: string, data: string | Uint8Array): void {
    if (!this.isOpen() || !this.terminals.has(id)) return;
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    if (bytes.length === 0) return;
    this.socket?.send(encodeTerminalFrame(id, bytes));
  }

  resize(id: string, cols: number, rows: number): void {
    const entry = this.terminals.get(id);
    if (!entry) return;
    if (entry.cols === cols && entry.rows === rows) return;
    entry.cols = cols;
    entry.rows = rows;
    if (this.isOpen()) this.send({ t: "resize", id, cols, rows });
  }

  /** Close one shell now. The tab is gone, so there is nothing to keep through the grace. */
  close(id: string): void {
    this.terminals.delete(id);
    if (this.isOpen()) this.send({ t: "close", id });
    if (this.terminals.size === 0) this.shutdownSocket(1000);
  }

  dispose(): void {
    if (this.disposed) return;
    for (const id of this.terminals.keys()) {
      if (this.isOpen()) this.send({ t: "close", id });
    }
    this.terminals.clear();
    this.disposed = true;
    this.shutdownSocket(1000);
  }

  private isOpen(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN;
  }

  private send(message: TerminalClientMessage): void {
    try {
      this.socket?.send(JSON.stringify(message));
    } catch {
      // The close handler redials.
    }
  }

  private setStatus(status: TerminalClientStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.events.onStatus(status);
  }

  private dial(): void {
    if (this.disposed || this.socket) return;
    if (this.terminals.size === 0) return;
    clearTimeout(this.reconnectTimer ?? undefined);
    this.reconnectTimer = null;
    this.setStatus("connecting");
    let socket: WebSocket;
    try {
      socket = this.connect(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.binaryType = "arraybuffer";
    socket.onopen = () => {
      this.reconnectDelay = this.reconnectStartMs;
      this.downSince = null;
      // New shells are created, shells this client already opened are reattached.
      for (const [id, entry] of this.terminals) {
        const attach = entry.sent || entry.attachFirst;
        this.send({
          t: "open", id, cwd: entry.cwd, cols: entry.cols, rows: entry.rows, attach,
          ...(attach && entry.replayNext ? { replay: true } : {}),
        });
        entry.sent = true;
        entry.attachFirst = false;
        entry.replayNext = false;
      }
      this.setStatus("open");
    };
    socket.onmessage = (event) => this.receive(event.data);
    socket.onerror = () => {
      // onclose follows and owns the redial.
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.setStatus("closed");
      if (this.disposed || this.terminals.size === 0) return;
      const now = Date.now();
      this.downSince ??= now;
      if (now - this.downSince > this.resumeMs) {
        for (const id of [...this.terminals.keys()]) {
          this.terminals.delete(id);
          this.events.onError(id, "disconnected", "The terminal connection was lost.");
        }
        return;
      }
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.terminals.size === 0) return;
    clearTimeout(this.reconnectTimer ?? undefined);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.dial();
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.reconnectMaxMs);
  }

  private receive(data: unknown): void {
    if (typeof data === "string") {
      this.receiveMessage(data);
      return;
    }
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data instanceof Uint8Array ? data : null;
    if (!bytes) return;
    const frame = decodeTerminalFrame(bytes);
    if (!frame) return;
    this.events.onOutput(frame.id, frame.data);
  }

  private receiveMessage(raw: string): void {
    let message: TerminalServerMessage;
    try {
      message = JSON.parse(raw) as TerminalServerMessage;
    } catch {
      return;
    }
    if (!message || typeof message !== "object" || typeof message.t !== "string") return;
    switch (message.t) {
      case "ready":
        this.events.onReady(message.id, message.pid, message.resumed === true);
        return;
      case "exit":
        this.terminals.delete(message.id);
        this.events.onExit(message.id, message.code);
        if (this.terminals.size === 0) this.shutdownSocket(1000);
        return;
      case "error":
        this.events.onError(message.id, message.code, message.message);
        return;
      default:
        return;
    }
  }

  private shutdownSocket(code: number): void {
    clearTimeout(this.reconnectTimer ?? undefined);
    this.reconnectTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (!socket) {
      this.setStatus("closed");
      return;
    }
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      if (socket.readyState === WebSocket.CONNECTING) socket.close();
      else if (socket.readyState === WebSocket.OPEN) socket.close(code, "terminal closed");
    } catch {
      // already closed
    }
    this.setStatus("closed");
  }
}
