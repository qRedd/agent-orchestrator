import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { isStrictlyInsideDir } from './images.js';
import { isSensitiveFilePath } from './schema.js';

/** Even looking at a \\server\share path makes Windows send the user's credentials to that server. */
export function isNetworkPath(p: string): boolean {
  return /^[\\/]{2}/.test(p.trim());
}

function realDataDir(): string {
  try {
    return fs.realpathSync.native(DATA_DIR);
  } catch {
    return DATA_DIR;
  }
}

/**
 * Finds the real file behind a requested path. A link may point to a secret under an innocent name,
 * so both names are checked, and a path inside the project must not lead out of it.
 * A file outside the project is allowed only when the caller names it explicitly.
 */
export function resolveInputFile(cwd: string, raw: string): { ok: true; abs: string; real: string } | { ok: false; error: string } {
  const abs = path.resolve(cwd, raw);
  if (isNetworkPath(cwd)) return { ok: false, error: `Refused network path: ${cwd}` }; // before anything looks at it
  if (isNetworkPath(raw) || isNetworkPath(abs)) return { ok: false, error: `Refused network path: ${raw}` };
  // "file.txt:stream" is an NTFS alternate data stream, which would slip past the name checks.
  if (isSensitiveFilePath(abs) || abs.slice(path.parse(abs).root.length).includes(':')) {
    return { ok: false, error: `Refused sensitive file: ${raw}` };
  }
  let real: string;
  let realCwd: string;
  try {
    real = fs.realpathSync.native(abs); // also expands 8.3 names
    if (!fs.statSync(real).isFile()) throw new Error('not a file');
    realCwd = fs.realpathSync.native(path.resolve(cwd));
  } catch {
    return { ok: false, error: `File not found: ${raw}` };
  }
  if (isSensitiveFilePath(real) || isStrictlyInsideDir(real, DATA_DIR) || isStrictlyInsideDir(real, realDataDir())) return { ok: false, error: `Refused sensitive file: ${raw}` };
  if (isStrictlyInsideDir(abs, cwd) && !isStrictlyInsideDir(real, realCwd)) {
    return { ok: false, error: `Refused link that leaves the project folder: ${raw}` };
  }
  return { ok: true, abs, real };
}

/**
 * Keeps names unique inside the temporary folder; Windows ignores case. Add the files of the project first:
 * a later name is changed also when it equals a folder.
 */
export function uniqueName(rel: string, used: Set<string>): string {
  const dir = path.posix.dirname(rel);
  const base = path.posix.basename(rel);
  let candidate = rel;
  for (let n = 1; used.has(candidate.toLowerCase()) || used.has(`${candidate.toLowerCase()}/`); n++) candidate = path.posix.join(dir, `${n}-${base}`);
  used.add(candidate.toLowerCase());
  for (let d = path.posix.dirname(candidate); d !== '.' && d !== '/'; d = path.posix.dirname(d)) used.add(`${d.toLowerCase()}/`);
  return candidate;
}
