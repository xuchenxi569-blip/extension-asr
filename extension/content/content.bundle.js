(()=>{
/**
 * 从网页里抽出已有字幕。不听声音，不花识别额度。
 */

const LANG_ORDER = ['zh-Hans', 'zh-CN', 'zh', 'zh-Hant', 'zh-TW', 'en'];

function langRank(code) {
  const normalized = String(code || '').toLowerCase();
  let best = 80;
  LANG_ORDER.forEach((lang, index) => {
    const key = lang.toLowerCase();
    if (normalized === key || normalized.startsWith(`${key}-`)) {
      best = Math.min(best, index);
    }
  });
  return best;
}

function pickCaptionTrack(tracks) {
  return orderedCaptionTracks(tracks)[0] || null;
}

/** 人工字幕优先，再按中文/英文排序。下载失败时按这个顺序试下一条。 */
function orderedCaptionTracks(tracks) {
  const list = Array.isArray(tracks) ? tracks.filter((track) => track?.baseUrl || track?.subtitle_url) : [];
  return [...list].sort((a, b) => {
    const humanA = a.kind === 'asr' ? 1 : 0;
    const humanB = b.kind === 'asr' ? 1 : 0;
    if (humanA !== humanB) return humanA - humanB;
    return langRank(a.languageCode || a.lan) - langRank(b.languageCode || b.lan);
  });
}

function parseVttTime(raw) {
  const t = String(raw || '').trim().replace(',', '.');
  const parts = t.split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n))) return NaN;
  if (parts.length === 3) return Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000);
  if (parts.length === 2) return Math.round((parts[0] * 60 + parts[1]) * 1000);
  return NaN;
}

function parseVtt(raw) {
  const blocks = String(raw || '').replace(/\r/g, '').split(/\n\n+/);
  const segs = [];
  for (const block of blocks) {
    const lines = block.split('\n').filter((line) => line.trim());
    const timeLine = lines.find((line) => line.includes('-->'));
    if (!timeLine) continue;
    const [startRaw, endRaw] = timeLine.split('-->');
    const startMs = parseVttTime(startRaw);
    const endMs = parseVttTime(String(endRaw || '').trim().split(/\s+/)[0]);
    const text = lines
      .filter((line) => line !== timeLine && line !== 'WEBVTT' && !/^\d+$/.test(line))
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .trim();
    if (text && Number.isFinite(startMs)) {
      segs.push({
        startMs,
        endMs: Number.isFinite(endMs) ? endMs : startMs + 2000,
        text,
      });
    }
  }
  return segs;
}

function eventsFromYoutubeJson3(data) {
  return (data?.events || []).flatMap((event) => {
    const text = (event.segs || [])
      .map((seg) => seg.utf8 || '')
      .join('')
      .replace(/\n/g, ' ')
      .trim();
    if (!text) return [];
    const startMs = Number(event.tStartMs) || 0;
    return [{
      startMs,
      endMs: startMs + (Number(event.dDurationMs) || 2000),
      text,
    }];
  });
}

async function fetchYoutubeTimedtext(baseUrl, credentials = 'omit') {
  const url = new URL(baseUrl, 'https://www.youtube.com');
  url.searchParams.set('fmt', 'json3');
  const res = await fetch(url.href, { credentials });
  if (!res.ok) return [];
  const raw = await res.text();
  if (!raw.trim()) return [];
  try {
    return eventsFromYoutubeJson3(JSON.parse(raw));
  } catch {
    return [];
  }
}

function youtubeVideoIdFromUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.includes('youtu.be')) {
      return parsed.pathname.replace(/^\//, '').split('/')[0] || '';
    }
    const fromQuery = parsed.searchParams.get('v');
    if (fromQuery) return fromQuery;
    const nested = parsed.pathname.match(/\/(shorts|embed|live)\/([^/?#]+)/);
    return nested?.[2] || '';
  } catch {
    return '';
  }
}

/**
 * 网页自己的 timedtext 常被挖空（返回 200 但没有正文）。
 * 用 iOS 播放器身份再问一次，能拿到不带 xpe 的字幕地址。
 */
async function extractYoutubeViaIosPlayer(videoId) {
  if (!videoId) return { segs: [], reason: 'NO_TRACK', source: '' };
  const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      context: {
        client: {
          clientName: 'IOS',
          clientVersion: '20.10.38',
          deviceMake: 'Apple',
          deviceModel: 'iPhone16,2',
          osName: 'iOS',
          osVersion: '18.2.1',
          hl: 'en',
          gl: 'US',
        },
      },
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
    }),
  });
  if (!res.ok) return { segs: [], reason: 'NO_NATIVE', source: '' };
  const player = await res.json();
  const tracks = orderedCaptionTracks(captionTracksFromPlayer(player));
  if (!tracks.length) return { segs: [], reason: 'NO_TRACK', source: '' };
  for (const track of tracks) {
    const segs = await fetchYoutubeTimedtext(track.baseUrl, 'omit');
    if (segs.length) return { segs, reason: '', source: 'ios-player' };
  }
  return { segs: [], reason: 'TRACK_NOT_DOWNLOADABLE', source: '' };
}

function captionTracksFromPlayer(player) {
  return player?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
}

function parseObjectAfterMarker(text, marker) {
  const i = String(text || '').indexOf(marker);
  if (i < 0) return null;
  const start = text.indexOf('{', i);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let j = start; j < text.length; j += 1) {
    const ch = text[j];
    if (inStr) {
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === '\\') {
        esc = true;
        continue;
      }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, j + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

async function extractYoutubeFromDocument(url, doc = document) {
  const html = doc.documentElement?.innerHTML || '';
  const player = parseObjectAfterMarker(html, 'ytInitialPlayerResponse');
  const tracks = captionTracksFromPlayer(player);
  const track = pickCaptionTrack(tracks);
  if (!track?.baseUrl) return [];
  return fetchYoutubeTimedtext(track.baseUrl);
}

/**
 * 注入到 YouTube 页面里跑。必须自包含，不能引用本文件其他函数。
 * YouTube 现在经常把 timedtext 接口挖空，需要在页面自己的环境里再试转写文稿。
 */
async function extractYoutubeInPage() {
  function eventsFromJson3(data) {
    return (data?.events || []).flatMap((event) => {
      const text = (event.segs || []).map((seg) => seg.utf8 || '').join('').replace(/\n/g, ' ').trim();
      if (!text) return [];
      const startMs = Number(event.tStartMs) || 0;
      return [{ startMs, endMs: startMs + (Number(event.dDurationMs) || 2000), text }];
    });
  }

  function parseVttLocal(raw) {
    const blocks = String(raw || '').replace(/\r/g, '').split(/\n\n+/);
    const segs = [];
    for (const block of blocks) {
      const lines = block.split('\n').filter((line) => line.trim());
      const timeLine = lines.find((line) => line.includes('-->'));
      if (!timeLine) continue;
      const [startRaw, endRaw] = timeLine.split('-->');
      const toMs = (value) => {
        const parts = String(value || '').trim().replace(',', '.').split(':').map(Number);
        if (parts.length === 3) return Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000);
        if (parts.length === 2) return Math.round((parts[0] * 60 + parts[1]) * 1000);
        return NaN;
      };
      const startMs = toMs(startRaw);
      const endMs = toMs(String(endRaw || '').trim().split(/\s+/)[0]);
      const text = lines
        .filter((line) => line !== timeLine && line !== 'WEBVTT' && !/^\d+$/.test(line))
        .join(' ')
        .replace(/<[^>]+>/g, '')
        .trim();
      if (text && Number.isFinite(startMs)) {
        segs.push({ startMs, endMs: Number.isFinite(endMs) ? endMs : startMs + 2000, text });
      }
    }
    return segs;
  }

  function collectTranscript(node, out) {
    if (!node || typeof node !== 'object') return;
    const renderer = node.transcriptSegmentRenderer;
    if (renderer) {
      const text = (
        renderer.snippet?.simpleText
        || (renderer.snippet?.runs || []).map((run) => run.text).join('')
        || ''
      ).trim();
      if (text) {
        out.push({
          startMs: Number(renderer.startMs) || 0,
          endMs: Number(renderer.endMs) || 0,
          text,
        });
      }
    }
    Object.values(node).forEach((child) => collectTranscript(child, out));
  }

  const player = document.getElementById('movie_player')?.getPlayerResponse?.()
    || window.ytInitialPlayerResponse
    || null;
  const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];

  async function downloadTracks(list, source) {
    const ranked = [...list].sort((a, b) => {
      const asr = (x) => (x.kind === 'asr' ? 1 : 0);
      if (asr(a) !== asr(b)) return asr(a) - asr(b);
      const rank = (x) => {
        const code = String(x.languageCode || '').toLowerCase();
        const order = ['zh-hans', 'zh-cn', 'zh', 'zh-hant', 'zh-tw', 'en'];
        const hit = order.findIndex((lang) => code === lang || code.startsWith(`${lang}-`));
        return hit < 0 ? 80 : hit;
      };
      return rank(a) - rank(b);
    });
    for (const item of ranked) {
      if (!item?.baseUrl) continue;
      try {
        const url = new URL(item.baseUrl, location.origin);
        url.searchParams.set('fmt', 'json3');
        const res = await fetch(url.href, { credentials: 'include' });
        const raw = await res.text();
        if (!raw.trim()) continue;
        const segs = eventsFromJson3(JSON.parse(raw));
        if (segs.length) return { segs, reason: '', source };
      } catch { /* 试下一条轨道 */ }
    }
    return null;
  }

  const fromWeb = await downloadTracks(tracks, 'timedtext-web');
  if (fromWeb) return fromWeb;

  const videoId = new URLSearchParams(location.search).get('v')
    || (location.pathname.match(/\/(shorts|embed|live)\/([^/?#]+)/) || [])[2]
    || '';
  if (videoId) {
    try {
      const playerRes = await fetch('/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'IOS',
              clientVersion: '20.10.38',
              deviceMake: 'Apple',
              deviceModel: 'iPhone16,2',
              osName: 'iOS',
              osVersion: '18.2.1',
              hl: 'en',
              gl: 'US',
            },
          },
          videoId,
          contentCheckOk: true,
          racyCheckOk: true,
        }),
      });
      const iosPlayer = await playerRes.json();
      const iosTracks = iosPlayer?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
      const fromIos = await downloadTracks(iosTracks, 'ios-player-page');
      if (fromIos) return fromIos;
    } catch { /* 页面里的 iOS 通道失败再试转写文稿 */ }
  }

  try {
    const ytcfg = window.ytcfg;
    const context = ytcfg?.get?.('INNERTUBE_CONTEXT');
    const visitor = ytcfg?.get?.('VISITOR_DATA') || '';
    const panels = window.ytInitialData?.engagementPanels || [];
    let params = '';
    for (const panel of panels) {
      const endpoint = panel?.engagementPanelSectionListRenderer
        ?.content?.continuationItemRenderer?.continuationEndpoint?.getTranscriptEndpoint;
      if (endpoint?.params) {
        params = decodeURIComponent(endpoint.params);
        break;
      }
    }
    if (context && params) {
      const res = await fetch('/youtubei/v1/get_transcript?prettyPrint=false', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-visitor-id': visitor,
        },
        credentials: 'same-origin',
        body: JSON.stringify({ context, params }),
      });
      const data = await res.json();
      const segs = [];
      collectTranscript(data, segs);
      if (segs.length) return { segs, reason: '', source: 'get_transcript' };
    }
  } catch { /* 转写文稿接口也拿不到就走下面的原因 */ }

  try {
    const btn = Array.from(document.querySelectorAll('button,[aria-label]'))
      .find((el) => /转写文稿|显示文字记录|Show transcript/i.test(el.getAttribute('aria-label') || el.textContent || ''));
    if (btn) btn.click();
    await new Promise((resolve) => setTimeout(resolve, 1600));
    const segs = Array.from(document.querySelectorAll('ytd-transcript-segment-renderer')).map((el, index) => {
      const stamp = (el.querySelector('.segment-timestamp') || {}).textContent || '';
      const text = String((el.querySelector('.segment-text') || el).textContent || '').replace(stamp, '').trim();
      const parts = stamp.trim().split(':').map(Number);
      let startMs = index * 2000;
      if (parts.length === 2 && parts.every((n) => !Number.isNaN(n))) startMs = (parts[0] * 60 + parts[1]) * 1000;
      if (parts.length === 3 && parts.every((n) => !Number.isNaN(n))) startMs = (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
      return { startMs, endMs: startMs + 2000, text };
    }).filter((seg) => seg.text);
    if (segs.length) return { segs, reason: '', source: 'transcript-dom' };
  } catch { /* 面板里也没有字 */ }

  if (tracks.length) {
    return { segs: [], reason: 'TRACK_NOT_DOWNLOADABLE', source: '' };
  }
  return { segs: [], reason: 'NO_TRACK', source: '' };
}

async function extractBilibiliFromDocument(url, doc = document) {
  const bvid = String(url || '').match(/\/video\/(BV[\w]+)/i)?.[1];
  if (!bvid) return [];
  const html = doc.documentElement?.innerHTML || '';
  const cid = Number((html.match(/"cid"\s*:\s*(\d+)/) || [])[1]);
  if (!cid) return [];

  const api = `https://api.bilibili.com/x/player/v2?bvid=${encodeURIComponent(bvid)}&cid=${cid}`;
  const res = await fetch(api, { credentials: 'include' });
  if (!res.ok) return [];
  const payload = await res.json();
  const list = payload?.data?.subtitle?.subtitles || [];
  const track = pickCaptionTrack(list.map((item) => ({
    ...item,
    languageCode: item.lan,
  })));
  if (!track?.subtitle_url) return [];

  const subUrl = track.subtitle_url.startsWith('http')
    ? track.subtitle_url
    : `https:${track.subtitle_url}`;
  const subRes = await fetch(subUrl);
  if (!subRes.ok) return [];
  const sub = await subRes.json();
  return (sub.body || [])
    .map((item) => ({
      startMs: Math.round(Number(item.from) * 1000),
      endMs: Math.round(Number(item.to) * 1000),
      text: String(item.content || '').trim(),
    }))
    .filter((seg) => seg.text);
}

async function extractFromTextTracks(video, doc = document) {
  const found = [];

  if (video?.textTracks?.length) {
    const tracks = Array.from(video.textTracks)
      .filter((track) => track.kind === 'subtitles' || track.kind === 'captions');
    for (const track of tracks) {
      try {
        track.mode = 'hidden';
      } catch { /* 有的站点不许改 */ }
    }
    await new Promise((resolve) => setTimeout(resolve, 280));
    for (const track of tracks) {
      const cues = track.cues ? Array.from(track.cues) : [];
      const segs = cues
        .map((cue) => ({
          startMs: Math.round(cue.startTime * 1000),
          endMs: Math.round(cue.endTime * 1000),
          text: String(cue.text || '').replace(/<[^>]+>/g, '').trim(),
        }))
        .filter((seg) => seg.text);
      if (segs.length > found.length) found.splice(0, found.length, ...segs);
    }
  }

  const nodes = [
    ...(video?.querySelectorAll?.('track') || []),
    ...Array.from(doc.querySelectorAll('track[src]')),
  ];
  for (const node of nodes) {
    const src = node.src || node.getAttribute?.('src');
    if (!src) continue;
    try {
      const text = await fetch(src).then((res) => res.text());
      const segs = parseVtt(text);
      if (segs.length > found.length) found.splice(0, found.length, ...segs);
    } catch { /* 跨域或 DRM 资源跳过 */ }
  }

  return found;
}

/**
 * 字幕适配器基类约定
 *
 * @typedef {Object} SubtitleSegment
 * @property {number} startMs
 * @property {number} endMs
 * @property {string} text
 *
 * @typedef {Object} SubtitleAdapter
 * @property {string} id
 * @property {(url: string) => boolean} match
 * @property {(ctx: { url: string, video: HTMLVideoElement|null, document: Document }) => Promise<SubtitleSegment[]|null>} fetchSubtitles
 */

const AdapterStatus = {
  OK: 'ok',
  NOT_AVAILABLE: 'not_available',
  DRM_BLOCKED: 'drm_blocked',
};

/**
 * @param {Partial<SubtitleAdapter>} adapter
 * @returns {SubtitleAdapter}
 */
function defineAdapter(adapter) {
  if (!adapter.id || !adapter.match || !adapter.fetchSubtitles) {
    throw new Error('SubtitleAdapter requires id, match, fetchSubtitles');
  }
  return /** @type {SubtitleAdapter} */ (adapter);
}

/**
 * YouTube：优先读播放器里的字幕清单，再拉 timedtext。
 */

const YOUTUBE_HOSTS = ['youtube.com', 'youtu.be', 'www.youtube.com', 'm.youtube.com'];

function isYouTube(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return YOUTUBE_HOSTS.some((h) => host === h.replace(/^www\./, '') || host.endsWith('youtube.com'));
  } catch {
    return false;
  }
}

const youtubeAdapter = defineAdapter({
  id: 'youtube',
  match: isYouTube,

  async fetchSubtitles({ url, document: doc }) {
    const fromPage = await extractYoutubeFromDocument(url, doc || document);
    if (fromPage.length) return fromPage;
    const fromIos = await extractYoutubeViaIosPlayer(youtubeVideoIdFromUrl(url));
    return fromIos.segs.length ? fromIos.segs : null;
  },
});

/**
 * 知乎知学堂：课程视频一般没有可拉取的字幕文件，快速返回空并走 ASR。
 */

const PATHS = [
  /\/xen\/market\/training\/training-video\//i,
  /\/education\/training\//i,
  /\/education\/video-course\//i,
];

function isZhihuTraining(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, '');
    if (host !== 'zhihu.com') return false;
    return PATHS.some((re) => re.test(u.pathname));
  } catch {
    return false;
  }
}

const zhihuAdapter = defineAdapter({
  id: 'zhihu-zhixuetang',
  match: isZhihuTraining,

  async fetchSubtitles() {
    return null;
  },
});

/**
 * 常见课程站：B 站可直接拉字幕文件；其余站留给通用 HTML5 轨道兜底。
 */

const COURSE_PATTERNS = [
  /coursera\.org/i,
  /udemy\.com/i,
  /edx\.org/i,
  /bilibili\.com\/video/i,
];

const genericCourseAdapter = defineAdapter({
  id: 'generic-course',
  match: (url) => COURSE_PATTERNS.some((re) => re.test(url)),

  async fetchSubtitles({ url, document: doc }) {
    if (/bilibili\.com\/video/i.test(url)) {
      const segs = await extractBilibiliFromDocument(url, doc || document);
      return segs.length ? segs : null;
    }
    return null;
  },
});

/** @type {import('./base.js').SubtitleAdapter[]} */
const adapters = [
  zhihuAdapter,
  youtubeAdapter,
  genericCourseAdapter,
];

/**
 * @param {string} url
 * @returns {import('./base.js').SubtitleAdapter | null}
 */
function getAdapterForUrl(url) {
  return adapters.find((a) => a.match(url)) ?? null;
}

function listAdapters() {
  return adapters.map((a) => ({ id: a.id }));
}

/**
 * Content Script：video 事件监听、原生字幕探测、点击字幕跳转
 */

let activeVideo = null;
let tickTimer = null;

function findPrimaryVideo() {
  const videos = Array.from(document.querySelectorAll('video'));
  if (videos.length === 0) return null;
  return videos.find((v) => !v.paused && v.currentTime > 0) || videos[0];
}

function emit(event, video = activeVideo) {
  if (!video) return;
  chrome.runtime.sendMessage({
    type: 'VIDEO_TIME_EVENT',
    event,
    videoTimeMs: Math.round(video.currentTime * 1000),
    wallClockMs: Date.now(),
    playbackRate: video.playbackRate || 1,
    paused: video.paused,
  }).catch(() => {});
}

function bindVideoEvents(video) {
  if (!video || video.dataset.asrBound) return;
  video.dataset.asrBound = '1';
  activeVideo = video;

  ['play', 'pause', 'seeked', 'ratechange'].forEach((ev) => {
    video.addEventListener(ev, () => {
      activeVideo = video;
      emit(ev, video);
    });
  });
}

function observeVideos() {
  bindVideoEvents(findPrimaryVideo());
  const observer = new MutationObserver(() => bindVideoEvents(findPrimaryVideo()));
  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }
}

function startClock() {
  stopClock();
  tickTimer = setInterval(() => {
    const video = findPrimaryVideo();
    if (!video) return;
    bindVideoEvents(video);
    emit(video.paused ? 'pause' : 'tick', video);
  }, 1000);
}

function stopClock() {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

async function fetchNativeSubtitles() {
  const video = findPrimaryVideo();
  const adapter = getAdapterForUrl(location.href);

  if (adapter) {
    try {
      const subtitles = await adapter.fetchSubtitles({ url: location.href, video, document });
      if (subtitles?.length) {
        return { ok: true, subtitles, adapterId: adapter.id };
      }
    } catch { /* 站点适配失败再试通用轨道 */ }
  }

  try {
    const subtitles = await extractFromTextTracks(video, document);
    if (subtitles?.length) {
      return { ok: true, subtitles, adapterId: 'html5-track' };
    }
  } catch { /* 没有网页字幕就走 ASR */ }

  return { ok: false, subtitles: null, reason: adapter ? 'NO_NATIVE' : 'NO_ADAPTER' };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'FETCH_NATIVE_SUBTITLES') {
    if (window !== window.top && !findPrimaryVideo()) return false;
    fetchNativeSubtitles().then(sendResponse);
    return true;
  }

  if (message.type === 'GET_ACTIVE_VIDEO_TIME' || message.type === 'SYNC_VIDEO_CLOCK') {
    const video = findPrimaryVideo();
    bindVideoEvents(video);
    if (video) emit(message.type === 'SYNC_VIDEO_CLOCK' ? 'sync' : 'tick', video);
    if (message.type === 'SYNC_VIDEO_CLOCK') startClock();
    sendResponse({
      videoTimeMs: video ? Math.round(video.currentTime * 1000) : 0,
      hasVideo: !!video,
      playbackRate: video?.playbackRate || 1,
      paused: Boolean(video?.paused),
    });
    return false;
  }

  if (message.type === 'STOP_VIDEO_CLOCK') {
    stopClock();
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'SEEK_VIDEO') {
    const video = findPrimaryVideo();
    if (video && Number.isFinite(message.videoTimeMs)) {
      video.currentTime = message.videoTimeMs / 1000;
      video.play().catch(() => {});
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false, error: 'NO_VIDEO' });
    }
    return false;
  }

  return false;
});

if (document.body) observeVideos();
else document.addEventListener('DOMContentLoaded', observeVideos, { once: true });

})();
