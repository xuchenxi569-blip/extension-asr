import { applyTranscriptEvent, formatTime, markdownFilename, toMarkdown, toPlainText } from '../lib/subtitle-model.js';
import { TimelineMapper } from '../lib/timeline-mapper.js';
import { captureBlockedMessage, isCapturableUrl } from '../lib/capture-tab.js';
import { fetchAsrModels, pingAsr, fetchLoopback } from '../lib/loopback-fetch.js';

const DEFAULT_WS = 'http://127.0.0.1:8787';

const statusEl = document.getElementById('status');
const listEl = document.getElementById('subtitle-list');
const hintEl = document.getElementById('hint');
const targetEl = document.getElementById('target-tab');
const targetSelect = document.getElementById('target-select');
const modelSelect = document.getElementById('model-select');
const btnStart = document.getElementById('btn-start');
const btnStop=document.getElementById('btn-stop');
let paused=false;
const btnNotion = document.getElementById('btn-notion');
const saveStatus = document.getElementById('save-status');
const btnFollow = document.getElementById('btn-follow');
let follow = true;
let finishing = false;
let archiveId = '';
let pageUrl = '';
let probeGeneration = 0;
let targetKey = '';
let nativeTimer;
let initialized = false;
const btnRestart = document.getElementById('btn-restart');
const btnExportMd = document.getElementById('btn-export-md');
const wsInput = document.getElementById('ws-url');

const timeline = new TimelineMapper();
/** @type {import('../lib/subtitle-model.js').SubtitleLine[]} */
let lines = [];
let running = false;
let cachedTab = null;
/** @type {chrome.tabs.Tab[]} */
let capturableTabs = [];
/** 用户在下拉框里手动选的标签页；'auto' 表示自动挑。 */
let pinnedTabId = 'auto';
/** 提前探过的网页字幕。开始转写时若已有，就不去听声音。 */
let nativeCache = { tabId: null, result: null };
/** 正在展示网页字幕时，不要被后到的「转写中 / 识别出错」盖掉。 */
let showingNative = false;

function setStatus(text, variant = 'idle') {
  statusEl.textContent = text;
  statusEl.className = `status status--${variant}`;
}

function setRunning(value) {
  running = value;
  btnStart.textContent = value ? (paused ? '▶' : 'Ⅱ') : '开始转写';
  btnStart.dataset.recording=String(value);
  const label=value ? (paused?'继续转写':'暂停转写'):'开始转写';
  btnStart.setAttribute('aria-label',label);btnStart.title=label;
  btnStop.hidden=!value;btnStop.disabled=finishing;
  btnStart.disabled = finishing;
  btnRestart.disabled = finishing;
  targetSelect.disabled = value || finishing;
  modelSelect.disabled = value || finishing;
}

/**
 * 模型清单由本机服务提供（只放实测能出字的）。
 * 换模型要在下次「开始转写」时才生效，所以这里只存不动当前会话。
 */
async function loadModels(baseUrl) {
  const [{ models, current }, stored] = await Promise.all([
    fetchAsrModels(baseUrl),
    chrome.storage.local.get('asrModel'),
  ]);

  const followLabel = current ? `跟随服务端设置（${current}）` : '跟随服务端设置';
  const options = [`<option value="">${escapeHtml(followLabel)}</option>`];
  for (const model of models) {
    options.push(`<option value="${escapeHtml(model.id)}">${escapeHtml(model.label || model.id)}</option>`);
  }
  modelSelect.innerHTML = options.join('');

  const saved = stored.asrModel || '';
  modelSelect.value = models.some((m) => m.id === saved) ? saved : '';
  if (modelSelect.value !== saved) {
    await chrome.storage.local.set({ asrModel: modelSelect.value });
  }
}

function render() {
  const isEmpty = toPlainText(lines).length === 0;
  btnExportMd.disabled = isEmpty;

  if (lines.length === 0) {
    listEl.innerHTML = '';
    return;
  }

  listEl.innerHTML = lines.map((line) => `
    <article class="subtitle-line" data-time="${line.videoTimeMs ?? ''}">
      <div class="subtitle-line__time">${formatTime(line.videoTimeMs ?? line.audioOffsetMs)}${line.videoTimeMs == null ? ' ·录音' : ''}</div>
      <div class="subtitle-line__text subtitle-line__text--${line.status}">${escapeHtml(line.text)}</div>
    </article>
  `).join('');
  if (follow && !showingNative) listEl.scrollTop = listEl.scrollHeight;
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function tabLabel(tab) {
  const name = tab.title || tab.url || `标签 ${tab.id}`;
  return tab.audible ? `🔊 ${name}` : name;
}

/**
 * 列出所有能录的标签页，并按「最可能是你想录的」排序：
 * 正在出声的 → 当前选中的 → 最近看过的。
 */
async function listCapturableTabs() {
  const all = await chrome.tabs.query({}).catch(() => []);
  const usable = all.filter((tab) => tab.id != null && isCapturableUrl(tab.url));
  const focusedWindowId = usable.find((tab) => tab.active)?.windowId;

  return usable.sort((a, b) => {
    if (Boolean(b.audible) !== Boolean(a.audible)) return b.audible ? 1 : -1;
    if (b.active !== a.active) return b.active ? 1 : -1;
    const aHere = a.windowId === focusedWindowId ? 1 : 0;
    const bHere = b.windowId === focusedWindowId ? 1 : 0;
    if (aHere !== bHere) return bHere - aHere;
    return (b.lastAccessed || 0) - (a.lastAccessed || 0);
  });
}

/** 当前选中的标签页；可能是 Chrome 自己的页面。 */
async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

async function refreshTarget() {
  if (running || finishing || starting) return cachedTab;
  capturableTabs = await listCapturableTabs();

  if (pinnedTabId !== 'auto' && !capturableTabs.some((tab) => tab.id === pinnedTabId)) {
    pinnedTabId = 'auto';
  }

  cachedTab = pinnedTabId === 'auto'
    ? capturableTabs[0] || null
    : capturableTabs.find((tab) => tab.id === pinnedTabId) || null;

  renderTargetOptions();
  showTarget(cachedTab);
  const key = cachedTab ? `${cachedTab.id}:${cachedTab.url}` : '';
  if (key !== targetKey) {
    targetKey = key; probeGeneration++; clearTimeout(nativeTimer);
    lines=[]; showingNative=false; archiveId=''; pageUrl=''; follow=true; render();
    saveStatus.textContent='完成后自动保存到 Notion';
    if (cachedTab) void probeNative(cachedTab);
    else setStatus('请打开视频网页');
  }
  return cachedTab;
}

function renderTargetOptions() {
  const autoName = capturableTabs[0] ? `自动 · ${tabLabel(capturableTabs[0])}` : '自动选择有声音的网页';
  const options = [`<option value="auto">${escapeHtml(autoName)}</option>`];
  for (const tab of capturableTabs) {
    options.push(`<option value="${tab.id}">${escapeHtml(tabLabel(tab).slice(0, 70))}</option>`);
  }
  targetSelect.innerHTML = options.join('');
  targetSelect.value = String(pinnedTabId);
}

function showTarget(tab) {
  if (!tab) {
    targetEl.textContent = '没找到能录的网页。请在浏览器里打开一个视频网页（http 或 https），再点「开始转写」。';
    return;
  }
  targetEl.textContent = tabLabel(tab);
}

function applyNativeSubtitles(res) {
  showingNative = true;
  setRunning(false);
  lines = (res.subtitles || []).map((seg, i) => ({
    id: `native-${i}`,
    text: seg.text,
    status: 'final',
    videoTimeMs: seg.startMs,
    endMs: seg.endMs,
    audioOffsetMs: seg.startMs,
  }));
  setStatus(`网站字幕（${res.subtitles?.length || 0} 句）`, 'active');
  hintEl.textContent = '这是网页自己的字幕，没有经过语音识别。点击一行可跳到对应时间，也可直接导出。';
  render();
}

function explainNativeMiss(res) {
  if (res?.reason === 'TRACK_NOT_DOWNLOADABLE') {
    return '这个视频的字是印在画面上的，YouTube 没有提供可下载的字幕文件。请点「开始转写」听声音识别。';
  }
  if (res?.reason === 'NO_TRACK') {
    return 'YouTube 没有挂外挂字幕。请点「开始转写」听声音识别。';
  }
  return '没找到可下载的网页字幕。请点「开始转写」听声音识别。';
}

async function probeNative(tab, attempt = 0) {
  if (!tab?.id || running || finishing || starting) return;
  const generation=++probeGeneration;
  if(attempt===0)setStatus('正在识别该页面是否有字幕…','active');
  const res=await chrome.runtime.sendMessage({type:'TRY_NATIVE_SUBTITLES',tabId:tab.id,archive:true}).catch(()=>({ok:false}));
  if(generation!==probeGeneration || running || finishing || starting || cachedTab?.id!==tab.id || cachedTab?.url!==tab.url) return;
  nativeCache={tabId:tab.id,result:res};
  if(res?.ok && res.subtitles?.length){
    applyNativeSubtitles(res);
    if(res.archiveId) archiveId=res.archiveId;
    if(res.archiveError) saveStatus.textContent=res.archiveError;
    void updateArchiveStatus();
  } else {
    setStatus('该页面没有字幕，请开始转写');
    hintEl.textContent='';
    if(attempt<3) nativeTimer=setTimeout(()=>probeNative(tab,attempt+1),4000);
  }
}

async function updateArchiveStatus(){
  if(!archiveId)return;
  const requested=archiveId;
  try {
    const r=await fetchLoopback((wsInput.value||DEFAULT_WS)+'/archive/status?id='+encodeURIComponent(requested));
    const info=await r.json();
    if(requested!==archiveId)return;
    pageUrl=info.pageUrl||'';
    saveStatus.textContent=info.status==='saved'?'✓ 已保存到 Notion':info.error?'保存失败 · 已本地保留，自动重试':info.configured?'已本地归档 · 正在同步 Notion':'已本地归档 · 等待配置 Notion';
  } catch { if(requested===archiveId) saveStatus.textContent='无法连接本机服务 · 等待重试'; }
}
setInterval(()=>void updateArchiveStatus(),3000);
listEl.addEventListener('scroll',()=>{follow=listEl.scrollHeight-listEl.scrollTop-listEl.clientHeight<70;btnFollow.hidden=follow;});
btnFollow.addEventListener('click',()=>{follow=true;listEl.scrollTop=listEl.scrollHeight;btnFollow.hidden=true;});
document.getElementById('btn-settings').addEventListener('click',()=>{const el=document.getElementById('settings');el.hidden=!el.hidden;});
btnNotion.addEventListener('click',async()=>{
 const r=await fetchLoopback((wsInput.value||DEFAULT_WS)+'/archive/status');const info=await r.json();
 const url=pageUrl||info.destination;
 if(url)chrome.tabs.create({url});else saveStatus.textContent='请先运行 setup-notion.command 配置 Notion 数据库';
});

function applyNotice(message) {
  if (!message) return;

  if (message.type === 'CAPTURE_STARTED') {
    showingNative = false;
    paused=false;finishing=false; follow=true; archiveId=''; pageUrl=''; probeGeneration++; clearTimeout(nativeTimer);
    saveStatus.textContent='转写完成后自动保存到 Notion';
    lines = [];
    timeline.markRecordingStart();
    setRunning(true);
    setStatus('转写中…', 'active');
    hintEl.textContent = '正在听这个标签页的声音。播放到哪，字就出到哪。点「停止」结束。';
    render();
  }

  if(message.type==='CAPTURE_PAUSED'||message.type==='CAPTURE_RESUMED'){
    paused=message.type==='CAPTURE_PAUSED';setRunning(true);setStatus(paused?'已暂停 · 可继续或停止':'正在听取音频…',paused?'idle':'active');
  }

  if (message.type === 'CAPTURE_STOPPED') {
    if (showingNative) return;
    finishing=true;
    setRunning(false);
    setStatus('录音已停止 · 正在识别最后一段…', 'active');
  }

  if (message.type === 'CAPTURE_FLUSHED') {
    finishing=false;setRunning(false);
    setStatus('转写已完成');void updateArchiveStatus();
  }

  if (message.type === 'NATIVE_SUBTITLES') {
    applyNativeSubtitles(message);
  }

  if (message.type === 'CAPTURE_HINT' && message.message) {
    hintEl.textContent = message.message;
    if(message.archiveId){archiveId=message.archiveId;void updateArchiveStatus();}
  }

  if (message.type === 'ASR_ERROR') {
    if (showingNative) return;
    // 识别错误不代表录音已停止，保留停止按钮。
    setStatus(message.message || message.error || '识别出错', 'error');
  }

  if (message.type === 'TRANSCRIPT_EVENT' || message.type === 'partial' || message.type === 'final') {
    if (showingNative) return;
    const event = message.event && typeof message.event === 'object'
      ? message.event
      : message;
    if(event.type === 'partial'){ if(running && !paused)setStatus(/识别/.test(event.text||'')?'正在识别…':'正在听取音频…','active'); return; }
    if(event.type === 'final')setStatus(paused?'已暂停 · 可继续或停止':finishing?'正在完成最后一段…':running?'实时转写中…':'转写已完成',running||finishing?'active':'idle');
    const kind = event.type === 'partial' || event.type === 'final' ? event.type : 'final';
    if (!event.text) return;

    // 有字出来说明链路是通的，清掉可能已经过期的报错。
    // 注意：这里绝不能改 running。停止后收尾的最后一句也会走到这儿，
    // 一旦在这里置为「正在转写」，「开始转写」就会被永久按灰。
    if (statusEl.classList.contains('status--error')) {
      chrome.storage.session.remove('uiNotice').catch(() => {});
      setStatus(running ? '转写中…' : '已停止', running ? 'active' : 'idle');
    }

    lines = applyTranscriptEvent(
      lines,
      {
        type: kind,
        text: event.text,
        audioOffsetMs: event.audioOffsetMs,
      },
      (ms) => timeline.audioToVideoTime(ms,event.wallClockMs)
    );
    render();
  }

  if (message.type === 'VIDEO_TIME_EVENT') {
    timeline.record(message);
  }
}

async function loadWsUrl() {
  const data = await chrome.storage.local.get('wsUrl');
  let url = data.wsUrl || DEFAULT_WS;
  url = url
    .replace(/^wss:/, 'https:')
    .replace(/^ws:/, 'http:')
    .replace(/\/ws\/transcribe.*$/, '');
  if (url.includes('localhost')) url = url.replace('localhost', '127.0.0.1');
  try {
    const host = new URL(url).hostname;
    if (host !== '127.0.0.1' && host !== 'localhost') {
      url = DEFAULT_WS;
    }
  } catch {
    url = DEFAULT_WS;
  }
  if (url !== data.wsUrl) {
    await chrome.storage.local.set({ wsUrl: url });
  }
  wsInput.value = url;
}

wsInput.addEventListener('change', () => {
  chrome.storage.local.set({ wsUrl: wsInput.value.trim() || DEFAULT_WS });
});

let starting = false;

async function requestStart(label, restart = false) {
  if (starting || finishing) return;
  probeGeneration++;clearTimeout(nativeTimer);
  showingNative = false;
  const tab = cachedTab;
  if (!tab?.id || !isCapturableUrl(tab.url)) {
    setStatus(captureBlockedMessage(tab?.url), 'error');
    refreshTarget();
    return;
  }

  starting = true;btnStart.disabled=true;btnRestart.disabled=true;
  setStatus(label, 'active');
  try {
    const res = await chrome.runtime.sendMessage({ type: 'START_TRANSCRIPTION', tabId: tab.id, restart });
    if (!res?.ok) {
      setRunning(false);
      setStatus(res?.message || '启动失败', 'error');
    }
  } catch (err) {
    setRunning(false);
    setStatus(err?.message || '启动失败', 'error');
  } finally {
    starting = false;setRunning(running);
  }
}

btnStart.addEventListener('click',async()=>{
 if(!running){requestStart('正在启动录音…');return;}
 btnStart.disabled=true;
 try{const res=await chrome.runtime.sendMessage({type:paused?'RESUME_TRANSCRIPTION':'PAUSE_TRANSCRIPTION'});if(!res?.ok)throw Error(res?.message||'操作失败');}
 catch(e){setStatus(e.message,'error');}finally{setRunning(running);}
});
btnStop.addEventListener('click',()=>{
 finishing=true;setRunning(false);setStatus('录音已停止 · 正在识别最后一段…','active');
 chrome.runtime.sendMessage({type:'STOP_TRANSCRIPTION'}).catch(err=>{finishing=false;setRunning(true);setStatus(err.message,'error');});
});
btnRestart.addEventListener('click',()=>requestStart('正在重新开始…',true));

/** 下载完成（或失败/取消）后才能回收 blob 地址，否则文件会写不全。 */
function revokeWhenDone(downloadId, href) {
  const onChanged = (delta) => {
    if (delta.id !== downloadId || !delta.state) return;
    if (delta.state.current === 'in_progress') return;
    chrome.downloads.onChanged.removeListener(onChanged);
    URL.revokeObjectURL(href);
  };
  chrome.downloads.onChanged.addListener(onChanged);
  // 兜底：万一没收到完成事件，5 分钟后也要回收。
  setTimeout(() => {
    chrome.downloads.onChanged.removeListener(onChanged);
    URL.revokeObjectURL(href);
  }, 300000);
}

async function saveTextFile(text, filename, mime, okLabel) {
  const blob = new Blob([text], { type: mime });
  const href = URL.createObjectURL(blob);
  try {
    const downloadId = await chrome.downloads.download({
      url: href,
      filename,
      saveAs: true,
    });
    revokeWhenDone(downloadId, href);
    setStatus(okLabel, running ? 'active' : 'idle');
  } catch (err) {
    URL.revokeObjectURL(href);
    const reason = String(err?.message || err);
    if (/canceled|cancelled/i.test(reason)) {
      setStatus('已取消保存', running ? 'active' : 'idle');
      return;
    }
    setStatus(`保存失败：${reason}`, 'error');
  }
}

btnExportMd.addEventListener('click', async () => {
  const text = toPlainText(lines);
  if (!text) return;
  const markdown = toMarkdown(lines, {
    title: cachedTab?.title || '转写笔记',
    url: cachedTab?.url || '',
  });
  await saveTextFile(markdown, markdownFilename(cachedTab?.title), 'text/markdown;charset=utf-8', '已保存 Markdown');
});

listEl.addEventListener('click', async (event) => {
  const article = event.target.closest('.subtitle-line');
  if (!article) return;
  if(article.dataset.time==='')return;
  const videoTimeMs = Number(article.dataset.time);
  if (!Number.isFinite(videoTimeMs)) return;

  const tab = cachedTab || await getActiveTab();
  if (!tab?.id) return;
  chrome.tabs.sendMessage(tab.id, { type: 'SEEK_VIDEO', videoTimeMs }).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'ASR_WARMUP') {
    pingAsr(message.url || wsInput.value || DEFAULT_WS)
      .then((origin) => sendResponse({ ok: Boolean(origin) }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message.target && message.target !== 'ui') return;
  applyNotice(message);
});

async function init(){
 await loadWsUrl();
 const sessionData=await chrome.runtime.sendMessage({type:'GET_SESSION'}).catch(()=>null);
 const live=['transcribing','paused'].includes(sessionData?.session?.state);
 paused=sessionData?.session?.state==='paused';
 setRunning(live);
 if(live){cachedTab=await chrome.tabs.get(sessionData.session.tabId).catch(()=>null);capturableTabs=await listCapturableTabs();pinnedTabId=cachedTab?.id||'auto';renderTargetOptions();showTarget(cachedTab);setStatus('实时转写中…','active');}
 else await refreshTarget();
 const origin=await pingAsr(wsInput.value||DEFAULT_WS).catch(()=>'');
 if(origin)wsInput.value=origin;
 else saveStatus.textContent='本机服务未连接';
 void loadModels(origin||wsInput.value||DEFAULT_WS);
 initialized=true;
 render();
}

/** 面板重新显示时，跟后台核对一次状态，避免按钮和实际情况不一致。 */
async function reconcileRunning() {
  const res = await chrome.runtime.sendMessage({ type: 'GET_SESSION' }).catch(() => null);
  const live = ['transcribing','paused'].includes(res?.session?.state);
  paused=res?.session?.state==='paused';
  if (live === running) return;
  setRunning(live);
  if (!live) setStatus('已停止', 'idle');
}

modelSelect.addEventListener('change', () => {
  chrome.storage.local.set({ asrModel: modelSelect.value });
  hintEl.textContent = running
    ? '换模型要下次「开始转写」才生效。'
    : `已选：${modelSelect.selectedOptions[0]?.textContent || '跟随服务端设置'}。点「开始转写」即可使用。`;
});

targetSelect.addEventListener('change', () => {
  const value = targetSelect.value;
  pinnedTabId = value === 'auto' ? 'auto' : Number(value);
  refreshTarget();
});

// 侧边栏一直开着，切标签页时它不会重新加载，所以要主动跟着浏览器更新。
let refreshTimer = null;
function scheduleRefresh() {
  if (!initialized || running || finishing || starting) return;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => refreshTarget().catch(() => {}), 150);
}

chrome.tabs.onActivated.addListener(scheduleRefresh);
chrome.tabs.onRemoved.addListener(scheduleRefresh);
chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if ('audible' in changeInfo || 'url' in changeInfo || 'title' in changeInfo) scheduleRefresh();
});
chrome.windows.onFocusChanged.addListener(scheduleRefresh);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  scheduleRefresh();
  reconcileRunning().catch(() => {});
});

init();
