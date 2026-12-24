/**
 * Keeping the player's place: the running game is written to the book of saves (its one "current" save) every time the table is free and
 * something has changed, so closing the window at any moment loses nothing that was finished. The storage behind it keeps it on the device at
 * once and sends it to the account a moment later (host/gameStorage.ts).
 *
 * What is not finished is kept too when it was paid for. While the DM is asked, the save holds the question; when the answer has come, the
 * save holds the answer until it has been played out, and going back to that save plays it.
 */
import { readDmReply, validationContextFor, type DmAsk, type DmOption, type DmReply } from "../dmCore";
import { dmViewFor } from "../dmScene";
import { heroDown, type PlayState } from "../state";
import { cutOffIn, pendingReplyOf, toSnapshot, type PlaySnapshot } from "../snapshot";
import type { TableCtx } from "../tableCtx";

/** How often the scene is looked over for a change nothing announced (ms). */
const SWEEP_MS = 3000;
/** What the Log of a game says that was closed while the DM was thinking. */
export const ASK_CUT_OFF = "The game was closed before the DM answered. Nothing changed, but the question may still have been charged.";

/** The game as it is to come back when the window closes before the answer is in: the question is in the Log, and can be asked again. */
export function askedSnapshot(p: PlayState, ask: DmAsk, options: readonly DmOption[]): PlaySnapshot {
  const again: DmOption = { label: "Ask that again", say: ask.kind === "freehand" ? ask.text : `I look closely at ${ask.what}.`, ask: structuredClone(ask) };
  const data = toSnapshot(p);
  data.log.push({ text: ASK_CUT_OFF, tone: "plain" });
  data.cutOff = true;
  data.options = [again, ...options.filter((o) => o.say !== again.say).map((o) => ({ ...o }))].slice(0, 4);
  return data;
}

export function installKeepPlace(tc: TableCtx): void {
  let changed = true;
  let sweptAt = 0;

  /** Write `data` as where this game stands, unless that is what is written already. */
  function write(p: PlayState, data: PlaySnapshot): void {
    const last = tc.session.kept?.play === p ? tc.session.kept : null;
    const text = JSON.stringify(data);
    if (last?.text === text) return;
    const id = tc.session.saves.keep(data, last?.id ?? null);
    tc.session.kept = { play: p, id, text };
  }

  /** Whether the scene is one to come back to: a game is on, and nothing is under way. */
  const settled = (): boolean => !tc.session.atStart && !tc.busy && !tc.dmCtl && tc.st().adventurePending.length === 0 && tc.pendingTell.length === 0;

  /** Every frame the table is free (pump): keep the place when something has changed. A walk is kept where it ends. */
  function keepPlace(now: number): void {
    if (!(changed || now - sweptAt > SWEEP_MS) || !settled() || tc.walkQueue.length > 0 || tc.onArrive) return;
    changed = false;
    sweptAt = now;
    write(tc.st(), toSnapshot(tc.st()));
  }

  /** The player is leaving (the window closes, the page is hidden): keep what there is and send it now. */
  function keepPlaceNow(): void {
    if (settled()) write(tc.st(), toSnapshot(tc.st()));
    tc.host.storage.saveNow?.(true);
  }

  /** The DM is being asked: what this game comes back as if no answer is ever seen. */
  function keepAsked(p: PlayState, ask: DmAsk, options: readonly DmOption[]): void {
    write(p, askedSnapshot(p, ask, options));
    tc.host.storage.saveNow?.();
  }

  /** The answer is in and is about to be played out: it is paid for, so it is kept before anything else. */
  function keepAnswer(p: PlayState, ask: DmAsk, raw: string): void {
    write(p, { ...toSnapshot(p), pendingReply: { ask, raw } });
    tc.host.storage.saveNow?.();
  }

  /**
   * A save was put back as `p`. The running game goes on in its own place. Any other save takes that place only once something has changed in
   * it: looking through older saves one after the other must not cost the player the place they came from. A running game that says a question was
   * cut off is written again without that, so it is said once and not at every visit.
   */
  function placeLoaded(p: PlayState, save: { id: string; kind: string; data?: unknown }): void {
    const running = save.kind === "current";
    tc.session.kept = { play: p, id: running ? save.id : "", text: running && cutOffIn(save.data) ? "" : JSON.stringify(toSnapshot(p)) };
    changed = true;
  }

  /** The answer a save was written with before it was played out, checked again against the scene as it stands. Null when there is none, or it no longer fits. */
  function answerIn(p: PlayState, data: unknown): { ask: DmAsk; reply: DmReply; raw: string } | null {
    const kept = pendingReplyOf(data);
    if (!kept || heroDown(p)) return null;
    try {
      const checked = readDmReply(kept.raw, validationContextFor(dmViewFor(p)));
      return checked.ok ? { ask: kept.ask, reply: checked.reply, raw: kept.raw } : null;
    } catch {
      return null;
    }
  }

  // What the other modules call or read.
  tc.placeChanged = () => {
    changed = true;
  };
  tc.keepPlace = keepPlace;
  tc.keepPlaceNow = keepPlaceNow;
  tc.keepAsked = keepAsked;
  tc.keepAnswer = keepAnswer;
  tc.placeLoaded = placeLoaded;
  tc.answerIn = answerIn;
}
