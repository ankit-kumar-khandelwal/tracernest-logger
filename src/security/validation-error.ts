export type PublicErrorCode =
  | 'USERNAME_TOO_SHORT'
  | 'PASSWORD_TOO_SHORT'
  | 'NEW_PASSWORD_TOO_SHORT'
  | 'TEMP_PASSWORD_TOO_SHORT'
  | 'USER_ALREADY_EXISTS'
  | 'LAST_ADMIN_PROTECTED'
  | 'SELF_DEACTIVATION_FORBIDDEN'
  | 'UNSAFE_TTL_PATTERN';

export const PUBLIC_ERROR_MESSAGES: Record<PublicErrorCode, string> = {
  USERNAME_TOO_SHORT: 'Username must be at least 3 characters',
  PASSWORD_TOO_SHORT: 'Password must be at least 6 characters',
  NEW_PASSWORD_TOO_SHORT: 'New password must be at least 6 characters',
  TEMP_PASSWORD_TOO_SHORT: 'Temporary password must be at least 6 characters',
  USER_ALREADY_EXISTS: 'User already exists',
  LAST_ADMIN_PROTECTED: 'Cannot delete the only remaining admin account',
  SELF_DEACTIVATION_FORBIDDEN: 'Cannot deactivate your own account',
  UNSAFE_TTL_PATTERN: 'Unsafe TTL pattern: potentially catastrophic backtracking construct or pattern exceeds 128 characters'
};

/**
 * Typed domain validation error mapped exclusively via static PUBLIC_ERROR_MESSAGES
 * so unexpected exception details or stack traces never propagate into HTTP responses.
 */
export class ClientValidationError extends Error {
  public readonly code: PublicErrorCode;

  constructor(code: PublicErrorCode) {
    super(PUBLIC_ERROR_MESSAGES[code]);
    this.name = 'ClientValidationError';
    this.code = code;
  }
}

export function getSafePublicErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ClientValidationError) {
    return PUBLIC_ERROR_MESSAGES[err.code] ?? fallback;
  }
  return fallback;
}
