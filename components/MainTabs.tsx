"use client";

import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { MessageCircleQuestion, MessageSquareText, Plus, SquareTerminal, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { getFileIcon } from "./FileIcons";
import { RunningSessionIndicator, SidebarPortalMenu } from "./SessionSidebar-chrome";
import type { FileMainTab, MainTab, TerminalMainTab } from "./main-tabs";

/** One entry of the strip's "+" menu; `MainTabs` only renders them, `AppShell` owns the actions. */
export interface NewTabItem {
  id: string;
  label: string;
  icon?: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  /** Why the item is disabled, shown on hover. */
  title?: string;
}

interface Props {
  tabs: MainTab[];
  activeTabId: string | null;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  /** Tab label; chat tabs carry their own title, files their file name. */
  labelFor?: (tab: MainTab) => string;
  /** Session ids omp is running now: their chat tab shows the sidebar's spinner. */
  runningSessionIds?: ReadonlySet<string>;
  /** Running sessions blocked on a question: their chat tab shows the question icon. */
  awaitingInputSessionIds?: ReadonlySet<string>;
  /**
   * Sessions with unread notifications (a finished turn, a question, an error):
   * their chat tab shows a static dot and a bold title until opened.
   */
  attentionSessionIds?: ReadonlySet<string>;
  /** Toolbar for the active file tab (mention, copy, download, close all...). */
  fileActions?: ReactNode;
  /**
   * The chat body. Kept mounted (hidden) while a file tab is active so the
   * live stream, composer draft and @-mention inserts survive tab switches.
   */
  chat: ReactNode;
  /**
   * Renders one file tab's viewer. Every file tab stays mounted (hidden while
   * inactive) so a tab switch keeps its rendered content and scroll position.
   */
  renderFile: (tab: FileMainTab, active: boolean) => ReactNode;
  /** Renders one terminal tab. Terminals stay mounted like file tabs; each owns its socket. */
  renderTerminal?: (tab: TerminalMainTab, active: boolean) => ReactNode;
  /**
   * Entries of the strip's "+" menu: a new agent session, a terminal, and
   * whatever comes next. The "+" sits right after the last tab and stays in
   * view while the tab list scrolls.
   */
  newTabItems?: readonly NewTabItem[];
  /** Shown when no tab is open at all. */
  empty: ReactNode;
  /** With no tab open: show the chat's onboarding screen instead of the empty hint. */
  showOnboarding?: boolean;
}

function Label({ tab, labelFor }: { tab: MainTab; labelFor?: (tab: MainTab) => string }) {
  if (labelFor) return <>{labelFor(tab)}</>;
  switch (tab.kind) {
    case "chat":
      return <>{tab.title || tab.sessionId}</>;
    case "file":
      return <>{tab.label}</>;
    case "terminal":
      return <>{tab.title || tab.cwd}</>;
  }
}

/** Icon per tab kind: adding a kind means one entry here. */
function TabIcon({ tab }: { tab: MainTab }) {
  switch (tab.kind) {
    case "chat":
      return <MessageSquareText size={13} strokeWidth={2} aria-hidden="true" />;
    case "file":
      return getFileIcon(tab.label, 13);
    case "terminal":
      return <SquareTerminal size={13} strokeWidth={2} aria-hidden="true" />;
  }
}

function tabTitle(tab: MainTab, labelFor?: (tab: MainTab) => string): string {
  switch (tab.kind) {
    case "chat":
      return labelFor ? labelFor(tab) : tab.title || tab.sessionId;
    case "file":
      return tab.path;
    case "terminal":
      return tab.title || tab.cwd;
  }
}

/**
 * One tab body. Inactive panes stay laid out (visibility, not display) so their
 * scroll position survives a switch; `display: none` would reset it, which
 * reads as a reload even though the DOM is kept.
 */
function paneStyle(active: boolean, flex: boolean): CSSProperties {
  const base: CSSProperties = { height: "100%", minHeight: 0, display: flex ? "flex" : "block", flexDirection: "column" };
  return active
    ? { ...base, position: "relative" }
    : { ...base, position: "absolute", inset: 0, visibility: "hidden", pointerEvents: "none" };
}

/**
 * The main pane: a horizontally scrollable tab strip over the body of the
 * active tab. The strip shares TabBar's visual language (same height, accent
 * underline, close button) but keeps its own semantics: every tab here is
 * content, not a right-panel navigation view.
 */
export function MainTabs({ tabs, activeTabId, onSelectTab, onCloseTab, labelFor, runningSessionIds, awaitingInputSessionIds, attentionSessionIds, fileActions, newTabItems, chat, renderFile, renderTerminal, empty, showOnboarding = false }: Props) {
  const { t } = useI18n();
  const listRef = useRef<HTMLDivElement>(null);
  const newTabAnchorRef = useRef<HTMLButtonElement>(null);
  const [newTabMenuOpen, setNewTabMenuOpen] = useState(false);
  const [hoveredClose, setHoveredClose] = useState<string | null>(null);
  const newTabMenu = newTabItems && newTabItems.length > 0 ? newTabItems : null;
  const active = tabs.find((tab) => tab.id === activeTabId) ?? null;

  // Keep the selected tab visible when the strip overflows.
  useEffect(() => {
    const list = listRef.current;
    if (!list || !activeTabId) return;
    const selected = list.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(activeTabId)}"]`);
    if (!selected) return;
    const listRect = list.getBoundingClientRect();
    const tabRect = selected.getBoundingClientRect();
    if (tabRect.left < listRect.left) list.scrollLeft -= listRect.left - tabRect.left;
    else if (tabRect.right > listRect.right) list.scrollLeft += tabRect.right - listRect.right;
  }, [activeTabId, tabs]);

  const focusTab = (id: string) => {
    requestAnimationFrame(() => {
      listRef.current?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(id)}"]`)?.focus();
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>, id: string) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onSelectTab(id);
      return;
    }
    const index = tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    if (nextIndex !== null) {
      event.preventDefault();
      const nextId = tabs[nextIndex].id;
      onSelectTab(nextId);
      focusTab(nextId);
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      onCloseTab(id);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, minWidth: 0 }}>
      {(tabs.length > 0 || newTabMenu) && (
      <div style={{ display: "flex", alignItems: "stretch", flexShrink: 0, background: "var(--bg-panel)", borderBottom: "1px solid var(--border)", minHeight: "var(--tab-height)" }}>
        <div
          ref={listRef}
          role="tablist"
          aria-label={t("mainTabs.label")}
          aria-orientation="horizontal"
          className="tabbar-scroll"
          style={{ display: "flex", alignItems: "flex-end", overflowX: "auto", flex: "0 1 auto", minWidth: 0, height: "var(--tab-height)" }}
        >
          {tabs.map((tab) => {
            const isActive = tab.id === activeTabId;
            const label = tabTitle(tab, labelFor);
            // Needs attention (unread notification) unless it is the open tab:
            // the same dot as running, without the pulse, plus a bold title.
            const attention = tab.kind === "chat" && Boolean(tab.sessionId) && (attentionSessionIds?.has(tab.sessionId) ?? false);
            const awaitingInput = tab.kind === "chat" && Boolean(tab.sessionId) && (awaitingInputSessionIds?.has(tab.sessionId) ?? false);
            // The close button names what the tab shows, not the file's path.
            const closeLabel = tab.kind === "file" ? tab.label : label;
            return (
              <div
                key={tab.id}
                data-tab-id={tab.id}
                className="tabbar-tab ui-focus-ring"
                role="tab"
                tabIndex={isActive ? 0 : -1}
                aria-selected={isActive}
                aria-label={label}
                aria-controls="main-tab-panel"
                title={label}
                onClick={() => onSelectTab(tab.id)}
                onKeyDown={(event) => handleKeyDown(event, tab.id)}
                onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
                onAuxClick={(event) => {
                  if (event.button !== 1) return;
                  event.preventDefault();
                  event.stopPropagation();
                  onCloseTab(tab.id);
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  height: "var(--tab-height)",
                  paddingLeft: 12,
                  paddingRight: 6,
                  borderRight: "1px solid var(--border)",
                  background: isActive ? "var(--bg)" : "var(--bg-panel)",
                  cursor: "pointer",
                  fontSize: "var(--text-sm)",
                  color: isActive ? "var(--text)" : "var(--text-muted)",
                  whiteSpace: "nowrap",
                  maxWidth: 200,
                  minWidth: 80,
                  flexShrink: 0,
                  userSelect: "none",
                  position: "relative",
                  transition: `background var(--dur-fast) var(--ease-out-warm), color var(--dur-fast) var(--ease-out-warm)`,
                }}
              >
                {isActive && (
                  <span
                    aria-hidden="true"
                    style={{
                      position: "absolute",
                      left: 0,
                      right: 0,
                      bottom: 0,
                      height: 2,
                      background: "var(--accent)",
                      borderTopLeftRadius: "var(--radius-control)",
                      borderTopRightRadius: "var(--radius-control)",
                    }}
                  />
                )}
                <span style={{ flexShrink: 0, opacity: isActive ? 1 : 0.7, display: "flex", alignItems: "center" }}>
                  <TabIcon tab={tab} />
                </span>
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", flex: 1, fontWeight: attention ? 700 : isActive ? 500 : 400 }}>
                  <Label tab={tab} labelFor={labelFor} />
                </span>
                {tab.kind === "chat" && tab.sessionId && runningSessionIds?.has(tab.sessionId) && (
                  <RunningSessionIndicator size={13} />
                )}
                {awaitingInput && (
                  <span
                    role="img"
                    aria-label={t("sessionSidebar.awaitingInput")}
                    title={t("sessionSidebar.awaitingInput")}
                    style={{ flexShrink: 0, display: "inline-flex", color: "var(--accent)" }}
                  >
                    <MessageCircleQuestion size={12} strokeWidth={2.2} aria-hidden="true" />
                  </span>
                )}
                {attention && (
                  <span
                    className="live-status-dot"
                    aria-label={t("mainTabs.attention")}
                    title={t("mainTabs.attention")}
                    style={{ flexShrink: 0, width: 7, height: 7, borderRadius: "50%", background: "var(--accent)", display: "inline-block" }}
                  />
                )}
                <button
                  type="button"
                  onClick={(event) => { event.stopPropagation(); onCloseTab(tab.id); }}
                  onKeyDown={(event) => event.stopPropagation()}
                  onMouseEnter={() => setHoveredClose(tab.id)}
                  onMouseLeave={() => setHoveredClose(null)}
                  tabIndex={isActive ? 0 : -1}
                  title={t("mainTabs.close")}
                  aria-label={t("mainTabs.closeTab", { label: closeLabel })}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center",
                    width: "var(--icon-control-size-compact)", height: "var(--icon-control-size-compact)",
                    background: hoveredClose === tab.id ? "var(--bg-hover)" : "transparent",
                    border: "none",
                    borderRadius: "var(--radius-control)",
                    color: hoveredClose === tab.id ? "var(--text)" : "var(--text-dim)",
                    cursor: "pointer",
                    padding: 0,
                    flexShrink: 0,
                  }}
                >
                  <X size={11} strokeWidth={2} aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>
        {newTabMenu && (
          <>
            <button
              ref={newTabAnchorRef}
              type="button"
              className="main-tabs-new-tab"
              onClick={() => setNewTabMenuOpen((open) => !open)}
              title={t("mainTabs.newTab")}
              aria-label={t("mainTabs.newTab")}
              aria-haspopup="menu"
              aria-expanded={newTabMenuOpen}
            >
              <Plus size={14} strokeWidth={2} aria-hidden="true" />
            </button>
            <SidebarPortalMenu
              anchor={newTabAnchorRef}
              open={newTabMenuOpen}
              onClose={() => setNewTabMenuOpen(false)}
              align="start"
              minWidth={190}
            >
              {newTabMenu.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  className="sidebar-menu-item"
                  data-new-tab-item={item.id}
                  disabled={item.disabled}
                  title={item.title}
                  onClick={() => {
                    if (item.disabled) return;
                    item.onSelect();
                  }}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    width: "100%",
                    padding: "7px 9px",
                    border: "none",
                    borderRadius: 6,
                    background: "transparent",
                    color: item.disabled ? "var(--text-dim)" : "var(--text)",
                    cursor: item.disabled ? "not-allowed" : "pointer",
                    textAlign: "left",
                    fontSize: 12,
                  }}
                >
                  {item.icon && <span style={{ display: "inline-flex", flexShrink: 0, color: item.disabled ? "var(--text-dim)" : "var(--text-muted)" }}>{item.icon}</span>}
                  <span>{item.label}</span>
                </button>
              ))}
            </SidebarPortalMenu>
          </>
        )}
        {fileActions && (
          <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", flexShrink: 0 }}>{fileActions}</div>
        )}
      </div>
      )}
      <div id="main-tab-panel" role="tabpanel" aria-label={active ? tabTitle(active, labelFor) : t("mainTabs.label")} style={{ flex: 1, minHeight: 0, minWidth: 0, position: "relative", overflow: "hidden" }}>
        {active === null
          ? (showOnboarding ? chat : empty)
          : (
            <>
              <div aria-hidden={active.kind !== "chat"} style={paneStyle(active.kind === "chat", true)}>{chat}</div>
              {tabs.filter((tab): tab is FileMainTab => tab.kind === "file").map((tab) => {
                const isActive = tab.id === activeTabId;
                return (
                  <div key={tab.id} aria-hidden={!isActive} style={paneStyle(isActive, false)}>
                    {renderFile(tab, isActive)}
                  </div>
                );
              })}
              {tabs.filter((tab): tab is TerminalMainTab => tab.kind === "terminal").map((tab) => {
                const isActive = tab.id === activeTabId;
                return (
                  <div key={tab.id} aria-hidden={!isActive} style={paneStyle(isActive, true)}>
                    {renderTerminal?.(tab, isActive)}
                  </div>
                );
              })}
            </>
          )}
      </div>
    </div>
  );
}
