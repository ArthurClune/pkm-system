// pattern: Imperative Shell
// The outline of the undo property's page: the real session, opened, kept and
// left as useOutline does it, and beside it what the session should hold by
// contracts/frontend-editor.md § Per-title outline sessions. A replay on a page
// that a session holds goes by that, whatever the server has by then. Whether
// an answer is adopted or the tree is kept is pageRead.prop.ts's to judge:
// here either will do, and nothing else.
import type { CanonicalTitle } from "../../api/brands";
import type { BlockNode } from "../../api/payloads";
import type { BlockOp } from "../../api/ops";
import { acquireOutlineSession, hearOutlineBatch, peekOutlineSession,
         repairActiveOutlineSessions, type OutlineLoader,
         type OutlineSessionHandle } from "../../outline/outlineSessions";
import { registerOutlineHistory } from "../../outline/undoManager";
import { clientIdOf, orderIdxOf, uidOf } from "../../test-mint";
import { block } from "../../test-helpers";
import type { Page, Row } from "./undoModel";

export const uid = (id: number) => uidOf(`tuid-${id}`);
const OTHER = clientIdOf("other");

export const blocksOf = (page: Page, under?: number): BlockNode[] =>
  page.filter((row) => row.under === under).map(({ id, key, text }) =>
    block(`tuid-${id}`, text, { order_idx: orderIdxOf(key),
                                children: blocksOf(page, id) }));

const rowsOf = (blocks: readonly BlockNode[], under?: number): Row[] =>
  blocks.flatMap((node) => {
    const id = Number(node.uid.slice("tuid-".length));
    return [{ id, under, key: node.order_idx, text: node.text },
            ...rowsOf(node.children, id)];
  });

/** What a page shows, but for the order of blocks under another, and the keys
 * that a move goes by. */
const lookOf = (page: Page): string => [
  page.filter((row) => row.under === undefined)
    .map(({ id, key }) => `${id}@${key}`).join(),
  ...page.map(({ id, under, text }) => `${id}<${under ?? ""}:${text}`).sort()]
  .join("\n");

/** The page around the outline. */
export interface Surroundings {
  title(): CanonicalTitle;
  readonly replica: boolean;
  /** As the server has it, and with this tab's undelivered writes on it. */
  server(): Page;
  mine(): Page;
  isWaiting(): boolean;
  /** An answer with the writes that still wait put on it. */
  rebased(page: Page): Page;
  /** `page` as another device's batch leaves it. */
  heard(page: Page, ops: readonly BlockOp[]): Page;
  problem(line: string): void;
  reached(label: string): void;
}

/** A read that the session sent for itself. */
interface Look {
  readonly page: Page;
  readonly release: (page: Page) => void;
}

export class UndoOutline {
  /** What the session holds, null while none has the page. */
  #shown: Page | null = null;
  #view: { handle: OutlineSessionHandle; leave: () => void } | null = null;
  #look: Look | null = null;
  /** What the last answer would leave. */
  #answered: Page | null = null;
  #unheard: (readonly BlockOp[])[] = [];
  #repairs = 0;
  #showsRefused = false;
  #notice: string | null = null;
  readonly #at: Surroundings;

  constructor(at: Surroundings) { this.#at = at; }

  get shown(): Page | null { return this.#shown; }
  get isOpen(): boolean { return this.#view !== null; }
  get isReading(): boolean { return this.#look !== null; }
  /** Delivery stands still until the page is read again. */
  get isRepairing(): boolean { return this.#repairs > 0; }

  /** A write that the server refused stays on it until it is read again. */
  get showsRefused(): boolean {
    return this.#shown !== null && this.#showsRefused;
  }

  /** What was said in it since this was last asked. */
  takeNotice(): string | null {
    const notice = this.#notice;
    this.#notice = null;
    return notice;
  }

  open(): void {
    if (this.#view !== null) return;
    const title = this.#at.title();
    const handle = acquireOutlineSession(title, null);
    const source = handle.readSource();
    // The view says "Loading…" until the writes settle.
    if (source === null || (source === "replica" && !this.#at.replica)) {
      handle.release();
      return;
    }
    const token = handle.beginAuthoritativeRead(source);
    const page = source === "server" ? this.#at.server() : this.#at.mine();
    handle.receiveAuthoritative(token, blocksOf(page));
    this.#shown = page;
    this.#showsRefused = false;
    const leaves = [
      handle.setAuthoritativeLoader("editable", this.#load),
      registerOutlineHistory(title, {
        flushPending: () => true, applyFocus: () => undefined,
        showNotice: (text) => { this.#notice = text; },
        clearNotice: () => { this.#notice = null; },
      }),
      () => { handle.release(); },
    ];
    this.#view = { handle, leave: () => { for (const go of leaves) go(); } };
  }

  readonly #load: OutlineLoader = (source) => new Promise((resolve) => {
    if (source === "replica") {
      const page = this.#at.mine();
      this.#answered = this.#at.replica ? page : this.#answered;
      resolve(this.#at.replica ? blocksOf(page) : null);
      return;
    }
    this.#look = { page: this.#at.server(), release: (page) => {
      // Only a repair takes one while writes wait.
      this.#answered = this.#at.rebased(page);
      resolve(blocksOf(page));
    } };
  });

  /** A session stays while a write of this tab's waits or a read is out. */
  close(): void {
    if (this.#view === null) return;
    const { moved } = this.#view.handle.getSnapshot();
    this.#view.leave();
    this.#view = null;
    if (moved !== null) this.#drop();
    this.#dropIfDone();
  }

  /** The page has left its title. What was read under it is shown nowhere. */
  #drop(): void {
    this.#shown = null;
    this.answer(false);
    this.#answered = null;
  }

  #dropIfDone(): void {
    if (this.#view === null && this.#look === null && !this.#at.isWaiting()) {
      this.#shown = null;
    }
  }

  /** This tab wrote to the page. */
  wrote(put: (page: Page) => Page): void {
    if (this.#shown !== null) this.#shown = put(this.#shown);
  }

  /** Another device did, and its batch is on the way. */
  sends(ops: readonly BlockOp[]): void { this.#unheard.push(ops); }

  hear(): void {
    for (const ops of this.#unheard.splice(0)) {
      hearOutlineBatch({ client_id: OTHER, ts: 1, ops: [...ops] });
      if (this.#view === null || this.#shown === null) continue;
      this.#shown = this.#at.heard(this.#shown, ops);
      this.#at.reached("another device's batch comes to an open outline");
    }
  }

  /** The server refused a write: what the sync session does about it. */
  repair(): void {
    this.#showsRefused = true;
    this.#repairs += 1;
    void repairActiveOutlineSessions().catch(() => undefined)
      .finally(() => { this.#repairs -= 1; });
  }

  /** The page has another title. */
  renamed(): void { if (this.#view === null) this.#drop(); }

  answer(isLate: boolean): boolean {
    if (this.#look === null) return false;
    const { page, release } = this.#look;
    this.#look = null;
    release(isLate ? this.#at.server() : page);
    return true;
  }

  /** Once the app has done what it can: judges what the session holds, and
   * has the view of a page that was renamed go to it. */
  check(): void {
    const handle = this.#view?.handle ?? peekOutlineSession(this.#at.title());
    const snapshot = handle?.getSnapshot();
    if (this.#view === null) handle?.release();
    const answered = this.#answered;
    this.#answered = null;
    this.#dropIfDone();
    if (this.#shown === null || snapshot === undefined) {
      if ((this.#shown === null) !== (snapshot === undefined)) {
        this.#at.problem(`shown: ${snapshot ? "a" : "no"} session has the page`);
      }
      return;
    }
    // The newest last, as a step counts them.
    const now = rowsOf(snapshot.blocks).sort((a, b) =>
      a.under === undefined && b.under === undefined ? a.key - b.key
        : a.id - b.id);
    const looks = lookOf(now);
    if (looks !== lookOf(this.#shown)
        && (answered === null || looks !== lookOf(answered))) {
      this.#at.problem(`shown: ${JSON.stringify(now)}, not ${
        JSON.stringify(this.#shown)}`);
    }
    this.#shown = now;
    if (answered !== null && looks === lookOf(answered)) {
      this.#showsRefused = false;
    }
    if (snapshot.moved && !snapshot.moved.isHeld && this.#view !== null) {
      this.close();
      this.open();
    }
  }
}
