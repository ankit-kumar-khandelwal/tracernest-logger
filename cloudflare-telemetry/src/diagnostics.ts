export const operationalErrors = {
  CONFIG_MISSING: ['A required binding is missing.', false],
  CONFIG_INVALID: ['A binding has an invalid format or value.', false],
  CONFIG_REGION_MISMATCH: ['The configured region disagrees with the Backblaze endpoint.', false],
  STORAGE_CREDENTIALS: ['Storage rejected the application key or authentication token.', false],
  STORAGE_REGION_MISMATCH: ['Storage rejected the endpoint or signing region.', false],
  STORAGE_SIGNATURE: ['Storage rejected the request signature or signing time.', false],
  STORAGE_SIGNING: ['The Worker could not sign the storage request.', false],
  STORAGE_ACCESS_DENIED: ['Storage denied the requested operation. Check key capabilities and scope.', false],
  STORAGE_BUCKET_NOT_FOUND: ['The configured bucket was not found.', false],
  STORAGE_OBJECT_NOT_FOUND: ['The requested storage object no longer exists.', true],
  STORAGE_NOT_FOUND: ['Storage returned an ambiguous not-found response.', false],
  STORAGE_NETWORK: ['The storage request or response stream failed.', true],
  STORAGE_TIMEOUT: ['The storage request exceeded its timeout.', true],
  STORAGE_INVALID_JSON: ['Storage returned invalid or unexpected JSON.', false],
  STORAGE_INVALID_XML: ['Storage returned invalid or unexpected XML.', false],
  STORAGE_CONFLICT: ['A conditional storage update conflicted with another write.', true],
  STORAGE_RESPONSE_TOO_LARGE: ['The storage response exceeded the configured byte limit.', false],
  STORAGE_OBJECT_TOO_LARGE: ['The storage write exceeded the configured byte limit.', false],
  STORAGE_SERIALIZATION: ['The storage object could not be serialized.', false],
  STORAGE_MISSING_ETAG: ['A conditional write requires an ETag from storage.', false],
  STORAGE_INVALID_CONDITION: ['The storage write specified incompatible conditions.', false],
  STORAGE_BUDGET_EXHAUSTED: ['The operation requires more storage subrequests than remain in this invocation.', true],
  STORAGE_THROTTLED: ['Storage throttled the request.', true],
  STORAGE_UPSTREAM: ['Storage returned a temporary upstream failure.', true],
  STORAGE_HTTP: ['Storage rejected the request.', false],
  STORAGE_PARTIAL_DELETE: ['Storage reported failures in a batch delete.', true],
  CACHE_READ_FAILED: ['The statistics cache could not be read or validated.', true],
  CACHE_WRITE_FAILED: ['The statistics cache could not be persisted or invalidated.', true],
  DIRTY_LIST_FAILED: ['The dirty-date listing failed.', true],
  READINESS_LIST_FAILED: ['The read-only storage readiness listing failed.', true],
  ROLLUP_READ_FAILED: ['Monthly rollups could not be listed or read.', true],
  STATS_AGGREGATION_FAILED: ['Stored rollups could not be aggregated.', false],
  COMPACTION_FAILED: ['Compaction could not complete its current stage.', true],
  RETENTION_FAILED: ['Retention could not complete its current stage.', true],
  SCHEDULED_FAILED: ['Scheduled execution could not complete.', true],
  EDGE_RATE_LIMIT_FAILED: ['The rate-limit binding failed; the isolate guard remains active.', true],
  EDGE_NONCE_CACHE_FAILED: ['The edge nonce cache failed; the other replay guards remain active.', true],
  QUOTA_CHECK_FAILED: ['The optional storage-backed registration quota check failed.', true],
  REQUEST_BODY_READ_FAILED: ['The request body stream failed.', false],
  WORKER_OPERATION_FAILED: ['The Worker could not complete the operation.', true]
} as const;

export type ErrorCode = keyof typeof operationalErrors;
export type StorageOperation = 'get_object' | 'put_object' | 'delete_object' | 'delete_objects' | 'list_objects_v2' | 'list_object_versions';
export type Operation = StorageOperation | 'initialize_storage' | 'verify_admin' | 'rate_limit' | 'read_body' |
  'nonce_cache' | 'registration_quota' | 'calculate_statistics' | 'execute' | 'check_budget';
export type BindingName = 'B2_S3_ENDPOINT' | 'B2_REGION' | 'B2_BUCKET_NAME' | 'B2_KEY_ID' |
  'B2_APPLICATION_KEY' | 'B2_KEY_PREFIX' | 'TELEMETRY_ADMIN_TOKEN' | 'TELEMETRY_RATE_LIMIT_SECRET' |
  'TELEMETRY_STORAGE_TIMEOUT_MS' | 'TELEMETRY_MAX_STORAGE_RESPONSE_BYTES' | 'TELEMETRY_COMPACT_MAX_SUBREQUESTS';
export type Invocation = 'health' | 'root' | 'favicon' | 'ingestion' | 'installation_delete' | 'stats' |
  'admin_compact' | 'admin_prune' | 'readiness' | 'unknown' | 'scheduled_compaction' | 'scheduled_retention';
export type Stage = 'routing' | 'authentication' | 'rate_limit' | 'validation' | 'replay_protection' |
  'storage_initialization' | 'ingestion' | 'installation_delete' | 'dirty_date_listing' | 'cache_retrieval' |
  'compaction' | 'monthly_rollup_retrieval' | 'statistics_calculation' | 'cache_persistence' |
  'retention' | 'scheduled_execution' | 'readiness';
export type Step = 'lock_read' | 'lock_acquire' | 'lock_release' | 'tombstone_cleanup' | 'checkpoint_read' |
  'dirty_list' | 'pending_list' | 'legacy_list' | 'activity_read' | 'daily_rollup_update' |
  'monthly_rollup_update' | 'pending_delete' | 'checkpoint_write' | 'dirty_delete' | 'checkpoint_delete' |
  'cache_invalidate' | 'monthly_list' | 'monthly_read' | 'expired_activity' | 'expired_installations' | 'expired_rollups';

const safeS3Codes = [
  'AccessDenied', 'AllAccessDisabled', 'InvalidAccessKeyId', 'InvalidToken', 'ExpiredToken', 'TokenRefreshRequired',
  'InvalidSecurity', 'InvalidAccessKey', 'InvalidCredentials', 'InvalidAuthorization',
  'AuthorizationHeaderMalformed', 'AuthorizationQueryParametersError', 'PermanentRedirect', 'TemporaryRedirect',
  'IncorrectEndpoint', 'IllegalLocationConstraintException', 'InvalidRegion', 'InvalidBucketName',
  'SignatureDoesNotMatch', 'InvalidSignatureException', 'RequestTimeTooSkewed', 'RequestExpired',
  'NoSuchBucket', 'NoSuchKey', 'NoSuchVersion', 'NotFound', 'PreconditionFailed', 'ConditionalRequestConflict',
  'OperationAborted', 'SlowDown', 'Throttling', 'TooManyRequests', 'ServiceUnavailable', 'InternalError',
  'RequestTimeout', 'RequestTimeoutException', 'MalformedXML', 'InvalidRequest', 'MethodNotAllowed',
  'EntityTooLarge', 'BadDigest', 'NotImplemented', 'UnsupportedHeader', 'bad_auth_token', 'expired_auth_token',
  'unauthorized', 'access_denied', 'not_found', 'internal_error', 'service_unavailable', 'too_many_requests'
] as const;
type S3Code = typeof safeS3Codes[number];
const allowedS3Codes = new Set<string>(safeS3Codes);
export const safeS3Code = (value: unknown): S3Code | undefined =>
  typeof value === 'string' && allowedS3Codes.has(value) ? value as S3Code : undefined;

export interface StorageBudget {
  limit: number;
  used: number;
  remaining: number;
}

interface ErrorDetails {
  operation?: Operation;
  upstreamStatus?: number;
  s3Code?: S3Code;
  operationDurationMs?: number;
  binding?: BindingName;
  requiredSubrequests?: number;
  retryable?: boolean;
}

export class OperationalError extends Error {
  constructor(readonly code: ErrorCode, readonly details: Readonly<ErrorDetails> = {}) {
    super(operationalErrors[code][0]);
    this.name = 'OperationalError';
  }

  get retryable(): boolean {
    return this.details.retryable ?? operationalErrors[this.code][1];
  }
}

type LogLevel = 'error' | 'warn' | 'info' | 'debug';
const levels: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };
const elapsed = (since: number) => Math.max(0, Date.now() - since);

export class Diagnostics {
  readonly requestId = crypto.randomUUID();
  private readonly startedAt = Date.now();
  private readonly level: LogLevel;
  private stage: Stage = 'routing';
  private step?: Step;
  private stageStartedAt = this.startedAt;
  private fallback: ErrorCode = 'WORKER_OPERATION_FAILED';
  private operation: Operation = 'execute';
  private budget?: () => StorageBudget | undefined;
  private reported?: Set<string>;
  private failed = false;
  private rollups?: number;
  private compactionUsed?: number;
  invocation: Invocation = 'unknown';

  constructor(rawLevel?: string) {
    const level = rawLevel?.trim().toLowerCase();
    this.level = level && Object.hasOwn(levels, level) ? level as LogLevel : 'warn';
  }

  trackBudget(reader?: () => StorageBudget | undefined): void {
    this.budget = reader;
  }

  begin(stage: Stage, fallback: ErrorCode, operation: Operation = 'execute'): void {
    if (this.level === 'debug') this.emit('debug', 'stage_completed', {});
    this.stage = stage;
    this.step = undefined;
    this.fallback = fallback;
    this.operation = operation;
    this.stageStartedAt = Date.now();
  }

  at(step: Step): void {
    this.step = step;
  }

  recordRollups(count: number): void {
    this.rollups = count;
  }

  recordCompaction(used: number | undefined): void {
    this.compactionUsed = used;
  }

  failure(error: unknown, httpStatus?: number): void {
    this.failed = true;
    this.logError('error', error, this.fallback, this.operation, undefined, httpStatus);
  }

  recovered(error: unknown, fallback: ErrorCode, operation: Operation, step?: Step): void {
    if (levels[this.level] < levels.warn) return;
    const code = error instanceof OperationalError ? error.code : fallback;
    const key = `${this.stage}:${step ?? this.step ?? ''}:${code}:${operation}`;
    this.reported ??= new Set();
    if (this.reported.has(key)) return;
    this.reported.add(key);
    this.logError('warn', error, fallback, operation, step);
  }

  finished(httpStatus?: number): void {
    if (!this.failed && levels[this.level] >= levels.info) this.emit('info', 'invocation_completed', { httpStatus });
  }

  private logError(
    level: 'error' | 'warn', error: unknown, fallback: ErrorCode, operation: Operation, step?: Step, httpStatus?: number
  ): void {
    const typed = error instanceof OperationalError ? error : undefined;
    const code = typed?.code ?? fallback;
    const [message, defaultRetryability] = operationalErrors[code];
    const details = typed?.details;
    this.emit(level, level === 'error' ? 'invocation_failed' : 'operation_recovered', {
      code, message, operation: details?.operation ?? operation,
      upstreamStatus: details?.upstreamStatus, s3Code: safeS3Code(details?.s3Code),
      operationDurationMs: details?.operationDurationMs ?? elapsed(this.stageStartedAt),
      binding: details?.binding, requiredSubrequests: details?.requiredSubrequests,
      retryable: typed?.retryable ?? defaultRetryability, httpStatus
    }, step);
  }

  private emit(
    level: LogLevel,
    event: 'invocation_failed' | 'operation_recovered' | 'invocation_completed' | 'stage_completed',
    fields: ErrorDetails & { code?: ErrorCode; message?: string; httpStatus?: number },
    step?: Step
  ): void {
    const budget = this.budget?.();
    // Every field is constructed here. Never pass error objects, requests, URLs or upstream text to console.
    const entry = JSON.stringify({
      service: 'tracernest-telemetry', level, event, requestId: this.requestId, invocation: this.invocation,
      stage: this.stage, step: step ?? this.step, durationMs: elapsed(this.startedAt),
      stageDurationMs: elapsed(this.stageStartedAt), operation: fields.operation ?? this.operation,
      code: fields.code, message: fields.message, retryable: fields.retryable,
      upstreamStatus: fields.upstreamStatus, s3Code: fields.s3Code,
      operationDurationMs: fields.operationDurationMs, binding: fields.binding, httpStatus: fields.httpStatus,
      storageSubrequestsUsed: budget?.used, storageSubrequestsLimit: budget?.limit,
      storageSubrequestsRemaining: budget?.remaining, requiredSubrequests: fields.requiredSubrequests,
      monthlyRollups: this.rollups, compactionSubrequestsUsed: this.compactionUsed
    });
    if (level === 'error') console.error(entry);
    else if (level === 'warn') console.warn(entry);
    else if (level === 'info') console.info(entry);
    else console.debug(entry);
  }
}
