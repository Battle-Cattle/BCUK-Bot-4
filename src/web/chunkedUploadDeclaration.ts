import path from 'path';

// What a client declares when it starts a chunked upload, and the upload IDs it gets back:
// checked here before either reaches the session store (chunkedUploadStore.ts) or a path.

/** Upload IDs are UUIDs; anything else is rejected before it's used in a path. */
const UPLOAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A size sent as a string must be plain decimal digits (no sign, exponent, hex, fraction or surrounding space; leading zeros are fine). */
const DECIMAL_RE = /^\d+$/;

/** Longest file name a client may declare. */
const MAX_NAME_LENGTH = 255;

/** Longest MIME type a client may declare. */
const MAX_TYPE_LENGTH = 127;

/** What the client declares when it starts an upload. */
export interface ChunkedUploadDeclaration {
  /** The file's original name. */
  name: string;
  /** Total size in bytes. */
  size: number;
  /** The MIME type the browser reported (may be empty). */
  type: string;
}

/**
 * Reduces a declared name to its base name.
 * @param name - The declared file name (untrusted).
 * @returns The base name, or null when it isn't a string, is too long, or has no usable base name.
 */
function cleanName(name: unknown): string | null {
  if (typeof name !== 'string' || name.length === 0 || name.length > MAX_NAME_LENGTH) return null;
  const baseName = path.basename(name);
  return baseName === '' || baseName === '.' || baseName === '..' ? null : baseName;
}

/**
 * Reads a declared size: a number, or a string of plain decimal digits.
 * @param size - The declared size (untrusted).
 * @returns The size when it is a positive safe integer, otherwise null.
 */
function cleanSize(size: unknown): number | null {
  const sizeNumber = typeof size === 'string' && DECIMAL_RE.test(size) ? Number(size) : size;
  return typeof sizeNumber === 'number' && Number.isSafeInteger(sizeNumber) && sizeNumber > 0 ? sizeNumber : null;
}

/**
 * Checks a client's declaration: a name that is non-empty after its directory part is stripped, and a
 * whole, positive size (a string size must be plain decimal digits).
 * @param declared - The declaration from the start request (untrusted).
 * @returns The cleaned declaration, or null when it's malformed.
 */
export function parseDeclaration(declared: unknown): ChunkedUploadDeclaration | null {
  if (typeof declared !== 'object' || declared === null) return null;
  const { name, size, type } = declared as Record<string, unknown>;
  const typeString = typeof type === 'string' ? type : '';
  const baseName = cleanName(name);
  const sizeNumber = cleanSize(size);
  if (baseName === null || sizeNumber === null || typeString.length > MAX_TYPE_LENGTH) return null;
  return { name: baseName, size: sizeNumber, type: typeString };
}

/**
 * True for a well-formed upload ID, the only kind ever joined into a path.
 * @param id - Upload ID from the request.
 * @returns Whether `id` is a lowercase UUID.
 */
export function isUploadId(id: unknown): id is string {
  return typeof id === 'string' && UPLOAD_ID_RE.test(id);
}
