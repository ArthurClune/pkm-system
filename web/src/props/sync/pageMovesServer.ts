// pattern: Functional Core
// The pages of a server as the page-moves property needs them: a journal of
// entity ids, windows of it filled in from the present rows
// (routes_sync.changes_payload), and the lowest free id given to a new page.
import type { BlockUid, CanonicalTitle, PageId } from "../../api/brands";
import type { PageWindow } from "../../sync/pageMoves";
import { canonicalTitleOf, pageIdOf, uidOf } from "../../test-mint";

export const TITLES = ["A", "B", "C", "D", "E"].map(canonicalTitleOf);

/** `born` is the page itself: no other ever has it. */
export interface ServerPage {
  readonly id: PageId;
  readonly born: number;
  title: CanonicalTitle;
  /** The journal's head once it got its title. */
  titledAt: number;
}

export function createPagesServer() {
  const pages = new Map<PageId, ServerPage>();
  const blocks = new Map<BlockUid, PageId>();
  const journal: ({ page: PageId } | { block: BlockUid })[] = [];
  let births = 0;
  let uids = 0;

  const titled = (title: CanonicalTitle): ServerPage | undefined =>
    [...pages.values()].find((page) => page.title === title);
  const on = (id: PageId): BlockUid[] =>
    [...blocks].flatMap(([uid, page]) => page === id ? [uid] : []);

  const retitle = (page: ServerPage, title: CanonicalTitle): void => {
    page.title = title;
    journal.push({ page: page.id });
    page.titledAt = journal.length;
  };
  const addBlock = (page: ServerPage): BlockUid => {
    const uid = uidOf(`block${String(uids++).padStart(4, "0")}`);
    blocks.set(uid, page.id);
    journal.push({ block: uid });
    return uid;
  };
  const row = ({ id, title, born }: ServerPage) => ({ id, title, created_at: born });

  return {
    pages: () => [...pages.values()],
    blocks: () => [...blocks.keys()],
    head: () => journal.length,
    titled, on, retitle, addBlock,
    pageOf: (uid: BlockUid) => {
      const id = blocks.get(uid);
      return id === undefined ? undefined : pages.get(id);
    },
    make: (title: CanonicalTitle, count: number): ServerPage => {
      const id = pageIdOf(Math.max(0, ...pages.keys()) + 1);
      const page = { id, born: ++births, title, titledAt: 0 };
      pages.set(id, page);
      retitle(page, title);
      for (let i = 0; i < count; i++) addBlock(page);
      return page;
    },
    /** As page_changes does it: the blocks first, the page's own row last. */
    merge: (source: ServerPage, target: ServerPage): void => {
      for (const uid of on(source.id)) {
        blocks.set(uid, target.id);
        journal.push({ block: uid });
      }
      journal.push({ page: target.id });
      pages.delete(source.id);
      journal.push({ page: source.id });
    },
    remove: (page: ServerPage): void => {
      for (const uid of on(page.id)) {
        blocks.delete(uid);
        journal.push({ block: uid });
      }
      pages.delete(page.id);
      journal.push({ page: page.id });
    },
    removeBlock: (uid: BlockUid): void => {
      blocks.delete(uid);
      journal.push({ block: uid });
    },
    drag: (uid: BlockUid, to: ServerPage): void => {
      blocks.set(uid, to.id);
      journal.push({ block: uid });
    },
    window: (since: number, limit: number): { window: PageWindow; next: number } => {
      const rows = journal.slice(since, since + limit);
      const uidsHere = new Set(rows.flatMap((r) => "block" in r ? [r.block] : []));
      const live = [...uidsHere].flatMap((uid) => {
        const page_id = blocks.get(uid);
        return page_id === undefined ? [] : [{ uid, page_id }];
      });
      const ids = new Set([...rows.flatMap((r) => "page" in r ? [r.page] : []),
                           ...live.map(({ page_id }) => page_id)]);
      const next = since + rows.length;
      return { next, window: {
        whole: false, atHead: next >= journal.length,
        pages: [...ids].flatMap((id) => {
          const page = pages.get(id);
          return page ? [row(page)] : [];
        }),
        blocks: live,
        tombstones: [
          ...[...ids].filter((id) => !pages.has(id))
            .map((id) => ({ kind: "page" as const, entity_id: String(id) })),
          ...[...uidsHere].filter((uid) => !blocks.has(uid))
            .map((uid) => ({ kind: "block" as const, entity_id: uid })),
        ],
      } };
    },
    snapshot: (): PageWindow => ({
      whole: true, atHead: true, tombstones: [],
      pages: [...pages.values()].map(row),
      blocks: [...blocks].map(([uid, page_id]) => ({ uid, page_id })),
    }),
  };
}
