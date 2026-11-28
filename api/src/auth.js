import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { query } from './db.js';
import { HttpError, badRequest, forbidden } from './errors.js';

export const hashPassword = (password) => bcrypt.hash(password, config.bcryptRounds);
export const verifyPassword = (password, hash) => bcrypt.compare(password, hash);

export function checkPasswordPolicy(password) {
  if (typeof password !== 'string' || password.length < config.passwordMinLength) {
    throw badRequest(`Пароль должен содержать не менее ${config.passwordMinLength} символов`);
  }
}

// ver – версия токенов пользователя: смена или сброс пароля увеличивает её в БД
export const signToken = (user) =>
  jwt.sign({ sub: user.id, role: user.role, ver: user.token_version }, config.jwtSecret, { expiresIn: config.jwtTtl });

// пользователь проверяется по базе на каждом запросе:
// после блокировки, смены роли или пароля старый токен сразу перестаёт работать
export async function authenticate(req, _res, next) {
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next(new HttpError(401, 'Требуется вход в систему'));
  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch {
    return next(new HttpError(401, 'Сессия истекла, войдите снова'));
  }
  const { rows } = await query(
    `SELECT u.id, u.full_name, u.email, r.code AS role, u.is_active, u.token_version
       FROM users u JOIN roles r ON r.id = u.role_id
      WHERE u.id = $1`,
    [payload.sub],
  );
  if (!rows.length || !rows[0].is_active) return next(new HttpError(401, 'Учётная запись заблокирована'));
  if (rows[0].token_version !== payload.ver) return next(new HttpError(401, 'Пароль был изменён, войдите снова'));
  const { is_active: _a, token_version: _v, ...user } = rows[0];
  req.user = user;
  next();
}

// пользователь со служебными полями (хеш пароля, версия токенов) – для входа и смены пароля
export async function findUserForLogin(where, value) {
  const { rows } = await query(
    `SELECT u.id, u.email, u.full_name, u.password_hash, u.is_active, u.token_version, r.code AS role
       FROM users u JOIN roles r ON r.id = u.role_id
      WHERE ${where === 'email' ? 'lower(u.email) = lower($1)' : 'u.id = $1'}`,
    [value],
  );
  return rows[0];
}

export function publicUser({ password_hash: _h, is_active: _a, token_version: _v, ...user }) {
  return user;
}

// allow(...roles) - список ролей, которым разрешён маршрут
export const allow = (...roles) => (req, _res, next) =>
  roles.includes(req.user.role) ? next() : next(forbidden());
