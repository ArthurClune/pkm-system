import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { reloadPage } from "../cleanReload";
import { defer } from "../test-helpers";
import { LoadFailure } from "./LoadFailure";

vi.mock("../cleanReload", () => ({ reloadPage: vi.fn() }));
beforeEach(() => { vi.mocked(reloadPage).mockReset(); });

const reload = () => screen.queryByRole("button", { name: "Reload the page" });

it("offers no reload before a retry has failed", () => {
  const retry = vi.fn();
  render(<LoadFailure message="Did not load." retry={retry} again={false} />);
  expect(reload()).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(retry).toHaveBeenCalledOnce();
});

it("reloads for its own button and for nothing else", () => {
  vi.mocked(reloadPage).mockResolvedValue(true);
  render(<LoadFailure message="Did not load." retry={vi.fn()} again />);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(reloadPage).not.toHaveBeenCalled();
  fireEvent.click(reload()!);
  expect(reloadPage).toHaveBeenCalledOnce();
});

it("stays and says so when the server does not answer", async () => {
  vi.mocked(reloadPage).mockResolvedValueOnce(false);
  render(<LoadFailure message="Did not load." retry={vi.fn()} again />);
  fireEvent.click(reload()!);
  expect(await screen.findByText(/Server unreachable\./))
    .toBeInTheDocument();
  expect(screen.queryByText(/Did not load\./)).toBeNull();
  // Another press asks again, and takes the last answer away at once.
  vi.mocked(reloadPage).mockReturnValueOnce(defer<boolean>().promise);
  fireEvent.click(reload()!);
  expect(screen.getByText(/Did not load\./)).toBeInTheDocument();
});

it("shows a press at once, and ignores another until it is answered",
   async () => {
  const answer = defer<boolean>();
  vi.mocked(reloadPage).mockReturnValue(answer.promise);
  render(<LoadFailure message="Did not load." retry={vi.fn()} again />);
  fireEvent.click(reload()!);
  const waiting = screen.getByRole("button", { name: "Reloading…" });
  fireEvent.click(waiting);
  expect(reloadPage).toHaveBeenCalledOnce();
  // The browser may have asked, and the reader chosen to stay.
  answer.resolve(true);
  expect(await screen.findByRole("button", { name: "Reload the page" }))
    .toBe(waiting);
});

it("no longer wants the reload once it is gone", () => {
  vi.mocked(reloadPage).mockReturnValue(defer<boolean>().promise);
  const view = render(
    <LoadFailure message="Did not load." retry={vi.fn()} again />);
  fireEvent.click(reload()!);
  const [wanted] = vi.mocked(reloadPage).mock.calls[0];
  expect(wanted()).toBe(true);
  view.unmount();
  expect(wanted()).toBe(false);
});
