import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { reloadPage } from "../cleanReload";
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
  // Another press asks again.
  vi.mocked(reloadPage).mockResolvedValueOnce(true);
  fireEvent.click(reload()!);
  expect(await screen.findByText(/Did not load\./)).toBeInTheDocument();
});
