import {readFileSync,writeFileSync} from 'node:fs';
const root=new URL('../extension/',import.meta.url);
const files=['lib/native-subtitles.js','adapters/base.js','adapters/youtube.js','adapters/zhihu.js','adapters/generic-course.js','adapters/registry.js','content/content.js'];
const parts=files.map(f=>readFileSync(new URL(f,root),'utf8').replace(/^import .*?;\s*/gm,'').replace(/^export /gm,''));
writeFileSync(new URL('content/content.bundle.js',root),'(()=>{\n'+parts.join('\n')+'\n})();\n');
console.log('Content script built.');
