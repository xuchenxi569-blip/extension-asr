const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const root = path.resolve(__dirname, '..');
const log = path.join(root, 'logs', 'backend.log');
fs.mkdirSync(path.dirname(log), {recursive:true, mode:0o700});
function write(chunk) {
  if (fs.existsSync(log) && fs.statSync(log).size > 5*1024*1024) {
    fs.rmSync(log+'.3', {force:true});
    for(let i=2;i>=1;i--) if(fs.existsSync(log+'.'+i)) fs.renameSync(log+'.'+i,log+'.'+(i+1));
    fs.renameSync(log,log+'.1');
  }
  fs.appendFileSync(log,chunk,{mode:0o600});
}
const child=spawn(process.execPath,['src/index.js'],{cwd:path.join(root,'backend'),stdio:['ignore','pipe','pipe']});
child.stdout.on('data',write);child.stderr.on('data',write);
child.on('error',e=>{write(Buffer.from(e.message+'\n'));process.exit(1)});
child.on('exit',code=>process.exit(code||0));
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>child.kill(signal));
