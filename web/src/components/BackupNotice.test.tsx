import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { apiGet } from "../api/typedClient";
import { BackupNotice, RECHECK_MS } from "./BackupNotice";

vi.mock("../api/typedClient", () => ({ apiGet: vi.fn() }));
const get = vi.mocked(apiGet);

const reply = (stale: boolean) =>
  ({ jobs: [{ job: "backup" as const, last_success: null, stale }] });
const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const wake = async () => {
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  await settle();
};

beforeEach(() => { vi.useFakeTimers(); get.mockReset(); });
afterEach(() => vi.useRealTimers());

test("shows the warning while a job is stale, and drops it once none is", async () => {
  get.mockResolvedValueOnce(reply(true)).mockResolvedValueOnce(reply(false));
  render(<BackupNotice />);
  await settle();
  expect(screen.getByRole("alert")).toHaveTextContent("Backups have stopped.");
  expect(screen.queryByRole("button")).toBeNull();
  await settle(RECHECK_MS);
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a failed check keeps what the last good one said", async () => {
  get.mockResolvedValueOnce(reply(true)).mockRejectedValueOnce(new Error("offline"));
  render(<BackupNotice />);
  await settle();
  await settle(RECHECK_MS);
  expect(get).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("alert")).toBeInTheDocument();
});

test("a woken tab checks at once, but only if the last check is old", async () => {
  get.mockResolvedValue(reply(false));
  render(<BackupNotice />);
  await settle();
  await wake();
  expect(get).toHaveBeenCalledTimes(1);
  // A suspended tab's timers do not run, but its clock moves on.
  vi.setSystemTime(Date.now() + RECHECK_MS);
  await wake();
  expect(get).toHaveBeenCalledTimes(2);
});

test("stops checking once unmounted", async () => {
  get.mockResolvedValue(reply(false));
  const { unmount } = render(<BackupNotice />);
  await settle();
  unmount();
  await settle(RECHECK_MS * 2);
  await wake();
  expect(get).toHaveBeenCalledTimes(1);
});
