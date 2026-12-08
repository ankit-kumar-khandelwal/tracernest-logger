/**
 * Zero-Dependency Backblaze B2 S3-Compatible Object Storage Client (Cloudflare Workers)
 *
 * Uses native Web Crypto API (`crypto.subtle`) for AWS Signature Version 4 (SigV4)
 * and a compact RFC 1321 MD5 digest for S3 `DeleteObjects` `Content-MD5` verification.
 * Supports:
 * - Optimistic concurrency (`ETag` / `If-Match`) to prevent lost rollup updates
 * - `ListObjectVersions` (`GET ?versions`) & `DeleteObjects` with `<VersionId>` so
 *   deletions permanently purge B2 object versions and delete markers (no hidden retention)
 * - Request timeouts (`AbortController`) to prevent hung subrequests
 */

import { ErrorCode, OperationalError, StorageBudget, StorageOperation, safeS3Code } from './diagnostics';

export interface ListedObjectEntry {
  key: string;
  size: number;
  lastModified?: string;
  etag?: string;
}

export interface ListObjectsPage {
  objects: ListedObjectEntry[];
  commonPrefixes: string[];
  isTruncated: boolean;
  nextContinuationToken?: string;
}

export interface ObjectVersionEntry {
  key: string;
  versionId: string;
  isLatest: boolean;
  isDeleteMarker: boolean;
  lastModified?: string;
  size?: number;
}

export interface ListObjectVersionsPage {
  versions: ObjectVersionEntry[];
  isTruncated: boolean;
  nextKeyMarker?: string;
  nextVersionIdMarker?: string;
}

export interface ObjectVersionRef {
  key: string;
  versionId?: string;
}

export class PreconditionFailedError extends OperationalError {
  public readonly status = 412;
  constructor(_key?: string, details?: ConstructorParameters<typeof OperationalError>[1]) {
    super('STORAGE_CONFLICT', details);
    this.name = 'PreconditionFailedError';
  }
}

export interface TelemetryObjectStore {
  storageBudget?(): StorageBudget;
  getJson<T>(key: string, options?: { requireObject?: boolean }): Promise<T | null>;
  getJsonWithMeta?<T>(key: string): Promise<{ data: T; etag?: string } | null>;
  putJson(key: string, value: unknown, options?: { ifMatch?: string; ifNoneMatch?: "*" }): Promise<{ etag?: string } | void>;
  deleteObject(key: string): Promise<void>;
  deleteObjects(keys: string[]): Promise<number>;
  deleteObjectVersions?(entries: ObjectVersionRef[]): Promise<number>;
  listObjectsPage(options: {
    prefix: string;
    delimiter?: string;
    continuationToken?: string;
    maxKeys?: number;
  }): Promise<ListObjectsPage>;
  listObjectVersionsPage?(options: {
    prefix: string;
    keyMarker?: string;
    versionIdMarker?: string;
    maxKeys?: number;
  }): Promise<ListObjectVersionsPage>;
}

export interface B2S3Config {
  endpoint: string;
  region: string;
  bucketName: string;
  keyId: string;
  applicationKey: string;
  keyPrefix?: string;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  maxSubrequests?: number;
}

const EMPTY_SHA256_HEX = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const DEFAULT_REQUEST_TIMEOUT_MS = 8000;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

type StorageResult = {
  text: string;
  status: number;
  headers: Headers;
  operation: StorageOperation;
  operationDurationMs: number;
};

function storageError(result: StorageResult, code?: ErrorCode): OperationalError {
  let s3Code = safeS3Code(extractTagValue(result.text, 'Code'));
  if (!s3Code && result.text.startsWith('{')) {
    try {
      s3Code = safeS3Code(JSON.parse(result.text)?.code);
    } catch {
      // The HTTP status still classifies malformed upstream error bodies.
    }
  }
  const details = {
    operation: result.operation, upstreamStatus: result.status, s3Code,
    operationDurationMs: result.operationDurationMs
  };
  const status = result.status;
  if (code) return new OperationalError(code, details);
  if (status === 412 || s3Code === 'ConditionalRequestConflict' || s3Code === 'PreconditionFailed') {
    return new PreconditionFailedError(undefined, details);
  }
  switch (s3Code) {
    case 'InvalidAccessKeyId': case 'InvalidAccessKey': case 'InvalidCredentials': case 'InvalidSecurity':
    case 'InvalidToken': case 'ExpiredToken': case 'TokenRefreshRequired': case 'bad_auth_token': case 'expired_auth_token':
      return new OperationalError('STORAGE_CREDENTIALS', details);
    case 'AuthorizationHeaderMalformed': case 'AuthorizationQueryParametersError': case 'PermanentRedirect':
    case 'TemporaryRedirect': case 'IncorrectEndpoint': case 'IllegalLocationConstraintException': case 'InvalidRegion':
      return new OperationalError('STORAGE_REGION_MISMATCH', details);
    case 'SignatureDoesNotMatch': case 'InvalidSignatureException': case 'RequestTimeTooSkewed': case 'RequestExpired':
      return new OperationalError('STORAGE_SIGNATURE', details);
    case 'AccessDenied': case 'AllAccessDisabled': case 'unauthorized': case 'access_denied':
      return new OperationalError('STORAGE_ACCESS_DENIED', details);
    case 'NoSuchBucket':
      return new OperationalError('STORAGE_BUCKET_NOT_FOUND', details);
    case 'NoSuchKey': case 'NoSuchVersion':
      return new OperationalError('STORAGE_OBJECT_NOT_FOUND', details);
    case 'OperationAborted':
      return new OperationalError('STORAGE_CONFLICT', details);
    case 'SlowDown': case 'Throttling': case 'TooManyRequests': case 'too_many_requests':
      return new OperationalError('STORAGE_THROTTLED', details);
    case 'RequestTimeout': case 'RequestTimeoutException':
      return new OperationalError('STORAGE_TIMEOUT', details);
    case 'MalformedXML':
      return new OperationalError('STORAGE_INVALID_XML', details);
  }
  if (status >= 300 && status < 400) return new OperationalError('STORAGE_REGION_MISMATCH', details);
  if (status === 401) return new OperationalError('STORAGE_CREDENTIALS', details);
  if (status === 403) return new OperationalError('STORAGE_ACCESS_DENIED', details);
  if (status === 404) return new OperationalError('STORAGE_NOT_FOUND', details);
  if (status === 408) return new OperationalError('STORAGE_TIMEOUT', details);
  if (status === 413 || s3Code === 'EntityTooLarge') return new OperationalError('STORAGE_OBJECT_TOO_LARGE', details);
  if (status === 429) return new OperationalError('STORAGE_THROTTLED', details);
  if (status >= 500) return new OperationalError('STORAGE_UPSTREAM', details);
  return new OperationalError('STORAGE_HTTP', details);
}

function successful(result: StorageResult): boolean {
  return result.status >= 200 && result.status < 300;
}

function validateXml(result: StorageResult, expectedRoot: string): void {
  const text = result.text.trim().replace(/^<\?xml\s+[^?]*\?>\s*/, '');
  const tokens = /<\/?([A-Za-z_][\w:.-]*)(?:\s+[\w:.-]+\s*=\s*(?:"[^"<>]*"|'[^'<>]*'))*\s*\/?>/gy;
  const stack: string[] = [];
  let offset = 0;
  let roots = 0;
  const invalid = () => storageError(result, 'STORAGE_INVALID_XML');
  while (offset < text.length) {
    const next = text.indexOf('<', offset);
    const between = text.slice(offset, next < 0 ? undefined : next);
    if ((!stack.length && between.trim()) || (between && /&(?!amp;|lt;|gt;|apos;|quot;|#\d+;|#x[\da-fA-F]+;)/.test(between))) throw invalid();
    if (next < 0) break;
    tokens.lastIndex = next;
    const token = tokens.exec(text);
    if (!token) throw invalid();
    const [mark, name] = token;
    if (mark.startsWith('</')) {
      if (stack.pop() !== name) throw invalid();
    } else {
      if (!stack.length && (++roots !== 1 || name !== expectedRoot)) throw invalid();
      if (!mark.endsWith('/>')) {
        if (stack.length >= 32) throw invalid();
        stack.push(name);
      }
    }
    offset = tokens.lastIndex;
  }
  if (roots !== 1 || stack.length) throw invalid();
}

export function encodeRfc3986(input: string): string {
  return encodeURIComponent(input).replace(
    /[!'()*]/g,
    (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase()
  );
}

export function encodeS3KeyPath(key: string): string {
  return key
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/');
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  if (data.byteLength === 0) return EMPTY_SHA256_HEX;
  const buf = await crypto.subtle.digest('SHA-256', data as BufferSource);
  return toHex(new Uint8Array(buf));
}

async function hmacSha256(key: Uint8Array | ArrayBuffer, message: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return crypto.subtle.sign('HMAC', cryptoKey, textEncoder.encode(message) as BufferSource);
}

async function deriveSigningKey(
  secretKey: string,
  dateStamp: string,
  region: string,
  service: string
): Promise<ArrayBuffer> {
  const kDate = await hmacSha256(textEncoder.encode('AWS4' + secretKey), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

/**
 * Pure RFC 1321 MD5 returning Base64 digest for S3 multi-object Delete (`Content-MD5`).
 */
export function md5Base64(input: Uint8Array): string {
  const len = input.length;
  const paddedLen = (((len + 8) >>> 6) + 1) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(input);
  buf[len] = 0x80;
  const bitLenLow = (len << 3) >>> 0;
  const bitLenHigh = (len >>> 29) >>> 0;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLenLow, true);
  view.setUint32(paddedLen - 4, bitLenHigh, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
  ];
  const K = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391
  ];

  for (let i = 0; i < paddedLen; i += 64) {
    const M = new Uint32Array(16);
    for (let j = 0; j < 16; j++) {
      M[j] = view.getUint32(i + j * 4, true);
    }
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let k = 0; k < 64; k++) {
      let F: number;
      let g: number;
      if (k < 16) {
        F = (B & C) | (~B & D);
        g = k;
      } else if (k < 32) {
        F = (D & B) | (~D & C);
        g = (5 * k + 1) % 16;
      } else if (k < 48) {
        F = B ^ C ^ D;
        g = (3 * k + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * k) % 16;
      }
      const tmp = D;
      D = C;
      C = B;
      const sum = (A + F + K[k] + M[g]) >>> 0;
      const shift = S[k];
      const rot = ((sum << shift) | (sum >>> (32 - shift))) >>> 0;
      B = (B + rot) >>> 0;
      A = tmp;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const digest = new Uint8Array(16);
  const outView = new DataView(digest.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  let binary = '';
  for (let i = 0; i < digest.length; i++) {
    binary += String.fromCharCode(digest[i]);
  }
  return btoa(binary);
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#([0-9]+);/g, (_m, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractTagValue(xmlBlock: string, tagName: string): string | undefined {
  const rx = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`);
  const match = rx.exec(xmlBlock);
  return match ? unescapeXml(match[1].trim()) : undefined;
}

export function parseListObjectsV2Xml(xmlText: string): ListObjectsPage {
  const objects: ListedObjectEntry[] = [];
  const contentsRx = /<Contents>([\s\S]*?)<\/Contents>/g;
  let match: RegExpExecArray | null;
  while ((match = contentsRx.exec(xmlText)) !== null) {
    const block = match[1];
    const key = extractTagValue(block, 'Key');
    if (key) {
      const sizeStr = extractTagValue(block, 'Size');
      const lastModified = extractTagValue(block, 'LastModified');
      const etag = extractTagValue(block, 'ETag');
      objects.push({
        key,
        size: sizeStr ? Number(sizeStr) || 0 : 0,
        ...(lastModified ? { lastModified } : {}),
        ...(etag ? { etag: etag.replace(/^"|"$/g, '') } : {})
      });
    }
  }

  const commonPrefixes: string[] = [];
  const cpRx = /<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g;
  while ((match = cpRx.exec(xmlText)) !== null) {
    const prefix = extractTagValue(match[1], 'Prefix');
    if (prefix) {
      commonPrefixes.push(prefix);
    }
  }

  const isTruncatedRaw = extractTagValue(xmlText, 'IsTruncated');
  const nextContinuationToken = extractTagValue(xmlText, 'NextContinuationToken');

  return {
    objects,
    commonPrefixes,
    isTruncated: isTruncatedRaw === 'true',
    ...(nextContinuationToken ? { nextContinuationToken } : {})
  };
}

export function parseListObjectVersionsXml(xmlText: string): ListObjectVersionsPage {
  const versions: ObjectVersionEntry[] = [];

  const versionRx = /<Version>([\s\S]*?)<\/Version>/g;
  let match: RegExpExecArray | null;
  while ((match = versionRx.exec(xmlText)) !== null) {
    const block = match[1];
    const key = extractTagValue(block, 'Key');
    const versionId = extractTagValue(block, 'VersionId');
    if (key && versionId) {
      const isLatestRaw = extractTagValue(block, 'IsLatest');
      const lastModified = extractTagValue(block, 'LastModified');
      const sizeStr = extractTagValue(block, 'Size');
      versions.push({
        key,
        versionId,
        isLatest: isLatestRaw === 'true',
        isDeleteMarker: false,
        ...(lastModified ? { lastModified } : {}),
        ...(sizeStr ? { size: Number(sizeStr) || 0 } : {})
      });
    }
  }

  const dmRx = /<DeleteMarker>([\s\S]*?)<\/DeleteMarker>/g;
  while ((match = dmRx.exec(xmlText)) !== null) {
    const block = match[1];
    const key = extractTagValue(block, 'Key');
    const versionId = extractTagValue(block, 'VersionId');
    if (key && versionId) {
      const isLatestRaw = extractTagValue(block, 'IsLatest');
      const lastModified = extractTagValue(block, 'LastModified');
      versions.push({
        key,
        versionId,
        isLatest: isLatestRaw === 'true',
        isDeleteMarker: true,
        ...(lastModified ? { lastModified } : {})
      });
    }
  }

  const isTruncatedRaw = extractTagValue(xmlText, 'IsTruncated');
  const nextKeyMarker = extractTagValue(xmlText, 'NextKeyMarker');
  const nextVersionIdMarker = extractTagValue(xmlText, 'NextVersionIdMarker');

  return {
    versions,
    isTruncated: isTruncatedRaw === 'true',
    ...(nextKeyMarker ? { nextKeyMarker } : {}),
    ...(nextVersionIdMarker ? { nextVersionIdMarker } : {})
  };
}

export function parseB2RegionFromEndpoint(endpointUrl: string): string | null {
  try {
    const host = new URL(endpointUrl).hostname.toLowerCase();
    const match = /^s3\.([a-z0-9-]+)\.backblazeb2\.com$/i.exec(host);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function trimSlashes(value: string, trimLeading: boolean, trimTrailing: boolean): string {
  let start = 0;
  let end = value.length;
  if (trimLeading) {
    while (start < end && value.charCodeAt(start) === 47) start++;
  }
  if (trimTrailing) {
    while (end > start && value.charCodeAt(end - 1) === 47) end--;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

export function normalizeKeyPrefix(prefix?: string): string {
  if (!prefix) return '';
  const clean = trimSlashes(prefix.trim(), true, true);
  return clean ? `${clean}/` : '';
}

function normalizeEtag(etagHeader: string | null): string | undefined {
  if (!etagHeader) return undefined;
  const trimmed = etagHeader.trim();
  return trimmed || undefined;
}

export interface SignedRequestParams {
  method: 'GET' | 'PUT' | 'POST' | 'DELETE' | 'HEAD';
  endpoint: string;
  region: string;
  bucketName: string;
  key?: string;
  queryParams?: Array<[string, string]>;
  bodyBytes?: Uint8Array;
  contentType?: string;
  includeContentMd5?: boolean;
  extraHeaders?: Record<string, string>;
  keyId: string;
  applicationKey: string;
  now?: Date;
}

export async function signS3Request(params: SignedRequestParams): Promise<{ url: string; headers: Record<string, string> }> {
  const endpointUrl = new URL(params.endpoint.trim());
  if (endpointUrl.protocol !== 'https:' && endpointUrl.hostname !== '127.0.0.1' && endpointUrl.hostname !== 'localhost') {
    throw new Error('Backblaze B2 S3 endpoint must use HTTPS');
  }

  const basePath = trimSlashes(endpointUrl.pathname, false, true);
  const encodedBucket = encodeRfc3986(params.bucketName);
  const encodedKey = params.key ? '/' + encodeS3KeyPath(params.key) : '';
  const canonicalUri = `${basePath}/${encodedBucket}${encodedKey}` || '/';

  const sortedQuery = (params.queryParams || [])
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as [string, string])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  const canonicalQueryString = sortedQuery.map(([k, v]) => `${k}=${v}`).join('&');

  const now = params.now || new Date();
  const isoCompact = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const amzDate = isoCompact.slice(0, 15) + 'Z';
  const dateStamp = amzDate.slice(0, 8);

  const bodyBytes = params.bodyBytes || new Uint8Array(0);
  const payloadHash = await sha256Hex(bodyBytes);

  const rawHeaders: Record<string, string> = {
    host: endpointUrl.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate
  };
  if (params.contentType) {
    rawHeaders['content-type'] = params.contentType;
  }
  if (params.includeContentMd5) {
    rawHeaders['content-md5'] = md5Base64(bodyBytes);
  }
  if (params.extraHeaders) {
    for (const [k, v] of Object.entries(params.extraHeaders)) {
      if (v) {
        rawHeaders[k.toLowerCase()] = v.trim();
      }
    }
  }

  const signedHeaderNames = Object.keys(rawHeaders).sort();
  const canonicalHeaders = signedHeaderNames.map((h) => `${h}:${rawHeaders[h].trim()}\n`).join('');
  const signedHeadersStr = signedHeaderNames.join(';');

  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeadersStr,
    payloadHash
  ].join('\n');

  const canonicalRequestHash = await sha256Hex(textEncoder.encode(canonicalRequest));
  const credentialScope = `${dateStamp}/${params.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    canonicalRequestHash
  ].join('\n');

  const signingKey = await deriveSigningKey(params.applicationKey, dateStamp, params.region, 's3');
  const signatureBuf = await hmacSha256(signingKey, stringToSign);
  const signatureHex = toHex(new Uint8Array(signatureBuf));

  const requestHeaders: Record<string, string> = {
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${params.keyId}/${credentialScope}, SignedHeaders=${signedHeadersStr}, Signature=${signatureHex}`
  };
  if (params.contentType) {
    requestHeaders['Content-Type'] = params.contentType;
  }
  if (params.includeContentMd5) {
    requestHeaders['Content-MD5'] = rawHeaders['content-md5'];
  }
  if (params.extraHeaders) {
    for (const [k, v] of Object.entries(params.extraHeaders)) {
      if (v) {
        requestHeaders[k] = v.trim();
      }
    }
  }

  const querySuffix = canonicalQueryString ? `?${canonicalQueryString}` : '';
  const url = `${endpointUrl.origin}${canonicalUri}${querySuffix}`;

  return { url, headers: requestHeaders };
}

export class B2S3ObjectStore implements TelemetryObjectStore {
  private readonly endpoint: string;
  private readonly region: string;
  private readonly bucketName: string;
  private readonly keyId: string;
  private readonly applicationKey: string;
  private readonly keyPrefix: string;
  private readonly requestTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly requestLimit: number;
  private remainingRequests: number;

  constructor(config: B2S3Config) {
    this.maxResponseBytes = config.maxResponseBytes ?? 1048576;
    this.requestLimit = config.maxSubrequests ?? 40;
    this.remainingRequests = this.requestLimit;
    this.endpoint = trimSlashes(config.endpoint.trim(), false, true);
    this.region = (config.region || parseB2RegionFromEndpoint(this.endpoint) || 'us-west-004').trim();
    this.bucketName = config.bucketName.trim();
    this.keyId = config.keyId.trim();
    this.applicationKey = config.applicationKey.trim();
    this.keyPrefix = normalizeKeyPrefix(config.keyPrefix);
    this.requestTimeoutMs =
      typeof config.requestTimeoutMs === 'number' && config.requestTimeoutMs > 0
        ? config.requestTimeoutMs
        : DEFAULT_REQUEST_TIMEOUT_MS;

    const fields = [
      ['B2_S3_ENDPOINT', this.endpoint], ['B2_BUCKET_NAME', this.bucketName],
      ['B2_KEY_ID', this.keyId], ['B2_APPLICATION_KEY', this.applicationKey]
    ] as const;
    for (const [binding, value] of fields) {
      if (!value) throw new OperationalError('CONFIG_MISSING', { binding, operation: 'initialize_storage' });
    }
    let endpoint: URL;
    try {
      endpoint = new URL(this.endpoint);
    } catch {
      throw new OperationalError('CONFIG_INVALID', { binding: 'B2_S3_ENDPOINT', operation: 'initialize_storage' });
    }
    const endpointRegion = parseB2RegionFromEndpoint(this.endpoint);
    const local = endpoint.hostname === 'localhost' || endpoint.hostname === '127.0.0.1';
    if ((endpoint.protocol !== 'https:' && !(local && endpoint.protocol === 'http:')) ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      (endpoint.hostname.endsWith('.backblazeb2.com') && (!endpointRegion || endpoint.pathname !== '/' || endpoint.port))) {
      throw new OperationalError('CONFIG_INVALID', { binding: 'B2_S3_ENDPOINT', operation: 'initialize_storage' });
    }
    if (!/^[a-z0-9-]+$/.test(this.region)) {
      throw new OperationalError('CONFIG_INVALID', { binding: 'B2_REGION', operation: 'initialize_storage' });
    }
    if (endpointRegion && this.region !== endpointRegion) {
      throw new OperationalError('CONFIG_REGION_MISMATCH', { binding: 'B2_REGION', operation: 'initialize_storage' });
    }
    if (/[\u0000-\u001f\u007f]/.test(config.keyPrefix ?? '') || /(?:^|\/)\.{1,2}(?:\/|$)/.test(this.keyPrefix)) {
      throw new OperationalError('CONFIG_INVALID', { binding: 'B2_KEY_PREFIX', operation: 'initialize_storage' });
    }
    for (const [binding, value] of fields.slice(1)) {
      if (/\s|[\u0000-\u001f\u007f]/.test(value) ||
        (binding === 'B2_BUCKET_NAME' && !/^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/.test(value))) {
        throw new OperationalError('CONFIG_INVALID', { binding, operation: 'initialize_storage' });
      }
    }
    for (const [binding, value] of [
      ['TELEMETRY_STORAGE_TIMEOUT_MS', config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS],
      ['TELEMETRY_MAX_STORAGE_RESPONSE_BYTES', this.maxResponseBytes],
      ['TELEMETRY_COMPACT_MAX_SUBREQUESTS', this.requestLimit]
    ] as const) {
      if (!Number.isSafeInteger(value) || value <= 0 || (binding === 'TELEMETRY_STORAGE_TIMEOUT_MS' && value > 2147483647)) {
        throw new OperationalError('CONFIG_INVALID', { binding, operation: 'initialize_storage' });
      }
    }
  }

  storageBudget(): StorageBudget {
    return { limit: this.requestLimit, used: this.requestLimit - this.remainingRequests, remaining: this.remainingRequests };
  }

  private fullKey(key: string): string {
    const clean = trimSlashes(key, true, false);
    return this.keyPrefix ? `${this.keyPrefix}${clean}` : clean;
  }

  private stripPrefix(fullKey: string): string {
    if (this.keyPrefix && fullKey.startsWith(this.keyPrefix)) {
      return fullKey.slice(this.keyPrefix.length);
    }
    return fullKey;
  }

  private async request(
    operation: StorageOperation,
    params: Omit<SignedRequestParams, 'endpoint' | 'region' | 'bucketName' | 'keyId' | 'applicationKey'>
  ): Promise<StorageResult> {
    const started = Date.now();
    if (this.remainingRequests <= 0) {
      throw new OperationalError('STORAGE_BUDGET_EXHAUSTED', { operation, requiredSubrequests: 1, operationDurationMs: 0 });
    }
    let signed: Awaited<ReturnType<typeof signS3Request>>;
    try {
      signed = await signS3Request({
        ...params, endpoint: this.endpoint, region: this.region, bucketName: this.bucketName,
        keyId: this.keyId, applicationKey: this.applicationKey
      });
    } catch {
      throw new OperationalError('STORAGE_SIGNING', { operation, operationDurationMs: Date.now() - started });
    }
    // A concurrent signer may have consumed the last slot while Web Crypto yielded.
    if (this.remainingRequests <= 0) {
      throw new OperationalError('STORAGE_BUDGET_EXHAUSTED', {
        operation, requiredSubrequests: 1, operationDurationMs: Date.now() - started
      });
    }
    this.remainingRequests--;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    let upstreamStatus: number | undefined;
    try {
      const res = await fetch(signed.url, {
        method: params.method, headers: signed.headers, body: params.bodyBytes as BodyInit | undefined,
        signal: controller.signal, redirect: 'manual'
      });
      upstreamStatus = res.status;
      const reader = res.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (reader) {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > this.maxResponseBytes) {
              controller.abort();
              throw new OperationalError('STORAGE_RESPONSE_TOO_LARGE', {
                operation, upstreamStatus, operationDurationMs: Date.now() - started
              });
            }
            chunks.push(value);
          }
        } finally { reader.releaseLock(); }
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return { text: textDecoder.decode(bytes), status: res.status, headers: res.headers, operation, operationDurationMs: Date.now() - started };
    } catch (error) {
      if (error instanceof OperationalError) throw error;
      const platformBudget = error instanceof Error && /^Too many subrequests\.?$/.test(error.message);
      throw new OperationalError(platformBudget ? 'STORAGE_BUDGET_EXHAUSTED'
        : controller.signal.aborted ? 'STORAGE_TIMEOUT' : 'STORAGE_NETWORK', {
        operation, upstreamStatus, operationDurationMs: Date.now() - started
      });
    } finally {
      clearTimeout(timer);
    }
  }

  public async getJson<T>(key: string, options?: { requireObject?: boolean }): Promise<T | null> {
    const res = await this.getJsonWithMeta<T>(key, options);
    return res ? res.data : null;
  }

  public async getJsonWithMeta<T>(key: string, options?: { requireObject?: boolean }): Promise<{ data: T; etag?: string } | null> {
    const result = await this.request('get_object', {
      method: 'GET',
      key: this.fullKey(key)
    });
    if (!successful(result)) {
      const error = storageError(result);
      if (error.code === 'STORAGE_OBJECT_NOT_FOUND' && !options?.requireObject) return null;
      throw error;
    }
    const etag = normalizeEtag(result.headers.get('etag'));
    try {
      const data = JSON.parse(result.text) as T;
      if (data === null) throw new Error();
      return { data, ...(etag ? { etag } : {}) };
    } catch {
      throw storageError(result, 'STORAGE_INVALID_JSON');
    }
  }

  public async putJson(
    key: string,
    value: unknown,
    options?: { ifMatch?: string; ifNoneMatch?: "*" }
  ): Promise<{ etag?: string }> {
    let bodyBytes: Uint8Array;
    try {
      const serialized = JSON.stringify(value);
      if (serialized === undefined) throw new Error();
      bodyBytes = textEncoder.encode(serialized);
    } catch {
      throw new OperationalError('STORAGE_SERIALIZATION', { operation: 'put_object' });
    }
    const extraHeaders: Record<string, string> = {};
    if (bodyBytes.byteLength > this.maxResponseBytes) throw new OperationalError('STORAGE_OBJECT_TOO_LARGE', { operation: 'put_object' });
    if (options?.ifMatch && options?.ifNoneMatch) throw new OperationalError('STORAGE_INVALID_CONDITION', { operation: 'put_object' });
    if (options?.ifNoneMatch) extraHeaders['if-none-match'] = options.ifNoneMatch;
    if (options?.ifMatch) {
      extraHeaders['if-match'] = options.ifMatch;
    }

    const result = await this.request('put_object', {
      method: 'PUT',
      key: this.fullKey(key),
      bodyBytes,
      contentType: 'application/json; charset=utf-8',
      ...(Object.keys(extraHeaders).length > 0 ? { extraHeaders } : {})
    });
    if (!successful(result)) throw storageError(result);
    const etag = normalizeEtag(result.headers.get('etag'));
    return etag ? { etag } : {};
  }

  public async deleteObject(key: string): Promise<void> {
    const result = await this.request('delete_object', { method: 'DELETE', key: this.fullKey(key) });
    if (successful(result)) return;
    const error = storageError(result);
    if (error.code !== 'STORAGE_OBJECT_NOT_FOUND') throw error;
  }

  public async deleteObjects(keys: string[]): Promise<number> {
    const uniqueFullKeys = Array.from(new Set(keys.filter(Boolean)));
    return this.deleteObjectVersions(uniqueFullKeys.map((key) => ({ key })));
  }

  public async deleteObjectVersions(entries: ObjectVersionRef[]): Promise<number> {
    const dedupedMap = new Map<string, { fullKey: string; versionId?: string }>();
    for (const entry of entries) {
      if (!entry.key) continue;
      const fullKey = this.fullKey(entry.key);
      const vid = entry.versionId?.trim();
      const composite = vid ? `${fullKey}\0${vid}` : fullKey;
      if (!dedupedMap.has(composite)) {
        dedupedMap.set(composite, { fullKey, ...(vid ? { versionId: vid } : {}) });
      }
    }

    const items = Array.from(dedupedMap.values());
    if (items.length === 0) return 0;

    if (items.length === 1 && !items[0].versionId) {
      await this.deleteObject(this.stripPrefix(items[0].fullKey));
      return 1;
    }

    let deletedTotal = 0;
    for (let i = 0; i < items.length; i += 1000) {
      const batch = items.slice(i, i + 1000);
      const xmlBody = `<Delete><Quiet>true</Quiet>${batch
        .map((item) =>
          item.versionId
            ? `<Object><Key>${escapeXml(item.fullKey)}</Key><VersionId>${escapeXml(item.versionId)}</VersionId></Object>`
            : `<Object><Key>${escapeXml(item.fullKey)}</Key></Object>`
        )
        .join('')}</Delete>`;
      const bodyBytes = textEncoder.encode(xmlBody);

      if (bodyBytes.byteLength > this.maxResponseBytes) {
        throw new OperationalError('STORAGE_OBJECT_TOO_LARGE', { operation: 'delete_objects' });
      }
      const result = await this.request('delete_objects', {
        method: 'POST',
        queryParams: [['delete', '']],
        bodyBytes,
        contentType: 'application/xml',
        includeContentMd5: true
      });
      if (!successful(result)) throw storageError(result);
      if (result.status !== 204) {
        validateXml(result, 'DeleteResult');
        if (/<Error\b[^>]*>/.test(result.text)) {
          const error = storageError(result);
          throw error.code === 'STORAGE_HTTP' ? storageError(result, 'STORAGE_PARTIAL_DELETE') : error;
        }
      }
      deletedTotal += batch.length;
    }

    return deletedTotal;
  }

  public async listObjectsPage(options: {
    prefix: string;
    delimiter?: string;
    continuationToken?: string;
    maxKeys?: number;
  }): Promise<ListObjectsPage> {
    const queryParams: Array<[string, string]> = [
      ['list-type', '2'],
      ['prefix', this.fullKey(options.prefix)]
    ];
    if (options.delimiter) {
      queryParams.push(['delimiter', options.delimiter]);
    }
    if (options.continuationToken) {
      queryParams.push(['continuation-token', options.continuationToken]);
    }
    if (typeof options.maxKeys === 'number' && options.maxKeys > 0) {
      queryParams.push(['max-keys', String(Math.min(1000, Math.floor(options.maxKeys)))]);
    }

    const result = await this.request('list_objects_v2', { method: 'GET', queryParams });
    if (!successful(result)) throw storageError(result);
    validateXml(result, 'ListBucketResult');
    const parsed = parseListObjectsV2Xml(result.text);
    const truncated = extractTagValue(result.text, 'IsTruncated');
    if ((truncated !== 'true' && truncated !== 'false') ||
      (parsed.isTruncated && (!parsed.nextContinuationToken || parsed.nextContinuationToken === options.continuationToken)) ||
      parsed.objects.length !== (result.text.match(/<Contents>/g)?.length ?? 0) ||
      parsed.commonPrefixes.length !== (result.text.match(/<CommonPrefixes>/g)?.length ?? 0)) {
      throw storageError(result, 'STORAGE_INVALID_XML');
    }
    return {
      objects: parsed.objects.map((o) => ({ ...o, key: this.stripPrefix(o.key) })),
      commonPrefixes: parsed.commonPrefixes.map((p) => this.stripPrefix(p)),
      isTruncated: parsed.isTruncated,
      ...(parsed.nextContinuationToken ? { nextContinuationToken: parsed.nextContinuationToken } : {})
    };
  }

  public async listObjectVersionsPage(options: {
    prefix: string;
    keyMarker?: string;
    versionIdMarker?: string;
    maxKeys?: number;
  }): Promise<ListObjectVersionsPage> {
    const queryParams: Array<[string, string]> = [
      ['versions', ''],
      ['prefix', this.fullKey(options.prefix)]
    ];
    if (options.keyMarker) {
      queryParams.push(['key-marker', this.fullKey(options.keyMarker)]);
    }
    if (options.versionIdMarker) {
      queryParams.push(['version-id-marker', options.versionIdMarker]);
    }
    if (typeof options.maxKeys === 'number' && options.maxKeys > 0) {
      queryParams.push(['max-keys', String(Math.min(1000, Math.floor(options.maxKeys)))]);
    }

    const result = await this.request('list_object_versions', { method: 'GET', queryParams });
    if (!successful(result)) throw storageError(result);
    validateXml(result, 'ListVersionsResult');
    const parsed = parseListObjectVersionsXml(result.text);
    const truncated = extractTagValue(result.text, 'IsTruncated');
    if ((truncated !== 'true' && truncated !== 'false') ||
      (parsed.isTruncated && (!parsed.nextKeyMarker ||
        (parsed.nextKeyMarker === (options.keyMarker && this.fullKey(options.keyMarker)) &&
          parsed.nextVersionIdMarker === options.versionIdMarker))) ||
      parsed.versions.length !== (result.text.match(/<(?:Version|DeleteMarker)>/g)?.length ?? 0)) {
      throw storageError(result, 'STORAGE_INVALID_XML');
    }
    return {
      versions: parsed.versions.map((v) => ({ ...v, key: this.stripPrefix(v.key) })),
      isTruncated: parsed.isTruncated,
      ...(parsed.nextKeyMarker ? { nextKeyMarker: this.stripPrefix(parsed.nextKeyMarker) } : {}),
      ...(parsed.nextVersionIdMarker ? { nextVersionIdMarker: parsed.nextVersionIdMarker } : {})
    };
  }
}
