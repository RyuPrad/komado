import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { SourceError } from '../../lib/AppError.js';

// A listed file can be replaced while a reader is open. Opening with
// O_NONBLOCK avoids waiting for a FIFO writer. Check the opened handle
// before reading so a path swap cannot change the file under this check.
export async function withRegularFile(filePath, read) {
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) throw new SourceError('Choose a regular image or archive file.');
    return await read(handle, info);
  } finally {
    await handle.close();
  }
}

export const readRegularFile = filePath => withRegularFile(filePath, handle => handle.readFile());
