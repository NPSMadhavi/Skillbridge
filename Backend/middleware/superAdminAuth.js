import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../config/jwtConfig.js';
import masterPrisma from '../config/masterPrisma.js';
import { findSuperAdminById } from '../services/masterDatabaseService.js';

export const requireSuperAdmin = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  let token = null;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  }

  if (!token) {
    return res.status(401).json({ error: 'Super Admin access token required.' });
  }

  jwt.verify(token, JWT_SECRET, async (err, decoded) => {
    if (err) {
      return res.status(403).json({ error: 'Invalid or expired Super Admin token.' });
    }

    if (decoded.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Forbidden: Super Admin privileges required.' });
    }

    try {
      if (!(await findSuperAdminById(decoded.id, masterPrisma))) {
        return res.status(401).json({ error: 'This Super Admin account no longer exists.' });
      }
    } catch (dbErr) {
      console.error('[SuperAdminAuth] Account check failed:', dbErr.message);
      return res.status(503).json({ error: 'Your account could not be checked. Please try again in a moment.' });
    }

    req.superAdmin = decoded;
    next();
  });
};
