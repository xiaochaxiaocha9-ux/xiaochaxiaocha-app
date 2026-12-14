import { database } from "./db";
import { restoreBackup } from "./backup";
import { sha256, subjects, type Review, type ReviewEvent } from "./domain";
import { studyRoundRange, type StudyRound } from "./study";

const MAX_BYTES = 700_000; // Stay below GitHub Contents API's 1 MB standard read limit.
const MAX_ROWS = 20_000;
const MAX_JSON_BYTES = 12_000_000;
export const PROGRESS_DIRTY = "suishenting-progress-dirty";
export const PROGRESS_REPO = "suishenting-progress";
const kind = "suishenting-review-progress";
type Progress = {
  kind: typeof kind;
  schema_version: 1;
  namespace: string;
  reviews: Review[];
  events: ReviewEvent[];
  study_rounds: StudyRound[];
};
const named = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;
const validKey = (ns: string, key: unknown) => typeof key === "string" &&
  key.length <= 700 && subjects.some(({ id }) => {
    const prefix = ns + "::" + id + "::";
    return key.startsWith(prefix) && key.length > prefix.length;
  });
const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function cardFields(c: Review["card"]): Review["card"] {
  const {due, stability, difficulty, elapsed_days, scheduled_days, reps, lapses,
    learning_steps, state, last_review} = c;
  return {due, stability, difficulty, elapsed_days, scheduled_days, reps, lapses,
    learning_steps, state, last_review};
}
function transport(p: Progress): Progress {
  return {
    kind, schema_version: 1, namespace: p.namespace,
    reviews: p.reviews.map(({key, revision, updated_at, card, practice}) => ({
      key, revision, updated_at, card: cardFields(card),
      ...(practice && {practice: {day: practice.day, remaining: practice.remaining,
        ready_at: practice.ready_at, round: practice.round, second_pass: practice.second_pass,
        first_pass_misses: practice.first_pass_misses}}),
    })).sort((a,b) => cmp(a.key,b.key)),
    events: p.events.map(({id, key, at, rating, revision, card}) => ({
      id, key, at, rating, revision, card: cardFields(card),
    })).sort((a,b) => cmp(a.id,b.id)),
    study_rounds: p.study_rounds.map(({id, namespace, subject, keys, recent, recentMisses, updated_at}) => ({
      id, namespace, subject, keys, recent, recentMisses, updated_at,
    })).sort((a,b) => cmp(a.subject,b.subject)),
  };
}
async function localProgress(namespace: string): Promise<Progress> {
  const tx = (await database()).transaction(["reviews", "events", "settings"]);
  const [reviews, events, rounds] = await Promise.all([
    tx.objectStore("reviews").getAll(), tx.objectStore("events").getAll(),
    tx.objectStore("settings").getAll(studyRoundRange()) as Promise<StudyRound[]>,
  ]);
  await tx.done;
  return transport({
    kind, schema_version: 1, namespace,
    reviews: reviews.filter(r => validKey(namespace,r.key)),
    events: events.filter(e => validKey(namespace,e.key)),
    study_rounds: rounds.filter(r => r.namespace === namespace),
  });
}
function parseProgress(json: string, ns: string): Progress {
  const p = JSON.parse(json) as Progress;
  const unique = <T,>(rows: T[], key: (row: T) => string) =>
    rows.length <= MAX_ROWS && rows.every(row => row && typeof row === "object") &&
    rows.length === new Set(rows.map(key)).size;
  if (p?.kind !== kind || p.schema_version !== 1 || p.namespace !== ns ||
    !Array.isArray(p.reviews) || !unique(p.reviews, r=>r.key) ||
    !Array.isArray(p.events) || !unique(p.events, e=>e.id) ||
    !Array.isArray(p.study_rounds) || !unique(p.study_rounds, r=>r.subject) ||
    !p.reviews.every(r=>validKey(ns,r.key)) ||
    !p.events.every(e=>validKey(ns,e.key) && typeof e.id === "string" && e.id.length > 0 && e.id.length <= 128) ||
    !p.study_rounds.every(r=>r.namespace === ns))
    throw Error("云端进度格式或资料空间不匹配；未覆盖本地进度");
  return transport(p);
}
const encode = (bytes: Uint8Array) => {
  let binary = "";
  for (let i=0; i<bytes.length; i+=8192) binary += String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(binary);
};
function fromBase64(text: string) {
  return Uint8Array.from(atob(text), c=>c.charCodeAt(0));
}
async function unpack(base64: string) {
  if (base64.length > (MAX_BYTES * 1.5)) throw Error("云端进度过大，已暂停同步");
  const bytes = fromBase64(base64);
  if (bytes.length > MAX_BYTES) throw Error("云端进度过大，已暂停同步");
  const decoder = new TextDecoder("utf-8", {fatal: true});
  // The first byte of gzip is not a valid start of the legacy UTF-8 JSON.
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return decoder.decode(bytes);
  if (typeof DecompressionStream === "undefined") throw Error("请更新浏览器后读取云端进度");
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const parts: string[] = [];
  let length = 0;
  try {
    while (true) {
      const {value,done} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_JSON_BYTES) {
        await reader.cancel();
        throw Error("云端进度过大，已暂停同步");
      }
      parts.push(decoder.decode(value,{stream:true}));
    }
    parts.push(decoder.decode());
    return parts.join("");
  } finally { reader.releaseLock(); }
}
async function pack(json: string) {
  const plain = new TextEncoder().encode(json);
  if (plain.length > MAX_JSON_BYTES) throw Error("进度文件达到容量上限，请导出备份");
  if (typeof CompressionStream === "undefined") return plain;
  const stream = new Blob([plain]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
class SyncHttpError extends Error {
  constructor(public status: number, public waitUntil: number, message: string) { super(message); }
}
export function progressRetryAt(error: unknown) {
  return error instanceof SyncHttpError ? error.waitUntil : 0;
}
async function api(url: string, token: string, signal: AbortSignal, body?: object, missingOkay=false) {
  signal.throwIfAborted();
  const timeout = new AbortController();
  const abort = () => timeout.abort();
  const timer = setTimeout(abort, 15_000);
  signal.addEventListener("abort", abort, {once: true});
  try {
    const r = await fetch(url, {
      method: body ? "PUT" : "GET",
      credentials: "omit", redirect: "error", cache: "no-store", signal: timeout.signal,
      headers: { Accept: "application/vnd.github+json", Authorization: "Bearer " + token,
        "X-GitHub-Api-Version": "2022-11-28", ...(body && {"Content-Type": "application/json"}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 404 && missingOkay) return undefined;
    if (!r.ok) {
      const limited = r.status === 429 || r.headers.get("x-ratelimit-remaining") === "0" || r.headers.has("retry-after");
      const seconds = Number(r.headers.get("retry-after")) || 0;
      const headerReset = (Number(r.headers.get("x-ratelimit-reset")) || 0) * 1000;
      const reset = r.headers.get("x-ratelimit-remaining") === "0" ? headerReset : 0;
      const retryAt = limited ? Math.max(Date.now()+Math.max(seconds,60)*1000,reset) : 0;
      const message = limited ? "GitHub 限频，稍后自动重试"
        : r.status === 401 ? "进度令牌无效或已过期，请在设置中重新填写"
        : r.status === 403 ? "进度访问被拒绝，请检查专用令牌的 Contents 读写权限"
        : r.status === 404 ? "找不到进度仓库或无权访问，请核对用户名、仓库和令牌授权范围"
        : r.status === 409 || r.status === 422 ? "两台设备同时更新了进度，或进度仓库尚未初始化"
        : "进度同步请求失败，请稍后再试";
      throw new SyncHttpError(r.status,retryAt,message);
    }
    return await r.json();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

export async function syncReviewProgress(ns: string, owner: string, token: string, signal: AbortSignal,
  didMerge: () => void = () => {}) {
  if (!ns || ns === "demo" || !named.test(owner) || !token.trim())
    throw Error("请先启用私人资料并填写进度仓库账号和令牌");
  const repoName = owner + "/" + PROGRESS_REPO;
  const repoUrl = "https://api.github.com/repos/" + repoName;
  const repo = await api(repoUrl, token, signal);
  if (repo?.private !== true || repo?.visibility !== "private" ||
      repo.full_name?.toLowerCase() !== repoName.toLowerCase() || typeof repo.default_branch !== "string" ||
      !repo.default_branch || repo.archived || repo.disabled || repo.fork)
    throw Error("进度只能写入指定的独立私有仓库，不能写到公开、派生或归档仓库");
  const branch = repo.default_branch;
  const file = "review-" + await sha256(ns) + ".sst";
  const url = repoUrl + "/contents/" + file;
  const receipt = (data: Progress) => ({
    cards: data.reviews.length, events: data.events.length,
    empty: !data.reviews.length && !data.events.length && !data.study_rounds.length,
  });
  for (let attempt=0; attempt<3; attempt++) {
    const remoteFile = await api(url + "?ref=" + encodeURIComponent(branch), token, signal, undefined, true);
    let remote: Progress | undefined;
    if (remoteFile) {
      if (remoteFile.type !== "file" || remoteFile.path !== file || remoteFile.encoding !== "base64" ||
        typeof remoteFile.content !== "string" || !/^[0-9a-f]{40}$/.test(remoteFile.sha))
        throw Error("无法安全读取云端进度文件；本地记录保留");
      remote = parseProgress(await unpack(remoteFile.content), ns);
      signal.throwIfAborted();
      // Unchanged polls do not need a read/write transaction over every historical event.
      const before = await localProgress(ns);
      if (JSON.stringify(before) === JSON.stringify(remote)) return receipt(before);
      await restoreBackup({schema_version: 1, kind: "suishenting-backup", knowledge: [], positions: [],
        reviews: remote.reviews, events: remote.events, study_rounds: remote.study_rounds}, true);
      didMerge();
    }
    const local = await localProgress(ns);
    const json = JSON.stringify(local);
    if (remote && json === JSON.stringify(remote)) return receipt(local);
    if (!remote && receipt(local).empty) {
      // A 404 can also mean missing Contents permissions or an uninitialized branch.
      await api(repoUrl + "/contents?ref=" + encodeURIComponent(branch), token, signal);
      return receipt(local);
    }
    const bytes = await pack(json);
    if (bytes.length > MAX_BYTES || [local.reviews, local.events, local.study_rounds].some(x=>x.length>MAX_ROWS))
      throw Error("进度文件达到容量上限；本地记录保留，请导出备份");
    try {
      await api(url, token, signal, {message:"Sync review progress", content:encode(bytes), branch,
        ...(remoteFile && {sha:remoteFile.sha})});
      return receipt(local);
    } catch (error) {
      if (!(error instanceof SyncHttpError) || ![409,422].includes(error.status) || attempt===2) throw error;
    }
  }
  throw Error("进度冲突，请稍后重试");
}
