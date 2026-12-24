/**
 * Bug hunt D8 L6, the first half: whose saves these are. ConjureOS tells an ordinary app only that somebody is signed in
 * (`{ signedIn: true }`, no address), so the account's own rows say whose saves this device holds. What it proves:
 *
 *  - a player who is only known to be signed in has their saves sent, pulled on another device, and Continue on;
 *  - another player on the same browser never sees them, never has them sent into their account, and the first one gets back
 *    what had not been sent when they return;
 *  - a device whose rows were all replaced by another device of the same account is still theirs;
 *  - on a browser ConjureOS cleared for another account, a game the account never got comes back from the app's own folder, where
 *    nobody else sees it, and it is written there seldom and taken away once the account has it;
 *  - signed out and "don't allow" are said in words that are true, and an unanswered question is not asked again on every save.
 *
 * Run: npx tsx --test test/livingtable-whose-saves.test.ts
 */
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { LtSaveError, ltSavePut, resetLtSavesMock, type LtSaveRow } from "../src/bridge/gamesApi";
import { makeSavePoint, parseSaves, serializeSaves, type SavePoint } from "../src/games/livingtable/session/savePoints";
import { adventureById, adventureHero, bindAdventures, unbindAdventures } from "../src/games/livingtable/table/adventureCatalog";
import { newAdventurePlay } from "../src/games/livingtable/table/adventureRun";
import { bindCatalog, unbindCatalog } from "../src/games/livingtable/table/catalog";
import { NOT_THIS_ACCOUNT, createGameHost, resetFailedResumes, type GameHost, type GameHostOptions } from "../src/games/livingtable/table/host/gameHost";
import {
  SIGNED_IN_ACCOUNT,
  SYNCED_SAVES_SCOPE,
  createGameStorage,
  statusText,
  MESSAGES,
  TABLE_KEYS,
  type GameFolder,
  type GameStorage,
  type KeyValueStore,
  type SaveServer,
} from "../src/games/livingtable/table/host/gameStorage";
import type { TableSession } from "../src/games/livingtable/table/mountTable";

function memStore(): KeyValueStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

/** The save server with an account per player: `as` says whose token the calls carry, as the real one reads it from the session. */
function accounts() {
  const all = new Map<string, Map<string, LtSaveRow>>();
  let clock = Date.parse("2026-12-01T00:00:00Z");
  const world = {
    as: "ann",
    down: false,
    calls: 0,
    refuse: null as LtSaveError | null,
    rows: (who: string) => all.get(who) ?? new Map<string, LtSaveRow>(),
    server: {} as SaveServer,
  };
  const mine = (): Map<string, LtSaveRow> => {
    world.calls += 1;
    if (world.refuse) throw world.refuse;
    if (world.down) throw new LtSaveError("unavailable", "Failed to fetch");
    if (!all.has(world.as)) all.set(world.as, new Map());
    return all.get(world.as)!;
  };
  world.server = {
    list: async () => ({ saves: [...mine().values()].map(({ payload, ...m }) => ({ ...m, bytes: JSON.stringify(payload).length })) }),
    get: async (key) => ({ save: mine().get(key) ?? null }),
    put: async (key, kind, label, payload) => {
      const updatedAt = new Date((clock += 1000)).toISOString();
      mine().set(key, { key, kind, label, updatedAt, payload: JSON.parse(JSON.stringify(payload)) });
      return { ok: true as const, updatedAt };
    },
    delete: async (key) => (mine().delete(key), { ok: true as const }),
  };
  return world;
}

const T0 = Date.parse("2026-12-01T12:00:00Z");
let n = 0;
const point = (kind: "rest" | "checkpoint" | "manual", minutes: number): SavePoint => makeSavePoint(kind, `label ${minutes}`, { minutes }, new Date(T0 + minutes * 60_000), `${kind}-${minutes}-${++n}`);
const text = (...list: SavePoint[]): string => serializeSaves(list);
const idsIn = (s: GameStorage): string[] => parseSaves(s.saves.read(SYNCED_SAVES_SCOPE)).map((p) => p.id);
const QUIET = { retryMs: 0, readyTimeoutMs: 0, autosaveMs: 0 } as const;

const hosts: GameHost[] = [];
function make(store: KeyValueStore, server: SaveServer, extra: Partial<GameHostOptions> = {}): GameHost {
  const g = createGameHost({
    art: { load: () => Promise.reject(new Error("offline")) },
    storage: { store, remote: server, ...QUIET },
    settings: { store },
    // What ConjureOS answers an ordinary app today: that somebody is signed in, and nothing about who.
    whoami: async () => ({ signedIn: true }),
    whoamiRetryMs: 0,
    whoamiLateMs: 0,
    reducedMotion: false,
    ...extra,
  });
  hosts.push(g);
  return g;
}
function saveRatCellar(g: GameHost, session: TableSession, label = "start of the adventure"): void {
  const offs = [bindCatalog(g.art), bindAdventures(g.host)];
  try {
    const rat = adventureById("rat-cellar")!;
    session.saves.add(newAdventurePlay(rat, adventureHero(rat, "knight" as never)), "checkpoint", label);
  } finally {
    for (const off of offs) off();
  }
}

beforeEach(() => {
  resetLtSavesMock();
  resetFailedResumes();
});
afterEach(() => {
  for (const g of hosts.splice(0)) g.dispose();
  unbindAdventures();
  unbindCatalog();
});

test("ConjureOS says only that somebody is signed in: the saves still go to the account, Continue is on, and another device has them", async () => {
  const world = accounts();
  const store = memStore();
  const a = make(store, world.server);
  const s1 = await a.open();
  assert.equal(a.ownerKnown(), true, "somebody is signed in: the account can be used");
  saveRatCellar(a, s1);
  await a.storage.flush();
  assert.equal(statusText(a.storage.status()), "Saved to your account.");
  assert.ok([...world.rows("ann").keys()].some((k) => k.startsWith("s:")), "the save is on the server");
  a.dispose();

  const again = await make(store, world.server).open();
  assert.equal(again.continueId, again.saves.list()[0]!.id, "the same device: Continue is on");

  const other = await make(memStore(), world.server).open();
  assert.equal(other.saves.list().length, 1, "another device pulled the save");
  assert.equal(other.continueId, other.saves.list()[0]!.id, "and Continue is on there");
});

test("somebody else on the same browser sees none of the first player's saves, sends none of them, and the first gets everything back", async () => {
  const world = accounts();
  const store = memStore();
  const storage = (): GameStorage => createGameStorage({ store, remote: world.server, account: () => SIGNED_IN_ACCOUNT, ...QUIET });
  const sent = point("manual", 1);
  const ann = storage();
  await ann.ready();
  ann.saves.write(SYNCED_SAVES_SCOPE, text(sent));
  await ann.flush();
  // The connection drops, and this one never leaves the device.
  world.down = true;
  const unsent = point("rest", 2);
  ann.saves.write(SYNCED_SAVES_SCOPE, text(unsent, sent));
  await ann.flush();
  world.down = false;

  world.as = "bob";
  const bob = storage();
  await bob.ready();
  assert.deepEqual(idsIn(bob), [], "bob sees nothing of ann's");
  const his = point("manual", 3);
  bob.saves.write(SYNCED_SAVES_SCOPE, text(his));
  await bob.flush();
  assert.ok(![...world.rows("bob").values()].some((r) => JSON.stringify(r.payload).includes(sent.id) || JSON.stringify(r.payload).includes(unsent.id)), "and nothing of ann's went into his account");

  world.as = "ann";
  const back = storage();
  await back.ready();
  assert.deepEqual(idsIn(back).sort(), [sent.id, unsent.id].sort(), "ann has hers again, the one that was never sent included");
  assert.ok([...world.rows("ann").values()].some((r) => JSON.stringify(r.payload).includes(unsent.id)), "and now it is in her account");
  assert.ok(![...world.rows("ann").values()].some((r) => JSON.stringify(r.payload).includes(his.id)), "with nothing of bob's");
});

test("a game on screen that turns out to be another account's ends there, and nothing it still does is saved into this account", async () => {
  const world = accounts();
  const store = memStore();
  const a = make(store, world.server);
  saveRatCellar(a, await a.open(), "ann's game");
  await a.storage.flush();
  a.dispose();
  world.as = "bob";
  world.down = true;
  const b = make(store, world.server);
  const session = await b.open();
  assert.ok(session.continueId, "without a connection the game can be gone on with: it is nearly always the player's own");
  // On the table: what Continue stands up.
  const book = session.saves;
  session.play = { ...(book.list()[0]!.data as object) } as never;
  session.atStart = false;
  const ended: TableSession[] = [];
  b.onEnded((next) => void ended.push(next));
  world.down = false;
  await b.storage.sync();
  assert.equal(ended.length, 1);
  const next = ended[0]!;
  assert.equal(next.atStart, true);
  assert.equal(next.play, null);
  assert.equal(next.notice, NOT_THIS_ACCOUNT);
  assert.equal(next.continueId, null);
  assert.deepEqual(next.saves.list(), []);
  // The old window is still in the middle of something: a rest, and an answer it keeps.
  const offs = [bindCatalog(b.art), bindAdventures(b.host)];
  session.saves.add(newAdventurePlay(adventureById("rat-cellar")!, adventureHero(adventureById("rat-cellar")!, "knight" as never)), "rest", "");
  session.saves.keep(book.list()[0]!.data, null);
  for (const off of offs) off();
  await b.storage.flush();
  assert.deepEqual([...world.rows("bob").keys()], ["owner"], "bob's account holds nothing of it");
  assert.deepEqual(idsIn(b.storage), []);
  // What comes later reaches the window's new session.
  saveRatCellar(b, next, "bob's own");
  assert.equal(next.saves.list().length, 1);
});

test("at the menu, another account's saves are gone from the list at once, even when the rest of the sync fails", async () => {
  const world = accounts();
  const store = memStore();
  const a = make(store, world.server);
  saveRatCellar(a, await a.open());
  await a.storage.flush();
  a.dispose();
  // Bob has a save of his own, and it cannot be fetched.
  const his = make(memStore(), { ...world.server });
  world.as = "bob";
  saveRatCellar(his, await his.open());
  await his.storage.flush();
  his.dispose();
  world.down = true;
  const b = make(store, { ...world.server, get: async () => Promise.reject(new LtSaveError("unavailable", "Failed to fetch")) });
  const session = await b.open();
  assert.equal(session.saves.list().length, 1);
  let ended = 0;
  b.onEnded(() => void (ended += 1));
  world.down = false;
  await b.storage.sync();
  assert.deepEqual(session.saves.list(), []);
  assert.equal(session.continueId, null);
  assert.equal(ended, 0, "no game was open, so none has ended");
});

test("nothing is sent before the account has been looked at: a device that starts offline sends nothing of somebody else's when the connection is back", async () => {
  const world = accounts();
  const store = memStore();
  const storage = (): GameStorage => createGameStorage({ store, remote: world.server, account: () => SIGNED_IN_ACCOUNT, ...QUIET });
  const ann = storage();
  await ann.ready();
  ann.saves.write(SYNCED_SAVES_SCOPE, text(point("manual", 1)));
  await ann.flush();
  world.as = "bob";
  world.down = true;
  const bob = storage();
  await bob.ready();
  world.down = false;
  await bob.flush(); // what a write or the retry timer does: a push alone
  assert.ok(![...world.rows("bob").keys()].some((k) => k.startsWith("s:") || k === "current"), `bob's account holds nothing of ann's (${[...world.rows("bob").keys()].join(", ")})`);
  assert.deepEqual(idsIn(bob), []);
});

test("a device whose saves were all replaced from another device of the same account is still theirs", async () => {
  const world = accounts();
  const first = memStore();
  const on = (store: KeyValueStore): GameStorage => createGameStorage({ store, remote: world.server, account: () => SIGNED_IN_ACCOUNT, ...QUIET });
  const a = on(first);
  await a.ready();
  a.saves.write(SYNCED_SAVES_SCOPE, text(point("checkpoint", 1)));
  await a.flush();
  // The other device plays on until the first one's checkpoint has fallen off the list.
  const b = on(memStore());
  await b.ready();
  b.saves.write(SYNCED_SAVES_SCOPE, text(point("checkpoint", 13), point("checkpoint", 12), point("checkpoint", 11)));
  await b.flush();
  // The first device was away from the network and has something of its own to send.
  const mine = point("rest", 5);
  const back = on(first);
  back.saves.write(SYNCED_SAVES_SCOPE, text(mine, ...parseSaves(back.saves.read(SYNCED_SAVES_SCOPE))));
  await back.sync();
  assert.ok(idsIn(back).includes(mine.id), "its own save is still here");
  assert.ok([...world.rows("ann").values()].some((r) => JSON.stringify(r.payload).includes(mine.id)), "and in the account");
});

test("saves kept by an earlier build under another way of naming the player are recognised by the rows they already have", async () => {
  const world = accounts();
  const store = memStore();
  const old = createGameStorage({ store, remote: world.server, account: () => "u1a2b3c", ...QUIET });
  await old.ready();
  const p = point("manual", 1);
  old.saves.write(SYNCED_SAVES_SCOPE, text(p));
  await old.flush();
  const now = createGameStorage({ store, remote: world.server, account: () => SIGNED_IN_ACCOUNT, ...QUIET });
  await now.ready();
  assert.deepEqual(idsIn(now), [p.id]);
});

test("saves that never left the device are not taken for another player's because an earlier build had put a name on it", async () => {
  const world = accounts();
  const store = memStore();
  // The published game was opened once with nothing in it while ConjureOS still said who was playing, and played later when it no longer did.
  store.setItem(TABLE_KEYS.sync, JSON.stringify({ v: 1, known: [], dropped: [], rejected: {}, migrated: true, owner: "u1a2b3c" }));
  const p = point("manual", 1);
  store.setItem(`${TABLE_KEYS.savesPrefix}${SYNCED_SAVES_SCOPE}`, JSON.stringify({ v: 1, text: text(p) }));
  const now = createGameStorage({ store, remote: world.server, account: () => SIGNED_IN_ACCOUNT, ...QUIET });
  await now.ready();
  assert.deepEqual(idsIn(now), [p.id]);
  assert.ok([...world.rows("ann").values()].some((r) => JSON.stringify(r.payload).includes(p.id)), "and they are in the account now");
});

test("saves made on this device before anybody signed in go to the account that signs in", async () => {
  const world = accounts();
  const store = memStore();
  const guest = createGameStorage({ store, remote: world.server, account: () => null, signedOut: () => true, ...QUIET });
  const p = point("manual", 1);
  guest.saves.write(SYNCED_SAVES_SCOPE, text(p));
  await guest.flush();
  assert.equal(world.calls, 0, "nothing is sent for nobody");
  assert.match(statusText(guest.status()), /on this device/i);
  assert.match(statusText(guest.status()), /sign in to ConjureOS/i);
  const signed = createGameStorage({ store, remote: world.server, account: () => SIGNED_IN_ACCOUNT, ...QUIET });
  await signed.ready();
  assert.deepEqual(idsIn(signed), [p.id]);
  assert.ok([...world.rows("ann").keys()].some((k) => k.startsWith("s:")));
});

test("signed out: a game made signed out can be continued, one that belongs to an account waits for the sign in", async () => {
  const world = accounts();
  const store = memStore();
  const out = make(store, world.server, { whoami: async () => ({ signedIn: false }), whoamiAttempts: 1 });
  saveRatCellar(out, await out.open());
  const again = await make(store, world.server, { whoami: async () => ({ signedIn: false }), whoamiAttempts: 1 }).open();
  assert.ok(again.continueId, "nobody's but this device's: Continue is on");
  // Signed in once: the saves are that account's now.
  const inn = make(store, world.server);
  await inn.open();
  const later = await make(store, world.server, { whoami: async () => ({ signedIn: false }), whoamiAttempts: 1 }).open();
  assert.equal(later.continueId, null, "an account's game is not continued by whoever opens it signed out");
});

test("a ConjureOS that cannot say who is playing: the game goes on where it was, on this device only", async () => {
  const world = accounts();
  const store = memStore();
  const page = globalThis as { __conjureos?: unknown };
  page.__conjureos = { auth: {} };
  try {
    const first = make(store, world.server, { whoami: undefined, whoamiAttempts: 1 });
    const session = await first.open();
    assert.equal(session.continueOff, null, "nothing saved yet is all there is to say");
    saveRatCellar(first, session);
    const again = await make(store, world.server, { whoami: undefined, whoamiAttempts: 1 }).open();
    assert.ok(again.continueId, "nobody is ever going to answer, so it is not waited for");
    assert.equal(world.calls, 0, "and nothing is sent to an account nobody named");
    // One that has it and does not answer is still waited for.
    page.__conjureos = { auth: { whoami: async () => null } };
    const waits = await make(store, world.server, { whoami: undefined, whoamiAttempts: 1 }).open();
    assert.deepEqual([waits.continueId, waits.continueOff], [null, "Waiting to hear who is playing"]);
  } finally {
    delete page.__conjureos;
  }
});

test("the account is asked for until it answers, not three times and never again", async () => {
  const world = accounts();
  let asked = 0;
  const g = make(memStore(), world.server, { whoamiAttempts: 1, whoamiLateMs: 2, whoami: async () => (++asked < 7 ? null : { signedIn: true }) });
  await g.open();
  const told = new Promise<boolean>((resolve) => {
    g.onOwner(() => resolve(true));
    setTimeout(() => resolve(false), 3000);
  });
  assert.equal(await told, true);
  assert.equal(g.ownerKnown(), true);
});

test("the menu is told when saves come in late, so Continue does not stay off", async () => {
  const world = accounts();
  const other = make(memStore(), world.server);
  saveRatCellar(other, await other.open());
  await other.storage.flush();
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const slow: SaveServer = { ...world.server, list: async () => (await gate, world.server.list()) };
  const store = memStore();
  const g = make(store, slow, { storage: { store, remote: slow, ...QUIET, readyTimeoutMs: 1 } });
  const session = await g.open();
  assert.equal(session.continueId, null);
  let told = 0;
  session.onSaves = () => void (told += 1);
  release();
  await g.storage.sync();
  assert.ok(session.continueId);
  assert.ok(told >= 1, "the open menu hears of it");
});

// ---- "don't allow", said in ConjureOS's words ------------------------------------------------------------------------------------------

const BLOCKED = 'You chose "Don\'t allow" for sending who you are to https://abcdefghij.supabase.co. To change that, open Settings, Apps, App permissions.';
const UNANSWERED = "Sending who you are to https://abcdefghij.supabase.co wasn't allowed: the question wasn't answered. It is asked again next time.";

test("a save call ConjureOS refused is told apart from an outage, and ConjureOS's reason comes through", async () => {
  const codeOf = async (code: string, message: string): Promise<LtSaveError> => {
    (globalThis as { __conjureos?: unknown }).__conjureos = { actions: { invoke: async () => Promise.reject(Object.assign(new Error(message), { code })) } };
    try {
      await ltSavePut("s:abc", "manual", "", {});
      throw new Error("went through");
    } catch (e) {
      assert.ok(e instanceof LtSaveError, String(e));
      return e;
    } finally {
      delete (globalThis as { __conjureos?: unknown }).__conjureos;
    }
  };
  const blocked = await codeOf("ACTION_BLOCKED", BLOCKED);
  assert.equal(blocked.code, "blocked");
  assert.equal(blocked.message, BLOCKED);
  assert.equal((await codeOf("PERMISSION_DENIED", UNANSWERED)).code, "unanswered");
  assert.equal((await codeOf("REQUIRES_AUTH", "Sign in first.")).code, "signed_out");
  assert.equal((await codeOf("REMOTE_ERROR", "Remote action failed (HTTP 503): busy")).code, "unavailable");
});

test("don't allow: the line says the saves are on this device only, why, and where to change it", async () => {
  const world = accounts();
  world.refuse = new LtSaveError("blocked", BLOCKED);
  const s = createGameStorage({ store: memStore(), remote: world.server, account: () => SIGNED_IN_ACCOUNT, ...QUIET });
  await s.ready();
  s.saves.write(SYNCED_SAVES_SCOPE, text(point("manual", 1)));
  await s.flush();
  const line = statusText(s.status());
  assert.match(line, /this device only, and is lost if another account opens the game here/i);
  assert.ok(line.endsWith('You chose "Don\'t allow" for sending who you are to the save server. To change that, open Settings, Apps, App permissions.'), line);
  assert.doesNotMatch(line, /could not reach/i);
  // Changed in Settings: the next sync goes through and the line follows.
  world.refuse = null;
  await s.sync();
  assert.equal(statusText(s.status()), "Saved to your account.");
});

test("without a connection a signed in player is told that, and is not asked to sign in", async () => {
  const world = accounts();
  let out = false;
  const s = createGameStorage({ store: memStore(), remote: world.server, account: () => SIGNED_IN_ACCOUNT, signedOut: () => out, ...QUIET, retryMs: 5 });
  await s.ready();
  // What ConjureOS answers when it could not renew the sign in: the same as when nobody is signed in.
  world.refuse = new LtSaveError("signed_out", "Sign in first.");
  s.saves.write(SYNCED_SAVES_SCOPE, text(point("manual", 1)));
  await s.flush();
  assert.equal(statusText(s.status()), MESSAGES.offline);
  assert.equal(s.status().state, "pending");
  out = true;
  await s.sync();
  assert.equal(statusText(s.status()), MESSAGES.signedOut, "it is said when ConjureOS said so");
  out = false;
  world.refuse = null;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(statusText(s.status()), "Saved to your account.", "and it goes up by itself afterwards");
  s.dispose();
});

test("a question nobody answered is not put up again on every save of the visit", async () => {
  const world = accounts();
  world.refuse = new LtSaveError("unanswered", UNANSWERED);
  const s = createGameStorage({ store: memStore(), remote: world.server, account: () => SIGNED_IN_ACCOUNT, ...QUIET, retryMs: 5 });
  await s.ready();
  const asked = world.calls;
  for (let i = 1; i <= 5; i++) {
    s.saves.write(SYNCED_SAVES_SCOPE, text(point("manual", i)));
    await s.flush();
  }
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(world.calls, asked, "no further call, so no further question");
  assert.match(statusText(s.status()), /this device only/i);
  assert.match(statusText(s.status()), /next time/i);
  s.dispose();
});

// ---- a browser cleared for another account ------------------------------------------------------------------------------------------------

/** The app's own folder, one per account, as ConjureOS gives it back after a sign in (what it had uploaded). `writes` is what each write said. */
function folders() {
  const files = new Map<string, string>();
  const world = {
    as: "ann",
    writes: [] as string[],
    full: false,
    has: (who: string) => files.has(who),
    folder: {
      read: async () => files.get(world.as) ?? Promise.reject(new Error("no such file")),
      write: async (text: string) => {
        if (world.full) throw new Error("quota");
        files.set(world.as, text);
        world.writes.push(text);
      },
      remove: async () => void files.delete(world.as),
    } satisfies GameFolder,
  };
  return world;
}
const settle = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));
const running = (minutes: number, gameId = "g1"): SavePoint =>
  makeSavePoint("current", "", { gameId, log: [{ text: `turn ${minutes}` }] }, new Date(T0 + minutes * 60_000), `current-${minutes}-${gameId}`);

test("a game kept off the account comes back after another account used this browser, and that one never sees it", async () => {
  const world = accounts();
  const files = folders();
  world.refuse = new LtSaveError("blocked", BLOCKED);
  const store = memStore();
  const open = (): GameStorage => createGameStorage({ store, remote: world.server, folder: files.folder, account: () => SIGNED_IN_ACCOUNT, ...QUIET });
  const ann = open();
  await ann.ready();
  const [here, kept] = [running(3), point("manual", 1)];
  ann.saves.write(SYNCED_SAVES_SCOPE, text(here, kept));
  await ann.flush();
  await settle();
  assert.match(statusText(ann.status()), /on this device and in your ConjureOS files, not to your account/);
  ann.dispose();

  // ConjureOS clears the browser's copy, and the folder is the other account's.
  store.data.clear();
  files.as = world.as = "bob";
  const bob = open();
  await bob.ready();
  assert.deepEqual(idsIn(bob), []);
  bob.saves.write(SYNCED_SAVES_SCOPE, text(running(5, "bobs")));
  await bob.flush();
  await settle();
  bob.dispose();

  store.data.clear();
  files.as = world.as = "ann";
  const back = open();
  await back.ready();
  assert.deepEqual(idsIn(back), [here.id, kept.id], "Continue and the saves are there");

  // Allowed after all: it goes to the account, the right one, and the copy goes away.
  world.refuse = null;
  await back.sync();
  await settle();
  assert.deepEqual([...world.rows("ann").keys()].filter((k) => k !== "owner").length, 2);
  assert.equal(world.rows("bob").size, 0);
  assert.equal(files.has("ann"), false, "nothing is left to bring back an old place");
  assert.equal(files.has("bob"), true);
  back.dispose();
});

test("the copy holds only what the account has not got, and is written once a minute at most", async () => {
  const world = accounts();
  const files = folders();
  const s = createGameStorage({ store: memStore(), remote: world.server, folder: files.folder, account: () => SIGNED_IN_ACCOUNT, ...QUIET, copyMs: 60 });
  await s.ready();
  const old = point("manual", 1);
  s.saves.write(SYNCED_SAVES_SCOPE, text(running(2), old));
  await s.flush();
  await settle();
  assert.equal(files.writes.length, 0, "a game the account has is not copied");

  world.down = true;
  for (let i = 3; i < 13; i++) {
    s.saves.write(SYNCED_SAVES_SCOPE, text(running(i), old));
    await s.flush();
    await settle(1);
  }
  assert.equal(files.writes.length, 1);
  const first = JSON.parse(files.writes[0]!) as { saves: SavePoint[] };
  assert.deepEqual(first.saves.map((x) => x.id), ["current-3-g1"], "the save the account has is not sent about again");
  // Leaving does not wait for the minute, and a copy that would say the same again is not written.
  s.saveNow!(true);
  await settle();
  assert.equal(files.writes.length, 2);
  await s.flush();
  await settle(120);
  assert.equal(files.writes.length, 2);
  s.dispose();
});

test("another device's copy is taken in, not written over", async () => {
  const world = accounts();
  const files = folders();
  world.refuse = new LtSaveError("blocked", BLOCKED);
  const open = (): GameStorage => createGameStorage({ store: memStore(), remote: world.server, folder: files.folder, account: () => SIGNED_IN_ACCOUNT, ...QUIET, copyMs: 0 });
  const laptop = open();
  await laptop.ready();
  const desk = open();
  await desk.ready();
  const [a, b] = [point("manual", 1), point("manual", 2)];
  laptop.saves.write(SYNCED_SAVES_SCOPE, text(a));
  await laptop.flush();
  await settle();
  desk.saves.write(SYNCED_SAVES_SCOPE, text(b));
  await desk.flush();
  await settle();
  assert.deepEqual(idsIn(desk), [b.id, a.id]);
  assert.deepEqual((JSON.parse(files.writes.at(-1)!) as { saves: SavePoint[] }).saves.map((x) => x.id), [b.id, a.id]);
  laptop.dispose();
  desk.dispose();
});

test("a game that turns out to be somebody else's does not come back into this account by way of the copy", async () => {
  const world = accounts();
  const files = folders();
  const store = memStore();
  const open = (): GameStorage => createGameStorage({ store, remote: world.server, folder: files.folder, account: () => SIGNED_IN_ACCOUNT, ...QUIET, copyMs: 0 });
  const ann = open();
  await ann.ready();
  ann.saves.write(SYNCED_SAVES_SCOPE, text(running(1, "anns"), point("manual", 1)));
  await ann.flush();
  ann.dispose();

  // Bob signs in on the same browser with no connection, and goes on with the game he finds.
  files.as = world.as = "bob";
  world.down = true;
  const bob = open();
  await bob.ready();
  bob.saves.write(SYNCED_SAVES_SCOPE, text(running(2, "anns"), point("manual", 1)));
  await bob.flush();
  await settle();
  assert.equal(files.has("bob"), true);

  // The connection is back: hers is put aside, and what he saves next is only his.
  world.down = false;
  await bob.sync();
  const his = point("manual", 9);
  bob.saves.write(SYNCED_SAVES_SCOPE, text(his));
  await bob.flush();
  world.down = true;
  bob.saves.write(SYNCED_SAVES_SCOPE, text(running(10, "bobs"), his));
  await bob.flush();
  await settle();
  assert.ok(idsIn(bob).every((id) => !id.includes("anns")), idsIn(bob).join(", "));
  bob.dispose();
  store.data.clear();
  world.down = false;
  const again = open();
  await again.ready();
  await again.flush();
  assert.ok(idsIn(again).every((id) => !id.includes("anns")), idsIn(again).join(", "));
});

test("where no copy can be kept, the line says how long the game stays", async () => {
  const world = accounts();
  const files = folders();
  files.full = true;
  world.refuse = new LtSaveError("blocked", BLOCKED);
  const s = createGameStorage({ store: memStore(), remote: world.server, folder: files.folder, account: () => SIGNED_IN_ACCOUNT, ...QUIET });
  await s.ready();
  s.saves.write(SYNCED_SAVES_SCOPE, text(point("manual", 1)));
  await s.flush();
  await settle();
  assert.match(statusText(s.status()), /this device only, and is lost if another account opens the game here/);
  // Without a connection ConjureOS cannot upload the copy either, so nothing is promised.
  world.refuse = null;
  world.down = true;
  await s.sync();
  assert.match(statusText(s.status()), /goes to your account when the connection is back\. Until then, it is lost if another account opens the game here\./);
  s.dispose();
});

// ---- words that are true -------------------------------------------------------------------------------------------------------------

test("nothing is called saved before there is something to save, and a full device is said in plain words", async () => {
  const world = accounts();
  const empty = createGameStorage({ store: memStore(), remote: world.server, account: () => SIGNED_IN_ACCOUNT, ...QUIET });
  await empty.ready();
  assert.doesNotMatch(statusText(empty.status()), /^Saved/, statusText(empty.status()));
  const local = createGameStorage({ store: memStore(), remote: null, ...QUIET });
  await local.ready();
  assert.doesNotMatch(statusText(local.status()), /^Saved/, statusText(local.status()));

  const RAW = "Failed to execute 'setItem' on 'Storage': Setting the value of 'livingtable:x' exceeded the quota.";
  const full: KeyValueStore = { getItem: () => null, setItem: () => { throw new Error(RAW); } };
  const alone = createGameStorage({ store: full, remote: null, ...QUIET });
  alone.saves.write(SYNCED_SAVES_SCOPE, text(point("manual", 1)));
  assert.doesNotMatch(statusText(alone.status()), /setItem|quota/i);
  assert.match(statusText(alone.status()), /lost when you close/i, "nothing keeps it: say so");
  const held = createGameStorage({ store: full, remote: world.server, account: () => SIGNED_IN_ACCOUNT, ...QUIET });
  await held.ready();
  held.saves.write(SYNCED_SAVES_SCOPE, text(point("manual", 1)));
  await held.flush();
  assert.match(statusText(held.status()), /^Saved to your account\./, "the account has it");
  assert.match(statusText(held.status()), /this device/i);
  assert.doesNotMatch(statusText(held.status()), /lost/i);
});
