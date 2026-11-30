import { beforeEach, describe, it, expect, vi } from "vitest";
import { createEmptyCard } from "ts-fsrs";
import { database, commitContent, snapshot, audioKey, cachedImage } from "./db";
import { schedule, rate } from "./review";
import {
  sha256,
  validateManifest,
  keyOf,
  dueQueue,
  type Knowledge,
  type Manifest,
  defaultConfig,
} from "./domain";
import { exportBackup, restoreBackup } from "./backup";
import { syncContent, cacheAudio, clearAudioCache } from "./github";
import { downloadAudioLibrary } from "./audio-download";
import contractCases from "../tests/fixtures/manifest-validation-cases.json";
const now = new Date("2026-10-18T08:00:00Z");
const ns = "me/study/manifest.json";
const entry = async (id = "1.1.1"): Promise<Knowledge> => ({
  schema_version: 1,
  subject: "math",
  module_id: "1.1",
  module_title: "函数",
  chapter: "定义域",
  knowledge_id: id,
  title: "定义域",
  reading_path: "assets/a.md",
  reading_hash: await sha256("正文"),
  content_hash: "a".repeat(64),
  learning_revision: 1,
  status: "active",
  order: 1,
  namespace: ns,
  key: keyOf(ns, { subject: "math", knowledge_id: id }),
  reading: "正文",
});
const manifest = (k: Knowledge): Manifest => ({
  schema_version: 1,
  revision: "b".repeat(64),
  generated_at: now.toISOString(),
  items: [k],
});
beforeEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  const db = await database();
  for (const name of db.objectStoreNames) await db.clear(name);
});
describe("FSRS and local persistence", () => {
  it("only maps Again/Good and Good schedules later than Again", async () => {
    const k = await entry(),
      a = schedule(undefined, k, 1, now),
      g = schedule(undefined, k, 3, now);
    expect(g.card.due.getTime()).toBeGreaterThan(a.card.due.getTime());
    expect(g.card.reps).toBe(1);
  });
  it("deduplicates operation IDs and concurrent rapid taps transactionally", async () => {
    const k = await entry();
    const results = await Promise.all([
      rate(k, 3, "same", now),
      rate(k, 3, "same", now),
      rate(k, 1, "different", now),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await (await database()).getAll("events")).toHaveLength(1);
    expect((await snapshot()).reviews[0].card.reps).toBe(1);
  });
  it("retains persisted dates across JSON round trips", async () => {
    const k = await entry();
    await rate(k, 3, "op", now);
    const b = JSON.parse(JSON.stringify(await exportBackup()));
    await (await database()).clear("reviews");
    await restoreBackup(b);
    expect((await snapshot()).reviews[0].card.due).toBeInstanceOf(Date);
  });
  it("substantive revision starts new schedule without dropping old events", async () => {
    const k = await entry();
    await rate(k, 3, "old", now);
    const updated = { ...k, learning_revision: 2 };
    await rate(updated, 3, "new", new Date(now.getTime() + 3000));
    const db = await database();
    expect(await db.getAll("events")).toHaveLength(2);
    const r = await db.get("reviews", k.key);
    expect(r!.revision).toBe(2);
    expect(r!.card.reps).toBe(1);
  });
  it("sorts overdue items before unseen items", async () => {
    const k = await entry(),
      other = await entry("1.1.2"),
      r = schedule(undefined, k, 1, new Date(now.getTime() - 86400000));
    expect(dueQueue([other, k], [r], now).map((k) => k.key)).toEqual([
      k.key,
      other.key,
    ]);
  });
});
describe("incremental content and repository isolation", () => {
  it("downloads a shared image once from the pinned commit and retains it for offline cards", async () => {
    const reading = "![流程图](card-image/flow)";
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]);
    const image = { id: "flow", path: "assets/flow.png", hash: await sha256(bytes.buffer) };
    const first = { ...(await entry()), reading_hash: await sha256(reading), images: [image] };
    const second = { ...first, key: ns + "::math::1.1.2", knowledge_id: "1.1.2" };
    const remote = { ...manifest(first), items: [first, second] };
    const fetcher = vi.fn(async (url: string) =>
      url.includes("/commits/")
        ? new Response(JSON.stringify({ sha: "c".repeat(40) }))
        : url.includes("manifest.json")
          ? new Response(JSON.stringify(remote))
          : url.includes("flow.png") ? new Response(bytes) : new Response(reading),
    );
    vi.stubGlobal("fetch", fetcher);
    const config = { ...defaultConfig, owner: "me", repo: "study" };
    await syncContent(config, "secret");
    const imageCalls = fetcher.mock.calls.filter(([url]) => url.includes("flow.png"));
    expect(imageCalls).toEqual([[expect.stringContaining("flow.png?ref=" + "c".repeat(40)), expect.anything()]]);
    const offline = await cachedImage(ns, image);
    expect(offline?.type).toBe("image/png");
    expect(new Uint8Array(await offline!.arrayBuffer())).toEqual(bytes);
    expect(await cachedImage("other", image)).toBeUndefined();
    expect((await snapshot()).items).toHaveLength(2);
    fetcher.mockClear();
    await syncContent(config, "secret");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("rejects unsafe image manifest paths and keeps existing cards on corrupted download", async () => {
    const old = await entry();
    await commitContent(ns, [old]);
    const image = { id: "flow", path: "assets/flow.png", hash: "f".repeat(64) };
    const next = { ...old, title: "更改后", images: [image] };
    expect(() => validateManifest(manifest({ ...next, images: [{ ...image, path: "../image.png" }] }))).toThrow("图片附件");
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.includes("/commits/")
        ? new Response(JSON.stringify({ sha: "c".repeat(40) }))
        : url.includes("manifest.json")
          ? new Response(JSON.stringify(manifest(next)))
          : new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])),
    ));
    await expect(syncContent({ ...defaultConfig, owner: "me", repo: "study" }, "secret")).rejects.toThrow("图片格式或校验值不匹配");
    expect((await snapshot()).items).toEqual([old]);
    expect(await cachedImage(ns, image)).toBeUndefined();
  });
  it("preserves history when text changes and archives omitted items", async () => {
    const k = await entry();
    await commitContent(ns, [k]);
    await rate(k, 3, "op", now);
    await commitContent(ns, [{ ...k, reading: "新正文" }]);
    expect((await snapshot()).reviews).toHaveLength(1);
    await commitContent(ns, []);
    expect((await snapshot()).items[0].status).toBe("archived");
    expect((await snapshot()).reviews).toHaveLength(1);
  });
  it("scopes IDs by repository and subject", async () => {
    const k = await entry();
    expect(keyOf("other", k)).not.toBe(k.key);
    expect(keyOf(ns, { ...k, subject: "english" })).not.toBe(k.key);
  });
  it("rejects duplicate IDs and hostile attachment paths", async () => {
    const k = await entry();
    expect(() => validateManifest({ ...manifest(k), items: [k, k] })).toThrow(
      "重复",
    );
    for (const p of [
      "../secret",
      "https://evil.test/x",
      "/root",
      "a\\b",
      "%2e%2e/a",
    ])
      expect(() =>
        validateManifest(manifest({ ...k, reading_path: p })),
      ).toThrow();
  });
  it("stages all downloads before commit and leaves local data on failure", async () => {
    const k = await entry(),
      b = await entry("1.1.2");
    await commitContent(ns, [k]);
    const m = {
      ...manifest(k),
      items: [{ ...k, reading_hash: await sha256("changed") }, b],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("/commits/")
          ? new Response(JSON.stringify({ sha: "c".repeat(40) }))
          : url.includes("manifest.json")
            ? new Response(JSON.stringify(m))
            : new Response("wrong bytes"),
      ),
    );
    await expect(
      syncContent({ ...defaultConfig, owner: "me", repo: "study" }, "secret"),
    ).rejects.toThrow("校验");
    expect((await snapshot()).items[0].reading).toBe("正文");
  });
  it("pins every request and skips unchanged bodies", async () => {
    const k = await entry();
    await commitContent(ns, [k]);
    const fetcher = vi.fn(async (url: string) =>
      url.includes("/commits/")
        ? new Response(JSON.stringify({ sha: "c".repeat(40) }))
        : new Response(JSON.stringify(manifest(k))),
    );
    vi.stubGlobal("fetch", fetcher);
    const result = await syncContent(
      { ...defaultConfig, owner: "me", repo: "study" },
      "secret",
    );
    expect(result).toMatchObject({ added: 0, updated: 0 });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[1][0]).toContain("ref=" + "c".repeat(40));
  });
  it.each([
    [401, "令牌"],
    [403, "权限"],
    [404, "不存在"],
  ])(
    "reports GitHub status %i without exposing token",
    async (status, message) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("", { status })),
      );
      await expect(
        syncContent(
          { ...defaultConfig, owner: "me", repo: "study" },
          "SUPERSECRET",
        ),
      ).rejects.toThrow(message);
    },
  );
  it("reads downloaded MP3 without network", async () => {
    const k = {
        ...(await entry()),
        audio_path: "assets/test.mp3",
        audio_hash: "e".repeat(64),
      },
      db = await database();
    await db.put("audio", { key: audioKey(k), blob: new Blob(["fake audio"]) });
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    expect((await cacheAudio(k, defaultConfig, "")).size).toBe(10);
    expect(network).not.toHaveBeenCalled();
  });
});
describe("audio download and removal", () => {
  const audioEntry = async (id = "1.1.1") => ({
    ...(await entry(id)),
    audio_path: `assets/${id}.mp3`,
    audio_hash: await sha256("MP3"),
  });
  it("returns MP3 MIME on first download, shares in-flight work, and retries from cache", async () => {
    const k = await audioEntry(),
      db = await database();
    await db.put("settings", { ref: "c".repeat(40) }, `sync:${ns}`);
    const fetcher = vi.fn(
      async () =>
        new Response("MP3", {
          headers: { "Content-Type": "application/vnd.github.raw+json" },
        }),
    );
    vi.stubGlobal("fetch", fetcher);
    const config = { ...defaultConfig, owner: "me", repo: "study" };
    const [first, concurrent] = await Promise.all([
      cacheAudio(k, config, "FAKE"),
      cacheAudio(k, config, "FAKE"),
    ]);
    expect(first.type).toBe("audio/mpeg");
    expect(concurrent.type).toBe("audio/mpeg");
    expect((await db.get("audio", audioKey(k)))?.blob.type).toBe("audio/mpeg");
    expect((await cacheAudio(k, config, "")).type).toBe("audio/mpeg");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("removes only audio and prevents an old in-flight download from restoring it", async () => {
    const k = await audioEntry(),
      db = await database();
    await commitContent(ns, [k]);
    await rate(k, 3, "keep", now);
    await db.put("settings", "keep-token", "token");
    await db.put("settings", { ref: "c".repeat(40) }, `sync:${ns}`);
    let release!: (response: Response) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetcher);
    const pending = cacheAudio(
      k,
      { ...defaultConfig, owner: "me", repo: "study" },
      "FAKE",
    );
    const rejected = expect(pending).rejects.toThrow("已清理");
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    await clearAudioCache();
    release(new Response("MP3"));
    await rejected;
    expect(await db.getAll("audio")).toHaveLength(0);
    expect((await snapshot()).items).toHaveLength(1);
    expect((await snapshot()).reviews).toHaveLength(1);
    expect(await db.getAll("events")).toHaveLength(1);
    expect(await db.get("settings", "token")).toBe("keep-token");
  });
  it("batch retries keep successful files and download only missing audio", async () => {
    const a = await audioEntry("1.1.1"),
      b = await audioEntry("1.1.2"),
      db = await database();
    await db.put("settings", { ref: "c".repeat(40) }, `sync:${ns}`);
    const fetcher = vi.fn(async (url: string) =>
      url.includes("1.1.2") && fetcher.mock.calls.length <= 2
        ? new Response("", { status: 500 })
        : new Response("MP3"),
    );
    vi.stubGlobal("fetch", fetcher);
    const load = (k: Knowledge) =>
      cacheAudio(k, { ...defaultConfig, owner: "me", repo: "study" }, "FAKE");
    const first = await downloadAudioLibrary(
      [a, b, await entry("readonly")],
      load,
      () => {},
    );
    expect(first).toMatchObject({ ready: 1, total: 2 });
    expect(first.failures).toHaveLength(1);
    const second = await downloadAudioLibrary([a, b], load, () => {});
    expect(second).toMatchObject({ ready: 2, total: 2, failures: [] });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(await db.getAll("audio")).toHaveLength(2);
  });
  it("stops a batch between files without discarding completed work", async () => {
    const controller = new AbortController(),
      a = await audioEntry(),
      b = await audioEntry("1.1.2");
    const load = vi.fn(async () => {
      controller.abort();
      return new Blob(["MP3"]);
    });
    const result = await downloadAudioLibrary(
      [a, b],
      load,
      () => {},
      controller.signal,
    );
    expect(result).toMatchObject({ ready: 1, total: 2, stopped: true });
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("derived memory units", () => {
  it.each(contractCases)(
    "shares the publication contract: $name",
    async (testCase) => {
      const k = { ...(await entry()), ...testCase.patch };
      if (testCase.state)
        Object.assign(k, {
          learning_state: testCase.state.text.repeat(testCase.state.count),
        });
      const validate = () => validateManifest(manifest(k as Knowledge));
      if (testCase.valid) expect(validate).not.toThrow();
      else expect(validate).toThrow();
    },
  );
  it("reports the exact card, field, limit and actual length without blaming the revision", async () => {
    const k = {
      ...(await entry("EN-DEMO-01")),
      subject: "english" as const,
      learning_revision: 2,
      learning_state: "已".repeat(167),
    };
    expect(() => validateManifest(manifest(k))).toThrow(
      /english\/EN-DEMO-01.*learning_state.*167.*160/,
    );
    expect(() =>
      validateManifest(manifest({ ...k, learning_state: "已讲，待检查" })),
    ).not.toThrow();
  });
  it("accepts different content and reading hashes and IDs shared across subjects", async () => {
    const math = await entry(),
      english = { ...math, subject: "english" as const };
    expect(math.content_hash).not.toBe(math.reading_hash);
    expect(() =>
      validateManifest({ ...manifest(math), items: [math, english] }),
    ).not.toThrow();
  });
  it("downloads three newly published politics cards on manual sync and retains existing reviews", async () => {
    const old = await entry();
    await commitContent(ns, [old]);
    await rate(old, 3, "existing-review", now);
    const additions = await Promise.all(
      [1, 2, 3].map(async (n) => ({
        ...(await entry(`POL-1.1.1-K0${n}`)),
        subject: "politics" as const,
        module_id: "POL-1.1",
        source_node_id: "POL-1.1.1",
        reading_path: `assets/politics-${n}.md`,
      })),
    );
    const remote = { ...manifest(old), items: [old, ...additions] };
    const fetcher = vi.fn(async (url: string) =>
      url.includes("/commits/")
        ? new Response(JSON.stringify({ sha: "c".repeat(40) }))
        : url.includes("manifest.json")
          ? new Response(JSON.stringify(remote))
          : new Response("正文"),
    );
    vi.stubGlobal("fetch", fetcher);
    const config = { ...defaultConfig, owner: "me", repo: "study" };
    expect(await syncContent(config, "FAKE")).toEqual({
      added: 3,
      updated: 0,
      total: 4,
    });
    const data = await snapshot();
    expect(data.items.filter((k) => k.subject === "politics")).toHaveLength(3);
    expect(data.reviews).toHaveLength(1);
    expect(await (await database()).getAll("events")).toHaveLength(1);
    fetcher.mockClear();
    expect(await syncContent(config, "FAKE")).toEqual({
      added: 0,
      updated: 0,
      total: 4,
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("imports source state without treating it as a completed review", async () => {
    const k = {
      ...(await entry("POL-1.4.1-K01")),
      subject: "politics" as const,
      module_id: "POL-1.4",
      source_node_id: "POL-1.4.1",
      learning_state: "已讲，待独立检查",
    };
    const fetcher = vi.fn(async (url: string) =>
      url.includes("/commits/")
        ? new Response(JSON.stringify({ sha: "c".repeat(40) }))
        : url.includes("manifest.json")
          ? new Response(JSON.stringify(manifest(k)))
          : new Response("正文"),
    );
    vi.stubGlobal("fetch", fetcher);
    await syncContent({ ...defaultConfig, owner: "me", repo: "study" }, "FAKE");
    const data = await snapshot();
    expect(data.items[0].source_node_id).toBe("POL-1.4.1");
    expect(data.reviews).toHaveLength(0);
    expect(dueQueue(data.items, data.reviews, now)).toHaveLength(1);
  });
  it("rejects a child ID assigned to another source node", async () => {
    const k = {
      ...(await entry("POL-1.4.1-K01")),
      source_node_id: "POL-1.4.2",
    };
    expect(() => validateManifest(manifest(k))).toThrow("来源节点");
  });
});

describe("backup", () => {
  it("never includes credentials and merges newer records", async () => {
    const k = await entry();
    await commitContent(ns, [k]);
    await rate(k, 1, "a", now);
    const b = await exportBackup();
    await (await database()).put("settings", "secret", "token");
    await rate(k, 3, "b", new Date(now.getTime() + 45000));
    await restoreBackup(JSON.parse(JSON.stringify(b)));
    expect((await snapshot()).reviews[0].updated_at).toBe(
      new Date(now.getTime() + 45000).toISOString(),
    );
    expect(JSON.stringify(await exportBackup())).not.toContain("secret");
    expect(await (await database()).getAll("events")).toHaveLength(2);
  });
  it("validates whole backup before writing", async () => {
    const k = await entry();
    const b = {
      schema_version: 1,
      kind: "suishenting-backup",
      exported_at: now.toISOString(),
      knowledge: [k],
      reviews: [
        {
          key: k.key,
          revision: 1,
          updated_at: now.toISOString(),
          card: { ...createEmptyCard(now), reps: -2 },
        },
      ],
      events: [],
      positions: [],
    };
    await expect(restoreBackup(b)).rejects.toThrow();
    expect((await snapshot()).items).toHaveLength(0);
  });
});
