import { Router } from 'express';
import { config } from '../config.js';
import { pool, query, transaction } from '../db.js';
import { allow } from '../auth.js';
import { badRequest, forbidden, notFound } from '../errors.js';

export const rentalsRouter = Router();

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Kaliningrad' });
const isStaff = (user) => user.role === 'admin' || user.role === 'manager';

async function loadRental(db, id, user) {
  const { rows } = await db.query(
    `SELECT t.*, c.full_name AS client_name, c.phone AS client_phone, c.email AS client_email,
            m.full_name AS manager_name
       FROM v_rental_totals t
       JOIN users c ON c.id = t.client_id
       LEFT JOIN users m ON m.id = t.manager_id
      WHERE t.id = $1`,
    [id],
  );
  const rental = rows[0];
  if (!rental) throw notFound('Аренда не найдена');
  // клиенту доступны только его аренды
  if (!isStaff(user) && rental.client_id !== user.id) throw forbidden('Это чужая аренда');
  return rental;
}

rentalsRouter.get('/', async (req, res) => {
  const { status, manager_id: managerId, from, to, overdue, q, page = '1' } = req.query;
  if ((from && !DATE_RE.test(from)) || (to && !DATE_RE.test(to))) throw badRequest('Даты в формате ГГГГ-ММ-ДД');
  const limit = Math.min(Number(req.query.limit) || config.pageSize, 1000);
  const offset = (Math.max(Number(page), 1) - 1) * limit;
  const clientId = isStaff(req.user) ? null : req.user.id;
  // сначала номера аренд страницы по индексам таблицы rentals, затем суммы представления только для них:
  // иначе представление считает позиции и расчёт для всех аренд до сортировки
  const { rows } = await query(
    `WITH page AS (
       SELECT r.id, r.created_at
         FROM rentals r
         JOIN rental_statuses s ON s.id = r.status_id
         JOIN users c ON c.id = r.client_id
        WHERE ($1::uuid IS NULL OR r.client_id = $1)
          AND ($2::text IS NULL OR s.code = ANY (string_to_array($2, ',')))
          AND ($3::uuid IS NULL OR r.manager_id = $3)
          AND ($4::date IS NULL OR r.date_from >= $4)
          AND ($5::date IS NULL OR r.date_from <= $5)
          AND ($6::boolean IS NULL OR (s.code = 'issued' AND r.date_to < local_today()) = $6)
          AND ($7::text IS NULL OR c.full_name ILIKE '%' || $7 || '%' OR r.id::text = $7)
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT $8 OFFSET $9
     )
     SELECT t.id, t.status_code, t.status_title, t.date_from, t.date_to, t.days, t.items_count, t.total,
            t.is_overdue, t.overdue_days, t.overdue_fee, t.amount_due, t.created_at, c.full_name AS client_name, m.full_name AS manager_name,
            (SELECT e.photo FROM rental_items ri JOIN equipment e ON e.id = ri.equipment_id
              WHERE ri.rental_id = t.id ORDER BY e.daily_price DESC LIMIT 1) AS photo,
            (SELECT string_agg(e.name, ', ' ORDER BY e.name) FROM rental_items ri
               JOIN equipment e ON e.id = ri.equipment_id WHERE ri.rental_id = t.id) AS items
       FROM page
       JOIN v_rental_totals t ON t.id = page.id
       JOIN users c ON c.id = t.client_id
       LEFT JOIN users m ON m.id = t.manager_id
      ORDER BY page.created_at DESC, page.id DESC`,
    [clientId, status || null, managerId || null, from || null, to || null,
      overdue === undefined ? null : overdue === 'true', q || null, limit, offset],
  );
  res.json(rows);
});

async function loadRentalFull(id, user) {
  const rental = await loadRental({ query }, id, user);
  const [items, events] = await Promise.all([
    query(
      `SELECT ri.equipment_id, ri.price_per_day, ri.deposit, e.name, e.inventory_no, e.photo, e.condition,
              x.condition AS return_condition, x.deduction, x.reason AS deduction_reason
         FROM rental_items ri JOIN equipment e ON e.id = ri.equipment_id
         LEFT JOIN rental_item_returns x ON x.rental_id = ri.rental_id AND x.equipment_id = ri.equipment_id
        WHERE ri.rental_id = $1 ORDER BY e.name`,
      [rental.id],
    ),
    query(
      `SELECT ev.id, ev.type, ev.text, ev.created_at, u.full_name AS author, r.code AS author_role
         FROM rental_events ev JOIN users u ON u.id = ev.author_id JOIN roles r ON r.id = u.role_id
        WHERE ev.rental_id = $1 ORDER BY ev.created_at, ev.id`,
      [rental.id],
    ),
  ]);
  if (!isStaff(user)) delete rental.client_email;
  return { ...rental, items: items.rows, events: events.rows };
}

rentalsRouter.get('/:id', async (req, res) => {
  res.json(await loadRentalFull(req.params.id, req.user));
});

function validateRentalInput({ date_from: from, date_to: to, equipment_ids: ids }) {
  if (!DATE_RE.test(from ?? '') || !DATE_RE.test(to ?? '')) throw badRequest('Укажите даты начала и окончания');
  if (to < from) throw badRequest('Дата окончания не может быть раньше даты начала');
  if (from < today()) throw badRequest('Дата начала не может быть в прошлом');
  if (!Array.isArray(ids) || !ids.length) throw badRequest('Выберите хотя бы одну единицу техники');
  return [...new Set(ids.map(Number))];
}

// неисправную, обслуживаемую, архивную и уже занятую на эти даты технику в заявку не берём
async function insertItems(db, rentalId, ids) {
  const { rows: found } = await db.query(
    `SELECT id, inventory_no, name, condition, is_active FROM equipment WHERE id = ANY ($1::bigint[])`,
    [ids],
  );
  if (found.length !== ids.length) throw badRequest('Выбрана несуществующая техника');
  const bad = found.filter((e) => !e.is_active || e.condition !== 'ok');
  if (bad.length) {
    const why = (e) => (!e.is_active ? 'в архиве' : e.condition === 'broken' ? 'сломана' : 'на обслуживании');
    throw badRequest(`Техника недоступна: ${bad.map((e) => `${e.inventory_no} ${e.name} (${why(e)})`).join(', ')}`);
  }
  await db.query(
    `INSERT INTO rental_items (rental_id, equipment_id, price_per_day, deposit)
     SELECT $1, e.id, e.daily_price, e.deposit FROM equipment e WHERE e.id = ANY ($2::bigint[])`,
    [rentalId, ids],
  );
  const { rows: busy } = await db.query('SELECT inventory_no, name FROM busy_equipment($1)', [rentalId]);
  if (busy.length) throw badRequest(`Техника занята на эти даты: ${busy.map((b) => `${b.inventory_no} ${b.name}`).join(', ')}`);
}

rentalsRouter.post('/', allow('client'), async (req, res) => {
  const ids = validateRentalInput(req.body ?? {});
  const id = await transaction(async (db) => {
    const { rows } = await db.query(
      `INSERT INTO rentals (client_id, status_id, date_from, date_to)
       VALUES ($1, (SELECT id FROM rental_statuses WHERE code = 'new'), $2, $3) RETURNING id`,
      [req.user.id, req.body.date_from, req.body.date_to],
    );
    await insertItems(db, rows[0].id, ids);
    await db.query(
      `INSERT INTO rental_events (rental_id, author_id, type, text) VALUES ($1, $2, 'status', 'Создана заявка')`,
      [rows[0].id, req.user.id],
    );
    return rows[0].id;
  });
  res.status(201).json(await loadRentalFull(id, req.user));
});

rentalsRouter.patch('/:id', allow('client', 'manager', 'admin'), async (req, res) => {
  const ids = validateRentalInput(req.body ?? {});
  await transaction(async (db) => {
    const rental = await loadRental(db, req.params.id, req.user);
    const { rows } = await db.query('SELECT status_id FROM rentals WHERE id = $1 FOR UPDATE', [rental.id]);
    if (rows[0].status_id !== 1) throw badRequest('Изменять можно только аренду в состоянии «Новая»');
    await db.query('UPDATE rentals SET date_from = $2, date_to = $3 WHERE id = $1', [rental.id, req.body.date_from, req.body.date_to]);
    await db.query('DELETE FROM rental_items WHERE rental_id = $1', [rental.id]);
    await insertItems(db, rental.id, ids);
    await db.query(
      `INSERT INTO rental_events (rental_id, author_id, type, text) VALUES ($1, $2, 'comment', 'Заявка изменена: даты и состав')`,
      [rental.id, req.user.id],
    );
  });
  res.json(await loadRentalFull(req.params.id, req.user));
});

const CONDITIONS = ['ok', 'service', 'broken'];
const REASONS = ['damage', 'incomplete', 'dirty'];

// форма данных возврата проверяется здесь, полнота и правила удержаний – функцией БД
function parseReturns(returns) {
  if (!Array.isArray(returns) || !returns.length) throw badRequest('Укажите состояние каждой единицы техники');
  return returns.map((r) => {
    if (typeof r !== 'object' || r === null || !Number.isSafeInteger(r.equipment_id)) throw badRequest('Неверный формат данных возврата');
    if (!CONDITIONS.includes(r.condition)) throw badRequest('Укажите состояние техники: исправна, на обслуживании или сломана');
    const deduction = r.deduction ?? 0;
    if (typeof deduction !== 'number' || !Number.isFinite(deduction)) throw badRequest('Удержание указывается числом');
    if (deduction < 0) throw badRequest('Удержание не может быть отрицательным');
    if (r.reason != null && !REASONS.includes(r.reason)) throw badRequest('Недопустимая причина удержания');
    return { equipment_id: r.equipment_id, condition: r.condition, deduction: String(deduction), reason: r.reason ?? null };
  });
}

// удержания и дата возврата – только для сотрудников; дату возврата задаёт время сервера
function returnArgs(user, rentalId, body) {
  const { to, returns, returned_at: returnedAt } = body ?? {};
  if (typeof to !== 'string') throw badRequest('Не указано новое состояние');
  if (!isStaff(user) && (returns !== undefined || returnedAt !== undefined)) {
    throw forbidden('Состояние техники, удержания и дату возврата указывает менеджер');
  }
  if (returnedAt !== undefined) throw badRequest('Дата возврата фиксируется автоматически по времени сервера');
  return [rentalId, to, user.id, to === 'returned' ? JSON.stringify(parseReturns(returns)) : null];
}

// сам переход и расчёт выполняет функция в базе
rentalsRouter.post('/:id/status', async (req, res) => {
  const args = returnArgs(req.user, req.params.id, req.body);
  await transaction((db) => db.query('SELECT change_rental_status($1, $2, $3, now(), $4)', args));
  res.json(await loadRentalFull(req.params.id, req.user));
});

// предварительный расчёт приёма: та же функция БД в транзакции, которая откатывается
rentalsRouter.post('/:id/return-preview', allow('manager', 'admin'), async (req, res) => {
  const args = returnArgs(req.user, req.params.id, { ...req.body, to: 'returned' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT change_rental_status($1, $2, $3, now(), $4)', args);
    const { rows } = await client.query(
      `SELECT total, overdue_days, overdue_fee, deposit_total, deductions_total, deposit_refund, extra_charge, amount_due
         FROM v_rental_totals WHERE id = $1`,
      [req.params.id],
    );
    res.json(rows[0]);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

rentalsRouter.post('/:id/comments', async (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text) throw badRequest('Комментарий не может быть пустым');
  if (text.length > 2000) throw badRequest('Комментарий длиннее 2000 символов');
  const rental = await loadRental({ query }, req.params.id, req.user);
  const { rows } = await query(
    `INSERT INTO rental_events (rental_id, author_id, type, text) VALUES ($1, $2, 'comment', $3)
     RETURNING id, type, text, created_at`,
    [rental.id, req.user.id, text],
  );
  res.status(201).json({ ...rows[0], author: req.user.full_name, author_role: req.user.role });
});
