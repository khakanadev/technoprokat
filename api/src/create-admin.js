import { fileURLToPath } from 'node:url';
import readline from 'node:readline/promises';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import { config } from './config.js';
import { validateProfile } from './routes/auth.js';

// учётная запись администратора при первичной настройке; данные – из переменных окружения или с клавиатуры
export async function createAdmin(url, { email, fullName, password }) {
  validateProfile({ email, full_name: fullName });
  if (typeof password !== 'string' || password.length < config.passwordMinLength) {
    throw new Error(`Пароль должен содержать не менее ${config.passwordMinLength} символов`);
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query(
      `INSERT INTO users (email, password_hash, full_name, role_id)
       VALUES ($1, $2, $3, (SELECT id FROM roles WHERE code = 'admin'))
       ON CONFLICT DO NOTHING RETURNING id`,
      [email.trim(), await bcrypt.hash(password, config.bcryptRounds), fullName.trim()],
    );
    if (!rows.length) throw new Error(`Пользователь ${email} уже существует`);
    return rows[0].id;
  } finally {
    await client.end();
  }
}

async function ask() {
  const env = { email: process.env.ADMIN_EMAIL, fullName: process.env.ADMIN_NAME, password: process.env.ADMIN_PASSWORD };
  if (env.email && env.fullName && env.password) return env;
  if (!process.stdin.isTTY) throw new Error('Задайте ADMIN_EMAIL, ADMIN_NAME и ADMIN_PASSWORD или запустите в терминале');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const email = env.email ?? await rl.question('Адрес электронной почты администратора: ');
    const fullName = env.fullName ?? await rl.question('ФИО администратора: ');
    let password = env.password;
    if (!password) {
      // вводимый пароль не выводится на экран
      process.stdout.write('Пароль (не менее 10 символов): ');
      const write = rl._writeToOutput;
      rl._writeToOutput = () => {};
      password = await rl.question('');
      rl._writeToOutput = write;
      process.stdout.write('\n');
    }
    return { email, fullName, password };
  } finally {
    rl.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  (async () => {
    if (!config.ownerDatabaseUrl) throw new Error('Не задана переменная OWNER_DATABASE_URL');
    const data = await ask();
    await createAdmin(config.ownerDatabaseUrl, data);
    console.log(`Создан администратор ${data.email}`);
  })().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
