// Real CLI with a small local RESP server: build must persist, QUIT Redis and exit on success/failure.
const net = require('node:net'), http = require('node:http'), fs = require('node:fs');
const os = require('node:os'), path = require('node:path'), assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deha-build-redis-'));
const home = path.join(dir, 'home'); fs.mkdirSync(home);
let quits = 0, sets = 0, requests = 0;
const sockets = new Set();
function parse(buffer, start = 0) {
  const end = buffer.indexOf('\r\n', start); if (end < 0) return;
  const type = String.fromCharCode(buffer[start]), size = Number(buffer.toString('utf8', start + 1, end));
  let next = end + 2;
  if (type === '$') { if (buffer.length < next + size + 2) return; return { value: buffer.toString('utf8', next, next + size), end: next + size + 2 }; }
  if (type !== '*') throw new Error('Unexpected RESP input');
  const value = [];
  for (let i = 0; i < size; i++) { const item = parse(buffer, next); if (!item) return; value.push(item.value); next = item.end; }
  return { value, end: next };
}
const redis = net.createServer(socket => {
  sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
  let buffer = Buffer.alloc(0);
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const message = parse(buffer); if (!message) break; buffer = buffer.subarray(message.end);
      const command = message.value[0].toLowerCase();
      if (command === 'info') { const info = 'redis_version:7.2.0\r\nloading:0\r\n'; socket.write('$' + Buffer.byteLength(info) + '\r\n' + info + '\r\n'); }
      else if (command === 'get') socket.write('$-1\r\n');
      else if (command === 'quit') { quits++; socket.end('+OK\r\n'); }
      else { if (command === 'set') sets++; socket.write('+OK\r\n'); }
    }
  });
});
const api = http.createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw); requests++;
  const content = body.model === 'planner-fixture' ? '- [ ] Implement fixture\n[STATUS: COMPLETE]' : 'No implementation produced.';
  if (body.stream) { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\ndata: [DONE]\n\n'); }
  else { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: {} })); }
});
function launch(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve(__dirname, '../dist/index.js'), 'build', ...args], { cwd: dir, env, windowsHide: true });
    let output = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Build kept Redis open: ' + output.slice(-1800))); }, 15000);
    child.stdout.on('data', chunk => output += chunk); child.stderr.on('data', chunk => output += chunk);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, output }); });
  });
}
(async () => {
  await Promise.all([new Promise(resolve => redis.listen(0, '127.0.0.1', resolve)), new Promise(resolve => api.listen(0, '127.0.0.1', resolve))]);
  const base = 'http://127.0.0.1:' + api.address().port;
  const env = { ...process.env, USERPROFILE: home, HOME: home, REDIS_URL: 'redis://127.0.0.1:' + redis.address().port,
    PLANNER_PROVIDER: 'custom', PLANNER_MODEL: 'planner-fixture', PLANNER_API_KEY: 'dummy', PLANNER_API_URL: base + '/v1',
    CODER_PROVIDER: 'custom', CODER_MODEL: 'coder-fixture', CODER_API_KEY: 'dummy', CODER_API_URL: base + '/v1',
    PIPELINE_CHECKPOINTS: '0', PIPELINE_MAX_ITERATIONS: '1', DEHA_AUTO_START_SERVICES: '0', DEHA_MCP_AUTOCONNECT: '0', DEHA_CHECK_UPDATES: '0', DEHA_MAX_CONTEXT_TOKENS: '64000', NO_COLOR: '1', FORCE_COLOR: '0' };
  const planned = await launch(['Persist planned fixture', '--plan-only'], env);
  assert.equal(planned.code, 0, planned.output.slice(-1800)); assert.equal(quits, 1);
  const failed = await launch(['Fail with missing implementation', '--no-planner', '--no-judge', '--coder-mode', 'blocks'], env);
  assert.equal(failed.code, 1, failed.output.slice(-1800)); assert.equal(quits, 2); assert(sets > 0);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, '.deha/session-buffer.json'), 'utf8'));
  assert.equal(saved.activeTask.taskState, 'INTERRUPTED'); assert.equal(requests, 2);
  console.log(JSON.stringify({ passed: ['build success persists and exits 0', 'build failure persists and exits 1', 'both paths QUIT a live Redis connection'], quits, sets, artifacts: dir }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => { for (const socket of sockets) socket.destroy(); redis.close(); api.closeAllConnections(); api.close(); });
