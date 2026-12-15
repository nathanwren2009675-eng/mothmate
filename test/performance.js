const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');

const recordCount = 125000;
const pageSize = 1000;
const rows = Array.from({ length: recordCount }, (_, i) => ({
  id: i + 1,
  record_uuid: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
  version: 1,
  deleted_at: null,
  taxon: `Species ${i % 2500}`,
  common: `Moth ${i % 2500}`,
  code: `73.${String(i % 1000).padStart(3, '0')}`,
  location: `Site ${i % 120}`,
  quantity: i % 8 + 1,
  date: `${2015 + i % 12}-${String(i % 12 + 1).padStart(2, '0')}-${String(i % 27 + 1).padStart(2, '0')}`,
  record_group: 'Moths'
}));
const queryCounts = new Map();
let activeQueries = 0;
let maxConcurrentQueries = 0;
const mockSupabase = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://mock-supabase');
  if (url.pathname === '/auth/v1/user') {
    let claims;
    try {
      const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    } catch {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Invalid synthetic token' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: claims.sub,
      email: `${claims.sub}@example.test`,
      role: 'authenticated',
      aud: 'authenticated',
      app_metadata: {},
      user_metadata: {}
    }));
    return;
  }
  if (url.pathname === '/rest/v1/profiles') {
    const id = (url.searchParams.get('id') || '').replace(/^eq\./, '');
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Range': '0-0/1' });
    res.end(JSON.stringify([{ id, username: 'synthetic', role: 'user', deletion_requested_at: null }]));
    return;
  }
  if (url.pathname === '/rest/v1/revoked_sessions') {
    // No session in this synthetic run has been revoked.
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('[]');
    return;
  }
  if (url.pathname === '/rest/v1/records') {
    const userId = (url.searchParams.get('user_id') || '').replace(/^eq\./, '');
    const [from, to] = (req.headers.range || `0-${pageSize - 1}`).split('-').map(Number);
    queryCounts.set(userId, (queryCounts.get(userId) || 0) + 1);
    activeQueries++;
    maxConcurrentQueries = Math.max(maxConcurrentQueries, activeQueries);
    const page = rows.slice(from, to + 1).map(record => ({ ...record, user_id: userId, taxon: userId }));
    setTimeout(() => {
      activeQueries--;
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Range': `${from}-${Math.min(to, recordCount - 1)}/${recordCount}`
      });
      res.end(JSON.stringify(page));
    }, 2);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ message: 'Not found' }));
});

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  return new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function reservePort() {
  const server = http.createServer();
  const port = await listen(server);
  await close(server);
  return port;
}

async function main() {
  let appProcess;
  let appProcessExit;
  let mockStarted = false;
  try {
    const supabasePort = await listen(mockSupabase);
    mockStarted = true;
    const appPort = await reservePort();
    appProcess = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      cwd: path.join(__dirname, '..'),
      env: {
        ...process.env,
        SUPABASE_URL: `http://127.0.0.1:${supabasePort}`,
        SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-role',
        SUPABASE_ANON_KEY: 'synthetic-anon',
        PORT: String(appPort),
        ENABLE_DATA_RETENTION: 'false'
      },
      stdio: ['ignore', 'ignore', 'pipe']
    });
    let stderr = '';
    appProcess.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
    appProcessExit = new Promise(resolve => appProcess.once('exit', (code, signal) => resolve({ code, signal })));

    const baseUrl = `http://127.0.0.1:${appPort}`;
    const startupDeadline = Date.now() + 15000;
    while (Date.now() < startupDeadline) {
      if (appProcess.exitCode !== null) throw new Error(`Server exited during startup: ${stderr}`);
      try {
        const response = await fetch(`${baseUrl}/healthz`);
        if (response.ok && await response.text() === 'ok') break;
      } catch {}
      await wait(50);
    }
    if (Date.now() >= startupDeadline) throw new Error(`Server did not start: ${stderr}`);

    const tokenFor = id => `x.${Buffer.from(JSON.stringify({
      sub: id,
      session_id: '00000000-0000-4000-8000-000000000001'
    })).toString('base64url')}.y`;
    async function load(userId) {
      const response = await fetch(`${baseUrl}/api/load`, {
        headers: { Authorization: `Bearer ${tokenFor(userId)}` }
      });
      assert.equal(response.status, 200, `load returned HTTP ${response.status}`);
      const records = await response.json();
      assert.equal(records.length, recordCount);
      assert.equal(records[0].taxon, userId, 'response must contain only that account’s records');
      assert.equal(Object.hasOwn(records[0], 'user_id'), false, 'internal owner ID must not be sent to the browser');
      return records;
    }

    const coldUser = '00000000-0000-4000-8000-000000000101';
    let started = Date.now();
    await load(coldUser);
    const coldMs = Date.now() - started;
    assert.equal(queryCounts.get(coldUser), recordCount / pageSize);

    const warmQueriesBefore = queryCounts.get(coldUser);
    started = Date.now();
    await load(coldUser);
    const warmMs = Date.now() - started;
    assert.equal(queryCounts.get(coldUser), warmQueriesBefore, 'warm cache should avoid database page queries');

    const sharedUser = '00000000-0000-4000-8000-000000000102';
    started = Date.now();
    await Promise.all([load(sharedUser), load(sharedUser), load(sharedUser)]);
    const sharedMs = Date.now() - started;
    assert.equal(queryCounts.get(sharedUser), recordCount / pageSize,
      'simultaneous cold requests for one account should share a single page-load sequence');

    const otherUsers = [
      '00000000-0000-4000-8000-000000000103',
      '00000000-0000-4000-8000-000000000104'
    ];
    started = Date.now();
    await Promise.all(otherUsers.map(load));
    const multiAccountMs = Date.now() - started;
    for (const userId of otherUsers) {
      assert.equal(queryCounts.get(userId), recordCount / pageSize,
        'each account must load independently without sharing another account’s cache');
    }

    console.log(JSON.stringify({
      recordsPerAccount: recordCount,
      pageSize,
      coldLoadMs: coldMs,
      coldPageQueries: queryCounts.get(coldUser),
      warmLoadMs: warmMs,
      warmPageQueries: queryCounts.get(coldUser) - warmQueriesBefore,
      threeSameAccountColdLoadsMs: sharedMs,
      threeSameAccountPageQueries: queryCounts.get(sharedUser),
      twoDistinctAccountsMs: multiAccountMs,
      distinctAccountPageQueries: otherUsers.map(id => queryCounts.get(id)),
      maxConcurrentPageQueries: maxConcurrentQueries,
      syntheticPageDelayMs: 2,
      dataSource: 'synthetic local PostgREST mock; no user or production data'
    }, null, 2));
  } finally {
    if (appProcess && appProcess.exitCode === null) {
      appProcess.kill();
      await Promise.race([appProcessExit, wait(5000)]);
    }
    if (mockStarted) await close(mockSupabase);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
