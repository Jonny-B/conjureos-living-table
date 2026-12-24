/**
 * The game's side of the table window's storage (TableHost.storage): quick saves and
 * the adventures the player has had the DM write. They live on the server (games-db,
 * through bridge/gamesApi.ts ltSave*) so a run resumes on any device, and the browser's
 * localStorage is only an offline cache and the place older saves are migrated from.
 *
 * The window's interface is synchronous (read, write), and stays that way. The server
 * sits behind it:
 *
 *   write(scope, text)   the cache takes the text at once, then a background push sends
 *                        what changed. The window never waits and nothing here throws.
 *   read(scope)          the cache. `ready()` is what fills it from the server, so the
 *                        host that builds the window awaits `storage.ready()` first
 *                        (it times out when offline and the game plays from the cache).
 *
 * What the server holds, one row per key (kinds and limits are the games-db contract):
 *
 *   s:<save id>   one row per save point, kind rest | checkpoint | manual, payload the SavePoint
 *   current       the newest save of all, kind "current": while a game runs that is the running game itself, which has no row of its own
 *   ai:<hash>     one row per written adventure, kind ai-adventure, payload { text }
 *   owner         a random tag in the label, made by the first device that saved: how a device knows this is the account its copy came from
 *
 * Only the "saves" scope (SAVES_SCOPE in snapshot.ts) and the written adventures go to
 * the server. Any other scope stays in the cache alone.
 *
 * Nothing is ever lost quietly. A save lands in the cache before any network call. A
 * refusal or an outage keeps it there, retries when it can (the next write, `sync()`,
 * a timer, the browser coming back online) and says so through `status()` and
 * `lastError()`. The sync bookkeeping (what the server is believed to hold, rows the
 * server refused, the one-time migration of older local saves) is one more envelope in
 * the cache, TABLE_KEYS.sync.
 *
 * Reconciling is union, never overwrite: a save only on the server is pulled in, a save
 * only here is pushed up (that is also the migration of saves made before this change:
 * the first sync uploads them, and after that they count as held), and the per-kind
 * keep counts (savePoints.ts SAVES_KEEP) trim the union newest first. There is one
 * running game: when two devices each played on, the newer stays it and the other is
 * set aside as a save. A server row this build cannot read (another save version) is left alone, never deleted.
 *
 * The browser's copy goes when another account opens the game here (ConjureOS clears an app's browser storage then). So a game the
 * account has not got is copied to the app's own ConjureOS folder too (GameFolder), and read back from there on a browser that holds
 * nothing. That folder belongs to the account, but a sign out empties it here: what comes back is what ConjureOS had uploaded, so the
 * copy saves a game after "Don't allow" and not one whose player signs out without a connection. The line under the game says which.
 *
 * Local keys, all the table's own (the manifest cache keeps `livingtable:manifest:v3:*`
 * and the bench keeps `livingtable-bench-*`, which this never reads):
 *
 *   livingtable:table:v1:saves:<scope>     one entry per save scope
 *   livingtable:table:v1:ai-adventures     the written adventures
 *   livingtable:table:v1:sync              the sync bookkeeping
 *   livingtable:table:v1:settings          (gameSettings.ts)
 *
 * Every value is a small JSON envelope with a version field, `{ "v": 1, ... }`. A value
 * with another version, or one that is not an envelope at all, reads as "nothing there"
 * and is left alone (a newer build's data is not clobbered by reading it).
 */
import {
  LtSaveError,
  isBackendAvailable,
  ltSaveDelete,
  ltSaveGet,
  ltSaveList,
  ltSavePut,
  type LtSaveKind,
  type LtSaveMeta,
  type LtSaveRow,
} from "../../../../bridge/gamesApi";
import { gameIdOf, parseSaves, serializeSaves, setAside, type SavePoint } from "../../session/savePoints";
import type { TableStorage } from "../host";

/** The version of every envelope this module writes. Bump it when an envelope's shape changes. */
export const STORAGE_VERSION = 1;

/** The keys, in one place so a test or a reset can name them. */
export const TABLE_KEYS = {
  savesPrefix: "livingtable:table:v1:saves:",
  aiAdventures: "livingtable:table:v1:ai-adventures",
  settings: "livingtable:table:v1:settings",
  sync: "livingtable:table:v1:sync",
  /** What a different player's cache is moved to when another player signs in on this browser. */
  backupPrefix: "livingtable:table:v1:backup:",
} as const;

/** The scope the table keeps its book of saves under (the same text as snapshot.ts SAVES_SCOPE; a test holds them together). */
export const SYNCED_SAVES_SCOPE = "saves";
/** The server row holding the newest save point, so a run resumes on any device. */
export const CURRENT_KEY = "current";
/** The server row that names the account: a random tag in its label. ConjureOS does not tell an app who is signed in, so the account says it itself. */
export const OWNER_KEY = "owner";
/** What every such tag starts with. */
const OWNER_TAG = "t";
/** What `GameStorageOptions.account` gives when somebody is signed in and nothing says who: the account's own rows then decide whose saves this device holds. */
export const SIGNED_IN_ACCOUNT = "signed-in";
export const SAVE_KEY_PREFIX = "s:";
export const AI_KEY_PREFIX = "ai:";

/** The part of localStorage the table uses. */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

/** The browser's localStorage, or null when there is none or touching it throws (some privacy modes). */
export function browserStore(): KeyValueStore | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Read a versioned envelope: the parsed object when it is one at this version, else null. Never throws. */
export function readEnvelope(store: KeyValueStore | null, key: string): Record<string, unknown> | null {
  try {
    const raw = store?.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const env = parsed as Record<string, unknown>;
    return env.v === STORAGE_VERSION ? env : null;
  } catch {
    return null;
  }
}

/** Write a versioned envelope. Returns an error message when it did not go in (blocked, full, no storage), else null. */
export function writeEnvelope(store: KeyValueStore | null, key: string, body: Record<string, unknown>): string | null {
  if (!store) return "This browser is not keeping data for the game.";
  try {
    store.setItem(key, JSON.stringify({ v: STORAGE_VERSION, ...body }));
    return null;
  } catch (e) {
    return e instanceof Error && e.message ? e.message : "The browser would not keep the data.";
  }
}

// ---- the app's folder -------------------------------------------------------

/** The one file the storage keeps in the app's own ConjureOS folder. `read` rejects when there is none. */
export interface GameFolder {
  read(): Promise<string>;
  write(text: string): Promise<void>;
  remove(): Promise<void>;
}

/** Its name sorts before the app's own files: ConjureOS brings a folder back in that order after a sign in, so the copy is there before the game can be opened. */
const COPY_FILE = "game-copy.json";
/** How often the copy is written while a game goes on: each one is an upload of every save the account has not got. */
const COPY_EVERY_MS = 60_000;

/** The app's folder through ConjureOS (a name with no path is a file in it), or null outside ConjureOS. */
function appFolder(): GameFolder | null {
  const vfs = (globalThis as { __vfs?: { read?(p: string): Promise<string>; write?(p: string, t: string): Promise<unknown>; rm?(p: string): Promise<unknown> } }).__vfs;
  if (typeof vfs?.read !== "function" || typeof vfs.write !== "function" || typeof vfs.rm !== "function") return null;
  return {
    read: () => vfs.read!(COPY_FILE),
    write: async (text) => void (await vfs.write!(COPY_FILE, text)),
    remove: async () => void (await vfs.rm!(COPY_FILE)),
  };
}

// ---- the server -------------------------------------------------------------

/** The four save calls the storage makes. The default is bridge/gamesApi.ts; a test passes its own (a counter, an outage). */
export interface SaveServer {
  list(): Promise<{ saves: LtSaveMeta[] }>;
  get(key: string): Promise<{ save: LtSaveRow | null }>;
  put(key: string, kind: LtSaveKind, label: string, payload: unknown): Promise<{ ok: true; updatedAt: string }>;
  delete(key: string): Promise<{ ok: true }>;
}

/** games-db's save calls, as a SaveServer. Outside ConjureOS they land in gamesApi's in-memory mock. */
export const gamesSaveServer: SaveServer = { list: ltSaveList, get: ltSaveGet, put: ltSavePut, delete: ltSaveDelete };

// ---- status -----------------------------------------------------------------

/**
 * Where the player's saves stand:
 *   local-only  no server to talk to (not inside ConjureOS): saved on this device only
 *   syncing     a push or pull is running
 *   synced      the server holds everything
 *   pending     the server could not be reached; everything is on this device and will be sent when it can
 *   error       something is refused (too big, the account is full) or the device itself would not keep a save
 */
export type SyncState = "local-only" | "syncing" | "synced" | "pending" | "error";

export interface StorageStatus {
  state: SyncState;
  /** What to tell the player, or null when there is nothing to say. */
  message: string | null;
  /** Rows still to send to the server (puts and deletes). */
  pending: number;
  /** When a sync last finished with nothing left to send, or null. */
  lastSyncedAt: string | null;
  /** True while there is no save at all, here or on the way: nothing may be called saved then. */
  empty: boolean;
}

export interface SyncResult {
  ok: boolean;
  /** Rows pulled in from the server. */
  pulled: number;
  /** Rows sent up (puts). */
  pushed: number;
  /** Rows removed from the server. */
  deleted: number;
  pending: number;
  message: string | null;
  /** `ready()` only: it gave up waiting. The sync carries on in the background and `onChange` fires if it brings anything in. */
  timedOut?: boolean;
}

/** One short line for the window's save status. */
export function statusText(s: StorageStatus): string {
  if (s.message) return s.message;
  switch (s.state) {
    case "local-only":
      return s.empty ? "Your game saves on this device as you play." : "Saved on this device.";
    case "syncing":
      return "Saving...";
    case "pending":
      return "Saved on this device. It will go to your account when the connection is back.";
    case "error":
      return "Some saves are only on this device.";
    default:
      return s.empty ? "Your game saves to your account as you play." : "Saved to your account.";
  }
}

export const MESSAGES = {
  offline: "Could not reach the save server. Your game saves on this device and goes to your account when the connection is back. Until then, it is lost if another account opens the game here.",
  tooLarge: "A save or adventure is too big for the save server, so it stays on this device only.",
  tooMany: "Your account is holding as many saves as it can, so the newest ones are only on this device for now.",
  badKey: "The save server turned down a save, so it stays on this device only.",
  /** Saves are kept on this device only until the game knows who is playing, so one player's saves never go into another's account. */
  ownerUnknown: "Your game saves on this device. Saving to your account starts once the game knows who is playing.",
  signedOut: "Your game saves on this device. Sign in to ConjureOS to keep it in your account too.",
  /** The device's own storage is full or turned off, and nothing else has the game. */
  notKept: "This device is not keeping your game (its storage is full or turned off), so it is lost when you close it.",
  /** The same, with everything in the account. */
  notKeptHere: "Saved to your account. This device is not keeping a copy (its storage is full or turned off).",
} as const;

/** ConjureOS would not let the save calls go: its own reason (which says where to change it, and names the server by its address), after what that means for the game. */
export const deviceOnlyMessage = (reason: string, copied: boolean): string =>
  `${copied ? "Your game saves on this device and in your ConjureOS files, not to your account." : "Your game saves on this device only, and is lost if another account opens the game here."} ${reason.replace(/https?:\/\/\S*[^\s.,;:!?)]/g, "the save server")}`;

/** Why the server turned a save down, in plain words, by the reason code the server gave. */
const REFUSAL_REASONS: Record<string, string> = {
  unavailable: "the server kept failing on it",
  wrong_app: "saving to your account is not available for this game yet",
  unknown_action: "saving to your account is not available right now",
  bad_label: "the save's name was not accepted",
  bad_payload: "the save's contents were not accepted",
  bad_game: "the game name was not accepted",
  rejected: "the request was not accepted",
};

/** The line for a save the server refused for good (not too large, not a bad key: those have their own). It stays on the device. */
export function refusedMessage(code: string): string {
  return `The server refused this save: ${REFUSAL_REASONS[code] ?? "the request was not accepted"}. It stays on this device.`;
}

/** The reasons a server turns a row down for good: it is kept on the device and not sent again. */
const PERMANENT_CODES: ReadonlySet<string> = new Set(["too_large", "bad_key", "bad_kind", "bad_label", "bad_payload", "bad_game", "wrong_app", "unknown_action", "rejected"]);
/**
 * The refusals that say something about the deployment, not about the row (the save service not switched on, this app not allowed yet).
 * They are remembered for this visit only, so the next visit tries again once it has been fixed.
 */
const PER_VISIT_CODES: ReadonlySet<string> = new Set(["wrong_app", "unknown_action", "bad_game", "rejected", "unavailable"]);
/** How many syncs in a row may fail as unavailable on one key, while the server answers the rest, before that key counts as refused. */
const UNAVAILABLE_LIMIT = 3;
/** How many unavailable failures in a row, with no success between, mean the server is out of reach and the push stops. */
const OUTAGE_STREAK = 3;

/**
 * The line when ConjureOS itself did not let a call go (the person said no, did not answer, or is signed out), else null. ConjureOS also says
 * "signed out" when it could not renew the sign in without a connection: `signedOut` is whether it said nobody is signed in, and without that
 * the call failed like any other that did not get through.
 */
function hostRefusal(e: unknown, signedOut: boolean, copied: boolean): string | null {
  if (!(e instanceof LtSaveError)) return null;
  if (e.code === "signed_out") return signedOut ? MESSAGES.signedOut : MESSAGES.offline;
  return e.code === "blocked" || e.code === "unanswered" ? deviceOnlyMessage(e.message, copied) : null;
}

/** The one line for what the server refused: the most telling reason among them. */
function rejectionMessage(codes: string[]): string {
  if (codes.includes("too_large")) return MESSAGES.tooLarge;
  const other = codes.find((c) => c !== "bad_key" && c !== "bad_kind");
  if (other !== undefined) return refusedMessage(other);
  return MESSAGES.badKey;
}

// ---- options and the object -------------------------------------------------

export interface GameStorageOptions {
  /** Where to keep things. Default: the browser's localStorage (resolved on each use, so it can appear late). */
  store?: KeyValueStore | null;
  /** Told every time a write fails, here or on the server (and not on success). */
  onError?: (message: string) => void;
  /**
   * The server. Default: games-db when the app runs inside ConjureOS, none otherwise (npm run dev and the bench keep
   * saves on the device only). Pass null for none, or a SaveServer. Resolved on each use.
   */
  remote?: SaveServer | null;
  /** The app's own ConjureOS folder. Default: window.__vfs when there is one. Pass null for none. Resolved on each use. */
  folder?: GameFolder | null;
  /** How often at most the copy in that folder is written. Default a minute. */
  copyMs?: number;
  /** How long `ready()` waits for the server before it lets the game start from the cache. Default 4000. */
  readyTimeoutMs?: number;
  /**
   * How long the running game (the save of kind "current", rewritten after every turn) waits before it goes to the server, so a walk is one
   * call and not one per step. Default 5000; 0 sends it at once. Every other save goes at once.
   */
  autosaveMs?: number;
  /** How long after a failed push to try again. Default 30000; 0 turns the timer off (the next write, sync() or coming back online still retry). */
  retryMs?: number;
  /**
   * Who is signed in, or null when that is not known yet. When it is given and the cache belongs to someone else, that cache is
   * moved aside (TABLE_KEYS.backupPrefix) and this player starts with the server's saves, so one browser never uploads another
   * player's saves into this account. When this option is given and there is a server, an answer of nothing means the owner is
   * unknown and sync is local-only (see GameStorage.waitingForOwner) until it answers and the host calls ownerKnown(). Leave the
   * option out for a storage that has no notion of an owner. SIGNED_IN_ACCOUNT says somebody is signed in without saying who.
   */
  account?: () => string | null | undefined;
  /** True when ConjureOS said nobody is signed in (not merely that it has not answered): the status then says to sign in. */
  signedOut?: () => boolean;
}

export interface GameStorage extends TableStorage {
  /** The message of the most recent failure (the device would not keep a write, or the server refused or was out of reach), or null when the last write and the last sync went through. */
  lastError(): string | null;
  /**
   * Fill the cache from the server and send up whatever is only here (the migration of older local saves on the first run).
   * Await it before building the window so the book of saves reads the merged list. Runs once; later calls give the same answer.
   * Never rejects.
   */
  ready(): Promise<SyncResult>;
  /** Pull and push again now (a "sync now", or after coming back online). Never rejects. */
  sync(): Promise<SyncResult>;
  /**
   * True while a server exists but the game does not know who is playing (GameStorageOptions.account gives nothing). Everything stays
   * on this device in that time: nothing is pulled, nothing is pushed, and the cache is not taken as the signed-in player's. A host
   * should not resume into the newest save on its own while this is true.
   */
  waitingForOwner(): boolean;
  /** Whether what this device holds is known to belong to an account (it was sent to one, or came from one). */
  ownedCache(): boolean;
  /**
   * The host calls this once `account()` can answer (it asked who is signed in again and got an answer). It runs a full sync, which
   * checks whose cache this is first. While the owner is still unknown it does nothing and says so. Never rejects.
   */
  ownerKnown(): Promise<SyncResult>;
  /** Send what changed since the last push, no pull. Writes call this themselves; it is here so a caller can wait for it. Never rejects. */
  flush(): Promise<SyncResult>;
  status(): StorageStatus;
  /** Called whenever the status changes. Returns the unsubscribe. */
  onStatus(cb: (s: StorageStatus) => void): () => void;
  /** Called after a pull changed the cache (a save or adventure that came from another device). Returns the unsubscribe. */
  onChange(cb: () => void): () => void;
  /**
   * Called when this device's copy turned out to be another account's and was put aside, before anything of this account's is read: a game that
   * is open is of that copy, and must not be written again. Returns the unsubscribe.
   */
  onPutAside(cb: () => void): () => void;
  /** Stop the retry timer and the online listener. Safe to call twice. */
  dispose(): void;
}

interface SyncEnv {
  /** The rows (s: and ai:) the server is believed to hold. */
  known: Set<string>;
  /**
   * The rows this device took out of its own list (trimmed by the keep counts) and has still to take out of the account. Only these are ever
   * deleted: a row that is merely not here (the browser dropped the saves, had no room for them, or this build cannot read them) is fetched.
   */
  dropped: Set<string>;
  /** The id of the save point the "current" row holds, when that was saved, and its time on the server. */
  currentId: string | null;
  currentAt: string | null;
  currentStamp: string | null;
  /** The id last offered for the "current" row: when the answer was lost on the way, the row the server then has is this device's own. */
  offeredId: string | null;
  /** Rows the server refused for good (too big, bad key), by key, with the reason code. They stay local and are not sent again. */
  rejected: Record<string, string>;
  /** True once a sync has gone through once: the older local saves have been offered to the server. */
  migrated: boolean;
  lastSyncedAt: string | null;
  owner: string | null;
  /** The start of the name on every copy this browser writes to the app's folder, null when it has written none. */
  copyBy: string | null;
  /** The name on the copy in the app's folder whose saves were brought in here: another device wrote it, or this browser before it was cleared. */
  copyTaken: string | null;
}

const emptyEnv = (): SyncEnv => ({ known: new Set(), dropped: new Set(), currentId: null, currentAt: null, currentStamp: null, offeredId: null, rejected: {}, migrated: false, lastSyncedAt: null, owner: null, copyBy: null, copyTaken: null });
const randomTag = (): string => `${OWNER_TAG}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

/** A fast 53-bit string hash (cyrb53), base 36. Names a written adventure's row from its text. */
export function hashText(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** The server key of a save point: `s:` and its id with anything outside a-z, 0-9, _ and - made an underscore, within the 80-character limit. */
export function saveRowKey(id: string): string {
  return SAVE_KEY_PREFIX + id.toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 80 - SAVE_KEY_PREFIX.length);
}

/** The server key of a written adventure. */
export function aiRowKey(text: string): string {
  return `${AI_KEY_PREFIX}${hashText(text)}-${text.length.toString(36)}`;
}

/** A written adventure's label: its first heading or first line, within the label limit. */
function aiLabel(text: string): string {
  const line = text.split("\n").find((l) => l.trim().length > 0) ?? "";
  return line.replace(/^#+\s*/, "").trim().slice(0, 120);
}

const newestFirst = (a: SavePoint, b: SavePoint): number => Date.parse(b.savedAt) - Date.parse(a.savedAt);

function errorCode(e: unknown): string {
  return e instanceof LtSaveError ? e.code : "unavailable";
}

interface EventHost {
  addEventListener?: (type: string, cb: () => void) => void;
  removeEventListener?: (type: string, cb: () => void) => void;
}

interface Desired {
  saves: SavePoint[];
  ai: string[];
}

export function createGameStorage(opts: GameStorageOptions = {}): GameStorage {
  const store = (): KeyValueStore | null => (opts.store !== undefined ? opts.store : browserStore());
  const server = (): SaveServer | null => {
    if (opts.remote !== undefined) return opts.remote;
    return isBackendAvailable() ? gamesSaveServer : null;
  };

  // The cache: every text written or pulled is also held here, so a blocked or full localStorage does not lose it for this visit.
  const mem = new Map<string, string>();
  const unsaved = new Set<string>(); // the keys whose last localStorage write failed: the memory copy is the newer one
  const statusListeners = new Set<(s: StorageStatus) => void>();
  const changeListeners = new Set<() => void>();
  const asideListeners = new Set<() => void>();
  let localFailure: string | null = null;
  let serverFailure: string | null = null;
  let envMem: SyncEnv | null = null;
  let state: SyncState = "local-only";
  let message: string | null = null;
  let disposed = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let autosaveTimer: ReturnType<typeof setTimeout> | null = null; // the running game's next send
  let onlineHooked = false;
  let readyPromise: Promise<SyncResult> | null = null;
  let queuedPush: Promise<SyncResult> | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  let unanswered: string | null = null; // set for the rest of the visit when ConjureOS asked about the save server and got no answer
  let refusal: string | null = null; // ConjureOS's reason, while the line under the game is the one that gives it
  let copyFailed = false; // the app's folder did not take the last copy
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  let copyAt = -Infinity; // when the last copy was written
  let copyText: string | null = null; // and what it said, so the same one is not written again
  let copyChain: Promise<unknown> = Promise.resolve();
  let looked: boolean | null = null; // whether the copy in the app's folder has been looked for on this browser
  const unavailableCount = new Map<string, number>(); // per key, the syncs in a row that failed as unavailable (this visit only)

  const fail = (msg: string): void => {
    opts.onError?.(msg);
  };

  // ---- the local cache

  const readLocal = (key: string, field: string): unknown => {
    if (unsaved.has(key) && mem.has(key)) return mem.get(key);
    const env = readEnvelope(store(), key);
    if (env && env[field] !== undefined) return env[field];
    return mem.get(key) ?? null;
  };

  /** Keep a local value. Returns the error message when localStorage would not take it (the memory copy still holds). */
  const writeLocal = (key: string, field: string, value: unknown): string | null => {
    mem.set(key, value as never);
    const err = writeEnvelope(store(), key, { [field]: value });
    if (err) unsaved.add(key);
    else unsaved.delete(key);
    return err;
  };

  /** Record how the last local write went. What the browser said goes no further: the player reads what it means for the game. */
  const noteLocal = (err: string | null): void => {
    localFailure = err ? MESSAGES.notKept : null;
    if (localFailure) fail(localFailure);
  };

  const savesKey = TABLE_KEYS.savesPrefix + SYNCED_SAVES_SCOPE;
  const savesText = (): string | null => {
    const t = readLocal(savesKey, "text");
    return typeof t === "string" ? t : null;
  };
  const aiTexts = (): string[] => {
    const t = readLocal(TABLE_KEYS.aiAdventures, "texts");
    return Array.isArray(t) ? t.filter((x): x is string => typeof x === "string") : [];
  };
  const desired = (): Desired => ({ saves: parseSaves(savesText()), ai: aiTexts() });

  // ---- the bookkeeping

  const loadEnv = (): SyncEnv => {
    if (envMem) return envMem;
    const raw = readEnvelope(store(), TABLE_KEYS.sync);
    const env = emptyEnv();
    if (raw) {
      if (Array.isArray(raw.known)) for (const k of raw.known) if (typeof k === "string") env.known.add(k);
      if (Array.isArray(raw.dropped)) for (const k of raw.dropped) if (typeof k === "string") env.dropped.add(k);
      if (typeof raw.currentId === "string") env.currentId = raw.currentId;
      if (typeof raw.currentAt === "string") env.currentAt = raw.currentAt;
      if (typeof raw.currentStamp === "string") env.currentStamp = raw.currentStamp;
      if (typeof raw.offeredId === "string") env.offeredId = raw.offeredId;
      if (typeof raw.rejected === "object" && raw.rejected !== null && !Array.isArray(raw.rejected)) {
        // Refusals that speak of the deployment, not the row, are not carried to the next visit (it may be fixed by then).
        for (const [k, v] of Object.entries(raw.rejected)) if (typeof v === "string" && !PER_VISIT_CODES.has(v)) env.rejected[k] = v;
      }
      env.migrated = raw.migrated === true;
      if (typeof raw.lastSyncedAt === "string") env.lastSyncedAt = raw.lastSyncedAt;
      if (typeof raw.owner === "string") env.owner = raw.owner;
      if (typeof raw.copyBy === "string") env.copyBy = raw.copyBy;
      if (typeof raw.copyTaken === "string") env.copyTaken = raw.copyTaken;
    }
    envMem = env;
    return env;
  };
  const saveEnv = (): void => {
    const env = loadEnv();
    // A failure here costs nothing but a repeat put (puts are idempotent); the saves themselves are reported when they fail.
    writeEnvelope(store(), TABLE_KEYS.sync, {
      known: [...env.known],
      dropped: [...env.dropped],
      currentId: env.currentId,
      currentAt: env.currentAt,
      currentStamp: env.currentStamp,
      offeredId: env.offeredId,
      rejected: env.rejected,
      migrated: env.migrated,
      lastSyncedAt: env.lastSyncedAt,
      owner: env.owner,
      copyBy: env.copyBy,
      copyTaken: env.copyTaken,
    });
  };

  /** Whether the game knows who is playing. A storage given no `account` option has no notion of an owner, so it always does. */
  const ownerIsKnown = (): boolean => {
    if (opts.account === undefined) return true;
    const who = opts.account();
    return typeof who === "string" && who.length > 0;
  };
  /** A server exists but the cache owner cannot be told apart from the signed-in player: stay on this device. */
  const awaitingOwner = (): boolean => server() !== null && !ownerIsKnown();

  const backupKey = (owner: string): string => TABLE_KEYS.backupPrefix + owner.replace(/[^A-Za-z0-9_-]/g, "_");
  const unionSaves = (a: string | null, b: string | null): string =>
    serializeSaves([...new Map([...parseSaves(a), ...parseSaves(b)].map((s) => [s.id, s] as const)).values()].sort(newestFirst));

  /** This device's copy is not this player's: put it aside under its owner's name and start clean, so it is never uploaded into this account. */
  const putAside = (): void => {
    const saves = savesText();
    const texts = aiTexts();
    const key = backupKey(loadEnv().owner ?? "unknown");
    // Out of the way first, so the room it took is there for the copy put aside.
    for (const k of [savesKey, TABLE_KEYS.aiAdventures]) {
      mem.delete(k);
      unsaved.delete(k);
      try {
        store()?.removeItem?.(k);
      } catch {
        // Nothing to do: the next write replaces it.
      }
    }
    if (saves !== null || texts.length > 0) {
      const before = readEnvelope(store(), key);
      const had = Array.isArray(before?.texts) ? before.texts.filter((t): t is string => typeof t === "string") : [];
      const keep = typeof before?.saves === "string" ? unionSaves(before.saves, saves) : saves;
      writeEnvelope(store(), key, { saves: keep, texts: [...new Set([...had, ...texts])] });
    }
    // The copy in the app's folder holds the same saves: it stays known by name, so they are not brought in again from there.
    const { copyBy, copyTaken } = loadEnv();
    envMem = { ...emptyEnv(), copyBy, copyTaken };
    tell(asideListeners);
  };

  /** What was put aside for this owner earlier comes back into the copy, so a save that never reached the account is not left behind. */
  const bringBack = (owner: string): boolean => {
    const key = backupKey(owner);
    const kept = readEnvelope(store(), key);
    if (!kept) return false;
    const saves = typeof kept.saves === "string" ? kept.saves : null;
    const texts = Array.isArray(kept.texts) ? kept.texts.filter((t): t is string => typeof t === "string") : [];
    const failed = [saves !== null ? writeLocal(savesKey, "text", unionSaves(savesText(), saves)) : null, texts.length > 0 ? writeLocal(TABLE_KEYS.aiAdventures, "texts", [...new Set([...aiTexts(), ...texts])]) : null];
    if (failed.some((e) => e !== null)) return true; // not kept here: leave the other copy where it is
    try {
      store()?.removeItem?.(key);
    } catch {
      // It is merged already; a second merge changes nothing.
    }
    return true;
  };

  /** Another player signed in on this browser, and the host can name them. */
  const checkOwner = (): void => {
    const who = opts.account?.();
    if (typeof who !== "string" || who.length === 0 || who === SIGNED_IN_ACCOUNT) return;
    const owner = loadEnv().owner;
    if (owner === who) return;
    if (owner !== null) {
      putAside();
      bringBack(who);
    }
    loadEnv().owner = who;
    saveEnv();
  };

  /** Somebody is signed in and nothing says who: until the account's rows have been looked at in this visit, nothing may be sent. */
  let accountSeen = false;
  const mustLook = (): boolean => opts.account?.() === SIGNED_IN_ACCOUNT && !accountSeen;

  /**
   * Whose saves this device holds, from the rows the signed-in account lists. They are this account's when both carry its tag, when it
   * still has a row this device sent or read, or when they were never anybody's (made before a sign in). Anything else is another
   * player's and is put aside. Runs before anything is sent. Returns whether the copy changed.
   */
  const checkAccount = async (remote: SaveServer, meta: ReadonlyMap<string, LtSaveMeta>): Promise<boolean> => {
    if (opts.account?.() !== SIGNED_IN_ACCOUNT) return false;
    const tag = meta.get(OWNER_KEY)?.label || null;
    const env = loadEnv();
    const holds = [...env.known].some((k) => meta.has(k)) || (env.currentStamp !== null && meta.get(CURRENT_KEY)?.updatedAt === env.currentStamp);
    const mine = holds || !ownedCache() || (tag !== null && env.owner === tag);
    let changed = false;
    if (!mine) {
      changed = savesText() !== null || aiTexts().length > 0;
      putAside();
    }
    if (tag !== null && loadEnv().owner !== tag) changed = bringBack(tag) || changed;
    let owner = tag;
    if (owner === null) {
      owner = randomTag();
      try {
        await remote.put(OWNER_KEY, "current", owner, { v: 1 });
      } catch (e) {
        // A full account keeps working without one (the rows still tell); an outage stops here, before anything of this device's is sent.
        if (errorCode(e) === "unavailable") throw e;
        owner = null;
      }
    }
    loadEnv().owner = owner;
    accountSeen = true;
    saveEnv();
    return changed;
  };

  const ownedCache = (): boolean => {
    const env = loadEnv();
    // Only a name the account gave itself (OWNER_KEY) says whose this is. The one an earlier build wrote, from the player's address, was
    // written before anything was sent: it cannot be matched with any account today, and what never left this device is not another's.
    return env.owner?.startsWith(OWNER_TAG) === true || env.known.size > 0 || env.currentId !== null;
  };

  /** The running game has no row of its own: it is what the "current" row is for. */
  const ownRow = (s: SavePoint): boolean => s.kind !== "current";

  /** Whether the "current" row was turned down for what it held, and the newest save is another one now: then it is offered again. */
  const currentParked = (env: SyncEnv, newest: SavePoint): boolean => {
    const code = env.rejected[CURRENT_KEY];
    return code !== undefined && (env.offeredId === newest.id || (code !== "unavailable" && PER_VISIT_CODES.has(code)));
  };

  /** What still has to go to the server, by key, from the cache and the bookkeeping alone. */
  const outstanding = (): { puts: string[]; deletes: string[]; current: boolean; auto: boolean } => {
    const env = loadEnv();
    const d = desired();
    const want = new Set<string>();
    const puts: string[] = [];
    for (const s of d.saves.filter(ownRow)) {
      const k = saveRowKey(s.id);
      want.add(k);
      if (!env.known.has(k) && !(k in env.rejected)) puts.push(k);
    }
    for (const t of d.ai) {
      const k = aiRowKey(t);
      want.add(k);
      if (!env.known.has(k) && !(k in env.rejected)) puts.push(k);
    }
    const deletes = [...env.dropped].filter((k) => env.known.has(k) && !want.has(k));
    const newest = d.saves[0];
    const current = newest !== undefined && env.currentId !== newest.id && !currentParked(env, newest);
    return { puts, deletes, current, auto: current && newest.kind === "current" };
  };

  /** The keys of everything here that has a row of its own. */
  const rowKeys = (d: Desired): Set<string> => new Set([...d.saves.filter(ownRow).map((s) => saveRowKey(s.id)), ...d.ai.map(aiRowKey)]);
  /** Remember what a write took out of the list (what was here before and is not now). */
  const noteDropped = (before: ReadonlySet<string>): void => {
    const env = loadEnv();
    const now = rowKeys(desired());
    for (const k of before) if (!now.has(k)) env.dropped.add(k);
    for (const k of now) env.dropped.delete(k);
  };

  const pendingCount = (): number => {
    const o = outstanding();
    return o.puts.length + o.deletes.length + (o.current ? 1 : 0);
  };

  // ---- the copy in the app's folder

  const folder = (): GameFolder | null => (opts.folder !== undefined ? opts.folder : appFolder());
  const readCopy = async (): Promise<Record<string, unknown> | null> => {
    try {
      const raw: unknown = JSON.parse((await folder()?.read()) ?? "null");
      return typeof raw === "object" && raw !== null && (raw as { v?: unknown }).v === STORAGE_VERSION ? (raw as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };

  /** Whether everything in the copy of this name is here already: this browser wrote it, or took it in. */
  const copyIsHere = (by: string): boolean => {
    const env = loadEnv();
    return (env.copyBy !== null && by.startsWith(`${env.copyBy}.`)) || by === env.copyTaken;
  };

  /** Bring what another device's copy holds into this device's saves. Returns whether anything came. */
  const takeCopy = async (): Promise<boolean> => {
    const copy = await readCopy();
    if (!copy || typeof copy.by !== "string" || copyIsHere(copy.by)) return false;
    const d = desired();
    const came = parseSaves(JSON.stringify(copy.saves ?? null)).filter((s) => !d.saves.some((x) => x.id === s.id));
    const texts = (Array.isArray(copy.texts) ? copy.texts : []).filter((t): t is string => typeof t === "string" && !d.ai.includes(t));
    if (came.length > 0) noteLocal(writeLocal(savesKey, "text", serializeSaves(parseSaves(serializeSaves(withRunning(d.saves, came, loadEnv()).sort(newestFirst))))));
    if (texts.length > 0) noteLocal(writeLocal(TABLE_KEYS.aiAdventures, "texts", [...d.ai, ...texts]));
    loadEnv().copyTaken = copy.by;
    saveEnv();
    return came.length > 0 || texts.length > 0;
  };

  const writeCopy = async (): Promise<void> => {
    // Never over what another device left there.
    if (await takeCopy()) notifyChange();
    const env = loadEnv();
    const d = desired();
    const saves = d.saves.filter((s) => (ownRow(s) ? !env.known.has(saveRowKey(s.id)) : s.id !== env.currentId));
    const texts = d.ai.filter((t) => !env.known.has(aiRowKey(t)));
    if (saves.length === 0 && texts.length === 0) return;
    const text = JSON.stringify({ saves, texts });
    if (text === copyText) return;
    if (env.copyBy === null) {
      env.copyBy = randomTag();
      saveEnv();
    }
    copyAt = Date.now();
    try {
      await folder()?.write(JSON.stringify({ v: STORAGE_VERSION, by: `${env.copyBy}.${copyAt.toString(36)}`, saves, texts }));
      copyText = text;
      copyFailed = false;
    } catch {
      copyFailed = true;
      if (refusal === null) return;
      serverFailure = deviceOnlyMessage(refusal, false);
      if (unanswered !== null) unanswered = serverFailure;
      publish("error", localFailure ?? serverFailure);
    }
  };

  /** Something here is not in the account: copy it, once the last copy is old enough. */
  const keepCopy = (): void => {
    if (disposed || copyTimer !== null || folder() === null) return;
    copyTimer = setTimeout(copyNow, Math.max(0, copyAt + (opts.copyMs ?? COPY_EVERY_MS) - Date.now()));
    (copyTimer as { unref?: () => void }).unref?.();
  };
  /** Write the copy that waits for its time. */
  const copyNow = (): void => {
    if (copyTimer === null) return;
    clearTimeout(copyTimer);
    copyTimer = null;
    copyChain = copyChain.then(writeCopy);
  };

  /** The account has everything: a copy with nothing more in it goes. */
  const dropCopy = (): void => {
    if (copyTimer !== null) clearTimeout(copyTimer);
    copyTimer = null;
    const left = (): boolean => loadEnv().copyBy !== null || loadEnv().copyTaken !== null;
    if (!left()) return;
    copyChain = copyChain.then(async () => {
      if (!left()) return;
      const by = (await readCopy())?.by;
      try {
        if (typeof by === "string" && copyIsHere(by)) await folder()?.remove();
      } catch {
        return; // still there: the next sync tries again
      }
      copyText = null;
      loadEnv().copyBy = null;
      loadEnv().copyTaken = null;
      saveEnv();
    });
  };

  // ---- status

  const snapshotStatus = (): StorageStatus => {
    const d = desired();
    return { state, message, pending: server() && !awaitingOwner() ? pendingCount() : 0, lastSyncedAt: loadEnv().lastSyncedAt, empty: d.saves.length === 0 && d.ai.length === 0 };
  };
  const publish = (next: SyncState, text: string | null): void => {
    if (next === "syncing" && state === "syncing") return;
    state = next;
    message = text;
    const s = snapshotStatus();
    for (const cb of [...statusListeners]) {
      try {
        cb(s);
      } catch {
        // A listener's fault is not the storage's.
      }
    }
  };
  const idleStatus = (): void => {
    if (!server()) publish(localFailure ? "error" : "local-only", localFailure);
    else if (awaitingOwner()) publish(localFailure ? "error" : "local-only", localFailure ?? unownedMessage());
    else if (localFailure) publish("error", localFailure);
    else publish("synced", null);
  };
  const saidSignedOut = (): boolean => opts.signedOut?.() === true;
  const unownedMessage = (): string => (saidSignedOut() ? MESSAGES.signedOut : MESSAGES.ownerUnknown);

  const tell = (listeners: ReadonlySet<() => void>): void => {
    for (const cb of [...listeners]) {
      try {
        cb();
      } catch {
        // As above.
      }
    }
  };
  const notifyChange = (): void => tell(changeListeners);

  // ---- the sync itself

  const scheduleRetry = (): void => {
    if (disposed) return;
    const ms = opts.retryMs ?? 30_000;
    if (ms > 0 && retryTimer === null) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void requestFlush();
      }, ms);
      (retryTimer as { unref?: () => void }).unref?.();
    }
    const target = globalThis as unknown as EventHost;
    if (!onlineHooked && typeof target.addEventListener === "function") {
      onlineHooked = true;
      target.addEventListener("online", onOnline);
    }
  };
  const onOnline = (): void => {
    void sync();
  };

  /**
   * What is here and what came, with one running game among it. The server's takes the place of this device's when this device's had been
   * sent (it was gone on from elsewhere). When it had not, both were played: the newer one stays the running game and the other is set aside.
   */
  const withRunning = (here: readonly SavePoint[], incoming: readonly SavePoint[], env: SyncEnv): SavePoint[] => {
    const mine = here.find((s) => !ownRow(s));
    const theirs = incoming.find((s) => !ownRow(s));
    const others = incoming.filter((s) => s !== theirs);
    if (!mine || !theirs) return [...here, ...incoming];
    const newer = Date.parse(theirs.savedAt) > Date.parse(mine.savedAt);
    // This device's own, from a put whose answer never came (or that it could not keep): one game, so the newer of the two.
    if (theirs.id === env.offeredId) return newer ? [...here.filter((s) => s !== mine), theirs, ...others] : [...here, ...others];
    if (mine.id === env.currentId) return [...(gameIdOf(mine) === gameIdOf(theirs) ? here.filter((s) => s !== mine) : setAside([...here, ...others], mine)), theirs, ...others];
    const [keep, drop] = newer ? [theirs, mine] : [mine, theirs];
    return [...setAside([...here, ...others], drop).filter((s) => s !== keep), keep];
  };

  /** Pull the server's rows into the cache. Throws on any server failure (nothing is applied until every row has been read). */
  const pull = async (remote: SaveServer, result: SyncResult): Promise<void> => {
    const listed = await remote.list();
    if (!listed || !Array.isArray(listed.saves)) throw new LtSaveError("unavailable", "The save server sent back something unreadable.");
    const meta = new Map(listed.saves.map((m) => [m.key, m] as const));
    // Whose copy this is comes first: what is not this account's is out of the way before anything is compared or sent.
    if (await checkAccount(remote, meta)) notifyChange(); // at once: the rest of the pull can still fail
    let changed = false;
    const env = loadEnv();
    // What to fetch is decided from the cache as it is now; the merge below re-reads it after the last await.
    const early = desired();
    const earlySaveKeys = new Set(early.saves.filter(ownRow).map((s) => saveRowKey(s.id)));
    const earlyAiKeys = new Set(early.ai.map(aiRowKey));
    const fetchKeys: string[] = [];
    for (const k of meta.keys()) {
      if (env.dropped.has(k)) continue;
      if (k.startsWith(SAVE_KEY_PREFIX) && !earlySaveKeys.has(k)) fetchKeys.push(k);
      else if (k.startsWith(AI_KEY_PREFIX) && !earlyAiKeys.has(k)) fetchKeys.push(k);
    }
    const cur = meta.get(CURRENT_KEY);
    // It is read when it changed, and when it holds something newer than anything here (this device could not keep what it sent).
    const behind = env.currentAt !== null && !early.saves.some((s) => Date.parse(s.savedAt) >= Date.parse(env.currentAt as string));
    const fetchCurrent = cur !== undefined && (cur.updatedAt !== env.currentStamp || behind);
    const rows = await Promise.all([...fetchKeys, ...(fetchCurrent ? [CURRENT_KEY] : [])].map(async (k) => [k, (await remote.get(k)).save] as const));

    // No await from here to the end: a save written while the gets were in flight is in the cache now, and the merge is made against it
    // (a snapshot taken before the awaits would overwrite that save, and it would never be pushed).
    const d = desired();
    const localSaveKeys = new Set(d.saves.filter(ownRow).map((s) => saveRowKey(s.id)));
    const localAiKeys = new Set(d.ai.map(aiRowKey));

    // Saves: the union of what is here and what came, trimmed per kind, newest first.
    const fetchedSaveKeys = new Map<string, SavePoint>();
    let currentPoint: SavePoint | null = null;
    const aiNew: { text: string; stamp: string; key: string }[] = [];
    for (const [k, row] of rows) {
      if (!row) continue;
      if (k.startsWith(AI_KEY_PREFIX)) {
        const text = (row.payload as { text?: unknown } | null)?.text;
        if (typeof text === "string" && text.length > 0) aiNew.push({ text, stamp: row.updatedAt, key: k });
        continue;
      }
      // A row this build cannot read (another save version) comes back as nothing here and is left on the server untouched.
      const point = parseSaves(JSON.stringify([row.payload]))[0];
      if (!point) continue;
      if (k === CURRENT_KEY) currentPoint = point;
      else fetchedSaveKeys.set(k, point);
    }
    const fetched = new Set<string>();
    const incoming = [...fetchedSaveKeys.values()];
    if (currentPoint && !d.saves.some((s) => s.id === (currentPoint as SavePoint).id) && !incoming.some((s) => s.id === (currentPoint as SavePoint).id)) incoming.push(currentPoint);
    if (incoming.length > 0) {
      const merged = parseSaves(serializeSaves(withRunning(d.saves, incoming, env).sort(newestFirst)));
      const sameList = merged.length === d.saves.length && merged.every((x, i) => x.id === d.saves[i]?.id);
      if (!sameList) {
        noteLocal(writeLocal(savesKey, "text", serializeSaves(merged)));
        changed = true;
        result.pulled += merged.filter((x) => !d.saves.some((y) => y.id === x.id)).length;
      }
    }
    for (const k of fetchedSaveKeys.keys()) fetched.add(k);
    if (currentPoint) {
      delete env.rejected[CURRENT_KEY];
      env.currentId = (currentPoint as SavePoint).id;
      env.currentAt = (currentPoint as SavePoint).savedAt;
      env.currentStamp = cur?.updatedAt ?? null;
    }

    // Adventures: the ones only the server has come after the local ones, oldest first.
    if (aiNew.length > 0) {
      aiNew.sort((a, b) => a.stamp.localeCompare(b.stamp));
      const have = new Set(d.ai);
      const add = aiNew.filter((a) => !have.has(a.text));
      if (add.length > 0) {
        noteLocal(writeLocal(TABLE_KEYS.aiAdventures, "texts", [...d.ai, ...add.map((a) => a.text)]));
        changed = true;
        result.pulled += add.length;
      }
      for (const a of aiNew) fetched.add(a.key);
    }

    // What this device believes the server holds is now what the server lists, among the keys this device has a claim on (held before,
    // held here, or just read). A key the server lost (removed elsewhere) drops out, so a copy kept here is sent up again.
    const next = new Set<string>();
    // What came and did not make the keep counts is dropped here like anything else that does not.
    noteDropped(new Set([...localSaveKeys, ...fetchedSaveKeys.keys()]));
    for (const k of meta.keys()) {
      if (!k.startsWith(SAVE_KEY_PREFIX) && !k.startsWith(AI_KEY_PREFIX)) continue;
      if (env.known.has(k) || localSaveKeys.has(k) || localAiKeys.has(k) || fetched.has(k)) next.add(k);
    }
    env.known = next;
    for (const k of env.dropped) if (!next.has(k)) env.dropped.delete(k);
    if (!meta.has(CURRENT_KEY) && env.currentId !== null) {
      env.currentId = null;
      env.currentAt = null;
      env.currentStamp = null;
    }
    saveEnv();
    if (changed) notifyChange();
  };

  /** Send what changed: removals first (so a full account has room), then new rows oldest first, the "current" copy last. */
  const push = async (remote: SaveServer, result: SyncResult, reachedServer: boolean): Promise<string | null> => {
    const env = loadEnv();
    const d = desired();
    const want = new Set<string>([...d.saves.filter(ownRow).map((s) => saveRowKey(s.id)), ...d.ai.map(aiRowKey)]);
    for (const k of Object.keys(env.rejected)) if (k !== CURRENT_KEY && !want.has(k)) delete env.rejected[k];
    let problem: string | null = null;
    let stop = false;
    let answered = reachedServer; // the server answered something in this run (the pull counts)
    let streak = 0; // unavailable failures in a row, with no answer between
    let outage = false;
    const flaky: string[] = []; // the keys that failed as unavailable in this run
    const answeredOk = (key: string): void => {
      answered = true;
      streak = 0;
      unavailableCount.delete(key);
    };
    /** One key failed. A refusal for good parks that key alone; running out of room or an outage stops the push; anything else is counted against the key. */
    const refuse = (key: string, e: unknown): void => {
      const code = errorCode(e);
      if (hostRefusal(e, saidSignedOut(), false) !== null) throw e; // it is about this app's calls, not about the row: the whole run ends here
      if (code === "too_many") {
        answered = true;
        streak = 0;
        problem = MESSAGES.tooMany;
        stop = true;
      } else if (PERMANENT_CODES.has(code)) {
        answered = true;
        streak = 0;
        env.rejected[key] = code;
        unavailableCount.delete(key);
        if (problem === null) problem = rejectionMessage([code]);
      } else {
        flaky.push(key);
        streak += 1;
        if (problem !== MESSAGES.tooMany) problem = MESSAGES.offline;
        if (streak >= OUTAGE_STREAK) {
          stop = true;
          outage = true;
        }
      }
    };

    for (const k of outstanding().deletes) {
      if (stop) break;
      try {
        await remote.delete(k);
        env.known.delete(k);
        env.dropped.delete(k);
        result.deleted += 1;
        answeredOk(k);
        saveEnv();
      } catch (e) {
        refuse(k, e);
      }
    }
    const rows: { key: string; kind: LtSaveKind; label: string; payload: unknown }[] = [];
    // Oldest first, so the server's newest-first order matches the saves'.
    for (const s of d.saves.filter(ownRow).reverse()) rows.push({ key: saveRowKey(s.id), kind: s.kind, label: s.label.slice(0, 120), payload: s });
    for (const t of d.ai) rows.push({ key: aiRowKey(t), kind: "ai-adventure", label: aiLabel(t), payload: { text: t } });
    for (const r of rows) {
      if (stop) break;
      if (env.known.has(r.key) || r.key in env.rejected) continue;
      try {
        await remote.put(r.key, r.kind, r.label, r.payload);
        env.known.add(r.key);
        result.pushed += 1;
        answeredOk(r.key);
        saveEnv();
      } catch (e) {
        refuse(r.key, e);
      }
    }
    const newest = d.saves[0];
    if (!stop && newest && env.currentId !== newest.id && !currentParked(env, newest)) {
      if (env.offeredId !== newest.id) {
        // Another save than the one it was turned down (or failed) for.
        delete env.rejected[CURRENT_KEY];
        env.offeredId = newest.id;
        saveEnv();
      }
      try {
        const put = await remote.put(CURRENT_KEY, "current", newest.label.slice(0, 120), newest);
        env.currentId = newest.id;
        env.currentAt = newest.savedAt;
        env.currentStamp = put.updatedAt;
        delete env.rejected[CURRENT_KEY];
        result.pushed += 1;
        answeredOk(CURRENT_KEY);
        saveEnv();
      } catch (e) {
        refuse(CURRENT_KEY, e);
      }
    }
    // A key that fails as unavailable again and again while the server answers everything else is that key's own trouble, not an outage:
    // after a few tries it is parked like any other refusal, so it stops holding the status at "offline". A real outage (nothing
    // answered, or a streak of failures) never counts.
    if (answered && !outage && flaky.length > 0) {
      for (const k of flaky) {
        const n = (unavailableCount.get(k) ?? 0) + 1;
        if (n >= UNAVAILABLE_LIMIT) {
          env.rejected[k] = "unavailable";
          unavailableCount.delete(k);
        } else unavailableCount.set(k, n);
      }
      if (problem === MESSAGES.offline && flaky.every((k) => k in env.rejected)) problem = rejectionMessage(["unavailable"]);
    }
    saveEnv();
    return problem;
  };

  const runSyncUnsafe = async (doPull: boolean): Promise<SyncResult> => {
    const result: SyncResult = { ok: true, pulled: 0, pushed: 0, deleted: 0, pending: 0, message: null };
    const remote = server();
    // No server, or one but nobody known to send for: the device holds everything, and nothing leaves it.
    if (!remote || awaitingOwner()) {
      idleStatus();
      result.pending = 0;
      result.message = localFailure ?? (remote ? unownedMessage() : null);
      result.ok = localFailure === null;
      return result;
    }
    // ConjureOS put the question up and nobody answered: the next call would put it up again, so this visit makes none.
    if (unanswered !== null) {
      publish("error", unanswered);
      keepCopy();
      return { ...result, ok: false, pending: pendingCount(), message: unanswered };
    }
    checkOwner();
    // A browser this game has not been on, or one that was cleared for another account: what was copied to the app's folder comes back first.
    looked ??= readEnvelope(store(), TABLE_KEYS.sync) !== null;
    if (!looked) {
      looked = true;
      if (await takeCopy()) notifyChange();
    }
    // The running game takes the place of the one the account holds, so what the account holds is read first: another device may have played on.
    if (mustLook() || outstanding().auto) doPull = true;
    publish("syncing", null);
    let problem: string | null = null;
    let refusedByHost = false;
    refusal = null;
    try {
      let pulled = false;
      let pullRefusal: string | null = null;
      if (doPull) {
        try {
          await pull(remote, result);
          pulled = true;
        } catch (e) {
          // A server that answers "no" for good (not switched on, not allowed) is not an outage: say so, and still let each row be offered.
          const code = errorCode(e);
          if (code === "too_many" || !PERMANENT_CODES.has(code) || mustLook()) throw e;
          pullRefusal = code;
        }
      }
      problem = await push(remote, result, pulled);
      if (problem === null && pullRefusal !== null) problem = rejectionMessage([pullRefusal]);
    } catch (e) {
      const code = errorCode(e);
      const host = hostRefusal(e, saidSignedOut(), folder() !== null && !copyFailed);
      if (host !== null) {
        problem = host;
        refusedByHost = true;
        if (code !== "signed_out") refusal = (e as LtSaveError).message;
        if (code === "unanswered") unanswered = host;
      } else problem = code === "too_many" ? MESSAGES.tooMany : PERMANENT_CODES.has(code) ? rejectionMessage([code]) : MESSAGES.offline;
    }
    const env = loadEnv();
    result.pending = pendingCount();
    const refused = Object.values(env.rejected);
    const failure = problem ?? (refused.length > 0 ? rejectionMessage(refused) : null);
    if (failure && failure !== serverFailure) fail(failure);
    serverFailure = failure;
    // Every row has been offered once, so the older local saves are migrated; "synced" is only claimed when nothing is refused or waiting.
    if (problem === null) {
      env.migrated = true;
      // The server is there again: nothing waits for a retry, and the next turn goes up like any other.
      if (retryTimer !== null) clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (failure === null && result.pending === 0) env.lastSyncedAt = new Date().toISOString();
    saveEnv();
    if (result.pending > 0 || refused.length > 0) keepCopy();
    else dropCopy();
    if (failure) {
      result.ok = false;
      result.message = failure;
    }
    if (localFailure) {
      result.ok = false;
      result.message = result.message ?? localFailure;
    }
    if (problem === MESSAGES.offline) {
      publish(localFailure ? "error" : "pending", localFailure ?? MESSAGES.offline);
      scheduleRetry();
    } else if (serverFailure) {
      publish("error", serverFailure);
      if (problem === MESSAGES.tooMany || (refusedByHost && unanswered === null)) scheduleRetry();
    } else if (localFailure) {
      // The device keeps nothing, the account has it all: say both, and no "lost".
      publish("error", result.pending === 0 ? MESSAGES.notKeptHere : localFailure);
    } else {
      publish("synced", null);
    }
    return result;
  };

  /** A sync that cannot reject: anything unexpected becomes a failed result, so the queue never breaks. */
  const runSync = async (doPull: boolean): Promise<SyncResult> => {
    try {
      return await runSyncUnsafe(doPull);
    } catch (e) {
      const text = e instanceof Error && e.message ? e.message : MESSAGES.offline;
      serverFailure = text;
      publish("error", text);
      return { ok: false, pulled: 0, pushed: 0, deleted: 0, pending: pendingCount(), message: text };
    }
  };

  /** Run jobs one at a time, in the order asked. A job never rejects, so the chain never breaks. */
  const enqueue = (job: () => Promise<SyncResult>): Promise<SyncResult> => {
    const p = chain.then(job, job);
    chain = p;
    return p;
  };

  const requestFlush = (): Promise<SyncResult> => {
    if (queuedPush) return queuedPush;
    const p = enqueue(() => {
      queuedPush = null;
      return runSync(false);
    });
    queuedPush = p;
    return p;
  };

  const sync = (): Promise<SyncResult> => enqueue(() => runSync(true));

  const ready = (): Promise<SyncResult> => {
    if (readyPromise) return readyPromise;
    const work = sync();
    const limit = opts.readyTimeoutMs ?? 4000;
    readyPromise =
      limit > 0 && server()
        ? new Promise<SyncResult>((resolve) => {
            const timer = setTimeout(
              () => resolve({ ok: false, pulled: 0, pushed: 0, deleted: 0, pending: pendingCount(), message: MESSAGES.offline, timedOut: true }),
              limit,
            );
            (timer as { unref?: () => void }).unref?.();
            void work.then((r) => {
              clearTimeout(timer);
              resolve(r);
            });
          })
        : work;
    return readyPromise;
  };

  // ---- the table's interface

  /** Send what waits, now. */
  const sendNow = (): void => {
    if (autosaveTimer === null) return;
    clearTimeout(autosaveTimer);
    autosaveTimer = null;
    void requestFlush();
  };

  const writeBook = (key: string, field: string, value: unknown, scope: boolean): void => {
    const before = scope ? rowKeys(desired()) : null;
    noteLocal(writeLocal(key, field, value));
    if (before) {
      const had = loadEnv().dropped.size;
      noteDropped(before);
      if (loadEnv().dropped.size !== had) saveEnv();
    }
    if (scope && server() && !awaitingOwner()) {
      const o = outstanding();
      const wait = o.auto && o.puts.length === 0 && o.deletes.length === 0 ? (opts.autosaveMs ?? 5000) : 0;
      if (o.auto && (retryTimer !== null || unanswered !== null)) {
        // The account is out of reach and the retry is set: it takes this one along, and the line goes on saying so.
        if (localFailure) publish("error", localFailure);
        keepCopy();
        return;
      }
      publish("syncing", null);
      if (wait <= 0) void requestFlush();
      else if (autosaveTimer === null) {
        autosaveTimer = setTimeout(sendNow, wait);
        (autosaveTimer as { unref?: () => void }).unref?.();
      }
    } else if (!server() || awaitingOwner()) {
      idleStatus();
    }
  };

  return {
    saves: {
      read(scope) {
        const key = TABLE_KEYS.savesPrefix + scope;
        const t = readLocal(key, "text");
        return typeof t === "string" ? t : null;
      },
      write(scope, text) {
        writeBook(TABLE_KEYS.savesPrefix + scope, "text", text, scope === SYNCED_SAVES_SCOPE);
      },
    },
    aiAdventures: {
      read() {
        return aiTexts();
      },
      write(texts) {
        writeBook(TABLE_KEYS.aiAdventures, "texts", [...texts], true);
      },
    },
    lastError: () => localFailure ?? serverFailure,
    ready,
    sync,
    waitingForOwner: awaitingOwner,
    ownedCache,
    ownerKnown: sync,
    flush: requestFlush,
    saveNow(leaving) {
      sendNow();
      if (leaving) copyNow();
    },
    status: snapshotStatus,
    onStatus(cb) {
      statusListeners.add(cb);
      return () => void statusListeners.delete(cb);
    },
    onChange(cb) {
      changeListeners.add(cb);
      return () => void changeListeners.delete(cb);
    },
    onPutAside(cb) {
      asideListeners.add(cb);
      return () => void asideListeners.delete(cb);
    },
    dispose() {
      sendNow();
      copyNow();
      disposed = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      retryTimer = null;
      const target = globalThis as unknown as EventHost;
      if (onlineHooked && typeof target.removeEventListener === "function") target.removeEventListener("online", onOnline);
      onlineHooked = false;
    },
  };
}
