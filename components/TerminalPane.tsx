"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import { ChevronDown, ClipboardPaste, Keyboard, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useTheme } from "@/hooks/useTheme";
import { TerminalClient, type TerminalClientStatus } from "@/lib/terminal-client";
import { newTerminalId, terminalErrorAction } from "@/lib/terminal-protocol";
import { asBracketedPaste } from "@/lib/terminal-input";
import type { TerminalMainTab } from "./main-tabs";

interface Props {
  tab: TerminalMainTab;
  /** Only the active terminal fits itself to its container. */
  active: boolean;
  /** Why this pane cannot run (SSE transport, unsupported host), or null. */
  blocked?: string | null;
  /** A fresh shell replaced the saved one: persist its id so a reload reattaches it. */
  onTerminalIdChange?: (terminalId: string) => void;
}

/** Coarse pointers (phones, tablets) have no Esc/Tab/arrow keys on the soft keyboard. */
function coarsePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(pointer: coarse)").matches;
}

interface TerminalColors {
  background: string;
  foreground: string;
  cursor: string;
  selection: string;
  font: string;
}

function themeColors(): TerminalColors {
  const styles = getComputedStyle(document.documentElement);
  const read = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback;
  return {
    // xterm paints on a canvas, so CSS variables must be resolved here. `--bg`
    // is the chat/file-viewer canvas: near black or near white per theme.
    background: read("--bg", "#000000"),
    foreground: read("--text", "#e7e5e4"),
    cursor: read("--accent", "#f59e0b"),
    selection: read("--bg-selected", "#44403c"),
    font: read("--font-mono", "ui-monospace, SFMono-Regular, Menlo, monospace"),
  };
}

// xterm's built-in ANSI palette is tuned for dark backgrounds: white (7) all
// but disappears on a light one. Both palettes are explicit so a theme switch
// replaces them instead of merging leftovers.
const DARK_ANSI = {
  black: "#000000", red: "#cd0000", green: "#00cd00", yellow: "#cdcd00",
  blue: "#0000ee", magenta: "#cd00cd", cyan: "#00cdcd", white: "#e5e5e5",
  brightBlack: "#7f7f7f", brightRed: "#ff0000", brightGreen: "#00ff00", brightYellow: "#ffff00",
  brightBlue: "#5c5cff", brightMagenta: "#ff00ff", brightCyan: "#00ffff", brightWhite: "#ffffff",
};
const LIGHT_ANSI = {
  black: "#000000", red: "#cd3131", green: "#0a7d00", yellow: "#7a6b00",
  blue: "#0451a5", magenta: "#bc05bc", cyan: "#0b6f86", white: "#555555",
  brightBlack: "#666666", brightRed: "#cd3131", brightGreen: "#0f8c00", brightYellow: "#8a7a00",
  brightBlue: "#0451a5", brightMagenta: "#bc05bc", brightCyan: "#0b6f86", brightWhite: "#777777",
};

function xtermTheme(colors: TerminalColors, isDark: boolean) {
  return {
    background: colors.background,
    foreground: colors.foreground,
    cursor: colors.cursor,
    selectionBackground: colors.selection,
    ...(isDark ? DARK_ANSI : LIGHT_ANSI),
  };
}

function ctrlSequence(data: string): string | null {
  if (data.length !== 1) return null;
  const code = data.toUpperCase().charCodeAt(0);
  if (code >= 64 && code <= 95) return String.fromCharCode(code & 0x1f);
  if (data === "?") return "\x7f";
  return null;
}

/**
 * One device-local shell. xterm is the emulator; `TerminalClient` owns the
 * socket and the reconnect grace. The pane is mounted for as long as its tab
 * exists (hidden panes stay mounted so scroll and running programs survive a
 * tab switch); unmounting closes the shell.
 */
export function TerminalPane({ tab, active, blocked = null, onTerminalIdChange }: Props) {
  const { t } = useI18n();
  // xterm paints its own canvas; follow theme switches at runtime.
  const { theme, isDark } = useTheme();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const clientRef = useRef<TerminalClient | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const stickyCtrlRef = useRef(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  // The shell this pane is actually attached to: a restored or collided id can
  // be replaced once (attached elsewhere, or its grace expired).
  const activeIdRef = useRef(tab.terminalId);
  // The mount opens this id; a recovery moves `activeIdRef` without remounting,
  // so the effect must not depend on the (now mutable) `tab.terminalId`.
  const mountTerminalIdRef = useRef(tab.terminalId);
  const restartedRef = useRef(false);
  // A restored tab starts with an empty emulator and asks for the recent output.
  const needsReplayRef = useRef(tab.resume === true);
  const onIdChangeRef = useRef(onTerminalIdChange);
  onIdChangeRef.current = onTerminalIdChange;
  // A restored tab's first attach can race the old page's socket close: retry
  // once before deciding the shell belongs to another window.
  const attachRetriedRef = useRef(false);
  const [status, setStatus] = useState<TerminalClientStatus>("connecting");
  const [notice, setNotice] = useState<string | null>(null);
  const [exited, setExited] = useState(false);
  const [keysOpen, setKeysOpen] = useState(() => coarsePointer());
  const [stickyCtrl, setStickyCtrl] = useState(false);
  const exitedRef = useRef(exited);
  exitedRef.current = exited;

  const writeDim = useCallback((text: string) => {
    termRef.current?.write(`\r\n\x1b[2m${text}\x1b[0m\r\n`);
  }, []);

  useEffect(() => {
    if (blocked) return;
    const container = containerRef.current;
    if (!container) return;
    let disposed = false;
    let observer: ResizeObserver | null = null;
    let detachResize: (() => void) | null = null;
    let attachRetryTimer: ReturnType<typeof setTimeout> | null = null;

    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
      ]);
      if (disposed) return;
      const colors = themeColors();
      const term = new Terminal({
        convertEol: false,
        cursorBlink: true,
        scrollback: 5000,
        fontSize: 13,
        fontFamily: colors.font,
        letterSpacing: 0,
        lineHeight: 1.1,
        theme: xtermTheme(colors, isDark),
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(container);
      termRef.current = term;
      fitRef.current = fit;
      try {
        fit.fit();
      } catch {
        // A zero-size mount (hidden or still laying out) fits on the next resize.
      }

      // Ctrl+C with a selection is the browser's copy, as in a desktop terminal.
      term.attachCustomKeyEventHandler((event) => !(
        event.type === "keydown"
        && (event.ctrlKey || event.metaKey)
        && !event.shiftKey
        && event.key.toLowerCase() === "c"
        && term.hasSelection()
      ));

      const client = new TerminalClient({
        onStatus: (next) => {
          if (!disposed) setStatus(next);
        },
        onOutput: (id, data) => {
          if (id !== activeIdRef.current) return;
          term.write(data);
        },
        onReady: (_id, _pid, resumed) => {
          if (disposed) return;
          restartedRef.current = false;
          setNotice(null);
          setExited(false);
          // A replay paints the screen above this line; only a same-page
          // reconnect (history already on screen) gets the note.
          if (resumed && !needsReplayRef.current) writeDim(t("terminal.reconnected"));
          needsReplayRef.current = false;
          // A new terminal (or a restored one) is ready to take typing.
          if (activeRef.current) term.focus();
        },
        onExit: (id, code) => {
          if (disposed || id !== activeIdRef.current) return;
          setExited(true);
          writeDim(code === 0 ? t("terminal.exited") : t("terminal.exitedCode", { code }));
        },
        onError: (id, code, message) => {
          if (disposed) return;
          if (id && id !== activeIdRef.current) return;
          // A restored tab asks to reattach. A shell that ended, is owned by
          // another browser tab, or was recreated first by another page gets a
          // fresh one in the same cwd — under a new id.
          if (id === activeIdRef.current && terminalErrorAction(code) === "recover" && !restartedRef.current) {
            // Reload race: the old page's socket may not have closed yet, so
            // "in use" can be this very tab. One delayed attach decides it.
            if (code === "terminal_in_use" && needsReplayRef.current && !attachRetriedRef.current) {
              attachRetriedRef.current = true;
              attachRetryTimer = setTimeout(() => {
                if (disposed) return;
                client.open(activeIdRef.current, tab.cwd, term.cols, term.rows, { attach: true, replay: true });
              }, 500);
              return;
            }
            restartedRef.current = true;
            const nextId = newTerminalId();
            client.forget(id);
            activeIdRef.current = nextId;
            onIdChangeRef.current?.(nextId);
            needsReplayRef.current = false;
            client.open(nextId, tab.cwd, term.cols, term.rows, { fresh: true });
            writeDim(t(code === "terminal_gone" ? "terminal.restarted" : "terminal.inUse"));
            return;
          }
          // Any other refusal (the cap, spawn/cwd errors) leaves this pane
          // without a shell: say why and stop sending keystrokes at it.
          client.drop(id);
          setExited(true);
          setNotice(message);
          writeDim(message);
        },
      });
      clientRef.current = client;
      client.open(mountTerminalIdRef.current, tab.cwd, term.cols, term.rows, {
        attach: needsReplayRef.current,
        replay: needsReplayRef.current,
      });
      if (activeRef.current) requestAnimationFrame(() => term.focus());
      term.onData((data) => {
        if (exitedRef.current) return;
        if (stickyCtrlRef.current) {
          stickyCtrlRef.current = false;
          setStickyCtrl(false);
          client.write(activeIdRef.current, ctrlSequence(data) ?? data);
          return;
        }
        client.write(activeIdRef.current, data);
      });

      const fitNow = () => {
        if (disposed || exitedRef.current || !activeRef.current) return;
        try {
          fit.fit();
        } catch {
          return;
        }
        if (term.cols >= 2 && term.rows >= 1) client.resize(activeIdRef.current, term.cols, term.rows);
      };
      observer = new ResizeObserver(() => fitNow());
      observer.observe(container);
      const handleWindowResize = () => fitNow();
      window.addEventListener("resize", handleWindowResize);
      detachResize = () => window.removeEventListener("resize", handleWindowResize);
    })();

    return () => {
      disposed = true;
      if (attachRetryTimer) clearTimeout(attachRetryTimer);
      observer?.disconnect();
      detachResize?.();
      clientRef.current?.dispose();
      clientRef.current = null;
      termRef.current?.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // The shell id is captured at mount (a recovery moves `activeIdRef`); cwd is
    // fixed at open. A terminalId update must not dispose and relaunch the pane.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blocked, tab.cwd]);

  // A theme switch changes the CSS tokens; the canvas needs the new colors too.
  useEffect(() => {
    const term = termRef.current;
    if (term) term.options.theme = xtermTheme(themeColors(), isDark);
  }, [theme, isDark]);

  // Coming back to a hidden pane re-fits it: its container had no meaningful
  // size while it was inactive, and the shell needs the new cols/rows.
  useEffect(() => {
    if (!active || blocked) return;
    const frame = requestAnimationFrame(() => {
      const term = termRef.current;
      const fit = fitRef.current;
      if (!term || !fit) return;
      try {
        fit.fit();
      } catch {
        return;
      }
      if (term.cols >= 2 && term.rows >= 1) clientRef.current?.resize(activeIdRef.current, term.cols, term.rows);
      term.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [active, blocked]);

  const send = useCallback((data: string) => {
    // The same id and exit guard as xterm's own input: the key row and paste
    // must follow a recovered shell's new id and never feed a dead pane.
    if (exitedRef.current) return;
    clientRef.current?.write(activeIdRef.current, data);
    termRef.current?.focus();
  }, []);

  const paste = useCallback(async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) send(asBracketedPaste(text));
    } catch {
      // Clipboard permission denied: nothing to paste.
    }
  }, [send]);

  const toggleStickyCtrl = useCallback(() => {
    stickyCtrlRef.current = !stickyCtrlRef.current;
    setStickyCtrl(stickyCtrlRef.current);
    termRef.current?.focus();
  }, []);

  if (blocked) {
    return (
      <div className="terminal-pane terminal-blocked" role="note">
        <div className="terminal-blocked-inner">
          <Keyboard size={18} aria-hidden="true" />
          <p>{blocked}</p>
        </div>
      </div>
    );
  }

  const connecting = status !== "open" && !exited && notice === null;

  return (
    <div className="terminal-pane" data-exited={exited ? "true" : undefined}>
      <div className="terminal-header">
        <span className="terminal-cwd" title={tab.cwd}>{tab.cwd}</span>
        <span className="terminal-state" aria-live="polite">
          {connecting ? t("terminal.connecting") : exited ? t("terminal.closed") : t("terminal.connected")}
        </span>
        <button
          type="button"
          className="terminal-icon-button"
          onClick={() => setKeysOpen((open) => !open)}
          title={t("terminal.toggleKeys")}
          aria-label={t("terminal.toggleKeys")}
          aria-pressed={keysOpen}
        >
          {keysOpen ? <ChevronDown size={13} aria-hidden="true" /> : <Keyboard size={13} aria-hidden="true" />}
        </button>
      </div>
      <div ref={containerRef} className="terminal-screen" />
      {keysOpen && (
        <div className="terminal-keys" role="toolbar" aria-label={t("terminal.keys")}>
          <button type="button" onClick={() => send("\x1b")}>Esc</button>
          <button type="button" onClick={() => send("\t")}>Tab</button>
          <button
            type="button"
            className={stickyCtrl ? "is-on" : undefined}
            aria-pressed={stickyCtrl}
            onClick={toggleStickyCtrl}
            title={t("terminal.stickyCtrlHint")}
          >Ctrl</button>
          <button type="button" onClick={() => send("\x03")}>^C</button>
          <button type="button" onClick={() => send("\x1b[A")} aria-label={t("terminal.arrowUp")}>↑</button>
          <button type="button" onClick={() => send("\x1b[B")} aria-label={t("terminal.arrowDown")}>↓</button>
          <button type="button" onClick={() => send("\x1b[D")} aria-label={t("terminal.arrowLeft")}>←</button>
          <button type="button" onClick={() => send("\x1b[C")} aria-label={t("terminal.arrowRight")}>→</button>
          <button type="button" onClick={() => void paste()}>
            <ClipboardPaste size={13} aria-hidden="true" /> {t("terminal.paste")}
          </button>
          <button type="button" className="terminal-keys-hide" onClick={() => setKeysOpen(false)} aria-label={t("terminal.hideKeys")}>
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
