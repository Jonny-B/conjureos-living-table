// How a player finds out how to talk and act, and what a finger lifting after a long press may do (bug hunt D8 L15 and L16).
//
// The touches here are real ones (the browser's own touch input), because what matters is the click the browser makes up when the finger lifts.
import { dmReply, dmScript } from "../lib/fixtures.mjs";

const T = 15000;
const WITH_SERVER = { art: true };

/** A finger down on a spot of the page, held for `ms`, then lifted. */
async function longPress(page, at, ms = 900) {
  const touch = await page.context().newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x, y: at.y }] });
  await page.waitForTimeout(ms);
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.waitForTimeout(500);
  await touch.detach();
}

/** The middle of the hero's own square on the page. */
async function heroSpot(d) {
  const r = await d.heroRect();
  return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
}

/** Through the bedroom doorway into the workshop of The Rat Cellar's first place, where Tobin Hale stands at (14,6) (a 20 by 15 board). */
async function besideTobin(g, press) {
  const at = async (x, y) => {
    const b = await g.page.locator("canvas.ltt-canvas").boundingBox();
    return { x: b.x + ((x + 0.5) * b.width) / 20, y: b.y + ((y + 0.5) * b.height) / 15 };
  };
  await g.driver.ready();
  await g.driver.quickStart();
  await g.driver.dismissDialogue();
  await g.driver.settle();
  for (const [x, y] of [[7, 7], [10, 7]]) {
    await press(await at(x, y));
    await g.driver.settle(700, 20000);
  }
  return at(14, 6);
}

const notices = (page) => page.locator("[data-hud-notice]").evaluateAll((n) => n.map((x) => x.dataset.text));
const rowNames = (page) => page.locator("[data-lto-menu-item]").evaluateAll((r) => Object.fromEntries(r.map((x) => [x.dataset.ltoMenuItem, x.getAttribute("aria-label") + (x.querySelector(".lto-ai-mark") ? " [mark]" : "")])));

export const specs = [
  {
    name: "a click on a person walks up and says how to talk, the panel says it all along, and every line that asks the AI is marked before it is picked",
    async run({ newGame, assert }) {
      for (const phone of [false, true]) {
        const g = await newGame({ server: WITH_SERVER, script: dmScript(), ...(phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : {}) });
        const d = g.driver;
        const press = phone ? (p) => g.page.touchscreen.tap(p.x, p.y) : (p) => g.page.mouse.click(p.x, p.y);
        const how = phone ? /hold a square to talk or act/i : /right click to talk or act/i;
        const tobin = await besideTobin(g, press);
        assert.match(await d.hudText(), how, "the side panel says where talking and acting start");
        await press(tobin);
        await g.page.waitForTimeout(150);
        assert.ok((await notices(g.page)).includes(`To talk to Tobin Hale, ${phone ? "press and hold" : "right click"} them.`), `the note about the person clicked (${JSON.stringify(await notices(g.page))})`);
        await g.screenshot(`how-to-talk-${phone ? "390" : "wide"}`);
        await d.settle(700, 20000);
        assert.equal(await g.page.locator("[data-lto-menu]").count(), 0, "a click still only walks");
        assert.equal(g.platform.calls.length, 0);
        if (phone) await longPress(g.page, tobin);
        else await g.page.mouse.click(tobin.x, tobin.y, { button: "right" });
        await g.page.locator("[data-lto-menu]").waitFor({ timeout: T });
        const names = await rowNames(g.page);
        for (const id of ["talk", "parley", "look"]) assert.match(names[id] ?? "", /answered by AI.*\[mark\]/, `${id} is marked`);
        for (const id of ["attack", "shove"]) if (names[id]) assert.doesNotMatch(names[id], /AI|\[mark\]/, `${id} is the game's own`);
        await g.screenshot(`menu-ai-${phone ? "390" : "wide"}`);
        await g.page.waitForTimeout(400);
        if (phone) await g.page.locator('[data-lto-menu-item="talk"]').tap();
        else await g.page.locator('[data-lto-menu-item="talk"]').click();
        await g.platform.waitForCalls(1);
        await d.dismissDialogue();
        await d.settle();
        // The moves the answer suggests go back to the AI too, and say so.
        const opts = await g.page.locator("[data-option]").evaluateAll((b) => b.map((x) => x.getAttribute("aria-label") + (x.querySelector(".lto-ai-mark") ? " [mark]" : "")));
        assert.ok(opts.length >= 2, "suggested moves are up");
        for (const o of opts) assert.match(o, /answered by AI \[mark\]$/);
        // The mark never costs a letter of the move itself, in the narrowest side panel either.
        if (!phone) await g.page.setViewportSize({ width: 1024, height: 768 });
        await g.page.waitForTimeout(500);
        const said = await g.page.locator("[data-option]").evaluateAll((b) => b.map((x) => ({ full: x.getAttribute("aria-label").replace(/ \(.*$/, ""), shown: [...x.querySelectorAll(".lto-hud-opt-label [data-text], .lto-hud-opt-label[data-text]")].map((n) => n.dataset.text).join(" ").replace(/\s+/g, " ") })));
        for (const o of said) assert.equal(o.shown, o.full, "the whole suggestion is readable");
        assert.equal(await d.scrollsSideways(), false);
        await g.screenshot(`options-ai-${phone ? "390" : "wide"}`);
      }
    },
  },
  {
    name: "on a phone the panel's line is one line, down to 320 px, and a note over the panel leaves no piece of it showing",
    async run({ newGame, assert }) {
      for (const [width, height] of [[320, 568], [390, 844]]) {
        const g = await newGame({ server: WITH_SERVER, script: dmScript(), viewport: { width, height }, hasTouch: true, isMobile: true });
        const press = (p) => g.page.touchscreen.tap(p.x, p.y);
        await press(await besideTobin(g, press));
        await g.page.locator("[data-hud-notice][data-text^='To talk to']").waitFor({ timeout: 5000 });
        const m = await g.page.evaluate(() => {
          const box = (s) => {
            const r = document.querySelector(s).getBoundingClientRect();
            return { left: r.left, right: r.right, bottom: r.bottom, height: r.height };
          };
          return { note: box("[data-hud-notice]"), line: box("[data-hud-lines]"), words: box("[data-hud-lines] canvas"), panel: box(".lto-hud-panel") };
        });
        await g.screenshot(`note-${width}`);
        const at = `${width}: ${JSON.stringify(m)}`;
        assert.ok(m.line.height <= 24, `one line, ${at}`);
        assert.ok(m.words.right <= m.panel.right - 4, `inside the panel, ${at}`);
        assert.ok(m.line.bottom <= m.note.bottom + 2 && m.words.left >= m.note.left && m.words.right <= m.note.right, `the note covers it whole, ${at}`);
        await g.close();
      }
    },
  },

  {
    name: "touch: lifting the finger after a long press picks nothing from the menu it opened, and a tap on a line still does",
    async run({ newGame, assert }) {
      const g = await newGame({ server: WITH_SERVER, script: dmScript(), viewport: { width: 390, height: 844 }, hasTouch: true });
      const d = g.driver;
      await d.ready();
      await d.quickStart();
      await d.dismissDialogue();
      await d.settle();
      // Every square around the hero, so that some line of the menu is under the finger when it lifts.
      const at = await heroSpot(d);
      const step = (await d.heroRect()).w;
      let under = 0;
      for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [-1, 0], [0, -1]]) {
        const spot = { x: at.x + dx * step, y: at.y + dy * step };
        await longPress(g.page, spot);
        const menu = g.page.locator("[data-lto-menu]");
        assert.equal(await menu.count(), 1, `the menu the press at ${dx},${dy} opened is still up`);
        if (await g.page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest("[data-lto-menu-item]"), spot)) under++;
        assert.equal(g.platform.calls.length, 0, "and nothing was sent");
        await g.page.keyboard.press("Escape");
        await menu.waitFor({ state: "detached", timeout: T });
      }
      assert.ok(under > 0, "at least one press had a line under the finger (or this proves nothing)");
      await longPress(g.page, at);
      const row = g.page.locator('[data-lto-menu-item="look"]');
      const box = await row.boundingBox();
      await g.page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await g.page.locator("[data-lto-menu]").waitFor({ state: "detached", timeout: T });
    },
  },

  {
    name: "with no AI here, an adventure's person can still be talked to: they say what the adventure lists, so it can be finished, and no AI is promised",
    async run({ newGame, assert }) {
      const g = await newGame({ server: WITH_SERVER, script: [], extraInit: "delete bridge.ai;" });
      const tobin = await besideTobin(g, (p) => g.page.mouse.click(p.x, p.y));
      await g.page.mouse.click(tobin.x, tobin.y, { button: "right" });
      await g.page.locator("[data-lto-menu]").waitFor({ timeout: T });
      const names = await rowNames(g.page);
      assert.doesNotMatch(names.talk, /AI|\[mark\]/);
      assert.equal(await g.page.locator('[data-lto-menu-item="parley"]').isDisabled(), true, "what only the DM can answer stays off");
      await g.page.waitForTimeout(400);
      await g.page.locator('[data-lto-menu-item="talk"]').click();
      await g.driver.waitDialogue((x) => /Tobin Hale/.test(x.text));
      assert.equal(g.platform.calls.length, 0);
    },
  },
];
