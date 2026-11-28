const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DEFAULT_SHORTCUTS, validateShortcuts } = require('../shared/shortcuts.cjs');

function emptySettings() {
  return { version: 1, shortcuts: { ...DEFAULT_SHORTCUTS }, sources: {} };
}

function sourceSettings(settings, folder) {
  return settings.sources[folder] ?? { groups: { outputRoot: '', bindings: {} }, favorites: [] };
}

class SettingsStore {
  #file;
  #loading;
  #settings;
  #writes = Promise.resolve();

  constructor(dataDir) {
    this.#file = path.join(dataDir, 'photo-settings.json');
  }

  async read() {
    this.#loading ??= this.#load();
    await this.#loading;
    return this.#settings;
  }

  get current() {
    return this.#settings;
  }

  update(change) {
    const write = this.#writes.then(async () => {
      const next = structuredClone(await this.read());
      const result = change(next);
      const directory = path.dirname(this.#file);
      const temporary = path.join(directory, `photo-settings-${randomUUID()}.tmp`);

      await fs.mkdir(directory, { recursive: true });
      try {
        await fs.writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, this.#file);
      } finally {
        await fs.unlink(temporary).catch(() => {});
      }

      this.#settings = next;
      return result;
    });
    this.#writes = write.catch(() => {});
    return write;
  }

  async #load() {
    let content;
    try {
      content = await fs.readFile(this.#file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.#settings = emptySettings();
      return;
    }

    try {
      const parsed = JSON.parse(content);
      if (parsed.version !== 1 || !parsed.sources || typeof parsed.sources !== 'object' || Array.isArray(parsed.sources)) {
        throw new Error('设置文件格式不受支持');
      }
      parsed.shortcuts = validateShortcuts({ ...DEFAULT_SHORTCUTS, ...parsed.shortcuts });
      this.#settings = parsed;
    } catch (error) {
      throw new Error(`无法读取本机设置：${error.message}`, { cause: error });
    }
  }
}

module.exports = { SettingsStore, sourceSettings };
