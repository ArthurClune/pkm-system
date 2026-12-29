// Takes a whole browser context offline and back. The websocket is steered
// through routeWebSocket, because `setOffline` does not close one that is
// already open.
import type { BrowserContext, WebSocketRoute } from "@playwright/test";

/** While offline new connections are refused, and going offline closes the
 * live ones so that every page sees it. */
export async function steerSocket(context: BrowserContext, startOffline: boolean) {
  const state = { offline: startOffline };
  const live: WebSocketRoute[] = [];
  await context.routeWebSocket(/\/api\/ws$/, (ws) => {
    if (state.offline) {
      void ws.close();
      return;
    }
    ws.connectToServer();
    live.push(ws);
  });
  return {
    async goOffline() {
      state.offline = true;
      await context.setOffline(true);
      for (const ws of live.splice(0)) await ws.close();
    },
    async goOnline() {
      state.offline = false;
      await context.setOffline(false);
    },
  };
}
