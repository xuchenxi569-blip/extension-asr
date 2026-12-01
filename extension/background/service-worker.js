/**
 * MV3 Service Worker：会话编排与消息路由
 *
 * 申请录标签页声音必须在「用户点击」的同一拍完成，中间不能 await。
 * 工具栏图标和侧边栏「开始转写」都会先同步拿到 streamId，再交给这里启动。
 */

import { explainCaptureError, isCapturableUrl } from '../lib/capture-tab.js';
import { pingAsr, fetchLoopback } from '../lib/loopback-fetch.js';
import { extractYoutubeInPage, extractYoutubeViaIosPlayer, youtubeVideoIdFromUrl } from '../lib/native-subtitles.js';

const OFFSCREEN_URL = 'offscreen/offscreen.html';
const SESSION_STATE = {
  idle: 'idle',
  capturing: 'capturing',
  transcribing: 'transcribing',
  stopped: 'stopped',
  paused:'paused',
};

let session = {
  state: SESSION_STATE.idle,
  tabId: null,
  streamId: null,
};

async function saveSession() {
  await chrome.storage.session.set({ session });
}

async function restoreSession() {
  const data = await chrome.storage.session.get('session');
  if (data.session) session = data.session;
}

async function ensureOffscreenDocument() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
  });
  if (existing.length > 0) return;

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
    justification: '捕获标签页音频、回放以免静音，并发送给转写服务',
  });
}

async function closeOffscreenDocument() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
  });
  if (existing.length === 0) return;
  await chrome.offscreen.closeDocument();
}

async function hasOffscreenDocument() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
  });
  return existing.length > 0;
}

function forwardToUi(message) {
  if (message.type !== 'TRANSCRIPT_EVENT') {
    chrome.storage.session.set({ uiNotice: message }).catch(() => {});
  }
  chrome.runtime.sendMessage({ ...message, target: 'ui' }).catch(() => {});
}

async function pingTab(tabId, payload) {
  try {
    return await chrome.tabs.sendMessage(tabId, payload);
  } catch {
    return null;
  }
}

const DEFAULT_ASR_URL = 'http://127.0.0.1:8787';

function toHttpBase(rawUrl) {
  const fallback = DEFAULT_ASR_URL;
  try {
    const normalized = String(rawUrl || fallback)
      .replace(/^wss:/, 'https:')
      .replace(/^ws:/, 'http:');
    const u = new URL(normalized);
    return `${u.protocol}//${u.host}`;
  } catch {
    return fallback;
  }
}

async function getAsrBaseUrl() {
  const data = await chrome.storage.local.get('wsUrl');
  let migrated = toHttpBase(data.wsUrl || DEFAULT_ASR_URL);
  try {
    const host = new URL(migrated).hostname;
    if (host !== '127.0.0.1' && host !== 'localhost') {
      migrated = DEFAULT_ASR_URL;
    }
  } catch {
    migrated = DEFAULT_ASR_URL;
  }
  if (data.wsUrl !== migrated) {
    await chrome.storage.local.set({ wsUrl: migrated });
  }
  return migrated;
}

async function warmupAsr(baseUrl) {
  for (let i = 0; i < 12; i += 1) {
    try {
      const ui = await chrome.runtime.sendMessage({ type: 'ASR_WARMUP', url: baseUrl });
      if (ui?.ok) return true;
    } catch { /* 侧边栏还没起来 */ }
    try {
      const off = await chrome.runtime.sendMessage({
        target: 'offscreen',
        type: 'ASR_WARMUP',
        url: baseUrl,
      });
      if (off?.ok) return true;
    } catch { /* offscreen 还没起来 */ }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  return pingAsr(baseUrl);
}

async function resetSession(state = SESSION_STATE.idle) {
  session = { state, tabId: null, streamId: null };
  await saveSession();
}

async function startCaptureWithStream(tabId, streamId, asrBaseUrl) {
  session = { state: SESSION_STATE.capturing, tabId, streamId };
  await saveSession();

  const { asrModel = '' } = await chrome.storage.local.get('asrModel');

  const tab = await chrome.tabs.get(tabId);
  const result = await chrome.runtime.sendMessage({
    metadata: {title:tab.title || '', url:tab.url || ''},
    target: 'offscreen',
    type: 'START_CAPTURE',
    streamId,
    tabId,
    asrBaseUrl,
    asrModel,
  }).catch((err) => ({ ok: false, message: err.message }));

  if (!result?.ok) {
    await resetSession(SESSION_STATE.stopped);
    await closeOffscreenDocument();
    return {
      ok: false,
      error: result?.error || 'CAPTURE_FAILED',
      message: result?.message || '启动转写失败',
    };
  }

  session.state = SESSION_STATE.transcribing;
  await saveSession();
  await chrome.action.setBadgeText({ text: '' });
  // 这次启动成功了，把上次失败留下的提示丢掉，免得面板重开时又弹出来。
  await chrome.storage.session.remove('uiNotice').catch(() => {});
  forwardToUi({ type: 'CAPTURE_STARTED', tabId });
  await pingTab(tabId, { type: 'SYNC_VIDEO_CLOCK' });
  return { ok: true, streamId };
}

let closeAfterFlush = null;

/** 收尾结束（或超时）后再关掉 offscreen，否则最后一段字会丢。 */
function scheduleOffscreenClose() {
  clearTimeout(closeAfterFlush);
  closeAfterFlush = setTimeout(() => {
    closeOffscreenDocument().catch(() => {});
  }, 95000);
}

async function stopCapture({ silent = false } = {}) {
  await restoreSession();
  const tabId = session.tabId;

  // 只等「声音已切断」，不等云端收尾，所以点「停止」立刻有反应。
  try {
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'STOP_CAPTURE' });
  } catch { /* offscreen 可能已关闭 */ }

  await resetSession(SESSION_STATE.stopped);
  await chrome.action.setBadgeText({ text: '' });
  if (!silent) forwardToUi({ type: 'CAPTURE_STOPPED' });

  if (tabId) pingTab(tabId, { type: 'STOP_VIDEO_CLOCK' });
  scheduleOffscreenClose();
  return { ok: true };
}

/**
 * 把一切推回干净状态：切断录音、立刻关掉 offscreen、清空会话和残留提示。
 * 用来从「上一次没释放干净」这种卡死里恢复，会丢掉最后一句字，这是刻意的取舍。
 */
async function forceReset() {
  clearTimeout(closeAfterFlush);
  await restoreSession();
  const tabId = session.tabId;
  await closeOffscreenDocument();
  if (tabId) pingTab(tabId, { type: 'STOP_VIDEO_CLOCK' });
  await resetSession(SESSION_STATE.idle);
  await chrome.storage.session.remove('uiNotice').catch(() => {});
  await chrome.action.setBadgeText({ text: '' });
  return { ok: true };
}

function prepareHttp() {
  return getAsrBaseUrl().then(async (url) => {
    const origin = await pingAsr(url);
    if (!origin) {
      throw new Error('本机转写服务没开着。请双击项目里的 start.command，看到「服务已开好」后再点「开始转写」。');
    }
    await warmupAsr(origin);
    return origin;
  }).catch((err) => err);
}

async function archiveNative(tabId, result) {
  const tab = await chrome.tabs.get(tabId);
  const base = await pingAsr(await getAsrBaseUrl());
  if (!base) throw Error('请先启动本机服务以自动保存字幕');
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([tab.url,result.subtitles])));
  const id=Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
  const r = await fetchLoopback(base+'/archive/native',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,title:tab.title,url:tab.url,events:result.subtitles.map(s=>({type:'final',text:s.text,videoTimeMs:s.startMs}))})});
  if(!r.ok) throw Error('字幕自动归档失败，请保留当前字幕并重试');
  const status=await r.json();
  result.archiveId=id;
  forwardToUi({type:'CAPTURE_HINT',archiveId:id,message:status.configured?'字幕已本地归档，正在同步 Notion。':'字幕已本地归档；配置 Notion 后自动补传。'});
}

async function tryNativeSubtitles(tabId) {
  const fromYoutube = await youtubeFromMainWorld(tabId);
  if (fromYoutube?.ok && fromYoutube.subtitles?.length) return fromYoutube;

  const fromIos = await youtubeFromIosPlayer(tabId);
  if (fromIos?.ok && fromIos.subtitles?.length) return fromIos;

  const fromContent = await chrome.tabs.sendMessage(tabId, { type: 'FETCH_NATIVE_SUBTITLES' }, { frameId: 0 })
    .catch(() => null);
  if (fromContent?.ok && fromContent.subtitles?.length) return fromContent;

  return fromYoutube || fromIos || fromContent || { ok: false, subtitles: null, reason: 'NO_NATIVE' };
}

async function youtubeFromIosPlayer(tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
  if (!/youtube\.com|youtu\.be/i.test(tab.url || '')) return null;
  const videoId = youtubeVideoIdFromUrl(tab.url);
  if (!videoId) return null;
  try {
    const result = await extractYoutubeViaIosPlayer(videoId);
    if (result.segs?.length) {
      return { ok: true, subtitles: result.segs, adapterId: 'youtube' };
    }
    return { ok: false, subtitles: null, reason: result.reason || 'NO_NATIVE', adapterId: 'youtube' };
  } catch {
    return { ok: false, subtitles: null, reason: 'NO_NATIVE', adapterId: 'youtube' };
  }
}

async function youtubeFromMainWorld(tabId) {
  if (!chrome.scripting?.executeScript) return null;
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
  if (!/youtube\.com|youtu\.be/i.test(tab.url || '')) return null;
  try {
    const [inj] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: extractYoutubeInPage,
    });
    const result = inj?.result || { segs: [], reason: 'NO_NATIVE' };
    if (result.segs?.length) {
      return { ok: true, subtitles: result.segs, adapterId: 'youtube' };
    }
    return { ok: false, subtitles: null, reason: result.reason || 'NO_NATIVE', adapterId: 'youtube' };
  } catch {
    return { ok: false, subtitles: null, reason: 'NO_NATIVE', adapterId: 'youtube' };
  }
}

let pendingStart;

function requestStreamAndStart(tab, { restart = false, preferNative = false } = {}) {
  if (pendingStart) return Promise.resolve({ ok: false, message: '正在启动转写，请稍候。' });
  pendingStart = (async () => {
    if (!tab?.id || !isCapturableUrl(tab.url)) {
      return { ok: false, message: '请先打开要转写的视频网页。' };
    }

    await restoreSession();
    if (!restart && await hasOffscreenDocument()
        && (session.state === SESSION_STATE.transcribing || session.state === SESSION_STATE.capturing)) {
      return { ok: true };
    }

    if (preferNative) {
      const res = await tryNativeSubtitles(tab.id).catch(() => null);
      if (res?.ok && res.subtitles?.length) {
        forwardToUi({ type: 'NATIVE_SUBTITLES', ...res });
        archiveNative(tab.id,res).catch(e=>forwardToUi({type:'CAPTURE_HINT',message:e.message}));
        return { ok: true };
      }
    }

    const origin = await prepareHttp();
    if (origin instanceof Error) throw origin;
    // Discard any previous document before requesting a new, short-lived stream ID.
    await forceReset();
    await ensureOffscreenDocument();

    let streamId;
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    } catch (err) {
      if (restart && /active stream|already/i.test(err.message)) {
        return { ok: false, message: 'Chrome 仍显示该标签页正在录音。请关闭该视频标签页，重新打开视频后点一次扩展图标。' };
      }
      return { ok: false, message: explainCaptureError(err.message, tab) };
    }
    return startCaptureWithStream(tab.id, streamId, origin);
  })().catch((err) => ({ ok: false, message: err?.message || String(err) }))
    .finally(() => { pendingStart = null; });
  return pendingStart;
}

chrome.action.onClicked.addListener((tab) => {
  if (tab?.id) chrome.sidePanel.open({ tabId: tab.id }).catch(() => {});
  if (!isCapturableUrl(tab?.url)) return;

});

chrome.runtime.onInstalled.addListener(() => {
  chrome.action.setBadgeText({ text: '' });
});

restoreSession();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const { type } = message;

  if (type === 'GET_SESSION') {
    restoreSession().then(() => sendResponse({ session }));
    return true;
  }

  if (type === 'START_TRANSCRIPTION') {
    chrome.tabs.get(message.tabId)
      .then((tab) => requestStreamAndStart(tab, { restart: message.restart === true }))
      .then(sendResponse, (err) => sendResponse({ ok: false, message: err.message }));
    return true;
  }

  if(type==='PAUSE_TRANSCRIPTION'||type==='RESUME_TRANSCRIPTION'){
    (async()=>{
      await restoreSession();
      const paused=type==='PAUSE_TRANSCRIPTION';
      const result=await chrome.runtime.sendMessage({target:'offscreen',type:paused?'PAUSE_CAPTURE':'RESUME_CAPTURE'});
      if(result?.ok){session.state=paused?'paused':'transcribing';await saveSession();forwardToUi({type:paused?'CAPTURE_PAUSED':'CAPTURE_RESUMED'});}
      return result;
    })().then(sendResponse,e=>sendResponse({ok:false,message:e.message}));return true;
  }

  if (type === 'STOP_TRANSCRIPTION') {
    Promise.resolve(pendingStart).then(() => stopCapture()).then(sendResponse);
    return true;
  }

  if (type === 'CAPTURE_FLUSHED') {
    forwardToUi({type:'CAPTURE_FLUSHED'});
    clearTimeout(closeAfterFlush);
    restoreSession().then(() => {
      if (session.state !== SESSION_STATE.transcribing && session.state !== SESSION_STATE.capturing && session.state !== SESSION_STATE.paused) {
        closeOffscreenDocument().catch(() => {});
      }
    });
    return false;
  }

  if (type === 'TRANSCRIPT_EVENT' || type === 'partial' || type === 'final' || type === 'ASR_ERROR' || type === 'CAPTURE_STATUS' || type === 'CAPTURE_HINT') {
    if (message.target === 'background' || !message.target) {
      const payload = (type === 'partial' || type === 'final')
        ? { type: 'TRANSCRIPT_EVENT', event: { type, text: message.text, audioOffsetMs: message.audioOffsetMs } }
        : message;
      forwardToUi(payload);
    }
    return false;
  }

  if (type === 'VIDEO_TIME_EVENT') {
    forwardToUi(message);
    return false;
  }

  if (type === 'TRY_NATIVE_SUBTITLES') {
    tryNativeSubtitles(message.tabId)
      .then(async res => { if(message.archive && res?.ok) { try { await archiveNative(message.tabId,res); } catch(e) { res.archiveError=e.message; } } return res; })
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, subtitles: null, reason: 'NO_CONTENT_SCRIPT' }));
    return true;
  }

  return false;
});

export { SESSION_STATE };
