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

async function createTestDirectoryLink(t, target, link) {
  const unsupported = ['EPERM', 'EACCES', 'ENOSYS'];
  try {
    await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (!unsupported.includes(error.code)) throw error;
    t.skip(`Directory-link creation is unavailable to this test runner (${error.code}).`);
    return false;
  }

  const expected = await fs.realpath(target);
  let actual;
  try {
    actual = await fs.realpath(link);
  } catch (error) {
    const blockedWindowsJunction = process.platform === 'win32' && process.env.GITHUB_ACTIONS !== 'true' &&
      error.code === 'UNKNOWN' && error.errno === -4094 && (await fs.lstat(link)).isSymbolicLink();
    if (!blockedWindowsJunction) throw error;
    t.skip('This Windows test runner created a junction but cannot resolve it (UNKNOWN -4094).');
    return false;
  }
  if (actual !== expected) throw new Error(`Directory link resolved to ${actual}; expected ${expected}.`);
  return true;
}

module.exports = { createTestDirectoryLink, createTestRoot };
