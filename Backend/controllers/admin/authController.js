import prisma from '../../config/prisma.js';
import masterPrisma from '../../config/masterPrisma.js';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { tenantService } from '../../services/tenantService.js';
import { sendCompanyAdminPasswordReset } from '../../services/emailService.js';
import { JWT_SECRET } from '../../config/jwtConfig.js';

// In-memory store for active password reset requests
// Key: `${cleanEmail}::${tenantCode}`
const passwordResetStore = new Map();

export const login = async (req, res) => {
  const { email, password, companyCode } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }

  const cleanEmail = email.trim().toLowerCase();

  try {
    let targetTenantCode = companyCode ? companyCode.trim().toLowerCase() : null;
    let targetClient = null;
    let company = null;

    // Automatically resolve company tenant from email if companyCode not provided or not known
    if (!targetTenantCode || targetTenantCode === 'default') {
      company = await tenantService.findCompanyByAdminEmail(cleanEmail);
      if (company) {
        if (company.status === 'SUSPENDED') {
          return res.status(403).json({
            error: `Company "${company.name}" is suspended. Please contact Super Admin.`
          });
        }
        targetTenantCode = company.code;
        targetClient = await tenantService.getTenantClient(targetTenantCode);
      }
    }

    if (!targetClient) {
      targetTenantCode = targetTenantCode || req.tenantCode || 'default';
      targetClient = await tenantService.getTenantClient(targetTenantCode);
    }

    if (!company && targetTenantCode) {
      company = await masterPrisma.company
        .findUnique({ where: { code: targetTenantCode } })
        .catch(() => null);
    }

    const admin = await targetClient.admin.findUnique({ where: { email: cleanEmail } });

    console.log(`[AdminLogin] Attempt: email="${cleanEmail}", companyCode="${companyCode || ''}", resolvedTenant="${targetTenantCode}", adminFound=${!!admin}`);

    if (!admin) {
      console.warn(`[AdminLogin] Admin not found for email "${cleanEmail}" in tenant "${targetTenantCode}"`);
      return res.status(401).json({ error: 'Invalid admin credentials or email not registered.' });
    }

    const isMatch = await bcrypt.compare(password, admin.passwordHash);
    if (!isMatch) {
      console.warn(`[AdminLogin] Password mismatch for email "${cleanEmail}" in tenant "${targetTenantCode}"`);
      return res.status(401).json({ error: 'Invalid admin credentials.' });
    }

    // Check if the admin is still using a system-generated password
    if (admin.mustChangePassword) {
      const tempToken = jwt.sign(
        { id: admin.id, email: admin.email, role: 'ADMIN_PENDING_PASSWORD', tenantCode: targetTenantCode },
        JWT_SECRET,
        { expiresIn: '30m' }
      );

      return res.json({
        mustChangePassword: true,
        message: 'System-generated password detected. Please set your new permanent password to continue.',
        tempToken,
        admin: {
          id: admin.id,
          email: admin.email,
          fullName: admin.fullName || 'Admin',
          department: admin.department || null,
          nricFin: admin.nricFin || null
        },
        tenant: {
          code: targetTenantCode,
          slug: targetTenantCode,
          name: company?.name || targetTenantCode
        }
      });
    }

    const token = jwt.sign(
      { id: admin.id, email: admin.email, role: 'ADMIN', tenantCode: targetTenantCode },
      JWT_SECRET,
      { expiresIn: '8h' }
    );

    res.json({
      mustChangePassword: false,
      token,
      admin: {
        id: admin.id,
        email: admin.email,
        fullName: admin.fullName || 'Admin',
        department: admin.department || null,
        nricFin: admin.nricFin || null
      },
      tenant: {
        code: targetTenantCode,
        slug: targetTenantCode,
        name: company?.name || targetTenantCode
      }
    });
  } catch (error) {
    console.error('Admin login error:', error);
    res.status(500).json({ error: 'An error occurred during admin login.' });
  }
};

export const me = async (req, res) => {
  try {
    const tenantCode = req.user?.tenantCode || req.tenantCode || 'default';
    const client = await tenantService.getTenantClient(tenantCode);
    const admin = await client.admin.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        email: true,
        fullName: true,
        department: true,
        nricFin: true,
        phone: true,
        createdAt: true
      }
    });

    const company = await masterPrisma.company
      .findUnique({ where: { code: tenantCode } })
      .catch(() => null);

    res.json({
      admin,
      tenant: {
        code: tenantCode,
        slug: tenantCode,
        name: company?.name || tenantCode
      }
    });
  } catch (error) {
    console.error('Admin me error:', error);
    res.status(500).json({ error: 'Failed to fetch admin profile.' });
  }
};

/**
 * Initiate password reset for Company Admin
 */
export const forgotPassword = async (req, res) => {
  const { email, companyCode } = req.body;

  if (!email || !email.trim()) {
    return res.status(400).json({ error: 'Admin email address is required.' });
  }

  const cleanEmail = email.trim().toLowerCase();

  try {
    let targetTenantCode = companyCode ? companyCode.trim().toLowerCase() : null;
    let targetClient = null;
    let company = null;

    // Automatically resolve company tenant from email if companyCode not provided or not known
    if (!targetTenantCode || targetTenantCode === 'default') {
      company = await tenantService.findCompanyByAdminEmail(cleanEmail);
      if (company) {
        if (company.status === 'SUSPENDED') {
          return res.status(403).json({
            error: `Company "${company.name}" is suspended. Please contact Super Admin.`
          });
        }
        targetTenantCode = company.code;
        targetClient = await tenantService.getTenantClient(targetTenantCode);
      }
    }

    if (!targetClient) {
      targetTenantCode = targetTenantCode || req.tenantCode || 'default';
      targetClient = await tenantService.getTenantClient(targetTenantCode);
    }

    if (!company && targetTenantCode) {
      company = await masterPrisma.company
        .findUnique({ where: { code: targetTenantCode } })
        .catch(() => null);
    }

    const admin = await targetClient.admin.findUnique({ where: { email: cleanEmail } });
    if (!admin) {
      return res.status(404).json({
        error: 'No administrator account found with this email. Please check your email or enter your Company Code.'
      });
    }

    // Generate 6-digit verification code
    const resetCode = String(crypto.randomInt(100000, 1000000));
    const expiresAt = Date.now() + 15 * 60 * 1000; // 15 minutes validity
    const storeKey = `${cleanEmail}::${targetTenantCode}`;

    passwordResetStore.set(storeKey, {
      code: resetCode,
      expiresAt,
      adminId: admin.id,
      tenantCode: targetTenantCode,
      email: cleanEmail
    });

    // Send email with reset verification code
    const emailResult = await sendCompanyAdminPasswordReset({
      adminEmail: cleanEmail,
      fullName: admin.fullName || 'Company Administrator',
      companyName: company?.name || targetTenantCode,
      resetCode,
      expiresMinutes: 15
    });
    if (!emailResult.success) {
      passwordResetStore.delete(storeKey);
      return res.status(503).json({ error: 'The code could not be emailed. Please try again later or contact your Super Admin.' });
    }

    res.json({
      success: true,
      message: 'Verification code sent to your email address.',
      companyCode: targetTenantCode,
      email: cleanEmail
    });
  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({ error: 'Failed to process password reset request.' });
  }
};

/**
 * Complete password reset with verification code
 */
export const resetPassword = async (req, res) => {
  const { email, companyCode, code, newPassword } = req.body;

  if (!email || !email.trim()) {
    return res.status(400).json({ error: 'Email address is required.' });
  }
  if (!code || !code.trim()) {
    return res.status(400).json({ error: '6-digit verification code is required.' });
  }
  if (!newPassword || newPassword.length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters long.' });
  }

  const cleanEmail = email.trim().toLowerCase();
  const cleanCode = code.trim();

  try {
    let targetTenantCode = companyCode ? companyCode.trim().toLowerCase() : null;
    let storeEntry = null;
    let foundKey = null;

    // Check direct key if companyCode provided
    if (targetTenantCode) {
      const key = `${cleanEmail}::${targetTenantCode}`;
      if (passwordResetStore.has(key)) {
        storeEntry = passwordResetStore.get(key);
        foundKey = key;
      }
    }

    // If not found yet, scan for matching email
    if (!storeEntry) {
      for (const [key, entry] of passwordResetStore.entries()) {
        if (entry.email === cleanEmail) {
          storeEntry = entry;
          foundKey = key;
          targetTenantCode = entry.tenantCode;
          break;
        }
      }
    }

    if (!storeEntry) {
      return res.status(400).json({
        error: 'No active password reset request found for this email. Please request a new code.'
      });
    }

    // Check expiration
    if (Date.now() > storeEntry.expiresAt) {
      passwordResetStore.delete(foundKey);
      return res.status(400).json({
        error: 'Verification code has expired. Please request a new reset code.'
      });
    }

    // Check code match with strict attempt limiting (max 5 attempts)
    storeEntry.attempts = (storeEntry.attempts || 0) + 1;
    if (storeEntry.code !== cleanCode) {
      if (storeEntry.attempts >= 5) {
        passwordResetStore.delete(foundKey);
        return res.status(400).json({
          error: 'Maximum verification attempts exceeded. Reset code has been invalidated. Please request a new code.'
        });
      }
      return res.status(400).json({
        error: `Invalid verification code. ${5 - storeEntry.attempts} attempts remaining.`
      });
    }

    // Code is valid! Update password in tenant DB with bcrypt salt 12
    const targetClient = await tenantService.getTenantClient(storeEntry.tenantCode);
    const salt = await bcrypt.genSalt(12);
    const passwordHash = await bcrypt.hash(newPassword, salt);

    await targetClient.admin.update({
      where: { email: cleanEmail },
      data: {
        passwordHash,
        mustChangePassword: false
      }
    });

    // Remove from reset store
    passwordResetStore.delete(foundKey);

    res.json({
      success: true,
      message: 'Password has been updated successfully. You can now sign in.'
    });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({ error: 'Failed to update password.' });
  }
};

/**
 * Set permanent password for admins with system-generated initial passwords
 */
export const setInitialPassword = async (req, res) => {
  const { email, companyCode, tempToken, newPassword } = req.body;

  if (!email || !email.trim()) {
    return res.status(400).json({ error: 'Email address is required.' });
  }
  if (!tempToken) {
    return res.status(401).json({ error: 'Temporary setup authorization token is required.' });
  }
  if (!newPassword || newPassword.length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters long.' });
  }

  const cleanEmail = email.trim().toLowerCase();

  try {
    let decoded;
    try {
      decoded = jwt.verify(tempToken, JWT_SECRET);
    } catch (tokenErr) {
      return res.status(401).json({ error: 'Your setup session has expired. Please sign in again.' });
    }
    if (decoded.role !== 'ADMIN_PENDING_PASSWORD' || !decoded.tenantCode) {
      return res.status(403).json({ error: 'Forbidden: Invalid token role for password setup.' });
    }
    if (String(decoded.email || '').toLowerCase() !== cleanEmail) {
      return res.status(401).json({ error: 'Verification token does not match this admin email.' });
    }

    // The company comes from the signed token only: the same email can be an admin of another one.
    const targetTenantCode = decoded.tenantCode;
    if (companyCode && String(companyCode).trim().toLowerCase() !== targetTenantCode.toLowerCase()) {
      return res.status(403).json({ error: 'Verification token does not belong to this company.' });
    }

    const targetClient = await tenantService.getTenantClient(targetTenantCode);
    const company = await masterPrisma.company
      .findUnique({ where: { code: targetTenantCode } })
      .catch(() => null);

    const admin = await targetClient.admin.findUnique({ where: { email: cleanEmail } });
    if (!admin || admin.id !== decoded.id) {
      return res.status(404).json({ error: 'Admin account not found.' });
    }
    if (!admin.mustChangePassword) {
      return res.status(400).json({ error: 'Password setup has already been completed.' });
    }

    // Hash the new permanent password with 12 salt rounds
    const salt = await bcrypt.genSalt(12);
    const passwordHash = await bcrypt.hash(newPassword, salt);

    // Update password and clear mustChangePassword flag
    const updatedAdmin = await targetClient.admin.update({
      where: { email: cleanEmail },
      data: {
        passwordHash,
        mustChangePassword: false
      }
    });

    // Issue permanent 8-hour JWT token
    const token = jwt.sign(
      { id: updatedAdmin.id, email: updatedAdmin.email, role: 'ADMIN', tenantCode: targetTenantCode },
      JWT_SECRET,
      { expiresIn: '8h' }
    );

    res.json({
      success: true,
      message: 'New permanent password created successfully! Welcome to SkillBridge.',
      token,
      admin: {
        id: updatedAdmin.id,
        email: updatedAdmin.email,
        fullName: updatedAdmin.fullName || 'Admin',
        department: updatedAdmin.department || null,
        nricFin: updatedAdmin.nricFin || null
      },
      tenant: {
        code: targetTenantCode,
        slug: targetTenantCode,
        name: company?.name || targetTenantCode
      }
    });
  } catch (error) {
    console.error('Set initial password error:', error);
    res.status(500).json({ error: 'Failed to update permanent password.' });
  }
};
