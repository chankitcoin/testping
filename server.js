// Ping Test Dashboard - local server (no dependencies)
// Run: node server.js  then open http://localhost:5173
const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');
const dns = require('dns').promises;
const { execFile } = require('child_process');

const PORT = Number(process.env.PORT) || 5173;
const TIMEOUT_MS = 2000;

// Fixed targets only: the server never pings a host the browser sends it.
const TARGETS = {
  youtube: 'www.youtube.com',
  google: 'www.google.com',
  facebook: 'www.facebook.com',
};

// ---------- home router (default gateway) ----------
// Set ROUTER_IP=192.168.1.1 to override auto-detection.
let routerIp = null;
const isIPv4 = (s) => /^(\d{1,3})(\.\d{1,3}){3}$/.test(s) && s.split('.').every((n) => Number(n) <= 255);

function detectRouter() {
  if (process.env.ROUTER_IP && isIPv4(process.env.ROUTER_IP)) return Promise.resolve(process.env.ROUTER_IP);
  return new Promise((resolve) => {
    const done = (ip) => resolve(ip && isIPv4(ip) ? ip : null);
    if (process.platform === 'win32') {
      execFile('route', ['print', '-4', '0.0.0.0'], { windowsHide: true }, (err, out) => {
        // "0.0.0.0  0.0.0.0  <gateway>  <interface>  <metric>": pick the lowest metric
        const routes = [...String(out || '').matchAll(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)\s+\S+\s+(\d+)\s*$/gm)]
          .map((m) => ({ gw: m[1], metric: Number(m[2]) }))
          .sort((a, b) => a.metric - b.metric);
        done(routes[0] && routes[0].gw);
      });
    } else if (process.platform === 'darwin') {
      execFile('route', ['-n', 'get', 'default'], (err, out) => done((String(out).match(/gateway:\s*(\S+)/) || [])[1]));
    } else {
      execFile('ip', ['route', 'show', 'default'], (err, out) => done((String(out).match(/default via (\S+)/) || [])[1]));
    }
  });
}

// ICMP ping through the system ping command (works without admin rights).
function icmpPing(host) {
  const isWin = process.platform === 'win32';
  const args = isWin
    ? ['-n', '1', '-w', String(TIMEOUT_MS), host]
    : ['-c', '1', '-W', String(Math.ceil(TIMEOUT_MS / 1000)), host];
  return new Promise((resolve) => {
    execFile('ping', args, { timeout: TIMEOUT_MS + 1500, windowsHide: true }, (err, stdout) => {
      const text = String(stdout || '');
      // Matches "time=12ms", "time<1ms", "เวลา=12ms", "time=12.3 ms" in any locale
      const m = text.match(/[=<]\s*([\d.]+)\s*ms/i);
      if (m) {
        const v = parseFloat(m[1]);
        resolve(/<\s*[\d.]+\s*ms/i.test(m[0]) ? Math.min(v, 1) : v);
      } else {
        resolve(null);
      }
    });
  });
}

// TCP connect time to port 443 (DNS lookup excluded from the timing).
async function tcpPing(host) {
  let address;
  try {
    ({ address } = await dns.lookup(host));
  } catch {
    return null;
  }
  return new Promise((resolve) => {
    const start = process.hrtime.bigint();
    const sock = net.connect({ host: address, port: 443 });
    const done = (v) => { sock.destroy(); resolve(v); };
    sock.setTimeout(TIMEOUT_MS, () => done(null));
    sock.once('error', () => done(null));
    sock.once('connect', () => {
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      done(Math.round(ms * 10) / 10);
    });
  });
}

// mode "both": ICMP results use the plain key, TCP results use "<key>_tcp".
// The router is always measured with ICMP (routers often have no port 443 open).
async function pingAll(mode, withRouter) {
  const keys = Object.keys(TARGETS);
  const jobs = [];
  if (withRouter && routerIp) jobs.push(['router', icmpPing(routerIp)]);
  for (const k of keys) {
    if (mode === 'icmp' || mode === 'both') jobs.push([k, icmpPing(TARGETS[k])]);
    if (mode === 'tcp') jobs.push([k, tcpPing(TARGETS[k])]);
    if (mode === 'both') jobs.push([k + '_tcp', tcpPing(TARGETS[k])]);
  }
  const values = await Promise.all(jobs.map((j) => j[1]));
  const results = {};
  jobs.forEach(([k], i) => { results[k] = values[i]; });
  return results;
}

// ---------- saved results: one JSON file per test in ./results ----------
const RESULTS_DIR = path.join(__dirname, 'results');
fs.mkdirSync(RESULTS_DIR, { recursive: true });
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);
const resultFile = (id) => path.join(RESULTS_DIR, `${id}.json`);

function listResults() {
  const tests = [];
  for (const f of fs.readdirSync(RESULTS_DIR)) {
    if (!f.endsWith('.json')) continue;
    try {
      const t = JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, f), 'utf8'));
      if (t && Array.isArray(t.samples)) tests.push(t);
    } catch (e) {
      console.warn(`Skipping unreadable result file ${f}: ${e.message}`);
    }
  }
  return tests.sort((a, b) => b.startedAt - a.startedAt);
}

function writeResult(test) {
  // Write to a temp file then rename, so a crash never leaves a half-written file.
  const tmp = resultFile(test.id) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(test, null, 1));
  fs.renameSync(tmp, resultFile(test.id));
}

function readBody(req, limit = 50 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

async function handleResults(req, res, url) {
  const id = decodeURIComponent(url.pathname.slice('/api/results/'.length));
  try {
    if (req.method === 'GET' && url.pathname === '/api/results') {
      return sendJson(res, 200, listResults());
    }
    if (req.method === 'POST' && url.pathname === '/api/results') {
      const body = JSON.parse(await readBody(req));
      const tests = Array.isArray(body) ? body : [body];
      for (const t of tests) {
        if (!t || !validId(t.id) || !Array.isArray(t.samples)) return sendJson(res, 400, { error: 'invalid test' });
      }
      tests.forEach(writeResult);
      return sendJson(res, 200, { saved: tests.length });
    }
    if (req.method === 'DELETE' && validId(id)) {
      fs.rmSync(resultFile(id), { force: true });
      return sendJson(res, 200, { deleted: id });
    }
    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    return sendJson(res, 500, { error: e.message });
  }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/api/ping') {
    const m = url.searchParams.get('mode');
    const mode = m === 'tcp' || m === 'both' ? m : 'icmp';
    const t = Date.now();
    const results = await pingAll(mode, url.searchParams.get('router') === '1');
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ t, mode, results }));
    return;
  }

  if (url.pathname === '/api/results' || url.pathname.startsWith('/api/results/')) {
    return handleResults(req, res, url);
  }

  if (url.pathname === '/api/targets') {
    if (url.searchParams.get('refresh') === '1') routerIp = await detectRouter();
    return sendJson(res, 200, { ...TARGETS, router: routerIp });
  }

  const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const full = path.join(__dirname, 'public', path.normalize(file));
  if (!full.startsWith(path.join(__dirname, 'public'))) {
    res.writeHead(403); res.end(); return;
  }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  });
});

const APP_URL = `http://localhost:${PORT}`;

// start.bat sets OPEN_BROWSER=1 so the page opens only once the server is ready.
function openBrowser() {
  if (process.env.OPEN_BROWSER !== '1') return;
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', APP_URL]]
    : process.platform === 'darwin' ? ['open', [APP_URL]] : ['xdg-open', [APP_URL]];
  execFile(cmd[0], cmd[1], { windowsHide: true }, () => {});
}

server.on('error', (err) => {
  if (err.code !== 'EADDRINUSE') { console.error(err); process.exit(1); }
  // Port taken: if it is this dashboard already running, just open it.
  http.get(`http://127.0.0.1:${PORT}/api/targets`, { timeout: 2000 }, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => {
      let ours = false;
      try { ours = 'youtube' in JSON.parse(body); } catch {}
      if (ours) {
        console.log(`Ping Test Dashboard เปิดอยู่แล้วที่ ${APP_URL} (มีอีกหน้าต่างหนึ่งรันอยู่)`);
        openBrowser();
        process.exit(0);
      }
      portTaken();
    });
  }).on('timeout', function () { this.destroy(); }).on('error', portTaken);
});
let portTakenShown = false;
function portTaken() {
  if (portTakenShown) return;
  portTakenShown = true;
  console.error(`พอร์ต ${PORT} ถูกโปรแกรมอื่นใช้อยู่`);
  console.error(`ปิดโปรแกรมนั้น หรือเปลี่ยนพอร์ต เช่น:  set PORT=5180 แล้วรัน node server.js`);
  process.exit(1);
}

server.listen(PORT, '127.0.0.1', async () => {
  console.log(`Ping Test Dashboard: ${APP_URL}`);
  console.log('ปิดหน้าต่างนี้ = ปิดโปรแกรม');
  openBrowser();
  console.log(`Results folder: ${RESULTS_DIR}`);
  routerIp = await detectRouter();
  console.log(`Home router: ${routerIp || 'not found (set ROUTER_IP to choose one)'}`);
});
