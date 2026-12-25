/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- This module is the webview I/O decoder and must inspect untrusted message representations. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Webview assertions occur only after bounded structural validation. */
import { Buffer } from 'buffer';
import { asRecord } from '../../shared/type-utils';
import type { UnknownRecord } from '../../shared/type-utils';
import {
  MAX_NATIVE_PDF_TOTAL_BYTES,
  MAX_NATIVE_PDF_FILENAME_LENGTH,
  NATIVE_PDF_MIME,
  getPdfDataUrlSize,
} from '../../shared/native-pdf';
import { isSafeRecordKey } from './validation-utils';

const MAX_API_BODY_DEPTH = 25;
const MAX_API_BODY_NODES = 20_000;
const MAX_API_BODY_STRING_BYTES = 40 * 1024 * 1024;
export const MAX_API_BODY_SINGLE_STRING_BYTES = 8 * 1024 * 1024;
const MAX_API_BODY_ARRAY_LENGTH = 5_000;
const MAX_API_BODY_OBJECT_KEYS = 2_000;
const MAX_API_BODY_KEY_BYTES = 512;

export const INVALID_JSON_VALUE = Symbol('invalid-json-value');

type SanitizedJsonValue =
  | null
  | boolean
  | number
  | string
  | SanitizedJsonValue[]
  | { [key: string]: SanitizedJsonValue };

export interface StructuralBudget {
  nodes: number;
  stringBytes: number;
}

export function sanitizeApiRequestBody(
  value: unknown
): SanitizedJsonValue | typeof INVALID_JSON_VALUE {
  try {
    return sanitizeJsonValue(value, { nodes: 0, stringBytes: 0 }, 0, new WeakSet<object>());
  } catch {
    return INVALID_JSON_VALUE;
  }
}

export function sanitizePromptBodyWithNativePdfs(
  value: unknown
): SanitizedJsonValue | typeof INVALID_JSON_VALUE {
  return sanitizeBodyWithNativePdfs(value, {
    list: 'parts',
    isPdf: (record) => record.type === 'file' && record.mime === NATIVE_PDF_MIME,
    keys: ['type', 'mime', 'filename', 'url'],
    name: 'filename',
  });
}

/** Side-question PDFs get the same 20 MiB bound as prompts instead of the generic string limit. */
export function sanitizeSideQuestionBodyWithNativePdfs(
  value: unknown
): SanitizedJsonValue | typeof INVALID_JSON_VALUE {
  return sanitizeBodyWithNativePdfs(value, {
    list: 'attachments',
    isPdf: (record) =>
      record.type === 'inline' &&
      typeof record.url === 'string' &&
      record.url.startsWith(`data:${NATIVE_PDF_MIME};`),
    keys: ['type', 'name', 'url'],
    name: 'name',
  });
}

/** Validates PDF data URLs in one list, then applies the generic limits to everything else. */
function sanitizeBodyWithNativePdfs(
  value: unknown,
  options: {
    list: string;
    isPdf: (record: UnknownRecord) => boolean;
    keys: string[];
    name: string;
  }
): SanitizedJsonValue | typeof INVALID_JSON_VALUE {
  const body = asRecord(value);
  const list = body?.[options.list];
  if (!body || !Array.isArray(list)) return sanitizeApiRequestBody(value);
  let totalPdfBytes = 0;
  const pdfUrls = new Map<number, string>();
  const entries = list.map((entry, index) => {
    const record = asRecord(entry);
    if (!record || !options.isPdf(record)) return entry;
    const name = record[options.name];
    if (
      Object.keys(record).some((key) => !options.keys.includes(key)) ||
      typeof name !== 'string' ||
      name.length === 0 ||
      name.length > MAX_NATIVE_PDF_FILENAME_LENGTH ||
      typeof record.url !== 'string'
    ) {
      return INVALID_JSON_VALUE;
    }
    const size = getPdfDataUrlSize(record.url);
    if (size === null) return INVALID_JSON_VALUE;
    totalPdfBytes += size;
    if (totalPdfBytes > MAX_NATIVE_PDF_TOTAL_BYTES) return INVALID_JSON_VALUE;
    pdfUrls.set(index, record.url);
    return { ...record, url: '' };
  });
  if (entries.includes(INVALID_JSON_VALUE)) return INVALID_JSON_VALUE;
  const sanitized = sanitizeApiRequestBody({ ...body, [options.list]: entries });
  if (sanitized === INVALID_JSON_VALUE) return INVALID_JSON_VALUE;
  const sanitizedBody = sanitized as { [key: string]: SanitizedJsonValue };
  const sanitizedEntries = sanitizedBody[options.list];
  if (!Array.isArray(sanitizedEntries)) return INVALID_JSON_VALUE;
  for (const [index, url] of pdfUrls) {
    const entry = sanitizedEntries[index];
    if (!entry || Array.isArray(entry) || typeof entry !== 'object') return INVALID_JSON_VALUE;
    entry.url = url;
  }
  return sanitizedBody;
}

function sanitizeJsonValue(
  value: unknown,
  budget: StructuralBudget,
  depth: number,
  ancestors: WeakSet<object>
): SanitizedJsonValue | typeof INVALID_JSON_VALUE {
  budget.nodes += 1;
  if (budget.nodes > MAX_API_BODY_NODES || depth > MAX_API_BODY_DEPTH) {
    return INVALID_JSON_VALUE;
  }
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : INVALID_JSON_VALUE;
  if (typeof value === 'string') {
    const bytes = Buffer.byteLength(value, 'utf8');
    if (bytes > MAX_API_BODY_SINGLE_STRING_BYTES) return INVALID_JSON_VALUE;
    budget.stringBytes += bytes;
    return budget.stringBytes <= MAX_API_BODY_STRING_BYTES ? value : INVALID_JSON_VALUE;
  }
  if (typeof value !== 'object' || ancestors.has(value)) return INVALID_JSON_VALUE;

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const items = getArrayDataValues(value);
      if (!items || items.length > MAX_API_BODY_ARRAY_LENGTH) {
        return INVALID_JSON_VALUE;
      }
      const output: SanitizedJsonValue[] = [];
      for (const item of items) {
        const sanitized = sanitizeJsonValue(item, budget, depth + 1, ancestors);
        if (sanitized === INVALID_JSON_VALUE) return INVALID_JSON_VALUE;
        output.push(sanitized);
      }
      return output;
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return INVALID_JSON_VALUE;
    const entries = getObjectDataEntries(value);
    if (!entries || entries.length > MAX_API_BODY_OBJECT_KEYS) {
      return INVALID_JSON_VALUE;
    }

    const output: { [key: string]: SanitizedJsonValue } = {};
    budget.nodes += entries.length;
    if (budget.nodes > MAX_API_BODY_NODES) return INVALID_JSON_VALUE;
    for (const [key, entry] of entries) {
      const keyBytes = Buffer.byteLength(key, 'utf8');
      if (!isSafeRecordKey(key, MAX_API_BODY_KEY_BYTES) || keyBytes > MAX_API_BODY_KEY_BYTES) {
        return INVALID_JSON_VALUE;
      }
      budget.stringBytes += keyBytes;
      if (budget.stringBytes > MAX_API_BODY_STRING_BYTES) return INVALID_JSON_VALUE;
      if (entry === undefined) continue;
      const sanitized = sanitizeJsonValue(entry, budget, depth + 1, ancestors);
      if (sanitized === INVALID_JSON_VALUE) return INVALID_JSON_VALUE;
      output[key] = sanitized;
    }
    return output;
  } finally {
    ancestors.delete(value);
  }
}

export function getArrayDataValues(value: unknown[]): unknown[] | null {
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1 || keys.some((key) => typeof key === 'symbol')) return null;
  const output: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor?.enumerable || !('value' in descriptor)) return null;
    output.push(descriptor.value);
  }
  return output;
}

export function getObjectDataEntries(value: object): Array<[string, unknown]> | null {
  const output: Array<[string, unknown]> = [];
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return null;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !('value' in descriptor)) return null;
    output.push([key, descriptor.value]);
  }
  return output;
}
