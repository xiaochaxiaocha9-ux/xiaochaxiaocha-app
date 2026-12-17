import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Headphones,
  House,
  Network,
  Settings,
  ArrowUpRight,
  ArrowLeft,
  ChevronRight,
  Play,
  Download,
  RefreshCw,
  Search,
  Check,
  Cloud,
  WifiOff,
  Moon,
  Sun,
  Pause,
  CheckCircle2,
  ShieldCheck,
  FileDown,
  Upload,
} from "lucide-react";
import { RecallActions, type RecallPhase } from "./RecallActions";
import { Toast } from "./Toast";
import {
  OptionDistributionEntry,
  OptionDistributionPage,
  isOptionDistributionPage,
  type OptionDistributionRoute,
} from "./OptionDistribution";
import { pickNext, studyPlan, studyRoundKey, type StudyRound } from "./study";
import { database, snapshot, setting, putSetting, audioKey } from "./db";
import {
  subjects,
  defaultConfig,
  namespaceOf,
  active,
  due,
  reviewDue,
  type Config,
  type Knowledge,
  type Subject,
  type Review,
} from "./domain";
import { seedDemo } from "./demo";
import { rate } from "./review";
import {
  syncContent,
  cacheAudio,
  checkVersion,
  validateConfig,
  clearAudioCache,
} from "./github";
import { downloadAudioLibrary } from "./audio-download";
import { exportBackup, restoreBackup } from "./backup";
import { ProgressShortcut, ReviewProgressPanel, useReviewProgress } from "./ReviewProgress";
import { PROGRESS_DIRTY } from "./progressSync";
import { usePlayer } from "./player";
import { PlaybackControls } from "./PlaybackControls";
import { subjectPlaylist } from "./playback";
import {
  listeningSessions,
  listeningTotals,
  listeningTime,
  type ListeningSession,
} from "./listening";
const mainPages = ["home", "map", "subject", "read", "player", "review", "settings"] as const;
type Page = (typeof mainPages)[number] | OptionDistributionRoute;
const MindMap = lazy(() => import("./MindMap"));
const MaskedMarkdown = lazy(() => import("./MaskedMarkdown").then(m => ({ default: m.MaskedMarkdown })));
const dateText = (s: string | Date) =>
  new Date(s).toLocaleString("zh-CN", {
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
export default function App() {
  const [page, setPage] = useState<Page>("home"),
    [mapSubject, setMapSubject] = useState<Subject>("environment"),
    [fromMap, setFromMap] = useState<string>(),
    [subject, setSubject] = useState("politics"),
    [selected, setSelected] = useState<string>(),
    [items, setItems] = useState<Knowledge[]>([]),
    [reviews, setReviews] = useState<Review[]>([]),
    [rounds, setRounds] = useState<StudyRound[]>([]),
    [cached, setCached] = useState(new Set<string>()),
    [config, setConfig] = useState<Config>(defaultConfig),
    [token, setToken] = useState(""),
    [namespace, setNamespace] = useState("demo"),
    [ready, setReady] = useState(false),
    [busy, setBusy] = useState(false),
    [rating, setRating] = useState(false),
    [recallPhase, setRecallPhase] = useState<RecallPhase>("hidden"),
    [tick, setTick] = useState(Date.now()),
    [notice, setNotice] = useState(""),
    [search, setSearch] = useState(""),
    [filter, setFilter] = useState("all"),
    [reviewSubject, setReviewSubject] = useState("all"),
    [listening, setListening] = useState<ListeningSession[]>([]),
    [theme, setTheme] = useState("system"),
    [reviewMode, setReviewMode] = useState(false),
    [last, setLast] = useState<string>(),
    [syncInfo, setSyncInfo] = useState("点击同步获取最新资料"),
    [syncAt, setSyncAt] = useState<string>(),
    [syncing, setSyncing] = useState(false),
    [syncError, setSyncError] = useState(false),
    [hasNewContent, setHasNewContent] = useState(false),
    [audioDownloading, setAudioDownloading] = useState(false),
    [audioInfo, setAudioInfo] = useState(""),
    [updateReady, setUpdateReady] = useState(false);
  const file = useRef<HTMLInputElement>(null),
    ratingLock = useRef(false),
    advanceLock = useRef(false),
    attemptId = useRef(""),
    contentRef = useRef<string | undefined>(undefined),
    busyLock = useRef(false),
    downloadAbort = useRef<AbortController | null>(null),
    init = useRef(false),
    selectedRef = useRef(selected);
  selectedRef.current = selected;
  const report = (s: string) => setNotice(s);
  const refreshStatistics = async () => setListening(await listeningSessions());
  const chooseReviewSubject = (value: string) => {
    setReviewSubject(value);
    void putSetting("review-subject", value).catch(() =>
      report("复习科目偏好未能保存"),
    );
  };
  const refresh = async () => {
    const data = await snapshot();
    setItems(data.items);
    setReviews(data.reviews);
    setRounds(data.rounds);
    const db = await database();
    setCached(new Set(await db.getAllKeys("audio")));
    await refreshStatistics();
  };
  const progress = useReviewProgress(namespace, refresh);
  const player = usePlayer(
    config,
    token,
    report,
    () => {
      void refresh();
    },
    (k) => {
      if (selected !== k.key) {
        setRecallPhase("hidden");
        attemptId.current = crypto.randomUUID();
      }
      setSelected(k.key);
      setSubject(k.subject);
      setLast(k.key);
      void putSetting("last", k.key);
      if (selected !== k.key && (page === "read" || page === "player"))
        window.scrollTo(0, 0);
    },
    () => {
      void refreshStatistics();
    },
  );
  const go = (p: Page) => {
    if (p === "player") {
      const k =
        player.current ||
        items.find((x) => x.key === last && x.audio_path) ||
        items.find(
          (x) => x.namespace === namespace && active(x) && x.audio_path,
        );
      if (k) {
        setRecallPhase("hidden");
        setSelected(k.key);
        setSubject(k.subject);
        setReviewMode(false);
        p = "read";
      } else p = "review";
    }
    location.hash = p;
    setPage(p);
    window.scrollTo(0, 0);
  };
  const progressShortcut = namespace !== "demo" && (
    <ProgressShortcut progress={progress} configure={() => {
      go("settings");
      requestAnimationFrame(() => document.getElementById("progress-settings")?.scrollIntoView());
    }} />
  );
  const open = (k: Knowledge, mode = false) => {
    setFromMap(undefined);
    attemptId.current = crypto.randomUUID();
    setRecallPhase("hidden");
    setSelected(k.key);
    setSubject(k.subject);
    setReviewMode(mode);
    setLast(k.key);
    void putSetting("last", k.key);
    go("read");
  };
  useEffect(() => {
    const listener = () => {
      const p = location.hash.slice(1);
      const page = mainPages.find((route) => route === p);
      if (page) setPage(page);
      else if (isOptionDistributionPage(p)) setPage(p);
    };
    window.addEventListener("hashchange", listener);
    listener();
    const update = () => setUpdateReady(true);
    window.addEventListener("app-update-ready", update);
    if (!init.current) {
      init.current = true;
      void (async () => {
        try {
          await seedDemo();
          await refresh();
          const c = await setting("config", defaultConfig),
            ns = await setting("namespace", "demo"),
            t = await setting("theme", "system"),
            savedToken = c.rememberToken ? await setting("token", "") : "";
          const lastKey = await setting<string | undefined>("last", undefined);
          const savedReviewSubject = await setting(
            "review-subject",
            lastKey?.split("::")[1] || "all",
          );
          if (
            savedReviewSubject === "all" ||
            subjects.some((s) => s.id === savedReviewSubject)
          )
            setReviewSubject(savedReviewSubject);
          setConfig(c);
          setNamespace(ns);
          setToken(savedToken);
          setTheme(t);
          setLast(lastKey);
          setSelected(lastKey);
          if (lastKey) {
            const s = lastKey.split("::")[1];
            if (subjects.some((x) => x.id === s)) setSubject(s);
          }
          setReady(true);
          if (c.checkOnOpen && c.owner && c.repo && navigator.onLine) {
            try {
              const remote = await checkVersion(c, savedToken),
                old = await setting<{ revision?: string }>(
                  "sync:" + namespaceOf(c),
                  {},
                );
              if (old.revision !== remote.manifest.revision) {
                setHasNewContent(true);
                report("发现新资料，点击顶部“同步资料”即可下载");
              }
            } catch (e) {
              report(e instanceof Error ? e.message : "版本检查失败");
            }
          }
        } catch (e) {
          report(
            e instanceof Error
              ? e.message
              : "初始化失败，请检查浏览器是否允许本地存储",
          );
        }
      })();
    }
    return () => {
      window.removeEventListener("hashchange", listener);
      window.removeEventListener("app-update-ready", update);
    };
  }, []);
  useEffect(() => {
    let cancelled = false;
    void setting<{ at?: string }>("sync:" + namespace, {}).then((s) => {
      if (!cancelled) setSyncAt(s.at);
    });
    return () => {
      cancelled = true;
    };
  }, [namespace]);
  useEffect(() => {
    if (ready && page === "player") go("player");
  }, [ready, page]);
  useEffect(() => {
    const mq = matchMedia("(prefers-color-scheme: dark)"),
      apply = () => {
        document.documentElement.dataset.theme =
          theme === "system" ? (mq.matches ? "dark" : "light") : theme;
      };
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [theme]);
  useEffect(() => {
    const tick = setInterval(() => {
      setTick(Date.now());
    }, 1000);
    return () => clearInterval(tick);
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 8500);
    return () => clearTimeout(timer);
  }, [notice]);
  const visible = useMemo(() => items.filter((k) => k.namespace === namespace && active(k)), [items, namespace]),
    listeningStats = useMemo(() => listeningTotals(listening, namespace), [listening, namespace]),
    reviewMap = new Map(reviews.map((r) => [r.key, r])),
    current = items.find((k) => k.key === selected),
    subjectInfo = subjects.find((s) => s.id === subject)!,
    subjectItems = visible.filter((k) => k.subject === subject),
    lastItem = visible.find((k) => k.key === last);
  const reading = ready && page === "read" && current;
  const currentReview = current && reviewMap.get(current.key);
  const practice = currentReview?.revision === current?.learning_revision
    ? currentReview?.practice
    : undefined;
  const studyPlans = useMemo(() => {
    const stored = new Map(rounds.map(round => [studyRoundKey(round), round]));
    return new Map(subjects.map(({ id }) => [id, studyPlan(visible, reviews, namespace, id,
      stored.get(studyRoundKey({ namespace, subject: id })), new Date(tick))]));
  }, [visible, reviews, namespace, rounds, tick]);
  const queue = [...studyPlans.values()].flatMap(plan => plan.pending);
  const reviewPlans = subjects.filter(({ id }) => reviewSubject === "all" || id === reviewSubject)
    .map(subject => ({ subject, plan: studyPlans.get(subject.id)! }));
  const currentPlan = current?.namespace === namespace ? studyPlans.get(current.subject) : undefined;
  const currentRoundEntry = currentPlan?.states.find(({ card }) => card.key === current?.key);
  const recordedPractice = currentRoundEntry ? currentRoundEntry.practice : practice;
  const recallReady = Boolean(current && currentPlan?.rateable.has(current.key));
  const recallHint = !currentPlan || !current ? "" : recallReady ? "先回想，再揭示"
    : currentRoundEntry?.practice?.remaining === 1 && currentPlan.phase === 1 ? "已过 1 遍 · 等本科第一遍完成"
    : currentRoundEntry?.practice?.remaining
      ? `${Math.max(1, Math.ceil((Date.parse(currentRoundEntry.practice.ready_at) - tick) / 1000))} 秒后可重试，也可先复习同科其他卡`
    : "这张卡暂未安排复习";
  contentRef.current = current?.content_hash;
  useLayoutEffect(() => {
    setRecallPhase("hidden");
    attemptId.current = crypto.randomUUID();
  }, [selected, current?.content_hash]);
  useEffect(() => {
    if (ready)
      void player.prepareCached(items.filter((k) => k.namespace === namespace));
  }, [ready, items, namespace]);
  const locked = (work: () => Promise<void>) => {
    if (busyLock.current) return;
    busyLock.current = true;
    setBusy(true);
    void work()
      .catch((e) => report(e instanceof Error ? e.message : "操作失败"))
      .finally(() => {
        busyLock.current = false;
        setBusy(false);
      });
  };
  const download = async (k: Knowledge) => {
    await cacheAudio(k, config, token);
    await refresh();
  };
  const downloadAll = () =>
    locked(async () => {
      const list = visible.filter((k) => k.audio_path);
      if (!list.length) {
        report("当前没有可下载音频，请先同步资料");
        return;
      }
      const abort = new AbortController();
      downloadAbort.current = abort;
      setAudioDownloading(true);
      try {
        const result = await downloadAudioLibrary(
          list,
          (k) => cacheAudio(k, config, token),
          (p) =>
            setAudioInfo(
              `已准备 ${p.ready}/${p.total} 段音频${p.failed ? ` · 失败 ${p.failed}` : ""}${p.title ? ` · ${p.title}` : ""}`,
            ),
          abort.signal,
        );
        await player.prepareCached(list);
        await refresh();
        const message = `${result.stopped ? "已停止下载" : result.ready === result.total ? "全部音频已下载，可离线收听" : "音频尚未全部下载"} · ${result.ready}/${result.total}${result.failures.length ? ` · ${result.failures[0]}` : ""}`;
        setAudioInfo(message);
        report(message);
      } finally {
        downloadAbort.current = null;
        setAudioDownloading(false);
      }
    });
  const downloadButtons = (
    <>
      <button
        className="secondary"
        disabled={busy || !visible.some((k) => k.audio_path)}
        onClick={downloadAll}
      >
        <Download size={17} />
        {audioDownloading ? "正在下载音频…" : "下载全部音频"}
      </button>
      {audioDownloading && (
        <button
          className="text-button"
          onClick={() => {
            downloadAbort.current?.abort();
            setAudioInfo("正在停止；当前文件处理完后保留已下载音频");
          }}
        >
          停止下载
        </button>
      )}
    </>
  );
  const chapterOf = (k: Knowledge) =>
    visible
      .filter(
        (x) =>
          x.subject === k.subject &&
          x.module_id === k.module_id &&
          x.chapter === k.chapter,
      )
      .sort((a, b) => a.order - b.order);
  const listen = (k: Knowledge) => {
    if (page !== "read" || selected !== k.key) open(k);
    void player.start(k, subjectPlaylist(visible, k));
  };
  const saveRecall = async (value: 1 | 3) => {
    if (!current || ratingLock.current) return false;
    ratingLock.current = true;
    setRating(true);
    try {
      const operation = attemptId.current || (attemptId.current = crypto.randomUUID());
      const did = await rate(current, value, operation);
      if (did) window.dispatchEvent(new Event(PROGRESS_DIRTY));
      const previousEvent = !did ? await (await database()).get("events", operation) : undefined;
      await refresh();
      if (previousEvent?.key === current.key && previousEvent.rating === value) return true;
      if (!did) report("这次自评未重复计入，请查看当前卡片的复习状态");
      return did;
    } catch {
      report("记录保存失败，请检查本机存储后重试");
      return false;
    } finally {
      setRating(false);
      ratingLock.current = false;
    }
  };
  const forget = async () => {
    if (advanceLock.current) return;
    const key = current?.key;
    const hash = current?.content_hash;
    if (await saveRecall(1)) {
      if (selectedRef.current === key && contentRef.current === hash) setRecallPhase("forgotten");
    }
  };
  const nextCard = async () => {
    if (!current || ratingLock.current || advanceLock.current || recallPhase === "hidden") return;
    advanceLock.current = true;
    try {
      const key = current.key;
      const hash = current.content_hash;
      if (recallPhase === "remembered" && !await saveRecall(3)) return;
      if (selectedRef.current !== key || contentRef.current !== hash) return;
      const data = await snapshot();
      const round = data.rounds.find(r => studyRoundKey(r) === studyRoundKey(current));
      const plan = studyPlan(data.items, data.reviews, current.namespace, current.subject, round);
      const next = pickNext(plan, key);
      const wasPlaying = player.playing;
      if (wasPlaying) player.toggle();
      if (next) {
        open(next, true);
        if (wasPlaying && next.audio_path) void player.start(next, subjectPlaylist(visible, next));
      } else {
        chooseReviewSubject(current.subject);
        go("review");
        report(plan.pending.length
          ? "待复现卡片稍后可继续，当前可先自由听读" : `本科本轮已过 ${plan.progress.passes} 遍`);
      }
    } catch {
      report("下一张加载失败，记录已保留，请重试");
    } finally {
      advanceLock.current = false;
    }
  };
  const saveConfig = async () => {
    validateConfig(config);
    await putSetting("config", config);
    await putSetting("token", config.rememberToken ? token : "");
    report("连接设置已保存在本机");
  };
  const synchronize = () =>
    locked(async () => {
      setSyncError(false);
      if (!config.owner || !config.repo || !token.trim()) {
        const msg = "请先在设置中填写私人仓库和只读令牌，再点击同步资料";
        setSyncInfo(msg);
        setSyncError(true);
        report(msg);
        go("settings");
        return;
      }
      setSyncing(true);
      try {
        await saveConfig();
        setSyncInfo("正在连接 GitHub…");
        const result = await syncContent(config, token, setSyncInfo);
        const ns = namespaceOf(config);
        await putSetting("namespace", ns);
        setNamespace(ns);
        await refresh();
        setSyncAt(new Date().toISOString());
        setHasNewContent(false);
        const msg = `同步成功 · 新增 ${result.added} · 更新 ${result.updated} · 共 ${result.total} 条`;
        setSyncInfo(msg);
        report(msg);
      } catch (e) {
        setSyncError(true);
        setSyncInfo(
          `同步失败：${e instanceof Error ? e.message : "请稍后重试"}。已有资料仍可使用。`,
        );
        throw e;
      } finally {
        setSyncing(false);
      }
    });
  const backup = () =>
    locked(async () => {
      await player.flushListening();
      const data = JSON.stringify(await exportBackup(), null, 2),
        url = URL.createObjectURL(
          new Blob([data], { type: "application/json" }),
        ),
        a = document.createElement("a");
      a.href = url;
      a.download = `随身听备份-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      await putSetting("backup-at", new Date().toISOString());
      report("备份已导出，请保存到“文件”或 iCloud Drive");
    });
  const row = (k: Knowledge, mode = false) => {
    const r = reviewMap.get(k.key),
      isDue = due(k, r);
    return (
      <button className="knowledge-row" key={k.key} onClick={() => open(k, mode)}>
        <span className="row-icon">
          <BookOpen size={19} />
        </span>
        <span className="row-copy">
          <strong>{k.title}</strong>
          <small>
            {k.knowledge_id} ·{" "}
            {r
              ? r.revision !== k.learning_revision
                ? "内容已变更 · 需要重新学习"
                : r.practice?.remaining
                  ? r.practice.remaining === 2 ? "第一遍 · 待复现" : "已过 1 遍 · 待第二遍"
                  : isDue
                  ? "已到复习时间"
                  : `下次 ${dateText(reviewDue(r))}`
              : "尚未复习"}
          </small>
        </span>
        <span
          className={
            "audio-badge " + (cached.has(audioKey(k)) ? "downloaded" : "")
          }
        >
          {k.audio_path ? (
            cached.has(audioKey(k)) ? (
              <Check size={15} />
            ) : (
              <Headphones size={15} />
            )
          ) : (
            "阅读"
          )}
        </span>
        <ChevronRight size={16} />
      </button>
    );
  };
  const nav = [
    { id: "home", name: "首页", icon: House },
    { id: "map", name: "导图", icon: Network },
    { id: "review", name: "听读复习", icon: Headphones },
    { id: "settings", name: "设置", icon: Settings },
  ] as const;
  const miniTrack = ready && page !== "read" && page !== "player"
    ? player.current
    : undefined;
  return (
    <div className={miniTrack ? "shell has-mini" : "shell"}>
      {page === "home" && (
        <div className="petals" aria-hidden="true">
          {Array.from({ length: 7 }, (_, i) => (
            <span
              key={i}
              className="petal"
              style={{
                left: `${6 + i * 14}%`,
                animationDelay: `${-i * 2.3}s`,
                animationDuration: `${13 + (i % 3) * 4}s`,
              }}
            />
          ))}
        </div>
      )}
      <aside className="desktop-side">
        <a className="brand" href="#home" onClick={() => go("home")}>
          <span className="brand-mark">
            <Headphones size={25} />
          </span>
          <span>
            随身听<small>把知识，带在身边</small>
          </span>
        </a>
        <div className="sidebar-label">我的学习空间</div>
        {nav.map((n) => (
          <button
            key={n.id}
            className={"side-nav " + ((page === n.id || (n.id === "review" && page === "read")) ? "chosen" : "")}
            onClick={() => go(n.id)}
          >
            <n.icon size={19} />
            {n.name}
            {n.id === "review" && queue.length > 0 && <i>{queue.length}</i>}
          </button>
        ))}
        <div className="side-bottom">
          <p>
            每一次回想
            <br />
            都让知识更清晰。
          </p>
          <small>自评记录不等于独立掌握证据</small>
        </div>
      </aside>
      <main className={reading ? "recall-page" : undefined}>
        <header className="topbar">
          <a className="mobile-brand" href="#home">
            <Headphones size={22} />
            随身听
          </a>
          <span className="desktop-crumb">
            我的学习空间 <span>/</span>{" "}
            {page === "home"
              ? "概览"
              : page === "map" ? "知识导图"
              : page === "settings"
                ? "设置"
                : page === "review"
                  ? "听读复习"
                  : page === "player"
                    ? "随身听"
                    : isOptionDistributionPage(page)
                      ? "选项分布"
                      : "知识资料"}
          </span>
          <div className="top-actions">
            <span className="connection">
              {navigator.onLine ? <Cloud size={15} /> : <WifiOff size={15} />}{" "}
              {namespace === "demo" ? "演示空间" : "私人资料"}
            </span>
            <button
              className="primary sync-top-button"
              disabled={busy || !ready}
              onClick={synchronize}
            >
              <RefreshCw size={16} className={syncing ? "spin" : ""} />
              {syncing ? "同步中…" : "同步资料"}
              {hasNewContent && (
                <span className="sync-new-dot" aria-label="有新资料" />
              )}
            </button>
            <button
              className="icon-button"
              title="切换深色模式"
              aria-label="切换深色模式"
              onClick={() => {
                const t =
                  document.documentElement.dataset.theme === "dark"
                    ? "light"
                    : "dark";
                setTheme(t);
                void putSetting("theme", t);
              }}
            >
              {theme === "dark" ? <Sun size={18} /> : <Moon size={18} />}
            </button>
          </div>
        </header>
        <Toast message={notice} updateReady={updateReady} close={() => setNotice("")}
          apply={() => {
            if (player.playing) player.toggle();
            window.dispatchEvent(new Event("app-apply-update"));
          }} />
        {!ready ? (
          <div className="empty">
            <RefreshCw />
            正在准备本地资料…
          </div>
        ) : (
          <div
            className={
              (page === "map" ? "content map-content" : "content") +
              (page === "subject" || page === "read" ? " " + subjectInfo.color : "")
            }
          >
            {page === "home" && (
              <>
                <div className="page-heading">
                  <div>
                    <h1>
                      让知识，慢慢变熟悉。
                    </h1>
                    <p className="subtitle">
                      阅读、听一听，或花几分钟回想。按你的节奏来。
                    </p>
                  </div>
                  <span className="date-label">
                    {new Date().toLocaleDateString("zh-CN", {
                      month: "long",
                      day: "numeric",
                      weekday: "long",
                    })}
                  </span>
                </div>
                <section className="panel sync-panel" aria-label="资料同步">
                  <div className="sync-panel-copy">
                    <strong>
                      {hasNewContent
                        ? "发现新资料，点击同步下载"
                        : "学习资料同步"}
                    </strong>
                    <p>
                      新发布的知识点需要点击同步下载；重新打开应用会先显示本机资料。
                    </p>
                    <small>
                      {namespace === "demo"
                        ? "当前显示演示资料"
                        : `本机已导入 ${visible.length} 条资料`}
                      {syncAt
                        ? ` · 上次同步 ${dateText(syncAt)}`
                        : " · 尚未同步私人资料"}
                    </small>
                  </div>
                  <button
                    className="primary"
                    disabled={busy}
                    onClick={synchronize}
                  >
                    <RefreshCw size={18} className={syncing ? "spin" : ""} />
                    {syncing ? "正在同步…" : "同步资料"}
                  </button>
                  <p
                    className={"sync-result" + (syncError ? " sync-error" : "")}
                    role="status"
                  >
                    {syncInfo}
                  </p>
                  {downloadButtons}
                  {audioInfo && (
                    <p className="sync-result" role="status">
                      {audioInfo}
                    </p>
                  )}
                  {progressShortcut}
                </section>
                <div className="study-hero">
                  <section className="review-hero">
                    <span className="wax" aria-hidden="true">听</span>
                    <div className="hero-count">
                      {queue.length}
                      <span>个知识点等待回想</span>
                    </div>
                    <p>
                      同科随机回想，阅读和收听在同一张卡片。
                      <br />
                      先选「记得／不记得」，揭示后核对。
                    </p>
                    <button
                      className="light-button"
                      onClick={() => go("review")}
                    >
                      开始听读复习 <ArrowUpRight size={18} />
                    </button>
                  </section>

                </div>
                <div className="section-heading">
                  <div>
                    <h2>我的四科</h2>
                    <p>
                      累计收听 {listeningTime(listeningStats.total)} ·
                      从本版本开始记录实际收听时间
                    </p>
                  </div>
                  <span className="subtle">{visible.length} 个知识点</span>
                </div>
                <div className="subjects-grid">
                  {subjects.map((s) => {
                    const list = visible.filter((k) => k.subject === s.id),
                      count = queue.filter((k) => k.subject === s.id).length;
                    return (
                      <button
                        key={s.id}
                        className={"subject-card " + s.color}
                        onClick={() => {
                          setSubject(s.id);
                          setSearch("");
                          setFilter("all");
                          go("subject");
                        }}
                      >
                        <span className="subject-letter">{s.short}</span>
                        <span className="subject-main">
                          <strong className="subject-name">{s.name}</strong>
                          <span className="subject-meta">
                            {list.length} 个知识点 · 累计收听{" "}
                            {listeningTime(
                              listeningStats.bySubject.get(s.id) || 0,
                            )}
                          </span>
                        </span>
                        <span className={"subject-due" + (count ? "" : " zero")}>
                          <b>{count}</b>
                          <small>待复习</small>
                        </span>
                      </button>
                    );
                  })}
                </div>
                <div className="section-heading">
                  <div>
                    <h2>接着上次的节奏</h2>
                    <p>自由浏览，无需每次都评价。</p>
                  </div>
                  <BookOpen size={20} />
                </div>
                <section className="panel continue-panel">
                  {lastItem ? (
                    row(lastItem)
                  ) : visible[0] ? (
                    row(visible[0])
                  ) : (
                    <div className="empty">在设置中同步你的第一份资料</div>
                  )}
                </section>
                {namespace === "demo" && (
                  <div className="demo-note">
                    <ShieldCheck size={17} />
                    <span>
                      当前为虚拟演示资料，不代表你的学习或掌握进度。
                      <button onClick={() => go("settings")}>
                        连接私人仓库 <ChevronRight size={14} />
                      </button>
                    </span>
                  </div>
                )}
                <OptionDistributionEntry onOpen={() => go("option-distribution")} />
              </>
            )}
            {isOptionDistributionPage(page) && (
              <OptionDistributionPage route={page} onNavigate={go} />
            )}
            {page === "map" && (
              <Suspense fallback={<p>正在展开导图…</p>}>
                <MindMap key={JSON.stringify([namespace,mapSubject])} items={visible}
                  namespace={namespace} reviews={reviews} subject={mapSubject}
                  changeSubject={s => { setFromMap(undefined); setMapSubject(s); }}
                  initial={fromMap}
                  read={k => { open(k); setFromMap(k.key); }} />
              </Suspense>
            )}
            {page === "subject" && (
              <>
                <button className="back" onClick={() => go("home")}>
                  <ArrowLeft size={17} />
                  我的四科
                </button>
                <div className="page-heading">
                  <div>
                    <h1>{subjectInfo.name}</h1>
                    <p className="subtitle">
                      累计收听{" "}
                      {listeningTime(
                        listeningStats.bySubject.get(subject) || 0,
                      )}{" "}
                      · 按模块与章节自由听读。
                    </p>
                  </div>
                </div>
                <button className="secondary mm-entry" onClick={() => {
                  setMapSubject(subjectInfo.id);
                  setFromMap(undefined);
                  go("map");
                }}><Network size={17}/>知识导图<ChevronRight size={16}/></button>
                <div className="search-box">
                  <Search size={18} />
                  <input
                    aria-label="搜索标题和正文"
                    placeholder="搜索标题或正文…"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </div>
                <div className="tabs">
                  {[
                    ["all", "全部资料"],
                    ["new", "尚未复习"],
                    ["due", "到期复习"],
                  ].map(([v, n]) => (
                    <button
                      key={v}
                      className={filter === v ? "active" : ""}
                      onClick={() => setFilter(v)}
                    >
                      {n}
                    </button>
                  ))}
                </div>
                {(() => {
                  const filtered = subjectItems.filter(
                    (k) =>
                      (k.title + k.reading)
                        .toLowerCase()
                        .includes(search.toLowerCase()) &&
                      (filter === "all" ||
                        (filter === "new" && !reviewMap.has(k.key)) ||
                        (filter === "due" &&
                          !!reviewMap.get(k.key) &&
                          due(k, reviewMap.get(k.key)))),
                  );
                  const modules = [
                    ...new Set(filtered.map((k) => k.module_id)),
                  ];
                  return modules.length ? (
                    modules.map((m) => (
                      <section key={m} className="module">
                        <h2>
                          {
                            filtered.find((k) => k.module_id === m)!
                              .module_title
                          }
                          <small>{m}</small>
                        </h2>
                        {[
                          ...new Set(
                            filtered
                              .filter((k) => k.module_id === m)
                              .map((k) => k.chapter),
                          ),
                        ].map((ch) => {
                          const list = filtered
                            .filter(
                              (k) => k.module_id === m && k.chapter === ch,
                            )
                            .sort((a, b) => a.order - b.order);
                          return (
                            <div className="panel" key={ch}>
                              <div className="chapter-heading">
                                <strong>{ch}</strong>
                                <div>
                                  <button
                                    className="text-button"
                                    disabled={
                                      busy || !list.some((k) => k.audio_path)
                                    }
                                    onClick={() =>
                                      locked(async () => {
                                        for (const k of list.filter(
                                          (k) => k.audio_path,
                                        ))
                                          await download(k);
                                        report("本章音频已下载，可离线播放");
                                      })
                                    }
                                  >
                                    <Download size={15} />
                                    缓存本章
                                  </button>
                                  <button
                                    className="text-button"
                                    onClick={() => {
                                      const k = list.find((k) => k.audio_path);
                                      if (k) {
                                        player.changeMode("next");
                                        listen(k);
                                      } else report("本章仅提供阅读");
                                    }}
                                  >
                                    <Play size={15} />
                                    连续听
                                  </button>
                                </div>
                              </div>
                              {list.map(k => row(k))}
                            </div>
                          );
                        })}
                      </section>
                    ))
                  ) : (
                    <div className="empty">
                      <Search />
                      没有匹配的知识点
                    </div>
                  );
                })()}
              </>
            )}
            {page === "review" && (
              <>
                {lastItem && reviewPlans.some(({ plan }) => plan.eligible.has(lastItem.key)) && (
                  <button className="secondary" onClick={() => open(lastItem, true)}>继续上次 · {lastItem.title}</button>
                )}
                <div className="page-heading">
                  <div>
                    <h1>听一听，也回想一下。</h1>
                    <p className="subtitle">
                      同科随机 · 确认记对才算过一遍
                    </p>
                  </div>
                  <div className="count-label">
                    {reviewPlans.reduce((sum, { plan }) => sum + plan.pending.length, 0)}
                    <small>待复习</small>
                  </div>
                </div>
                <div className="tabs">
                  <button
                    className={reviewSubject === "all" ? "active" : ""}
                    onClick={() => chooseReviewSubject("all")}
                  >
                    全部
                  </button>
                  {subjects.map((s) => (
                    <button
                      key={s.id}
                      className={reviewSubject === s.id ? "active" : ""}
                      onClick={() => chooseReviewSubject(s.id)}
                    >
                      {s.name}
                    </button>
                  ))}
                </div>
                {progressShortcut}
                {reviewPlans.filter(({ plan }) => plan.progress.total > 0).map(({ subject, plan: { progress } }) => (
                  <p className="help" key={subject.id}>
                    <strong>{subject.name} · 已过 {progress.passes} 遍</strong>
                    {` · 第一遍 ${progress.firstDone}/${progress.total}`}
                    {progress.secondDue > 0 && ` · 第二遍 ${progress.secondDone}/${progress.secondDue}`}
                  </p>
                ))}
                {(() => {
                  const list = reviewPlans.flatMap(({ plan }) => plan.pending);
                  const nextPlan = reviewPlans.find(({ plan }) => plan.preferred.length);
                  const nextAt = Math.min(...reviewPlans.map(({ plan }) => plan.nextAt ?? Infinity));
                  return list.length ? (
                    <>
                      <button
                        className="primary large"
                        disabled={!nextPlan}
                        onClick={() => {
                          const next = nextPlan && pickNext(nextPlan.plan);
                          if (next) {
                            chooseReviewSubject(next.subject);
                            open(next, true);
                          }
                        }}
                      >
                        随机开始 <ArrowUpRight size={18} />
                      </button>
                      <p className="help">{!nextPlan && Number.isFinite(nextAt)
                        ? `同科可用卡片较少，约 ${Math.max(1, Math.ceil((nextAt - tick) / 1000))} 秒后可以继续。`
                        : "点「不记得」或「记错了」后，尽量隔 2–3 张同科卡再出。记对后，等本科第一遍完成再进第二遍。"}</p>
                      <div className="panel review-list">
                        {list.map(k => row(k, true))}
                      </div>
                    </>
                  ) : (
                    <div className="empty">
                      <CheckCircle2 />
                      当前没有待复习卡片
                      <p>也可以从首页的科目目录继续自由听读。</p>
                    </div>
                  );
                })()}
              </>
            )}
            {page === "read" &&
              (current ? (
                <>
                  <button
                    className="back"
                    onClick={() => go(reviewMode ? "review" : fromMap === current.key ? "map" : "subject")}
                  >
                    <ArrowLeft size={17} />
                    {reviewMode ? "听读复习" : fromMap === current.key ? "返回导图" : current.module_title}
                  </button>
                  <div className="reading-header">
                    <p className="crumb">
                      {subjects.find((s) => s.id === current.subject)!.name} /{" "}
                      {current.chapter}
                    </p>
                    <h1>{current.title}</h1>
                    <div className="reading-meta">
                      <span>{current.knowledge_id}</span>
                      <span>
                        {current.namespace === "demo"
                          ? "虚拟演示"
                          : "已学内容派生资料"}
                      </span>
                      <span>修订 {current.learning_revision}</span>
                      {(recordedPractice || currentRoundEntry) && <span>本轮已过 {recordedPractice?.second_pass ? 2 : !recordedPractice || recordedPractice.remaining === 2 ? 0 : 1} 遍</span>}
                      <span>
                        累计收听{" "}
                        {listeningTime(
                          listeningStats.byCard.get(current.key) || 0,
                        )}
                      </span>
                      {current.source_node_id && (
                        <span>原教学节点 {current.source_node_id}</span>
                      )}
                      {current.learning_state && (
                        <span>来源状态：{current.learning_state}</span>
                      )}
                    </div>
                  </div>
                  {reviewMap.get(current.key) &&
                    reviewMap.get(current.key)!.revision !==
                      current.learning_revision && (
                      <div className="notice">
                        内容有实质修改，请重新学习后自评。以往记录仍保留。
                      </div>
                    )}
                  {current.audio_path && (
                    <PlaybackControls
                      player={player}
                      item={current}
                      onStart={() => listen(current)}
                    />
                  )}
                  <div className="reading-actions">
                    {current.audio_path && (
                      <button
                        className="secondary"
                        disabled={busy || cached.has(audioKey(current))}
                        onClick={() =>
                          locked(async () => {
                            await download(current);
                            report("音频已下载");
                          })
                        }
                      >
                        {cached.has(audioKey(current)) ? (
                          <Check size={16} />
                        ) : (
                          <Download size={16} />
                        )}{" "}
                        {cached.has(audioKey(current)) ? "已下载" : "下载音频"}
                      </button>
                    )}
                  </div>
                  <Suspense fallback={<p className="help">正在排版正文…</p>}>
                    <MaskedMarkdown
                      content={current.reading} revealed={recallPhase !== "hidden"}
                      namespace={current.namespace} images={current.images}
                    />
                  </Suspense>
                  {current.source_note && (
                    <p className="source-note">来源：{current.source_note}</p>
                  )}
                  {currentReview && currentReview.revision === current.learning_revision && !practice?.remaining && (
                    <p className="next-date">下次复习：{dateText(reviewDue(currentReview))}</p>
                  )}

                </>
              ) : (
                <div className="empty">
                  请先从资料目录选择一个知识点
                  <button className="primary" onClick={() => go("home")}>
                    返回首页
                  </button>
                </div>
              ))}
            {page === "settings" && (
              <>
                <div className="page-heading">
                  <div>
                    <h1>设置</h1>
                    <p className="subtitle">
                      资料从私人仓库来，复习记录留在本机。
                    </p>
                  </div>
                </div>
                <section className="panel settings-panel">
                  <h2>
                    <Cloud size={20} />
                    GitHub 私人仓库
                  </h2>
                  <div className="form-grid">
                    {[
                      ["owner", "GitHub 用户或组织", "例如 your-name"],
                      ["repo", "资料仓库名称", "例如 study-content"],
                      ["branch", "分支", "main"],
                      ["manifest_path", "索引路径", "manifest.json"],
                    ].map(([k, n, p]) => (
                      <label key={k}>
                        {n}
                        <input
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          value={String(config[k as keyof Config])}
                          placeholder={p}
                          onChange={(e) =>
                            setConfig({ ...config, [k]: e.target.value.trim() })
                          }
                        />
                      </label>
                    ))}
                  </div>
                  <label className="token-label">
                    Fine-grained Token
                    <input
                      aria-label="GitHub 只读令牌"
                      type="password"
                      autoComplete="off"
                      placeholder="仅限本仓库 · Contents: Read-only"
                      value={token}
                      onChange={(e) => setToken(e.target.value.trim())}
                    />
                  </label>
                  <label className="check-label">
                    <input
                      type="checkbox"
                      checked={config.rememberToken}
                      onChange={(e) => {
                        const remember = e.target.checked;
                        setConfig({ ...config, rememberToken: remember });
                        if (!remember) void putSetting("token", "");
                      }}
                    />
                    在本机保存令牌（默认仅在本次打开期间使用）
                  </label>
                  <p className="help">
                    保存的令牌未加密，同源脚本及能访问本设备的人可能读取。只授权一个私人仓库的
                    Contents 读取权限。请勿在聊天中发送令牌。
                  </p>
                  <label className="check-label">
                    <input
                      type="checkbox"
                      checked={config.checkOnOpen}
                      onChange={(e) =>
                        setConfig({ ...config, checkOnOpen: e.target.checked })
                      }
                    />
                    打开时检查资料版本（不自动下载）
                  </label>
                  <div className="button-row">
                    <button
                      className="secondary"
                      disabled={busy}
                      onClick={() => locked(saveConfig)}
                    >
                      保存设置
                    </button>
                    <button
                      className="primary"
                      disabled={busy}
                      onClick={synchronize}
                    >
                      <RefreshCw size={16} className={syncing ? "spin" : ""} />
                      {syncing ? "正在同步…" : "同步资料"}
                    </button>
                    <button
                      className="text-button danger-text"
                      onClick={() =>
                        locked(async () => {
                          setToken("");
                          setConfig({ ...config, rememberToken: false });
                          await putSetting("token", "");
                          await putSetting("config", {
                            ...config,
                            rememberToken: false,
                          });
                          report(
                            "本机令牌已清除；如需撤销访问，请在 GitHub 中撤销该令牌",
                          );
                        })
                      }
                    >
                      清除令牌
                    </button>
                  </div>
                  <p
                    className={"help" + (syncError ? " sync-error" : "")}
                    role="status"
                  >
                    {syncInfo}
                  </p>
                  <label>
                    当前资料空间
                    <select
                      value={namespace}
                      onChange={(e) => {
                        setNamespace(e.target.value);
                        void putSetting("namespace", e.target.value);
                        player.playing && player.toggle();
                      }}
                    >
                      {[
                        ...new Set(["demo", ...items.map((k) => k.namespace)]),
                      ].map((ns) => (
                        <option key={ns} value={ns}>
                          {ns === "demo" ? "演示资料（虚拟）" : ns}
                        </option>
                      ))}
                    </select>
                  </label>
                </section>
                <ReviewProgressPanel progress={progress} namespace={namespace} ownerDefault={config.owner} />
                <section className="panel settings-panel">
                  <h2>
                    <FileDown size={20} />
                    备份与本地存储
                  </h2>
                  <p>
                    iOS 可能清理 PWA 的本地存储。建议每周导出一次备份，保存到
                    iCloud Drive；更新、换机或清理 Safari 数据前再备份一次。
                  </p>
                  <div className="button-row">
                    <button
                      className="primary"
                      disabled={busy}
                      onClick={backup}
                    >
                      <FileDown size={17} />
                      导出 JSON 备份
                    </button>
                    <button
                      className="secondary"
                      disabled={busy}
                      onClick={() => file.current?.click()}
                    >
                      <Upload size={17} />
                      恢复备份
                    </button>
                  </div>
                  <input
                    ref={file}
                    hidden
                    type="file"
                    accept="application/json,.json"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f)
                        locked(async () => {
                          if (f.size > 50000000)
                            throw Error("备份超过 50 MB，请检查文件");
                          await restoreBackup(JSON.parse(await f.text()));
                          window.dispatchEvent(new Event(PROGRESS_DIRTY));
                          await refresh();
                          report("备份已合并恢复，较新的本地记录保留");
                        });
                      e.target.value = "";
                    }}
                  />
                  <p className="help">
                    备份包括阅读资料、复习历史、播放位置和累计收听时长，不含令牌、图片和
                    MP3 文件。恢复后可同步图片，再按需下载音频。
                  </p>
                  <div className="settings-divider" />
                  <p className="help">
                    先同步资料，再下载全部音频。已下载的文件会自动跳过；新发布音频需要再次下载。清理只删除音频，正文、复习记录和令牌保留。
                  </p>
                  <div className="button-row">{downloadButtons}</div>
                  {audioInfo && (
                    <p className="help" role="status">
                      {audioInfo}
                    </p>
                  )}
                  <div className="cache-line">
                    <span>
                      <strong>{cached.size}</strong> 份已下载音频
                    </span>
                    <button
                      className="text-button"
                      disabled={busy}
                      onClick={() =>
                        locked(async () => {
                          player.clearAudio();
                          await clearAudioCache();
                          setAudioInfo("");
                          await refresh();
                          report("音频缓存已清除，阅读和复习记录保留");
                        })
                      }
                    >
                      清理音频缓存
                    </button>
                  </div>
                  <button
                    className="text-button"
                    onClick={() =>
                      locked(async () => {
                        const ok = await navigator.storage?.persist?.();
                        const usage = await navigator.storage?.estimate?.();
                        report(
                          `${ok ? "已获得持久存储许可" : "系统未保证持久存储，请继续定期备份"}${usage?.usage ? ` · 已用约 ${(usage.usage / 1048576).toFixed(1)} MB` : ""}`,
                        );
                      })
                    }
                  >
                    请求持久存储 / 查看用量 <ArrowUpRight size={15} />
                  </button>
                </section>
                <section className="panel settings-panel">
                  <h2>
                    <ShieldCheck size={20} />
                    使用边界
                  </h2>
                  <p>
                    本工具只保存从已学内容派生的资料，不修改《考研总控模型》，不推进四科教学游标。自评“认识”只用于
                    FSRS 排程，不能作为考试式独立掌握的证据。
                  </p>
                  <p>
                    添加到 iPhone：在 Safari 打开部署网址，点击分享 →
                    添加到主屏幕。先在线打开一次，再缓存需要的章节。离线时使用主屏幕图标进入。
                  </p>
                  <p>
                    锁屏和耳机媒体控制已接入浏览器
                    API，但连续播放效果需要真机确认。若跨文件切换不稳定，使用发布工具合并章节音频。
                  </p>
                  <label>
                    外观
                    <select
                      value={theme}
                      onChange={(e) => {
                        setTheme(e.target.value);
                        void putSetting("theme", e.target.value);
                      }}
                    >
                      <option value="system">跟随系统</option>
                      <option value="light">浅色</option>
                      <option value="dark">深色</option>
                    </select>
                  </label>
                  <small className="help">
                    随身听 v0.3.5 · 数据结构 v1 · 本地优先
                  </small>
                </section>
              </>
            )}
          </div>
        )}
        <footer className="footer">
          <span>学习是一个慢慢熟悉的过程</span>
          <span>随身听 · 个人考研知识库</span>
        </footer>
        {reading && (
          <RecallActions
            phase={recallPhase}
            busy={rating}
            blocked={!recallReady}
            hint={recallHint}
            onRemember={() => setRecallPhase("remembered")}
            onForget={() => void forget()}
            onNext={() => void nextCard()}
          />
        )}
      </main>
      {miniTrack && (
        <div className="mini-player" role="region" aria-label="迷你播放器">
          <button className="mini-info" onClick={() => go("player")}>
            <span className="mini-title">{miniTrack.title}</span>
            <span className="mini-sub">
              {subjects.find((x) => x.id === miniTrack.subject)?.name}
              {" · "}
              {player.loading ? "正在加载" : player.playing ? "播放中" : "已暂停"}
            </span>
          </button>
          <button
            className="mini-toggle"
            aria-label={player.playing ? "暂停" : "播放"}
            disabled={player.loading}
            onClick={player.toggle}
          >
            {player.loading ? (
              <RefreshCw size={20} className="spin" />
            ) : player.playing ? (
              <Pause size={20} />
            ) : (
              <Play size={20} />
            )}
          </button>
          <span
            className="mini-progress"
            aria-hidden="true"
            style={{
              width: `${player.duration > 0 ? Math.min(100, (player.time / player.duration) * 100) : 0}%`,
            }}
          />
        </div>
      )}
      <nav className="bottom-nav">
        {nav.map((n) => (
          <button
            key={n.id}
            className={(page === n.id || (n.id === "review" && page === "read")) ? "chosen" : ""}
            onClick={() => {
              go(n.id);
            }}
          >
            <n.icon size={22} />
            <span>{n.name}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}
