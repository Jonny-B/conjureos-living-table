/**
 * Bug hunt D8 L6, the second half: the running game is kept as it is, all the time. What it proves:
 *
 *  - the book keeps one running game, another game that takes its place is set aside and not lost, and what another window saved since is
 *    never overwritten;
 *  - the suggested moves and an answer that was paid for and not played out yet are in the save;
 *  - the running game goes to the account as the one `current` row, a moment after it was written, and another device that played on
 *    meanwhile does not lose its game to this one, nor this one to it.
 *
 * The window's half (a walk, a reload in the middle of an answer) is in scripts/e2e/specs/keep-your-place.spec.mjs.
 *
 * Run: npx tsx --test test/livingtable-keep-your-place.test.ts
 */
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { LtSaveError, resetLtSavesMock, type LtSaveRow } from "../src/bridge/gamesApi";
import { SAVE_MAX_BYTES, SAVES_KEEP, SET_ASIDE_LABEL, addSave, makeSavePoint, parseSaves, saveLabel, serializeSaves, setAside, type SavePoint } from "../src/games/livingtable/session/savePoints";
import { adventureById, adventureHero, bindAdventures, unbindAdventures } from "../src/games/livingtable/table/adventureCatalog";
import { newAdventurePlay } from "../src/games/livingtable/table/adventureRun";
import { bindCatalog, unbindCatalog } from "../src/games/livingtable/table/catalog";
import { ASK_CUT_OFF, askedSnapshot, installKeepPlace } from "../src/games/livingtable/table/flows/keepPlace";
import { createGameHost } from "../src/games/livingtable/table/host/gameHost";
import { CURRENT_KEY, MESSAGES, SYNCED_SAVES_SCOPE, createGameStorage, statusText, type GameStorage, type GameStorageOptions, type KeyValueStore, type SaveServer } from "../src/games/livingtable/table/host/gameStorage";
import { createSaveBook, cutOffIn, fromSnapshot, pendingReplyOf, toSnapshot, type PlaySnapshot } from "../src/games/livingtable/table/snapshot";
import type { DmAsk } from "../src/games/livingtable/table/dmCore";
import type { PlayState } from "../src/games/livingtable/table/state";
import type { TableCtx } from "../src/games/livingtable/table/tableCtx";

function memStore(): KeyValueStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}
/** One account's rows, with what was asked of them. */
function account() {
  const rows = new Map<string, LtSaveRow>();
  let clock = Date.parse("2026-12-01T00:00:00Z");
  const world = { rows, down: false, puts: [] as string[], lists: 0, server: {} as SaveServer };
  const up = (): void => {
    if (world.down) throw new LtSaveError("unavailable", "Failed to fetch");
  };
  world.server = {
    list: async () => (up(), (world.lists += 1), { saves: [...rows.values()].map(({ payload, ...m }) => ({ ...m, bytes: JSON.stringify(payload).length })) }),
    get: async (key) => (up(), { save: rows.get(key) ?? null }),
    put: async (key, kind, label, payload) => {
      up();
      world.puts.push(key);
      const updatedAt = new Date((clock += 1000)).toISOString();
      rows.set(key, { key, kind, label, updatedAt, payload: JSON.parse(JSON.stringify(payload)) });
      return { ok: true as const, updatedAt };
    },
    delete: async (key) => (up(), rows.delete(key), { ok: true as const }),
  };
  return world;
}
const QUIET = { retryMs: 0, readyTimeoutMs: 0, autosaveMs: 0 } as const;
const device = (server: SaveServer | null, extra: Partial<GameStorageOptions> = {}): GameStorage => createGameStorage({ store: memStore(), remote: server, ...QUIET, ...extra });
const kept = (s: GameStorage): SavePoint<PlaySnapshot>[] => parseSaves<PlaySnapshot>(s.saves.read(SYNCED_SAVES_SCOPE));

let offs: Array<() => void> = [];
beforeEach(async () => {
  resetLtSavesMock();
  const g = createGameHost({ art: { load: () => Promise.reject(new Error("offline")) }, storage: { store: memStore(), remote: null }, settings: { store: memStore() } });
  await g.open(); // the pictures an adventure is checked against
  offs = [bindCatalog(g.art), bindAdventures(g.host), () => g.dispose()];
});
afterEach(() => {
  for (const off of offs.splice(0)) off();
  unbindAdventures();
  unbindCatalog();
});

const game = (): PlayState => {
  const rat = adventureById("rat-cellar")!;
  return newAdventurePlay(rat, adventureHero(rat, "knight" as never));
};
/** The same game a little later. */
const later = (p: PlayState, words: string): PlaySnapshot => {
  p.log.push({ text: words, tone: "plain" });
  return toSnapshot(p);
};
const lastWords = (s: SavePoint<PlaySnapshot>): string => s.data.log[s.data.log.length - 1]!.text;

// ---- the book ------------------------------------------------------------------------

test("the running game is one save, rewritten, newest, and never what 'Load last save' goes to", () => {
  const book = createSaveBook(device(null).saves);
  const p = game();
  book.add(p, "checkpoint", "start of the adventure");
  let id: string | null = null;
  for (const words of ["one", "two", "three"]) id = book.keep(later(p, words), id);
  assert.deepEqual(book.list().map((s) => s.kind), ["current", "checkpoint"]);
  assert.equal(book.list()[0].id, id);
  assert.equal(lastWords(book.list()[0] as SavePoint<PlaySnapshot>), "three");
  assert.equal(book.find("last")?.kind, "checkpoint");
  assert.match(saveLabel(book.list()[0]), /^Where you left off/);
});

test("'Load last save' after a fall goes to the rest the player had gone back to, not into the fight they had left for it", () => {
  const book = createSaveBook(device(null).saves);
  const p = game();
  book.add(p, "rest", "");
  book.keep(later(p, "a fight that goes badly"), null);
  const again = fromSnapshot(book.list().find((s) => s.kind === "rest")!.data)!;
  book.keep(later(again, "the fight, tried again"), "");
  assert.ok(book.list().some((s) => s.label === SET_ASIDE_LABEL), "the first try is kept");
  assert.equal(book.find("last")?.kind, "rest");
});

test("another game takes the running game's place: it is set aside, once per game, and a hero who is down is not", () => {
  const book = createSaveBook(device(null).saves);
  const first = game();
  book.keep(later(first, "the first game"), null);
  const second = game();
  const b1 = book.keep(later(second, "the second game"), null);
  let aside = book.list().filter((s) => s.kind === "manual") as SavePoint<PlaySnapshot>[];
  assert.deepEqual(aside.map(lastWords), ["the first game"]);
  assert.equal(aside[0].label, SET_ASIDE_LABEL);
  // Back to the first one and to the second again: still one of each, never a pile of the same game.
  const again = fromSnapshot(aside[0].data)!;
  book.keep(later(again, "the first game, played on"), null);
  assert.deepEqual((book.list().filter((s) => s.kind === "manual") as SavePoint<PlaySnapshot>[]).map(lastWords).sort(), ["the first game", "the second game"].sort());
  const s2 = fromSnapshot((book.list().find((s) => s.id === `manual-${b1}`) as SavePoint<PlaySnapshot>).data)!;
  book.keep(later(s2, "the second game, played on"), null);
  aside = book.list().filter((s) => s.kind === "manual") as SavePoint<PlaySnapshot>[];
  assert.deepEqual(aside.map(lastWords).sort(), ["the first game, played on", "the second game"].sort());
  // A hero who is down is no place to go back to.
  const lost = later(s2, "you fall");
  (lost.hero as { downed?: boolean }).downed = true;
  const list = setAside(book.list() as SavePoint<PlaySnapshot>[], { ...makeSavePoint("current", "", lost), id: "x" });
  assert.equal(list.some((s) => lastWords(s) === "you fall"), false);
});

/** The window's own keeping of the place, on a book of saves: `play` stands in for the scene on the board, `free` for a frame with the table free. */
function tableOn(storage: GameStorage) {
  const session = { play: null as PlayState | null, atStart: false, kept: null, saves: createSaveBook(storage.saves) };
  const tc = { session, st: () => session.play, busy: false, dmCtl: null, pendingTell: [], walkQueue: [], onArrive: null, host: { storage } } as unknown as TableCtx;
  installKeepPlace(tc);
  let frame = 0;
  const free = (): void => tc.keepPlace((frame += 10_000));
  return {
    book: session.saves,
    free,
    begin(p: PlayState): void {
      session.play = p;
      free();
    },
    says(words: string): void {
      session.play!.log.push({ text: words, tone: "plain" });
      tc.placeChanged();
      free();
    },
    /** What loadSave (flows/turns.ts) does with a save. */
    load(id: string): void {
      const save = session.saves.find(id)!;
      session.play = fromSnapshot(save.data)!;
      if (save.kind !== "current") session.play.log.push({ text: `Loaded: ${save.label}`, tone: "plain" });
      tc.placeLoaded(session.play, save);
      free();
    },
    play: () => session.play!,
  };
}
const words = (book: { list(): readonly SavePoint<PlaySnapshot>[] }): string => book.list().flatMap((s) => s.data.log.map((l) => l.text)).join(" | ");

test("looking through older saves one after the other does not cost the player the place they came from", async () => {
  const w = tableOn(device(null));
  w.begin(game());
  w.book.add(w.play(), "checkpoint", "start of the adventure");
  w.says("the first rat");
  w.book.add(w.play(), "rest", "");
  w.says("the long way down");
  const [rest, start] = ["rest", "checkpoint"].map((k) => w.book.list().find((s) => s.kind === k)!.id);
  w.load(rest);
  w.load(start);
  w.load(rest);
  assert.equal(lastWords(w.book.list()[0] as SavePoint<PlaySnapshot>), "the long way down", "nothing was done in them, so it is still the running game");
  // The first thing that happens in the loaded one sets it aside.
  w.says("another way");
  assert.deepEqual(w.book.list().map((s) => [s.kind, s.label]).slice(0, 2), [["current", ""], ["manual", SET_ASIDE_LABEL]]);
  assert.match(words(w.book), /the long way down/);
});

test("a rest, a new place or a new game straight after an older save was loaded does not count as a save of the place left", () => {
  for (const next of ["rest", "checkpoint", "manual"] as const) {
    const w = tableOn(device(null));
    w.begin(game());
    w.book.add(w.play(), "checkpoint", "start of the adventure");
    w.says("the first rat");
    w.says("the long way down");
    w.load(w.book.list().find((s) => s.kind === "checkpoint")!.id);
    w.book.add(w.play(), next, next === "manual" ? "before a new game" : "");
    if (next === "manual") w.begin(game());
    w.says("and on");
    assert.match(words(w.book), /the long way down/, next);
  }
});

test("a game just saved by New game is not set aside a second time", () => {
  const book = createSaveBook(device(null).saves);
  const p = game();
  book.keep(toSnapshot(p), null);
  book.add(p, "manual", "before a new game");
  book.keep(toSnapshot(game()), null);
  assert.deepEqual(book.list().filter((s) => s.kind === "manual").map((s) => s.label), ["before a new game"]);
});

test("two windows on one device: what the other one saved since is still there, and neither's game is lost", () => {
  const storage = device(null);
  const a = createSaveBook(storage.saves);
  const b = createSaveBook(storage.saves);
  const pa = game();
  const pb = game();
  a.add(pa, "rest", "");
  let ia = a.keep(later(pa, "window a"), null);
  b.add(pb, "manual", "from b");
  const ib = b.keep(later(pb, "window b"), null);
  ia = a.keep(later(pa, "window a, on"), ia);
  assert.notEqual(ia, ib);
  const all = kept(storage);
  assert.equal(all.filter((s) => s.kind === "rest").length, 1, "b's write kept a's rest save");
  assert.ok(all.some((s) => s.label === "from b"), "a's write kept b's save");
  assert.equal(lastWords(all[0]), "window a, on");
  assert.ok(all.some((s) => s.kind === "manual" && lastWords(s) === "window b"), "b's running game was set aside");
});

test("a save this build cannot open is not listed, and is not thrown away by the next one either", () => {
  const storage = device(null);
  const p = game();
  const other = toSnapshot(p) as unknown as Record<string, unknown>;
  other.adventureId = "an-adventure-that-has-gone";
  storage.saves.write(SYNCED_SAVES_SCOPE, serializeSaves([makeSavePoint("manual", "mine", other, new Date(Date.now() - 60_000), "manual-old")]));
  const book = createSaveBook(storage.saves);
  assert.equal(book.list().length, 0);
  book.add(p, "rest", "");
  assert.deepEqual(kept(storage).map((s) => s.id).includes("manual-old"), true);
  assert.equal(book.list().length, 1);
});

test("a device clock that went back does not put the newest save under older ones", () => {
  const storage = device(null);
  const p = game();
  storage.saves.write(SYNCED_SAVES_SCOPE, serializeSaves([makeSavePoint("rest", "", toSnapshot(p), new Date(Date.now() + 3_600_000), "rest-future")]));
  const book = createSaveBook(storage.saves);
  const id = book.keep(later(p, "now"), null);
  assert.equal(book.list()[0].id, id);
  assert.equal(parseSaves(storage.saves.read(SYNCED_SAVES_SCOPE))[0].id, id);
});

test("a very long game still fits in a save, the oldest lines of the Log going first", () => {
  const storage = device(null);
  const book = createSaveBook(storage.saves);
  const p = game();
  for (let i = 0; i < 4000; i++) p.log.push({ text: `line ${i} ${"x".repeat(80)}`, tone: "plain" });
  book.keep(later(p, "the last line"), null);
  const back = kept(storage);
  assert.equal(back.length, 1, "it reads back");
  assert.ok(new TextEncoder().encode(JSON.stringify(back[0].data)).length <= SAVE_MAX_BYTES);
  assert.equal(lastWords(back[0]), "the last line");
});

test("the suggested moves come back with the game, and so does an answer that was not played out", () => {
  const p = game();
  p.options = [
    { label: "Ask Tobin", say: "I ask Tobin about the noise." },
    { label: "Attack", say: "I strike.", act: "attack" },
  ];
  const snap = toSnapshot(p);
  assert.deepEqual(fromSnapshot(snap)?.options, p.options);
  assert.equal(pendingReplyOf(snap), null);
  const paid: PlaySnapshot = { ...snap, pendingReply: { ask: { kind: "freehand", text: "I listen." }, raw: '{"narration":"You hear rats."}' } };
  assert.equal(pendingReplyOf(paid)?.raw, '{"narration":"You hear rats."}');
  assert.equal("pendingReply" in (fromSnapshot(paid) as object), false, "it is the window's to play, not a part of the scene");
  // Older saves have no moves, and rubbish in their place does not stop a save from opening.
  assert.deepEqual(fromSnapshot({ ...snap, options: undefined })?.options, []);
  assert.deepEqual(fromSnapshot({ ...snap, options: [{ label: 3 }, null, "x"] })?.options, []);
});

test("a question that was cut off is told of once: the running game is written again without it, an older save is left as it is", () => {
  const p = game();
  const asked = askedSnapshot(p, { kind: "freehand", text: "I listen." }, []);
  assert.equal(cutOffIn(asked), true);
  assert.equal(cutOffIn(toSnapshot(fromSnapshot(asked)!)), false, "it is the save's, not a part of the scene");
  const w = tableOn(device(null));
  const running = w.book.keep(asked, null);
  w.load(running);
  assert.deepEqual(w.book.list().map((s) => [s.kind, cutOffIn(s.data), lastWords(s as SavePoint<PlaySnapshot>)]), [["current", false, ASK_CUT_OFF]]);
  assert.equal(fromSnapshot(w.book.list()[0].data)!.options[0]?.label, "Ask that again");
  // The same place, set aside when another game began: looking at it is not going on with it.
  w.book.keep(asked, w.book.list()[0].id);
  w.begin(game());
  w.load(w.book.list().find((s) => s.label === SET_ASIDE_LABEL)!.id);
  assert.deepEqual(w.book.list().map((s) => [s.kind, cutOffIn(s.data)]), [["current", false], ["manual", true]]);
});

test("any question that was cut off is offered again as it was asked: a look at a square, words said to a person there", () => {
  const p = game();
  const look: DmAsk = { kind: "examine", at: { x: 4, y: 3 }, what: "the barrel" };
  const talk: DmAsk = { kind: "freehand", text: "I greet them.", npc: { id: "tobin", name: "Tobin Hale" }, at: { x: 5, y: 3 }, what: "Tobin Hale" };
  for (const ask of [look, talk]) {
    const back = fromSnapshot(JSON.parse(JSON.stringify(askedSnapshot(p, ask, [{ label: "Wait", say: "I wait." }]))))!;
    assert.deepEqual(back.options.map((o) => o.label), ["Ask that again", "Wait"]);
    assert.deepEqual(back.options[0]!.ask, ask);
    // Asked again and cut off again: offered once.
    assert.deepEqual(askedSnapshot(p, ask, back.options).options!.map((o) => o.label), ["Ask that again", "Wait"]);
  }
  assert.match(ASK_CUT_OFF, /may still have been charged/);
  // A save from before the whole question was kept says only who it was to; and one that holds no question at all still opens.
  const old = { ...toSnapshot(p), options: [{ label: "Ask that again", say: "I greet them.", npc: { id: "tobin", name: "Tobin Hale" } }, { label: "Look", say: "I look.", ask: { kind: "examine", at: { x: -1, y: 3 }, what: "the wall" } }] };
  assert.deepEqual(fromSnapshot(old)!.options, [{ label: "Ask that again", say: "I greet them.", ask: { kind: "freehand", text: "I greet them.", npc: { id: "tobin", name: "Tobin Hale" } } }, { label: "Look", say: "I look." }]);
});

test("one running game is kept, and it does not push the other kinds out", () => {
  let list: SavePoint[] = [];
  for (let i = 0; i < 3; i++) list = addSave(list, makeSavePoint("current", "", { i }, new Date(1e12 + i), `current-${i}`));
  list = addSave(list, makeSavePoint("rest", "", {}, new Date(2e12), "rest-1"));
  assert.equal(SAVES_KEEP.current, 1);
  assert.deepEqual(list.map((s) => s.id), ["rest-1", "current-2"]);
});

// ---- the account ---------------------------------------------------------------------

test("the running game goes to the account as the one current row, with no row of its own", async () => {
  const world = account();
  const s = device(world.server);
  const book = createSaveBook(s.saves);
  const p = game();
  let id = book.keep(later(p, "one"), null);
  await s.flush();
  id = book.keep(later(p, "two"), id);
  await s.flush();
  assert.deepEqual([...world.rows.keys()], [CURRENT_KEY]);
  assert.equal((world.rows.get(CURRENT_KEY)!.payload as SavePoint).id, id);
  assert.equal(s.status().pending, 0);
  assert.equal(statusText(s.status()), "Saved to your account.");
  // Another device goes on from there.
  const other = device(world.server);
  await other.ready();
  assert.equal(lastWords(kept(other)[0]), "two");
  assert.equal(kept(other)[0].kind, "current");
});

test("a walk is not one call per step: the running game waits a moment and goes up once, and saveNow sends it at once", async () => {
  const world = account();
  const s = device(world.server, { autosaveMs: 40 });
  await s.ready();
  const book = createSaveBook(s.saves);
  const p = game();
  let id: string | null = null;
  for (let i = 0; i < 6; i++) id = book.keep(later(p, `step ${i}`), id);
  assert.equal(statusText(s.status()), "Saving...", "it is not in the account yet, and the line does not say it is");
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(world.puts, [CURRENT_KEY]);
  assert.equal((world.rows.get(CURRENT_KEY)!.payload as SavePoint).id, id);
  id = book.keep(later(p, "the last step"), id);
  s.saveNow!();
  await s.flush();
  assert.equal(world.puts.length, 2);
  s.dispose();
});

test("a rest save goes up at once, with a row of its own", async () => {
  const world = account();
  const s = device(world.server, { autosaveMs: 60_000 });
  const book = createSaveBook(s.saves);
  book.add(game(), "rest", "");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(world.rows.size, 2);
  s.dispose();
});

test("two devices: the one that plays on after the other saved keeps both games", async () => {
  const world = account();
  const phone = device(world.server);
  const desk = device(world.server);
  await phone.ready();
  await desk.ready();
  const onPhone = createSaveBook(phone.saves);
  const onDesk = createSaveBook(desk.saves);
  onPhone.keep(later(game(), "on the phone"), null);
  await phone.flush();
  // The desk has not looked since it opened, and starts another game, a moment later.
  await new Promise((r) => setTimeout(r, 5));
  onDesk.keep(later(game(), "on the desk"), null);
  await desk.flush();
  assert.equal(lastWords(world.rows.get(CURRENT_KEY)!.payload as SavePoint<PlaySnapshot>), "on the desk");
  assert.ok([...world.rows.values()].some((r) => r.key.startsWith("s:") && lastWords(r.payload as SavePoint<PlaySnapshot>) === "on the phone"), "the phone's game is a save of its own now");
  await phone.sync();
  assert.deepEqual(kept(phone).map(lastWords), ["on the desk", "on the phone"]);
});

test("two devices, one game: the newest wins and the other place is one save, not one for every turn", async () => {
  const world = account();
  const phone = device(world.server);
  const desk = device(world.server);
  await phone.ready();
  const p = game();
  let ip = createSaveBook(phone.saves).keep(later(p, "phone 0"), null);
  await phone.flush();
  await desk.ready();
  const q = fromSnapshot(kept(desk)[0].data)!;
  let iq: string = kept(desk)[0].id;
  for (let i = 1; i <= 4; i++) {
    ip = createSaveBook(phone.saves).keep(later(p, `phone ${i}`), ip);
    await phone.flush();
    iq = createSaveBook(desk.saves).keep(later(q, `desk ${i}`), iq);
    await desk.flush();
  }
  assert.equal(lastWords(world.rows.get(CURRENT_KEY)!.payload as SavePoint<PlaySnapshot>), "desk 4");
  const aside = [...world.rows.values()].filter((r) => r.key.startsWith("s:")).map((r) => lastWords(r.payload as SavePoint<PlaySnapshot>));
  assert.deepEqual(aside, ["phone 4"]);
});

test("two devices, one game: play without a connection is kept when the other device went on from an older turn and rested", async () => {
  const world = account();
  const store = memStore();
  const phone = device(world.server, { store });
  await phone.ready();
  const p = game();
  const id = createSaveBook(phone.saves).keep(later(p, "turn 5"), null);
  await phone.flush();
  world.down = true;
  createSaveBook(phone.saves).keep(later(p, "turn 30, on the train"), id);
  await phone.flush();
  phone.dispose();
  world.down = false;
  await new Promise((r) => setTimeout(r, 5));
  const desk = device(world.server);
  await desk.ready();
  const book = createSaveBook(desk.saves);
  const q = fromSnapshot(book.list()[0].data)!;
  const on = book.keep(later(q, "turn 6, at the desk"), book.list()[0].id);
  book.add(q, "rest", "");
  book.keep(later(q, "turn 7, at the desk"), on);
  await desk.flush();
  const back = device(world.server, { store });
  await back.ready();
  assert.equal(lastWords(kept(back)[0]), "turn 7, at the desk", "the newest is the running game");
  assert.ok(kept(back).some((s) => lastWords(s) === "turn 30, on the train"), kept(back).map(lastWords).join(" | "));
  assert.ok([...world.rows.values()].some((r) => JSON.stringify(r.payload).includes("turn 30, on the train")), "and it is in the account now");
});

test("two devices left open on two games and played in turns do not push a third game out", async () => {
  const world = account();
  const phone = device(world.server);
  const desk = device(world.server);
  await phone.ready();
  await desk.ready();
  const third = createSaveBook(desk.saves);
  third.keep(later(game(), "the third game, far in"), null);
  const pause = (): Promise<void> => new Promise((r) => setTimeout(r, 3));
  const [g, h] = [game(), game()];
  let [ig, ih]: [string | null, string | null] = [null, null];
  for (let i = 1; i <= 7; i++) {
    await pause();
    ig = createSaveBook(desk.saves).keep(later(g, `desk ${i}`), ig);
    await desk.flush();
    await pause();
    ih = createSaveBook(phone.saves).keep(later(h, `phone ${i}`), ih);
    await phone.flush();
  }
  await desk.sync();
  for (const [name, s] of [["desk", desk], ["phone", phone]] as const) {
    const has = kept(s).map(lastWords);
    assert.ok(has.includes("the third game, far in"), `${name}: ${has.join(" | ")}`);
    assert.ok(has.includes("desk 7") && has.includes("phone 7"), `${name}: ${has.join(" | ")}`);
  }
});

test("a device that goes on from what the other left does not set that aside", async () => {
  const world = account();
  const phone = device(world.server);
  createSaveBook(phone.saves).keep(later(game(), "left on the phone"), null);
  await phone.flush();
  const desk = device(world.server);
  await desk.ready();
  const book = createSaveBook(desk.saves);
  const p = fromSnapshot(book.list()[0].data)!;
  book.keep(later(p, "on the desk"), book.list()[0].id);
  await desk.flush();
  assert.deepEqual([...world.rows.keys()], [CURRENT_KEY]);
  await phone.sync();
  assert.deepEqual(kept(phone).map(lastWords), ["on the desk"]);
});

test("offline the line says where the game is, no call goes out for every step, and it goes up later", async () => {
  const world = account();
  const s = device(world.server, { retryMs: 60_000 });
  await s.ready();
  world.down = true;
  const book = createSaveBook(s.saves);
  const p = game();
  let id = book.keep(later(p, "one"), null);
  await s.flush();
  assert.equal(statusText(s.status()), MESSAGES.offline);
  const lines: string[] = [];
  s.onStatus((x) => lines.push(statusText(x)));
  id = book.keep(later(p, "two"), id);
  id = book.keep(later(p, "three"), id);
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(lines, [], "it stays with the reason, and waits for the retry");
  world.down = false;
  await s.sync();
  assert.equal((world.rows.get(CURRENT_KEY)!.payload as SavePoint).id, id);
  s.dispose();
});

test("the first turn after the connection is back goes up like any other, and is not called saved before it has", async () => {
  const world = account();
  const s = device(world.server, { retryMs: 60_000 });
  await s.ready();
  const book = createSaveBook(s.saves);
  const p = game();
  world.down = true;
  let id = book.keep(later(p, "one"), null);
  await s.flush();
  world.down = false;
  await s.sync(); // what the browser's "online" does
  id = book.keep(later(p, "two"), id);
  assert.equal(statusText(s.status()), "Saving...");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((world.rows.get(CURRENT_KEY)!.payload as SavePoint).id, id);
  assert.equal(statusText(s.status()), "Saved to your account.");
  s.dispose();
});

test("a running game the server once turned down is offered again once it has changed", async () => {
  const world = account();
  const put = world.server.put;
  let refuse = true;
  world.server.put = async (key, kind, label, payload) => {
    if (refuse && key === CURRENT_KEY) throw new LtSaveError("too_large", "too big");
    return put(key, kind, label, payload);
  };
  const s = device(world.server);
  const book = createSaveBook(s.saves);
  const p = game();
  const id = book.keep(later(p, "too big"), null);
  await s.flush();
  assert.equal(statusText(s.status()), MESSAGES.tooLarge);
  refuse = false;
  book.keep(later(p, "smaller"), id);
  await s.flush();
  assert.equal(statusText(s.status()), "Saved to your account.");
  assert.equal(lastWords(world.rows.get(CURRENT_KEY)!.payload as SavePoint<PlaySnapshot>), "smaller");
});

test("an answer lost on the way back is not taken for another device's game", async () => {
  const world = account();
  const s = device(world.server);
  await s.ready();
  const put = world.server.put;
  world.server.put = async (key, kind, label, payload) => {
    await put(key, kind, label, payload);
    throw new LtSaveError("unavailable", "the connection dropped after the server had it");
  };
  const book = createSaveBook(s.saves);
  const p = game();
  const id = book.keep(later(p, "one"), null);
  await s.flush();
  world.server.put = put;
  book.keep(later(p, "two"), id);
  await s.sync();
  assert.deepEqual(kept(s).map(lastWords), ["two"]);
  assert.equal(lastWords(world.rows.get(CURRENT_KEY)!.payload as SavePoint<PlaySnapshot>), "two");
});

// ---- what is deleted from the account --------------------------------------------------

/** A browser with room for small things only: the bookkeeping is kept, the saves are not. */
function fullStore(): KeyValueStore & { full: boolean } {
  const inner = memStore();
  const s = {
    full: false,
    getItem: inner.getItem,
    removeItem: inner.removeItem,
    setItem: (k: string, v: string) => {
      if (s.full && v.length > 2000) throw new Error("QuotaExceededError");
      inner.setItem(k, v);
    },
  };
  return s;
}

test("a device that ran out of room does not take the saves it could not keep out of the account on the next visit", async () => {
  const world = account();
  const store = fullStore();
  const first = device(world.server, { store });
  const book = createSaveBook(first.saves);
  const p = game();
  book.add(p, "rest", "");
  await first.flush();
  store.full = true;
  later(p, "the better part of the evening");
  book.add(p, "rest", "");
  book.keep(later(p, "and where it ended"), null);
  await first.flush();
  assert.equal(statusText(first.status()), MESSAGES.notKeptHere);
  const held = [...world.rows.keys()].filter((k) => k.startsWith("s:")).sort();
  assert.equal(held.length, 2);
  first.dispose();

  store.full = false;
  const second = device(world.server, { store });
  await second.ready();
  assert.deepEqual([...world.rows.keys()].filter((k) => k.startsWith("s:")).sort(), held, "nothing was deleted");
  assert.equal(lastWords(kept(second)[0]), "and where it ended");
  assert.equal(kept(second).filter((s) => s.kind === "rest").length, 2, "and the device has them again");
});

test("saves this build cannot read, or that the browser dropped, are not deleted from the account", async () => {
  for (const what of ["dropped", "unreadable"]) {
    const world = account();
    const store = memStore();
    const first = device(world.server, { store });
    createSaveBook(first.saves).add(game(), "rest", "");
    await first.flush();
    const rows = world.rows.size;
    const key = [...store.data.keys()].find((k) => k.includes(":saves:"))!;
    if (what === "dropped") store.data.delete(key);
    else store.data.set(key, JSON.stringify({ v: 1, text: "[{\"version\":99}]" }));
    const second = device(world.server, { store });
    await second.ready();
    assert.equal(world.rows.size, rows, what);
    assert.equal(kept(second).length, 1, what);
  }
});

test("a save the keep counts dropped is still taken out of the account", async () => {
  const world = account();
  const s = device(world.server);
  const book = createSaveBook(s.saves);
  const p = game();
  for (let i = 0; i < SAVES_KEEP.rest + 2; i++) {
    book.add(p, "rest", "");
    await s.flush();
  }
  assert.equal([...world.rows.keys()].filter((k) => k.startsWith("s:")).length, SAVES_KEEP.rest);
});
