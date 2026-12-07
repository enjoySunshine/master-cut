/**
 * In-place FLAC title edit benchmark and verification.
 *
 * Builds the 32 MiB master described in the task:
 *   fLaC | STREAMINFO (34 B) | Vorbis COMMENT (TITLE=Old) | PADDING (8192 B)
 *   | 33554432 audio bytes of 0xCD
 * then edits the title three times in one process. The third edit must patch
 * the metadata region in place: the file keeps its length, the 33554432-byte
 * audio tail never moves, and the call returns well under 80 ms.
 *
 * Run after building the project:  yarn build:dev && node check-master.mjs
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let updateFile;
try {
  ({ updateFile } = await import('./lib/index.js'));
} catch {
  console.error('Build the project first: yarn build:dev (or yarn build), then run node check-master.mjs');
  process.exit(1);
}

const AUDIO_BYTES = 33_554_432; // 32 MiB
const PADDING_BYTES = 8192;
const EXPECTED_TOTAL = 33_562_709;
const VENDOR = 'in-place-check'; // 14 bytes, chosen to land the block layout on the task's sizes

const TITLE_OLD = 'Old';
const TITLE_NEW_MASTER = '新的母带标题';
const TITLE_SHORT = '短';
const TITLE_FINAL = '母带终版';

const BLOCK_HEADER_SIZE = 4;
const BLOCK_TYPE = { STREAMINFO: 0, PADDING: 1, VORBIS_COMMENT: 4 };

function blockHeader(type, length, lastBlock) {
  if (length > 0xffffff) {
    throw new RangeError('FLAC metadata block exceeds the 24-bit length field');
  }
  return Uint8Array.of((lastBlock ? 0x80 : 0) | type, (length >>> 16) & 0xff, (length >>> 8) & 0xff, length & 0xff);
}

function streamInfoBlock() {
  const data = new Uint8Array(34);
  const view = new DataView(data.buffer);
  view.setUint16(0, 4096); // minimum block size
  view.setUint16(2, 4096); // maximum block size
  // Bytes 4..7: frame sizes, unknown -> 0
  const sampleRate = 44100;
  const channelsMinusOne = 1; // stereo
  const bitsPerSampleMinusOne = 15; // 16-bit
  const totalSamples = 0;
  view.setUint32(8, ((sampleRate << 12) | (channelsMinusOne << 9) | (bitsPerSampleMinusOne << 4)) >>> 0);
  view.setUint32(12, totalSamples >>> 0);
  // Bytes 16..33: MD5 signature, zeros
  return { type: BLOCK_TYPE.STREAMINFO, data };
}

function encodeLengthPrefixed(bytes) {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length, true);
  out.set(bytes, 4);
  return out;
}

function vorbisCommentBlock(title) {
  const vendorBytes = Buffer.from(VENDOR, 'utf8');
  const entryBytes = Buffer.from(`TITLE=${title}`, 'utf8');
  const parts = [
    encodeLengthPrefixed(vendorBytes),
    Uint8Array.of(1, 0, 0, 0), // one comment field (little-endian)
    encodeLengthPrefixed(entryBytes)
  ];
  const data = Buffer.concat(parts.map(part => Buffer.from(part)));
  return { type: BLOCK_TYPE.VORBIS_COMMENT, data };
}

function serializeBlocks(blocks) {
  const parts = [Buffer.from('fLaC', 'ascii')];
  blocks.forEach((block, index) => {
    parts.push(Buffer.from(blockHeader(block.type, block.data.length, index === blocks.length - 1)));
    parts.push(Buffer.from(block.data));
  });
  return Buffer.concat(parts);
}

function buildMaster() {
  const blocks = [streamInfoBlock(), vorbisCommentBlock(TITLE_OLD), { type: BLOCK_TYPE.PADDING, data: new Uint8Array(PADDING_BYTES) }];
  const header = serializeBlocks(blocks);
  const audio = Buffer.alloc(AUDIO_BYTES, 0xcd);
  const master = Buffer.concat([header, audio]);
  if (master.length !== EXPECTED_TOTAL) {
    throw new Error(`Master is ${master.length} bytes, expected ${EXPECTED_TOTAL}`);
  }
  return master;
}

function parseTitle(file) {
  // Skip fLaC marker and STREAMINFO block.
  let offset = 4 + BLOCK_HEADER_SIZE + 34;
  const header = file.subarray(offset, offset + BLOCK_HEADER_SIZE);
  offset += BLOCK_HEADER_SIZE;
  const type = header[0] & 0x7f;
  const length = (header[1] << 16) | (header[2] << 8) | header[3];
  if (type !== BLOCK_TYPE.VORBIS_COMMENT) {
    throw new Error(`Expected a Vorbis Comment block at offset ${offset}, found type ${type}`);
  }
  const view = new DataView(file.buffer, file.byteOffset + offset, length);
  let cursor = 0;
  const vendorLength = view.getUint32(cursor, true);
  cursor += 4 + vendorLength;
  const count = view.getUint32(cursor, true);
  cursor += 4;
  for (let index = 0; index < count; index++) {
    const entryLength = view.getUint32(cursor, true);
    cursor += 4;
    const entry = file.subarray(offset + cursor, offset + cursor + entryLength).toString('utf8');
    cursor += entryLength;
    const separator = entry.indexOf('=');
    if (separator >= 0 && entry.slice(0, separator).toUpperCase() === 'TITLE') {
      return entry.slice(separator + 1);
    }
  }
  return undefined;
}

function countMatchingTail(actual, expectedTail) {
  let matching = 0;
  const limit = Math.min(actual.length, expectedTail.length);
  while (matching < limit && actual[actual.length - 1 - matching] === expectedTail[expectedTail.length - 1 - matching]) {
    matching++;
  }
  return matching;
}

async function main() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'flac-master-'));
  const filePath = path.join(directory, 'master.flac');
  try {
    const original = buildMaster();
    const originalTail = original.subarray(original.length - AUDIO_BYTES);
    await writeFile(filePath, original);

    // First two edits exercise both growing and shrinking inside the padding.
    await updateFile(filePath, { title: TITLE_NEW_MASTER });
    await updateFile(filePath, { title: TITLE_SHORT });

    // Timed edit: the final master title, with everything already warm.
    const start = performance.now();
    await updateFile(filePath, { title: TITLE_FINAL });
    const elapsedMs = performance.now() - start;

    const result = await readFile(filePath);
    const tailMatches = countMatchingTail(result, originalTail);
    const title = parseTitle(result);

    const report = {
      length: result.length,
      tailMatchingBytes: tailMatches,
      title,
      thirdEditMs: Number(elapsedMs.toFixed(3))
    };
    console.log(JSON.stringify(report, null, 2));

    const failures = [];
    if (report.length !== EXPECTED_TOTAL) {
      failures.push(`length ${report.length} !== ${EXPECTED_TOTAL}`);
    }
    if (report.tailMatchingBytes !== AUDIO_BYTES) {
      failures.push(`tail match ${report.tailMatchingBytes} !== ${AUDIO_BYTES}`);
    }
    if (report.title !== TITLE_FINAL) {
      failures.push(`title ${JSON.stringify(report.title)} !== ${JSON.stringify(TITLE_FINAL)}`);
    }
    if (report.thirdEditMs >= 80) {
      failures.push(`third edit took ${report.thirdEditMs} ms, budget is 80 ms`);
    }
    if (failures.length > 0) {
      console.error(`check-master: FAIL\n- ${failures.join('\n- ')}`);
      process.exitCode = 1;
    } else {
      console.log('check-master: PASS');
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
