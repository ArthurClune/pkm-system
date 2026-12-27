import { fireEvent, render, screen } from "@testing-library/react";
import { useState, type ComponentType } from "react";
import { expect, it, vi } from "vitest";
import { lazyLoader } from "../components/lazyComponent";
import { AssistantDock } from "./AssistantDock";

type Props = { open: boolean; onClose: () => void };

// Stands in for the panel: like it, renders nothing while closed and keeps
// what was typed for as long as it stays mounted.
function Panel({ open }: Props) {
  const [draft, setDraft] = useState("");
  if (!open) return null;
  return <input aria-label="draft" value={draft}
                onChange={(e) => setDraft(e.target.value)} />;
}

const loaderOf = (load: () => Promise<ComponentType<Props>>) =>
  lazyLoader(load);

it("loads nothing until it is first opened", async () => {
  const load = vi.fn(() => Promise.resolve(Panel));
  const loader = loaderOf(load);
  const onClose = () => {};
  const view = render(
    <AssistantDock open={false} onClose={onClose} load={loader} />);
  expect(load).not.toHaveBeenCalled();
  expect(view.container).toBeEmptyDOMElement();

  view.rerender(<AssistantDock open onClose={onClose} load={loader} />);
  expect(await screen.findByLabelText("draft")).toBeVisible();
  expect(load).toHaveBeenCalledTimes(1);
});

it("keeps the loaded panel mounted while closed", async () => {
  const loader = loaderOf(() => Promise.resolve(Panel));
  const onClose = () => {};
  const view = render(<AssistantDock open onClose={onClose} load={loader} />);
  fireEvent.change(await screen.findByLabelText("draft"),
                   { target: { value: "half a question" } });

  view.rerender(
    <AssistantDock open={false} onClose={onClose} load={loader} />);
  expect(screen.queryByLabelText("draft")).toBeNull();
  view.rerender(<AssistantDock open onClose={onClose} load={loader} />);
  expect(screen.getByLabelText("draft")).toHaveValue("half a question");
});

it("can be closed, by button or Escape, while the panel loads", () => {
  const loader = loaderOf(() => new Promise(() => {}));
  const onClose = vi.fn();
  render(<AssistantDock open onClose={onClose} load={loader} />);
  const panel = screen.getByRole("region", { name: "Assistant" });
  expect(panel).toHaveTextContent("Loading…");

  fireEvent.click(screen.getByRole("button", { name: "Close assistant" }));
  fireEvent.keyDown(panel, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(2);
});

it("says why the panel did not load, and Retry loads it", async () => {
  let fail = true;
  const loader = loaderOf(() => fail
    ? Promise.reject(new Error("chunk gone"))
    : Promise.resolve(Panel));
  render(<AssistantDock open onClose={() => {}} load={loader} />);
  expect(await screen.findByRole("alert"))
    .toHaveTextContent("Could not load the assistant: Error: chunk gone");

  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByLabelText("draft")).toBeVisible();
});

it("tries a failed load again when reopened", async () => {
  let fail = true;
  const loader = loaderOf(() => fail
    ? Promise.reject(new Error("chunk gone"))
    : Promise.resolve(Panel));
  const onClose = () => {};
  const view = render(<AssistantDock open onClose={onClose} load={loader} />);
  await screen.findByRole("alert");

  fail = false;
  view.rerender(
    <AssistantDock open={false} onClose={onClose} load={loader} />);
  view.rerender(<AssistantDock open onClose={onClose} load={loader} />);
  expect(await screen.findByLabelText("draft")).toBeVisible();
});
