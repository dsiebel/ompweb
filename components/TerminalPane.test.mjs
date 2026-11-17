import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
const { cleanup, render, screen } = await import("@testing-library/react/pure.js");

window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

const { TerminalPane } = await import("./TerminalPane.tsx");

afterEach(cleanup);

const tab = { kind: "terminal", id: "terminal:term0001", terminalId: "term0001", hostId: "local", cwd: "/work/project", title: "project" };

test("the SSE transport renders an explanation instead of a dead pane", () => {
  render(React.createElement(TerminalPane, { tab, active: true, blocked: "Terminals need the WebSocket browser connection." }));
  assert.ok(screen.getByText("Terminals need the WebSocket browser connection."));
  assert.equal(document.querySelector(".terminal-screen"), null);
});
