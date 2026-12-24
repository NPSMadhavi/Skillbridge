import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../config/jwtConfig.js';
import masterPrisma from '../config/masterPrisma.js';
import { tenantService } from '../services/tenantService.js';
import { findSuperAdminById } from '../services/masterDatabaseService.js';

const isSuperAdminRole = (role) => role === 'SUPERADMIN' || role === 'SUPER_ADMIN';

/** A token outlives its account: the account must still exist and, for learners, still be active. */
async function accountIsActive({ id, role, tenantCode }, db) {
  if (!id) return false;
  if (isSuperAdminRole(role)) return Boolean(await findSuperAdminById(id, masterPrisma));
  const client = db || await tenantService.getTenantClient(tenantCode || 'default');
  if (role === 'ADMIN' && await client.admin.findUnique({ where: { id }, select: { id: true } })) return true;
  const user = await client.user.findUnique({ where: { id }, select: { status: true } });
  return user?.status === 'ACTIVE';
}

export const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  let token = null;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  } else if (req.query && req.query.token && req.method === 'GET') {
    // Only permit query parameter tokens for GET requests (e.g. direct media downloads)
    token = String(req.query.token).trim();
  }

  if (!token) {
    return res.status(401).json({ error: 'Access token required.' });
  }

  jwt.verify(token, JWT_SECRET, async (err, decoded) => {
    if (err) {
      return res.status(403).json({ error: 'Invalid or expired token.' });
    }

    // Tenant boundary integrity: Ensure user token tenant matches request tenant
    if (decoded && decoded.tenantCode && req.tenantCode) {
      if (!isSuperAdminRole(decoded.role) && decoded.tenantCode.toLowerCase() !== req.tenantCode.toLowerCase()) {
        return res.status(403).json({
          error: `Forbidden: Tenant boundary violation. Authenticated user belongs to tenant '${decoded.tenantCode}', but request is bound to tenant '${req.tenantCode}'.`
        });
      }
    }

    try {
      if (!(await accountIsActive(decoded, req.prisma))) {
        return res.status(401).json({ error: 'This account is no longer active. Please contact your administrator.' });
      }
    } catch (dbErr) {
      console.error('[Auth] Account check failed:', dbErr.message);
      return res.status(503).json({ error: 'Your account could not be checked. Please try again in a moment.' });
    }

    req.user = decoded; // { id, email, role, tenantCode }
    next();
  });
};

export const requireRole = (allowedRoles) => {
  return (req, res, next) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Forbidden: Insufficient permissions.' });
    }
    next();
  };
};
