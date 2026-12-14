import { useEffect, useRef, useState } from "react";
import { setting, putSetting } from "./db";
import { PROGRESS_DIRTY, PROGRESS_REPO, progressRetryAt, syncReviewProgress } from "./progressSync";

type Target = {owner: string; token: string; remember: boolean};
const blank: Target = {owner:"",token:"",remember:false};
const destinationKey = "review-progress-target";
const lastKey = (owner: string, ns: string) => "review-progress-at:" + JSON.stringify([owner.toLowerCase(), ns]);

export function useReviewProgress(ns: string, refresh: () => Promise<void>) {
  const [target, setTarget] = useState<Target>();
  const [status, setStatus] = useState("未启用");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const [last, setLast] = useState<string>();
  const [settingsReady, setSettingsReady] = useState(false);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const run = useRef<() => void>(() => {});
  useEffect(() => {
    let live = true;
    void setting<Target | undefined>(destinationKey,undefined).then(value=>{
      if (live) setTarget(value);
    }).catch(()=>{ if(live) setStatus("无法读取同步设置"); }).finally(()=>{if(live) setSettingsReady(true);});
    return ()=>{live=false;};
  },[]);
  useEffect(() => {
    if (!target || ns === "demo" || !ns) {
      setLast(undefined); setBusy(false); setPending(false);
      if(settingsReady) setStatus(target ? "请先切换到私人资料空间" : "未启用");
      return;
    }
    if(!target.token) {
      setLast(undefined); setBusy(false); setPending(false); setStatus("请重新输入本次会话的进度令牌");
      return;
    }
    let live = true, working = false, dirty = false, retryAt = 0, failures = 0, limitedUntil = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let batchStart = 0;
    const controller = new AbortController();
    const atKey = lastKey(target.owner,ns);
    setLast(undefined); setPending(false);
    void setting<string | undefined>(atKey,undefined).then(value=>{
      if(live) setLast(old=>old??value);
    }).catch(()=>{});
    const eligible = ()=>document.visibilityState==="visible" && navigator.onLine;
    const schedule = (delay: number) => {
      clearTimeout(timer);
      if (live && eligible()) timer = setTimeout(()=>{
        void tick();
      }, Math.max(delay, retryAt-Date.now(), 0));
    };
    async function tick(leaving = false) {
      if(!live || working || !navigator.onLine || (!leaving && !eligible())) {
        if (live && !navigator.onLine) setStatus("离线，复习先保存在本机");
        return;
      }
      if (Date.now()<retryAt) { schedule(0); return; }
      clearTimeout(timer);
      const hadChanges = dirty;
      working=true; dirty=false; batchStart=0; setBusy(true); setStatus("正在同步进度…");
      try {
        let merged = false;
        let result;
        try { result = await syncReviewProgress(ns, target!.owner, target!.token, controller.signal, ()=>{merged=true;}); }
        finally { if(live && merged) await refreshRef.current(); }
        if (!live) return;
        const at = result.empty ? undefined : new Date().toISOString();
        setLast(at);
        void putSetting(atKey,at).catch(()=>{});
        failures=0; retryAt=0; limitedUntil=0;
        setPending(dirty);
        setStatus(dirty ? "新复习已存本机，等待下次同步"
          : result.empty ? "云端暂无此空间的进度，请先在有记录的设备上同步"
          : `进度已同步 · ${result.cards} 张卡 · ${result.events} 次自评`);
      } catch (error) {
        if(!live) return;
        dirty ||= hadChanges;
        limitedUntil=progressRetryAt(error);
        retryAt=Math.max(limitedUntil,Date.now()+Math.min(120_000,5_000 * 2 ** Math.min(++failures,5)));
        setStatus((error instanceof Error && error.message && error.name!=="AbortError"
          && !["TypeError","SyntaxError","InvalidCharacterError"].includes(error.name)
          ? error.message : "连接失败或同步超时") + "；已有进度仍在本机");
      } finally {
        working=false;
        if(live) {
          setBusy(false);
          schedule(dirty || failures ? 0 : 60_000);
        }
      }
    }
    function changed() {
      if(!live) return;
      dirty=true;
      setPending(true);
      if(!navigator.onLine) {setStatus("离线，复习先保存在本机"); return;}
      if(working) return;
      setStatus("复习已存本机，等待同步");
      if(!batchStart) batchStart=Date.now();
      schedule(Math.min(2_000,8_000-(Date.now()-batchStart)));
    }
    const foreground = ()=>{
      if (eligible()) schedule(0);
      else {
        clearTimeout(timer);
        // Best effort only. iOS may suspend the page before the requests finish.
        if (dirty && navigator.onLine) void tick(true);
      }
    };
    const offline = ()=>{ clearTimeout(timer); if(live) setStatus("离线，复习先保存在本机"); };
    const online = ()=>{ if(!failures) retryAt=0; foreground(); };
    run.current=()=>{
      if (!navigator.onLine) { offline(); return; }
      retryAt=limitedUntil;
      schedule(0);
    };
    window.addEventListener(PROGRESS_DIRTY,changed);
    window.addEventListener("online",online);
    window.addEventListener("offline",offline);
    window.addEventListener("focus",foreground);
    window.addEventListener("pageshow",foreground);
    document.addEventListener("visibilitychange",foreground);
    if(!navigator.onLine) offline();
    schedule(0);
    return ()=>{
      live=false;
      controller.abort();
      clearTimeout(timer);
      run.current=()=>{};
      window.removeEventListener(PROGRESS_DIRTY,changed);
      window.removeEventListener("online",online);
      window.removeEventListener("offline",offline);
      window.removeEventListener("focus",foreground);
      window.removeEventListener("pageshow",foreground);
      document.removeEventListener("visibilitychange",foreground);
    };
  },[target,ns,settingsReady]);
  async function enable(value: Target) {
    await putSetting(destinationKey,{...value,token:value.remember ? value.token : ""});
    setTarget(value);
  }
  async function disable() {
    await putSetting(destinationKey,undefined);
    setTarget(undefined);
  }
  return { target, settingsReady, status, busy, pending, last, enable, disable, syncNow:()=>run.current() };
}

export function ProgressShortcut({progress, configure}: {
  progress: ReturnType<typeof useReviewProgress>; configure: () => void;
}) {
  const connected = !!progress.target?.token;
  return <div className="progress-shortcut">
    <div>
      <button className="progress-link" onClick={configure}>复习进度设置</button>
      <p className="help" role="status">{!progress.settingsReady ? "正在读取设置…"
        : !progress.target ? "仅保存在本机 · 手机和电脑需分别开启" : progress.status}</p>
      {connected && progress.last && <small>上次成功 {new Date(progress.last).toLocaleString("zh-CN")}</small>}
    </div>
    <button className="secondary" disabled={!progress.settingsReady || progress.busy}
      onClick={connected ? progress.syncNow : configure}>
      {connected ? progress.busy ? "同步中…" : "同步进度" : "设置同步"}
    </button>
  </div>;
}

export function ReviewProgressPanel({progress, namespace, ownerDefault}: {
  progress: ReturnType<typeof useReviewProgress>; namespace: string; ownerDefault: string;
}) {
  const [owner,setOwner]=useState("");
  const [token,setToken]=useState("");
  const [remember,setRemember]=useState(false);
  const [error,setError]=useState("");
  const [saving,setSaving]=useState(false);
  async function act(task:()=>Promise<void>) {
    setError(""); setSaving(true);
    try { await task(); setToken(""); }
    catch {setError("本机未能保存进度同步设置，请重试");}
    finally {setSaving(false);}
  }
  const effectiveOwner = owner || progress.target?.owner || ownerDefault;
  return <section className="panel settings-panel" id="progress-settings" aria-label="复习进度同步">
    <h2>复习进度同步</h2>
    <p>两台设备连到同一个独立 GitHub 私有仓库后，才会共享「记得／不记得」、复习排程和同科遍数。不会上传正文、音频、收听时长或总控模型。</p>
    <p className="help" role="status" aria-live="polite">{progress.status}
      {progress.last && " · 上次成功 " + new Date(progress.last).toLocaleString("zh-CN")}
      {progress.pending && " · 有待同步记录"}</p>
    {namespace === "demo" ? <p className="help">请先同步并切换到两台设备共有的私人资料空间。</p> : <>
      <p className="help">当前资料空间 · {namespace}<br />先在有记录的设备上启用，再在另一台设备上启用。两端选择同一资料空间，核对同步后的卡片数和自评次数。</p>
      <details>
        <summary>首次连接 · 如何准备进度仓库和令牌</summary>
        <p>先在两台设备上分别导出 JSON 备份。已有专用仓库可跳过创建步骤。</p>
        <p>在 GitHub <a href="https://github.com/new?name=suishenting-progress" target="_blank" rel="noreferrer">创建 {PROGRESS_REPO}</a>，选择 Private 并添加 README。进度会保留在私有仓库的提交历史中。</p>
        <p><a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">生成专用令牌</a>，选择 Only select repositories，仅选 {PROGRESS_REPO}，将 Contents 设为 Read and write。资料仓库继续使用只读令牌。</p>
      </details>
      {progress.target?.token && <p className="help">当前连接：{progress.target.owner}/{PROGRESS_REPO}</p>}
      <label>GitHub 用户名<input autoCapitalize="none" autoCorrect="off" value={owner}
        placeholder={progress.target?.owner || ownerDefault} onChange={e=>setOwner(e.target.value)} /></label>
      <label>进度仓库专用令牌<input type="password" autoComplete="off" value={token}
        onChange={e=>setToken(e.target.value)} placeholder="仅限进度仓库的 Contents 读写权限" /></label>
      <label className="check-label"><input type="checkbox" checked={remember} onChange={e=>setRemember(e.target.checked)} />
        在本设备记住令牌（仅适用于你自己的设备）</label>
      <p className="help">仅连接私有仓库 {PROGRESS_REPO}。记住后令牌保存在本机浏览器中，不勾选则每次重新打开都需填写。换设备前请等到显示「进度已同步」。</p>
      <div className="button-row">
        <button className="primary" disabled={!progress.settingsReady || saving ||
          !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(effectiveOwner.trim()) || !token.trim()}
          onClick={()=>void act(()=>progress.enable({owner:effectiveOwner.trim(),token:token.trim(),remember}))}>启用并同步</button>
        {progress.target?.token && <button className="secondary" disabled={progress.busy} onClick={progress.syncNow}>立即同步进度</button>}
        {progress.target && <button className="secondary" disabled={saving} onClick={()=>void act(progress.disable)}>断开同步</button>}
      </div>
      {error && <p role="alert">{error}</p>}
    </>}
  </section>;
}
