// pattern: Imperative Shell
// Thin fetch wrapper: JSON in/out; 401 -> login redirect. Offline:
// when the websocket is down, requests route to the replica's local API
// shim first — same OpenAPI shapes, zero view changes. Routes the shim
// doesn't cover throw OfflineError so views can show a clear online-only
// state instead of a network failure.
import type { components } from "./types";
import { noteServedBuild } from "../staleBuild";

/** The server's build id on every response (server build_stamp.py). */
const BUILD_HEADER = "X-Pkm-Build";

export class ApiError extends Error {
  readonly status: number;
  /** The server's `{"detail": "..."}` body, when present:
   * e.g. the assistant's 409 "at most 3 concurrent conversations". */
  readonly detail?: string;
  /** The whole parsed JSON error body, for a refusal whose `detail` is not
   * a string: an asset delete's 409 lists the blocks it would break. */
  readonly body?: unknown;

  constructor(status: number, path: string, detail?: string, body?: unknown) {
    super(detail ? `request failed: ${status} ${path}: ${detail}` : `request failed: ${status} ${path}`);
    this.status = status;
    this.detail = detail;
    this.body = body;
  }
}

/** Best-effort extraction of a FastAPI-shaped `{"detail": "..."}` error
 * body. Returns undefined for non-JSON bodies or bodies without a string
 * `detail` field; never throws. */
export async function readErrorDetail(res: Response): Promise<string | undefined> {
  return detailFromBody(await readErrorBody(res));
}

/** The error body parsed as JSON, or undefined when it is not JSON. Never
 * throws. */
async function readErrorBody(res: Response): Promise<unknown> {
  try {
    return await res.clone().json();
  } catch {
    // not JSON (or already consumed) -- no body available
    return undefined;
  }
}

/** The ApiError for a non-OK response, carrying its detail and body. */
async function errorFor(res: Response, path: string): Promise<ApiError> {
  const body = await readErrorBody(res);
  return new ApiError(res.status, path, detailFromBody(body), body);
}

function detailFromBody(body: unknown): string | undefined {
  if (body && typeof body === "object" && typeof (body as { detail?: unknown }).detail === "string") {
    return (body as { detail: string }).detail;
  }
  return undefined;
}

type DeleteBlocker = components["schemas"]["DeleteBlockerModel"];

// Every reason the server sends: a key missing or extra here fails to
// compile against the generated model. A reason not listed is a malformed
// refusal, never shown with a guessed label.
const BLOCKER_REASONS: Record<DeleteBlocker["reason"], true> = {
  query: true, used_as_attribute: true, attribute: true, residual: true,
  limit: true,
};

function isBlocker(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const fields = value as Record<string, unknown>;
  return ["uid", "page_title", "excerpt", "reason"]
      .every((key) => typeof fields[key] === "string")
    && typeof fields.text_length === "number"
    && Object.hasOwn(BLOCKER_REASONS, fields.reason as string);
}

/** The blocks a delete's 409 names (`{"detail": {"message", "blockers"}}`,
 * as a page delete and an asset delete refuse), or null when `err` is no
 * such refusal. */
export function deleteRefusalBlockers(err: unknown): DeleteBlocker[] | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const body = err.body;
  if (typeof body !== "object" || body === null) return null;
  const detail = (body as { detail?: unknown }).detail;
  if (typeof detail !== "object" || detail === null) return null;
  const blockers = (detail as { blockers?: unknown }).blockers;
  if (!Array.isArray(blockers) || blockers.length === 0
      || !blockers.every(isBlocker)) {
    return null;
  }
  return serverModel<DeleteBlocker[]>(blockers);
}

/** A server error body typed as the route's model, as apiFetch types a
 * response: the server owns the brands it carries. */
function serverModel<T>(value: unknown): T {
  // brand: untrusted -- a server error body, typed by the caller's route
  return value as T;
}

/** The app is offline and the local shim does not serve this route. */
export class OfflineError extends ApiError {
  constructor(path: string) {
    super(0, path);
    this.message = `offline: ${path} is unavailable without a connection`;
  }
}

export function defaultUnauthorizedHandler(): void {
  window.location.href = "/login";
}

let onUnauthorized: () => void = defaultUnauthorizedHandler;

/** jsdom's location is unforgeable, so tests inject a spy here;
 * the app keeps the default redirect. */
export function setUnauthorizedHandler(handler: () => void): void {
  onUnauthorized = handler;
}

/** Calls the currently-installed unauthorized handler (for internal use by
 * fetch-like functions that bypass apiFetch). */
export function callUnauthorizedHandler(): void {
  onUnauthorized();
}

export interface GatewayResult {
  handled: boolean;
  status?: number;
  body?: unknown;
  /** Set when the replica was asked to catch up and had not in time, so the
   * answer may lack what the server has: resolves once it has. */
  behindUntil?: Promise<void>;
}

export interface OfflineGateway {
  /** True when requests should be served locally (socket not connected). */
  offline(): boolean;
  /** With `caughtUp`, first pulls what the server has and the replica lacks,
   * but waits only so long for it (GatewayResult.behindUntil). */
  handle(path: string, init?: RequestInit,
         opts?: { caughtUp: boolean }): Promise<GatewayResult>;
}

let gateway: OfflineGateway | null = null;

/** Installed by SyncProvider once the replica is ready; null tears down. */
export function setOfflineGateway(gw: OfflineGateway | null): void {
  gateway = gw;
}

async function localFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await gateway!.handle(path, init);
  if (!res.handled) throw new OfflineError(path);
  return localBody<T>(res, path);
}

function localBody<T>(res: GatewayResult, path: string): T {
  if (res.status !== undefined && res.status >= 400) {
    throw new ApiError(res.status, path, detailFromBody(res.body), res.body);
  }
  // brand: untrusted -- a local gateway body, typed by the caller's route
  return res.body as T;
}

/** Told of a replica's answer that may lack what the server has: `until`
 * resolves once the replica has caught up, and is `offline` while there is no
 * server to catch up with. */
export type OnBehind = (until: Promise<void> | "offline") => void;

/** A GET answered by this device's replica even while connected, for a read
 * that must hold the writes still waiting to be delivered: the replica stores
 * each one before it is sent, and no other source can say which it holds.
 * Null when the replica cannot answer. An answer that is an error throws
 * ApiError, as apiFetch does. `onBehind` is told of an answer that may lack
 * what the server has, before it is given; an error is null then if the
 * replica was to catch up, since it may not have heard yet of what was asked
 * for. */
export async function replicaFetch<T>(
  path: string, onBehind: OnBehind,
): Promise<T | null> {
  if (gateway === null) return null;
  let res: GatewayResult;
  const askedOffline = gateway.offline();
  try {
    res = await gateway.handle(path, undefined, { caughtUp: !askedOffline });
  } catch (e: unknown) {
    console.warn("the replica could not answer", path, e);
    return null;
  }
  if (!res.handled) return null;
  // The reconnect's own read may have joined this one, and would bring no
  // more than it.
  if (askedOffline && !gateway.offline()) return replicaFetch(path, onBehind);
  if (askedOffline) onBehind("offline");
  else if (res.behindUntil !== undefined) {
    // The pull can have hung because the network went, and nobody would come
    // back to a read that waits for it.
    const offline = gateway.offline();
    onBehind(offline ? "offline" : res.behindUntil);
    if (!offline && (res.status ?? 200) >= 400) return null;
  }
  return localBody<T>(res, path);
}

/** How long a read may hang before it is abandoned. A slow-not-
 * dead link used to hold a `fetch` open indefinitely; for the sync pull that
 * is the worst case, because `replicaSync`'s in-flight `pulling` promise
 * swallows every further `seq` nudge while it lasts. The abort is an ordinary
 * failure to every caller: the pull's backoff retries it, and a request that
 * fails while the socket status still says "connected" falls back to the
 * replica shim exactly as a dropped connection does. */
export const READ_TIMEOUT_MS = 15_000;

/** How long a view waits for fresher data before it takes what there is: a
 * query's Refresh for the writes still going out, a page for the replica's
 * pull. */
export const REFRESH_WAIT_MS = 2000;

export interface ApiFetchOptions {
  /** How long this read may hang, overriding READ_TIMEOUT_MS. `null` means
   * untimed: for a response whose size is unbounded -- the whole-graph
   * `/api/sync/snapshot` -- a deadline chosen for small reads just restarts
   * the same download on a slow link, forever. Only for callers that retry
   * with backoff, since nothing else will notice a dead link. */
  timeoutMs?: number | null;
  /** Abandon the read when no byte of it, the headers included, arrives for
   * this long, failing with StalledReadError. Unlike `timeoutMs` it bounds
   * silence, not total time, so an untimed download that keeps arriving
   * survives it. */
  stallMs?: number;
  /** Runs once per body chunk received. */
  onProgress?: () => void;
  /** Runs before the answer when the replica gives it, offline. One that
   * comes after the reconnect is dropped, and the server asked. */
  onOffline?: () => void;
}

/** A read that went silent for `stallMs`. Not an ApiError: the stall is the
 * link's, so like a TypeError from `fetch` it never counts as the server
 * refusing. */
export class StalledReadError extends Error {
  constructor(stallMs: number) {
    super(`no data from the server for ${Math.round(stallMs / 1000)} seconds`);
    this.name = "StalledReadError";
  }
}

function watchStall(stallMs: number) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fired = false;
  let fire!: (e: StalledReadError) => void;
  /** Rejects with StalledReadError when the watch fires. */
  const stalled = new Promise<never>((_resolve, reject) => { fire = reject; });
  stalled.catch(() => undefined);
  const rearm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      fired = true;
      controller.abort();
      fire(new StalledReadError(stallMs));
    }, stallMs);
  };
  rearm();
  return {
    signal: controller.signal, stalled, rearm,
    fired: () => fired, clear: () => clearTimeout(timer),
  };
}

/** The body parsed as JSON, calling `onChunk` for every chunk read. */
function readCounted(res: Response, onChunk: () => void): Promise<unknown> {
  if (res.body === null) return res.json();
  return new Response(res.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      onChunk();
      controller.enqueue(chunk);
    },
  }))).json();
}

/** The timeout applies to reads only. A mutation that is aborted after the
 * server applied it is worse than a slow one -- the op queue would retry a
 * batch it cannot know landed -- so anything with an explicit non-GET method
 * is left to run to completion. A caller's own signal is honoured alongside
 * the timeout, whichever fires first. */
function readTimeoutSignal(
  init?: RequestInit, opts?: ApiFetchOptions,
): AbortSignal | null {
  const ms = opts?.timeoutMs === undefined ? READ_TIMEOUT_MS : opts.timeoutMs;
  if (ms === null) return null;
  if ((init?.method ?? "GET").toUpperCase() !== "GET") return null;
  const timeout = AbortSignal.timeout(ms);
  return init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
}

/** The transport. `T` is whatever the caller names, unchecked against the
 * URL and the method -- prefer `typedClient.ts`'s apiGet/apiPost/apiPut/
 * apiDelete, which derive `T` (and the body, and the parameters) from the
 * generated schema and then call this. Reach for apiFetch
 * directly only where the schema cannot express the request: the typed
 * client is JSON-only, so POST /api/assets (multipart/form-data) belongs
 * here. The schema's other non-JSON write, POST /api/assets/export.zip
 * (x-www-form-urlencoded), does not go through either one -- it is a real
 * hidden <form> submit in views/Files.tsx. */
export async function apiFetch<T>(
  path: string, init?: RequestInit, opts?: ApiFetchOptions,
): Promise<T> {
  if (gateway?.offline()) {
    const local = await localFetch<T>(path, init);
    if (!opts?.onOffline) return local;
    if (gateway.offline()) {
      opts.onOffline();
      return local;
    }
  }
  const timeout = readTimeoutSignal(init, opts);
  const stallMs = opts?.stallMs;
  const watch = stallMs === undefined ? null : watchStall(stallMs);
  const signals = [timeout, watch?.signal].filter((s) => s != null);
  const signal = signals.length === 0 ? null
    : AbortSignal.any(init?.signal ? [init.signal, ...signals] : signals);
  const counting = watch !== null || opts?.onProgress !== undefined;
  const onChunk = () => {
    watch?.rearm();
    opts?.onProgress?.();
  };
  const bounded = <V>(work: Promise<V>): Promise<V> =>
    watch ? Promise.race([work, watch.stalled]) : work;
  try {
    let res: Response;
    try {
      res = await bounded(fetch(path, signal ? { ...init, signal } : init));
    } catch (e: unknown) {
      if (watch?.fired()) throw e;
      // the socket status lags a just-dropped network by up to its reconnect
      // timer; a failed fetch inside that window falls back to the shim
      if (gateway) {
        watch?.clear();
        return await localFetch<T>(path, init);
      }
      throw e;
    }
    watch?.rearm();
    noteServedBuild(res.headers.get(BUILD_HEADER));
    if (res.status === 401) {
      onUnauthorized();
      throw await errorFor(res, path);
    }
    if (!res.ok) {
      throw await errorFor(res, path);
    }
    // brand: untrusted -- an HTTP response body, typed by the caller's route
    return (await bounded(counting ? readCounted(res, onChunk) : res.json())) as T;
  } catch (e: unknown) {
    // fetch's own rejection on abort is an AbortError whichever way the
    // engine reports the reason; the stall is what caused it
    if (watch?.fired() && stallMs !== undefined
        && !(e instanceof StalledReadError)) {
      throw new StalledReadError(stallMs);
    }
    throw e;
  } finally {
    watch?.clear();
  }
}

/** The filename a `Content-Disposition` header names, preferring the RFC 5987
 * `filename*` (UTF-8, percent-encoded) over the ASCII `filename`. */
function dispositionFilename(header: string | null): string | undefined {
  if (header === null) return undefined;
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (star?.[1] !== undefined) {
    try {
      return decodeURIComponent(star[1].trim());
    } catch {
      // malformed escape: fall through to the ASCII name
    }
  }
  const plain = /filename\s*=\s*"([^"]*)"/i.exec(header)
    ?? /filename\s*=\s*([^;]+)/i.exec(header);
  return plain?.[1]?.trim();
}

/** GET a non-JSON body as a blob, with the filename the server suggests.
 * Online only: a download has no local shim, so offline throws OfflineError
 * without fetching. Errors match apiFetch (401 -> unauthorized handler;
 * other non-OK -> ApiError carrying the server's `detail`). */
export async function apiDownload(
  path: string,
): Promise<{ blob: Blob; filename: string | undefined }> {
  if (gateway?.offline()) throw new OfflineError(path);
  const res = await fetch(path);
  noteServedBuild(res.headers.get(BUILD_HEADER));
  if (res.status === 401) {
    onUnauthorized();
    throw new ApiError(401, path, await readErrorDetail(res));
  }
  if (!res.ok) {
    throw new ApiError(res.status, path, await readErrorDetail(res));
  }
  return {
    blob: await res.blob(),
    filename: dispositionFilename(res.headers.get("Content-Disposition")),
  };
}
