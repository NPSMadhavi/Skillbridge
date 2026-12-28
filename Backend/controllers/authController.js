import prisma from '../config/prisma.js';
import masterPrisma from '../config/masterPrisma.js';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import pythonService from '../services/pythonService.js';
import { tenantService } from '../services/tenantService.js';
import { JWT_SECRET } from '../config/jwtConfig.js';
import { publicErrorMessage } from '../utils/publicError.js';

const otherCompanyCodes = async (tenantCode) => {
  const companies = await masterPrisma.company.findMany({
    where: { status: 'ACTIVE' },
    select: { code: true }
  }).catch(() => []);
  return companies.map(({ code }) => code).filter((code) => code && code !== tenantCode);
};

/** The learner in the current company, otherwise in the first other active company that has them. */
async function findLearner(req, where) {
  const tenantCode = req.tenantCode || 'default';
  const user = await (req.prisma || prisma).user.findUnique({ where });
  if (user) return { user, tenantCode };

  for (const code of await otherCompanyCodes(tenantCode)) {
    try {
      const found = await (await tenantService.getTenantClient(code)).user.findUnique({ where });
      if (found) return { user: found, tenantCode: code };
    } catch (_) { /* this company's database is unreachable: try the next one */ }
  }
  return { user: null, tenantCode };
}

const enrolledFaces = async (client, tenantCode) => {
  const users = await client.user.findMany({
    where: { status: 'ACTIVE', faceEmbedding: { not: null } },
    select: { id: true, faceEmbedding: true }
  });
  return users.map((user) => ({ ...user, client, tenantCode }));
};

/** The person whose enrolled face matches: the current company first, then every other active one. */
async function findLearnerByFace(req, faceIdData) {
  const tenantCode = req.tenantCode || 'default';
  const compare = async (faces) => {
    // Numbered, so the match also tells which company's database the person is in.
    const result = await pythonService.verifyFace(
      faceIdData,
      faces.map(({ faceEmbedding }, index) => ({ id: String(index), faceEmbedding }))
    );
    return { result, face: result.matched ? faces[Number(result.id)] : null };
  };

  const own = await compare(await enrolledFaces(req.prisma || prisma, tenantCode));
  if (own.face || own.result.isAuthError || own.result.serviceUnavailable || own.result.noFaceDetected) return own;

  const others = await Promise.all((await otherCompanyCodes(tenantCode)).map(async (code) => {
    try {
      return await enrolledFaces(await tenantService.getTenantClient(code), code);
    } catch (_) { return []; } // this company's database is unreachable: go on without it
  }));
  return compare(others.flat());
}

export const passwordLogin = async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }

  const cleanEmail = String(email).trim().toLowerCase();

  try {
    const { user, tenantCode: effectiveTenantCode } = await findLearner(req, { email: cleanEmail });

    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    if (user.status !== 'ACTIVE') {
      return res.status(403).json({ error: 'Your account has been deactivated. Contact admin.' });
    }

    if (!user.passwordHash) {
      return res.status(401).json({ error: 'Account password not configured. Please contact administrator.' });
    }

    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    const userRole = user.role || 'STUDENT';
    const token = jwt.sign(
      { id: user.id, email: user.email, role: userRole, tenantCode: effectiveTenantCode },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.json({
      token,
      tenant: { code: effectiveTenantCode },
      user: {
        id: user.id,
        fullName: user.fullName,
        email: user.email,
        finNumber: user.finNumber,
        preferredLanguage: user.preferredLanguage,
        country: user.country,
        role: userRole,
      },
    });
  } catch (error) {
    console.error('Password login error:', error);
    res.status(500).json({ error: 'An error occurred during sign in.' });
  }
};

export const faceLogin = async (req, res) => {
  const { faceIdData } = req.body;

  if (!faceIdData) {
    return res.status(400).json({ error: 'Face ID image data is required.' });
  }

  try {
    const { result, face } = await findLearnerByFace(req, faceIdData);

    if (!face) {
      if (result.isAuthError) {
        return res.status(503).json({
          error: 'Biometric authentication service configuration error. Please sign in with email and password.'
        });
      }
      if (result.serviceUnavailable) {
        return res.status(503).json({
          error: 'Face recognition service is currently unavailable. Please sign in with your email and password.'
        });
      }
      if (result.noFaceDetected) {
        return res.status(422).json({
          error: 'No face detected in camera capture. Please face the camera directly in a well-lit room and try again.'
        });
      }
      console.warn(`[FaceLogin] Verification rejected. Confidence: ${result.confidence || 0} (tenant: ${req.tenantCode || 'default'})`);
      return res.status(401).json({
        error: 'Your face was not recognized. Check the light and try again, or sign in with your password.'
      });
    }

    const { client, tenantCode: effectiveTenantCode } = face;
    const user = await client.user.findUnique({ where: { id: face.id } });
    if (user?.status !== 'ACTIVE') {
      return res.status(403).json({ error: 'Your account has been deactivated. Contact admin.' });
    }

    const userRole = user.role || 'STUDENT';
    const token = jwt.sign(
      { id: user.id, email: user.email, role: userRole, tenantCode: effectiveTenantCode },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.json({
      token,
      tenantCode: effectiveTenantCode,
      tenant: { code: effectiveTenantCode },
      user: {
        id: user.id,
        fullName: user.fullName,
        email: user.email,
        finNumber: user.finNumber,
        preferredLanguage: user.preferredLanguage,
        country: user.country,
        role: userRole,
        tenantCode: effectiveTenantCode,
      },
    });
  } catch (error) {
    console.error('Face login error:', error);
    // Return friendly 401 on face recognition failures rather than raw 422 or 500
    const status = error.statusCode === 422 ? 401 : (error.statusCode || 401);
    res.status(status).json({ error: publicErrorMessage(error, 'Face verification failed. Please try again or log in with credentials.') });
  }
};
