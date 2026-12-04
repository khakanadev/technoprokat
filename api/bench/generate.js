import pg from 'pg';
import { seed } from '../src/seed.js';

// база для замеров: тестовые данные + 300 единиц техники, 200 клиентов и count аренд за 26 месяцев;
// распределение состояний близко к рабочему: в основном закрытые аренды
export async function generate(ownerUrl, count, passwords) {
  const log = console.log;
  console.log = () => {};
  try {
    await seed(ownerUrl, passwords);
  } finally {
    console.log = log;
  }
  const db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT setseed(0.42)');
    await db.query(`
      INSERT INTO equipment (name, category_id, inventory_no, daily_price, deposit)
      SELECT 'Единица для замеров ' || g, (SELECT min(id) FROM categories) + g % 4, 'НТ-' || lpad(g::text, 4, '0'),
             200 + (g % 20) * 100, 2000 + (g % 10) * 1000
      FROM generate_series(1, 300) g`);
    await db.query(`
      INSERT INTO users (email, password_hash, full_name, role_id)
      SELECT 'bench' || g || '@mail.local', (SELECT password_hash FROM users WHERE email = 'client1@mail.local'),
             'Клиент замеров ' || g, 3
      FROM generate_series(1, 200) g`);
    await db.query(`
      CREATE TEMP TABLE gen AS
      SELECT g AS n,
             (SELECT array_agg(id) FROM users WHERE role_id = 3) AS clients,
             (SELECT array_agg(id) FROM users WHERE role_id = 2) AS managers,
             date '2024-09-01' + (random() * 800)::int AS d_from,
             (random() * 6)::int AS len,
             random() AS r
      FROM generate_series(1, $1) g`, [count]);
    await db.query(`
      INSERT INTO rentals (id, client_id, manager_id, status_id, date_from, date_to, created_at, issued_at, returned_at, closed_at)
      OVERRIDING SYSTEM VALUE
      SELECT 1000 + n,
             clients[1 + (n % array_length(clients, 1))],
             CASE WHEN st = 1 THEN NULL ELSE managers[1 + (n % 2)] END,
             st, d_from, d_from + len,
             (d_from - 3) + time '10:00',
             CASE WHEN st IN (3, 4, 5) THEN d_from + time '10:00' END,
             CASE WHEN st IN (4, 5) THEN d_from + len + time '17:00' END,
             CASE WHEN st = 5 THEN d_from + len + time '18:00' END
      FROM (SELECT *, CASE WHEN r < 0.85 THEN 5 WHEN r < 0.93 THEN 6 WHEN r < 0.95 THEN 4
                           WHEN r < 0.97 THEN 3 WHEN r < 0.985 THEN 2 ELSE 1 END AS st FROM gen) x`);
    await db.query(`SELECT setval(pg_get_serial_sequence('rentals', 'id'), (SELECT max(id) FROM rentals))`);
    // 1–3 позиции на аренду, единицы выбираются по номеру аренды, чтобы не повторялись
    await db.query(`
      INSERT INTO rental_items (rental_id, equipment_id, price_per_day, deposit)
      SELECT r.id, e.id, e.daily_price, e.deposit
      FROM rentals r
      CROSS JOIN LATERAL generate_series(0, r.id % 3) k
      JOIN LATERAL (SELECT id, daily_price, deposit FROM equipment ORDER BY id
                    OFFSET ((r.id * 7 + k * 101) % 316) LIMIT 1) e ON true
      WHERE r.id > 1000
      ON CONFLICT DO NOTHING`);
    await db.query(`
      INSERT INTO rental_events (rental_id, author_id, type, text, created_at)
      SELECT r.id, r.client_id, 'status', 'Создана заявка', r.created_at FROM rentals r WHERE r.id > 1000
      UNION ALL
      SELECT r.id, r.manager_id, 'status', 'Новая → Подтверждена', r.created_at + interval '1 day'
        FROM rentals r WHERE r.id > 1000 AND r.manager_id IS NOT NULL
      UNION ALL
      SELECT r.id, r.manager_id, 'comment', 'Комментарий для замеров', r.created_at + interval '1 day 1 hour'
        FROM rentals r WHERE r.id > 1000 AND r.manager_id IS NOT NULL`);
    await db.query(`
      INSERT INTO rental_settlements (rental_id, return_date, daily_total, planned_total, overdue_days, overdue_fee,
                                      deposit_total, deductions_total, deposit_refund, extra_charge, amount_due, created_at)
      SELECT r.id, r.date_to, sum(ri.price_per_day), sum(ri.price_per_day) * (r.date_to - r.date_from + 1), 0, 0,
             sum(ri.deposit), 0, sum(ri.deposit), 0, sum(ri.price_per_day) * (r.date_to - r.date_from + 1), r.returned_at
      FROM rentals r JOIN rental_items ri ON ri.rental_id = r.id
      WHERE r.id > 1000 AND r.status_id IN (4, 5)
      GROUP BY r.id`);
    await db.query('COMMIT');
    await db.query('ANALYZE');
    const { rows } = await db.query(`SELECT (SELECT count(*) FROM rentals)::int AS rentals,
      (SELECT count(*) FROM rental_items)::int AS items, (SELECT count(*) FROM rental_events)::int AS events,
      pg_database_size(current_database())::bigint AS bytes`);
    return rows[0];
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  } finally {
    await db.end();
  }
}
