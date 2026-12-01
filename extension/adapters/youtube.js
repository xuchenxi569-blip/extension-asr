/**
 * YouTube：优先读播放器里的字幕清单，再拉 timedtext。
 */

import { defineAdapter } from './base.js';
import { extractYoutubeFromDocument, extractYoutubeViaIosPlayer, youtubeVideoIdFromUrl } from '../lib/native-subtitles.js';

const YOUTUBE_HOSTS = ['youtube.com', 'youtu.be', 'www.youtube.com', 'm.youtube.com'];

function isYouTube(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return YOUTUBE_HOSTS.some((h) => host === h.replace(/^www\./, '') || host.endsWith('youtube.com'));
  } catch {
    return false;
  }
}

export const youtubeAdapter = defineAdapter({
  id: 'youtube',
  match: isYouTube,

  async fetchSubtitles({ url, document: doc }) {
    const fromPage = await extractYoutubeFromDocument(url, doc || document);
    if (fromPage.length) return fromPage;
    const fromIos = await extractYoutubeViaIosPlayer(youtubeVideoIdFromUrl(url));
    return fromIos.segs.length ? fromIos.segs : null;
  },
});
