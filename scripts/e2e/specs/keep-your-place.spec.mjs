// The game keeps the player's place (bug hunt D8 L6). Nothing here saves on purpose: a walk, a move the DM is asked for, a window closed at a bad
// moment, and Continue is where the player was. What ConjureOS says about the player is what it says today: somebody is signed in, and no more.
//
//   a turn         where the hero stands, the Log and the suggested moves are back after a reload, from the device and from the account alone
//   an answer      closed while the DM is thinking, the question is there to be asked again, a choice from the menu too, and
//                  it is said that it may have been charged; closed while the answer is still playing out, the
//                  answer (it was paid for) plays, and nothing is asked a second time
//   another game   New game over a running one leaves the running one among the saves
//   older saves    looking through them, one after the other, leaves the running game where it was; "Load last save" after a fall goes to the save
//                  the player chose, not into the fight they had left for it
//   two windows    two windows of the game do not lose each other's
//   two accounts   a game continued without a connection that turns out to be another account's ends, and nothing of it goes into this one
//   cleared        after "Don't allow", a browser ConjureOS cleared for another account still has the game to continue, and the line under it is
//                  read whole on a phone

import { clickRow, rightClickTile, squaresOf, walkTo } from "../lib/journey.mjs";

const WITH_SERVER = { art: true };
const T = 15000;

const reply = (over = {}) => JSON.stringify({ narration: "You hear rats behind the wall.", cost: "free", effects: [], options: [{ label: "Look at the wall", say: "I look at the wall." }, { label: "Call out", say: "I call out." }], ...over });
const dm = (entry = {}) => [{ match: /./, reply: reply(), ...entry }];

/** What the page knows of the game now: where the hero stands and what the Log and the dock say. */
const scene = async (g) => ({ hero: await g.driver.heroRect(), options: await g.page.locator("[data-lto-hud] button[data-option]").evaluateAll((all) => all.map((b) => b.getAttribute("aria-label") || b.textContent || "")) });
const logText = async (g) => {
  await g.driver.openMenu("log");
  const t = await g.driver.menuText();
  await g.driver.closeMenu();
  return t;
};
/** The account has the running game as it is on the device now. */
const waitSaved = (g) => g.page.waitForFunction(() => /^Saved to your account\.$/.test(document.querySelector(".lt-app-save")?.textContent?.trim() ?? ""), null, { timeout: T });

/** A die waits for the player's tap. */
const tapToRoll = (g) => g.page.waitForFunction(() => /Tap to roll/i.test(document.querySelector("[data-lto-hud]")?.innerText ?? ""), null, { timeout: T });

async function playing(newGame, opts = {}) {
  const g = await newGame({ server: WITH_SERVER, script: dm(), ...opts });
  await g.driver.ready();
  await g.driver.quickStart();
  await g.driver.dismissDialogue();
  await g.driver.settle();
  return g;
}
async function walk(g) {
  const from = JSON.stringify(await g.driver.heroRect());
  for (const [x, y] of [[240, 136], [200, 136], [240, 180], [200, 100]]) {
    await g.driver.clickBoard(x, y);
    await g.page.waitForTimeout(300);
    await g.driver.settle();
    if (JSON.stringify(await g.driver.heroRect()) !== from) return;
  }
  throw new Error("the hero did not walk");
}

/** Load the first save in the Saves tab whose label fits, as a tap does. */
async function load(g, re) {
  const row = (await g.driver.saves()).find((r) => re.test(r.label));
  if (!row) throw new Error(`no save ${re}`);
  await g.driver.openMenu("saves");
  await g.page.locator(`[data-save-row="${row.id}"] button`).first().click();
  await g.driver.settle();
  await g.driver.dismissDialogue();
}
const turn = async (g, text) => {
  await g.driver.ask(text);
  await g.driver.dismissDialogue();
  await g.driver.settle();
};
/** What the player asked, as the Log has it. */
const asked = async (g) => ((await logText(g)).match(/You: [^.]+\./g) ?? []).map((l) => l.slice(5));

export const specs = [
  {
    name: "a walk and a DM turn are kept without anybody saving: Continue is where the player was, on this device and from the account alone",
    async run({ newGame, assert }) {
      const g = await playing(newGame);
      const d = g.driver;
      await walk(g);
      await d.ask("I listen at the wall.");
      await d.dismissDialogue();
      await d.settle();
      const before = await scene(g);
      assert.match(before.options.join(" | "), /Look at the wall.*Call out/, "the DM's moves are up");
      await waitSaved(g);
      for (const from of ["the device", "the account"]) {
        if (from === "the account") await g.page.evaluate(() => localStorage.clear());
        await g.page.reload({ waitUntil: "load" });
        await d.ready();
        const hint = await g.page.locator('[data-ltm-act="continue"]').innerText();
        assert.match(hint, /Where you left off/, `${from}: ${hint}`);
        await d.continueGame();
        await d.settle();
        assert.deepEqual(await scene(g), before, `${from}: the hero and the moves are as they were`);
        assert.match(await logText(g), /You hear rats behind the wall/, `${from}: the Log has the turn that was paid for`);
      }
      assert.equal(g.platform.calls.length, 1, "going back never asks the model");
      assert.deepEqual(g.problems(), []);
    },
  },

  {
    name: "the window is closed while the DM is thinking: the question is there to ask again, and the line says nothing changed",
    async run({ newGame, assert }) {
      const g = await playing(newGame, { script: dm({ hold: true }) });
      const d = g.driver;
      await walk(g);
      await d.settle();
      const at = await d.heroRect();
      await d.ask("I listen at the wall.");
      await g.platform.waitForCalls(1);
      await g.page.reload({ waitUntil: "load" });
      g.platform.script(dm());
      await d.ready();
      await d.continueGame();
      await d.settle();
      assert.deepEqual(await d.heroRect(), at, "the hero stands where they were");
      assert.match((await d.dialogue())?.text ?? "", /closed before the DM answered.*charged/is);
      await d.dismissDialogue();
      const again = g.page.locator('[data-lto-hud] button[data-option][aria-label*="Ask that again"]');
      assert.equal(await again.count(), 1, (await scene(g)).options.join(" | "));
      assert.equal(g.platform.calls.length, 1, "nothing is asked until the player asks");
      await again.click();
      await g.platform.waitForCalls(2);
      const asked = g.platform.calls[1].messages.map((m) => m.content).join("\n");
      assert.match(asked, /I listen at the wall\./);
    },
  },

  {
    name: "the window is closed while the DM is thinking about a choice from the menu: the same question, about the same thing, is there to ask again",
    async run({ newGame, assert }) {
      for (const row of ["look", "talk"]) {
        const g = await playing(newGame, { script: dm({ hold: true }) });
        const d = g.driver;
        const door = squaresOf("Your Home", "door_open_ns")[0];
        await walkTo(g, door.x, door.y);
        const tobin = squaresOf("Your Home", "tobin_at_work")[0];
        await rightClickTile(g.page, tobin.x, tobin.y);
        await clickRow(g.page, row);
        await g.platform.waitForCalls(1);
        await g.page.reload({ waitUntil: "load" });
        g.platform.script(dm());
        await d.ready();
        await d.continueGame();
        await d.settle();
        assert.match((await d.dialogue())?.text ?? "", /closed before the DM answered.*charged/is, row);
        await d.dismissDialogue();
        await g.page.locator('[data-lto-hud] button[data-option][aria-label="Ask that again (1), answered by AI"]').click({ timeout: T });
        await g.platform.waitForCalls(2);
        const [first, second] = g.platform.calls.map((c) => c.messages.map((m) => m.content).join("\n").match(/THE PLAYER (EXAMINES|TRIES)[^]*$/)?.[0]);
        assert.match(first ?? "", row === "look" ? /EXAMINES: the hero studies .*Tobin/ : /The hero is speaking to .*Tobin/);
        assert.equal(second, first, row);
        await g.close();
      }
    },
  },

  {
    name: "that a question was cut off is said once: closing the game again without playing does not bring the line back, and the question is still there",
    async run({ newGame, assert }) {
      const g = await playing(newGame, { script: dm({ hold: true }) });
      const d = g.driver;
      await d.ask("I listen at the wall.");
      await g.platform.waitForCalls(1);
      for (const visit of [1, 2]) {
        await g.page.reload({ waitUntil: "load" });
        await d.ready();
        await d.continueGame();
        await d.settle();
        const said = (await d.dialogue())?.text ?? "";
        if (visit === 1) assert.match(said, /closed before the DM answered/i);
        else assert.doesNotMatch(said, /closed before the DM answered/i);
        await d.dismissDialogue();
        assert.match((await scene(g)).options.join(" | "), /Ask that again/);
        await waitSaved(g);
      }
      assert.match(await logText(g), /closed before the DM answered/i, "the Log has it");
    },
  },

  {
    name: "the window is closed while the answer is still playing out: the answer was paid for, so it plays when the player is back, and is not asked for again",
    async run({ newGame, assert }) {
      const check = { skill: "Perception", dc: 5, why: "the wall is thick", success: { narration: "Three rats, by the sound.", effects: [] }, failure: { narration: "Only the wind, you think.", effects: [] } };
      const g = await playing(newGame, { script: dm({ reply: reply({ narration: "You put an ear to the stone.", options: undefined, check }) }) });
      const d = g.driver;
      await d.setSetting("rollMyself", "true");
      await d.ask("I listen at the wall.");
      // The die waits for a tap: the turn is half done.
      await tapToRoll(g);
      await g.page.reload({ waitUntil: "load" });
      await d.ready();
      await d.continueGame();
      await tapToRoll(g);
      assert.equal(g.platform.calls.length, 1, "the answer in the save is played: the DM is not asked again");
      assert.match(await d.text(), /You put an ear to the stone/);
    },
  },

  {
    name: "New game in the middle of an answer: the game left keeps the whole answer, which plays when the player goes back to it",
    async run({ newGame, assert }) {
      const check = { skill: "Perception", dc: 5, why: "the wall is thick", success: { narration: "Three rats, by the sound.", effects: [] }, failure: { narration: "Only the wind, you think.", effects: [] } };
      const g = await playing(newGame, { script: dm({ reply: reply({ narration: "You put an ear to the stone.", options: undefined, check }) }) });
      const d = g.driver;
      await d.setSetting("rollMyself", "true");
      await d.ask("I listen at the wall.");
      await tapToRoll(g);
      await g.page.locator(".lt-app-menu").click();
      await d.quickStart();
      await d.dismissDialogue();
      await d.settle();
      const rows = (await d.saves()).filter((r) => /before/i.test(r.label));
      assert.equal(rows.length, 1, rows.map((r) => r.label).join(" | "));
      await d.openMenu("saves");
      await g.page.locator(`[data-save-row="${rows[0].id}"] button`).first().click();
      await tapToRoll(g);
      assert.equal(g.platform.calls.length, 1, "the answer that was paid for is played: the DM is not asked again");
    },
  },

  {
    name: "a game left running by New game, from the main menu of a new visit too, is still among the saves",
    async run({ newGame, assert }) {
      const g = await playing(newGame);
      const d = g.driver;
      await walk(g);
      await waitSaved(g);
      const at = await d.heroRect();
      await g.page.reload({ waitUntil: "load" });
      await d.ready();
      await d.quickStart();
      await d.dismissDialogue();
      await d.settle();
      const rows = await d.saves();
      const mine = rows.find((r) => /Where you were before/.test(r.label));
      assert.ok(mine, rows.map((r) => r.label).join(" | "));
      await d.openMenu("saves");
      await g.page.locator(`[data-save-row="${mine.id}"] button`).first().click();
      await d.settle();
      assert.deepEqual(await d.heroRect(), at);
    },
  },

  {
    name: "looking at two older saves, one after the other, and closing the game: Continue is where the player was",
    async run({ newGame, assert }) {
      const g = await playing(newGame);
      const d = g.driver;
      await d.rest();
      await d.settle();
      await d.dismissDialogue();
      await turn(g, "I listen at the wall.");
      await load(g, /Long rest/);
      await load(g, /start of the adventure/);
      assert.deepEqual(await asked(g), [], "the start of the adventure is on the table");
      // Longer than the look over the scene that finds a change nothing announced.
      await g.page.waitForTimeout(3500);
      await g.page.reload({ waitUntil: "load" });
      await d.ready();
      await d.continueGame();
      await d.settle();
      assert.deepEqual(await asked(g), ["I listen at the wall."]);
    },
  },

  {
    name: "gone back to a rest from a fight that went badly, and fallen again: Load last save is the rest",
    async run({ newGame, assert }) {
      const g = await playing(newGame);
      const d = g.driver;
      await d.rest();
      await d.settle();
      await d.dismissDialogue();
      await turn(g, "The first try.");
      await load(g, /Long rest/);
      await turn(g, "The second try.");
      // The hero falls: as a lost fight leaves it in the running game.
      await g.page.evaluate(() => {
        const key = "livingtable:table:v1:saves:saves";
        const env = JSON.parse(localStorage.getItem(key));
        const saves = JSON.parse(env.text);
        const cur = saves.find((s) => s.kind === "current");
        cur.data.hero.currentHp = 0;
        cur.data.hero.dead = true;
        env.text = JSON.stringify(saves);
        localStorage.setItem(key, JSON.stringify(env));
      });
      g.platform.saves.delete("current");
      await g.page.goto(g.page.url());
      await d.ready();
      await d.continueGame();
      await d.settle();
      await d.dismissDialogue();
      await g.page.getByRole("button", { name: /Load last save/ }).first().click();
      await d.settle();
      assert.deepEqual(await asked(g), [], "the rest was before both tries");
    },
  },

  {
    name: "another account signs in without a connection and goes on with the game it finds: once the account is there the game ends, says why, and none of it is saved into that account",
    async run({ newGame, assert }) {
      const hold = [{ match: /./, reply: reply({ narration: "A long answer." }), hold: true }];
      for (const doing of ["nothing", "asking the DM"]) {
        const g = await playing(newGame);
        const d = g.driver;
        await turn(g, "My own secret question.");
        await waitSaved(g);
        // Another account now, and its save server cannot be reached.
        const first = [...g.platform.saves.values()];
        g.platform.saves.clear();
        g.platform.serverDown = "Failed to fetch";
        await g.page.reload({ waitUntil: "load" });
        await d.ready();
        await d.continueGame();
        await d.settle();
        const calls = g.platform.calls.length;
        if (doing === "asking the DM") {
          g.platform.script(hold);
          await d.ask("Is anybody there?");
          await g.platform.waitForCalls(calls + 1);
        }
        g.platform.serverDown = null;
        await g.page.evaluate(() => window.dispatchEvent(new Event("online")));
        const menu = g.page.locator('[data-ltm-menu="main"]');
        await menu.waitFor({ timeout: T });
        assert.match(await menu.innerText(), /The game that was open belongs to another account, so it was closed\./, doing);
        assert.equal(await g.page.locator('[data-ltm-act="continue"]').isEnabled(), false, "there is no game of this account to go back to");
        g.platform.release();
        await g.page.waitForTimeout(6500);
        const mine = JSON.stringify([...g.platform.saves.values()]);
        assert.doesNotMatch(mine, /secret question|anybody there|long answer/, `${doing}: ${[...g.platform.saves.keys()].join(", ")}`);
        // The menu says it once, and a game started now is this account's.
        g.platform.script(dm());
        await d.quickStart("rat-cellar", "fighter", "Bo");
        await d.dismissDialogue();
        await d.settle();
        await turn(g, "Good evening.");
        await waitSaved(g);
        await g.page.locator(".lt-app-menu").click();
        assert.doesNotMatch(await menu.innerText(), /belongs to another account/);
        const now = JSON.stringify([...g.platform.saves.values()]);
        assert.match(now, /Good evening/);
        assert.doesNotMatch(now, /secret question/);
        // The first account is back: its game is as it was.
        g.platform.saves.clear();
        for (const row of first) g.platform.saves.set(row.key, row);
        await g.page.reload({ waitUntil: "load" });
        await d.ready();
        await d.continueGame();
        await d.settle();
        const back = await asked(g);
        assert.ok(back.includes("My own secret question."), `${doing}: ${back.join(" | ")}`);
        assert.ok(!back.includes("Good evening."));
        await g.close();
      }
    },
  },

  {
    name: "after Don't allow the game comes back on a browser that was cleared for another account, and the line under it says where it is kept, whole on a phone too",
    async run({ newGame, assert }) {
      const g = await newGame({ server: WITH_SERVER, files: true, script: dm(), viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      g.platform.serverRefused = { code: "ACTION_BLOCKED", message: `You chose "Don't allow" for sending who you are to https://abcdefghij.supabase.co. To change that, open Settings, Apps, App permissions.` };
      const d = g.driver;
      await d.ready();
      await d.quickStart();
      await d.dismissDialogue();
      await d.settle();
      const line = g.page.locator(".lt-app-save");
      await g.page.waitForFunction(() => /in your ConjureOS files/.test(document.querySelector(".lt-app-save")?.textContent ?? ""), null, { timeout: T });
      assert.match(await line.innerText(), /^Your game saves on this device and in your ConjureOS files, not to your account\. You chose "Don't allow"/);
      assert.match(await line.innerText(), /sending who you are to the save server\. To change that/, "no address a player cannot read");
      const cut = await line.evaluate((e) => [e.scrollWidth - e.clientWidth, e.scrollHeight - e.clientHeight, Math.ceil(e.getBoundingClientRect().bottom) - innerHeight]);
      assert.ok(cut.every((x) => x <= 0), `the line is cut: ${cut.join(", ")}`);
      for (let i = 0; i < 50 && g.platform.files.size === 0; i++) await g.page.waitForTimeout(100);
      assert.equal(g.platform.files.size, 1, "there is a copy in the app's folder");
      await g.page.evaluate(() => localStorage.clear());
      await g.page.reload({ waitUntil: "load" });
      await d.ready();
      assert.match(await g.page.locator('[data-ltm-act="continue"]').innerText(), /Where you left off/);
      await d.continueGame();
      await d.settle();
      assert.ok(await d.heroRect());
    },
  },

  {
    name: "going on with a game: what was loaded is said beside the panel, and on a phone nothing lies over the hero's name and hit points",
    async run({ newGame, assert }) {
      for (const [width, height] of [[1280, 800], [390, 844], [320, 568]]) {
        const phone = width < 900;
        const g = await newGame({ server: WITH_SERVER, script: dm(), viewport: { width, height }, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
        const d = g.driver;
        await d.ready();
        await d.quickStart();
        await d.dismissDialogue();
        await d.settle();
        await waitSaved(g);
        await g.page.reload({ waitUntil: "load" });
        await d.ready();
        // Every note that shows while the game comes back, and whether it lies over the panel.
        await g.page.evaluate(() => {
          window.__notes = {};
          setInterval(() => {
            const panel = document.querySelector(".lto-hud-panel")?.getBoundingClientRect();
            for (const n of document.querySelectorAll("[data-hud-notice]")) {
              const r = n.getBoundingClientRect();
              window.__notes[n.dataset.text] = !!panel && r.height > 0 && r.top < panel.bottom && r.bottom > panel.top;
            }
          }, 30);
        });
        await d.continueGame();
        await d.settle();
        await g.page.waitForTimeout(600);
        await g.screenshot(`went-on-${width}`);
        const notes = Object.entries(await g.page.evaluate(() => window.__notes));
        assert.deepEqual(notes.filter(([, over]) => over), [], `${width}`);
        assert.equal(notes.some(([text]) => text.startsWith("Loaded: ")), !phone, `${width}: ${JSON.stringify(notes)}`);
        await g.close();
      }
    },
  },

  {
    name: "a question asked without a connection says that is why nothing came, and it can be asked when the connection is back",
    async run({ newGame, assert }) {
      const g = await playing(newGame, { script: [{ match: /./, reply: { error: { message: "ai.complete failed" } } }] });
      const d = g.driver;
      await g.page.context().setOffline(true);
      await d.ask("I listen at the wall.");
      await g.platform.waitForCalls(1);
      await d.settle();
      assert.match(await logText(g), /The DM could not be reached, so nothing changed\. You seem to be offline/);
      await g.page.context().setOffline(false);
      g.platform.script(dm());
      await d.dismissDialogue();
      await d.ask("I listen at the wall.");
      await d.settle();
      assert.equal(g.platform.calls.length, 2);
    },
  },

  {
    name: "two windows of the game on one browser: each plays on, and neither's game is lost",
    async run({ newGame, assert }) {
      const g = await playing(newGame, { server: false });
      const d = g.driver;
      await walk(g);
      // The second window's writes, as it would make them: another running game in the same place.
      await g.page.evaluate(() => {
        const key = "livingtable:table:v1:saves:saves";
        const env = JSON.parse(localStorage.getItem(key));
        const saves = JSON.parse(env.text);
        const cur = saves.find((s) => s.kind === "current");
        cur.id = "current-other";
        cur.data.gameId = "g-other";
        cur.data.hero.name = "Other";
        cur.savedAt = new Date(Date.now() + 5).toISOString();
        env.text = JSON.stringify(saves);
        localStorage.setItem(key, JSON.stringify(env));
      });
      await walk(g);
      await g.page.waitForTimeout(400);
      const names = await g.page.evaluate(() => JSON.parse(JSON.parse(localStorage.getItem("livingtable:table:v1:saves:saves")).text).map((s) => `${s.kind}:${s.data.hero.name}`));
      assert.ok(names.includes("current:Mira") && names.includes("manual:Other"), names.join(", "));
    },
  },
];
