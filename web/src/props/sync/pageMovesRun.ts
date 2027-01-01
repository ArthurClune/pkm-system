// pattern: Functional Core
// Runs the record of known pages beside a server whose pages are renamed,
// merged, deleted and made again, and checks where it says each page the tab
// has open has gone. The checks know a page by its birth, which neither its
// title nor its id gives away.
import type { BlockUid, CanonicalTitle } from "../../api/brands";
import { foldWindow, NO_PAGES, notePage, renamedHere, type KnownPages,
         type PageMove } from "../../sync/pageMoves";
import { createPagesServer, TITLES, type ServerPage } from "./pageMovesServer";
import type { Step } from "./pageMovesArbitraries";

/** What the tab runs, and a mutant replaces. */
export interface Follower {
  note: typeof notePage;
  fold: typeof foldWindow;
  renamed: typeof renamedHere;
  apply(moves: readonly PageMove[], title: CanonicalTitle): CanonicalTitle;
}

export const REAL: Follower = {
  note: notePage, fold: foldWindow, renamed: renamedHere,
  apply: (moves, title) => moves.find(({ from }) => from === title)?.to ?? title,
};

/** What the tab has under one title. */
interface View {
  title: CanonicalTitle;
  /** Null once the page is gone and nothing says where to. */
  page: ServerPage | null;
  /** The page's blocks when the tab last had it whole, and those added
   * since, which the tab may or may not have heard of in time. */
  had: ReadonlySet<BlockUid>;
  added: ReadonlySet<BlockUid>;
  /** Another page came under the title, and the tab has not read it. */
  unread?: boolean;
}

export interface Run { problems: string[]; reached: Set<string> }

export function runSteps(steps: readonly Step[], tab: Follower = REAL): Run {
  const server = createPagesServer();
  const problems: string[] = [];
  const reached = new Set<string>();
  let known: KnownPages = NO_PAGES;
  let views: View[] = [];
  let cursor = 0;
  let windowsSinceHead = 0;
  const mergedWith = new Map<number, ServerPage>();
  const everOn = new Map<BlockUid, Set<number>>();
  const everTitled = new Map<number, CanonicalTitle[]>();

  const alive = (page: ServerPage | null): boolean =>
    page !== null && server.pages().includes(page);
  const at = <T>(list: readonly T[], pick: number): T | undefined =>
    list.length > 0 ? list[pick % list.length] : undefined;

  const asRead = (title: CanonicalTitle, page: ServerPage | null): View =>
    ({ title, page, had: new Set(page ? server.on(page.id) : []), added: new Set() });

  const asUnread = (title: CanonicalTitle, page: ServerPage | null): View => {
    const { had } = asRead(title, page);
    return { title, page, had: new Set(), added: had, unread: true };
  };

  const noteAdded = (uid: BlockUid, page: ServerPage): void => {
    views = views.map((view) => view.page === page
      ? { ...view, added: new Set([...view.added, uid]) } : view);
  };

  const noteTitle = (page: ServerPage): void => {
    everTitled.set(page.born, [...everTitled.get(page.born) ?? [], page.title]);
  };
  /** All it has had, and those of what it was merged into. */
  const titlesOf = ({ born }: ServerPage): CanonicalTitle[] => {
    const into = mergedWith.get(born);
    return [...everTitled.get(born) ?? [], ...into ? titlesOf(into) : []];
  };
  const rename = (page: ServerPage, title: CanonicalTitle): "merged" | "renamed" => {
    const target = server.titled(title);
    if (target) {
      const moved = server.on(page.id);
      server.merge(page, target);
      for (const uid of moved) noteAdded(uid, target);
      mergedWith.set(page.born, target);
      return "merged";
    }
    server.retitle(page, title);
    noteTitle(page);
    return "renamed";
  };

  const read = (page: ServerPage): void => {
    known = tab.note(known, { id: page.id, title: page.title, created_at: page.born },
                     server.on(page.id));
    if (views.some((v) => v.title === page.title && v.page !== page)) {
      reached.add("another page read under the title");
    }
    views = [...views.filter(({ title }) => title !== page.title), asRead(page.title, page)]
      .map((v) => v.page === page ? asRead(v.title, page) : v);
  };

  /** Whether most of the blocks a lost page had are on `page`, whichever of
   * the added ones the tab knows. */
  const surelyOn = ({ had, added }: View, page: ServerPage): boolean => {
    const there = (uids: ReadonlySet<BlockUid>) =>
      [...uids].filter((uid) => server.pageOf(uid) === page).length;
    return there(had) * 2 > had.size + added.size - there(added);
  };
  /** Whether most may have been on the page born `born`, at some time: a
   * window that ends before the page's own loss shows them there. */
  const maybeOn = ({ had, added }: View, born: number): boolean => {
    const there = (uids: ReadonlySet<BlockUid>) =>
      [...uids].filter((uid) => everOn.get(uid)?.has(born)).length;
    return (there(had) + there(added)) * 2 > had.size + there(added);
  };

  const tell = (moves: readonly PageMove[], step: string): void => {
    for (const { from } of moves) {
      if (!views.some(({ title }) => title === from)) {
        problems.push(`unknown: told of ${from}, which the tab does not have (${step})`);
      }
    }
    if (moves.some(({ from, to }) =>
      moves.some((other) => other.from === to && other.to === from))) {
      reached.add("swap");
    }
    views = views.map((view) => ({ ...view, title: tab.apply(moves, view.title) }));
    // A lost page's view is now on the page that had its blocks when the
    // tab looked. It reads that one, unless it had the same title.
    for (const view of views.filter(({ page }) => page && !alive(page))) {
      const into = server.titled(view.title);
      if (!into || !maybeOn(view, into.born) || !known.pages.some(({ row, titles }) =>
        row?.created_at === into.born && titles.has(view.title))) continue;
      if (moves.some(({ to }) => to === view.title)) {
        reached.add("merge followed");
        read(into);
      } else views = views.map((v) => v === view ? asUnread(view.title, into) : v);
    }
    // Two lost pages under one title are one to the tab, with the blocks of
    // both.
    const lost = views.filter(({ page }) => page && !alive(page));
    views = views.map((view) => {
      const same = lost.filter(({ title }) => title === view.title);
      return same.length < 2 || !same.includes(view) ? view : {
        ...view, had: new Set(same.flatMap(({ had }) => [...had])),
        added: new Set(same.flatMap(({ added }) => [...added])) };
    });
  };

  const check = (atHead: boolean, step: string): void => {
    for (const view of views) {
      for (const other of views) {
        if (view.title === other.title && view.page !== other.page &&
            alive(view.page) && alive(other.page)) {
          problems.push(`apart: two pages are both under ${view.title} (${step})`);
        }
      }
      const { page } = view;
      if (!page || !alive(page) || page.title === view.title) continue;
      if (page.titledAt <= cursor &&
          !views.some((v) => v.page !== page && v.title === page.title)) {
        problems.push(`prompt: ${view.title} is ${page.title} by now (${step})`);
      }
    }
    if (!atHead) return;
    views = views.map((view) => {
      if (view.page && alive(view.page)) {
        if (view.title !== view.page.title) {
          problems.push(`title: ${view.title} is now ${view.page.title} (${step})`);
        }
        return view.unread ? asUnread(view.title, view.page)
          : asRead(view.title, view.page);
      }
      const into = view.page && server.pages().find((page) => surelyOn(view, page));
      if (into && view.title !== into.title) {
        problems.push(`merge: ${view.title} went into ${into.title} (${step})`);
      }
      if (view.page && !titlesOf(view.page).includes(view.title) &&
          ![...everTitled].some(([born, titles]) =>
            titles.includes(view.title) && maybeOn(view, born))) {
        problems.push(`gone: a page that is gone is now ${view.title} (${step})`);
      }
      if (view.page) reached.add("page gone");
      const page = server.titled(view.title) ?? null;
      return asUnread(view.title, page);
    });
    windowsSinceHead = 0;
  };

  const hear = (limit: number, step: string): void => {
    const { window, next } = server.window(cursor, limit);
    if (next === cursor) return;
    const waiting = views.filter(({ page }) => page && !alive(page));
    cursor = next;
    const told = tab.fold(known, window);
    known = told.known;
    for (const { page } of waiting) {
      if (page && server.pages().some(({ id }) => id === page.id)) {
        reached.add("a page's id is another's");
      }
      if (windowsSinceHead > 0 && window.atHead) reached.add("loss cut across windows");
    }
    windowsSinceHead += 1;
    if (told.moves.length > 0 && !window.atHead) reached.add("told before the head");
    for (const view of views) {
      const titles = view.page && everTitled.get(view.page.born);
      if (titles && titles.length > 2 && titles.at(-1) === titles.at(-3)) {
        reached.add("there and back");
      }
    }
    tell(told.moves, step);
    check(window.atHead, step);
  };

  const catchUp = (step: string): void => {
    while (cursor < server.head()) hear(6, step);
  };

  const take = (step: Step, name: string): void => {
    switch (step.t) {
      case "make": {
        const title = TITLES[step.to];
        if (server.titled(title)) return;
        const page = server.make(title, step.blocks);
        noteTitle(page);
        return;
      }
      case "rename": {
        const page = at(server.pages(), step.page);
        const title = TITLES[step.to];
        if (page && page.title !== title) rename(page, title);
        return;
      }
      case "swap": {
        const page = at(server.pages(), step.page);
        const other = at(server.pages(), step.other);
        const spare = TITLES.find((title) => !server.titled(title));
        if (!page || !other || page === other || !spare) return;
        const [first, second] = [page.title, other.title];
        rename(page, spare);
        rename(other, first);
        rename(page, second);
        return;
      }
      case "delete": {
        const page = at(server.pages(), step.page);
        if (page) server.remove(page);
        return;
      }
      case "addBlock": {
        const page = at(server.pages(), step.page);
        if (!page) return;
        noteAdded(server.addBlock(page), page);
        return;
      }
      case "deleteBlock": {
        const uid = at(server.blocks(), step.block);
        if (uid) server.removeBlock(uid);
        return;
      }
      case "drag": {
        const uid = at(server.blocks(), step.block);
        const page = at(server.pages(), step.page);
        if (!uid || !page) return;
        server.drag(uid, page);
        noteAdded(uid, page);
        return;
      }
      case "read": {
        const page = at(server.pages(), step.page);
        if (page) read(page);
        return;
      }
      case "renameHere": {
        const view = at(views, step.view);
        const page = view && server.titled(view.title);
        const title = TITLES[step.to];
        // The server finds the page by its title, whichever page that is.
        if (!view || !page || page !== view.page || page.title === title) return;
        const merged = rename(page, title) === "merged";
        const told = tab.renamed(known, view.title, title, merged);
        known = told.known;
        reached.add("renamed here");
        tell(told.moves, name);
        // The view goes to the page, and so reads it.
        const into = server.titled(title);
        if (into) read(into);
        return;
      }
      case "pull": return hear(step.limit, name);
      case "catchUp": return catchUp(name);
      case "snapshot": {
        const told = tab.fold(known, server.snapshot());
        known = told.known;
        cursor = server.head();
        reached.add("snapshot");
        tell(told.moves, name);
        check(true, name);
      }
    }
  };

  steps.forEach((step, i) => {
    if (problems.length > 0) return;
    take(step, `step ${i}`);
    for (const uid of server.blocks()) {
      const page = server.pageOf(uid);
      if (page) everOn.set(uid, (everOn.get(uid) ?? new Set()).add(page.born));
    }
  });
  if (problems.length === 0) catchUp("the end");
  return { problems, reached };
}
