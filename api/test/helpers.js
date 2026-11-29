import crypto from 'node:crypto';
import pg from 'pg';

const ownerUrl = process.env.OWNER_DATABASE_URL;
const appUrl = process.env.DATABASE_URL;
if (!ownerUrl || !appUrl) throw new Error('Для тестов выполните: . ./scripts/test-env.sh (см. README.md, раздел «Тесты»)');

// тесты очищают базу перед каждым тест-кейсом, поэтому работают только с базой *_test
const dbName = (url) => decodeURIComponent(new URL(url).pathname.slice(1));
for (const url of [ownerUrl, appUrl]) {
  if (!dbName(url).endsWith('_test')) {
    throw new Error(`Тесты запускаются только на тестовой базе (*_test), а указана «${dbName(url)}». Выполните . ./scripts/test-env.sh`);
  }
}

const { migrate } = await import('../src/migrate.js');
const { seed } = await import('../src/seed.js');
const { createApp } = await import('../src/app.js');
const { pool } = await import('../src/db.js');
const { resetLoginAttempts } = await import('../src/routes/auth.js');

// пароли тестовых учётных записей случайные для каждого запуска
export const SEED_PASSWORD = crypto.randomBytes(12).toString('base64url');
export const ADMIN_PASSWORD = crypto.randomBytes(12).toString('base64url');

export const db = new pg.Pool({ connectionString: ownerUrl, max: 4 });

const silent = (fn) => async (...args) => {
  const log = console.log;
  console.log = () => {};
  try { return await fn(...args); } finally { console.log = log; }
};

await silent(migrate)(ownerUrl);
const server = createApp().listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
export const API = `http://127.0.0.1:${server.address().port}`;

export async function shutdown() {
  await new Promise((resolve) => server.close(resolve));
  await Promise.all([db.end(), pool.end()]);
}

const tokens = new Map();

export const USERS = {
  admin: 'admin@technoprokat.local',
  manager: 'manager1@technoprokat.local',
  manager2: 'manager2@technoprokat.local',
  client: 'client1@mail.local',
  client2: 'client2@mail.local',
};

export async function reset() {
  await silent(seed)(ownerUrl, { password: SEED_PASSWORD, adminPassword: ADMIN_PASSWORD });
  tokens.clear();
  resetLoginAttempts();
}

// дата через n дней от сегодняшней по часовому поясу пункта, ГГГГ-ММ-ДД
export const day = (n = 0) => new Date(Date.now() + n * 864e5).toLocaleDateString('sv-SE', { timeZone: 'Europe/Kaliningrad' });

export async function request(method, path, { token, body, headers } = {}) {
  const res = await fetch(`${API}/api${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

export const passwordOf = (email) => (email === USERS.admin ? ADMIN_PASSWORD : SEED_PASSWORD);

export async function login(who) {
  const email = USERS[who] ?? who;
  if (tokens.has(email)) return tokens.get(email);
  const { status, data } = await request('POST', '/auth/login', { body: { email, password: passwordOf(email) } });
  if (status !== 200) throw new Error(`Вход ${email}: ${status} ${JSON.stringify(data)}`);
  tokens.set(email, data.token);
  return data.token;
}

export async function equipmentId(inventoryNo) {
  const { rows } = await db.query('SELECT id FROM equipment WHERE inventory_no = $1', [inventoryNo]);
  return rows[0].id;
}

export async function userId(who) {
  const { rows } = await db.query('SELECT id FROM users WHERE email = $1', [USERS[who] ?? who]);
  return rows[0].id;
}

export async function rentalStatus(id) {
  const { rows } = await db.query('SELECT s.code FROM rentals r JOIN rental_statuses s ON s.id = r.status_id WHERE r.id = $1', [id]);
  return rows[0]?.code;
}

export async function createRental(who, inventoryNos, from, to) {
  const ids = [];
  for (const inv of inventoryNos) ids.push(await equipmentId(inv));
  return request('POST', '/rentals', { token: await login(who), body: { date_from: from, date_to: to, equipment_ids: ids } });
}

// смена состояния функцией БД с заданным моментом – для проверки расчёта на конкретных датах
export async function changeStatusAt(rentalId, to, who, at, returns = null) {
  await db.query('SELECT change_rental_status($1, $2, $3, $4, $5)',
    [rentalId, to, await userId(who), at, returns && JSON.stringify(returns)]);
}

// заявка на 1–3-й день от сегодня, подтверждённая и выданная (выдача – в понедельник 10:00)
export async function issuedRental(inventoryNos, from = day(1), to = day(3)) {
  const r = await createRental('client', inventoryNos, from, to);
  if (r.status !== 201) throw new Error(`Заявка: ${r.status} ${JSON.stringify(r.data)}`);
  await changeStatusAt(r.data.id, 'confirmed', 'manager', `${from} 09:00 Europe/Kaliningrad`);
  await changeStatusAt(r.data.id, 'issued', 'manager', '2026-11-30 10:00 Europe/Kaliningrad');
  return r.data.id;
}
