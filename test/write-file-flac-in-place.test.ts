import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseBuffer, parseFile, updateBuffer, updateFile } from '../lib/index.js';
import { BlockType } from '../lib/tokens/flac.js';
import { extractBlocks, makeAudio, makeFlac } from './helpers/flac.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true }))
  );
});

async function writePaddedFlac(options: { audioLength?: number; padding?: number } = {}): Promise<{
  directory: string;
  filePath: string;
  original: Buffer;
  audio: Uint8Array;
}> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'flac-in-place-'));
  temporaryDirectories.push(directory);
  const audio = makeAudio(options.audioLength ?? 4096);
  const original = Buffer.from(
    makeFlac({
      audio,
      padding: options.padding ?? 8192,
      comments: [{ key: 'TITLE', value: 'Old' }]
    })
  );
  const filePath = path.join(directory, 'master.flac');
  await fs.writeFile(filePath, original);
  return { directory, filePath, original, audio };
}

describe('FLAC in-place metadata patching', () => {
  it('keeps file length and audio offset when the new title fits in the padding', async () => {
    const { filePath, original } = await writePaddedFlac();
    const audioOffset = original.length - 4096;

    const result = await updateFile(filePath, { title: 'A slightly longer title' });

    const updated = await fs.readFile(filePath);
    expect(updated.length).toBe(original.length);
    expect(updated.subarray(audioOffset)).toEqual(original.subarray(audioOffset));
    expect(updated.subarray(0, 4).toString()).toBe('fLaC');
    expect((await parseFile(filePath)).common.title).toBe('A slightly longer title');
    expect(result.atomic).toBe(false);
    expect(result.bytesWritten).toBe(audioOffset);
    expect(result.paddingBytes).toBeGreaterThan(0);
  });

  it('shrinks the comment block into the padding without moving the audio', async () => {
    const { filePath, original } = await writePaddedFlac();
    await updateFile(filePath, { title: 'A much longer title than the one before, padding is consumed here' });
    const grown = await fs.readFile(filePath);
    expect(grown.length).toBe(original.length);

    await updateFile(filePath, { title: '短' });
    const shrunk = await fs.readFile(filePath);
    expect(shrunk.length).toBe(original.length);
    expect(shrunk.subarray(original.length - 4096)).toEqual(original.subarray(original.length - 4096));
    expect((await parseFile(filePath)).common.title).toBe('短');
    const padding = extractBlocks(shrunk).find(block => block.type === BlockType.PADDING);
    expect(padding?.data.length).toBeGreaterThan(0);
  });

  it('writes only the metadata region and never stages the audio payload', async () => {
    const { filePath, original } = await writePaddedFlac();
    const rename = vi.spyOn(fs, 'rename');
    const writeFileSpy = vi.spyOn(fs, 'writeFile');
    try {
      await updateFile(filePath, { title: 'New master title' });
      expect(rename).not.toHaveBeenCalled();
      expect(writeFileSpy).not.toHaveBeenCalled();

      const updated = await fs.readFile(filePath);
      expect(updated.length).toBe(original.length);
      expect(updated.subarray(original.length - 4096)).toEqual(original.subarray(original.length - 4096));
    } finally {
      rename.mockRestore();
      writeFileSpy.mockRestore();
    }
  });

  it('returns zero written bytes when the patch does not change any byte', async () => {
    const { filePath, original } = await writePaddedFlac();
    await updateFile(filePath, { title: 'Same title again' });
    const afterFirstEdit = await fs.readFile(filePath);
    expect(afterFirstEdit.length).toBe(original.length);

    const result = await updateFile(filePath, { title: 'Same title again' });
    expect(result.bytesWritten).toBe(0);
    const updated = await fs.readFile(filePath);
    expect(updated).toEqual(afterFirstEdit);
    expect(updated.length).toBe(original.length);
  });

  it('falls back to a full rewrite when the new tags do not fit in the padding', async () => {
    const { filePath, original } = await writePaddedFlac({ padding: 32 });
    const hugeTitle = 'X'.repeat(4096);

    const result = await updateFile(filePath, { title: hugeTitle });

    const updated = await fs.readFile(filePath);
    expect(updated.length).toBeGreaterThan(original.length);
    expect(updated.subarray(updated.length - 4096)).toEqual(original.subarray(original.length - 4096));
    expect((await parseFile(filePath)).common.title).toBe(hugeTitle);
    expect(result.atomic).toBe(true);
  });

  it('falls back to a full rewrite for files without padding', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'flac-no-padding-'));
    temporaryDirectories.push(directory);
    const filePath = path.join(directory, 'no-padding.flac');
    const original = Buffer.from(makeFlac({ comments: [{ key: 'TITLE', value: 'Old' }] }));
    await fs.writeFile(filePath, original);

    const result = await updateFile(filePath, { title: 'A much longer replacement title' });
    const updated = await fs.readFile(filePath);

    expect(updated.length).toBeGreaterThan(original.length);
    expect((await parseFile(filePath)).common.title).toBe('A much longer replacement title');
    expect(result.atomic).toBe(true);

    // Shrinking the tags shrinks the file too, since there is no padding to absorb the slack.
    await updateFile(filePath, { title: 'x' });
    const shrunk = await fs.readFile(filePath);
    expect(shrunk.length).toBeLessThan(updated.length);
    expect(extractBlocks(shrunk).some(block => block.type === BlockType.PADDING)).toBe(false);
  });

  it('honours an explicit padding target that fits inside the existing region', async () => {
    const { filePath, original } = await writePaddedFlac();

    const result = await updateFile(filePath, { title: 'Padded title' }, { padding: 4096 });
    const updated = await fs.readFile(filePath);

    expect(updated.length).toBe(original.length);
    expect(result.paddingBytes).toBeGreaterThanOrEqual(4096);
    expect((await parseFile(filePath)).common.title).toBe('Padded title');
  });

  it('rewrites the file when the explicit padding target cannot be met in place', async () => {
    const { filePath, original } = await writePaddedFlac({ padding: 64 });

    const result = await updateFile(filePath, { title: 'Needs room' }, { padding: 8192 });
    const updated = await fs.readFile(filePath);

    expect(updated.length).toBeGreaterThan(original.length);
    expect(result.paddingBytes).toBe(8192);
    expect((await parseFile(filePath)).common.title).toBe('Needs room');
  });

  it('supports dry runs without touching the file', async () => {
    const { filePath, original } = await writePaddedFlac();

    const result = await updateFile(filePath, { title: 'Planned title' }, { dryRun: true });

    expect(result.bytesWritten).toBeGreaterThan(0);
    expect(await fs.readFile(filePath)).toEqual(original);
  });

  it('creates a backup before the in-place patch', async () => {
    const { filePath, original } = await writePaddedFlac();

    await updateFile(filePath, { title: 'Backed up title' }, { backup: true });

    expect(await fs.readFile(`${filePath}.bak`)).toEqual(original);
    expect((await parseFile(filePath)).common.title).toBe('Backed up title');
  });

  it('handles non-atomic writes through the same in-place path', async () => {
    const { filePath, original } = await writePaddedFlac();

    const result = await updateFile(filePath, { title: 'Non atomic title' }, { atomic: false });

    expect(result.atomic).toBe(false);
    const updated = await fs.readFile(filePath);
    expect(updated.length).toBe(original.length);
    expect(updated.subarray(original.length - 4096)).toEqual(original.subarray(original.length - 4096));
  });

  it('keeps the buffer API on the full rewrite path', async () => {
    const input = makeFlac({ padding: 8192, comments: [{ key: 'TITLE', value: 'Old' }] });
    const before = Buffer.from(input);

    const output = await updateBuffer(input, { title: 'Buffer title' });

    expect(Buffer.from(input).equals(before)).toBe(true);
    expect(output.length).toBeLessThan(input.length);
    expect(extractBlocks(output).some(block => block.type === BlockType.PADDING)).toBe(false);
    expect((await parseBuffer(Buffer.from(output), { mimeType: 'audio/flac' })).common.title).toBe('Buffer title');
  });

  it('removes padding through a full rewrite when the padding target is zero', async () => {
    const { filePath, original } = await writePaddedFlac();

    const result = await updateFile(filePath, { title: 'No padding wanted' }, { padding: 0 });
    const updated = await fs.readFile(filePath);

    expect(result.atomic).toBe(true);
    expect(updated.length).toBeLessThan(original.length);
    expect(extractBlocks(updated).some(block => block.type === BlockType.PADDING)).toBe(false);
    expect((await parseFile(filePath)).common.title).toBe('No padding wanted');
  });

  it('handles repeated in-place edits while preserving the audio tail', async () => {
    const { filePath, original } = await writePaddedFlac();
    const titles = ['新的母带标题', '短', '母带终版', 'Another final revision'];

    for (const title of titles) {
      await updateFile(filePath, { title });
      const updated = await fs.readFile(filePath);
      expect(updated.length).toBe(original.length);
      expect(updated.subarray(original.length - 4096)).toEqual(original.subarray(original.length - 4096));
      expect((await parseFile(filePath)).common.title).toBe(title);
    }
  });

  it('absorbs a four-byte slack region with a zero-length padding block', async () => {
    // Grow the comment so the only leftover space is exactly one block header.
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'flac-slack-'));
    temporaryDirectories.push(directory);
    const filePath = path.join(directory, 'slack.flac');
    const growBy = 8;
    const original = Buffer.from(
      makeFlac({
        comments: [{ key: 'TITLE', value: 'Old' }],
        padding: 4 + growBy - 4,
        audio: makeAudio(512)
      })
    );
    await fs.writeFile(filePath, original);

    const result = await updateFile(filePath, { title: `Old${'x'.repeat(growBy)}` });
    const updated = await fs.readFile(filePath);

    expect(updated.length).toBe(original.length);
    expect(result.atomic).toBe(false);
    expect(result.paddingBytes).toBe(0);
    expect(updated.subarray(updated.length - 512)).toEqual(original.subarray(original.length - 512));
  });

  it('patches a real FLAC sample with padding in place', async () => {
    const samplePath = new URL('./samples/flac/Lavf.flac', import.meta.url);
    const original = await fs.readFile(samplePath);
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'flac-sample-in-place-'));
    temporaryDirectories.push(directory);
    const filePath = path.join(directory, 'sample.flac');
    await fs.writeFile(filePath, original);

    const result = await updateFile(filePath, { title: 'Sample master title' });
    const updated = await fs.readFile(filePath);

    expect(updated.length).toBe(original.length);
    const blocks = extractBlocks(updated);
    expect(blocks.some(block => block.type === BlockType.PADDING)).toBe(true);
    expect((await parseFile(filePath)).common.title).toBe('Sample master title');
    expect(result.atomic).toBe(false);
  });
});
