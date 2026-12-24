// What a player pays the AI for is asked once and never thrown away (bug hunt D8): a refusal that does not switch the DM off, one call for
// however many presses, and the AI writer going on while its screen is closed and opened again.
import { readFileSync } from "node:fs";
import { dmReply } from "../lib/fixtures.mjs";

const T = 15000;
const WITH_SERVER = { art: true };
const isWriter = (call) => /You are writing ONE complete adventure/.test(call.messages[0]?.content ?? "");
/** The shipped adventure as the AI would hand it back: the same id, so it also has to be given its own. */
const WRITTEN = readFileSync(new URL("../../../adventures/rat-cellar.md", import.meta.url), "utf8").replace("- author: owner", "- author: ai").replace(/^# .*$/m, "# The Second Cellar");

export const specs = [
  {
    name: "ConjureOS says no to an ask: its own words are shown, nothing changes, and the next ask still goes out",
    async run({ newGame, assert }) {
      const g = await newGame({
        server: WITH_SERVER,
        script: [
          { once: true, reply: { error: { message: "You did not allow The Living Table to use AI for text." } } },
          { once: true, reply: { error: { message: "You're out of credits. Top up in Settings, or add your own Anthropic key." } } },
          { once: true, reply: JSON.stringify(dmReply({ narration: "The well answers at last." })) },
        ],
      });
      const d = g.driver;
      await d.ready();
      await d.quickStart();
      await d.dismissDialogue();
      await d.settle();
      for (const [words, said] of [["my first try", /ConjureOS says: You did not allow The Living Table to use AI for text\./], ["my second try", /ConjureOS says: You're out of credits\. Top up in Settings/], ["my third try", /The well answers at last/]]) {
        await d.ask(words);
        await d.waitDialogue((x) => said.test(x.text));
        await d.dismissDialogue();
        await d.settle();
      }
      assert.equal(g.platform.calls.length, 3, "one call for each ask");
    },
  },

  {
    name: "an adventure the AI could not get right is kept while the game is open, and writing it again mends it",
    async run({ newGame, assert }) {
      // Every creature is wrong, so there are more problems than the card lists: what is kept is still said.
      const broken = WRITTEN.replace(/^- creature: .*$/gm, "- creature: dragonling");
      const g = await newGame({ server: WITH_SERVER, script: [{ match: (c) => isWriter(c) && !/dragonling/.test(c.messages[0].content), reply: broken }, { match: (c) => c.messages.length > 1, reply: broken }, { match: isWriter, reply: WRITTEN }] });
      const d = g.driver;
      const page = g.page;
      await d.ready();
      await d.toAdventureList();
      const write = async () => {
        await page.locator("[data-lto-write]").click();
        await page.waitForTimeout(500);
        await page.locator("[data-lto-yes]").click();
      };
      await page.locator("[data-lto-ai]").click();
      await page.locator("[data-lto-ai] textarea").fill("Rats under the inn.");
      await write();
      await page.locator("[data-lto-write-problems]").waitFor({ timeout: T });
      assert.equal(g.platform.calls.length, 3, "one write and two repairs");
      assert.match(await page.locator("[data-lto-write-problems]").evaluate((n) => [...n.querySelectorAll("[data-text]")].map((x) => x.dataset.text).join(" ") + n.textContent), /What it wrote is kept while the game is open/);
      await g.screenshot("writer-problems");
      // Off to the main menu and back: the idea is still in the box.
      await page.locator("[data-lto-menu]").first().click();
      await page.locator('[data-ltm-act="new"]').click();
      await page.locator("[data-lto-ai]").click();
      assert.equal(await page.locator("[data-lto-ai] textarea").inputValue(), "Rats under the inn.");
      await write();
      await page.locator('[data-lto-adventure][data-author="ai"][data-playable="true"]').waitFor({ timeout: T });
      assert.equal(g.platform.calls.length, 4, "one more call, for the mending");
      assert.match(g.platform.calls[3].messages[0].content, /dragonling/);
    },
  },

  {
    name: "Cancel works at once on a box that was only drawn again (the window was resized, the phone turned)",
    async run({ newGame, assert }) {
      const g = await newGame({ server: WITH_SERVER, script: [{ match: /./, reply: JSON.stringify(dmReply()), hold: true }] });
      const d = g.driver;
      const page = g.page;
      await d.ready();
      await d.quickStart();
      await d.dismissDialogue();
      await d.settle();
      await d.ask("I listen.").catch(() => {});
      await page.locator("[data-lto-dialogue] [data-lto-cancel]").waitFor({ timeout: T });
      await page.waitForTimeout(900);
      // The new button is pressed in the frame it comes up in.
      await page.evaluate(() => {
        const old = document.querySelector("[data-lto-cancel]");
        window.__pressed = false;
        const look = () => {
          const now = document.querySelector("[data-lto-dialogue] [data-lto-cancel]");
          if (now && now !== old) {
            window.__pressed = true;
            now.click();
          } else requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(() => window.__pressed, null, { timeout: T });
      await page.waitForFunction(() => !document.querySelector("[data-lto-dialogue]:not([hidden]) [data-lto-cancel]"), null, { timeout: 4000 });
      assert.equal(g.platform.calls.length, 1);
      g.platform.release();
    },
  },

  {
    name: "a double click on a suggested move asks the AI once",
    async run({ newGame, assert }) {
      const g = await newGame({ server: WITH_SERVER, script: [{ match: /./, reply: JSON.stringify(dmReply()) }] });
      const d = g.driver;
      await d.ready();
      await d.quickStart();
      await d.dismissDialogue();
      await d.settle();
      await d.ask("I listen.");
      await d.dismissDialogue();
      await d.settle();
      assert.equal(g.platform.calls.length, 1);
      await g.page.locator("[data-option]").first().dblclick();
      await g.page.waitForTimeout(800);
      await d.dismissDialogue();
      await d.settle();
      assert.equal(g.platform.calls.length, 2);
    },
  },

  {
    name: "the AI writer goes on while its screen is closed and opened again: it is not asked twice, and the adventure is on the list when it is done",
    async run({ newGame, assert }) {
      const g = await newGame({ server: WITH_SERVER, script: [{ match: isWriter, reply: WRITTEN, hold: true }] });
      const d = g.driver;
      const page = g.page;
      await d.ready();
      await d.toAdventureList();
      await page.locator("[data-lto-ai]").click();
      await page.locator("[data-lto-ai] textarea").fill("A cellar under a second inn, and the rats in it.");
      // A double click goes one step, not two: "Write it" does not also say yes, and "Yes, write it" does not also press the Cancel that takes its place.
      await page.locator("[data-lto-write]").dblclick();
      await page.locator("[data-lto-yes]").waitFor({ timeout: T });
      await page.waitForTimeout(500);
      assert.equal(g.platform.calls.length, 0, "nothing is sent before the yes");
      const yes = await page.locator("[data-lto-yes]").boundingBox();
      await page.mouse.dblclick(yes.x + yes.width / 3, yes.y + yes.height / 2);
      await g.platform.waitForCalls(1);
      await page.locator("[data-lto-writing]").waitFor({ timeout: T });
      // Away to the main menu and back while it writes.
      await page.locator(".lt-app-menu").click();
      await page.locator('[data-ltm-menu="main"]').waitFor({ timeout: T });
      await page.locator('[data-ltm-act="new"]').click();
      await page.locator("[data-lto-adventure]").first().waitFor({ timeout: T });
      assert.equal(await page.locator("[data-lto-writing]").count(), 1, "the list still says it is being written");
      assert.equal(await page.locator("[data-lto-write]").count(), 0, "and does not offer to write it again");
      g.platform.release();
      await page.locator('[data-lto-adventure][data-author="ai"][data-playable="true"]').waitFor({ timeout: T });
      assert.equal(g.platform.calls.length, 1, "asked once");
      await page.waitForTimeout(6000);
      await page.reload({ waitUntil: "load" });
      await d.ready();
      await d.toAdventureList();
      assert.equal(await page.locator('[data-lto-adventure][data-author="ai"][data-playable="true"]').count(), 1, "and it is there on the next visit");
    },
  },
];
