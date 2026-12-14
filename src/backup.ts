import { database } from "./db";
import {
  reviewDue,
  validateManifest,
  type Knowledge,
  type Review,
  type ReviewEvent,
  type Position,
} from "./domain";
import { reviveCard } from "./review";
import { studyRoundKey, studyRoundRange, validStudyRound, type StudyRound } from "./study";
import {
  listeningSessions,
  listeningKey,
  validListening,
  type ListeningSession,
} from "./listening";
interface Backup {
  schema_version: 1;
  kind: "suishenting-backup";
  exported_at: string;
  knowledge: Knowledge[];
  reviews: Review[];
  events: ReviewEvent[];
  positions: Position[];
  listening?: ListeningSession[];
  study_rounds?: StudyRound[];
}
function validCard(c: Review["card"]) {
  return (
    c &&
    Number.isFinite(new Date(c.due).getTime()) &&
    (!c.last_review || Number.isFinite(new Date(c.last_review).getTime())) &&
    [
      "stability",
      "difficulty",
      "elapsed_days",
      "scheduled_days",
      "reps",
      "lapses",
      "learning_steps",
    ].every(
      (k) =>
        typeof c[k as keyof typeof c] === "number" &&
        Number.isFinite(c[k as keyof typeof c]) &&
        Number(c[k as keyof typeof c]) >= 0,
    ) &&
    [0, 1, 2, 3].includes(c.state)
  );
}
export async function exportBackup() {
  const db = await database();
  const tx = db.transaction(["knowledge", "reviews", "events", "positions", "settings"]);
  const [knowledge, reviews, events, positions, rounds] = await Promise.all([
    tx.objectStore("knowledge").getAll(), tx.objectStore("reviews").getAll(),
    tx.objectStore("events").getAll(), tx.objectStore("positions").getAll(),
    tx.objectStore("settings").getAll(studyRoundRange()),
  ]);
  await tx.done;
  return {
    schema_version: 1,
    kind: "suishenting-backup",
    exported_at: new Date().toISOString(),
    knowledge, reviews, events, positions,
    listening: await listeningSessions(),
    study_rounds: rounds as StudyRound[],
  } satisfies Backup;
}
// Cloud merges must converge even when devices save in the same millisecond.
function newer<T extends {updated_at: string}>(incoming: T, previous: T) {
  const delta = Date.parse(incoming.updated_at) - Date.parse(previous.updated_at);
  const canonical = (value: T) => JSON.stringify(value, (_, part: unknown) =>
    part && typeof part === "object" && !Array.isArray(part)
      ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : part);
  return delta > 0 || (delta === 0 && canonical(incoming) > canonical(previous));
}
export async function restoreBackup(input: unknown, progressOnly = false) {
  const b = input as Backup;
  if (
    !b ||
    b.schema_version !== 1 ||
    b.kind !== "suishenting-backup" ||
    !["knowledge", "reviews", "events", "positions"].every(
      (k) =>
        Array.isArray(b[k as keyof Backup]) &&
        (b[k as "knowledge"] as unknown[]).length <= 100000,
    )
  )
    throw Error("备份格式不受支持");
  for (const k of b.knowledge) {
    validateManifest({
      schema_version: 1,
      revision: "0".repeat(64),
      generated_at: b.exported_at,
      items: [k],
    });
    if (
      typeof k.namespace !== "string" ||
      k.key !== `${k.namespace}::${k.subject}::${k.knowledge_id}` ||
      typeof k.reading !== "string"
    )
      throw Error("备份资料无效");
  }
  const time = (s: string) =>
    typeof s === "string" && Number.isFinite(Date.parse(s));
  for (const r of b.reviews)
    if (
      typeof r.key !== "string" ||
      !validCard(r.card) ||
      !time(r.updated_at) ||
      !Number.isSafeInteger(r.revision) ||
      r.revision < 1 ||
      (r.practice !== undefined && (!r.practice ||
        !/^\d{4}-\d{2}-\d{2}$/.test(r.practice.day) ||
        ![0, 1, 2].includes(r.practice.remaining) || !time(r.practice.ready_at) ||
        (r.practice.round !== undefined && (typeof r.practice.round !== "string" || !r.practice.round || r.practice.round.length > 128)) ||
        (r.practice.first_pass_misses !== undefined && (r.practice.remaining !== 2 ||
          !Number.isSafeInteger(r.practice.first_pass_misses) || r.practice.first_pass_misses < 1)) ||
        (r.practice.second_pass !== undefined && (r.practice.second_pass !== true || r.practice.remaining !== 0 || !r.practice.round))))
    )
      throw Error("备份复习记录无效");
  for (const e of b.events)
    if (
      typeof e.id !== "string" ||
      typeof e.key !== "string" ||
      ![1, 3].includes(e.rating) ||
      !time(e.at) ||
      !validCard(e.card) ||
      !Number.isSafeInteger(e.revision) ||
      e.revision < 1
    )
      throw Error("备份日志无效");
  for (const p of b.positions)
    if (
      typeof p.key !== "string" ||
      !Number.isFinite(p.seconds) ||
      p.seconds < 0 ||
      !time(p.updated_at)
    )
      throw Error("备份播放进度无效");
  const listening = b.listening === undefined ? [] : b.listening;
  if (
    !Array.isArray(listening) ||
    listening.length > 100000 ||
    listening.some((s) => !validListening(s))
  )
    throw Error("备份收听时长无效");
  const rounds = b.study_rounds === undefined ? [] : b.study_rounds;
  if (!Array.isArray(rounds) || rounds.length > 100000 || rounds.some(round => !validStudyRound(round)) ||
    new Set(rounds.map(studyRoundKey)).size !== rounds.length) throw Error("备份复习遍数无效");
  const db = await database(),
    tx = db.transaction(
      ["knowledge", "reviews", "events", "positions", "settings"],
      "readwrite",
    );
  for (const k of b.knowledge)
    if (!(await tx.objectStore("knowledge").get(k.key)))
      await tx.objectStore("knowledge").put(k);
  for (const r of b.reviews) {
    const prev = await tx.objectStore("reviews").get(r.key);
    if (!prev || (progressOnly
      ? r.revision > prev.revision || (r.revision === prev.revision && newer(r, prev))
      : Date.parse(r.updated_at) > Date.parse(prev.updated_at)))
      await tx.objectStore("reviews").put({ ...r, card: reviveCard(r.card) });
  }
  for (const e of b.events)
    if (!(await tx.objectStore("events").get(e.id)))
      await tx.objectStore("events").put({ ...e, card: reviveCard(e.card) });
  for (const p of b.positions) {
    const prev = await tx.objectStore("positions").get(p.key);
    if (!prev || Date.parse(p.updated_at) > Date.parse(prev.updated_at))
      await tx.objectStore("positions").put(p);
  }
  for (const session of listening) {
    const previous = (await tx
      .objectStore("settings")
      .get(listeningKey(session))) as ListeningSession | undefined;
    if (previous && previous.key !== session.key) {
      tx.abort();
      await tx.done.catch(() => {});
      throw Error("备份收听记录编号冲突");
    }
    if (!previous || session.seconds > previous.seconds)
      await tx.objectStore("settings").put(session, listeningKey(session));
  }
  for (const round of rounds) {
    const key = studyRoundKey(round);
    const previous = (await tx.objectStore("settings").get(key)) as StudyRound | undefined;
    const incomingWins = !previous || (progressOnly
      ? newer(round, previous) : Date.parse(round.updated_at) > Date.parse(previous.updated_at));
    const winner = incomingWins ? round : previous!;
    const loser = incomingWins ? previous : round;
    if (progressOnly && loser && winner.id !== loser.id) {
      // The round ID is its first rating event. Keep confirmed cards on the
      // shared roster if they weren't due again when this round started.
      const first = await tx.objectStore("events").get(winner.id);
      const start = Date.parse(first?.at ?? winner.updated_at);
      const reviews = tx.objectStore("reviews");
      const prefix = `${winner.namespace}::${winner.subject}::`;
      const knownKeys = new Set(winner.keys);
      const extraKeys: string[] = [];
      for (const review of await reviews.getAll(IDBKeyRange.bound(prefix, prefix + "\uffff"))) {
        if (review.practice?.round !== loser.id) continue;
        if (!review.practice.remaining &&
          (!knownKeys.has(review.key) || reviewDue(review).getTime() <= start)) continue;
        if (!knownKeys.has(review.key)) {
          knownKeys.add(review.key);
          extraKeys.push(review.key);
        }
        await reviews.put({...review, practice: {...review.practice, round: winner.id}});
      }
      const merged = {...winner, keys: [...winner.keys, ...extraKeys]};
      if (!validStudyRound(merged)) {
        tx.abort();
        await tx.done.catch(() => {});
        throw Error("复习遍数合并超过上限；本机记录保持原样");
      }
      await tx.objectStore("settings").put(merged, key);
    } else if (incomingWins) {
      await tx.objectStore("settings").put(winner, key);
    }
  }
  await tx.done;
}
