// node run-agent2.mjs <qid> <N|B|A> <rep>   N=native, B=context-guardian BEFORE (HEAD build), A=AFTER (this branch)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const AG = path.dirname(new URL(import.meta.url).pathname);
const { exactTokens } = await import('/Users/kuldeepsingh/MyProjects/context-guardian/dist/tokens.js');
const [qid, arm, rep] = process.argv.slice(2);
const qs = JSON.parse(fs.readFileSync(`${AG}/../eval/queries.json`, 'utf8'));
const q = qs.find((x) => x.id === qid);
const repo = q.repo === 'JAT' ? 'jat' : 'hono';
const cwd = `${AG}/clones/${repo}-${arm}`;
let prompt = `${q.q}\n\nAnswer in under 150 words. Cite the exact file paths and the function/constant names that answer it. Read-only exploration only.`;
if (arm !== 'N') {
  prompt += `\n\nUse the context-guardian MCP tools: call sync_workspace once, then use search_pack (mcp__context-guardian__search_pack) as your FIRST step to locate relevant code. After that you may use Read and Grep to verify.`;
  if (arm === 'A') prompt += ` When you call sync_workspace pass cacheDir "/tmp/cg-eval-cache-v2/agent-${repo}" so the repository itself is not written to.`;
}
const allowed = arm !== 'N' ? 'Read,Grep,Glob,mcp__context-guardian__sync_workspace,mcp__context-guardian__search_pack' : 'Read,Grep,Glob';
const mcp = { N: 'mcp-none.json', B: 'mcp-before.json', A: 'mcp-after.json' }[arm];
const args = ['-p', prompt, '--model', 'haiku', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--mcp-config', `${AG}/${mcp}`, '--allowedTools', allowed, '--disallowedTools', 'Bash,Edit,Write,Agent,WebFetch,WebSearch,NotebookEdit,TodoWrite', '--no-session-persistence', '--permission-mode', 'dontAsk'];
const t0 = Date.now();
const p = spawn('claude', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
let buf = '', err = '';
const calls = {}; let resultTok = 0; let final = null; const order = []; const spResults = [];
const idToName = {};
p.stdout.on('data', (d) => { buf += d; });
p.stderr.on('data', (d) => { err += d; });
p.on('close', (code) => {
  for (const line of buf.split('\n')) {
    if (!line.trim()) continue; let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.type === 'assistant') for (const b of e.message?.content || []) if (b.type === 'tool_use') { calls[b.name] = (calls[b.name] || 0) + 1; idToName[b.id] = b.name; order.push(b.name); }
    if (e.type === 'user') for (const b of e.message?.content || []) if (b.type === 'tool_result') {
      const txt = typeof b.content === 'string' ? b.content : (b.content || []).map((c) => c.text || '').join('\n');
      const t = exactTokens(txt); resultTok += t;
      if ((idToName[b.tool_use_id] || '').includes('search_pack')) spResults.push(t);
    }
    if (e.type === 'result') final = e;
  }
  const ans = (final?.result || '').toLowerCase();
  const ident = (n) => { const w = (n.match(/[A-Za-z_$][\w$]*/g) || []).filter((x) => !['async', 'function', 'class', 'export', 'const'].includes(x)); return w.sort((a, b) => b.length - a.length)[0] || n; };
  const gfile = q.gold.filter((g) => ans.includes(g.file.split('/').pop().toLowerCase())).length / q.gold.length;
  const gname = q.gold.filter((g) => ans.includes(ident(g.needle).toLowerCase())).length / q.gold.length;
  const out = { qid, arm, rep, code, wallMs: Date.now() - t0, calls, order, toolResultTokens: resultTok, searchPackTokens: spResults, turns: final?.num_turns, cost: final?.total_cost_usd, gfile, gname, answer: final?.result, isError: final?.is_error, stderr: err.slice(0, 300) };
  fs.mkdirSync(`${AG}/out`, { recursive: true });
  fs.writeFileSync(`${AG}/out/${qid}-${arm}-r${rep}.json`, JSON.stringify(out, null, 1));
  console.log(qid, arm, rep, code, `turns=${out.turns} resultTok=${resultTok} cost=${out.cost?.toFixed?.(4)} wall=${out.wallMs}ms gfile=${gfile} gname=${gname} sp=${JSON.stringify(spResults)}`);
});
