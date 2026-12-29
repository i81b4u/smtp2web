const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

async function syncDirectory(directory) {
  const handle = await fs.open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function ensureDurableDirectory(directory) {
  const firstCreated = await fs.mkdir(directory, { recursive: true });
  if (!firstCreated) return;

  // Persist the directory entries for every newly created path component.
  const existingParent = path.dirname(path.resolve(firstCreated));
  let parent = path.dirname(path.resolve(directory));
  await syncDirectory(parent);
  while (parent !== existingParent) {
    parent = path.dirname(parent);
    await syncDirectory(parent);
  }
}

async function writeJsonAtomic(file, payload) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.open(temporary, 'wx', 0o640);
    try {
      await handle.writeFile(JSON.stringify(payload, null, 2));
      await handle.sync();
    } finally {
      await handle.close();
    }

    await fs.rename(temporary, file);
    await syncDirectory(path.dirname(file));
  } catch (error) {
    await fs.unlink(temporary).catch(() => {});
    throw error;
  }
}

module.exports = { ensureDurableDirectory, syncDirectory, writeJsonAtomic };
