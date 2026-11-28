import { fileURLToPath } from 'node:url';
import readline from 'node:readline/promises';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import { config } from './config.js';

const USERS = [
  ['admin@technoprokat.local', 'Орлов Сергей Викторович', '+79110000001', 'admin'],
  ['manager1@technoprokat.local', 'Ковалёва Анна Игоревна', '+79110000002', 'manager'],
  ['manager2@technoprokat.local', 'Беляев Денис Олегович', '+79110000003', 'manager'],
  ['client1@mail.local', 'Петров Иван Сергеевич', '+79210000011', 'client'],
  ['client2@mail.local', 'Смирнова Мария Андреевна', '+79210000012', 'client'],
];

const CATEGORIES = ['Электроинструмент', 'Строительное оборудование', 'Уборочная техника', 'Леса и вышки'];

const EQUIPMENT = [
  ['Перфоратор Makita HR2470', 0, 'ЭИ-001', 650, 5000, 'hammer-drill.jpg'],
  ['Перфоратор Bosch GBH 2-26', 0, 'ЭИ-002', 700, 5000, 'hammer-drill-2.jpg'],
  ['Шуруповёрт DeWalt DCD791', 0, 'ЭИ-003', 450, 3000, 'drill.jpg'],
  ['Болгарка Makita GA9020 230 мм', 0, 'ЭИ-004', 500, 4000, 'grinder.jpg'],
  ['Лобзик Bosch PST 900', 0, 'ЭИ-005', 350, 2500, 'jigsaw.jpg'],
  ['Отбойный молоток Makita HM1307', 1, 'СО-001', 1500, 15000, 'breaker.jpg'],
  ['Бетономешалка 180 л', 1, 'СО-002', 900, 10000, 'concrete-mixer.jpg'],
  ['Виброплита 90 кг', 1, 'СО-003', 1800, 20000, 'plate-compactor.jpg'],
  ['Генератор бензиновый 5 кВт', 1, 'СО-004', 1600, 20000, 'generator.jpg'],
  ['Плиткорез электрический 800 мм', 1, 'СО-005', 1100, 10000, 'tile-cutter.jpg'],
  ['Мойка высокого давления Kärcher K5', 2, 'УТ-001', 800, 6000, 'pressure-washer.jpg'],
  ['Пылесос строительный Kärcher WD6', 2, 'УТ-002', 600, 5000, 'vacuum.jpg'],
  ['Поломоечная машина Kärcher BD 43/25', 2, 'УТ-003', 2500, 30000, 'scrubber.jpg'],
  ['Леса рамные, секция 2 м', 3, 'ЛВ-001', 120, 1500, 'scaffolding.jpg'],
  ['Вышка-тура 5,2 м', 3, 'ЛВ-002', 900, 10000, 'tower.jpg'],
  ['Стремянка алюминиевая 3 м', 3, 'ЛВ-003', 200, 2000, 'ladder.jpg'],
];

// даты закрытых аренд фиксированы, текущих – смещения в днях от дня загрузки;
// late – дней просрочки при возврате, returns – состояние и удержание по единице
const RENTALS = [
  { client: 3, manager: 1, items: ['ЭИ-001'], from: '2026-03-02', to: '2026-03-04', final: 'closed' },
  { client: 4, manager: 2, items: ['УТ-001', 'УТ-002'], from: '2026-03-14', to: '2026-03-15', final: 'closed' },
  { client: 3, manager: 1, items: ['СО-002', 'ЛВ-001'], from: '2026-04-06', to: '2026-04-12', final: 'closed' },
  { client: 4, manager: 1, items: ['СО-003'], from: '2026-05-18', to: '2026-05-19', final: 'closed' },
  { client: 3, manager: 2, items: ['СО-004'], from: '2026-06-08', to: '2026-06-10', final: 'closed' },
  { client: 4, manager: 2, items: ['ЛВ-002', 'ЛВ-003'], from: '2026-07-13', to: '2026-07-24', final: 'closed', late: 2,
    returns: { 'ЛВ-003': { deduction: 500, reason: 'dirty' } } },
  { client: 3, manager: 1, items: ['ЭИ-004', 'ЭИ-005'], from: '2026-08-03', to: '2026-08-05', final: 'closed',
    returns: { 'ЭИ-004': { condition: 'broken', deduction: 3000, reason: 'damage' } } },
  { client: 4, manager: 1, items: ['СО-001'], from: '2026-09-07', to: '2026-09-08', final: 'closed', late: 1 },
  { client: 3, manager: 2, items: ['УТ-003'], from: '2026-09-21', to: '2026-09-21', final: 'cancelled' },
  { client: 4, manager: 2, items: ['СО-005'], from: -14, to: -10, final: 'returned',
    returns: { 'СО-005': { condition: 'service' } } },
  { client: 3, manager: 1, items: ['ЭИ-002', 'ЭИ-003'], from: -8, to: 2, final: 'issued' },
  { client: 4, manager: 1, items: ['СО-003'], from: -12, to: -4, final: 'issued' },
  { client: 3, manager: 2, items: ['ЛВ-002'], from: 2, to: 6, final: 'confirmed' },
  { client: 4, manager: null, items: ['ЭИ-001', 'УТ-001'], from: 5, to: 7, final: 'new' },
  { client: 3, manager: null, items: ['СО-004'], from: 9, to: 10, final: 'new' },
];

const PATH = ['new', 'confirmed', 'issued', 'returned', 'closed'];
const COMMENTS = ['Нужна ли дополнительная оснастка?', 'Комплектность проверена, замечаний нет', 'Клиент просил напомнить о возврате накануне'];
const DAY = 864e5;

const localDate = (d) => d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Kaliningrad' });
const dateOf = (v, now) => (typeof v === 'string' ? v : localDate(new Date(now.getTime() + v * DAY)));
// момент по местному времени пункта (Калининград, UTC+2)
const at = (date, hour) => new Date(`${date}T${String(hour).padStart(2, '0')}:00:00+02:00`);
const shift = (date, days) => localDate(new Date(at(date, 12).getTime() + days * DAY));

export function checkSeedPasswords({ password, adminPassword }) {
  for (const p of [password, adminPassword]) {
    if (typeof p !== 'string' || p.length < config.passwordMinLength) {
      throw new Error(`Задайте SEED_PASSWORD и SEED_ADMIN_PASSWORD в .env: не менее ${config.passwordMinLength} символов`);
    }
  }
  if (password === adminPassword) throw new Error('Пароль администратора должен отличаться от пароля остальных учётных записей');
}

// полностью очищает базу по адресу url и загружает тестовые данные
export async function seed(url, passwords) {
  checkSeedPasswords(passwords);
  const now = new Date();
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`TRUNCATE rental_settlements, rental_item_returns, rental_events, rental_items, rentals,
                        equipment, categories, users RESTART IDENTITY CASCADE`);
    const userIds = [];
    for (const [email, name, phone, role] of USERS) {
      const hash = await bcrypt.hash(role === 'admin' ? passwords.adminPassword : passwords.password, config.bcryptRounds);
      const { rows } = await client.query(
        `INSERT INTO users (email, password_hash, full_name, phone, role_id, created_at)
         VALUES ($1, $2, $3, $4, (SELECT id FROM roles WHERE code = $5), '2026-03-01 10:00+02') RETURNING id`,
        [email, hash, name, phone, role],
      );
      userIds.push(rows[0].id);
    }
    const catIds = [];
    for (const name of CATEGORIES) {
      catIds.push((await client.query('INSERT INTO categories (name) VALUES ($1) RETURNING id', [name])).rows[0].id);
    }
    const eq = {};
    for (const [name, cat, inv, price, deposit, photo] of EQUIPMENT) {
      const { rows } = await client.query(
        `INSERT INTO equipment (name, category_id, inventory_no, daily_price, deposit, photo)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, daily_price, deposit`,
        [name, catIds[cat], inv, price, deposit, photo],
      );
      eq[inv] = rows[0];
    }

    for (const [i, r] of RENTALS.entries()) {
      const from = dateOf(r.from, now);
      const to = dateOf(r.to, now);
      const latest = new Date(now.getTime() - 3600e3);
      const created = new Date(Math.min(at(shift(from, -3), 10).getTime(), latest.getTime()));
      const { rows } = await client.query(
        `INSERT INTO rentals (client_id, status_id, date_from, date_to, created_at)
         VALUES ($1, 1, $2, $3, $4) RETURNING id`,
        [userIds[r.client], from, to, created],
      );
      const rentalId = rows[0].id;
      for (const inv of r.items) {
        await client.query('INSERT INTO rental_items VALUES ($1, $2, $3, $4)', [rentalId, eq[inv].id, eq[inv].daily_price, eq[inv].deposit]);
      }
      await client.query(
        `INSERT INTO rental_events (rental_id, author_id, type, text, created_at) VALUES ($1, $2, 'status', 'Создана заявка', $3)`,
        [rentalId, userIds[r.client], created],
      );

      const confirmedAt = new Date(Math.min(created.getTime() + DAY, latest.getTime()));
      let issueDay = from;
      if (at(issueDay, 10).getUTCDay() === 0) issueDay = shift(issueDay, -1);
      const returnedAt = at(shift(to, r.late ?? 0), 17);
      const moments = {
        confirmed: confirmedAt,
        issued: at(issueDay, 10),
        returned: returnedAt,
        closed: new Date(returnedAt.getTime() + 3600e3),
        cancelled: confirmedAt,
      };
      const steps = r.final === 'cancelled' ? ['cancelled'] : PATH.slice(1, PATH.indexOf(r.final) + 1);
      const manager = userIds[r.manager ?? 1];
      for (const step of steps) {
        const actor = step === 'cancelled' ? userIds[r.client] : manager;
        const returns = step === 'returned'
          ? r.items.map((inv) => ({ equipment_id: eq[inv].id, condition: 'ok', ...r.returns?.[inv] }))
          : null;
        await client.query('SELECT change_rental_status($1, $2, $3, $4, $5)',
          [rentalId, step, actor, moments[step], returns && JSON.stringify(returns)]);
        if (step === 'confirmed' && i % 3 === 0) {
          await client.query(
            `INSERT INTO rental_events (rental_id, author_id, type, text, created_at) VALUES ($1, $2, 'comment', $3, $4)`,
            [rentalId, manager, COMMENTS[i % COMMENTS.length], new Date(Math.min(confirmedAt.getTime() + 3600e3, latest.getTime()))],
          );
        }
      }
    }
    await client.query('COMMIT');
    console.log(`Тестовые данные загружены: ${USERS.length} пользователей, ${EQUIPMENT.length} единиц техники, ${RENTALS.length} аренд`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    await client.end();
  }
}

async function confirmed(dbName) {
  if (process.argv.includes(`--confirm=${dbName}`)) return true;
  if (!process.stdin.isTTY) {
    console.error(`Все данные базы «${dbName}» будут удалены. Для подтверждения запустите с параметром --confirm=${dbName}`);
    return false;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`Все данные базы «${dbName}» (аренды, техника, пользователи) будут удалены.\nДля подтверждения введите имя базы: `);
  rl.close();
  return answer.trim() === dbName;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  (async () => {
    const url = config.ownerDatabaseUrl;
    if (!url) throw new Error('Не задана переменная OWNER_DATABASE_URL');
    const passwords = { password: process.env.SEED_PASSWORD, adminPassword: process.env.SEED_ADMIN_PASSWORD };
    checkSeedPasswords(passwords);
    const dbName = decodeURIComponent(new URL(url).pathname.slice(1));
    if (!(await confirmed(dbName))) {
      console.error('Загрузка отменена, база не изменена');
      process.exit(1);
    }
    await seed(url, passwords);
  })().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
