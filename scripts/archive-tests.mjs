// Offline archive test harness; never a live-provider qualification command.
import { readFileSync, existsSync, mkdirSync, mkdtempSync, chmodSync, symlinkSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
process.umask(0o077);
const root = fileURLToPath(new URL('../', import.meta.url));
const plan = JSON.parse(readFileSync(join(root, 'archive-test-plan.json'), 'utf8'));
const args = process.argv.slice(2);
const group = args.shift();
let files;
if (group === '--file') {
 const file = args.shift();
 if (!plan.files.some(row => row.file === file)) throw new Error('File must be in archive-test-plan.json');
 files = [file];
} else {
 files = plan.groups[group];
 if (!files) throw new Error(`Choose a named group: ${Object.keys(plan.groups).join(', ')}; or --file src/known.test.ts. No all-suite command is provided.`);
}
const list = args.includes('--list');
const blocker = args.includes('--script-blocker');
if (args.some(arg => !['--list', '--script-blocker'].includes(arg))) throw new Error('Unknown archive harness option');
const pattern = plan.patterns?.[group];
for (const file of files) {
 const expected=plan.files.find(row=>row.file===file)?.sha256;
 const actual=createHash('sha256').update(readFileSync(join(root,file))).digest('hex');
 if(actual!==expected) throw new Error(`Test source changed since matrix generation: ${file}`);
}
if (list) {
 console.log(JSON.stringify({group, files, testNamePattern:pattern ?? null, fixture:blocker?'script blocker':'inert native true', scope:'offline fixture tests only'},null,2));
 process.exit(0);
}
if (process.platform === 'win32' || !existsSync('/usr/bin/true')) throw new Error('This recipe requires a POSIX native /usr/bin/true fixture; other hosts need separate qualification.');
const state = join(root,'.aegis');
const marker = join(state,'.archive-test-state');
if (existsSync(state) && readdirSync(state).length && !existsSync(marker)) throw new Error('Use a disposable source copy with no active .aegis state. Existing state is not deleted.');
mkdirSync(state,{recursive:true,mode:0o700});
writeFileSync(marker,'archive fixture state only\n',{mode:0o600});
const work = mkdtempSync(join(tmpdir(),'aegis-archive-test-'));chmodSync(work,0o700);
for(const name of ['bin','home','tmp'])mkdirSync(join(work,name),{mode:0o700});
for(const name of ['claude','codex','deepseek','dsh','aider']) {
 const file=join(work,'bin',name);
 if(blocker){writeFileSync(file,'#!/bin/sh\nprintf "%s\\n" "Archive fixture: real provider disabled" >&2\nexit 97\n',{mode:0o700});}
 else symlinkSync('/usr/bin/true',file);
}
const env={PATH:[join(work,'bin'),dirname(process.execPath),'/usr/bin','/bin','/usr/sbin','/sbin'].join(':'),HOME:join(work,'home'),TMPDIR:join(work,'tmp'),CI:'1',NO_COLOR:'1',npm_config_cache:join(work,'npm-cache'),npm_config_update_notifier:'false'};
const command=[join(root,'node_modules/vitest/vitest.mjs'),'run','--no-file-parallelism',...files,'--reporter=default','--reporter=json',`--outputFile.json=${join(work,'results.json')}`];
if(pattern)command.push('--testNamePattern',pattern);
writeFileSync(join(work,'command.json'),JSON.stringify({group,files,command,fixture:blocker?'script blocker':'native /usr/bin/true aliases',scope:'no real provider binaries/credentials; not product or security qualification'},null,2)+'\n');
console.log(`Private fixture results: ${work}`);
const child=spawn(process.execPath,command,{cwd:root,env,stdio:'inherit',detached:true});
const timer=setTimeout(()=>{try{process.kill(-child.pid,'SIGTERM');}catch{}},300000);
child.on('error',error=>{clearTimeout(timer);console.error(error.message);process.exitCode=1;});
child.on('exit',(code,signal)=>{clearTimeout(timer);writeFileSync(join(work,'exit.json'),JSON.stringify({code,signal})+'\n');process.exitCode=code??1;});
