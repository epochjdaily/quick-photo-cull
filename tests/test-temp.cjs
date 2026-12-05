const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

async function createTestRoot(name) {
  if (!/^[a-z]+(?:-[a-z]+)*$/u.test(name)) throw new Error('Invalid test directory name.');
  const base = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(base, `quick-photo-${name}-`));
  const created = await fs.lstat(root, { bigint: true });

  async function cleanup() {
    const current = await fs.lstat(root, { bigint: true }).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!current) return;
    const resolved = await fs.realpath(root);
    if (path.dirname(resolved) !== base || resolved !== root || !current.isDirectory() ||
        current.dev !== created.dev || current.ino !== created.ino || current.birthtimeNs !== created.birthtimeNs) {
      throw new Error(`Test directory moved or changed: ${root}`);
    }
    await fs.rm(resolved, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }

  return { root, cleanup };
}

module.exports = { createTestRoot };
