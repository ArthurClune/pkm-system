import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TopicButton } from "./TopicButton";

const TOPICS = ["Garden", "Home", "Work"];
/** What was asked for, and what had the focus then. */
const asked: [string | null, Element | null][] = [];
const onPick = (topic: string | null) => {
  asked.push([topic, document.activeElement]);
};
beforeEach(() => { asked.length = 0; });

const cell = (topic: string | null, {
  own = false, place = null as string | null, topics = TOPICS,
} = {}) => (
  <TopicButton topic={topic} ownTopic={own} topics={topics}
               placeTopic={() => place} describedBy="text" onPick={onPick} />
);

const dialog = () => screen.getByRole("dialog", { name: "topic" });
const inside = (name: string) =>
  within(dialog()).getByRole("button", { name });
const field = () => within(dialog()).getByRole("textbox", { name: "New topic" });
const expectClosed = () => expect(screen.queryByRole("dialog")).toBeNull();

function open(...args: Parameters<typeof cell>) {
  render(cell(...args));
  const button = screen.getByRole("button");
  fireEvent.click(button);
  return button;
}

function type(name: string) {
  fireEvent.change(field(), { target: { value: name } });
  fireEvent.submit(field());
}

describe("the cell", () => {
  it("names the topic, whole in its title", () => {
    render(cell("Notes from the long meeting about everything"));
    const button = screen.getByRole("button", {
      name: "Topic Notes from the long meeting about everything, change topic" });
    expect(button.textContent)
      .toBe("Notes from the long meeting about everything");
    expect(button.title).toBe("Notes from the long meeting about everything");
    expect(button).toHaveAttribute("aria-haspopup", "dialog");
    expect(button).toHaveAttribute("aria-expanded", "false");
  });

  it("offers to set one where there is none", () => {
    render(cell(null));
    expect(screen.getByRole("button", { name: "Set topic" }).textContent)
      .toBe("Set topic");
  });
});

describe("the picker", () => {
  it("lists the topics in use, on the todo's own", () => {
    open("Home");
    const names = within(dialog()).getAllByRole("button")
      .map((b) => b.textContent);
    expect(names).toEqual([...TOPICS, "Add"]);
    expect(inside("Home")).toHaveAttribute("aria-pressed", "true");
    expect(inside("Home")).toHaveFocus();
    expect(inside("Work")).toHaveAttribute("aria-pressed", "false");
  });

  it("starts on the first topic for a todo with none", () => {
    open(null);
    expect(inside("Garden")).toHaveFocus();
  });

  it("starts in the field when no topic is in use", () => {
    open(null, { topics: [] });
    expect(field()).toHaveFocus();
  });

  it("asks for the picked topic once, with the focus back on the cell", () => {
    const button = open("Home");
    fireEvent.click(inside("Work"));
    expect(asked).toEqual([["Work", button]]);
    expectClosed();
  });

  it("asks for nothing when the todo has that topic", () => {
    const button = open("Home");
    fireEvent.click(inside("Home"));
    expect(asked).toEqual([]);
    expectClosed();
    expect(button).toHaveFocus();
  });

  it("takes a new topic with Enter, as it will be stored", () => {
    const button = open("Home");
    field().focus();
    type("R&D [core] | ops");
    expect(asked).toEqual([["R&D core ops", button]]);
    expectClosed();
  });

  it("says why a name that comes to nothing is refused, and stays", () => {
    open("Home", { own: true });
    field().focus();
    type("[]");
    expect(within(dialog()).getByRole("alert").textContent)
      .toBe("A topic can't hold { } [ ] | ` or a reference.");
    expect(field()).toHaveAccessibleDescription(
      "A topic can't hold { } [ ] | ` or a reference.");
    expect(field()).toHaveFocus();
    expect(asked).toEqual([]);
    fireEvent.change(field(), { target: { value: "[]a" } });
    expect(within(dialog()).queryByRole("alert")).toBeNull();
  });

  it("does not keep what it said for the next time", () => {
    const button = open("Home");
    type("");
    expect(within(dialog()).getByRole("alert")).toBeInTheDocument();
    fireEvent.click(button);
    expectClosed();
    fireEvent.click(button);
    expect(within(dialog()).queryByRole("alert")).toBeNull();
    expect(field()).toHaveValue("");
  });
});

describe("a topic of the todo's own", () => {
  it("can be cleared, and the button says what the todo then has", () => {
    const button = open("Home", { own: true, place: "Work" });
    fireEvent.click(inside("Use its section: Work"));
    expect(asked).toEqual([[null, button]]);
    expectClosed();
  });

  it("says so when it then has none", () => {
    open("Home", { own: true });
    expect(inside("Use its section: no topic")).toBeInTheDocument();
  });

  it("typed as none is cleared too", () => {
    open("Home", { own: true, place: "Work" });
    type("None");
    expect(asked.map(([topic]) => topic)).toEqual([null]);
  });

  it("without one there is nothing to clear, and typing none says so", () => {
    open("Home");
    expect(within(dialog()).queryByRole("button", { name: /section/ }))
      .toBeNull();
    type("none");
    expect(within(dialog()).getByRole("alert").textContent).toBe(
      "It has no topic of its own: Home comes from where it is written.");
    expect(asked).toEqual([]);
  });
});

describe("by keyboard", () => {
  const press = (key: string) =>
    fireEvent.keyDown(document.activeElement!, { key });

  it("the arrows go through all of it, and round", () => {
    open("Work", { own: true, place: "Home" });
    press("ArrowDown");
    expect(field()).toHaveFocus();
    press("ArrowDown");
    expect(inside("Use its section: Home")).toHaveFocus();
    press("ArrowDown");
    expect(inside("Garden")).toHaveFocus();
    press("ArrowUp");
    expect(inside("Use its section: Home")).toHaveFocus();
  });

  it("typing on a topic goes to the field, not to Enter on that topic", () => {
    open("Work");
    // Not claimed, so that the letter lands in the field.
    expect(press("G")).toBe(true);
    expect(field()).toHaveFocus();
  });

  it.each([
    ["Space", { key: " " }], ["Enter", { key: "Enter" }],
    ["a chord", { key: "u", metaKey: true }],
  ])("%s stays with the topic it is on", (_, key) => {
    open("Work");
    fireEvent.keyDown(document.activeElement!, key);
    expect(inside("Work")).toHaveFocus();
  });

  it("Escape closes it, back to the cell", () => {
    const button = open("Home");
    field().focus();
    expect(press("Escape")).toBe(false);
    expectClosed();
    expect(button).toHaveFocus();
    expect(asked).toEqual([]);
  });

  it("the page's own keys do not hear what is typed", () => {
    const heard = vi.fn();
    render(<div onKeyDown={heard}>{cell("Home")}</div>);
    fireEvent.click(screen.getByRole("button"));
    fireEvent.keyDown(field(), { key: "j" });
    expect(heard).not.toHaveBeenCalled();
  });

  it.each([["ArrowUp", "Work"], ["ArrowDown", "Garden"]])(
    "from Add, %s goes as from the field", (key, name) => {
      open("Work");
      inside("Add").focus();
      fireEvent.keyDown(inside("Add"), { key });
      expect(inside(name)).toHaveFocus();
    });

  it("scrolls a long list to the topic it starts on", () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = function (arg?: unknown) {
      scrolled(this.textContent, arg);
    };
    try {
      open("Work");
      expect(scrolled.mock.calls).toEqual([["Work", { block: "nearest" }]]);
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });
});

it("a press on the open cell closes it, and it does not reopen", () => {
  const button = open("Home");
  fireEvent.mouseDown(button);
  fireEvent.mouseUp(button);
  fireEvent.click(button);
  expectClosed();
});
