/**
 * 常见课程站：B 站可直接拉字幕文件；其余站留给通用 HTML5 轨道兜底。
 */

import { defineAdapter } from './base.js';
import { extractBilibiliFromDocument } from '../lib/native-subtitles.js';

const COURSE_PATTERNS = [
  /coursera\.org/i,
  /udemy\.com/i,
  /edx\.org/i,
  /bilibili\.com\/video/i,
];

export const genericCourseAdapter = defineAdapter({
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
