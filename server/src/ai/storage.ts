import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function writeJsonAtomic(filename: string, value: unknown) {
  await writeTextAtomic(filename, JSON.stringify(value, null, 2));
}

export async function writeTextAtomic(filename: string, content: string | Buffer) {
  await mkdir(dirname(filename), { recursive: true });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, {
      encoding: 'utf8', mode: 0o600,
    });
    await rename(temporary, filename);
  } finally {
    await rm(temporary, { force: true });
  }
}
