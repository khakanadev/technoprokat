import { after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {
  API, SEED_PASSWORD, changeStatusAt, createRental, day, db, equipmentId, issuedRental, login, rentalStatus,
  request, reset, shutdown, userId,
} from './helpers.js';

beforeEach(reset);
after(shutdown);

describe('Аутентификация и учётные записи', () => {
  test('ТК-01 ФТ-02: вход с верными данными возвращает токен и роль', async () => {
    const r = await request('POST', '/auth/login', { body: { email: 'manager1@technoprokat.local', password: SEED_PASSWORD } });
    assert.equal(r.status, 200);
    assert.equal(r.data.user.role, 'manager');
    assert.ok(r.data.token.split('.').length === 3);
  });

  test('ТК-02 ФТ-02: неверный пароль отклоняется общим сообщением (негативный)', async () => {
    const wrongPass = await request('POST', '/auth/login', { body: { email: 'client1@mail.local', password: 'wrong-password' } });
    const wrongUser = await request('POST', '/auth/login', { body: { email: 'nobody@mail.local', password: 'wrong-password' } });
    assert.equal(wrongPass.status, 401);
    assert.equal(wrongUser.status, 401);
    assert.equal(wrongPass.data.error, wrongUser.data.error, 'сообщение не раскрывает, что именно неверно');
  });

  test('ТК-03 ЗИ-04, ФТ-01: граница длины пароля 9/10 символов; роль из запроса игнорируется', async () => {
    const short = await request('POST', '/auth/register', { body: { email: 'new1@mail.local', password: '123456789', full_name: 'Тест Девять' } });
    assert.equal(short.status, 400);
    const ok = await request('POST', '/auth/register', { body: { email: 'new2@mail.local', password: '1234567890', full_name: 'Тест Десять', role: 'admin' } });
    assert.equal(ok.status, 201);
    assert.equal(ok.data.user.role, 'client');
    const { rows } = await db.query(`SELECT r.code FROM users u JOIN roles r ON r.id = u.role_id WHERE u.email = 'new2@mail.local'`);
    assert.equal(rows[0].code, 'client');
  });

  test('ТК-04 ФТ-01: повторная регистрация того же адреса отклоняется (негативный)', async () => {
    const r = await request('POST', '/auth/register', { body: { email: 'CLIENT1@mail.local', password: '1234567890', full_name: 'Двойник' } });
    assert.equal(r.status, 400);
    assert.match(r.data.error, /уже зарегистрирован/);
  });

  test('ТК-05 ЗИ-02: пароли хранятся только хешем bcrypt с солью', async () => {
    const { rows } = await db.query('SELECT password_hash FROM users');
    const hashes = rows.map((r) => r.password_hash);
    for (const h of hashes) assert.match(h, /^\$2[aby]\$12\$.{53}$/);
    assert.equal(new Set(hashes).size, hashes.length, 'одинаковые пароли дают разные хеши (соль)');
    assert.ok(!hashes.some((h) => h.includes(SEED_PASSWORD)));
  });

  test('ТК-06 ЗИ-05: 31-я попытка входа за 5 минут отклоняется кодом 429 при любом X-Forwarded-For', async () => {
    let last;
    for (let i = 0; i < 31; i++) {
      const headers = { 'X-Forwarded-For': `10.0.${i}.${i + 1}` };
      last = await request('POST', '/auth/login', { headers, body: { email: 'client1@mail.local', password: 'wrong-password' } });
      if (i === 29) assert.equal(last.status, 401, '30-я попытка ещё обрабатывается');
    }
    assert.equal(last.status, 429);
  });

  test('ТК-07 ФТ-22: заблокированный пользователь теряет доступ сразу; менеджеру управление пользователями запрещено', async () => {
    const admin = await login('admin');
    const client2Token = (await request('POST', '/auth/login', { body: { email: 'client2@mail.local', password: SEED_PASSWORD } })).data.token;
    const { rows } = await db.query(`SELECT id FROM users WHERE email = 'client2@mail.local'`);
    assert.equal((await request('PATCH', `/admin/users/${rows[0].id}`, { token: admin, body: { is_active: false } })).status, 200);
    assert.equal((await request('GET', '/rentals', { token: client2Token })).status, 401);
    assert.equal((await request('POST', '/auth/login', { body: { email: 'client2@mail.local', password: SEED_PASSWORD } })).status, 401);
    assert.equal((await request('GET', '/admin/users', { token: await login('manager') })).status, 403);
  });
});

describe('Аренда: создание и доступ', () => {
  test('ТК-08 ФТ-07: клиент создаёт заявку; цена копируется в позицию, событие записано в БД', async () => {
    const r = await createRental('client', ['ЭИ-001', 'УТ-002'], day(1), day(3));
    assert.equal(r.status, 201);
    assert.equal(r.data.status_code, 'new');
    assert.equal(r.data.total, (650 + 600) * 3);
    const items = await db.query('SELECT price_per_day FROM rental_items WHERE rental_id = $1 ORDER BY price_per_day', [r.data.id]);
    assert.deepEqual(items.rows.map((i) => i.price_per_day), [600, 650]);
    const ev = await db.query('SELECT type, text FROM rental_events WHERE rental_id = $1', [r.data.id]);
    assert.equal(ev.rowCount, 1);
  });

  test('ТК-09 ФТ-07: классы дат — окончание раньше начала (негативный), один день (граница)', async () => {
    assert.equal((await createRental('client', ['ЭИ-001'], day(5), day(4))).status, 400);
    const oneDay = await createRental('client', ['ЭИ-001'], day(5), day(5));
    assert.equal(oneDay.status, 201);
    assert.equal(oneDay.data.days, 1);
    const empty = await request('POST', '/rentals', { token: await login('client'), body: { date_from: day(5), date_to: day(6), equipment_ids: [] } });
    assert.equal(empty.status, 400);
    const past = await createRental('client', ['ЭИ-001'], '2020-01-01', '2020-01-02');
    assert.equal(past.status, 400);
    assert.equal(past.data.error, 'Дата начала не может быть в прошлом');
  });

  test('ТК-10 ФТ-07, ФТ-04: архивная техника не принимается в заявку (негативный)', async () => {
    const admin = await login('admin');
    const id = await equipmentId('ЛВ-003');
    await request('PATCH', `/equipment/${id}`, { token: admin, body: { is_active: false } });
    assert.equal((await createRental('client', ['ЛВ-003'], day(1), day(2))).status, 400);
    const catalog = await request('GET', '/equipment', { token: await login('client') });
    assert.ok(!catalog.data.some((e) => e.id === id), 'клиент не видит архивную технику');
  });

  test('ТК-11 ФТ-09, ЗИ-09: клиент видит только свои аренды, чужая — 403 (матрица доступа)', async () => {
    const c2 = await login('client2');
    const list = await request('GET', '/rentals?limit=100', { token: c2 });
    const { rows } = await db.query(`SELECT r.id FROM rentals r JOIN users u ON u.id = r.client_id WHERE u.email = 'client2@mail.local'`);
    assert.deepEqual(list.data.map((r) => r.id).sort((a, b) => a - b), rows.map((r) => r.id).sort((a, b) => a - b));
    const foreign = await db.query(`SELECT r.id FROM rentals r JOIN users u ON u.id = r.client_id WHERE u.email = 'client1@mail.local' LIMIT 1`);
    assert.equal((await request('GET', `/rentals/${foreign.rows[0].id}`, { token: c2 })).status, 403);
    assert.equal((await request('POST', `/rentals/${foreign.rows[0].id}/comments`, { token: c2, body: { text: 'чужое' } })).status, 403);
  });

  test('ТК-12 ФТ-08: изменение заявки возможно только в состоянии «Новая»', async () => {
    const r = await createRental('client', ['ЭИ-003'], day(10), day(11));
    const client = await login('client');
    const body = { date_from: day(12), date_to: day(14), equipment_ids: [await equipmentId('ЭИ-003')] };
    assert.equal((await request('PATCH', `/rentals/${r.data.id}`, { token: client, body })).status, 200);
    await request('POST', `/rentals/${r.data.id}/status`, { token: await login('manager'), body: { to: 'confirmed' } });
    assert.equal((await request('PATCH', `/rentals/${r.data.id}`, { token: client, body })).status, 400);
  });
});

describe('Жизненный цикл аренды (диаграмма состояний)', () => {
  test('ТК-13 ФТ-11: подтверждение свободной техники назначает менеджера ответственным', async () => {
    const r = await createRental('client', ['СО-002'], day(1), day(2));
    const res = await request('POST', `/rentals/${r.data.id}/status`, { token: await login('manager'), body: { to: 'confirmed' } });
    assert.equal(res.status, 200);
    assert.equal(res.data.status_code, 'confirmed');
    assert.equal(res.data.manager_name, 'Ковалёва Анна Игоревна');
    assert.equal(res.data.items.length, 1);
    assert.ok(res.data.events.some((e) => e.type === 'status'));
  });

  test('ТК-14 ФТ-11, НТ-07: пересечение периодов отклоняется; соседний период (граница) разрешён', async () => {
    const manager = await login('manager');
    const a = await createRental('client', ['СО-002'], day(1), day(5));
    const overlap = await createRental('client2', ['СО-002'], day(5), day(7));
    const adjacent = await createRental('client2', ['СО-002'], day(6), day(8));
    await request('POST', `/rentals/${a.data.id}/status`, { token: manager, body: { to: 'confirmed' } });
    const bad = await request('POST', `/rentals/${overlap.data.id}/status`, { token: manager, body: { to: 'confirmed' } });
    assert.equal(bad.status, 400);
    assert.match(bad.data.error, /СО-002/);
    assert.equal(await rentalStatus(overlap.data.id), 'new');
    assert.equal((await request('POST', `/rentals/${adjacent.data.id}/status`, { token: manager, body: { to: 'confirmed' } })).status, 200);
  });

  test('ТК-15 ФТ-16: запрещённые переходы отклоняются (пропуск шага, возврат назад, из конечного состояния)', async () => {
    const manager = await login('manager');
    const r = await createRental('client', ['ЭИ-005'], day(1), day(2));
    assert.equal((await request('POST', `/rentals/${r.data.id}/status`, { token: manager, body: { to: 'issued' } })).status, 400);
    assert.equal((await request('POST', `/rentals/${r.data.id}/status`, { token: manager, body: { to: 'closed' } })).status, 400);
    const closed = (await db.query(`SELECT id FROM rentals WHERE status_id = 5 LIMIT 1`)).rows[0].id;
    assert.equal((await request('POST', `/rentals/${closed}/status`, { token: manager, body: { to: 'returned' } })).status, 400);
    assert.equal((await request('POST', `/rentals/${closed}/status`, { token: manager, body: { to: 'cancelled' } })).status, 400);
    assert.equal(await rentalStatus(r.data.id), 'new');
  });

  test('ТК-16 ФТ-16, ЗИ-01: клиенту переходы менеджера запрещены (403), прямой запрос к API не помогает', async () => {
    const r = await createRental('client', ['ЭИ-005'], day(1), day(2));
    const client = await login('client');
    assert.equal((await request('POST', `/rentals/${r.data.id}/status`, { token: client, body: { to: 'confirmed' } })).status, 403);
    assert.equal(await rentalStatus(r.data.id), 'new');
  });

  test('ТК-17 ФТ-15: клиент отменяет свою новую заявку; отмена выданной запрещена', async () => {
    const client = await login('client');
    const r = await createRental('client', ['ЭИ-005'], day(1), day(2));
    assert.equal((await request('POST', `/rentals/${r.data.id}/status`, { token: client, body: { to: 'cancelled' } })).status, 200);
    const issued = (await db.query(`SELECT r.id FROM rentals r JOIN users u ON u.id = r.client_id WHERE r.status_id = 3 AND u.email = 'client1@mail.local' LIMIT 1`)).rows[0].id;
    assert.equal((await request('POST', `/rentals/${issued}/status`, { token: client, body: { to: 'cancelled' } })).status, 400);
    assert.equal(await rentalStatus(issued), 'issued');
  });

  test('ТК-18 ФТ-12: выдача только пн–сб 9:00–19:00 (границы времени, функция БД)', async () => {
    const manager = (await db.query(`SELECT id FROM users WHERE email = 'manager1@technoprokat.local'`)).rows[0].id;
    const r = await createRental('client', ['ЛВ-001'], day(1), day(2));
    await request('POST', `/rentals/${r.data.id}/status`, { token: await login('manager'), body: { to: 'confirmed' } });
    const tryIssue = async (ts) => {
      const c = await db.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT change_rental_status($1, $2, $3, $4)', [r.data.id, 'issued', manager, ts]);
        return 'ok';
      } catch (e) {
        return e.code;
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    };
    assert.equal(await tryIssue('2026-11-29 12:00 Europe/Kaliningrad'), 'TP400', 'воскресенье');
    assert.equal(await tryIssue('2026-11-28 08:59 Europe/Kaliningrad'), 'TP400', 'суббота 8:59');
    assert.equal(await tryIssue('2026-11-28 09:00 Europe/Kaliningrad'), 'ok', 'суббота 9:00');
    assert.equal(await tryIssue('2026-11-28 19:00 Europe/Kaliningrad'), 'ok', 'суббота 19:00');
    assert.equal(await tryIssue('2026-11-28 19:01 Europe/Kaliningrad'), 'TP400', 'суббота 19:01');
  });

  test('ТК-19 ФТ-13, ФТ-14, ФТ-17: приём фиксирует состояние техники; итог = сумма цен × сутки', async () => {
    const manager = await login('manager');
    const issued = await issuedRental(['ЭИ-005', 'ЛВ-001'], day(0), day(2));
    const items = (await db.query('SELECT equipment_id, price_per_day FROM rental_items WHERE rental_id = $1 ORDER BY equipment_id', [issued])).rows;
    const returns = items.map((i, k) => ({ equipment_id: i.equipment_id, condition: k === 0 ? 'broken' : 'ok' }));
    const ret = await request('POST', `/rentals/${issued}/status`, { token: manager, body: { to: 'returned', returns } });
    assert.equal(ret.status, 200, JSON.stringify(ret.data));
    assert.equal((await db.query('SELECT condition FROM equipment WHERE id = $1', [items[0].equipment_id])).rows[0].condition, 'broken');
    const closed = await request('POST', `/rentals/${issued}/status`, { token: manager, body: { to: 'closed' } });
    const expected = items.reduce((s, i) => s + i.price_per_day, 0) * 3;
    assert.equal(closed.data.total, expected);
    assert.equal(closed.data.amount_due, expected, 'возврат в срок – без доплаты');
    const cols = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'rentals'`);
    assert.ok(!cols.rows.some((c) => c.column_name === 'total'), 'итог не хранится в таблице аренд');
  });

  test('ТК-20 НТ-06: при ошибке в той же транзакции смена состояния, история и данные возврата откатываются', async () => {
    const issued = await issuedRental(['ЭИ-005', 'ЛВ-001']);
    const before = (await db.query('SELECT count(*)::int AS n FROM rental_events WHERE rental_id = $1', [issued])).rows[0].n;
    const first = await equipmentId('ЭИ-005');
    const res = await request('POST', `/rentals/${issued}/status`, {
      token: await login('manager'), body: { to: 'returned', returns: [{ equipment_id: first, condition: 'broken' }] },
    });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /ЛВ-001/);
    assert.equal(await rentalStatus(issued), 'issued');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM rental_events WHERE rental_id = $1', [issued])).rows[0].n, before);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM rental_item_returns WHERE rental_id = $1', [issued])).rows[0].n, 0);
    assert.equal((await db.query('SELECT condition FROM equipment WHERE id = $1', [first])).rows[0].condition, 'ok');
  });

  test('ТК-21 НТ-07: два одновременных подтверждения пересекающихся аренд — успешно ровно одно', async () => {
    const a = await createRental('client', ['СО-004'], day(10), day(12));
    const b = await createRental('client2', ['СО-004'], day(11), day(13));
    const [m1, m2] = [await login('manager'), await login('manager2')];
    const results = await Promise.all([
      request('POST', `/rentals/${a.data.id}/status`, { token: m1, body: { to: 'confirmed' } }),
      request('POST', `/rentals/${b.data.id}/status`, { token: m2, body: { to: 'confirmed' } }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
    const { rows } = await db.query('SELECT count(*)::int AS n FROM rentals WHERE id = ANY ($1) AND status_id = 2', [[a.data.id, b.data.id]]);
    assert.equal(rows[0].n, 1);
  });
});

describe('История, поиск, отчёты', () => {
  test('ТК-22 ФТ-19, ЗИ-10: комментарий клиента сохраняется; записи истории не изменяются', async () => {
    const own = (await db.query(`SELECT r.id FROM rentals r JOIN users u ON u.id = r.client_id WHERE u.email = 'client1@mail.local' AND r.status_id = 1 LIMIT 1`)).rows[0].id;
    const c = await request('POST', `/rentals/${own}/comments`, { token: await login('client'), body: { text: 'Нужен удлинитель' } });
    assert.equal(c.status, 201);
    assert.equal((await request('POST', `/rentals/${own}/comments`, { token: await login('client'), body: { text: '   ' } })).status, 400);
    assert.equal((await request('POST', `/rentals/${own}/comments`, { token: await login('client'), body: { text: 5 } })).status, 400);
    await assert.rejects(db.query('UPDATE rental_events SET text = $1 WHERE id = $2', ['подмена', c.data.id]), /не изменяются/);
  });

  test('ТК-23 ФТ-10: фильтры по состоянию, просрочке и ответственному', async () => {
    const manager = await login('manager');
    const issued = await request('GET', '/rentals?status=issued', { token: manager });
    assert.ok(issued.data.length > 0 && issued.data.every((r) => r.status_code === 'issued'));
    const overdue = await request('GET', '/rentals?overdue=true', { token: manager });
    const expected = (await db.query(`SELECT count(*)::int AS n FROM rentals WHERE status_id = 3 AND date_to < local_today()`)).rows[0].n;
    assert.equal(overdue.data.length, expected);
    const mid = (await db.query(`SELECT id FROM users WHERE email = 'manager2@technoprokat.local'`)).rows[0].id;
    const byManager = await request('GET', `/rentals?manager_id=${mid}`, { token: manager });
    assert.ok(byManager.data.every((r) => r.manager_name === 'Беляев Денис Олегович'));
    assert.equal((await request('GET', '/rentals?from=2026-13-01', { token: manager })).status, 400);
  });

  test('ТК-24 ЗИ-06: ввод «\' OR 1=1 --» в поиске не изменяет запрос', async () => {
    const r = await request('GET', `/rentals?q=${encodeURIComponent("' OR 1=1 --")}`, { token: await login('manager') });
    assert.equal(r.status, 200);
    assert.equal(r.data.length, 0);
    const e = await request('GET', `/equipment?q=${encodeURIComponent("'; DROP TABLE equipment; --")}`, { token: await login('client') });
    assert.equal(e.status, 200);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM equipment')).rows[0].n, 16);
    const huge = await request('GET', '/equipment/99999999999999999999', { token: await login('client') });
    assert.equal(huge.status, 400);
    const bad = await request('GET', '/equipment?category_id=abc', { token: await login('client') });
    assert.equal(bad.data.error, 'Неверный формат значения');
  });

  test('ТК-25 ФТ-20, ФТ-21: отчёт совпадает с прямым запросом к БД; CSV в UTF-8 с BOM; клиенту отчёт недоступен', async () => {
    const manager = await login('manager');
    const rep = await request('GET', '/reports/monthly?year=2026', { token: manager });
    assert.equal(rep.data.length, 12);
    const sql = await db.query(`SELECT coalesce(sum(total + overdue_fee), 0) AS s FROM v_rental_totals
                                 WHERE status_code = 'closed' AND extract(year FROM closed_at AT TIME ZONE 'Europe/Kaliningrad') = 2026`);
    assert.ok(sql.rows[0].s > 0);
    assert.equal(rep.data.reduce((s, m) => s + m.revenue, 0), sql.rows[0].s);
    const csv = await fetch(`${API}/api/reports/monthly.csv?year=2026`, { headers: { Authorization: `Bearer ${manager}` } });
    const buf = Buffer.from(await csv.arrayBuffer());
    assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.equal(buf.toString('utf8').trim().split('\r\n').length, 13);
    assert.equal((await request('GET', '/reports/monthly?year=2026', { token: await login('client') })).status, 403);
  });
});

describe('Каталог и справочники', () => {
  test('ТК-26 НТ-05: цена — граница 0 допустима, отрицательная отклоняется ограничением CHECK', async () => {
    const admin = await login('admin');
    const cat = (await db.query('SELECT id FROM categories LIMIT 1')).rows[0].id;
    const base = { name: 'Тестовая единица', category_id: cat, deposit: 0 };
    const zero = await request('POST', '/equipment', { token: admin, body: { ...base, inventory_no: 'ТЕСТ-1', daily_price: 0 } });
    assert.equal(zero.status, 201);
    assert.ok(zero.data.category, 'в ответе есть название категории');
    const negative = await request('POST', '/equipment', { token: admin, body: { ...base, inventory_no: 'ТЕСТ-2', daily_price: -0.01 } });
    assert.equal(negative.status, 400);
    assert.equal(negative.data.error, 'Цена за сутки не может быть отрицательной');
    assert.equal((await request('POST', '/equipment', { token: admin, body: { ...base, inventory_no: 'ТЕСТ-1', daily_price: 10 } })).status, 400, 'инвентарный номер уникален');
  });

  test('ТК-27 ФТ-04, ФТ-23: технику из аренд и категорию с техникой удалить нельзя', async () => {
    const admin = await login('admin');
    assert.equal((await request('DELETE', `/equipment/${await equipmentId('ЭИ-001')}`, { token: admin })).status, 400);
    const cat = (await db.query('SELECT category_id FROM equipment LIMIT 1')).rows[0].category_id;
    assert.equal((await request('DELETE', `/categories/${cat}`, { token: admin })).status, 400);
    const created = await request('POST', '/categories', { token: admin, body: { name: 'Садовая техника' } });
    assert.equal((await request('DELETE', `/categories/${created.data.id}`, { token: admin })).status, 204);
  });

  test('ТК-28 ЗИ-01: менеджеру и клиенту изменение каталога запрещено (ячейки матрицы доступа)', async () => {
    const id = await equipmentId('ЭИ-001');
    for (const who of ['manager', 'client']) {
      const token = await login(who);
      assert.equal((await request('PATCH', `/equipment/${id}`, { token, body: { daily_price: 1 } })).status, 403);
      assert.equal((await request('POST', '/categories', { token, body: { name: 'x' } })).status, 403);
    }
    assert.equal((await request('GET', '/rentals')).status, 401, 'без входа');
    assert.equal((await db.query('SELECT daily_price FROM equipment WHERE id = $1', [id])).rows[0].daily_price, 650);
  });

  test('ТК-29 Принцип минимальных привилегий: учётная запись приложения не может удалять аренды и менять структуру', async () => {
    const url = process.env.DATABASE_URL;
    assert.ok(url, 'задайте DATABASE_URL учётной записи приложения');
    const app = new pg.Client({ connectionString: url });
    await app.connect();
    try {
      await assert.rejects(app.query('DELETE FROM rentals WHERE id = 1'), /permission denied/);
      await assert.rejects(app.query('DROP TABLE rental_events'), /must be owner|permission denied/);
      await assert.rejects(app.query('UPDATE rental_events SET text = $1', ['x']), /permission denied/);
      await assert.rejects(app.query('UPDATE rentals SET status_id = 5 WHERE id = 1'), /permission denied/);
      await assert.rejects(app.query('UPDATE rental_settlements SET amount_due = 0'), /permission denied/);
      await assert.rejects(app.query(`INSERT INTO rental_settlements (rental_id) VALUES (1)`), /permission denied/);
    } finally {
      await app.end();
    }
  });
});

const at = (date, time = '12:00') => `${date} ${time} Europe/Kaliningrad`;
const ok = async (...inv) => Promise.all(inv.map(async (i) => ({ equipment_id: await equipmentId(i), condition: 'ok' })));

describe('ЗНИ-01: возврат, доплата за просрочку, удержания', () => {
  test('ТК-30 ФТ-26 (К1): 2 единицы по 650 и 600 ₽ на 3 сут., возврат через 2 сут. после срока: доплата 2500, итог 6250', async () => {
    const id = await issuedRental(['ЭИ-001', 'УТ-002'], day(1), day(3));
    await changeStatusAt(id, 'returned', 'manager', at(day(5)), await ok('ЭИ-001', 'УТ-002'));
    const r = await request('GET', `/rentals/${id}`, { token: await login('manager') });
    assert.equal(r.data.total, 3750);
    assert.equal(r.data.overdue_days, 2);
    assert.equal(r.data.overdue_fee, 2500);
    assert.equal(r.data.amount_due, 6250);
    assert.equal(r.data.deposit_refund, 10000);
    const { rows } = await db.query(`SELECT returned_at AT TIME ZONE 'Europe/Kaliningrad' AS t, issued_at FROM rentals WHERE id = $1`, [id]);
    assert.equal(rows[0].t.toISOString().slice(0, 10), day(5));
    assert.ok(rows[0].issued_at, 'время выдачи сохранено');
  });

  test('ТК-31 ФТ-26 (К2): возврат в день окончания и раньше срока доплаты не даёт и сумму не уменьшает (граница)', async () => {
    const onTime = await issuedRental(['ЭИ-001', 'УТ-002'], day(1), day(3));
    await changeStatusAt(onTime, 'returned', 'manager', at(day(3), '23:59'), await ok('ЭИ-001', 'УТ-002'));
    const early = await issuedRental(['ЛВ-001'], day(1), day(3));
    await changeStatusAt(early, 'returned', 'manager', at(day(1)), await ok('ЛВ-001'));
    const { rows } = await db.query('SELECT id, total, overdue_fee, amount_due FROM v_rental_totals WHERE id = ANY ($1) ORDER BY id', [[onTime, early]]);
    assert.deepEqual(rows.map((r) => [r.total, r.overdue_fee, r.amount_due]), [[3750, 0, 3750], [360, 0, 360]]);
  });

  test('ТК-32 ФТ-27 (К3): удержание 3000 из залога 5000 → к возврату 2000; без причины и отрицательное отклоняются; сверх залога – к оплате', async () => {
    const manager = await login('manager');
    const eq = await equipmentId('ЭИ-001');
    const id = await issuedRental(['ЭИ-001'], day(0), day(2));
    const send = (item) => request('POST', `/rentals/${id}/status`, { token: manager, body: { to: 'returned', returns: [{ equipment_id: eq, ...item }] } });
    assert.equal((await send({ condition: 'broken', deduction: 3000 })).status, 400, 'без причины');
    assert.equal((await send({ condition: 'broken', deduction: -1, reason: 'damage' })).status, 400, 'отрицательное');
    assert.equal((await send({ condition: 'broken', deduction: 10.555, reason: 'damage' })).status, 400, 'больше двух знаков');
    assert.equal((await send({ deduction: 0 })).status, 400, 'состояние обязательно');
    assert.equal(await rentalStatus(id), 'issued');
    const res = await send({ condition: 'broken', deduction: 3000, reason: 'damage' });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.deposit_total, 5000);
    assert.equal(res.data.deductions_total, 3000);
    assert.equal(res.data.deposit_refund, 2000);
    assert.equal(res.data.amount_due, 650 * 3);
    assert.equal(res.data.items[0].return_condition, 'broken');
    assert.equal((await db.query('SELECT condition FROM equipment WHERE id = $1', [eq])).rows[0].condition, 'broken');

    const over = await issuedRental(['УТ-002'], day(0), day(0));
    const r2 = await request('POST', `/rentals/${over}/status`, {
      token: manager, body: { to: 'returned', returns: [{ equipment_id: await equipmentId('УТ-002'), condition: 'broken', deduction: 6000, reason: 'damage' }] },
    });
    assert.equal(r2.data.deposit_refund, 0);
    assert.equal(r2.data.amount_due, 600 + 1000, 'разница 1000 ₽ добавлена к оплате');
  });

  test('ТК-33 ФТ-28 (К4): после закрытия изменение цены и залога в каталоге не меняет расчёт; расчёт не изменяется в БД', async () => {
    const id = await issuedRental(['СО-002'], day(0), day(1));
    await changeStatusAt(id, 'returned', 'manager', at(day(3)), await ok('СО-002'));
    await changeStatusAt(id, 'closed', 'manager', at(day(3), '13:00'));
    const manager = await login('manager');
    const before = (await request('GET', `/rentals/${id}`, { token: manager })).data;
    assert.equal(before.amount_due, 900 * 2 + 900 * 2);
    const admin = await login('admin');
    const patch = await request('PATCH', `/equipment/${await equipmentId('СО-002')}`, { token: admin, body: { daily_price: 5000, deposit: 99000 } });
    assert.equal(patch.status, 200);
    const after = (await request('GET', `/rentals/${id}`, { token: manager })).data;
    for (const f of ['total', 'overdue_fee', 'deposit_total', 'deposit_refund', 'amount_due']) assert.equal(after[f], before[f], f);
    assert.equal(after.items[0].deposit, 10000);
    await assert.rejects(db.query('UPDATE rental_settlements SET amount_due = 0 WHERE rental_id = $1', [id]), /не изменяется/);
  });

  test('ТК-34 ФТ-27, ЗИ-01 (К5): клиент видит расчёт своей аренды, но удержание и дату возврата указать не может (403)', async () => {
    const id = await issuedRental(['ЭИ-001'], day(0), day(1));
    const client = await login('client');
    const own = await request('GET', `/rentals/${id}`, { token: client });
    assert.equal(own.status, 200);
    assert.equal(own.data.amount_due, 1300);
    const eq = await equipmentId('ЭИ-001');
    const returns = [{ equipment_id: eq, condition: 'ok', deduction: 100, reason: 'dirty' }];
    assert.equal((await request('POST', `/rentals/${id}/status`, { token: client, body: { to: 'returned', returns } })).status, 403);
    assert.equal((await request('POST', `/rentals/${id}/status`, { token: client, body: { to: 'returned', returned_at: day(0) } })).status, 403);
    assert.equal((await request('POST', `/rentals/${id}/return-preview`, { token: client, body: { returns } })).status, 403);
    const staffDate = await request('POST', `/rentals/${id}/status`, { token: await login('manager'), body: { to: 'returned', returns, returned_at: day(-5) } });
    assert.equal(staffDate.status, 400, 'дату возврата не задаёт и менеджер');
    assert.equal(await rentalStatus(id), 'issued');
  });

  test('ТК-35 ФТ-29 (К6): в списке у просроченной аренды показаны дни просрочки и доплата на сегодня', async () => {
    const list = await request('GET', '/rentals?overdue=true', { token: await login('manager') });
    assert.ok(list.data.length > 0);
    const { rows } = await db.query(`SELECT r.id, local_today() - r.date_to AS d, sum(ri.price_per_day) AS daily
                                       FROM rentals r JOIN rental_items ri ON ri.rental_id = r.id
                                      WHERE r.status_id = 3 AND r.date_to < local_today() GROUP BY r.id`);
    for (const row of rows) {
      const item = list.data.find((r) => r.id === row.id);
      assert.equal(item.overdue_days, row.d);
      assert.equal(item.overdue_fee, row.d * row.daily);
      assert.equal(item.amount_due, item.total + item.overdue_fee);
    }
    const notOverdue = await request('GET', '/rentals?overdue=false&status=issued', { token: await login('manager') });
    assert.ok(notOverdue.data.every((r) => r.overdue_days === 0 && r.overdue_fee === 0));
  });

  test('ТК-36 ФТ-30 (К7): в отчёте и CSV есть доплаты и удержания; суммы совпадают с прямым запросом к БД', async () => {
    const manager = await login('manager');
    const rep = await request('GET', '/reports/monthly?year=2026', { token: manager });
    const { rows } = await db.query(`SELECT coalesce(sum(overdue_fee), 0) AS fees, coalesce(sum(deductions_total), 0) AS ded
                                       FROM v_rental_totals WHERE status_code = 'closed'
                                        AND extract(year FROM closed_at AT TIME ZONE 'Europe/Kaliningrad') = 2026`);
    assert.ok(rows[0].fees > 0 && rows[0].ded > 0, 'в тестовых данных есть доплаты и удержания');
    assert.equal(rep.data.reduce((s, m) => s + m.overdue_fees, 0), rows[0].fees);
    assert.equal(rep.data.reduce((s, m) => s + m.deductions, 0), rows[0].ded);
    const csv = await (await fetch(`${API}/api/reports/monthly.csv?year=2026`, { headers: { Authorization: `Bearer ${manager}` } })).text();
    const [header, ...lines] = csv.replace(/^\uFEFF/, '').trim().split('\r\n');
    assert.equal(header, 'Месяц;Заявок;Закрыто;Выручка, руб.;Доплаты за просрочку, руб.;Удержания из залога, руб.');
    const sum = (col) => lines.reduce((s, l) => s + Number(l.split(';')[col].replace(',', '.')), 0);
    assert.equal(sum(4), rows[0].fees);
    assert.equal(sum(5), rows[0].ded);
  });

  test('ТК-37 ФТ-20: аренда, закрытая в следующем месяце, учитывается в месяце закрытия', async () => {
    const id = await issuedRental(['ЭИ-005'], day(1), day(2));
    const from = new Date(`${day(1)}T12:00:00Z`);
    const closeMonth = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 3));
    const closeDay = closeMonth.toISOString().slice(0, 10);
    await changeStatusAt(id, 'returned', 'manager', at(closeDay), await ok('ЭИ-005'));
    await changeStatusAt(id, 'closed', 'manager', at(closeDay, '13:00'));
    const { rows } = await db.query('SELECT amount_due FROM v_rental_totals WHERE id = $1', [id]);
    const month = closeMonth.getUTCMonth() + 1;
    const rep = await request('GET', `/reports/monthly?year=${closeMonth.getUTCFullYear()}`, { token: await login('manager') });
    const m = rep.data.find((r) => r.month === month);
    assert.equal(m.closed_count, 1);
    assert.equal(m.revenue, rows[0].amount_due);
  });

  test('ТК-38 ФТ-19 (К8): история аренды содержит запись о возврате с датой, доплатой и удержаниями', async () => {
    const id = await issuedRental(['ЭИ-001', 'УТ-002'], day(1), day(3));
    const returns = await ok('ЭИ-001', 'УТ-002');
    Object.assign(returns[0], { condition: 'broken', deduction: 3000, reason: 'damage' });
    await changeStatusAt(id, 'returned', 'manager', at(day(5), '14:30'), returns);
    const { data } = await request('GET', `/rentals/${id}`, { token: await login('client') });
    const ev = data.events.find((e) => e.text.startsWith('Выдана → Возвращена'));
    const [y, m, d] = day(5).split('-');
    assert.ok(ev, 'запись о возврате');
    assert.match(ev.text, new RegExp(`Возврат ${d}\\.${m}\\.${y} 14:30`));
    assert.match(ev.text, /просрочка 2 сут\., доплата 2500,00 ₽/);
    assert.match(ev.text, /удержания 3000,00 ₽ \(ЭИ-001 – повреждение, 3000,00 ₽\)/);
  });

  test('ТК-39 ФТ-13: данные возврата – чужая техника, повтор и пропуск единицы отклоняются; предпросмотр ничего не сохраняет', async () => {
    const manager = await login('manager');
    const id = await issuedRental(['ЭИ-001', 'УТ-002']);
    const [a, b] = await ok('ЭИ-001', 'УТ-002');
    const foreign = { equipment_id: await equipmentId('ЛВ-001'), condition: 'ok' };
    for (const returns of [[a, foreign], [a, a], [a], []]) {
      const r = await request('POST', `/rentals/${id}/status`, { token: manager, body: { to: 'returned', returns } });
      assert.equal(r.status, 400, JSON.stringify(returns));
    }
    const preview = await request('POST', `/rentals/${id}/return-preview`, {
      token: manager, body: { returns: [{ ...a, condition: 'broken', deduction: 1500, reason: 'incomplete' }, b] },
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.data.deductions_total, 1500);
    assert.equal(preview.data.deposit_refund, 10000 - 1500);
    assert.equal(await rentalStatus(id), 'issued');
    assert.equal((await db.query('SELECT condition FROM equipment WHERE inventory_no = $1', ['ЭИ-001'])).rows[0].condition, 'ok');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM rental_settlements WHERE rental_id = $1', [id])).rows[0].n, 0);
  });
});

describe('ЗНИ-01: устранение замечаний', () => {
  test('ТК-40 ФТ-07, ФТ-11, ФТ-12 (К9, Д1): «Сломана» и «На обслуживании» нельзя включить в заявку, подтвердить и выдать', async () => {
    const broken = await createRental('client', ['ЭИ-004'], day(1), day(2));
    assert.equal(broken.status, 400);
    assert.match(broken.data.error, /ЭИ-004.*сломана/);
    const service = await createRental('client', ['ЭИ-001', 'СО-005'], day(1), day(2));
    assert.equal(service.status, 400);
    assert.match(service.data.error, /СО-005.*на обслуживании/);

    const r = await createRental('client', ['ЛВ-001'], day(1), day(2));
    await db.query(`UPDATE equipment SET condition = 'broken' WHERE inventory_no = 'ЛВ-001'`);
    const confirm = await request('POST', `/rentals/${r.data.id}/status`, { token: await login('manager'), body: { to: 'confirmed' } });
    assert.equal(confirm.status, 400);
    assert.equal(await rentalStatus(r.data.id), 'new');

    const r2 = await createRental('client', ['ЭИ-005'], day(1), day(2));
    await changeStatusAt(r2.data.id, 'confirmed', 'manager', at(day(0)));
    await db.query(`UPDATE equipment SET condition = 'service' WHERE inventory_no = 'ЭИ-005'`);
    await assert.rejects(changeStatusAt(r2.data.id, 'issued', 'manager', '2026-11-30 10:00 Europe/Kaliningrad'), /на обслуживании/);
  });

  test('ТК-41 ФТ-07: заявка на технику, занятую подтверждённой арендой на те же даты, отклоняется при создании', async () => {
    const a = await createRental('client', ['СО-001'], day(3), day(5));
    await request('POST', `/rentals/${a.data.id}/status`, { token: await login('manager'), body: { to: 'confirmed' } });
    const b = await createRental('client2', ['СО-001'], day(5), day(6));
    assert.equal(b.status, 400);
    assert.match(b.data.error, /занята.*СО-001/);
    assert.equal((await createRental('client2', ['СО-001'], day(6), day(7))).status, 201, 'соседний период');
  });

  test('ТК-42 ЗИ-14, ФТ-31 (К11, Д5): смена своего пароля завершает прежние сеансы; сброс администратором – тоже', async () => {
    const old = await login('client');
    const second = (await request('POST', '/auth/login', { body: { email: 'client1@mail.local', password: SEED_PASSWORD } })).data.token;
    const wrong = await request('POST', '/auth/password', { token: old, body: { current_password: 'not-my-password', new_password: 'NewPassword-1' } });
    assert.equal(wrong.status, 400);
    assert.equal((await request('POST', '/auth/password', { token: old, body: { current_password: SEED_PASSWORD, new_password: '123456789' } })).status, 400, '9 символов');
    const changed = await request('POST', '/auth/password', { token: old, body: { current_password: SEED_PASSWORD, new_password: 'NewPassword-1' } });
    assert.equal(changed.status, 200);
    assert.equal((await request('GET', '/rentals', { token: old })).status, 401);
    assert.equal((await request('GET', '/rentals', { token: second })).status, 401);
    assert.equal((await request('GET', '/rentals', { token: changed.data.token })).status, 200);
    assert.equal((await request('POST', '/auth/login', { body: { email: 'client1@mail.local', password: 'NewPassword-1' } })).status, 200);

    const c2 = await login('client2');
    const reset = await request('PATCH', `/admin/users/${await userId('client2')}`, { token: await login('admin'), body: { password: 'Temporary-123' } });
    assert.equal(reset.status, 200);
    assert.equal((await request('GET', '/rentals', { token: c2 })).status, 401);
  });

  test('ТК-43 ФТ-24: журнал событий выводится постранично с общим числом записей', async () => {
    const admin = await login('admin');
    const total = (await db.query('SELECT count(*)::int AS n FROM rental_events')).rows[0].n;
    const p1 = await request('GET', '/admin/events?limit=10&page=1', { token: admin });
    const p2 = await request('GET', '/admin/events?limit=10&page=2', { token: admin });
    assert.equal(p1.data.total, total);
    assert.equal(p1.data.pages, Math.ceil(total / 10));
    assert.equal(p1.data.items.length, 10);
    assert.ok(!p2.data.items.some((e) => p1.data.items.some((x) => x.id === e.id)), 'страницы не пересекаются');
    assert.equal((await request('GET', '/admin/events?limit=1000', { token: admin })).data.items.length, Math.min(total, 200));
  });

  test('ТК-44 ФТ-20: «Популярная техника» не учитывает новые и отменённые заявки', async () => {
    const { data } = await request('GET', '/reports/top', { token: await login('manager') });
    const { rows } = await db.query(`SELECT e.inventory_no, count(*) FILTER (WHERE r.status_id IN (3, 4, 5))::int AS n
                                       FROM equipment e JOIN rental_items ri ON ri.equipment_id = e.id
                                       JOIN rentals r ON r.id = ri.rental_id GROUP BY e.inventory_no`);
    for (const row of rows) {
      const t = data.find((x) => x.inventory_no === row.inventory_no);
      if (t) assert.equal(t.rentals_count, row.n, row.inventory_no);
    }
    assert.equal(data.find((x) => x.inventory_no === 'УТ-003')?.rentals_count ?? 0, 0, 'только отменённая аренда');
  });

  test('ТК-45 СП-13 (К10, Д2): загрузка тестовых данных без подтверждения отказывает и базу не меняет', async () => {
    const { spawnSync } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const before = (await db.query('SELECT count(*)::int AS n FROM rentals')).rows[0].n;
    await createRental('client', ['ЭИ-001'], day(1), day(1));
    const run = spawnSync(process.execPath, ['src/seed.js'], {
      env: { ...process.env, SEED_PASSWORD: 'Seed-password-1', SEED_ADMIN_PASSWORD: 'Admin-password-1' },
      input: '', encoding: 'utf8', cwd: fileURLToPath(new URL('..', import.meta.url)),
    });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /--confirm=technoprokat_test/);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM rentals')).rows[0].n, before + 1);
  });

  test('ТК-46 ЗИ-15: запросы из браузера с чужого источника не разрешаются (CORS)', async () => {
    const res = await fetch(`${API}/api/health`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
  });

  test('ТК-47 СП-09: версия 2.0.0 и схема 007 в ответе /api/health', async () => {
    const { data } = await request('GET', '/health');
    assert.deepEqual(data, { status: 'ok', version: '2.0.0', schema: '007' });
  });
});

describe('Функциональное тестирование: дополнительные тест-кейсы', () => {
  test('ТК-48 ФТ-05, ФТ-06: поиск по названию и номеру, фильтр категории, занятость на даты (граница периода)', async () => {
    const client = await login('client');
    const byName = await request('GET', `/equipment?q=${encodeURIComponent('перфоратор')}`, { token: client });
    assert.deepEqual(byName.data.map((e) => e.inventory_no).sort(), ['ЭИ-001', 'ЭИ-002']);
    const byInv = await request('GET', `/equipment?q=${encodeURIComponent('СО-00')}`, { token: client });
    assert.equal(byInv.data.length, 5);
    const cat = byInv.data[0].category_id;
    const inCat = await request('GET', `/equipment?category_id=${cat}`, { token: client });
    assert.ok(inCat.data.length > 0 && inCat.data.every((e) => e.category_id === cat));
    const a = await createRental('client2', ['ЛВ-001'], day(3), day(5));
    await request('POST', `/rentals/${a.data.id}/status`, { token: await login('manager'), body: { to: 'confirmed' } });
    const busy = (from, to) => request('GET', `/equipment?from=${from}&to=${to}`, { token: client })
      .then((r) => r.data.find((e) => e.inventory_no === 'ЛВ-001').is_busy);
    assert.equal(await busy(day(5), day(6)), true, 'пересечение в последний день');
    assert.equal(await busy(day(6), day(7)), false, 'соседний период свободен');
    assert.equal(await busy(day(1), day(2)), false);
    assert.equal((await request('GET', '/equipment', { token: client })).data[0].is_busy, null, 'без дат занятость не считается');
  });

  test('ТК-49 ФТ-15, ФТ-08 (негативный): клиент не может отменить и изменить чужую заявку', async () => {
    const r = await createRental('client', ['ЭИ-005'], day(2), day(3));
    const other = await login('client2');
    assert.equal((await request('POST', `/rentals/${r.data.id}/status`, { token: other, body: { to: 'cancelled' } })).status, 403);
    const body = { date_from: day(4), date_to: day(5), equipment_ids: [await equipmentId('ЭИ-005')] };
    assert.equal((await request('PATCH', `/rentals/${r.data.id}`, { token: other, body })).status, 403);
    assert.equal(await rentalStatus(r.data.id), 'new');
  });

  test('ТК-50 СП-02: правило перехода меняется записью в справочнике без изменения кода', async () => {
    const r = await createRental('client', ['ЭИ-005'], day(2), day(3));
    await request('POST', `/rentals/${r.data.id}/status`, { token: await login('manager'), body: { to: 'confirmed' } });
    await db.query('DELETE FROM status_transitions WHERE from_status_id = 2 AND to_status_id = 6 AND role_id = 3');
    const denied = await request('POST', `/rentals/${r.data.id}/status`, { token: await login('client'), body: { to: 'cancelled' } });
    assert.equal(denied.status, 403);
    await db.query('INSERT INTO status_transitions VALUES (2, 6, 3)');
    assert.equal((await request('POST', `/rentals/${r.data.id}/status`, { token: await login('client'), body: { to: 'cancelled' } })).status, 200);
  });

  test('ТК-51 ЗИ-08, ЗИ-09: клиенту не возвращается почта клиента, список сотрудников содержит только ФИО', async () => {
    const own = (await db.query(`SELECT r.id FROM rentals r JOIN users u ON u.id = r.client_id WHERE u.email = 'client1@mail.local' LIMIT 1`)).rows[0].id;
    const asClient = await request('GET', `/rentals/${own}`, { token: await login('client') });
    assert.equal(asClient.data.client_email, undefined);
    const asManager = await request('GET', `/rentals/${own}`, { token: await login('manager') });
    assert.equal(asManager.data.client_email, 'client1@mail.local');
    assert.equal((await request('GET', '/staff', { token: await login('client') })).status, 403);
    const staff = await request('GET', '/staff', { token: await login('manager') });
    assert.ok(staff.data.every((s) => Object.keys(s).sort().join() === 'full_name,id'));
    const cols = (await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'users'`)).rows.map((c) => c.column_name);
    assert.deepEqual(cols.filter((c) => ['passport', 'address', 'birth_date'].includes(c)), [], 'лишние персональные данные не хранятся');
  });

  test('ТК-52 НТ-05, ПИ-07: классы и границы полей – залог 0, 1500,50 и −0,01, телефон 9/10/15/16 цифр, пустое название категории', async () => {
    const admin = await login('admin');
    const cat = (await db.query('SELECT id FROM categories LIMIT 1')).rows[0].id;
    const eq = (inv, deposit) => request('POST', '/equipment', { token: admin, body: { name: 'Граница', category_id: cat, inventory_no: inv, daily_price: 1, deposit } });
    assert.equal((await eq('ГР-1', 0)).status, 201);
    const kop = await eq('ГР-3', 1500.5);
    assert.equal(kop.status, 201, 'залог с копейками');
    assert.equal(kop.data.deposit, 1500.5);
    const neg = await eq('ГР-2', -0.01);
    assert.equal(neg.status, 400);
    assert.equal(neg.data.error, 'Залог не может быть отрицательным');
    const reg = (phone, i) => request('POST', '/auth/register', { body: { email: `ph${i}@mail.local`, password: '1234567890', full_name: 'Телефон', phone } });
    assert.equal((await reg('123456789', 1)).status, 400);
    assert.equal((await reg('1234567890', 2)).status, 201);
    assert.equal((await reg('+123456789012345', 3)).status, 201);
    assert.equal((await reg('1234567890123456', 4)).status, 400);
    const empty = await request('POST', '/categories', { token: admin, body: { name: '   ' } });
    assert.equal(empty.status, 400);
    assert.equal(empty.data.error, 'Укажите название категории');
  });
});
