// An open popover goes with its button as the page scrolls, whatever scrolls.
import type { Locator, Page } from "@playwright/test";
import type { RawTitle } from "../src/api/brands";
import { expectOnScreen, fill, scrollBy } from "./footOfPage";
import { expect, test, type Scratch } from "./ownPage";

/** Between a button and its popover (Popover.tsx's GAP), and a rounding. */
const BESIDE = 5;

/** Px between the popover and the nearer edge of its button; negative when
 * it covers it. */
async function gap(button: Locator, popover: Locator) {
  const b = (await button.boundingBox())!;
  const p = (await popover.boundingBox())!;
  return Math.max(p.y - b.y - b.height, b.y - p.y - p.height);
}

async function expectBeside(button: Locator, popover: Locator) {
  await expect.poll(async () => {
    const px = await gap(button, popover);
    return px >= 0 && px <= BESIDE;
  }, `${String(popover)} is beside its button`).toBe(true);
}

test.use({ viewport: { width: 1100, height: 760 } });

test.describe("a todo's topic", () => {
  let button: Locator;
  let picker: Locator;

  test.beforeEach(async ({ page, ownPage }) => {
    const stem = `pf${Date.now()}`;
    await fill(page, ownPage.title, stem, Array.from({ length: 60 },
      (_, i) => `{{TODO}} ${stem} errand ${i}.`));
    await page.goto("/todos");
    button = page.locator(".todo-item", { hasText: `${stem} errand 20.` })
      .getByRole("button", { name: /change topic/ });
    picker = page.getByRole("dialog", { name: "topic", exact: true });
    await button.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await button.click();
    await picker.getByRole("textbox").fill("Gardening");
    await expectBeside(button, picker);
  });

  test("follows its button both ways, keeping what was typed",
    async ({ page }) => {
      const at = (await button.boundingBox())!.y;
      for (const by of [200, -350, 40]) {
        await scrollBy(page, by);
        await expectBeside(button, picker);
        await expectOnScreen(picker);
      }
      expect((await button.boundingBox())!.y).toBeCloseTo(at + 110, 0);
      await expect(picker.getByRole("textbox")).toHaveValue("Gardening");
      await expect(picker.getByRole("textbox")).toBeFocused();
    });

  test("waits at the edge while its button is out of sight",
    async ({ page }) => {
      for (const by of [700, -1400]) {
        await scrollBy(page, by);
        await expect(button).not.toBeInViewport();
        await expectOnScreen(picker);
        await page.keyboard.type("s");
      }
      await scrollBy(page, 700);
      await expectBeside(button, picker);
      await expect(picker.getByRole("textbox")).toHaveValue("Gardeningss");
    });
});

test("a block's references follow its badge, but not a scroll of their own",
  async ({ page, scratch, ownPage }) => {
    const stem = `pr${Date.now()}`;
    await fill(page, ownPage.title, stem,
               Array.from({ length: 60 }, (_, i) => `line ${i}`));
    // Enough of them that the popover scrolls.
    const source = await scratch.open("Follow ");
    await fill(page, source, `${stem}s`, Array.from({ length: 30 },
      (_, i) => `mention ${i} of ((${stem}020))`));
    await page.goto(`/page/${encodeURIComponent(ownPage.title)}`);
    const badge = page.locator(".block-ref-badge");
    const popover = page.getByRole("dialog", { name: "References" });
    await badge.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await badge.click();
    await expect(popover.locator(".backlink-item")).toHaveCount(30);
    // Each row shows the block's own text once it has it, and grows by that.
    await expect(popover.getByText("line 20")).toHaveCount(30);
    await expectBeside(badge, popover);

    const before = await popover.boundingBox();
    await popover.evaluate((el) => { el.scrollTop = 200; });
    // Long enough for a frame to have placed it.
    await page.waitForTimeout(100);
    expect(await popover.boundingBox()).toEqual(before);
    await scrollBy(page, -80);
    await expect.poll(async () => (await popover.boundingBox())!.y)
      .toBeCloseTo(before!.y + 80, 0);
    await expectBeside(badge, popover);
    expect(await popover.evaluate((el) => el.scrollTop)).toBe(200);
  });

test("references above their badge stay beside it as an image in them loads",
  async ({ page, scratch, ownPage }) => {
    const stem = `pi${Date.now()}`;
    await fill(page, ownPage.title, stem,
               Array.from({ length: 60 }, (_, i) => `line ${i}`));
    const source = await scratch.open("Follow ");
    await fill(page, source, `${stem}s`, Array.from({ length: 6 },
      (_, i) => `mention ${i} of ((${stem}020))`));
    await page.goto(`/page/${encodeURIComponent(ownPage.title)}`);
    const badge = page.locator(".block-ref-badge");
    const popover = page.getByRole("dialog", { name: "References" });
    await badge.evaluate((el) => el.scrollIntoView({ block: "end" }));
    await badge.click();
    const rows = popover.locator(".backlink-item");
    await expect(rows).toHaveCount(6);
    await expectBeside(badge, popover);
    const { y } = (await popover.boundingBox())!;
    expect(y).toBeLessThan((await badge.boundingBox())!.y);
    // What an image does to its row, which nothing tells the popover about.
    for (const height of ["90px", "5px"]) {
      await rows.first().evaluate((el, to) => {
        el.style.height = to;
        el.style.overflow = "hidden";
      }, height);
      await expectBeside(badge, popover);
    }
  });

test.describe("references wider than what is left beside their badge", () => {
  const LONG = "a reference with enough words in it to want the whole of the "
    + "popover's width, and then some more";
  let badge: Locator;
  let popover: Locator;

  async function openReferences(
    page: Page, scratch: Scratch, own: RawTitle, texts: string[], y: number,
  ) {
    const stem = `pw${Date.now()}`;
    await fill(page, own, stem, Array.from({ length: 60 },
                                           (_, i) => `line ${i}`));
    const source = await scratch.open("Follow ");
    await fill(page, source, `${stem}s`,
               texts.map((text) => `${text} ((${stem}020))`));
    await page.goto(`/page/${encodeURIComponent(own)}`);
    badge = page.locator(".block-ref-badge");
    popover = page.getByRole("dialog", { name: "References" });
    await badge.evaluate((el, to) => {
      window.scrollBy(0, el.getBoundingClientRect().top - to);
    }, y);
    await badge.click();
    await expect(popover.locator(".backlink-item")).toHaveCount(texts.length);
    await expect(popover.getByText("line 20")).toHaveCount(texts.length);
  }

  test("keep their width and their place across as the page scrolls",
    async ({ page, scratch, ownPage }) => {
      await openReferences(page, scratch, ownPage.title,
                           [LONG, LONG, LONG], 300);
      const { x, width } = (await popover.boundingBox())!;
      expect(x + width).toBeCloseTo(1100 - 12, 0);
      expect(width).toBeCloseTo(480, 0);
      const seen = await page.evaluate(async () => {
        const el = document.querySelector(".block-ref-popover")!;
        const lefts: number[] = [];
        for (let i = 0; i < 6; i++) {
          window.scrollBy(0, i % 2 ? 1 : -1);
          await new Promise((done) => { setTimeout(done, 50); });
          lefts.push(el.getBoundingClientRect().left);
        }
        return lefts;
      });
      expect(seen).toEqual(seen.map(() => x));
    });

  test("go to the side that has room for them at that width",
    async ({ page, scratch, ownPage }) => {
      await openReferences(page, scratch, ownPage.title,
        Array.from({ length: 7 }, (_, i) => `mention ${i} of`), 470);
      await expectBeside(badge, popover);
    });

  test("are beside their badge in every frame that is painted",
    async ({ page, scratch, ownPage }) => {
      await openReferences(page, scratch, ownPage.title, [LONG], 400);
      const gaps = await page.evaluate(async () => {
        const [button, box] = [".block-ref-badge", ".block-ref-popover"]
          .map((q) => document.querySelector(q)!);
        const read: number[] = [];
        // Registered after the app's own, so its frame callback comes after.
        window.addEventListener("scroll", () => requestAnimationFrame(() => {
          read.push(box.getBoundingClientRect().top
                    - button.getBoundingClientRect().bottom);
        }), true);
        for (let i = 0; i < 10; i++) {
          window.scrollBy(0, 15);
          await new Promise((done) => { requestAnimationFrame(done); });
        }
        return read;
      });
      expect(gaps.length).toBeGreaterThan(5);
      expect(Math.max(...gaps)).toBeLessThanOrEqual(BESIDE);
    });

  test("stay on screen as they grow", async ({ page, scratch, ownPage }) => {
    await openReferences(page, scratch, ownPage.title,
      Array.from({ length: 7 }, (_, i) => `mention ${i} of`), 440);
    await popover.locator(".backlink-item").first()
      .evaluate((el: HTMLElement) => { el.style.height = "300px"; });
    await expectOnScreen(popover);
    await expectBeside(badge, popover);
  });
});

test("a due date follows its chip as a sidebar scrolls",
  async ({ page, scratch, ownPage }) => {
    const stem = `ps${Date.now()}`;
    await fill(page, ownPage.title, stem, Array.from({ length: 60 },
      (_, i) => (i === 20 ? "{{TODO | due: 2031-05-06}} prune" : `line ${i}`)));
    const host = await scratch.open("Follow ");
    await fill(page, host, `${stem}h`, [`go to [[${ownPage.title}]]`]);
    await page.locator(".main-pane .block-text")
      .getByRole("link", { name: ownPage.title })
      .click({ modifiers: ["Shift"] });
    const sidebar = page.locator(".sidebar");
    const chip = sidebar.locator("button.todo-due");
    const picker = page.getByRole("dialog", { name: "due date" });
    await chip.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await chip.click();
    await expectBeside(chip, picker);
    const { y } = (await chip.boundingBox())!;
    await sidebar.evaluate((el) => el.scrollBy(0, -80));
    expect((await chip.boundingBox())!.y).toBeCloseTo(y + 80, 0);
    await expectBeside(chip, picker);
  });
