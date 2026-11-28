import { Router } from 'express';
import rateLimit, { MemoryStore } from 'express-rate-limit';
import { config } from '../config.js';
import { query } from '../db.js';
import { HttpError, badRequest } from '../errors.js';
import {
  authenticate, checkPasswordPolicy, findUserForLogin, hashPassword, publicUser, signToken, verifyPassword,
} from '../auth.js';

export const authRouter = Router();

const attempts = new MemoryStore();

// ключ – адрес клиента; X-Forwarded-For учитывается только от доверенного прокси (trust proxy)
const loginLimiter = rateLimit({
  ...config.loginRateLimit,
  store: attempts,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Слишком много попыток входа. Повторите через несколько минут' },
});

export const resetLoginAttempts = () => attempts.resetAll();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateProfile({ email, full_name: fullName, phone }) {
  if (typeof email !== 'string' || !EMAIL_RE.test(email)) throw badRequest('Укажите корректный адрес электронной почты');
  if (typeof fullName !== 'string' || !fullName.trim()) throw badRequest('Укажите ФИО');
  if (phone && !/^\+?[0-9]{10,15}$/.test(phone)) throw badRequest('Телефон: от 10 до 15 цифр');
}

authRouter.post('/register', async (req, res) => {
  const { email, password, full_name: fullName, phone } = req.body ?? {};
  validateProfile(req.body ?? {});
  checkPasswordPolicy(password);
  const hash = await hashPassword(password);
  const { rows } = await query(
    `INSERT INTO users (email, password_hash, full_name, phone, role_id)
     VALUES ($1, $2, $3, $4, (SELECT id FROM roles WHERE code = 'client'))
     RETURNING id, email, full_name, token_version`,
    [email.trim(), hash, fullName.trim(), phone || null],
  );
  const user = { ...rows[0], role: 'client' };
  res.status(201).json({ token: signToken(user), user: publicUser(user) });
});

authRouter.post('/login', loginLimiter, async (req, res) => {
  const { email, password } = req.body ?? {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
    throw badRequest('Введите адрес электронной почты и пароль');
  }
  const user = await findUserForLogin('email', email);
  const ok = user && (await verifyPassword(password, user.password_hash));
  if (!ok) throw new HttpError(401, 'Неверный адрес электронной почты или пароль');
  if (!user.is_active) throw new HttpError(401, 'Учётная запись заблокирована. Обратитесь к администратору');
  res.json({ token: signToken(user), user: publicUser(user) });
});

authRouter.get('/me', authenticate, (req, res) => res.json(req.user));

// смена своего пароля: прежние сеансы завершаются, текущему выдаётся новый токен
authRouter.post('/password', loginLimiter, authenticate, async (req, res) => {
  const { current_password: current, new_password: next } = req.body ?? {};
  if (typeof current !== 'string' || !current) throw badRequest('Введите текущий пароль');
  checkPasswordPolicy(next);
  const user = await findUserForLogin('id', req.user.id);
  if (!(await verifyPassword(current, user.password_hash))) throw badRequest('Текущий пароль указан неверно');
  if (current === next) throw badRequest('Новый пароль должен отличаться от текущего');
  const { rows } = await query(
    `UPDATE users SET password_hash = $2, token_version = token_version + 1 WHERE id = $1 RETURNING token_version`,
    [user.id, await hashPassword(next)],
  );
  const updated = { ...user, token_version: rows[0].token_version };
  res.json({ token: signToken(updated), user: publicUser(updated) });
});
