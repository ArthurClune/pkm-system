import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reloadIfSafe } from "../cleanReload";
import { lazyLoader, useLazy, type Loader } from "./lazyComponent";

vi.mock("../cleanReload", () => ({ reloadIfSafe: vi.fn() }));
beforeEach(() => { vi.mocked(reloadIfSafe).mockReset(); });

function Probe({ load, seen }: { load: Loader<string>; seen: string[] }) {
  const state = useLazy(load);
  seen.push(state.status);
  if (state.status === "error") {
    return <button type="button" onClick={state.retry}>error</button>;
  }
  return <span>{state.status === "ok" ? state.value : state.status}</span>;
}

describe("lazyLoader", () => {
  it("loads once and peeks the value only once it has resolved", async () => {
    const load = vi.fn(() => Promise.resolve("chunk"));
    const loader = lazyLoader(load);
    expect(loader.peek()).toBeUndefined();
    await Promise.all([loader(), loader()]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(loader.peek()).toBe("chunk");
  });

  it("forgets a failed load, so the next call retries", async () => {
    const load = vi.fn()
      .mockReturnValueOnce(Promise.reject(new Error("offline")))
      .mockReturnValueOnce(Promise.resolve("chunk"));
    const loader = lazyLoader<string>(load);
    await expect(loader()).rejects.toThrow("offline");
    expect(loader.peek()).toBeUndefined();
    await expect(loader()).resolves.toBe("chunk");
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe("useLazy", () => {
  it("a mount after the load has resolved renders the value on its first render", async () => {
    const loader = lazyLoader(() => Promise.resolve("chunk"));
    const first: string[] = [];
    const view = render(<Probe load={loader} seen={first} />);
    expect(await screen.findByText("chunk")).toBeInTheDocument();
    expect(first[0]).toBe("loading");
    view.unmount();

    const second: string[] = [];
    render(<Probe load={loader} seen={second} />);
    expect(second[0]).toBe("ok");
    expect(second).not.toContain("loading");
  });

  it("reports a failed load", async () => {
    const loader = lazyLoader(() => Promise.reject(new Error("offline")));
    render(<Probe load={loader as Loader<string>} seen={[]} />);
    expect(await screen.findByText("error")).toBeInTheDocument();
  });

  it("loads again on retry", async () => {
    const loader = lazyLoader(vi.fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce("chunk"));
    const seen: string[] = [];
    render(<Probe load={loader} seen={seen} />);
    fireEvent.click(await screen.findByRole("button", { name: "error" }));
    expect(screen.getByText("loading")).toBeInTheDocument();
    expect(await screen.findByText("chunk")).toBeInTheDocument();
  });

  describe("a retry that fails too", () => {
    const failing = () => lazyLoader(vi.fn<() => Promise<string>>()
      .mockRejectedValue(new Error("offline")));
    const press = async () =>
      fireEvent.click(await screen.findByRole("button", { name: "error" }));

    it("reloads the page, which a first failure does not", async () => {
      vi.mocked(reloadIfSafe).mockResolvedValue(true);
      render(<Probe load={failing()} seen={[]} />);
      await screen.findByText("error");
      expect(reloadIfSafe).not.toHaveBeenCalled();
      await press();
      await vi.waitFor(() => { expect(reloadIfSafe).toHaveBeenCalledOnce(); });
      expect(screen.getByText("loading")).toBeInTheDocument();
    });

    it("says so again when the page cannot reload", async () => {
      vi.mocked(reloadIfSafe).mockResolvedValue(false);
      render(<Probe load={failing()} seen={[]} />);
      await press();
      expect(await screen.findByText("error")).toBeInTheDocument();
      await press();
      await vi.waitFor(() => { expect(reloadIfSafe).toHaveBeenCalledTimes(2); });
    });

    it("no longer wants the reload once it is off the page", async () => {
      vi.mocked(reloadIfSafe).mockReturnValue(new Promise(() => {}));
      const view = render(<Probe load={failing()} seen={[]} />);
      await press();
      await vi.waitFor(() => { expect(reloadIfSafe).toHaveBeenCalledOnce(); });
      const wanted = vi.mocked(reloadIfSafe).mock.calls[0][0];
      expect(wanted()).toBe(true);
      view.unmount();
      expect(wanted()).toBe(false);
    });
  });
});
