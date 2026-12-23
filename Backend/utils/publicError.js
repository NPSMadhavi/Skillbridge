const RUNTIME_ERRORS = new Set(['TypeError', 'ReferenceError', 'RangeError', 'SyntaxError', 'URIError', 'AggregateError']);

// Node (ECONNREFUSED, ERR_*), Prisma (P2002) and PostgreSQL (23505, 42P01) error codes.
const SYSTEM_CODE = /^(E[A-Z_]+|ERR_\w+|P\d{4}|[0-9A-Z]{5})$/;

// Messages built around another error's text: addresses, file paths, stack lines, env var names.
const INTERNAL_TEXT = /\n|:\/\/|\b\d{1,3}(\.\d{1,3}){3}\b|\blocalhost\b|\b[A-Za-z]:\\|\/(opt|home|var|usr|tmp|app)\/|\b[A-Z]+(_[A-Z]+)+\b|\bAPI key\b|\b[Pp]risma\b|\bE(CONN|NOTFOUND|TIMEDOUT|NOENT)/;

/**
 * The text of an error that is safe to send to a browser.
 *
 * Services throw plain `new Error('Company not found.')` for problems the user can fix, and those
 * messages should be shown. Database, network and programming errors reach the same catch blocks,
 * and theirs name hosts, tables and file paths, so they are replaced with `fallback`.
 */
export function publicErrorMessage(err, fallback) {
  const message = typeof err?.message === 'string' ? err.message.trim() : '';
  if (!message) return fallback;

  const internal =
    err.isAxiosError ||
    RUNTIME_ERRORS.has(err.name) ||
    String(err.name).startsWith('PrismaClient') ||
    SYSTEM_CODE.test(String(err.code ?? '')) ||
    INTERNAL_TEXT.test(message);

  return internal ? fallback : message;
}
