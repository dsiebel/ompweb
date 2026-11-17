import { handleTerminalUpgrade, type TerminalSocketData } from "@/lib/terminal-service";
import { loadWebServerSettings } from "@/lib/web-settings";

// GET /api/terminal/link — the device-local terminal socket (lib/terminal-service.ts); undefined once upgraded.
// Terminals carry keystrokes and raw PTY bytes, which the SSE fallback cannot, so the upgrade is refused while the
// browser transport setting is "sse" (the UI states that instead of rendering a dead pane). The password gate and
// origin check run before this response, in server/app.ts.
export function GET(request: Request, { upgrade }: { upgrade: (data: TerminalSocketData) => boolean }) {
  if (loadWebServerSettings().browserTransport !== "ws") {
    return Response.json(
      { error: "Terminals need the WebSocket browser connection.", code: "terminal_requires_ws" },
      { status: 409 },
    );
  }
  return handleTerminalUpgrade(request, upgrade);
}
