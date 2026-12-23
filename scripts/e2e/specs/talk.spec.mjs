// How a player finds out how to talk and act, and what a finger lifting after a long press may do (bug hunt D8 L15 and L16).
//
// The touches here are real ones (the browser's own touch input), because what matters is the click the browser makes up when the finger lifts.
import { dmReply } from "../lib/fixtures.mjs";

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

export const specs = [
  {
    name: "touch: lifting the finger after a long press picks nothing from the menu it opened, and a tap on a line still does",
    async run({ newGame, assert }) {
      const g = await newGame({ server: WITH_SERVER, script: dmReplyForAll(), viewport: { width: 390, height: 844 }, hasTouch: true });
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
];

function dmReplyForAll() {
  return [{ match: /./, reply: dmReply({ narration: "You look yourself over." }) }];
}
