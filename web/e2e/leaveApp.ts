// Takes the browser off the app before a test deletes a page it wrote to. A
// write that reaches the server after the delete is kept under a [[conflict]]
// note on today's journal, which later specs open.
import type { BrowserContext, Page, Request } from "@playwright/test";

const ANSWER_MS = 10_000;

/** Waits for the server to answer a write, or for the write to fail. */
async function answered(request: Request) {
  let timer: NodeJS.Timeout | undefined;
  const unanswered = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`the server has not answered POST /api/ops after ${ANSWER_MS} ms: `
        + `${request.postData()?.slice(0, 300)}`));
    }, ANSWER_MS);
  });
  try {
    await Promise.race([request.response(), unanswered]);
  } finally {
    clearTimeout(timer);
  }
}

async function leave(page: Page) {
  // Stopped in the page first, because a request that starts while the first
  // route is being set up is sent but Playwright never reports it. The route
  // is for one a spec's own route has paused, which is reported late; the
  // newest route runs first, and "aborted" logs no console error.
  await page.evaluate(() => {
    window.fetch = () => new Promise(() => undefined);
  });
  await page.route("**/api/ops", (route) => route.abort("aborted"));
  const sent = (await page.requests())
    .filter((r) => new URL(r.url()).pathname === "/api/ops");
  await Promise.all(sent.map(answered));
  await page.goto("about:blank");
}

/** Every open page of `context` stops writing, waits for the writes it has
 * already sent, then goes to about:blank: a request on its way when a page is
 * left is still handled. A page the test has closed cannot be waited for, so
 * wait for its text with `waitForServerText` before closing it. */
export async function leaveApp(context: BrowserContext) {
  await Promise.all(context.pages().map(leave));
}
