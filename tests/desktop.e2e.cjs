const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { _electron: electron } = require('playwright');

const projectRoot = path.resolve(__dirname, '..');
const undoKey = process.platform === 'darwin' ? 'Meta+z' : 'Control+z';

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
        filePaths: [options.title.includes('输出') ? folders.output : folders.source],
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

test('desktop culls, restores, groups, and compares a selected batch', { timeout: 100000 }, async () => {
  const fixture = await fs.mkdtemp(path.join(projectRoot, '.desktop-test-'));
  assert.equal(path.dirname(fixture), projectRoot);
  assert.match(path.basename(fixture), /^\.desktop-test-/);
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
    await page.keyboard.press('z');
    await verifyCurrent(page, '12.bmp');
    await page.keyboard.press('c');
    await currentPhoto(page).getByText('已收藏', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    await application.close();
    application = undefined;

    const reopened = await startDesktop(profile, source, output);
    application = reopened.application;
    activePage = reopened.page;
    reopened.page.on('pageerror', (failure) => errors.push(failure.message));
    await reopened.page.keyboard.press('Control+o');
    await verifyCurrent(reopened.page, '1.bmp');
    await reopened.page.keyboard.press('ArrowRight');
    await verifyCurrent(reopened.page, '2.bmp');
    await currentPhoto(reopened.page).getByText('已收藏', { exact: true }).waitFor();
    await reopened.page.getByRole('button', { name: /归类到小林/ }).waitFor();
    assert.match(await reopened.page.getByRole('button', { name: '删除', exact: true }).getAttribute('title'), /D/);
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
    await fs.rm(fixture, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});
