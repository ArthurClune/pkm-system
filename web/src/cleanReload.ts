// pattern: Imperative Shell
// A reload that escapes a stale precached bundle: drop the service worker
// and Cache Storage, then load / from the network. It never touches OPFS or
// IndexedDB, where the replica keeps unsynced edits. It runs only once
// /healthz answers, because with the service worker gone and no network
// nothing would boot; unreachable, it falls back to a plain reload.

/** How long the probe waits: a host that drops packets can hold a fetch
 * for a minute, and Reload must not look dead meanwhile. */
export const HEALTH_PROBE_TIMEOUT_MS = 4000;

async function answers(url: string, cache?: RequestCache): Promise<boolean> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), HEALTH_PROBE_TIMEOUT_MS);
  try {
    return (await fetch(url, { cache, signal: abort.signal })).ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const serverReachable = () => answers("/healthz", "no-store");

/** A plain reload, only for a press that asks for one: it loses whatever is
 * in this tab alone, such as an unsent assistant message. So `wanted` is
 * asked once the waiting is over, when the reader may have moved on. Without
 * a server it does nothing and resolves false, or the reader could be left on
 * a dead page.
 *
 * Safari keeps a failed `modulepreload` past a reload, and the next page's
 * import of that chunk then fails without a request. A fetch of the same
 * address clears it. */
export async function reloadPage(wanted: () => boolean): Promise<boolean> {
  const preloads = document.querySelectorAll<HTMLLinkElement>(
    'link[rel="modulepreload"]');
  const cleared = Promise.all([...preloads].map((link) => answers(link.href)));
  if (!(await serverReachable())) return false;
  await cleared;
  if (wanted()) location.reload();
  return true;
}

async function dropServiceWorkers(): Promise<void> {
  // undefined outside a secure context
  const container = navigator.serviceWorker as ServiceWorkerContainer | undefined;
  if (!container) return;
  const registrations = await container.getRegistrations();
  await Promise.allSettled(registrations.map((r) => r.unregister()));
}

async function dropCaches(): Promise<void> {
  const names = await caches.keys();
  await Promise.allSettled(names.map((n) => caches.delete(n)));
}

export async function cleanReload(): Promise<void> {
  if (!(await serverReachable())) {
    location.reload();
    return;
  }
  await Promise.allSettled([dropServiceWorkers(), dropCaches()]);
  location.assign("/");
}
