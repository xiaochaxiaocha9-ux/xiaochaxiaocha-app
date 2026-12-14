import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyCard } from "ts-fsrs";
import { webcrypto } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { database } from "./db";
import { syncReviewProgress } from "./progressSync";
import { studyPlan, studyRoundKey, type StudyRound } from "./study";
import { subjects, type Knowledge, type ReviewEvent } from "./domain";
import { rate } from "./review";

const ns="alice/cards/manifest.json";
const subject=subjects[0].id;
const key=(id:string)=>`${ns}::${subject}::${id}`;
const b64=(x:unknown)=>gzipSync(JSON.stringify(x)).toString("base64");
const event=(id:string, at="2026-12-06T11:00:00Z", cardKey=key(id)):ReviewEvent=>
  ({id,key:cardKey,rating:3, at, revision:1,card:createEmptyCard(new Date(at))});
const rev=(e:ReviewEvent)=>({key:e.key,card:e.card,revision:e.revision,updated_at:e.at});
const pack=(events:ReviewEvent[], extra:object={})=>({
  kind:"suishenting-review-progress",schema_version:1,namespace:ns,
  reviews:events.map(rev), events, study_rounds:[], ...extra
});
type Payload=ReturnType<typeof pack>;
const repo={private:true,visibility:"private",full_name:"alice/suishenting-progress",default_branch:"main"};
const json=(o:unknown,status=200)=>Response.json(o,{status});
const sha=(version:number)=>version.toString(16).padStart(40,"0");
beforeEach(()=>{
  vi.stubGlobal("indexedDB",new IDBFactory());
  vi.stubGlobal("crypto",webcrypto);
});
afterEach(()=>vi.unstubAllGlobals());
function mockCloud(remote?:Payload, config:object=repo, conflict?:Payload) {
  let version=1, writes=0, path="";
  const fetcher=vi.fn(async (input:string, options:RequestInit)=>{
    expect(input).toMatch(/^https:\/\/api\.github\.com\/repos\/alice\/suishenting-progress(?:\/contents[/?]|$)/);
    expect(options.redirect).toBe("error");
    if (input.includes("/contents?ref=")) return json([{name:"README.md"}]);
    if (!input.includes("/contents/")) return json(config);
    path=new URL(input).pathname.split("/").at(-1)!;
    if (options.method==="PUT") {
      writes++;
      const body=JSON.parse(options.body as string);
      expect(body.branch).toBe("main");
      if (conflict) {remote=conflict; version++; conflict=undefined; return json({},409);}
      expect(body.sha).toBe(remote ? sha(version) : undefined);
      remote=JSON.parse(gunzipSync(Buffer.from(body.content,"base64")).toString("utf8"));
      version++;
      return json({},201);
    }
    expect(input).toContain("?ref=main");
    return remote ? json({type:"file", path,encoding:"base64",sha:sha(version),content:b64(remote)}) : json({},404);
  });
  vi.stubGlobal("fetch",fetcher);
  return {fetcher, data:()=>remote, writes:()=>writes};
}
const sync=()=>syncReviewProgress(ns,"alice","test-token",new AbortController().signal);
async function seed(e:ReviewEvent) {
  const db=await database();
  await db.put("reviews",rev(e));
  await db.put("events",e);
}
const ids=async()=> (await (await database()).getAll("events")).map(e=>e.id).sort();
describe("private progress sync",()=>{
  it("distinguishes a readable but empty cloud from a successful transfer",async()=>{
    const cloud=mockCloud();
    expect(await sync()).toEqual({cards:0,events:0,empty:true});
    expect(cloud.writes()).toBe(0);
    expect(cloud.fetcher.mock.calls.at(-1)?.[0]).toContain("/contents?ref=main");
    await seed(event("phone"));
    expect(await sync()).toEqual({cards:1,events:1,empty:false});
    vi.stubGlobal("indexedDB",new IDBFactory());
    expect(await sync()).toEqual({cards:1,events:1,empty:false});
    expect(cloud.writes()).toBe(1);
  });
  it.each([401,403,404])("reports access failure %i without sending local records",async status=>{
    await seed(event("offline"));
    const request=vi.fn(async()=>json({},status));
    vi.stubGlobal("fetch",request);
    await expect(sync()).rejects.toThrow(/令牌|无权访问/);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await ids()).toEqual(["offline"]);
  });
  it.each([false,true])("preserves concurrent confirmed cards but not expired passes (expired=%s)",async expired=>{
    const cloud=mockCloud();
    const cards=["A","B","C"].map(id=>({key:key(id),namespace:ns,subject,
      status:"active",learning_revision:1} as Knowledge));
    async function device(index: number, now: Date) {
      const factory = new IDBFactory();
      vi.stubGlobal("indexedDB",factory);
      const db = await database();
      for (const k of cards) await db.put("knowledge", k);
      await rate(cards[index],3,index ? "pc" : "phone",now);
      return factory;
    }
    const phone=await device(0,new Date("2026-12-06T11:00:00Z"));
    await sync();
    const now=new Date(expired ? "2026-12-13T12:00:00Z" : "2026-12-06T12:00:00Z");
    const pc=await device(1,now);
    for (const factory of [pc,phone,pc]) {
      vi.stubGlobal("indexedDB",factory);
      await sync();
      const db=await database();
      const round=await db.get("settings",studyRoundKey(cards[0])) as StudyRound;
      const plan=studyPlan(cards,await db.getAll("reviews"),ns,subject,round,now);
      expect(plan.progress.firstDone).toBe(expired ? 1 : 2);
      expect(await ids()).toEqual(["pc","phone"]);
    }
    expect(cloud.writes()).toBe(2);
  });
  it("uploads old offline reviews, imports them on a second device, and does not upload materials or write again",async()=>{
    const cloud=mockCloud();
    await seed(event("phone"));
    const round:StudyRound={id:"round", namespace:ns,subject,keys:[key("phone")],recent:[key("phone")],recentMisses:[key("phone")],updated_at:"2026-12-06T11:00:00Z"};
    await (await database()).put("settings",round,studyRoundKey(round));
    await (await database()).put("settings","private-secret-not-synced","token");
    await (await database()).put("positions",{key:key("phone"),seconds:53,updated_at:"2026-12-06T11:00:00Z"});
    await sync();
    expect(cloud.writes()).toBe(1);
    expect(cloud.data()?.study_rounds).toEqual([round]);
    expect(Object.keys(cloud.data()!).sort()).toEqual(["events","kind","namespace","reviews","schema_version","study_rounds"]);
    expect(JSON.stringify(cloud.data())).not.toContain("private-secret-not-synced");
    vi.stubGlobal("indexedDB",new IDBFactory());
    expect(await ids()).toEqual([]);
    await sync();
    await sync();
    expect(await ids()).toEqual(["phone"]);
    expect(await (await database()).get("settings",studyRoundKey(round))).toEqual(round);
    expect(cloud.writes()).toBe(1);
  });
  it("carries repeated first-pass misses across devices",async()=>{
    mockCloud();
    const e = event("miss");
    const db = await database();
    await db.put("reviews", {...rev(e), practice: {
      day: "2026-12-06", remaining: 2, ready_at: e.at, round: "round", first_pass_misses: 3,
    }});
    await sync();
    vi.stubGlobal("indexedDB", new IDBFactory());
    await sync();
    expect((await (await database()).get("reviews", e.key))?.practice).toMatchObject({
      remaining: 2, first_pass_misses: 3,
    });
  });
  it("recovers from a simultaneous update without losing either device’s history",async()=>{
    const a=event("phone-a");
    const b=event("pc-b");
    const c=event("other");
    const cloud=mockCloud(pack([a]),repo,pack([a,c]));
    await seed(b);
    await sync();
    expect(await ids()).toEqual(["other","pc-b","phone-a"]);
    expect(cloud.data()!.events.map(e=>e.id)).toEqual(["other","pc-b","phone-a"]);
    expect(cloud.writes()).toBe(2);
  });
  it("retains both rating events but keeps the latest schedule for the same revision",async()=>{
    const old=event("old","2026-12-06T10:00:00Z",key("same"));
    const next=event("new","2026-12-06T11:00:00Z",key("same"));
    const cloud=mockCloud(pack([old]));
    await seed(next);
    await sync();
    expect(await ids()).toEqual(["new","old"]);
    expect(cloud.data()!.reviews).toEqual([JSON.parse(JSON.stringify(rev(next)))]);
  });
  it.each([false, true])("preserves pending practice from two distinct offline rounds (reverse=%s)", async reverse => {
    const a = event("phone", "2026-12-06T10:00:00Z");
    const b = event("pc", "2026-12-06T11:00:00Z");
    const round = (e: ReviewEvent): StudyRound => ({
      id: e.id, namespace: ns, subject, keys: [e.key], recent: [e.key], updated_at: e.at,
    });
    const review = (e: ReviewEvent) => ({...rev(e), practice: {
      day: "2026-12-06", remaining: 2 as const, ready_at: e.at, round: e.id,
    }});
    const [first, second] = reverse ? [b,a] : [a,b];
    const cloud = mockCloud(pack([first],{reviews:[review(first)],study_rounds:[round(first)]}));
    const db = await database();
    await db.put("events",second);
    await db.put("reviews",review(second));
    await db.put("settings",round(second),studyRoundKey(round(second)));
    await sync();
    expect(await ids()).toEqual(["pc","phone"]);
    expect((await db.getAll("reviews")).map(r=>[r.practice?.round,r.practice?.remaining]))
      .toEqual([["pc",2],["pc",2]]);
    const merged = await db.get("settings",studyRoundKey(round(b))) as StudyRound;
    expect(merged.id).toBe("pc");
    expect(merged.keys).toEqual([b.key,a.key]);
    await sync();
    expect(cloud.writes()).toBe(1);
  });
  it("keeps local data and does not write to an unapproved or public repo",async()=>{
    const cloud=mockCloud(undefined,{...repo,private:false,visibility:"public"});
    await seed(event("local"));
    await expect(sync()).rejects.toThrow("独立私有仓库");
    expect(cloud.fetcher).toHaveBeenCalledTimes(1);
    expect(await ids()).toEqual(["local"]);
  });
  it("rejects other-namespace and malformed progress without modifying the local database",async()=>{
    await seed(event("local"));
    for (const bad of [pack([event("other",undefined,"some-other-space::"+subject+"::id")]),
      pack([event("bad")],{reviews:[{...rev(event("bad")),revision:-1}]})]) {
      const cloud=mockCloud(bad);
      await expect(sync()).rejects.toThrow();
      expect(cloud.writes()).toBe(0);
      expect(await ids()).toEqual(["local"]);
    }
  });
  it("preserves local reviews on a network failure and uploads them on later retry",async()=>{
    await seed(event("offline"));
    vi.stubGlobal("fetch",vi.fn().mockRejectedValue(new TypeError("offline")));
    await expect(sync()).rejects.toThrow();
    expect(await ids()).toEqual(["offline"]);
    const cloud=mockCloud();
    await sync();
    expect(cloud.data()?.events.map(e=>e.id)).toEqual(["offline"]);
  });
});
