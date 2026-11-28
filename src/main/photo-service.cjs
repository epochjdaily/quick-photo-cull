const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DEFAULT_SHORTCUTS, validateShortcuts } = require('../shared/shortcuts.cjs');
const { SettingsStore, sourceSettings } = require('./settings-store.cjs');
const { copyOriginal, pathKey, resolveGroupDirectory, unchanged, validateGroupConfig } = require('./group-copy.cjs');

const supportedExtensions = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp']);
const naturalOrder = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

function compareNames(first, second) {
  return naturalOrder.compare(first, second) || (first === second ? 0 : first < second ? -1 : 1);
}

function favoriteList(settings, folder) {
  const { favorites } = sourceSettings(settings, folder);
  return Array.isArray(favorites) ? favorites : [];
}

async function verifyPhoto(photo) {
  const info = await fs.lstat(photo.path, { bigint: true });
  if (!info.isFile()) throw new Error('源照片已被移动或替换，请重新打开文件夹。');
  if (photo.identity && !unchanged(photo.identity, info)) {
    throw new Error('源照片已被修改，请重新打开文件夹。');
  }
  photo.identity ??= info;
  return info;
}

class PhotoService {
  #store;
  #trashItem;
  #session;
  #openVersion = 0;
  #copyQueues = new Map();
  #pendingCopies = new Map();
  #deleting = new Set();
  #groupWrites = Promise.resolve();

  constructor({ dataDir, trashItem }) {
    this.#store = new SettingsStore(dataDir);
    this.#trashItem = trashItem;
  }

  async getShortcuts() {
    const settings = await this.#store.read();
    return { ...settings.shortcuts };
  }

  async saveShortcuts(shortcuts) {
    const values = validateShortcuts(shortcuts);
    await this.#store.update((settings) => { settings.shortcuts = values; });
    return { ...values };
  }

  async openFolder(folderPath) {
    if (typeof folderPath !== 'string' || !path.isAbsolute(folderPath)) throw new Error('请选择有效的源文件夹。');
    if (this.#deleting.size) throw new Error('请等待照片移动到回收站。');
    const openVersion = ++this.#openVersion;
    const [folder] = await Promise.all([fs.realpath(folderPath), this.#store.read()]);
    const entries = await fs.readdir(folder, { withFileTypes: true });
    if (openVersion !== this.#openVersion || this.#deleting.size) throw new Error('文件夹切换已取消。');

    const settings = this.#store.current;
    const source = sourceSettings(settings, folder);
    const favorites = new Set(favoriteList(settings, folder));
    const photos = entries
      .filter((entry) => entry.isFile() && supportedExtensions.has(path.extname(entry.name).toLowerCase()))
      .map((entry) => entry.name)
      .sort(compareNames)
      .map((name) => {
        const id = randomUUID();
        return { id, name, path: path.join(folder, name), url: `photo-preview://image/${id}`, favorite: favorites.has(name) };
      });

    this.#session = { path: folder, photos: new Map(photos.map((photo) => [photo.id, { ...photo, folder }])) };
    return {
      path: folder,
      photos,
      groups: structuredClone(source.groups),
      shortcuts: { ...settings.shortcuts },
    };
  }

  async saveGroups(config) {
    const sourceFolder = this.#currentSession().path;
    const requested = validateGroupConfig(config);
    const write = this.#groupWrites.then(async () => {
      const bindings = Object.values(requested.bindings);
      const outputRoot = requested.outputRoot && await fs.realpath(requested.outputRoot);
      if (outputRoot && !(await fs.stat(outputRoot)).isDirectory()) throw new Error('输出根目录必须是文件夹。');
      for (const name of bindings) await resolveGroupDirectory(outputRoot, name, sourceFolder, { create: false });
      for (const name of bindings) await resolveGroupDirectory(outputRoot, name, sourceFolder);

      const groups = { outputRoot, bindings: requested.bindings };
      await this.#store.update((settings) => {
        settings.sources[sourceFolder] = { ...sourceSettings(settings, sourceFolder), groups };
      });
      return structuredClone(groups);
    });
    this.#groupWrites = write.catch(() => {});
    return write;
  }

  async toggleFavorite(id) {
    const photo = this.#findPhoto(id);
    if (this.#deleting.has(pathKey(photo.path))) throw new Error('该照片正在移入回收站。');

    const favorite = await this.#store.update((settings) => {
      const current = sourceSettings(settings, photo.folder);
      const favorites = new Set(favoriteList(settings, photo.folder));
      const marked = !favorites.has(photo.name);
      if (marked) favorites.add(photo.name);
      else favorites.delete(photo.name);
      settings.sources[photo.folder] = { ...current, favorites: [...favorites] };
      return marked;
    });
    return { id, favorite };
  }

  async copyToGroup({ id, digit }) {
    const photo = this.#findPhoto(id);
    const sourceKey = pathKey(photo.path);
    if (this.#deleting.has(sourceKey)) throw new Error('该照片正在移入回收站。');
    digit = String(digit);
    if (!/^[0-9]$/.test(digit)) throw new Error('分组快捷键只能使用数字 0–9。');

    const { outputRoot, bindings } = sourceSettings(this.#store.current, photo.folder).groups;
    const name = bindings[digit];
    if (!outputRoot || !name) throw new Error(`请先在左侧目录栏设置数字 ${digit} 的分组。`);

    const targetKey = pathKey(path.join(outputRoot, name));
    const previous = this.#copyQueues.get(targetKey) ?? Promise.resolve();
    const request = previous.catch(() => {}).then(async () => {
      try {
        const target = await resolveGroupDirectory(outputRoot, name, photo.folder);
        return { id, digit, ...await copyOriginal(photo, target, verifyPhoto) };
      } catch (error) {
        throw new Error(`复制到「${name}」失败：${error.message}`, { cause: error });
      }
    });
    this.#copyQueues.set(targetKey, request);
    const pending = this.#pendingCopies.get(sourceKey) ?? new Set();
    this.#pendingCopies.set(sourceKey, pending);
    pending.add(request);

    const cleanup = () => {
      if (this.#copyQueues.get(targetKey) === request) this.#copyQueues.delete(targetKey);
      pending.delete(request);
      if (pending.size === 0) this.#pendingCopies.delete(sourceKey);
    };
    void request.then(cleanup, cleanup);
    return request;
  }

  async deletePhoto(id) {
    const photo = this.#findPhoto(id);
    const sourceKey = pathKey(photo.path);
    if (this.#deleting.has(sourceKey)) throw new Error('该照片正在移入回收站。');
    this.#deleting.add(sourceKey);
    try {
      await Promise.allSettled(this.#pendingCopies.get(sourceKey) ?? []);
      await verifyPhoto(photo);
      if (typeof this.#trashItem !== 'function') throw new Error('当前系统无法使用回收站。');
      await this.#trashItem(photo.path);
      this.#session.photos.delete(id);

      if (favoriteList(this.#store.current, photo.folder).includes(photo.name)) {
        try {
          await this.#store.update((settings) => {
            const current = sourceSettings(settings, photo.folder);
            const favorites = favoriteList(settings, photo.folder).filter((name) => name !== photo.name);
            settings.sources[photo.folder] = { ...current, favorites };
          });
        } catch (error) {
          return { id, warning: `照片已移入回收站，但无法更新收藏记录：${error.message}` };
        }
      }
      return { id };
    } finally {
      this.#deleting.delete(sourceKey);
    }
  }

  async getPreviewPath(id) {
    const photo = this.#findPhoto(id);
    if (this.#deleting.has(pathKey(photo.path))) throw new Error('该照片正在移入回收站。');
    await verifyPhoto(photo);
    return photo.path;
  }

  #currentSession() {
    if (!this.#session) throw new Error('请先打开图片文件夹。');
    return this.#session;
  }

  #findPhoto(id) {
    const photo = this.#currentSession().photos.get(id);
    if (!photo) throw new Error('找不到当前照片，请重新打开文件夹。');
    return photo;
  }
}

module.exports = { DEFAULT_SHORTCUTS, PhotoService };
