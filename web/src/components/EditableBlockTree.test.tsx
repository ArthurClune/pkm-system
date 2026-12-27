import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  block, canonicalTitleOf, clientIdOf, confirmYes, makeSync, orderIdxOf,
  servePageApplyingSent, stubFetch, uidOf, type SyncFake,
} from "../test-helpers";
import { BlockRefContext } from "../contexts";
import { SyncContext } from "../sync/SyncProvider";
import type { BlockUid } from "../api/brands";
import type { BlockNode } from "../api/payloads";
import type { OutlineHandlers } from "../outline/handlers";
import { useOutline } from "../outline/useOutline";
import { sha256Hex } from "../replica/sha256";
import { EditableBlockTree } from "./EditableBlockTree";

function handlers(): OutlineHandlers {
  return {
    onFocusBlock: vi.fn(), onBlurBlock: vi.fn(), onDraftStart: vi.fn(() => true),
    onDraftChange: vi.fn(),
    onFlushDraft: vi.fn(() => true),
    pendingDraft: vi.fn(() => null), onInputUnmount: vi.fn(),
    subscribeDraftEnd: vi.fn(() => () => {}),
    onSplit: vi.fn(), onIndent: vi.fn(), onOutdent: vi.fn(),
    onMoveSubtreeUp: vi.fn(), onMoveSubtreeDown: vi.fn(),
    onBackspaceAtStart: vi.fn(),
    onArrow: vi.fn(), onToggleCollapsed: vi.fn(), onSetHeading: vi.fn(),
    onSetViewType: vi.fn(),
    onToggleTodo: vi.fn(), onSetText: vi.fn(), onEditInBlock: vi.fn(() => false),
    onFiles: vi.fn(() => Promise.resolve(false)),
    onGoodlinks: vi.fn(), onCopyNotice: vi.fn(), onLinkLocalFile: vi.fn(), onPasteOutline: vi.fn(),
    onStartBlockSelection: vi.fn(), onSelectBlock: vi.fn(),
    onExtendBlockSelection: vi.fn(),
    onClearBlockSelection: vi.fn(), onDragStartBlock: vi.fn(),
    onIndentSelection: vi.fn(), onOutdentSelection: vi.fn(),
    onMoveSelectionUp: vi.fn(), onMoveSelectionDown: vi.fn(),
    onDeleteBlockSelection: vi.fn(), onRefusedEdit: vi.fn(),
    onUndo: vi.fn(() => true), onRedo: vi.fn(() => true),
  };
}

const BLOCKS = [
  block("tuid-u1", "hello [[World]]", { order_idx: orderIdxOf(0) }),
  block("tuid-u2", "{{[[TODO]]}} task", { order_idx: orderIdxOf(1) }),
];

function mount(h: OutlineHandlers, focus: { uid: BlockUid; cursor: number } | null,
               readOnly = false) {
  return render(
    <MemoryRouter>
      <EditableBlockTree blocks={BLOCKS} focus={focus} handlers={h}
                         readOnly={readOnly} />
    </MemoryRouter>);
}

function focusedTextarea(): HTMLTextAreaElement {
  return screen.getByRole("textbox") as HTMLTextAreaElement;
}

test("unfocused blocks render segments; clicking one focuses it at text end", () => {
  const h = handlers();
  mount(h, null);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByRole("link", { name: "World" })).toBeInTheDocument();
  fireEvent.click(screen.getByText(/hello/));
  expect(h.onFocusBlock).toHaveBeenCalledWith("tuid-u1", "hello [[World]]".length);
});

test("quoted display hides the prefix while editing exposes the raw source", () => {
  const quoted = [block("tuid-q1", "> **hello** [[World]]")];
  const h = handlers();
  const view = render(
    <MemoryRouter>
      <EditableBlockTree blocks={quoted} focus={null} handlers={h}
                         readOnly={false} />
    </MemoryRouter>);
  const display = view.container.querySelector('[data-uid="tuid-q1"] .quote-block');
  expect(display).not.toBeNull();
  expect(display).toHaveTextContent("hello World");
  expect(display).not.toHaveTextContent("> ");
  expect(display!.querySelector(".quote")).toBeNull();

  view.rerender(
    <MemoryRouter>
      <EditableBlockTree blocks={quoted} focus={{ uid: uidOf("tuid-q1"), cursor: 0 }}
                         handlers={h} readOnly={false} />
    </MemoryRouter>);
  expect(focusedTextarea()).toHaveValue("> **hello** [[World]]");
});

test("a TODO inside a quote remains interactive", () => {
  const h = handlers();
  render(
    <MemoryRouter>
      <EditableBlockTree blocks={[block("tuid-q1", "> {{[[TODO]]}} task")]}
                         focus={null} handlers={h} readOnly={false} />
    </MemoryRouter>);
  fireEvent.click(screen.getByRole("checkbox", { name: "TODO" }));
  expect(h.onToggleTodo).toHaveBeenCalledWith("tuid-q1");
});

test("removing the quote prefix removes quote presentation", () => {
  const h = handlers();
  const view = render(
    <MemoryRouter>
      <EditableBlockTree blocks={[block("tuid-q1", "> hello")]} focus={null}
                         handlers={h} readOnly={false} />
    </MemoryRouter>);
  expect(view.container.querySelector('[data-uid="tuid-q1"] .quote-block')).not.toBeNull();
  view.rerender(
    <MemoryRouter>
      <EditableBlockTree blocks={[block("tuid-q1", "hello")]} focus={null}
                         handlers={h} readOnly={false} />
    </MemoryRouter>);
  expect(view.container.querySelector('[data-uid="tuid-q1"] .quote-block')).toBeNull();
});

test("bullet shows the closed ring only when collapsed with children", () => {
  const blocks = [
    block("tuid-p1", "parent", { collapsed: true, order_idx: orderIdxOf(0),
                            children: [block("tuid-c1", "child")] }),
    block("tuid-p2", "collapsed leaf", { collapsed: true, order_idx: orderIdxOf(1) }),
  ];
  const { container } = render(
    <MemoryRouter>
      <EditableBlockTree blocks={blocks} focus={null} handlers={handlers()}
                         readOnly={false} />
    </MemoryRouter>);
  expect(container.querySelector('[data-uid="tuid-p1"] .bullet.closed')).not.toBeNull();
  expect(container.querySelector('[data-uid="tuid-p2"] .bullet.closed')).toBeNull();
});

test("chevron toggles collapse via handler; todo checkbox toggles via handler", () => {
  const h = handlers();
  const withKids = [block("tuid-p", "parent", {
    order_idx: orderIdxOf(0), children: [block("tuid-k", "kid", { order_idx: orderIdxOf(0) })],
  })];
  render(
    <MemoryRouter>
      <EditableBlockTree blocks={withKids} focus={null} handlers={h}
                         readOnly={false} />
    </MemoryRouter>);
  // jsdom does not apply the stylesheet's `.chevron.hidden { visibility:
  // hidden }`, so the childless "kid" block's chevron is still
  // reachable by role in this test even though the browser would hide it
  // visually.
  fireEvent.click(screen.getAllByRole("button", { name: "toggle children" })[0]);
  expect(h.onToggleCollapsed).toHaveBeenCalledWith("tuid-p", true);
});

test("todo checkbox is enabled in the editable tree and reports its uid", () => {
  const h = handlers();
  mount(h, null);
  const box = screen.getByRole("checkbox");
  expect(box).toBeEnabled();
  fireEvent.click(box);
  expect(h.onToggleTodo).toHaveBeenCalledExactlyOnceWith("tuid-u2");
  // a click on the row's text opens the editor; one on the box must not
  expect(h.onFocusBlock).not.toHaveBeenCalled();
});

test("chevron is disabled on a childless block; enabled on a block with children", () => {
  const h = handlers();
  const t = [block("tuid-p", "parent", {
    order_idx: orderIdxOf(0), children: [block("tuid-k", "kid", { order_idx: orderIdxOf(0) })],
  })];
  render(
    <MemoryRouter>
      <EditableBlockTree blocks={t} focus={null} handlers={h} readOnly={false} />
    </MemoryRouter>);
  const [parentChevron, kidChevron] =
    screen.getAllByRole("button", { name: "toggle children" });
  expect(parentChevron).toBeEnabled();
  expect(kidChevron).toBeDisabled();
  fireEvent.click(kidChevron);
  expect(h.onToggleCollapsed).not.toHaveBeenCalled();
});

test("readOnly disables the chevron (even with children) and the todo checkbox", () => {
  const h = handlers();
  const t = [
    block("tuid-p", "parent", {
      order_idx: orderIdxOf(0), children: [block("tuid-k", "kid", { order_idx: orderIdxOf(0) })],
    }),
    block("tuid-u2", "{{[[TODO]]}} task", { order_idx: orderIdxOf(1) }),
  ];
  render(
    <MemoryRouter>
      <EditableBlockTree blocks={t} focus={null} handlers={h} readOnly={true} />
    </MemoryRouter>);
  const parentChevron =
    screen.getAllByRole("button", { name: "toggle children" })[0];
  expect(parentChevron).toBeDisabled();
  fireEvent.click(parentChevron);
  expect(h.onToggleCollapsed).not.toHaveBeenCalled();

  const box = screen.getByRole("checkbox");
  expect(box).toBeDisabled();
  fireEvent.click(box);
  expect(h.onToggleTodo).not.toHaveBeenCalled();
});

test("fallback renders nested rich text but exposes no editor controls", () => {
  const h = handlers();
  const { container } = render(
    <MemoryRouter>
      <EditableBlockTree
        blocks={[block("parent", "Papers", {
          heading: 2,
          children: [block("tuid-child", "read [[Paper]]")],
        })]}
        focus={null}
        handlers={h}
        readOnly={false}
        fallback
      />
    </MemoryRouter>,
  );

  expect(screen.getByText("Papers").closest("h2")).not.toBeNull();
  expect(screen.getByRole("link", { name: "Paper" })).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: "toggle children" })[0])
    .toBeDisabled();
  const bullet = container.querySelector('[data-uid="parent"] .bullet');
  expect(bullet).not.toHaveAttribute("role");
  expect(bullet).not.toHaveAttribute("tabindex");
  fireEvent.click(screen.getByText("Papers"));
  expect(h.onFocusBlock).not.toHaveBeenCalled();
});

test("an emptied (previously-written) block still renders a clickable, focusable block-text", () => {
  const h = handlers();
  const emptied = [block("tuid-u1", "", { order_idx: orderIdxOf(0) })];
  const { container } = render(
    <MemoryRouter>
      <EditableBlockTree blocks={emptied} focus={null} handlers={h}
                         readOnly={false} />
    </MemoryRouter>);
  const row = container.querySelector('.block-row[data-uid="tuid-u1"]');
  expect(row).not.toBeNull();
  const blockText = row!.querySelector(".block-text");
  expect(blockText).not.toBeNull();
  fireEvent.click(blockText!);
  expect(h.onFocusBlock).toHaveBeenCalledWith("tuid-u1", 0);
});

test("collapsed children are hidden", () => {
  const h = handlers();
  const t = [block("tuid-p", "parent", {
    order_idx: orderIdxOf(0), collapsed: true,
    children: [block("tuid-k", "hidden kid", { order_idx: orderIdxOf(0) })],
  })];
  render(
    <MemoryRouter>
      <EditableBlockTree blocks={t} focus={null} handlers={h} readOnly={false} />
    </MemoryRouter>);
  expect(screen.queryByText("hidden kid")).toBeNull();
});

test("/upload strips the trigger and hands picked files to onFiles", () => {
  const h = handlers();
  mount(h, { uid: uidOf("tuid-u1"), cursor: 0 });
  const ta = focusedTextarea();
  fireEvent.change(ta, { target: { value: "/upload" } });
  ta.setSelectionRange(7, 7);
  expect(screen.getByRole("option", { name: "upload file…" })).toBeInTheDocument();
  fireEvent.keyDown(ta, { key: "Enter" }); // pick /upload
  expect(h.onSplit).not.toHaveBeenCalled(); // Enter consumed by the popup
  expect(h.onDraftChange).toHaveBeenLastCalledWith("tuid-u1", ""); // trigger stripped
  // The pick gives up the block itself rather than relying on the
  // native dialog to blur it. The stripped-trigger draft must be registered
  // before the blur flushes it, so onDraftChange's call precedes onBlurBlock's.
  expect(h.onBlurBlock).toHaveBeenCalledWith("tuid-u1");
  expect(vi.mocked(h.onDraftChange).mock.invocationCallOrder[0])
    .toBeLessThan(vi.mocked(h.onBlurBlock).mock.invocationCallOrder[0]);
  const input = screen.getByLabelText("Upload file") as HTMLInputElement;
  const file = new File(["x"], "pic.png", { type: "image/png" });
  fireEvent.change(input, { target: { files: [file] } });
  expect(h.onFiles).toHaveBeenCalledWith("tuid-u1", [file]);
});

test("the upload input survives the block blurring while the native picker is "
     + "open, so a late file choice still reaches onFiles", () => {
  const h = handlers();
  const view = mount(h, { uid: uidOf("tuid-u1"), cursor: 0 });
  const ta = focusedTextarea();
  fireEvent.change(ta, { target: { value: "/upload" } });
  ta.setSelectionRange(7, 7);
  fireEvent.keyDown(ta, { key: "Enter" }); // pick /upload, opens the native dialog

  // The native dialog taking focus blurs the textarea; in the real app
  // onBlurBlock -> setFocus(null) unmounts BlockInput while the picker is
  // still open. Simulate that focus loss here.
  view.rerender(
    <MemoryRouter>
      <EditableBlockTree blocks={BLOCKS} focus={null} handlers={h}
                         readOnly={false} />
    </MemoryRouter>);
  expect(screen.queryByRole("textbox")).toBeNull(); // BlockInput did unmount

  const input = screen.getByLabelText("Upload file") as HTMLInputElement;
  const file = new File(["x"], "pic.png", { type: "image/png" });
  fireEvent.change(input, { target: { files: [file] } });
  expect(h.onFiles).toHaveBeenCalledWith("tuid-u1", [file]);
});

test("only one upload input exists in the tree regardless of block count", () => {
  mount(handlers(), { uid: uidOf("tuid-u1"), cursor: 0 });
  expect(screen.getAllByLabelText("Upload file")).toHaveLength(1);
});

test("a readOnly tree renders no upload input", () => {
  mount(handlers(), null, true);
  expect(screen.queryByLabelText("Upload file")).toBeNull();
});

function mountSelected(
  h: OutlineHandlers,
  selection: { anchor: BlockUid; head: BlockUid },
  readOnly = false,
) {
  return render(
    <MemoryRouter>
      <EditableBlockTree blocks={BLOCKS} focus={null} selection={selection}
                         handlers={h} readOnly={readOnly} />
    </MemoryRouter>);
}

test("selected block rows get the selected class", () => {
  const { container } = mountSelected(handlers(), { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u2") });
  expect(container.querySelector('.block-row.selected[data-uid="tuid-u1"]')).not.toBeNull();
  expect(container.querySelector('.block-row.selected[data-uid="tuid-u2"]')).not.toBeNull();
});

test("Shift+Arrow on the selection extends it; Escape clears it", () => {
  const h = handlers();
  const { container } = mountSelected(h, { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u1") });
  const tree = container.querySelector(".block-tree") as HTMLDivElement;
  fireEvent.keyDown(tree, { key: "ArrowDown", shiftKey: true });
  expect(h.onExtendBlockSelection).toHaveBeenCalledWith("down");
  fireEvent.keyDown(tree, { key: "Escape" });
  expect(h.onClearBlockSelection).toHaveBeenCalled();
});

test("Tab and Shift-Tab indent and outdent an editable selection", () => {
  const h = handlers();
  const { container } = mountSelected(h, { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u2") });
  const tree = container.querySelector(".block-tree") as HTMLDivElement;

  expect(fireEvent.keyDown(tree, { key: "Tab" })).toBe(false);
  expect(h.onIndentSelection).toHaveBeenCalledTimes(1);
  expect(fireEvent.keyDown(tree, { key: "Tab", shiftKey: true })).toBe(false);
  expect(h.onOutdentSelection).toHaveBeenCalledTimes(1);
});

test("Tab does not mutate a read-only selection", () => {
  const h = handlers();
  const { container } = mountSelected(
    h, { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u2") }, true,
  );
  const tree = container.querySelector(".block-tree") as HTMLDivElement;

  expect(fireEvent.keyDown(tree, { key: "Tab" })).toBe(true);
  expect(fireEvent.keyDown(tree, { key: "Tab", shiftKey: true })).toBe(true);
  expect(h.onIndentSelection).not.toHaveBeenCalled();
  expect(h.onOutdentSelection).not.toHaveBeenCalled();
});

test("a plain arrow collapses the selection back to editing the head", () => {
  const h = handlers();
  const { container } = mountSelected(h, { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u2") });
  const tree = container.querySelector(".block-tree") as HTMLDivElement;
  fireEvent.keyDown(tree, { key: "ArrowDown" });
  expect(h.onFocusBlock).toHaveBeenCalledWith("tuid-u2", 0);
});

test("Cmd-C copies the selected blocks' text in document order", () => {
  const writeText = vi.fn();
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText }, configurable: true,
  });
  const h = handlers();
  const { container } = mountSelected(h, { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u2") });
  const tree = container.querySelector(".block-tree") as HTMLDivElement;
  fireEvent.keyDown(tree, { key: "c", metaKey: true });
  expect(writeText).toHaveBeenCalledWith("hello [[World]]\n{{[[TODO]]}} task");
});

test("Ctrl+Cmd+Arrow extends an active selection block-by-block", () => {
  const h = handlers();
  const { container } = mountSelected(h, { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u1") });
  const tree = container.querySelector(".block-tree") as HTMLDivElement;
  expect(fireEvent.keyDown(tree, {
    key: "ArrowDown", ctrlKey: true, metaKey: true,
  })).toBe(false);
  expect(h.onExtendBlockSelection).toHaveBeenCalledWith("down");
  expect(fireEvent.keyDown(tree, {
    key: "ArrowUp", ctrlKey: true, metaKey: true,
  })).toBe(false);
  expect(h.onExtendBlockSelection).toHaveBeenCalledWith("up");
  expect(h.onMoveSelectionUp).not.toHaveBeenCalled();
  expect(h.onMoveSelectionDown).not.toHaveBeenCalled();
});

test("Shift+Cmd+Arrow moves a selection before plain Shift handling", () => {
  const h = handlers();
  const { container } = mountSelected(h, { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u2") });
  const tree = container.querySelector(".block-tree") as HTMLDivElement;

  expect(fireEvent.keyDown(tree, {
    key: "ArrowUp", shiftKey: true, metaKey: true,
  })).toBe(false);
  expect(h.onMoveSelectionUp).toHaveBeenCalledTimes(1);
  expect(fireEvent.keyDown(tree, {
    key: "ArrowDown", shiftKey: true, metaKey: true,
  })).toBe(false);
  expect(h.onMoveSelectionDown).toHaveBeenCalledTimes(1);
  expect(h.onExtendBlockSelection).not.toHaveBeenCalled();
});

// A table renders its cell editor and filter inside a block row, and a
// click there stops propagating, so the block selection stays standing.
test("keys typed into a field inside a block leave a selection alone", () => {
  const writeText = vi.fn();
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText }, configurable: true,
  });
  const h = handlers();
  const { container } = mountSelected(h, { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u2") });
  const row = container.querySelector('.block-row[data-uid="tuid-u1"]')!;
  const cell = row.appendChild(document.createElement("textarea"));
  const filter = row.appendChild(document.createElement("input"));

  for (const field of [cell, filter]) {
    expect(fireEvent.keyDown(field, {
      key: "ArrowUp", shiftKey: true, metaKey: true,
    })).toBe(true);
    expect(fireEvent.keyDown(field, { key: "c", metaKey: true })).toBe(true);
    expect(fireEvent.keyDown(field, { key: "Backspace" })).toBe(true);
  }
  expect(h.onMoveSelectionUp).not.toHaveBeenCalled();
  expect(h.onDeleteBlockSelection).not.toHaveBeenCalled();
  expect(writeText).not.toHaveBeenCalled();
});

test("keys on a focused todo checkbox leave a selection alone", () => {
  const h = handlers();
  mountSelected(h, { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u2") });
  const box = screen.getByRole("checkbox");
  box.focus();
  fireEvent.keyDown(box, { key: "Backspace" });
  fireEvent.keyDown(box, { key: "Backspace", metaKey: true });
  fireEvent.keyDown(box, { key: "Enter" });
  expect(h.onDeleteBlockSelection).not.toHaveBeenCalled();
  expect(h.onFocusBlock).not.toHaveBeenCalled();
});

// A key close leaves focus on the cell, a `<td>` that isEditableTarget does
// not count, and the island lets chords through to the tree.
test("chords on a focused table cell leave a selection alone", async () => {
  const writeText = vi.fn();
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText }, configurable: true,
  });
  const h = handlers();
  const withTable = [...BLOCKS, block("tuid-t", "{{table}}", {
    order_idx: orderIdxOf(2), children: [
      block("tuid-th", "Name", { children: [block("tuid-th2", "Size")] }),
      block("tuid-tr", "apache", { children: [block("tuid-tr2", "40")] }),
    ] })];
  render(
    <MemoryRouter>
      <EditableBlockTree blocks={withTable} focus={null}
                         selection={{ anchor: uidOf("tuid-u1"),
                                      head: uidOf("tuid-u2") }}
                         handlers={h} readOnly={false} />
    </MemoryRouter>);
  await screen.findByText(/of \d+ rows/);
  const cell = screen.getByRole("cell", { name: "apache" });
  expect(cell).toHaveAttribute("tabindex", "0");
  cell.focus();

  fireEvent.keyDown(cell, { key: "Backspace", metaKey: true });
  fireEvent.keyDown(cell, { key: "ArrowUp", shiftKey: true, metaKey: true });
  fireEvent.keyDown(cell, { key: "c", metaKey: true });
  expect(h.onDeleteBlockSelection).not.toHaveBeenCalled();
  expect(h.onMoveSelectionUp).not.toHaveBeenCalled();
  expect(writeText).not.toHaveBeenCalled();
});

test("selected Option+Arrow remains unhandled", () => {
  const h = handlers();
  const { container } = mountSelected(h, { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u2") });
  const tree = container.querySelector(".block-tree") as HTMLDivElement;

  expect(fireEvent.keyDown(tree, { key: "ArrowUp", altKey: true })).toBe(true);
  expect(fireEvent.keyDown(tree, { key: "ArrowDown", altKey: true })).toBe(true);
  expect(h.onMoveSelectionUp).not.toHaveBeenCalled();
  expect(h.onMoveSelectionDown).not.toHaveBeenCalled();
  expect(h.onExtendBlockSelection).not.toHaveBeenCalled();
  expect(h.onFocusBlock).not.toHaveBeenCalled();
});

test("read-only Shift+Cmd does not move or extend a selection", () => {
  const h = handlers();
  const { container } = mountSelected(
    h, { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u2") }, true,
  );
  const tree = container.querySelector(".block-tree") as HTMLDivElement;

  expect(fireEvent.keyDown(tree, {
    key: "ArrowUp", shiftKey: true, metaKey: true,
  })).toBe(true);
  expect(h.onMoveSelectionUp).not.toHaveBeenCalled();
  expect(h.onExtendBlockSelection).not.toHaveBeenCalled();
});

test("Backspace/Delete on a selection deletes the whole group", () => {
  const h = handlers();
  const { container } = mountSelected(h, { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u2") });
  const tree = container.querySelector(".block-tree") as HTMLDivElement;
  fireEvent.keyDown(tree, { key: "Backspace" });
  expect(h.onDeleteBlockSelection).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(tree, { key: "Delete" });
  expect(h.onDeleteBlockSelection).toHaveBeenCalledTimes(2);
});

test("read-only Backspace/Delete cannot destroy a selection", () => {
  const h = handlers();
  const { container } = mountSelected(h, { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u2") }, true);
  const tree = container.querySelector(".block-tree") as HTMLDivElement;

  // not handled: the event stays uncancelled, exactly like read-only
  // Shift+Cmd+Arrow above
  expect(fireEvent.keyDown(tree, { key: "Backspace" })).toBe(true);
  expect(fireEvent.keyDown(tree, { key: "Delete" })).toBe(true);
  expect(h.onDeleteBlockSelection).not.toHaveBeenCalled();
  // creating and copying a selection stay read-only-safe
  expect(fireEvent.keyDown(tree, {
    key: "ArrowDown", ctrlKey: true, metaKey: true,
  })).toBe(false);
  expect(h.onExtendBlockSelection).toHaveBeenCalledWith("down");
});

test("a selection made while editable is safe once sync turns the outline read-only", () => {
  const h = handlers();
  const selection = { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u2") };
  const view = render(
    <MemoryRouter>
      <EditableBlockTree blocks={BLOCKS} focus={null} selection={selection}
                         handlers={h} readOnly={false} />
    </MemoryRouter>);
  const tree = view.container.querySelector(".block-tree") as HTMLDivElement;

  // the socket drops / storage fills: the same live selection is now read-only
  view.rerender(
    <MemoryRouter>
      <EditableBlockTree blocks={BLOCKS} focus={null} selection={selection}
                         handlers={h} readOnly />
    </MemoryRouter>);
  fireEvent.keyDown(tree, { key: "Backspace" });
  expect(h.onDeleteBlockSelection).not.toHaveBeenCalled();
  fireEvent.keyDown(tree, { key: "Escape" });
  expect(h.onClearBlockSelection).toHaveBeenCalledTimes(1); // still dismissible
});

// --- bullet context menu: Copy block reference ---

function bullet(container: HTMLElement, uid: BlockUid): Element {
  const el = container.querySelector(`[data-uid="${uid}"] .bullet`);
  expect(el).not.toBeNull();
  return el as Element;
}

test("clicking a bullet opens the block menu", () => {
  const { container } = mount(handlers(), null);
  fireEvent.click(bullet(container, uidOf("tuid-u1")));
  expect(screen.getByRole("menu")).toBeInTheDocument();
  expect(screen.getByRole("menuitem", { name: "Copy block reference" }))
    .toBeInTheDocument();
});

test("right-clicking a bullet opens the block menu", () => {
  const { container } = mount(handlers(), null);
  fireEvent.contextMenu(bullet(container, uidOf("tuid-u2")));
  expect(screen.getByRole("menu")).toBeInTheDocument();
});

test("keyboard opens and navigates the block menu, then restores trigger focus", () => {
  const { container } = mount(handlers(), null);
  const trigger = bullet(container, uidOf("tuid-u1")) as HTMLElement;
  trigger.focus();
  expect(trigger).toHaveAttribute("aria-haspopup", "menu");
  expect(trigger).toHaveAttribute("aria-expanded", "false");

  fireEvent.keyDown(trigger, { key: "Enter" });
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  const copy = screen.getByRole("menuitem", { name: "Copy block reference" });
  expect(copy).toHaveFocus();
  fireEvent.keyDown(copy, { key: "ArrowDown" });
  expect(screen.getByRole("menuitemradio", { name: "Plain text" })).toHaveFocus();
  fireEvent.keyDown(document.activeElement!, { key: "End" });
  expect(screen.getByRole("menuitemradio", { name: "View as document" }))
    .toHaveFocus();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(trigger).toHaveFocus();
  expect(trigger).toHaveAttribute("aria-expanded", "false");

  fireEvent.keyDown(trigger, { key: "ContextMenu" });
  expect(screen.getByRole("menu")).toBeInTheDocument();
});

test("Copy block reference writes ((uid)) and closes the menu", () => {
  const writeText = vi.fn();
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText }, configurable: true,
  });
  const { container } = mount(handlers(), null);
  fireEvent.click(bullet(container, uidOf("tuid-u1")));
  fireEvent.click(screen.getByRole("menuitem", { name: "Copy block reference" }));
  expect(writeText).toHaveBeenCalledWith("((tuid-u1))");
  expect(screen.queryByRole("menu")).toBeNull();
});

test("Escape and click-away close the block menu", () => {
  const { container } = mount(handlers(), null);
  fireEvent.click(bullet(container, uidOf("tuid-u1")));
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.click(bullet(container, uidOf("tuid-u2")));
  fireEvent.mouseDown(document.body);
  expect(screen.queryByRole("menu")).toBeNull();
});

// The menu is position:fixed and anchored at viewport coordinates,
// so it must never render inside a container that imposes layout containment
// -- such a container becomes the containing block for fixed descendants and
// displaces the menu by its own offset (styling.md carries the invariant).
test("the block menu renders in a portal at document.body", () => {
  const { container } = mount(handlers(), null);
  fireEvent.click(bullet(container, uidOf("tuid-u1")));
  expect(container.querySelector(".block-menu")).toBeNull();
  expect(screen.getByRole("menu").parentElement).toBe(document.body);
});

// A portal still bubbles its synthetic events through the REACT tree
// (PdfViewer.tsx documents the hazard), so the menu being out of the DOM
// subtree is no reason to stop checking that a pick can't reach a row.
test("a menu item's click does not reach the row's click-to-edit", () => {
  const h = handlers();
  const { container } = mount(h, null);
  fireEvent.click(bullet(container, uidOf("tuid-u1")));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Heading 1" }));
  expect(h.onSetHeading).toHaveBeenCalledWith("tuid-u1", 1);
  expect(h.onFocusBlock).not.toHaveBeenCalled();
});

// The menu's own keys (roving focus, Tab-to-close) live in a different effect
// from its Escape/click-away dismissal, so they need coverage that would
// notice one of the two going missing.
test("the block menu keeps its roving focus and Tab-closes", () => {
  const { container } = mount(handlers(), null);
  fireEvent.click(bullet(container, uidOf("tuid-u1")));
  const copy = screen.getByRole("menuitem", { name: "Copy block reference" });
  expect(copy).toHaveFocus();
  // fired on document, where the listener is: firing on a menu item would
  // also run the tree's own Tab handling on the way up
  fireEvent.keyDown(document, { key: "ArrowDown" });
  expect(screen.getByRole("menuitemradio", { name: "Plain text" })).toHaveFocus();
  fireEvent.keyDown(document, { key: "ArrowUp" });
  expect(copy).toHaveFocus();
  fireEvent.keyDown(document, { key: "Tab" });
  expect(screen.queryByRole("menu")).toBeNull();
});

test("the block menu also opens in read-only mode", () => {
  // copying a ref is read-only-safe, same as multi-block copy
  const { container } = mount(handlers(), null, true);
  fireEvent.click(bullet(container, uidOf("tuid-u1")));
  expect(screen.getByRole("menuitem", { name: "Copy block reference" }))
    .toBeInTheDocument();
});

test("block menu marks current heading/view and dispatches both control groups", () => {
  const h = handlers();
  const blocks = [block("tuid-u1", "hello", {
    heading: 2, view_type: "numbered",
    children: [block("tuid-u2", "child")],
  })];
  const view = render(
    <MemoryRouter>
      <EditableBlockTree blocks={blocks} focus={null} handlers={h}
                         readOnly={false} />
    </MemoryRouter>);

  fireEvent.click(bullet(view.container, uidOf("tuid-u1")));
  expect(screen.getByRole("menuitemradio", { name: "Heading 2" }))
    .toHaveAttribute("aria-checked", "true");
  expect(screen.getByRole("menuitemradio", { name: "View as numbered list" }))
    .toHaveAttribute("aria-checked", "true");
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Heading 1" }));
  expect(h.onSetHeading).toHaveBeenCalledWith("tuid-u1", 1);

  fireEvent.click(bullet(view.container, uidOf("tuid-u1")));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "View as document" }));
  expect(h.onSetViewType).toHaveBeenCalledWith("tuid-u1", "document");
});

test("block menu exposes all heading choices; unset view shows document", () => {
  const h = handlers();
  const blocks = [block("tuid-root", "root", { view_type: "numbered", children: [
    block("tuid-child", "child", { heading: null, children: [block("tuid-leaf", "leaf")] }),
  ] })];
  const view = render(
    <MemoryRouter>
      <EditableBlockTree blocks={blocks} focus={null} handlers={h}
                         readOnly={false} />
    </MemoryRouter>);
  fireEvent.click(bullet(view.container, uidOf("tuid-child")));
  for (const name of ["Plain text", "Heading 1", "Heading 2", "Heading 3"]) {
    expect(screen.getByRole("menuitemradio", { name })).toBeInTheDocument();
  }
  expect(screen.getByRole("menuitemradio", { name: "Plain text" }))
    .toHaveAttribute("aria-checked", "true");
  // The child's own view is unset: it does not inherit the parent's numbered
  // mode, so the menu reflects the document default.
  expect(screen.getByRole("menuitemradio", { name: "View as document" }))
    .toHaveAttribute("aria-checked", "true");
});

test("read-only block menus show but disable mutation controls", () => {
  const h = handlers();
  const view = mount(h, null, true);
  fireEvent.click(bullet(view.container, uidOf("tuid-u1")));
  expect(screen.getByRole("menuitem", { name: "Copy block reference" }))
    .toBeEnabled();
  for (const name of ["Plain text", "Heading 1", "Heading 2", "Heading 3",
                      "View as numbered list", "View as document"]) {
    expect(screen.getByRole("menuitemradio", { name })).toBeDisabled();
  }
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Heading 3" }));
  expect(h.onSetHeading).not.toHaveBeenCalled();
});

test("editable rendering numbers direct children only", () => {
  const h = handlers();
  const blocks = [block("tuid-root", "root", { view_type: "numbered", children: [
    block("tuid-a", "A", { order_idx: orderIdxOf(0), children: [block("tuid-a1", "A1")] }),
    block("tuid-b", "B", { order_idx: orderIdxOf(1), view_type: "numbered",
      children: [block("tuid-b1", "B1")] }),
  ] })];
  const view = render(
    <MemoryRouter>
      <EditableBlockTree blocks={blocks} focus={null} handlers={h}
                         readOnly={false} />
    </MemoryRouter>);
  const marker = (uid: BlockUid) =>
    view.container.querySelector(`[data-uid="${uid}"] > .bullet`)?.textContent;
  const tags = ["tuid-root", "tuid-a", "tuid-b", "tuid-a1", "tuid-b1"];
  expect(tags.map((tag) => marker(uidOf(tag))))
    .toEqual(["", "1.", "2.", "", "1."]);
});

test("a rendered Roam table opens its macro from Edit as text and reveals raw editable blocks", async () => {
  const h = handlers();
  const macro = block("tuid-table", "{{[[table]]}}", { collapsed: true, children: [
    block("header", "Model", { children: [block("header-2", "Price")] }),
    block("tuid-row", "Claude", { children: [block("tuid-row-2", "$5")] }),
  ] });
  const view = render(
    <MemoryRouter>
      <EditableBlockTree blocks={[macro]} focus={null} handlers={h} readOnly={false} />
    </MemoryRouter>,
  );

  await screen.findByText("1 of 1 rows");
  fireEvent.click(screen.getByText("Claude"));
  fireEvent.click(screen.getByRole("button", { name: "Model" }));
  expect(h.onFocusBlock).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Edit as text" }));
  expect(h.onFocusBlock).toHaveBeenCalledWith("tuid-table", "{{[[table]]}}".length);

  view.rerender(
    <MemoryRouter>
      <EditableBlockTree blocks={[macro]} focus={{ uid: uidOf("tuid-table"), cursor: 0 }}
                         handlers={h} readOnly={false} />
    </MemoryRouter>,
  );
  expect(screen.queryByRole("table")).toBeNull();
  expect(focusedTextarea()).toHaveValue("{{[[table]]}}");
  expect(screen.getByText("Model")).toBeInTheDocument();
  expect(screen.getByText("Claude")).toBeInTheDocument();
  expect(view.container.querySelector('[data-uid="tuid-table"] .bullet.closed')).toBeNull();
});

test("a rendered Roam table stays in raw mode when focus moves to a revealed descendant", () => {
  const h = handlers();
  const macro = block("tuid-table", "{{[[table]]}}", { collapsed: true, children: [
    block("header", "Model", { children: [block("header-2", "Price")] }),
    block("tuid-row", "Claude", { children: [block("tuid-row-2", "$5")] }),
  ] });
  const view = render(
    <MemoryRouter>
      <EditableBlockTree blocks={[macro]} focus={null} handlers={h} readOnly={false} />
    </MemoryRouter>,
  );

  fireEvent.click(screen.getByRole("table"));
  view.rerender(
    <MemoryRouter>
      <EditableBlockTree blocks={[macro]} focus={{ uid: uidOf("tuid-table"), cursor: 0 }}
                         handlers={h} readOnly={false} />
    </MemoryRouter>,
  );
  expect(focusedTextarea()).toHaveValue("{{[[table]]}}");

  view.rerender(
    <MemoryRouter>
      <EditableBlockTree blocks={[macro]} focus={{ uid: uidOf("tuid-row-2"), cursor: 1 }}
                         handlers={h} readOnly={false} />
    </MemoryRouter>,
  );

  expect(screen.queryByRole("table")).toBeNull();
  expect(screen.getByText("Model")).toBeInTheDocument();
  expect(screen.getByText("Claude")).toBeInTheDocument();
  expect(focusedTextarea()).toHaveValue("$5");
  expect(view.container.querySelector('[data-uid="tuid-table"] .chevron'))
    .not.toHaveClass("closed");
  expect(view.container.querySelector('[data-uid="tuid-table"] .bullet.closed')).toBeNull();
  expect(document.activeElement).toBe(focusedTextarea());
  expect(focusedTextarea().selectionStart).toBe(1);
});

test("an unfocused valid Roam table with a heading renders inside div.block-text, not a heading tag", () => {
  const h = handlers();
  const macro = block("tuid-table", "{{[[table]]}}", {
    heading: 2,
    children: [
      block("header", "Model", { children: [block("header-2", "Price")] }),
      block("tuid-row", "Claude", { children: [block("tuid-row-2", "$5")] }),
    ],
  });
  const { container } = render(
    <MemoryRouter>
      <EditableBlockTree blocks={[macro]} focus={null} handlers={h} readOnly={false} />
    </MemoryRouter>,
  );

  const rendered = screen.getByRole("table");
  const blockText = container.querySelector('[data-uid="tuid-table"] .block-text');
  expect(blockText?.tagName).toBe("DIV");
  expect(rendered.closest(".block-text")).toBe(blockText);
  expect(rendered.closest("h1, h2, h3")).toBeNull();
});

// --- block-stamp margin column ---

const DAY = 24 * 60 * 60 * 1000;

function mountStamped(blocks: BlockNode[], stamps: boolean) {
  return render(
    <MemoryRouter>
      <EditableBlockTree blocks={blocks} focus={null} handlers={handlers()}
                         readOnly={false} stamps={stamps} />
    </MemoryRouter>);
}

test("renders no stamp column unless asked (journal and sidebar mounts)", () => {
  const view = mountStamped([block("tuid-s1", "text", { updated_at: Date.now() })],
                            false);
  expect(view.container.querySelector(".block-stamp")).toBeNull();
});

test("renders the stamp cell with the age band of updated_at", () => {
  const now = Date.now();
  const view = mountStamped([
    block("tuid-s1", "this week", { updated_at: now - 2 * DAY, order_idx: orderIdxOf(0) }),
    block("tuid-s2", "this month", { updated_at: now - 20 * DAY, order_idx: orderIdxOf(1) }),
    block("tuid-s3", "this year", { updated_at: now - 200 * DAY, order_idx: orderIdxOf(2) }),
    block("tuid-s4", "ancient", { updated_at: now - 900 * DAY, order_idx: orderIdxOf(3) }),
  ], true);
  const bandOf = (uid: BlockUid) =>
    view.container.querySelector(`[data-uid="${uid}"] .block-stamp`)?.className;

  expect(bandOf(uidOf("tuid-s1"))).toContain("block-stamp-week");
  expect(bandOf(uidOf("tuid-s2"))).toContain("block-stamp-month");
  expect(bandOf(uidOf("tuid-s3"))).toContain("block-stamp-year");
  expect(bandOf(uidOf("tuid-s4"))).toContain("block-stamp-older");
});

test("shows created_at when updated_at is missing, with a full hover title", () => {
  const created = new Date(2026, 7, 3, 14, 22).getTime();
  const view = mountStamped(
    [block("tuid-s1", "text", { created_at: created, updated_at: null })], true);
  const cell = view.container.querySelector(".block-stamp")!;

  expect(cell).toHaveTextContent("3 Aug 26");
  expect(cell).toHaveAttribute("title", "3 August 2026, 14:22");
});

test("keeps an empty cell when the block has no timestamps at all", () => {
  const view = mountStamped(
    [block("tuid-s1", "text", { created_at: null, updated_at: null })], true);
  const cell = view.container.querySelector(".block-stamp")!;

  // Present but blank: omitting it would let this row's text run wider than
  // its neighbours' and break the column.
  expect(cell).not.toBeNull();
  expect(cell.textContent).toBe("");
  expect(cell.className).toBe("block-stamp");
  expect(cell).not.toHaveAttribute("title");
});

test("stamps nested rows too, as the last child of their own row", () => {
  const now = Date.now();
  const view = mountStamped([block("tuid-p1", "parent", {
    updated_at: now,
    children: [block("tuid-c1", "child", { updated_at: now - 200 * DAY })],
  })], true);
  const childRow = view.container.querySelector('[data-uid="tuid-c1"]')!;

  expect(childRow.lastElementChild).toHaveClass("block-stamp");
  expect(childRow.lastElementChild).toHaveClass("block-stamp-year");
});

test("the stamp stays the row's last child while the block is focused", () => {
  const now = Date.now();
  const view = render(
    <MemoryRouter>
      <EditableBlockTree blocks={[block("tuid-s1", "text", { updated_at: now })]}
                         focus={{ uid: uidOf("tuid-s1"), cursor: 0 }} handlers={handlers()}
                         readOnly={false} stamps />
    </MemoryRouter>);
  const row = view.container.querySelector('[data-uid="tuid-s1"]')!;

  expect(row.querySelector("textarea")).not.toBeNull();
  expect(row.lastElementChild).toHaveClass("block-stamp");
});

// --- reference-count gutter badge ---

test("blocks with incoming refs show a count badge; others none", () => {
  const h = handlers();
  render(
    <MemoryRouter>
      <EditableBlockTree blocks={BLOCKS} focus={null} handlers={h}
                         readOnly={false} refCounts={{ [BLOCKS[0].uid]: 3 }} />
    </MemoryRouter>);
  const badge = screen.getByRole("button", { name: "3 references" });
  expect(badge).toHaveClass("block-ref-badge");
  expect(badge).toHaveTextContent("3");
  expect(screen.getAllByRole("button", { name: /references?$/ })).toHaveLength(1);
});

test("badge click does not focus the block", () => {
  const h = handlers();
  render(
    <MemoryRouter>
      <EditableBlockTree blocks={BLOCKS} focus={null} handlers={h}
                         readOnly={false} refCounts={{ [BLOCKS[0].uid]: 1 }} />
    </MemoryRouter>);
  fireEvent.click(screen.getByRole("button", { name: "1 reference" }));
  expect(h.onFocusBlock).not.toHaveBeenCalled();
});

// --- {{toc}} table of contents ---

const TOC_TREE: BlockNode[] = [
  block("tuid-h1", "Intro", { heading: 1 }),
  block("tuid-toc", "{{toc}}"),
  block("tuid-h2", "Details", {
    heading: 1,
    children: [block("tuid-plain", "notes", {
      children: [block("tuid-h3", "Deeper", { heading: 3 })],
    })],
  }),
];

function mountToc(blocks: BlockNode[], h: OutlineHandlers,
                  focus: { uid: BlockUid; cursor: number } | null = null,
                  fallback = false) {
  return render(
    <MemoryRouter>
      <EditableBlockTree blocks={blocks} focus={focus} handlers={h}
                         readOnly={false} fallback={fallback} />
    </MemoryRouter>);
}

function tocLinks(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("nav.toc a.toc-link"))
    .map((a) => a.textContent ?? "");
}

test("an unfocused {{toc}} block lists the page's headings, nested by outline", () => {
  const { container } = mountToc(TOC_TREE, handlers());
  expect(tocLinks(container)).toEqual(["Intro", "Details", "Deeper"]);
  // "Deeper" is an h3 under a plain block under an h1: it belongs to that h1.
  const top = container.querySelectorAll("nav.toc > ol > li");
  expect(top).toHaveLength(2);
  expect(Array.from(top[1].querySelectorAll(":scope > ol > li > a"))
    .map((a) => a.textContent)).toEqual(["Deeper"]);
  expect(container.querySelector("nav.toc a.toc-link")!.getAttribute("href"))
    .toBe("/#tuid-h1");
});

test("the toc follows heading edits and additions on the next render", () => {
  const h = handlers();
  const view = mountToc(TOC_TREE, h);
  const edited: BlockNode[] = [
    block("tuid-h1", "Introduction", { heading: 1 }),
    block("tuid-toc", "{{toc}}"),
    block("tuid-h4", "Appendix", { heading: 2 }),
  ];
  view.rerender(
    <MemoryRouter>
      <EditableBlockTree blocks={edited} focus={null} handlers={h}
                         readOnly={false} />
    </MemoryRouter>);
  expect(tocLinks(view.container)).toEqual(["Introduction", "Appendix"]);
});

test("focusing the toc block exposes the raw macro instead of the list", () => {
  const { container } = mountToc(TOC_TREE, handlers(), { uid: uidOf("tuid-toc"), cursor: 0 });
  expect(container.querySelector("nav.toc")).toBeNull();
  expect(focusedTextarea()).toHaveValue("{{toc}}");
});

test("clicking an entry navigates without flipping the block into edit mode", () => {
  const h = handlers();
  const { container } = mountToc(TOC_TREE, h);
  fireEvent.click(container.querySelector("nav.toc a.toc-link")!);
  expect(h.onFocusBlock).not.toHaveBeenCalled();
  // The rest of the block is still click-to-edit.
  fireEvent.click(container.querySelector("nav.toc")!);
  expect(h.onFocusBlock).toHaveBeenCalledWith("tuid-toc", "{{toc}}".length);
});

test("a toc block with no headings on the page says so, and still edits", () => {
  const h = handlers();
  const { container } = mountToc([block("tuid-toc", "{{toc}}")], h);
  expect(container.querySelector(".toc-empty")).toHaveTextContent(
    "no headings on this page");
  fireEvent.click(container.querySelector(".toc-empty")!);
  expect(h.onFocusBlock).toHaveBeenCalledWith("tuid-toc", "{{toc}}".length);
});

test("a toc block's own children still render as blocks", () => {
  const tree: BlockNode[] = [
    block("tuid-toc", "{{toc}}",
          { children: [block("tuid-kid", "Kid heading", { heading: 2 })] }),
  ];
  const { container } = mountToc(tree, handlers());
  expect(tocLinks(container)).toEqual(["Kid heading"]);
  expect(container.querySelector('[data-uid="tuid-kid"]')).not.toBeNull();
});

test("a fallback tree renders the toc read-only", () => {
  const h = handlers();
  const { container } = mountToc(TOC_TREE, h, null, true);
  expect(tocLinks(container)).toEqual(["Intro", "Details", "Deeper"]);
  fireEvent.click(container.querySelector("nav.toc")!);
  expect(h.onFocusBlock).not.toHaveBeenCalled();
});

// --- the block menu over a live selection ---

// BlockMenu is portalled out of the tree's DOM but not its React tree, so its
// keydowns bubble through the tree's onKeyDown.
test.each([
  ["Tab", {}], ["Tab", { shiftKey: true }], ["Backspace", {}], ["Delete", {}],
  ["ArrowDown", {}], ["ArrowUp", {}], ["Escape", {}],
])("%s in the block menu is not a selection command (%o)", (key, mods) => {
  const h = handlers();
  const { container } = mountSelected(
    h, { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u2") });
  fireEvent.click(bullet(container, uidOf("tuid-u1")));
  const item = screen.getByRole("menuitem", { name: "Copy block reference" });
  expect(item).toHaveFocus();

  fireEvent.keyDown(item, { key, ...mods });

  expect(h.onIndentSelection).not.toHaveBeenCalled();
  expect(h.onOutdentSelection).not.toHaveBeenCalled();
  expect(h.onDeleteBlockSelection).not.toHaveBeenCalled();
  expect(h.onFocusBlock).not.toHaveBeenCalled();
  expect(h.onClearBlockSelection).not.toHaveBeenCalled();
  expect(h.onExtendBlockSelection).not.toHaveBeenCalled();
});

test("ArrowDown in the block menu over a selection moves through the menu",
     () => {
  const { container } = mountSelected(
    handlers(), { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u2") });
  fireEvent.click(bullet(container, uidOf("tuid-u1")));
  const copy = screen.getByRole("menuitem", { name: "Copy block reference" });
  fireEvent.keyDown(copy, { key: "ArrowDown" });
  expect(screen.getByRole("menuitemradio", { name: "Plain text" }))
    .toHaveFocus();
  expect(screen.getByRole("menu")).toBeInTheDocument();
});

test("a query's Save rewrites its block's own text, quote prefix and all", async () => {
  const expr = "{and: [[Book]]}";
  const text = `> books {{query: ${expr}}}`;
  stubFetch([[`/api/query/records?${new URLSearchParams({ expr })}`, {
    records: [], keys: [], total: 0, groups: [] }]]);
  const h = handlers();
  render(
    <SyncContext.Provider value={makeSync()}>
      <MemoryRouter>
        <EditableBlockTree blocks={[block("tuid-q1", text)]} focus={null}
                           handlers={h} readOnly={false} />
      </MemoryRouter>
    </SyncContext.Provider>);
  fireEvent.change(await screen.findByRole("searchbox", { name: "Filter" }),
                   { target: { value: "kind" } });
  fireEvent.click(screen.getByRole("button", { name: "Save this view" }));
  expect(h.onSetText).toHaveBeenCalledWith(
    "tuid-q1", `> books {{query: ${expr} | filter: kind}}`);
  expect(h.onFocusBlock).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Edit as text" }));
  expect(h.onFocusBlock).toHaveBeenCalledWith("tuid-q1", text.length);
  vi.unstubAllGlobals();
});

test("a TODO or query inside a block ref cannot act on the host block", async () => {
  const expr = "{and: [[Book]]}";
  stubFetch([[`/api/query/records?${new URLSearchParams({ expr })}`, {
    records: [], keys: [], total: 0, groups: [] }]]);
  const h = handlers();
  render(
    <SyncContext.Provider value={makeSync()}>
      <MemoryRouter>
        <BlockRefContext.Provider value={{
          ref_aa1: { text: `{{[[TODO]]}} task {{query: ${expr}}}`,
                     page_title: canonicalTitleOf("Elsewhere") } }}>
          <EditableBlockTree blocks={[block("tuid-h1", "see ((ref_aa1))")]}
                             focus={null} handlers={h} readOnly={false} />
        </BlockRefContext.Provider>
      </MemoryRouter>
    </SyncContext.Provider>);
  expect(screen.getByRole("checkbox", { name: "TODO" })).toBeDisabled();
  fireEvent.change(await screen.findByRole("searchbox", { name: "Filter" }),
                   { target: { value: "kind" } });
  expect(screen.queryByRole("button", { name: "Save this view" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Edit as text" })).toBeNull();
  vi.unstubAllGlobals();
});

// --- the due chip's date popover ---

describe("changing a due date from its chip", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 23, 12));
  });
  afterEach(() => { vi.useRealTimers(); });

  const TODOS = [
    block("tuid-u1", "> {{TODO | due: 2026-12-25}} task",
      { order_idx: orderIdxOf(0) }),
    block("tuid-u2", "plain", { order_idx: orderIdxOf(1) }),
  ];
  const BOTH = { anchor: uidOf("tuid-u1"), head: uidOf("tuid-u2") };

  function Tree({ h, selected = false, readOnly = false }: {
    h: OutlineHandlers; selected?: boolean; readOnly?: boolean;
  }) {
    return (
      <MemoryRouter>
        <EditableBlockTree blocks={TODOS} focus={null} handlers={h}
                           selection={selected ? BOTH : null}
                           readOnly={readOnly} />
      </MemoryRouter>);
  }

  const chip = () =>
    screen.getByRole("button", { name: "Due Fri 25 Dec, change date" });
  const dialog = () => screen.getByRole("dialog", { name: "due date" });
  const inDialog = (name: string) =>
    within(dialog()).getByRole("button", { name });

  /** No handler was called: nothing was edited, focused or selected. */
  function expectUntouched(h: OutlineHandlers) {
    const called = Object.entries(h)
      .filter(([, fn]) => vi.mocked(fn as () => void).mock.calls.length > 0)
      .map(([name]) => name);
    expect(called).toEqual([]);
  }

  test("clicks on the chip and in the popover do not open the block", () => {
    const h = handlers();
    render(<Tree h={h} />);
    fireEvent.click(chip());
    expect(inDialog("Today")).toHaveFocus();
    fireEvent.click(inDialog("next month"));
    fireEvent.click(within(dialog()).getByText("January 2027"));
    fireEvent.click(dialog()); // its padding
    expectUntouched(h);
  });

  describe("in a live outline", () => {
    const PAGE = canonicalTitleOf("Due Page");
    let sync: SyncFake;

    function Live() {
      const outline = useOutline(PAGE, TODOS, confirmYes);
      return <EditableBlockTree {...outline} />;
    }

    beforeEach(() => {
      sync = makeSync();
      servePageApplyingSent(sync, PAGE, TODOS);
      render(
        <MemoryRouter>
          <SyncContext.Provider value={sync}><Live /></SyncContext.Provider>
        </MemoryRouter>);
      fireEvent.click(chip());
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    test("a pick writes the date once, quote prefix kept, unfocused", () => {
      fireEvent.click(inDialog("Tomorrow"));
      expect(sync.sent).toMatchObject([[
        { uid: "tuid-u1", text: "> {{TODO | due: 2026-12-24}} task" }]]);
      expect(screen.queryByRole("textbox")).toBeNull();
    });

    test("a remote edit the chip has not rendered yet keeps its words", () => {
      const remote = "{{DOING | due: 2026-12-28}} new words";
      const tomorrow = inDialog("Tomorrow");
      act(() => {
        sync.emit({ client_id: clientIdOf("other"), ts: 1,
                    ops: [{ op: "update_text", uid: uidOf("tuid-u1"),
                            text: remote }] });
        fireEvent.click(tomorrow);
      });
      expect(sync.sent).toMatchObject([[{
        uid: "tuid-u1", text: "{{DOING | due: 2026-12-24}} new words",
        base_text_hash: sha256Hex(remote),
      }]]);
    });
  });

  test.each([
    ["Enter", {}], ["Backspace", {}], ["Tab", {}], ["Escape", {}],
    ["Backspace", { metaKey: true }], ["c", { metaKey: true }],
    ["ArrowUp", { metaKey: true, shiftKey: true }],
  ])("%s %j on the chip or in its popover spares the selected blocks",
    (key, modifiers) => {
      const h = handlers();
      render(<Tree h={h} selected />);
      chip().focus();
      fireEvent.keyDown(chip(), { key, ...modifiers });
      fireEvent.click(chip());
      fireEvent.keyDown(inDialog("Tomorrow"), { key, ...modifiers });
      expectUntouched(h);
    });

  test("editing pausing closes the popover and leaves plain text", () => {
    const h = handlers();
    const view = render(<Tree h={h} />);
    fireEvent.click(chip());
    view.rerender(<Tree h={h} readOnly />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(view.container.querySelector(".todo-due")?.tagName).toBe("SPAN");
  });
});
