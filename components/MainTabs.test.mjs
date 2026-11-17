import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import React from "react";
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react/pure.js");

const { MainTabs } = await import("./MainTabs.tsx");
const { chatTabId, fileTabId } = await import("./main-tabs.ts");

beforeEach(() => {
  globalThis.CSS ??= { escape: (value) => value };
});

afterEach(cleanup);

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

const tabs = [
  { kind: "chat", id: chatTabId("s1"), sessionId: "s1", hostId: "local", title: "First session" },
  { kind: "file", id: fileTabId("local", "/work/a.ts"), hostId: "local", path: "/work/a.ts", label: "a.ts", sourceSessionId: "s1", sourceCwd: "/work", mode: "source" },
  { kind: "file", id: fileTabId("local", "/work/b.ts"), hostId: "local", path: "/work/b.ts", label: "b.ts", sourceSessionId: "s1", sourceCwd: "/work", mode: "diff" },
];

test("the strip lists every tab and marks only the active one selected", () => {
  render(React.createElement(MainTabs, {
    tabs,
    activeTabId: tabs[1].id,
    onSelectTab: () => {},
    onCloseTab: () => {},
    chat: React.createElement("div", { "data-testid": "chat" }, "chat"),
    renderFile: (tab, active) => React.createElement("div", { "data-testid": `file-${tab.id}`, "data-active": active }, tab.label),
    empty: React.createElement("div", { "data-testid": "empty" }, "empty"),
  }));

  const rendered = screen.getAllByRole("tab");
  assert.deepEqual(rendered.map((tab) => tab.getAttribute("data-tab-id")), tabs.map((tab) => tab.id));
  assert.equal(screen.getByRole("tab", { name: "/work/a.ts" }).getAttribute("aria-selected"), "true");
  assert.equal(screen.getByRole("tab", { name: "First session" }).getAttribute("aria-selected"), "false");
  // One panel holds every open tab's body: the active file tab is visible,
  // the other file tab and the chat stay mounted but hidden (they keep their
  // rendered content and scroll until the user comes back).
  assert.equal(screen.getAllByRole("tabpanel").length, 1);
  assert.equal(screen.getByRole("tabpanel").getAttribute("aria-label"), "/work/a.ts");
  assert.equal(screen.getByTestId(`file-${tabs[1].id}`).getAttribute("data-active"), "true");
  assert.equal(screen.getByTestId(`file-${tabs[2].id}`).getAttribute("data-active"), "false");
  assert.notEqual(screen.getByTestId(`file-${tabs[2].id}`).closest("[aria-hidden=\"true\"]"), null);
  const chat = screen.getByTestId("chat");
  assert.notEqual(chat.closest("[aria-hidden=\"true\"]"), null);
  assert.equal(screen.queryByTestId("empty"), null);
});

test("with a chat tab active the chat body is visible and no viewer mounts", () => {
  render(React.createElement(MainTabs, {
    tabs,
    activeTabId: tabs[0].id,
    onSelectTab: () => {},
    onCloseTab: () => {},
    chat: React.createElement("div", { "data-testid": "chat" }, "chat"),
    renderFile: (tab, active) => React.createElement("div", { "data-testid": `file-${tab.id}`, "data-active": active }, tab.label),
    empty: React.createElement("div", { "data-testid": "empty" }, "empty"),
  }));
  assert.ok(screen.getByTestId("chat"));
  assert.equal(screen.getByTestId("chat").closest("[aria-hidden=\"true\"]"), null);
  // File viewers stay mounted while the chat is shown, just hidden.
  assert.equal(screen.getByTestId(`file-${tabs[1].id}`).getAttribute("data-active"), "false");
  assert.notEqual(screen.getByTestId(`file-${tabs[1].id}`).closest("[aria-hidden=\"true\"]"), null);
});

test("clicking a tab activates it, arrows move the roving focus, the close button closes", async () => {
  const selected = [];
  const closed = [];
  render(React.createElement(MainTabs, {
    tabs,
    activeTabId: tabs[0].id,
    onSelectTab: (id) => selected.push(id),
    onCloseTab: (id) => closed.push(id),
    chat: React.createElement("div", { "data-testid": "chat" }, "chat"),
    renderFile: (tab) => React.createElement("div", null, tab.label),
    empty: null,
  }));

  fireEvent.click(screen.getByRole("tab", { name: "/work/b.ts" }));
  assert.deepEqual(selected, [tabs[2].id]);

  const first = screen.getByRole("tab", { name: "First session" });
  first.focus();
  fireEvent.keyDown(first, { key: "ArrowRight" });
  await nextFrame();
  assert.deepEqual(selected, [tabs[2].id, tabs[1].id]);
  assert.equal(document.activeElement, screen.getByRole("tab", { name: "/work/a.ts" }));

  fireEvent.click(screen.getByRole("button", { name: "Close a.ts" }));
  assert.deepEqual(closed, [tabs[1].id]);
  // Clicking close must not also select the tab behind it.
  assert.deepEqual(selected, [tabs[2].id, tabs[1].id]);
});

test("with no tab open the empty hint renders instead of the chat", () => {
  render(React.createElement(MainTabs, {
    tabs: [],
    activeTabId: null,
    onSelectTab: () => {},
    onCloseTab: () => {},
    chat: React.createElement("div", { "data-testid": "chat" }, "chat"),
    renderFile: () => null,
    empty: React.createElement("div", { "data-testid": "empty" }, "empty"),
    showOnboarding: false,
  }));
  assert.equal(screen.queryAllByRole("tab").length, 0);
  assert.ok(screen.getByTestId("empty"));
  assert.equal(screen.queryByTestId("chat"), null);
});

test("with nothing selected at all the chat keeps the onboarding screen", () => {
  render(React.createElement(MainTabs, {
    tabs: [],
    activeTabId: null,
    onSelectTab: () => {},
    onCloseTab: () => {},
    chat: React.createElement("div", { "data-testid": "chat" }, "chat"),
    renderFile: () => null,
    empty: React.createElement("div", { "data-testid": "empty" }, "empty"),
    showOnboarding: true,
  }));
  assert.ok(screen.getByTestId("chat"));
  assert.equal(screen.queryByTestId("empty"), null);
});

test("a running chat tab shows the sidebar's spinner, and a question icon while awaiting input", () => {
  render(React.createElement(MainTabs, {
    tabs: [tabs[0]],
    activeTabId: tabs[0].id,
    onSelectTab: () => {},
    onCloseTab: () => {},
    runningSessionIds: new Set(["s1"]),
    awaitingInputSessionIds: new Set(["s1"]),
    chat: null,
    renderFile: () => null,
    empty: null,
  }));
  const tab = screen.getByRole("tab", { name: "First session" });
  assert.ok(tab.querySelector(".sidebar-running-spinner"));
  assert.equal(screen.getByTitle("Agent running…") !== null, true);
  assert.equal(screen.getByTitle("Waiting for your input") !== null, true);
});

test("a background tab with unread notifications is bold with a static dot", () => {
  const second = { kind: "chat", id: chatTabId("s2"), sessionId: "s2", hostId: "local", title: "Second session" };
  render(React.createElement(MainTabs, {
    tabs: [tabs[0], second],
    activeTabId: tabs[0].id,
    onSelectTab: () => {},
    onCloseTab: () => {},
    runningSessionIds: new Set(),
    awaitingInputSessionIds: new Set(),
    attentionSessionIds: new Set(["s2"]),
    chat: null,
    renderFile: () => null,
    empty: null,
  }));
  const attentionTabs = screen.getAllByTitle("Needs your attention");
  assert.equal(attentionTabs.length, 1);
  const background = screen.getByRole("tab", { name: "Second session" });
  assert.ok(background.contains(attentionTabs[0]));
  // Same dot as running, without the pulse.
  assert.equal(attentionTabs[0].classList.contains("live-pulse"), false);
  assert.ok(background.querySelector(".live-status-dot"));
  assert.equal(getComputedStyle(background.querySelector("span[style*='ellipsis']")).fontWeight, "700");
  // The open tab never shows it: seeing the conversation is what clears it.
  assert.equal(screen.getByRole("tab", { name: "First session" }).querySelector(".live-status-dot"), null);
});

test("an idle, fully read session shows neither indicator", () => {
  render(React.createElement(MainTabs, {
    tabs: [tabs[0]],
    activeTabId: tabs[0].id,
    onSelectTab: () => {},
    onCloseTab: () => {},
    runningSessionIds: new Set(),
    awaitingInputSessionIds: new Set(),
    attentionSessionIds: new Set(),
    chat: null,
    renderFile: () => null,
    empty: null,
  }));
  assert.equal(document.querySelector(".live-status-dot"), null);
  assert.equal(screen.queryByTitle("Needs your attention"), null);
});

test("a terminal tab renders its pane, stays mounted when inactive, and unmounts on close", () => {
  const disposed = [];
  const Probe = ({ id }) => {
    React.useEffect(() => () => disposed.push(id), [id]);
    return React.createElement("div", { "data-testid": `terminal-${id}` }, id);
  };
  const terminal = { kind: "terminal", id: "terminal:term0001", terminalId: "term0001", hostId: "local", cwd: "/work", title: "work" };
  const view = render(React.createElement(MainTabs, {
    tabs: [tabs[0], terminal],
    activeTabId: "terminal:term0001",
    onSelectTab: () => {},
    onCloseTab: () => {},
    chat: React.createElement("div", { "data-testid": "chat" }, "chat"),
    renderFile: () => null,
    renderTerminal: (tab) => React.createElement(Probe, { id: tab.terminalId }),
    empty: React.createElement("div", { "data-testid": "empty" }, "empty"),
  }));

  assert.equal(screen.getByTestId("terminal-term0001").closest("[aria-hidden=\"true\"]"), null);
  assert.equal(screen.getByRole("tab", { name: "work" }).getAttribute("aria-selected"), "true");
  // The chat pane is hidden, not unmounted.
  assert.notEqual(screen.getByTestId("chat").closest("[aria-hidden=\"true\"]"), null);

  view.rerender(React.createElement(MainTabs, {
    tabs: [tabs[0]],
    activeTabId: tabs[0].id,
    onSelectTab: () => {},
    onCloseTab: () => {},
    chat: React.createElement("div", { "data-testid": "chat" }, "chat"),
    renderFile: () => null,
    renderTerminal: (tab) => React.createElement(Probe, { id: tab.terminalId }),
    empty: React.createElement("div", { "data-testid": "empty" }, "empty"),
  }));
  assert.deepEqual(disposed, ["term0001"]);
  assert.equal(screen.queryByTestId("terminal-term0001"), null);
});

const newTabItems = (calls) => [
  { id: "session", label: "New session", onSelect: () => calls.push("session") },
  { id: "terminal", label: "New terminal", onSelect: () => calls.push("terminal") },
  { id: "blocked", label: "Blocked item", disabled: true, title: "Not available", onSelect: () => calls.push("blocked") },
];

test('the "+" opens the new-tab menu and stays outside the scrolling tab list', () => {
  render(React.createElement(MainTabs, {
    tabs: [tabs[0]],
    activeTabId: tabs[0].id,
    onSelectTab: () => {},
    onCloseTab: () => {},
    chat: React.createElement("div", null, "chat"),
    renderFile: () => null,
    newTabItems: newTabItems([]),
    empty: null,
  }));
  const plus = screen.getByRole("button", { name: "New tab" });
  const list = screen.getByRole("tablist");
  // Sibling, not a child: the tab list scrolls, the button does not.
  assert.equal(plus.parentElement, list.parentElement);
  assert.equal(list.contains(plus), false);

  fireEvent.click(plus);
  assert.equal(plus.getAttribute("aria-expanded"), "true");
  assert.deepEqual(screen.getAllByRole("menuitem").map((item) => item.textContent), ["New session", "New terminal", "Blocked item"]);
});

test("choosing a new-tab item runs it and closes the menu; disabled items do not run", () => {
  const calls = [];
  render(React.createElement(MainTabs, {
    tabs: [tabs[0]],
    activeTabId: tabs[0].id,
    onSelectTab: () => {},
    onCloseTab: () => {},
    chat: React.createElement("div", null, "chat"),
    renderFile: () => null,
    newTabItems: newTabItems(calls),
    empty: null,
  }));

  fireEvent.click(screen.getByRole("button", { name: "New tab" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "New terminal" }));
  assert.deepEqual(calls, ["terminal"]);
  assert.equal(screen.queryByRole("menuitem"), null);

  fireEvent.click(screen.getByRole("button", { name: "New tab" }));
  const blocked = screen.getByRole("menuitem", { name: "Blocked item" });
  assert.equal(blocked.getAttribute("aria-disabled"), null);
  assert.equal(blocked.disabled, true);
  fireEvent.click(blocked);
  assert.deepEqual(calls, ["terminal"]);
});

test("with no tabs the strip still offers the + menu", () => {
  render(React.createElement(MainTabs, {
    tabs: [],
    activeTabId: null,
    onSelectTab: () => {},
    onCloseTab: () => {},
    chat: React.createElement("div", { "data-testid": "chat" }, "chat"),
    renderFile: () => null,
    newTabItems: newTabItems([]),
    empty: React.createElement("div", { "data-testid": "empty" }, "empty"),
    showOnboarding: true,
  }));
  assert.ok(screen.getByRole("button", { name: "New tab" }));
  assert.equal(screen.queryAllByRole("tab").length, 0);
  assert.ok(screen.getByTestId("chat"));
});
