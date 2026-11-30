import fs from 'node:fs';
import { spawn } from 'node:child_process';

const grandchild = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
fs.writeFileSync('grandchild.pid', String(grandchild.pid));
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
