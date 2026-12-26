import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setKeyboardRoom, takeKeyboardRoom } from "./keyboardRoom";

const room = () =>
  document.documentElement.style.getPropertyValue("--keyboard-room");

let editor: HTMLTextAreaElement;
let leave: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  editor = document.body.appendChild(document.createElement("textarea"));
  editor.className = "block-input";
  editor.focus();
  leave = takeKeyboardRoom();
  setKeyboardRoom(396);
});

afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  document.body.replaceChildren();
  expect(room()).toBe("");
});

const send = (type: string) =>
  document.body.dispatchEvent(new MouseEvent(type, { bubbles: true }));

it("goes in the task after the last editor", () => {
  editor.blur();
  leave();
  expect(room()).toBe("396px");
  vi.runAllTimers();
  expect(room()).toBe("");
});

it("stays through a press, however long, and its click", () => {
  send("mousedown");
  editor.blur();
  leave();
  vi.advanceTimersByTime(2000);
  expect(room()).toBe("396px");
  send("mouseup");
  send("click");
  expect(room()).toBe("396px");
  vi.runAllTimers();
  expect(room()).toBe("");
});

it("stays as a bar follows a bar, in either order", () => {
  const next = takeKeyboardRoom();
  leave();
  vi.runAllTimers();
  expect(room()).toBe("396px");
  editor.blur();
  next();
  const last = takeKeyboardRoom();
  vi.runAllTimers();
  expect(room()).toBe("396px");
  last();
  vi.runAllTimers();
});

it("goes at once where nothing is held", () => {
  editor.blur();
  vi.runAllTimers();
  expect(room()).toBe("396px");
  leave();
  expect(room()).toBe("");
});
