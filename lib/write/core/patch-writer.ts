import fs from 'node:fs/promises';
import { WriteError } from './errors.js';
import type { ByteSource } from './source.shared.js';

export interface InPlacePatchOptions {
  backup: boolean;
  dryRun: boolean;
  /** Release the read-only source before the destination is opened for writing. */
  beforeReplace?: () => Promise<void>;
}

export interface InPlacePatchResult {
  bytesWritten: number;
  atomic: false;
}

/**
 * Overwrite one contiguous region of an existing file without touching the
 * bytes around it.
 *
 * The caller guarantees `offset + data.length` does not change the file size,
 * so audio payloads following the metadata region keep their offsets. When the
 * region already holds the replacement bytes, no write is performed.
 */
export async function patchFileRegion(
  filePath: string,
  source: ByteSource,
  patch: { offset: number; data: Uint8Array },
  options: InPlacePatchOptions
): Promise<InPlacePatchResult> {
  const { offset, data } = patch;

  if (await regionMatches(source, offset, data)) {
    return { bytesWritten: 0, atomic: false };
  }
  if (options.dryRun) {
    return { bytesWritten: data.length, atomic: false };
  }

  // Resolve links before replacing directory-entry contents.
  const resolvedPath = await fs.realpath(filePath);
  if (options.backup) {
    await backupFile(resolvedPath);
  }

  // Release the read tokenizer first: some platforms (Windows) deny opening a
  // file for writing while another handle still has it open.
  await options.beforeReplace?.();

  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(resolvedPath, 'r+');
    await writeAll(handle, data, offset);
    await handle.sync();
  } catch (error) {
    throw new WriteError(`Failed to patch '${resolvedPath}'`, { cause: error });
  } finally {
    await handle?.close();
  }
  return { bytesWritten: data.length, atomic: false };
}

async function regionMatches(source: ByteSource, offset: number, data: Uint8Array): Promise<boolean> {
  const current = await source.read(offset, data.length);
  return Buffer.compare(Buffer.from(current), Buffer.from(data)) === 0;
}

async function backupFile(filePath: string): Promise<void> {
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(filePath);
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) {
      return;
    }
    throw error;
  }
  if (stat.isFile()) {
    await fs.copyFile(filePath, `${filePath}.bak`);
  }
}

async function writeAll(
  handle: Awaited<ReturnType<typeof fs.open>>,
  data: Uint8Array,
  position: number
): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const result = await handle.write(data, offset, data.length - offset, position + offset);
    if (result.bytesWritten === 0) {
      throw new WriteError('Failed to write in-place patch: zero bytes written');
    }
    offset += result.bytesWritten;
  }
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}
