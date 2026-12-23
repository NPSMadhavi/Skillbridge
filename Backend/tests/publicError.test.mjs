import test from 'node:test';
import assert from 'node:assert/strict';
import { publicErrorMessage } from '../utils/publicError.js';

const FALLBACK = 'Failed to save.';
const withProps = (message, props) => Object.assign(new Error(message), props);

test('messages written for the user are shown', () => {
  for (const message of [
    'Company not found.',
    'NRIC/FIN number must be exactly 9 characters starting with S, T, F, G, or M (e.g. S1234567A).',
    'No face detected in the photo. Please center your face in good lighting and try again.',
    'first_last@example.com is already registered.',
    'Protected Tenant: The default company organization cannot be deleted.',
  ]) {
    assert.equal(publicErrorMessage(new Error(message), FALLBACK), message);
  }
});

test('database, network and programming errors are replaced', () => {
  const internal = [
    withProps('Unique constraint failed on the fields: (`email`)', { name: 'PrismaClientKnownRequestError', code: 'P2002' }),
    withProps('relation "Course" does not exist', { code: '42P01' }),
    withProps('connect ECONNREFUSED 10.0.0.5:5432', { code: 'ECONNREFUSED' }),
    withProps('Request failed with status code 500', { isAxiosError: true }),
    new TypeError("Cannot read properties of undefined (reading 'id')"),
  ];
  for (const err of internal) assert.equal(publicErrorMessage(err, FALLBACK), FALLBACK, err.message);
});

test('internal details wrapped in a plain Error are replaced', () => {
  for (const message of [
    'Master database unavailable: \nInvalid `prisma.company.findUnique()` invocation',
    '[TenantService] Error: MASTER_DATABASE_URL must be defined in environment.',
    'Could not reach http://gateway.internal/v1/chat',
    'Cannot open /opt/ai-platform/models/face.bin',
    'Cannot open C:\\apps\\skillbridge\\.env',
  ]) {
    assert.equal(publicErrorMessage(new Error(message), FALLBACK), FALLBACK, message);
  }
});

test('a missing error or message uses the fallback', () => {
  assert.equal(publicErrorMessage(undefined, FALLBACK), FALLBACK);
  assert.equal(publicErrorMessage(new Error(''), FALLBACK), FALLBACK);
});
