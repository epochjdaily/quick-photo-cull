const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DEFAULT_GROUP_ORDER, defaultShortcuts, migrateShortcuts } = require('../shared/shortcuts.cjs');
const { normalizePreferences } = require('../shared/preferences.cjs');

function emptySettings(platform) {
  return { version: 2, schemaVersion: 2, shortcuts: defaultShortcuts(platform), preferences: normalizePreferences(), sources: {} };
}

function sourceSettings(settings, folder) {
  const saved = settings.sources[folder] ?? {};
  const groups = saved.groups ?? {};
  return {
    ...saved,
    groups: {
      outputRoot: groups.outputRoot ?? '',
      bindings: groups.bindings ?? {},
      order: groups.order ?? [...new Set([...DEFAULT_GROUP_ORDER, ...Object.keys(groups.bindings ?? {})])],
    },
    favorites: Array.isArray(saved.favorites) ? saved.favorites : [],
    favoriteCopies: Array.isArray(saved.favoriteCopies) ? saved.favoriteCopies : [],
    recent: Array.isArray(saved.recent) ? saved.recent : [],
    pendingMoves: Array.isArray(saved.pendingMoves) ? saved.pendingMoves : [],
  };
}

class SettingsStore {
  #file;
  #loading;
  #settings;
  #writes = Promise.resolve();
  #platform;

  constructor(dataDir, platform = process.platform) {
    this.#file = path.join(dataDir, 'photo-settings.json');
    this.#platform = platform;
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
        await fs.writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx', mode: 0o600, flush: true });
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
      this.#settings = emptySettings(this.#platform);
      return;
    }

    try {
      const parsed = JSON.parse(content);
      if (![1, 2].includes(parsed.version) || (parsed.schemaVersion !== undefined && ![1, 2].includes(parsed.schemaVersion)) ||
        !parsed.sources || typeof parsed.sources !== 'object' || Array.isArray(parsed.sources)) {
        throw new Error('设置文件格式不受支持');
      }
      const groupKeys = Object.values(parsed.sources).flatMap((source) => [
        ...(Array.isArray(source?.groups?.order) ? source.groups.order : []),
        ...Object.keys(source?.groups?.bindings ?? {}),
      ]);
      parsed.shortcuts = migrateShortcuts(parsed.shortcuts, this.#platform, groupKeys);
      parsed.preferences = normalizePreferences(parsed.preferences);
      parsed.version = 2;
      parsed.schemaVersion = 2;
      this.#settings = parsed;
    } catch (error) {
      throw new Error(`无法读取本机设置：${error.message}`, { cause: error });
    }
  }
}

module.exports = { SettingsStore, sourceSettings };
