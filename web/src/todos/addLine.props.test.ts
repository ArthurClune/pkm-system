// The add line as a machine: whatever is typed, entered and answered, and in
// whatever order, no line is lost, sent twice or still held once added.
import * as fc from "fast-check";
import { expect, it } from "vitest";
import { EMPTY_DRAFT, typeLine } from "./addDraft";
import { EMPTY_ADD_LINE, stepAddLine } from "./addLine";

type Step =
  | { do: "type" } | { do: "clear" } | { do: "enter" }
  | { do: "answer"; nth: number; ok: boolean };

const steps = fc.array(fc.oneof(
  fc.constant<Step>({ do: "type" }),
  fc.constant<Step>({ do: "clear" }),
  fc.constant<Step>({ do: "enter" }),
  fc.record({ do: fc.constant("answer" as const), nth: fc.nat(5),
              ok: fc.boolean() }),
), { maxLength: 30 });

async function check(step: typeof stepAddLine) {
  const reached = new Set<string>();
  await fc.assert(fc.property(steps, (drawn) => {
    let state = EMPTY_ADD_LINE;
    let typed = 0;
    /** Lines the user has neither cleared nor had added. */
    const alive = new Set<string>();
    /** Sends not answered yet, by id. */
    const open = new Map<number, string>();
    for (const s of drawn) {
      const { line } = state.draft;
      if (s.do === "type" || s.do === "clear") {
        // Typing over a line is the user's own doing.
        alive.delete(line);
        const next = s.do === "clear" ? "" : `line ${++typed}`;
        if (next) alive.add(next);
        state = step(state,
                     { type: "edit", draft: typeLine(EMPTY_DRAFT, next) });
      } else if (s.do === "enter") {
        const id = state.nextId;
        state = step(state, { type: "enter" });
        if (line === "") {
          expect(state.nextId).toBe(id);
        } else {
          expect([...open.values()]).not.toContain(line);
          open.set(id, line);
          if (open.size > 1) reached.add("two in flight");
        }
      } else {
        const [id, answered] = [...open][s.nth % open.size] ?? [];
        if (id === undefined || answered === undefined) continue;
        open.delete(id);
        if (s.ok) alive.delete(answered);
        else if (line !== "") reached.add("refused while typing");
        if (!s.ok && line === "") reached.add("refused with the line empty");
        state = step(state, { type: s.ok ? "added" : "refused", id });
      }
      const held = [state.draft.line, ...state.sent.map((x) => x.draft.line)]
        .filter((x) => x !== "");
      expect(held.sort()).toEqual([...alive].sort());
      // A line shown as pending is one whose answer is still to come.
      expect(state.sent.filter((x) => !x.failed).map((x) => x.draft.line))
        .toEqual([...open.values()]);
    }
  }), { numRuns: 2000 });
  return reached;
}

it("holds every line, once, until it is added or typed over", async () => {
  expect([...await check(stepAddLine)].sort()).toEqual([
    "refused while typing", "refused with the line empty", "two in flight"]);
});

it.each<[string, typeof stepAddLine]>([
  ["drops a line refused while another is typed", (state, event) =>
    event.type === "refused" && state.draft.line !== ""
      ? stepAddLine(state, { ...event, type: "added" })
      : stepAddLine(state, event)],
  ["overwrites what is typed with a refused line", (state, event) =>
    event.type === "refused"
      ? stepAddLine({ ...state, draft: EMPTY_DRAFT }, event)
      : stepAddLine(state, event)],
  ["leaves an entered line in the input", (state, event) =>
    event.type === "enter"
      ? { ...stepAddLine(state, event), draft: state.draft }
      : stepAddLine(state, event)],
])("fails a machine that %s", async (_, mutant) => {
  await expect(check(mutant)).rejects.toThrow("Property failed");
});
