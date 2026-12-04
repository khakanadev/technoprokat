import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { migrate } from '../src/migrate.js';
import { generate } from './generate.js';

// замеры эксплуатационных характеристик: API запускается отдельным процессом на базе technoprokat_bench,
// время каждой операции измеряется на стороне клиента; результат – bench/results/<дата>.raw.json
const here = path.dirname(fileURLToPath(import.meta.url));
const ownerBase = process.env.OWNER_DATABASE_URL;
const appBase = process.env.DATABASE_URL;
if (!ownerBase || !appBase) throw new Error('Выполните . ./scripts/test-env.sh');
const withDb = (url, name) => { const u = new URL(url); u.pathname = `/${name}`; return u.toString(); };
const OWNER = withDb(ownerBase, 'technoprokat_bench');
const APP = withDb(appBase, 'technoprokat_bench');
const PORT = 3102;
const API = `http://127.0.0.1:${PORT}/api`;
const N = Number(process.env.BENCH_N ?? 30);
const WARMUP = 5;
const PASSWORDS = { password: 'Bench-password-1', adminPassword: 'Bench-admin-pass-1' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ensureDatabase() {
  const c = new pg.Client({ connectionString: withDb(ownerBase, 'postgres') });
  await c.connect();
  const { rowCount } = await c.query(`SELECT 1 FROM pg_database WHERE datname = 'technoprokat_bench'`);
  if (!rowCount) await c.query('CREATE DATABASE technoprokat_bench');
  await c.end();
  const log = console.log;
  console.log = () => {};
  try { await migrate(OWNER); } finally { console.log = log; }
}

function startServer() {
  fs.mkdirSync(path.join(here, 'results'), { recursive: true });
  const out = fs.openSync(path.join(here, 'results', 'server.raw.log'), 'a');
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: path.join(here, '..'),
    env: { ...process.env, DATABASE_URL: APP, API_PORT: String(PORT), LOGIN_RATE_MAX: '100000' },
    stdio: ['ignore', out, out],
  });
  return child;
}

async function stopServer(child) {
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  await exited;
}

async function waitHealth() {
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${API}/health`)).ok) return; } catch { /* сервер ещё запускается */ }
    await sleep(200);
  }
  throw new Error('API для замеров не запустился');
}

async function login(email, password) {
  const r = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  return (await r.json()).token;
}

async function timed(fn) {
  const t = performance.now();
  const extra = await fn();
  return { ms: performance.now() - t, ...extra };
}

async function series(fn, n = N, warmup = WARMUP) {
  for (let i = 0; i < warmup; i++) await fn(i);
  const out = [];
  for (let i = 0; i < n; i++) out.push(await timed(() => fn(i)));
  return out;
}

const get = (token) => async (p) => {
  const r = await fetch(`${API}${p}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60000) });
  const body = await r.text();
  if (!r.ok) throw new Error(`${p}: ${r.status} ${body.slice(0, 200)}`);
  return body;
};

async function listUnderLoad(token, users = 20) {
  const g = get(token);
  const started = performance.now();
  const perUser = await Promise.all(Array.from({ length: users }, async (_, u) => {
    for (let i = 0; i < WARMUP; i++) await g(`/rentals?limit=50&page=${1 + ((u + i) % 50)}`);
    const out = [];
    for (let i = 0; i < N; i++) {
      const t = performance.now();
      await g(`/rentals?limit=50&page=${1 + ((u * 7 + i) % 200)}`);
      out.push(performance.now() - t);
    }
    return out;
  }));
  return { users, requests: users * N, totalMs: performance.now() - started, samples: perUser.flat() };
}

async function export1000(token) {
  const g = get(token);
  let bytes = 0;
  const samples = await series(async (i) => {
    const body = await g(`/rentals?limit=1000&page=${1 + (i % 5)}`);
    const rows = JSON.parse(body).length;
    if (rows !== 1000) throw new Error(`получено ${rows} записей вместо 1000`);
    bytes = Buffer.byteLength(body);
  });
  return { bytes, samples: samples.map((s) => s.ms) };
}

const INSERT = `INSERT INTO rentals (client_id, status_id, date_from, date_to) VALUES ($1, 1, $2, $3)`;

async function cleanup(owner, maxId) {
  await owner.query('DELETE FROM rentals WHERE id > $1', [maxId]);
}

async function rentalCount(owner) {
  return (await owner.query('SELECT count(*)::int AS n, max(id)::bigint AS m FROM rentals')).rows[0];
}

// запись 1500 аренд учётной записью приложения: одной транзакцией или по транзакции на строку в k потоков
async function insertSeries(owner, clientId, { mode, threads = 1, n = N, warmup = 3 }) {
  const clients = await Promise.all(Array.from({ length: threads }, async () => {
    const c = new pg.Client({ connectionString: APP });
    await c.connect();
    return c;
  }));
  const results = [];
  try {
    for (let run = -warmup; run < n; run++) {
      const before = await rentalCount(owner);
      const errors = [];
      const t = performance.now();
      if (mode === 'batch') {
        const c = clients[0];
        await c.query('BEGIN');
        for (let i = 0; i < 1500; i++) await c.query(INSERT, [clientId, '2027-01-10', '2027-01-12']);
        await c.query('COMMIT');
      } else {
        await Promise.all(clients.map(async (c, k) => {
          const share = Math.floor(1500 / threads) + (k < 1500 % threads ? 1 : 0);
          for (let i = 0; i < share; i++) {
            try { await c.query(INSERT, [clientId, '2027-01-10', '2027-01-12']); } catch (e) { errors.push(e.message); }
          }
        }));
      }
      const ms = performance.now() - t;
      const after = await rentalCount(owner);
      await cleanup(owner, before.m);
      if (run >= 0) results.push({ ms, added: after.n - before.n, errors: errors.length });
    }
  } finally {
    await Promise.all(clients.map((c) => c.end()));
  }
  return results;
}

async function confirmSeries(owner, managerToken) {
  const free = (await owner.query(`SELECT id FROM equipment WHERE inventory_no LIKE 'НТ-%' AND condition = 'ok' ORDER BY id`)).rows.map((r) => r.id);
  const client = (await owner.query(`SELECT id FROM users WHERE email = 'client1@mail.local'`)).rows[0].id;
  const out = [];
  for (let i = -WARMUP; i < N; i++) {
    const from = new Date(Date.UTC(2027, 2, 1) + (i + WARMUP) * 10 * 864e5).toISOString().slice(0, 10);
    const { rows } = await owner.query(`INSERT INTO rentals (client_id, status_id, date_from, date_to) VALUES ($1, 1, $2, $2::date + 2) RETURNING id`, [client, from]);
    await owner.query(`INSERT INTO rental_items SELECT $1, id, daily_price, deposit FROM equipment WHERE id = ANY ($2)`, [rows[0].id, [free[(i + WARMUP) % free.length], free[(i + WARMUP + 7) % free.length]]]);
    const r = await timed(async () => {
      const res = await fetch(`${API}/rentals/${rows[0].id}/status`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${managerToken}` }, body: JSON.stringify({ to: 'confirmed' }),
      });
      if (!res.ok) throw new Error(`подтверждение: ${res.status} ${await res.text()}`);
    });
    if (i >= 0) out.push(r.ms);
  }
  return out;
}

async function dataset(count, full) {
  console.log(`Генерация базы: ${count} аренд…`);
  const g0 = performance.now();
  const size = await generate(OWNER, count, PASSWORDS);
  console.log(`  готово за ${((performance.now() - g0) / 1000).toFixed(1)} с:`, size);
  const server = startServer();
  try {
    await waitHealth();
    const manager = await login('manager1@technoprokat.local', PASSWORDS.password);
    const owner = new pg.Client({ connectionString: OWNER });
    await owner.connect();
    const res = { size };
    try {
      console.log('  ЭХ-01: список 50 записей, 20 пользователей');
      res.list50 = await listUnderLoad(manager);
      console.log('  ЭХ-02: выгрузка 1000 записей');
      res.export1000 = await export1000(manager);
      if (full) {
        const clientId = (await owner.query(`SELECT id FROM users WHERE email = 'client1@mail.local'`)).rows[0].id;
        console.log('  ЭХ-03: запись 1500 одной транзакцией');
        res.insertBatch = await insertSeries(owner, clientId, { mode: 'batch' });
        for (const k of [1, 2, 4, 8]) {
          console.log(`  ЭХ-04: запись 1500 по строкам, потоков ${k}`);
          res[`insertRows${k}`] = await insertSeries(owner, clientId, { mode: 'rows', threads: k });
        }
        console.log('  ЭХ-05: отчёт по месяцам');
        res.report = (await series(() => get(manager)('/reports/monthly?year=2026'))).map((s) => s.ms);
        console.log('  ЭХ-06: подтверждение аренды');
        res.confirm = await confirmSeries(owner, manager);
      }
    } finally {
      await owner.end();
    }
    return res;
  } finally {
    await stopServer(server);
  }
}

const env = {
  date: new Date().toISOString(),
  os: `${os.type()} ${os.release()}`,
  cpu: `${os.cpus()[0].model}, ${os.cpus().length} ядер`,
  memoryGb: Math.round(os.totalmem() / 2 ** 30),
  node: process.version,
  n: N,
  warmup: WARMUP,
};
await ensureDatabase();
{
  const c = new pg.Client({ connectionString: OWNER });
  await c.connect();
  env.postgres = (await c.query('SHOW server_version')).rows[0].server_version;
  await c.end();
}
const result = { env, d10000: await dataset(10000, true), d30000: await dataset(30000, false) };
const dir = path.join(here, 'results');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `${env.date.slice(0, 10)}.raw.json`);
fs.writeFileSync(file, JSON.stringify(result, null, 1));
console.log(`Результаты: ${file}`);
