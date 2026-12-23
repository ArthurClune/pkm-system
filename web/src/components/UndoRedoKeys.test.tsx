// Window-level undo keys fire only when no editable element owns
// the keystroke, so the search bar keeps native input undo.
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SyncContext } from "../sync/SyncProvider";
import { makeSync, canonicalTitleOf, uidOf } from "../test-helpers";
import { historyIdle, recordHistory, resetHistory,
         setHistoryPageLoader } from "../outline/undoManager";
import { UndoRedoKeys } from "./UndoRedoKeys";

beforeEach(() => { setHistoryPageLoader(async () => []); });
afterEach(() => resetHistory());

const entry = () => ({
  pageTitle: canonicalTitleOf("Keys Page"),
  ops: [{ op: "update_text" as const, uid: uidOf("tuid-a"), text: "after" }],
  inverse: [{ op: "update_text" as const, uid: uidOf("tuid-a"), text: "before" }],
  anchors: { ops: [null], inverse: [null] },
  freshAssets: [],
  focusBefore: null,
  focusAfter: null,
});

function setup(sync = makeSync()) {
  render(
    <MemoryRouter>
      <SyncContext.Provider value={sync}>
        <UndoRedoKeys />
        <input aria-label="other-input" />
        <input aria-label="tick" type="checkbox" />
      </SyncContext.Provider>
    </MemoryRouter>);
  return sync;
}

it("Cmd-Z on the window dispatches undo", async () => {
  const sync = setup();
  recordHistory(entry());
  fireEvent.keyDown(window, { key: "z", metaKey: true });
  await historyIdle();
  expect(sync.sent).toEqual([[{ op: "update_text", uid: "tuid-a", text: "before" }]]);
});

it("Shift-Cmd-Z dispatches redo", async () => {
  const sync = setup();
  recordHistory(entry());
  fireEvent.keyDown(window, { key: "z", metaKey: true });
  fireEvent.keyDown(window, { key: "z", metaKey: true, shiftKey: true });
  await historyIdle();
  expect(sync.sent).toHaveLength(2);
  expect(sync.sent[1]).toEqual([{ op: "update_text", uid: "tuid-a", text: "after" }]);
});

it("ignores keystrokes from editable elements (native undo wins there)", () => {
  const sync = setup();
  recordHistory(entry());
  const input = document.querySelector("input")!;
  input.focus();
  fireEvent.keyDown(input, { key: "z", metaKey: true });
  expect(sync.sent).toEqual([]);
});

it("undoes from a focused checkbox, which has no undo of its own", async () => {
  const sync = setup();
  recordHistory(entry());
  fireEvent.keyDown(screen.getByRole("checkbox"), { key: "z", metaKey: true });
  await historyIdle();
  expect(sync.sent).toEqual([[{ op: "update_text", uid: "tuid-a", text: "before" }]]);
});

it("does nothing when editing is read-only", () => {
  const sync = setup(makeSync("connecting"));
  recordHistory(entry());
  fireEvent.keyDown(window, { key: "z", metaKey: true });
  expect(sync.sent).toEqual([]);
});
