// pattern: Imperative Shell
// The one outline page-loading controller. Every surface that
// shows an editable page outline — the main pane's PageView, a sidebar
// panel — loads through this hook, and differs from the others only in how
// it presents the result and where it scrolls.
//
// States: loading (no payload, no error) -> loaded | failed. Both state
// writes are keyed by the title they were requested for, so a response for
// the previous title can never render under the new one, and a title change
// resets to loading rather than re-showing a payload from an earlier mount.
//
// The requested title (the hook argument) is what payload and error state
// are keyed by. The session is keyed by the canonical title instead, because
// every other surface (the editor, Journal, undo, tracked writes) keys by
// the page's own title, and two sessions for one page cannot see each
// other's remote batches. The main thread cannot canonicalize a title (the
// plain-space flag lives in the replica worker), so the hook acquires the
// session under the requested title first. When an accepted read reports a
// different page title, it re-keys once: the effect releases the raw session,
// acquires the canonical one and issues a fresh "parent" read under it. The
// payload already in hand is not seeded into the canonical session, since
// another surface may hold that session at a newer revision. A canonical
// title therefore costs one GET and a padded one two. The re-key converges
// unless the title changes again mid-flight; a second differing page title
// is accepted as is, so there is no loop.
//
// Per mount the hook holds one refcounted outline session at a time and
// registers two things on it: an authoritative loader (blocks only, for
// reads the session starts itself) and a parent read controller (the
// session calls it to elect a fresh full-payload read when the current
// parent read dies or its owner unmounts).
//
// Events that start a read: mount and title change ("parent"); the session
// electing this surface as the recovery controller ("parent"); reload(),
// PageView's resync bump.
//
// Generation and cancellation rules, which the orderings below implement:
//  * every read takes the next generation, and starting one first releases
//    the previous read's parent readiness and cancels its token, so at most
//    one read per mount is outstanding;
//  * a response whose generation has been superseded releases readiness and
//    cancels its token instead of writing state. The session would reject
//    that token anyway, so this is not what stops a stale publish; it is how
//    the superseded read's reservation is freed when another surface's read
//    won, and it keeps one exit path for every settled response;
//  * the session, not the caller, decides adoption: state is written only
//    for a payload receiveParentAuthoritative() accepted, and a "parent"
//    read publishes through the readiness promise (which resolves with
//    whichever same-title read actually won) rather than from its own
//    response;
//  * a read put off, because the writes waiting to be delivered are in no
//    source (the session's readSource) or the replica cannot answer, leaves
//    the hook loading, and starts when the session says so;
//  * an answer the session cannot show (judgeAnswer) starts another read or
//    puts it off;
//  * a read that failed shows its error, and starts again when the session
//    says so: not every surface refetches on a resync. Over a page that is
//    on screen, "not found" waits a moment before it shows: a page renamed
//    elsewhere is gone from its old title before the feed has told where to,
//    and the error would take the outline away, with its caret and draft;
//  * cleanup bumps the generation, releases readiness, removes the parent
//    controller, cancels the outstanding token, removes the loader and
//    releases the session — in that order, so cancellation can never elect
//    a controller belonging to the unmounting surface.
import type { CanonicalTitle, RawTitle } from "../api/brands";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PagePayload } from "../api/payloads";
import { loadOutlineBlocks, readPage, statusOf } from "./loadOutlineBlocks";
import type { MissingPagePolicy } from "./missingPage";
import {
  acquireOutlineSession,
  type BehindUntil,
  type OutlineSessionHandle,
  type ParentReadiness,
  type ReadToken,
} from "./outlineSessions";

/** How long the feed has to tell where a page went. */
const TOLD_WITHIN_MS = 2000;

/** Why a read starts: only a "parent" read registers the surface as the
 * recovery controller. */
type PageReadSource = "parent" | "resync";

interface OutlineRead {
  handle: OutlineSessionHandle;
  token: ReadToken;
  readiness: ParentReadiness | null;
}

export interface OutlinePageLoad {
  /** The page as loaded for the requested title, or null while loading. */
  payload: PagePayload | null;
  /** The failure message for the requested title; each surface renders it. */
  error: string | null;
  /** The page's title, once it is no longer the one it was loaded under. */
  movedTo: CanonicalTitle | null;
  /** Start a fresh guarded read, e.g. after a resync bump. */
  reload: () => void;
}

export function useOutlinePageLoad(
  title: RawTitle,
  missingPage: MissingPagePolicy,
  onMoved: (to: CanonicalTitle) => void,
): OutlinePageLoad {
  const [payloadState, setPayloadState] = useState<{
    title: RawTitle;
    payload: PagePayload;
  } | null>(null);
  const [errorState, setErrorState] = useState<{
    title: RawTitle;
    message: string;
  } | null>(null);
  const [resolved, setResolved] = useState<{
    requested: RawTitle;
    page: CanonicalTitle;
  } | null>(null);
  const key: RawTitle = resolved?.requested === title ? resolved.page : title;
  const seqRef = useRef(0);
  const sessionRef = useRef<OutlineSessionHandle | null>(null);
  const readRef = useRef<OutlineRead | null>(null);
  const cancelPutOffRef = useRef<(() => void) | null>(null);
  const missingPageRef = useRef(missingPage);
  missingPageRef.current = missingPage;

  const [movedTo, setMovedTo] = useState<CanonicalTitle | null>(null);
  // Counts the times the page came back to the title it was loaded under.
  const [returns, setReturns] = useState(0);
  const shownRef = useRef<RawTitle | null>(title);
  shownRef.current = title;
  const onMovedRef = useRef(onMoved);
  onMovedRef.current = onMoved;
  // Before the draft that the outline flushes as it goes, which lets the
  // session's views go: the user has gone elsewhere, and is not to be taken
  // along with the page.
  useLayoutEffect(() => {
    shownRef.current = title;
    return () => { shownRef.current = null; };
  }, [title]);

  const payload = payloadState?.title === title ? payloadState.payload : null;
  const loadedRef = useRef(false);
  loadedRef.current = payload !== null;

  const load = useCallback((source: PageReadSource,
                            handle = sessionRef.current) => {
    if (!handle) return;
    const seq = ++seqRef.current;
    cancelPutOffRef.current?.();
    cancelPutOffRef.current = null;
    const previous = readRef.current;
    readRef.current = null;
    if (previous) {
      previous.readiness?.release();
      previous.handle.cancelAuthoritativeRead(previous.token);
    }
    const again = () => load(source, handle);
    const fail = (error: unknown) => {
      const show = () => {
        setErrorState({ title, message: String(error) });
      };
      if (loadedRef.current && statusOf(error) === 404) {
        setTimeout(() => {
          const isWaiting = seq === seqRef.current
            && handle.getSnapshot().moved === null;
          if (isWaiting) show();
        }, TOLD_WITHIN_MS);
      } else show();
      cancelPutOffRef.current = handle.putOff("told", again);
    };
    const from = handle.readSource();
    if (from === null) {
      cancelPutOffRef.current = handle.putOff("readable", again);
      setErrorState(null);
      return;
    }
    const token = handle.beginAuthoritativeRead(from);
    const readiness = source === "parent"
      ? handle.registerParentReadiness(token)
      : null;
    const read: OutlineRead = { handle, token, readiness };
    readRef.current = read;
    setErrorState(null);
    if (readiness) {
      void readiness.promise
        .then((winner) => {
          if (seq !== seqRef.current) return;
          if (readRef.current === read) readRef.current = null;
          if (key === title && winner.page.title !== key) {
            setResolved({ requested: title, page: winner.page.title });
            return;
          }
          setErrorState(null);
          setPayloadState({
            title,
            payload: { ...winner, blocks: handle.getSnapshot().blocks },
          });
        })
        .catch((winnerError: unknown) => {
          if (seq !== seqRef.current) return;
          if (readRef.current === read) readRef.current = null;
          fail(winnerError);
        });
    }
    let behindUntil: BehindUntil = false;
    const putOff = () => {
      if (seq === seqRef.current) {
        cancelPutOffRef.current =
          handle.putOff("answerable", again, behindUntil);
        readRef.current = null;
      }
      readiness?.release();
      handle.cancelAuthoritativeRead(token);
    };
    // A substituted missing page is delivered here too: one delivery path,
    // whatever the response came from.
    const deliver = (page: PagePayload) => {
      if (seq !== seqRef.current) {
        readiness?.release();
        handle.cancelAuthoritativeRead(token);
        return;
      }
      const verdict = handle.judgeAnswer(token, page.blocks, behindUntil);
      if (verdict !== "show") {
        (verdict === "again" ? again : putOff)();
        return;
      }
      const accepted =
        handle.receiveParentAuthoritative(token, page, behindUntil);
      if (readRef.current === read && (accepted || source !== "parent")) {
        readRef.current = null;
      }
      if (accepted && source !== "parent") {
        if (key === title && page.page.title !== key) {
          setResolved({ requested: title, page: page.page.title });
          return;
        }
        setPayloadState({
          title,
          payload: { ...page, blocks: handle.getSnapshot().blocks },
        });
      }
    };
    readPage(key, from, (until) => { behindUntil = until; })
      .then((page) => (page === null ? putOff() : deliver(page)))
      .catch((e: unknown) => {
        const substitute = missingPageRef.current(key, statusOf(e));
        if (substitute) {
          deliver(substitute);
          return;
        }
        const owned = handle.failAuthoritativeRead(token, e);
        if (readRef.current === read && source !== "parent") {
          readRef.current = null;
        }
        if (seq !== seqRef.current) return;
        if (source !== "parent" && owned) fail(e);
      });
  }, [title, key]);

  useEffect(() => {
    setPayloadState(null);
    setErrorState(null);
    const handle = acquireOutlineSession(key, null);
    sessionRef.current = handle;
    setMovedTo(null);
    const unsubscribe = handle.subscribe(() => {
      const { moved } = handle.getSnapshot();
      if (moved === null) return;
      setMovedTo(moved.to);
      if (moved.isHeld || shownRef.current !== title) return;
      unsubscribe();
      if (moved.to !== title) {
        onMovedRef.current(moved.to);
        return;
      }
      setResolved(null);
      setReturns((n) => n + 1);
    });
    // The "page" kind outranks every other loader for this title (see
    // outlineSessions' LOADER_PRECEDENCE): this surface owns the full-payload
    // parent read, so session-started reads should use the same fetch and the
    // same injected missing-page policy the view was constructed with.
    const removeLoader = handle.setAuthoritativeLoader(
      "page",
      (from, onBehind) => loadOutlineBlocks(
        key, (t, s) => missingPageRef.current(t, s), from, onBehind),
    );
    const removeParentController = handle.setParentReadController(
      () => load("parent", handle),
    );
    load("parent", handle);
    return () => {
      unsubscribe();
      seqRef.current += 1;
      const read = readRef.current;
      if (read?.handle === handle) {
        read.readiness?.release();
        removeParentController();
        handle.cancelAuthoritativeRead(read.token);
        readRef.current = null;
      } else removeParentController();
      removeLoader();
      if (sessionRef.current === handle) sessionRef.current = null;
      handle.release();
    };
  }, [load, key, title, returns]);

  // With nothing to show yet, whichever read of the page wins must reach
  // this view, and only a "parent" read hears of the others.
  const reload = useCallback(
    () => load(loadedRef.current ? "resync" : "parent"), [load]);
  return {
    payload,
    error: errorState?.title === title ? errorState.message : null,
    movedTo,
    reload,
  };
}
