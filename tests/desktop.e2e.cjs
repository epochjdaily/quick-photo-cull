const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { _electron: electron } = require('playwright');
const sharp = require('sharp');
const { createTestRoot } = require('./test-temp.cjs');

const projectRoot = path.resolve(__dirname, '..');
const undoKey = process.platform === 'darwin' ? 'Meta+z' : 'Control+z';
const commitKey = process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter';
const openKey = process.platform === 'darwin' ? 'Meta+o' : 'Control+o';
const refreshKey = process.platform === 'darwin' ? 'Meta+r' : 'F5';

function bitmap(color) {
  const width = 640;
  const height = 440;
  const bytes = Buffer.alloc(54 + width * height * 3);
  bytes.write('BM');
  bytes.writeUInt32LE(bytes.length, 2);
  bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14);
  bytes.writeInt32LE(width, 18);
  bytes.writeInt32LE(height, 22);
  bytes.writeUInt16LE(1, 26);
  bytes.writeUInt16LE(24, 28);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = 54 + (y * width + x) * 3;
      bytes[offset] = (x >> 2) + 20;
      bytes[offset + 1] = (y >> 2) + 35;
      bytes[offset + 2] = color;
    }
  }
  return bytes;
}

async function waitFor(check, description) {
  const deadline = Date.now() + 8000;
  do {
    if (await check()) return;
    await delay(40);
  } while (Date.now() < deadline);
  assert.fail(description);
}

async function startDesktop(profile, source, output) {
  const executablePath = process.env.QUICK_CULL_ELECTRON_EXECUTABLE || require('electron');
  const packaged = Boolean(process.env.QUICK_CULL_ELECTRON_EXECUTABLE);
  const args = [`--user-data-dir=${profile}`];
  if (!packaged) args.push(projectRoot);
  const application = await electron.launch({ args, cwd: projectRoot, executablePath });
  try {
    await application.evaluate(({ dialog }, folders) => {
      // Avoid native pickers in automation while keeping all file operations real.
      dialog.showOpenDialog = async (_window, options) => ({
        canceled: false,
        filePaths: [/输出|导出/.test(options.title) ? folders.output : folders.source],
      });
    }, { source, output });
    const page = await application.firstWindow();
    page.setDefaultTimeout(10000);
    await page.getByRole('heading', { name: '快速选图', exact: true }).waitFor();
    return { application, page };
  } catch (failure) {
    await application.close();
    throw failure;
  }
}

function currentPhoto(page) {
  return page.getByRole('region', { name: '当前照片', exact: true });
}

async function verifyCurrent(page, fileName) {
  await currentPhoto(page).getByRole('img', { name: fileName, exact: true }).waitFor({ state: 'visible' });
}

async function verifyBytes(filePath, bytes) {
  await waitFor(async () => (await fs.stat(filePath).catch(() => null))?.size === bytes.length,
    `No complete photo at ${filePath}`);
  assert.deepEqual(await fs.readFile(filePath), bytes);
}

test('desktop culls, restores, groups, and compares a selected batch', { timeout: 100000 }, async (t) => {
  const { root: fixture, cleanup } = await createTestRoot('desktop-culling');
  t.after(cleanup);
  const source = path.join(fixture, '源照片');
  const output = path.join(fixture, '输出');
  const groupSource = path.join(output, '小周');
  const profile = path.join(fixture, 'profile');
  let application;
  let activePage;
  try {
    await Promise.all([fs.mkdir(source), fs.mkdir(output), fs.mkdir(profile)]);
    const names = ['1.bmp', '2.bmp', '10.bmp', '11.bmp', '12.bmp', '13.bmp', '14.bmp'];
    const files = names.map((name, index) => [name, bitmap(50 + 22 * index)]);
    await Promise.all(files.map(([name, bytes]) => fs.writeFile(path.join(source, name), bytes)));
    await fs.mkdir(groupSource);
    await Promise.all(files.map(([_name, bytes], index) => fs.writeFile(
      path.join(groupSource, `${String.fromCharCode(65 + index)}.bmp`), bytes)));

    const errors = [];
    const desktop = await startDesktop(profile, source, output);
    application = desktop.application;
    const { page } = desktop;
    activePage = page;
    page.on('pageerror', (failure) => errors.push(failure.message));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
    assert.match(await page.title(), /快速选图/);
    await page.locator('.toolbar').getByRole('button', { name: '打开文件夹', exact: true }).click();
    await verifyCurrent(page, '1.bmp');
    await page.keyboard.press('ArrowRight');
    await verifyCurrent(page, '2.bmp');
    const previous = page.getByRole('region', { name: '上一张照片' });
    await previous.getByRole('img', { name: '1.bmp' }).waitFor();
    const upcoming = page.getByRole('complementary', { name: '后续照片' });
    assert.equal(await upcoming.getByRole('button').count(), 5);
    await waitFor(() => upcoming.locator('img').evaluateAll((images) =>
      images.length === 5 && images.every((image) => image.complete && image.naturalWidth > 0)), 'Upcoming thumbnails did not load');

    const rightImage = currentPhoto(page).getByRole('img');
    const viewport = currentPhoto(page).locator('.preview-viewport');
    const fitWidth = (await rightImage.boundingBox()).width;
    await viewport.hover();
    await page.mouse.wheel(0, -480);
    await waitFor(async () => (await rightImage.boundingBox()).width > fitWidth + 10, 'The right photo did not zoom');
    await waitFor(async () => (await previous.getByRole('img').boundingBox()).width > fitWidth + 10, 'The left photo did not zoom with the right photo');
    await page.getByRole('button', { name: '适应', exact: true }).click();
    if (process.env.QUICK_CULL_SCREENSHOT) await page.screenshot({ path: process.env.QUICK_CULL_SCREENSHOT });

    await page.keyboard.press('x');
    await currentPhoto(page).getByText('已收藏', { exact: true }).waitFor();
    await verifyBytes(path.join(source, '收藏', '2.bmp'), files[1][1]);
    await page.keyboard.press(undoKey);
    await currentPhoto(page).getByText('已收藏', { exact: true }).waitFor({ state: 'hidden' });
    await assert.rejects(fs.stat(path.join(source, '收藏', '2.bmp')), { code: 'ENOENT' });
    await page.keyboard.press('x');
    await currentPhoto(page).getByText('已收藏', { exact: true }).waitFor();

    const groupKeycaps = page.locator('.group-list kbd');
    assert.deepEqual(await groupKeycaps.allTextContents(), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0']);
    await page.getByRole('button', { name: '编辑分组', exact: true }).click();
    const groups = page.getByRole('dialog', { name: '编辑分组' });
    await groups.getByRole('button', { name: '选择文件夹' }).click();
    await groups.getByRole('textbox', { name: '数字 0 的文件夹名' }).fill('小林');
    await groups.getByRole('textbox', { name: '数字 9 的文件夹名' }).fill('小周');
    await groups.getByRole('button', { name: '添加分组' }).click();
    await groups.getByRole('button', { name: '录入分组 11 快捷键' }).click();
    await page.keyboard.press('a');
    await groups.getByRole('textbox', { name: '分组 11 的文件夹名' }).fill('加选');
    await groups.getByRole('button', { name: '保存分组' }).click();
    await groups.waitFor({ state: 'hidden' });
    assert.equal((await groupKeycaps.allTextContents()).at(-1), 'A');
    await page.keyboard.press('0');
    await page.keyboard.press('9');
    await page.keyboard.press('a');
    await upcoming.getByRole('button', { name: '跳至 11.bmp' }).click();
    await verifyCurrent(page, '11.bmp');
    await previous.getByRole('img', { name: '10.bmp' }).waitFor();
    await Promise.all(['小林', '小周', '加选'].map((group) =>
      verifyBytes(path.join(output, group, '2.bmp'), files[1][1])));
    await page.keyboard.press(undoKey);
    await waitFor(async () => !(await fs.stat(path.join(output, '加选', '2.bmp')).catch(() => null)), 'The latest group copy was not undone');
    assert.equal((await fs.stat(path.join(output, '小周', '2.bmp'))).isFile(), true);

    const deleteButton = page.getByRole('button', { name: '删除', exact: true });
    await waitFor(() => deleteButton.isEnabled(), 'The photo operation did not unlock after undo');
    await page.keyboard.press('z');
    await verifyCurrent(page, '12.bmp');
    await assert.rejects(fs.stat(path.join(source, '11.bmp')), { code: 'ENOENT' });
    await verifyBytes(path.join(source, '最近删除', '11.bmp'), files[3][1]);
    assert.deepEqual(await upcoming.getByRole('button').allTextContents(), ['13.bmp', '14.bmp']);
    await page.keyboard.press(undoKey);
    await verifyCurrent(page, '11.bmp');
    await verifyBytes(path.join(source, '11.bmp'), files[3][1]);

    await page.keyboard.press('z');
    await verifyCurrent(page, '12.bmp');
    await page.getByRole('button', { name: '最近删除', exact: true }).click();
    const recents = page.getByRole('main', { name: '最近删除' });
    await recents.getByRole('checkbox', { name: '选择 11.bmp' }).check();
    await recents.getByRole('button', { name: /恢复所选/ }).click();
    await recents.getByText('暂无删除记录', { exact: true }).waitFor();
    await verifyBytes(path.join(source, '11.bmp'), files[3][1]);
    await page.locator('.workflow-undo').click();
    await recents.getByRole('checkbox', { name: '选择 11.bmp' }).waitFor();
    await recents.getByRole('button', { name: '清空最近删除' }).click();
    await page.getByRole('dialog', { name: '清空最近删除' }).getByRole('button', { name: '确认清空' }).click();
    await recents.getByText('暂无删除记录', { exact: true }).waitFor();
    await assert.rejects(fs.stat(path.join(source, '最近删除')), { code: 'ENOENT' });
    await recents.getByRole('button', { name: '返回选片' }).click();
    await verifyCurrent(page, '12.bmp');

    await page.getByRole('button', { name: '快捷键', exact: true }).click();
    const shortcuts = page.getByRole('dialog', { name: '快捷键设置' });
    await shortcuts.getByRole('button', { name: '录入删除快捷键' }).click();
    await page.keyboard.press('1');
    await shortcuts.getByRole('button', { name: '保存', exact: true }).click();
    await shortcuts.getByRole('alert').getByText(/数字键|照片分组/).waitFor();
    await shortcuts.getByRole('button', { name: '录入删除快捷键' }).click();
    await page.keyboard.press('d');
    await shortcuts.getByRole('button', { name: '录入收藏快捷键' }).click();
    await page.keyboard.press('c');
    await shortcuts.getByRole('button', { name: '保存', exact: true }).click();
    await shortcuts.waitFor({ state: 'hidden' });
    assert.match(await page.getByRole('button', { name: '删除', exact: true }).getAttribute('title'), /D/);
    const focused = await page.evaluate(() => document.activeElement?.outerHTML);
    await page.keyboard.press('Shift+/');
    const help = page.getByRole('dialog', { name: '操作说明与快捷键' });
    await help.getByText('双图初筛', { exact: true }).first().waitFor();
    assert.equal(await help.locator('dl > div').filter({ has: page.getByText('删除', { exact: true }) }).locator('kbd').textContent(), 'D');
    assert.equal(await help.locator('dl > div').filter({ has: page.getByText('小林', { exact: true }) }).locator('kbd').textContent(), '0');
    await help.getByRole('tab', { name: '功能与流程说明' }).click();
    await help.getByRole('heading', { name: '先快速初筛，再做多图精选' }).waitFor();
    if (process.env.QUICK_CULL_HELP_SCREENSHOT) await page.screenshot({ path: process.env.QUICK_CULL_HELP_SCREENSHOT });
    await page.keyboard.press('Escape');
    await help.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.activeElement?.outerHTML), focused);
    await page.keyboard.press('z');
    await verifyCurrent(page, '12.bmp');
    await page.keyboard.press('c');
    await currentPhoto(page).getByText('已收藏', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    await page.keyboard.press('ArrowRight');
    await currentPhoto(page).getByTitle('13.bmp', { exact: true }).waitFor();
    await application.close();
    application = undefined;

    const reopened = await startDesktop(profile, source, output);
    application = reopened.application;
    activePage = reopened.page;
    reopened.page.on('pageerror', (failure) => errors.push(failure.message));
    const recent = reopened.page.locator('.start-guide').getByRole('button', { name: /^源照片 / });
    await recent.waitFor();
    await recent.click();
    await verifyCurrent(reopened.page, '13.bmp');
    const upcomingAfterRestart = reopened.page.getByRole('complementary', { name: '后续照片' });
    for (let step = 0; step < 5; step += 1) await reopened.page.keyboard.press('ArrowLeft');
    await verifyCurrent(reopened.page, '1.bmp');
    await upcomingAfterRestart.getByRole('button', { name: '跳至 2.bmp' }).click();
    await verifyCurrent(reopened.page, '2.bmp');
    await currentPhoto(reopened.page).getByText('已收藏', { exact: true }).waitFor();
    await reopened.page.getByRole('button', { name: /归类到小林/ }).waitFor();
    assert.match(await reopened.page.getByRole('button', { name: '删除', exact: true }).getAttribute('title'), /D/);
    await waitFor(() => reopened.page.getByRole('button', { name: '取消收藏', exact: true }).isEnabled(),
      'The restored photo did not become ready for favorite operations');
    await reopened.page.keyboard.press('c');
    await currentPhoto(reopened.page).getByText('已收藏', { exact: true }).waitFor({ state: 'hidden' });

    const groupMenu = reopened.page.locator('details.group-menu').filter({
      has: reopened.page.locator('summary[aria-label="小周 的分组菜单"]'),
    });
    await groupMenu.locator('summary').click();
    await groupMenu.getByRole('button', { name: '在多图精选中打开', exact: true }).click();
    const batch = reopened.page.getByRole('region', { name: '多图精选工作区' });
    const cards = batch.locator('[data-batch-id]');
    await cards.first().waitFor();
    assert.equal(await cards.count(), 4);
    await batch.getByRole('button', { name: '6 张' }).click();
    await waitFor(async () => await cards.count() === 6, 'The six-photo layout did not load');
    if (process.env.QUICK_CULL_BATCH_SCREENSHOT) await reopened.page.screenshot({ path: process.env.QUICK_CULL_BATCH_SCREENSHOT });
    await batch.getByRole('button', { name: '4 张' }).click();
    const first = batch.getByRole('button', { name: /^2\.bmp(?:，|$)/ });
    await first.click();
    await reopened.page.keyboard.press('d');
    await batch.getByRole('button', { name: '2.bmp，待移走', exact: true }).waitFor();
    assert.equal((await fs.stat(path.join(groupSource, '2.bmp'))).isFile(), true);
    await reopened.page.keyboard.press(undoKey);
    await batch.getByRole('button', { name: '2.bmp，已勾选', exact: true }).waitFor();
    await first.click();

    await batch.getByRole('button', { name: 'A.bmp', exact: true }).click();
    await batch.getByRole('button', { name: 'C.bmp', exact: true }).click();
    await waitFor(() => batch.getByRole('button', { name: '确认本组' }).isEnabled(), 'The selected batch could not be confirmed');
    await reopened.page.keyboard.press('Enter');
    await batch.getByText('第 2 组', { exact: true }).waitFor();
    assert.equal(await cards.first().getAttribute('aria-label'), 'D.bmp');
    await verifyBytes(path.join(groupSource, '最近删除', '2.bmp'), files[1][1]);
    await verifyBytes(path.join(groupSource, '最近删除', 'B.bmp'), files[1][1]);
    assert.equal((await fs.stat(path.join(source, '2.bmp'))).isFile(), true);
    assert.equal((await fs.stat(path.join(groupSource, 'A.bmp'))).isFile(), true);
    await batch.getByRole('button', { name: '上一组' }).click();
    await batch.getByText('第 1 组', { exact: true }).waitFor();
    assert.deepEqual(await cards.evaluateAll((elements) => elements.map((element) => element.getAttribute('aria-label'))), ['A.bmp', 'C.bmp']);
    await batch.getByRole('button', { name: '下一组' }).click();
    await batch.getByText('第 2 组', { exact: true }).waitFor();
    await reopened.page.keyboard.press(undoKey);
    await batch.getByText('第 1 组', { exact: true }).waitFor();
    await verifyBytes(path.join(groupSource, '2.bmp'), files[1][1]);
    await verifyBytes(path.join(groupSource, 'B.bmp'), files[1][1]);

    const keepA = batch.getByRole('button', { name: /^A\.bmp(?:，|$)/ });
    if (await keepA.getAttribute('aria-pressed') !== 'true') await keepA.click();
    await batch.getByRole('button', { name: '仅收藏所选' }).click();
    await verifyBytes(path.join(groupSource, '收藏', 'A.bmp'), files[0][1]);
    assert.equal((await fs.stat(path.join(groupSource, 'B.bmp'))).isFile(), true);
    await reopened.page.getByRole('button', { name: '返回源目录' }).click();
    await verifyCurrent(reopened.page, '2.bmp');
    assert.deepEqual(errors, []);
  } catch (failure) {
    if (!activePage) throw failure;
    const state = await activePage.locator('body').innerText().catch(() => 'unavailable');
    throw new Error(`${failure.message}\nDesktop state:\n${state}`, { cause: failure });
  } finally {
    if (application) await application.close();
  }
});

async function dropPath(page, filePath) {
  const session = await page.context().newCDPSession(page);
  try {
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await session.send('Input.dispatchDragEvent', {
        type, x: 240, y: 215, data: { items: [], files: [filePath], dragOperationsMask: 1 },
      });
    }
  } finally {
    await session.detach();
  }
}

test('desktop opens a real drop and resumes staged culling with a pinned reference and EXIF', { timeout: 95000 }, async (t) => {
  const { root: fixture, cleanup } = await createTestRoot('desktop-evolution');
  t.after(cleanup);
  const source = path.join(fixture, 'source');
  const output = path.join(fixture, 'output');
  const profile = path.join(fixture, 'profile');
  const errors = [];
  let application;
  let page;

  try {
    await Promise.all([fs.mkdir(source), fs.mkdir(output), fs.mkdir(profile)]);
    const names = ['A.jpg', 'B.jpg', 'C.jpg', 'D.jpg', 'E.jpg', 'F.jpg', 'G.jpg'];
    const bytes = await Promise.all(names.map((name, index) => sharp({
      create: { width: 900, height: 600, channels: 3, background: { r: 40 + index * 18, g: 55, b: 115 } },
    }).withExif({ IFD2: { ExposureTime: '1/250', FNumber: '14/5', DateTimeOriginal: `2026:11:17 15:34:0${index}` } })
      .jpeg().toBuffer().then(async (data) => {
        await fs.writeFile(path.join(source, name), data);
        return data;
      })));

    ({ application, page } = await startDesktop(profile, source, output));
    page.on('pageerror', (error) => errors.push(error.message));
    await dropPath(page, source);
    await verifyCurrent(page, 'A.jpg');
    await dropPath(page, path.join(source, 'B.jpg'));
    await verifyCurrent(page, 'B.jpg');
    await page.keyboard.press('b');
    const burst = page.getByRole('region', { name: '多图精选工作区' });
    await burst.getByText('第 1/2 页', { exact: true }).waitFor();
    assert.equal(await burst.locator('[data-batch-id]').count(), 6);
    await burst.getByRole('button', { name: '下一组' }).click();
    await burst.getByText('第 2/2 页', { exact: true }).waitFor();
    assert.equal(await burst.locator('[data-batch-id]').count(), 1);
    await page.getByRole('button', { name: '双图初筛', exact: true }).click();
    await verifyCurrent(page, 'B.jpg');
    await page.keyboard.press('p');
    const reference = page.getByRole('region', { name: '锁定参考图', exact: true });
    await reference.getByRole('img', { name: 'A.jpg', exact: true }).waitFor();
    await page.keyboard.press('ArrowRight');
    await verifyCurrent(page, 'C.jpg');
    await reference.getByRole('img', { name: 'A.jpg', exact: true }).waitFor();
    await page.keyboard.press('i');
    await reference.getByText(/1\/250/).waitFor();
    await page.keyboard.press('i');
    await reference.getByText(/1\/250/).waitFor({ state: 'hidden' });
    await page.keyboard.press('Tab');
    await page.keyboard.press('x');
    await verifyBytes(path.join(source, '收藏', 'A.jpg'), bytes[0]);
    await page.keyboard.press('Shift+p');
    await reference.getByRole('img', { name: 'C.jpg', exact: true }).waitFor();
    await verifyCurrent(page, 'D.jpg');
    await fs.rename(path.join(source, 'C.jpg'), path.join(fixture, 'outside-reference.jpg'));
    await reference.waitFor({ state: 'hidden', timeout: 6500 });

    await page.getByRole('button', { name: '编辑分组', exact: true }).click();
    const groups = page.getByRole('dialog', { name: '编辑分组' });
    await groups.getByRole('button', { name: '选择文件夹' }).click();
    await groups.getByRole('textbox', { name: '数字 1 的文件夹名' }).fill('export');
    await groups.getByRole('button', { name: '保存分组' }).click();
    await groups.waitFor({ state: 'hidden' });

    const stageToggle = page.getByRole('button', { name: '暂存模式', exact: true });
    await stageToggle.click();
    await waitFor(async () => await stageToggle.getAttribute('aria-pressed') === 'true', 'Staging did not turn on');
    await verifyCurrent(page, 'D.jpg');
    await page.keyboard.press('1');
    await page.keyboard.press('x');
    await page.keyboard.press('z');
    await page.getByText('待移入最近删除 1 张', { exact: true }).waitFor();
    await verifyCurrent(page, 'E.jpg');
    await page.getByRole('button', { name: '星级选片', exact: true }).click();
    await page.getByText('还有 3 项待提交，返回文件管理执行。', { exact: true }).waitFor();
    await page.keyboard.press(commitKey);
    await page.getByRole('button', { name: '返回文件管理', exact: true }).click();
    await page.getByText('待移入最近删除 1 张', { exact: true }).waitFor();
    await verifyCurrent(page, 'E.jpg');
    await verifyBytes(path.join(source, 'D.jpg'), bytes[3]);
    await assert.rejects(fs.stat(path.join(output, 'export', 'D.jpg')), { code: 'ENOENT' });
    await page.keyboard.press(undoKey);
    await page.getByText('待移入最近删除 0 张', { exact: true }).waitFor();
    await page.keyboard.press('ArrowLeft');
    await verifyCurrent(page, 'D.jpg');
    await waitFor(() => page.getByRole('button', { name: '删除', exact: true }).isEnabled(),
      'The selected frame did not become ready after undo');
    await page.keyboard.press('z');
    await page.getByText('待移入最近删除 1 张', { exact: true }).waitFor();
    await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
    await application.close();
    application = undefined;

    ({ application, page } = await startDesktop(profile, source, output));
    page.on('pageerror', (error) => errors.push(error.message));
    await page.locator('.toolbar').getByRole('button', { name: '打开文件夹', exact: true }).click();
    const recover = page.getByRole('dialog', { name: '恢复上次暂存' });
    await recover.getByRole('button', { name: '恢复上次未提交标记' }).click();
    await recover.waitFor({ state: 'hidden' });
    await page.getByText('待移入最近删除 1 张', { exact: true }).waitFor();
    await page.keyboard.press(commitKey);
    await page.locator('.stage-bar').waitFor({ state: 'hidden' });
    await verifyBytes(path.join(source, '最近删除', 'D.jpg'), bytes[3]);
    await verifyBytes(path.join(source, '收藏', 'D.jpg'), bytes[3]);
    await verifyBytes(path.join(output, 'export', 'D.jpg'), bytes[3]);
    await assert.rejects(fs.stat(path.join(source, 'D.jpg')), { code: 'ENOENT' });
    const rawWithoutPreview = path.join(source, 'H.CR3');
    await fs.writeFile(rawWithoutPreview, Buffer.from('raw thumbnail test fixture'));
    const rawDate = new Date('2026-12-01T00:00:00Z');
    await fs.utimes(rawWithoutPreview, rawDate, rawDate);
    await dropPath(page, rawWithoutPreview);
    await currentPhoto(page).getByText(/内嵌 JPEG|内嵌预览/).waitFor();
    await waitFor(() => page.getByRole('button', { name: '删除', exact: true }).isEnabled(),
      'A RAW file without a preview could not be managed');
    const latePhoto = path.join(source, '0.jpg');
    await fs.writeFile(latePhoto, await sharp({ create: { width: 4, height: 4, channels: 3, background: '#343434' } })
      .withExif({ IFD2: { DateTimeOriginal: '2026:11:30 15:34:00' } }).jpeg().toBuffer());
    await dropPath(page, latePhoto);
    await verifyCurrent(page, '0.jpg');
    await page.getByRole('combobox', { name: '排序方式' }).selectOption('capturedAt');
    await page.getByRole('region', { name: '上一张照片' }).getByRole('img', { name: 'G.jpg', exact: true }).waitFor();
    await verifyCurrent(page, '0.jpg');
    assert.deepEqual(errors, []);
  } catch (failure) {
    const state = page ? await page.locator('body').innerText().catch(() => 'unavailable') : 'unavailable';
    throw new Error(`${failure.message}\nDesktop state:\n${state}`, { cause: failure });
  } finally {
    if (application) {
      await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 2 }); });
      await application.close();
    }
  }
});

test('desktop shares RAW and JPEG stars through three rounds, undo, restart, and original export', { timeout: 100000 }, async (t) => {
  const { root: fixture, cleanup } = await createTestRoot('desktop-stars');
  t.after(cleanup);
  const source = path.join(fixture, 'source');
  const output = path.join(fixture, 'output');
  const profile = path.join(fixture, 'profile');
  const errors = [];
  let application;
  let page;

  async function openSource() {
    ({ application, page } = await startDesktop(profile, source, output));
    page.on('pageerror', (error) => errors.push(error.message));
    await page.locator('.toolbar').getByRole('button', { name: '打开文件夹', exact: true }).click();
  }

  try {
    await Promise.all([fs.mkdir(source), fs.mkdir(output), fs.mkdir(profile)]);
    const files = { 'A.CR3': Buffer.from('RAW without an embedded preview'), 'B0.CR3': Buffer.from('Another RAW without a preview') };
    for (const [index, name] of ['A.JPG', 'B.JPEG', 'B.PNG', 'C.jpg'].entries()) {
      const raster = sharp({ create: { width: 192, height: 128, channels: 3, background: { r: 30 + 40 * index, g: 55, b: 91 } } });
      files[name] = await (name.endsWith('PNG') ? raster.png() : raster.jpeg()).toBuffer();
    }
    await Promise.all(Object.entries(files).map(([name, bytes]) => fs.writeFile(path.join(source, name), bytes)));

    await openSource();
    await verifyCurrent(page, 'A.JPG');
    await page.getByRole('button', { name: '星级选片', exact: true }).click();
    const workflow = page.getByRole('region', { name: '星级选片流程' });
    const format = page.getByRole('combobox', { name: /文件格式|照片格式|浏览格式/ });
    const first = (count) => workflow.getByRole('button', { name: `初筛 ${count}`, exact: true });
    const second = (count) => workflow.getByRole('button', { name: `二筛 ${count}`, exact: true });
    const third = (count) => workflow.getByRole('button', { name: `三筛 ${count}`, exact: true });
    const all = () => workflow.getByRole('button', { name: '全部照片', exact: true });
    await first(5).waitFor();
    await application.evaluate((_electron, folder) => {
      const files = process.getBuiltinModule('node:fs/promises');
      const original = files.readdir;
      const gate = Promise.withResolvers();
      globalThis.ratingRefreshTest = { started: false, release() { files.readdir = original; gate.resolve(); } };
      files.readdir = async (directory, ...args) => {
        if (directory === folder) {
          globalThis.ratingRefreshTest.started = true;
          await gate.promise;
        }
        return original(directory, ...args);
      };
    }, await fs.realpath(source));
    try {
      await page.evaluate(() => { window.ratingRefreshTest = window.photos.refreshFolder(); });
      await waitFor(() => application.evaluate(() => globalThis.ratingRefreshTest.started), 'The refresh did not enter the main process');
      await page.keyboard.press('1');
      await page.getByText('正在刷新文件夹，请稍候再试。', { exact: true }).waitFor();
      assert.equal(await page.getByText(/标记 1 星失败/u).count(), 0);
      await first(5).waitFor();
    } finally {
      await application.evaluate(() => globalThis.ratingRefreshTest.release());
      await page.evaluate(async () => { await window.ratingRefreshTest; delete window.ratingRefreshTest; });
    }
    await page.keyboard.press('ArrowRight');
    await verifyCurrent(page, 'B.JPEG');
    await page.keyboard.press('ArrowRight');
    await verifyCurrent(page, 'B.PNG');
    await format.selectOption('jpg');
    await verifyCurrent(page, 'C.jpg');
    await format.selectOption('raw');
    await currentPhoto(page).getByTitle('B0.CR3').waitFor();
    await format.selectOption('jpg');
    await verifyCurrent(page, 'C.jpg');
    await format.selectOption('raw');
    await currentPhoto(page).getByTitle('B0.CR3').waitFor();
    await page.locator('.toolbar').getByRole('button', { name: '上一张', exact: true }).click();
    await currentPhoto(page).getByTitle('A.CR3').waitFor();
    await first(2).waitFor();
    await application.evaluate((_electron, target) => {
      const files = process.getBuiltinModule('node:fs/promises');
      const original = files.lstat;
      const gate = Promise.withResolvers();
      globalThis.ratingKeyGate = { started: false, release() { files.lstat = original; gate.resolve(); } };
      files.lstat = async (file, ...args) => {
        if (file === target) {
          globalThis.ratingKeyGate.started = true;
          await gate.promise;
        }
        return original(file, ...args);
      };
    }, await fs.realpath(path.join(source, 'A.CR3')));
    try {
      await page.keyboard.press('1');
      await waitFor(() => application.evaluate(() => globalThis.ratingKeyGate.started), 'The first star press was not in flight');
      await page.keyboard.press('1');
      await page.getByText('上一条评级还在处理，这次按键未执行。', { exact: true }).waitFor();
    } finally {
      await application.evaluate(() => globalThis.ratingKeyGate.release());
    }
    await second(1).waitFor();
    await first(1).waitFor();
    await currentPhoto(page).getByTitle('B0.CR3').waitFor();

    await all().click();
    await format.selectOption('jpg');
    const ratingFilter = workflow.getByRole('combobox', { name: '按星级筛选' });
    await ratingFilter.selectOption('1');
    await verifyCurrent(page, 'A.JPG');
    await second(1).waitFor();
    await first(2).click();
    await verifyCurrent(page, 'B.JPEG');
    await page.keyboard.press('1');
    await verifyCurrent(page, 'C.jpg');
    await page.keyboard.press('1');
    await first(0).waitFor();
    const showAllFormats = page.getByRole('button', { name: '显示全部格式', exact: true });
    await waitFor(() => showAllFormats.evaluate((button) => button.classList.contains('button--primary')),
      'Showing all formats was not primary while RAW-only candidates remained');
    await second(3).click();
    await page.getByRole('button', { name: '多图精选', exact: true }).click();

    const grid = page.getByRole('group', { name: '当前组照片' });
    const aCard = grid.getByRole('button', { name: 'A.JPG', exact: true });
    await aCard.focus();
    await page.keyboard.press('Space');
    await grid.getByRole('button', { name: 'A.JPG，已勾选', exact: true }).waitFor();
    const batchView = page.getByRole('region', { name: '多图精选工作区' });
    await batchView.getByRole('button', { name: '4 张', exact: true }).focus();
    await page.keyboard.press('Tab');
    assert.equal(await batchView.getByRole('button', { name: '6 张', exact: true }).evaluate((button) => button === document.activeElement), true);
    await page.keyboard.press('ArrowRight');
    assert.equal(await grid.getByRole('button', { name: 'B.JPEG', exact: true }).evaluate((button) => button === document.activeElement), true);
    await page.keyboard.press('Space');
    await grid.getByRole('button', { name: 'B.JPEG，已勾选', exact: true }).waitFor();
    const confirm = page.getByRole('button', { name: '确认本组', exact: true });
    await confirm.click();
    await third(2).waitFor();
    await second(0).waitFor();
    await page.locator('.workflow-undo').click();
    await second(3).waitFor();
    await grid.getByRole('button', { name: 'A.JPG，已勾选', exact: true }).waitFor();
    await confirm.click();
    await third(2).click();
    await page.getByRole('button', { name: '双图对比', exact: true }).click();
    await verifyCurrent(page, 'A.JPG');
    await workflow.getByRole('button', { name: /确认定稿/ }).click();
    await verifyCurrent(page, 'B.JPEG');
    await workflow.getByRole('button', { name: '保留 2 星', exact: true }).click();
    await third(0).waitFor();
    await showAllFormats.waitFor();
    assert.equal(await showAllFormats.evaluate((button) => button.classList.contains('button--primary')), false);
    await all().click();
    await ratingFilter.selectOption('3');
    await verifyCurrent(page, 'A.JPG');
    await workflow.getByRole('button', { name: '评为 2 星', exact: true }).click();
    await page.getByRole('heading', { name: '没有符合条件的照片', exact: true }).waitFor();
    await page.locator('.workflow-undo').click();
    await verifyCurrent(page, 'A.JPG');
    assert.equal(await ratingFilter.inputValue(), '3');
    await page.getByRole('button', { name: '多图精选', exact: true }).click();
    await batchView.waitFor();
    await dropPath(page, path.join(source, 'B0.CR3'));
    await currentPhoto(page).getByTitle('B0.CR3').waitFor();
    assert.equal(await ratingFilter.inputValue(), 'all');
    assert.equal(await format.inputValue(), 'raw');
    await format.selectOption('jpg');
    await ratingFilter.selectOption('3');
    await verifyCurrent(page, 'A.JPG');
    await dropPath(page, source);
    await verifyCurrent(page, 'A.JPG');
    assert.equal(await ratingFilter.inputValue(), '3');
    assert.equal(await format.inputValue(), 'jpg');
    await page.getByRole('button', { name: '返回文件管理', exact: true }).click();
    await verifyCurrent(page, 'A.JPG');
    await page.keyboard.press('ArrowRight');
    await verifyCurrent(page, 'B.JPEG');
    await page.keyboard.press('ArrowRight');
    await verifyCurrent(page, 'B.PNG');
    await page.getByRole('button', { name: '星级选片', exact: true }).click();
    await verifyCurrent(page, 'A.JPG');

    await application.close();
    application = undefined;
    await openSource();
    await page.getByRole('button', { name: '返回文件管理', exact: true }).waitFor();
    await verifyCurrent(page, 'A.JPG');
    assert.equal(await page.getByRole('combobox', { name: /文件格式|照片格式|浏览格式/ }).inputValue(), 'jpg');
    assert.equal(await page.getByRole('combobox', { name: '按星级筛选' }).inputValue(), '3');
    if (process.env.QUICK_CULL_STAR_SCREENSHOT) {
      await page.screenshot({ path: process.env.QUICK_CULL_STAR_SCREENSHOT });
    }

    const exportDialog = page.getByRole('dialog', { name: '导出原图', exact: true });
    const unavailableSource = path.join(fixture, 'temporarily-unavailable');
    await fs.rename(source, unavailableSource);
    try {
      await page.getByRole('button', { name: '导出原图', exact: true }).click();
      await exportDialog.getByText('无法读取导出预览', { exact: true }).waitFor();
    } finally {
      await fs.rename(unavailableSource, source);
    }
    await exportDialog.getByRole('button', { name: '重试导出预览', exact: true }).click();
    await exportDialog.getByText('命中 1 张 · 可导出 2 个文件 · 跳过 0 张', { exact: true }).waitFor();
    await exportDialog.getByLabel('原件格式').selectOption('raw');
    await exportDialog.getByText('命中 1 张 · 可导出 1 个文件 · 跳过 0 张', { exact: true }).waitFor();
    await exportDialog.getByRole('button', { name: '选择文件夹并导出' }).click();
    await exportDialog.getByText('完成 1 张 · 失败 0 张', { exact: true }).waitFor();
    await exportDialog.getByText('本次跳过 0 张 · 新复制 1 个文件 · 复用 0 个文件', { exact: true }).waitFor();
    await exportDialog.getByLabel('匹配方式').selectOption('at-least');
    await exportDialog.getByLabel('星级').selectOption('1');
    await exportDialog.getByText('命中 3 张 · 可导出 1 个文件 · 跳过 2 张', { exact: true }).waitFor();
    await exportDialog.getByRole('button', { name: '选择文件夹并导出' }).click();
    const reused = exportDialog.getByText('本次跳过 2 张 · 新复制 0 个文件 · 复用 1 个文件', { exact: true });
    await reused.waitFor();
    await application.evaluate(({ dialog }) => {
      dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
    });
    await exportDialog.getByRole('button', { name: '选择文件夹并导出' }).click();
    await reused.waitFor();
    await verifyBytes(path.join(output, 'A.CR3'), files['A.CR3']);
    assert.deepEqual(await fs.readdir(output), ['A.CR3']);
    assert.deepEqual((await fs.readdir(source)).sort(), Object.keys(files).sort());
    await Promise.all(Object.entries(files).map(([name, bytes]) => verifyBytes(path.join(source, name), bytes)));
    assert.deepEqual(errors, []);
  } catch (failure) {
    const state = page ? await page.locator('body').innerText().catch(() => 'unavailable') : 'unavailable';
    throw new Error(`${failure.message}\nDesktop state:\n${state}`, { cause: failure });
  } finally {
    if (application) await application.close();
  }
});

test('desktop refreshes a live folder, keeps the right frame, and can keep one photo from a batch', { timeout: 85000 }, async (t) => {
  const { root: fixture, cleanup } = await createTestRoot('desktop-live-watch');
  t.after(cleanup);
  const source = path.join(fixture, 'Images');
  const output = path.join(fixture, 'Output');
  let application;
  let page;
  try {
    await Promise.all([fs.mkdir(source), fs.mkdir(output)]);
    const files = Object.fromEntries([...`ABCDEFGH`].map((name, index) => [`${name}.bmp`, bitmap(40 + index * 23)]));
    await Promise.all(Object.entries(files).map(([name, bytes]) => fs.writeFile(path.join(source, name), bytes)));
    ({ application, page } = await startDesktop(path.join(fixture, 'profile'), source, output));
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.getByRole('heading', { name: '开始选图' }).waitFor();
    if (process.env.QUICK_CULL_START_SCREENSHOT) await page.screenshot({ path: process.env.QUICK_CULL_START_SCREENSHOT });
    await page.keyboard.press(openKey);
    await verifyCurrent(page, 'A.bmp');
    await page.keyboard.press('ArrowRight');
    await verifyCurrent(page, 'B.bmp');

    const sides = [page.getByRole('complementary', { name: '照片分组' }), page.getByRole('complementary', { name: '后续照片' })];
    const viewport = currentPhoto(page).locator('.preview-viewport');
    await page.keyboard.press('f');
    for (const side of sides) await side.waitFor({ state: 'hidden' });
    await page.keyboard.press('r');
    await waitFor(async () => await viewport.getAttribute('data-rotation') === '90', 'The active preview did not rotate');
    await verifyBytes(path.join(source, 'B.bmp'), files['B.bmp']);
    await page.keyboard.press('Shift+r');
    await waitFor(async () => await viewport.getAttribute('data-rotation') === '0', 'The reverse rotation did not restore the preview');
    await page.keyboard.press('Space');
    await waitFor(async () => await viewport.getAttribute('data-zoom-base') === 'pixels', 'Space did not switch to 100%');
    await page.keyboard.press('Space');
    await waitFor(async () => await viewport.getAttribute('data-zoom-base') === 'fit', 'Space did not switch back to fit');
    const left = page.getByRole('region', { name: '上一张照片' });
    await left.getByRole('img', { name: 'A.bmp' }).waitFor();
    await page.keyboard.press('Shift+z');
    await verifyBytes(path.join(source, '最近删除', 'A.bmp'), files['A.bmp']);
    await verifyCurrent(page, 'B.bmp');
    await left.getByRole('img', { name: 'C.bmp' }).waitFor();
    await page.keyboard.press(undoKey);
    await verifyCurrent(page, 'A.bmp');
    await page.keyboard.press('ArrowRight');
    await verifyCurrent(page, 'B.bmp');
    await page.keyboard.press('Backslash');
    for (const side of sides) await side.waitFor();

    await page.getByRole('button', { name: '编辑分组' }).click();
    const groupDialog = page.getByRole('dialog', { name: '编辑分组' });
    await groupDialog.getByRole('button', { name: '选择文件夹' }).click();
    await groupDialog.getByRole('textbox', { name: '数字 1 的文件夹名' }).fill('First');
    await groupDialog.getByRole('textbox', { name: '数字 2 的文件夹名' }).fill('Second');
    await groupDialog.getByRole('button', { name: '保存分组' }).click();
    await groupDialog.waitFor({ state: 'hidden' });
    const autoAdvance = page.getByRole('checkbox', { name: '归类后自动下一张' });
    await autoAdvance.click();
    await waitFor(() => autoAdvance.isChecked(), 'The automatic advance preference did not save');
    await page.keyboard.press('1');
    await verifyBytes(path.join(output, 'First', 'B.bmp'), files['B.bmp']);
    await verifyCurrent(page, 'C.bmp');
    await page.keyboard.press('Shift+2');
    await verifyBytes(path.join(output, 'Second', 'C.bmp'), files['C.bmp']);
    await verifyCurrent(page, 'C.bmp');

    await fs.writeFile(path.join(source, 'C2.bmp'), bitmap(201));
    await page.keyboard.press(refreshKey);
    await sides[1].getByRole('button', { name: '跳至 C2.bmp' }).waitFor();
    await verifyCurrent(page, 'C.bmp');
    const hide = page.getByRole('button', { name: '隐藏已归类/已收藏' });
    await hide.click();
    await verifyCurrent(page, 'C2.bmp');
    await hide.click();

    await page.getByRole('button', { name: '选片设置', exact: true }).click();
    const preferences = page.getByRole('dialog', { name: '选片设置' });
    await preferences.getByRole('checkbox', { name: '自动刷新外部变动' }).check();
    await preferences.getByRole('checkbox', { name: '显示底部快捷键提示' }).uncheck();
    await preferences.getByRole('button', { name: '保存设置' }).click();
    await preferences.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.shortcut-hints').count(), 0);
    await fs.writeFile(path.join(source, 'D2.bmp'), bitmap(215));
    await sides[1].getByRole('button', { name: '跳至 D2.bmp' }).waitFor();
    await verifyCurrent(page, 'C2.bmp');

    await application.evaluate(({ Menu, shell }) => {
      globalThis.verifiedContext = [];
      shell.showItemInFolder = (file) => globalThis.verifiedContext.push(['reveal', file]);
      shell.openPath = async (file) => { globalThis.verifiedContext.push(['open', file]); return ''; };
      Menu.buildFromTemplate = (template) => ({
        popup: ({ callback }) => { template[globalThis.verifiedContext.length].click(); callback(); },
      });
    });
    await viewport.click({ button: 'right' });
    await waitFor(async () => (await application.evaluate(() => globalThis.verifiedContext)).length === 1,
      'The image context menu did not reveal the verified original');
    await viewport.click({ button: 'right' });
    await waitFor(async () => (await application.evaluate(() => globalThis.verifiedContext)).length === 2,
      'The image context menu did not open the verified original');
    const imagePath = await fs.realpath(path.join(source, 'C2.bmp'));
    assert.deepEqual(await application.evaluate(() => globalThis.verifiedContext), [['reveal', imagePath], ['open', imagePath]]);

    await page.getByRole('button', { name: '多图精选', exact: true }).click();
    const batch = page.getByRole('region', { name: '多图精选工作区' });
    const cards = batch.locator('[data-batch-id]');
    await cards.first().waitFor();
    const groupZoom = batch.getByRole('group', { name: '整组缩放' });
    await groupZoom.getByRole('button', { name: '100%', exact: true }).click();
    await waitFor(async () => await batch.locator('[data-zoom-base="pixels"]').count() === await cards.count(),
      'Every current group photo did not reach 100%');
    await groupZoom.getByRole('button', { name: '适应窗格', exact: true }).click();
    const groupNames = await cards.evaluateAll((items) => items.map((card) => card.getAttribute('aria-label')));
    assert.equal(groupNames.length, 4);
    const winner = groupNames[1];
    const others = groupNames.filter((name) => name !== winner);
    await batch.getByRole('button', { name: winner, exact: true }).dblclick();
    for (const name of others) await waitFor(async () => Boolean(await fs.stat(path.join(source, '最近删除', name)).catch(() => null)),
      `The other photo ${name} was not moved`);
    await batch.getByText('第 2 组', { exact: true }).waitFor();
    assert.equal((await fs.stat(path.join(source, winner))).isFile(), true);
    await page.keyboard.press(undoKey);
    await batch.getByText('第 1 组', { exact: true }).waitFor();
    for (const name of others) assert.equal((await fs.stat(path.join(source, name))).isFile(), true);
    assert.deepEqual(errors, []);
  } catch (failure) {
    const state = page ? await page.locator('body').innerText().catch(() => 'unavailable') : 'unavailable';
    throw new Error(`${failure.message}\nDesktop state:\n${state}`, { cause: failure });
  } finally {
    if (application) await application.close();
  }
});
