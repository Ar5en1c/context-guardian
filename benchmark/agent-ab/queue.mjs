import { spawn } from 'node:child_process';
const ids = ['J1','J2','J3','J4','J5','H1','H2','H3','H4','H5'];
const jobs = [];
for (const rep of [1, 2]) for (const id of ids) for (const arm of ['N', 'B', 'A']) jobs.push([id, arm, rep]);
let i = 0, running = 0;
await new Promise((resolve) => {
  const next = () => {
    while (running < 3 && i < jobs.length) {
      const j = jobs[i++]; running++;
      const p = spawn('node', ['run-agent2.mjs', ...j.map(String)], { stdio: 'inherit' });
      p.on('close', () => { running--; if (i >= jobs.length && running === 0) resolve(); else next(); });
    }
  };
  next();
});
console.log('ALL DONE');
