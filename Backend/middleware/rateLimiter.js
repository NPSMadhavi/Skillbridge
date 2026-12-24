import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../config/jwtConfig.js';

const limitFromEnv = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};
// Password login sends an email, face login a FIN number.
const loginName = (req) => String(req.body?.email || req.body?.finNumber || '').trim().toLowerCase();

// Login routes. Only failed attempts count: a whole class can share one office IP address.
const authFailures = {
  windowMs: 15 * 60 * 1000, // 15 minutes
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts. Please try again after 15 minutes.' }
};
export const authRateLimiter = [
  rateLimit({ ...authFailures, max: () => limitFromEnv('AUTH_RATE_LIMIT_MAX', 100) }), // per IP
  // Password guessing on one account. Keyed with the IP so nobody can lock out someone else.
  rateLimit({
    ...authFailures,
    max: 10,
    skip: (req) => !loginName(req),
    keyGenerator: (req) => `${ipKeyGenerator(req.ip)}|${loginName(req)}`,
  }),
];

// Strict rate limiting on password reset endpoints to prevent brute-force attacks
export const passwordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5, // 5 requests per IP per 15 minutes
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many password reset requests. Please try again after 15 minutes.' }
});

// Signed-in people are counted one by one, everyone else by IP. Only a verified token counts:
// made-up tokens would otherwise each get a fresh limit.
function callerKey(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : (req.method === 'GET' && req.query?.token);
  if (token) {
    try {
      const { id, tenantCode } = jwt.verify(String(token), JWT_SECRET);
      if (id) return `user:${tenantCode || ''}:${id}`;
    } catch (_) { /* expired or forged: count by IP */ }
  }
  return ipKeyGenerator(req.ip);
}

// General API protection against endpoint scraping and DoS
export const generalApiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: () => limitFromEnv('GENERAL_RATE_LIMIT_MAX', 300), // per person (or IP) per minute
  keyGenerator: callerKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.' }
});

export default {
  authRateLimiter,
  passwordResetLimiter,
  generalApiLimiter
};
