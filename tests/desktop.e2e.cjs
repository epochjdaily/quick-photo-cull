const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { _electron: electron } = require('playwright');

const projectRoot = path.resolve(__dirname, '..');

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

test('desktop compares, zooms, copies, recycles, and persists settings', { timeout: 80000 }, async () => {
  const fixture = await fs.mkdtemp(path.join(projectRoot, '.desktop-test-'));
  assert.equal(path.dirname(fixture), projectRoot);
  assert.match(path.basename(fixture), /^\.desktop-test-/);
  const source = path.join(fixture, '源照片');
  const output = path.join(fixture, '输出');
  const profile = path.join(fixture, 'profile');
  let application;
  let activePage;
  try {
    await Promise.all([fs.mkdir(source), fs.mkdir(output), fs.mkdir(profile)]);
    const names = ['1.bmp', '2.bmp', '10.bmp', '11.bmp', '12.bmp', '13.bmp', '14.bmp'];
    const files = names.map((name, index) => [name, bitmap(50 + 22 * index)]);
    await Promise.all(files.map(([name, bytes]) => fs.writeFile(path.join(source, name), bytes)));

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
    await page.getByRole('button', { name: '编辑数字分组' }).click();
    const groups = page.getByRole('dialog', { name: '编辑数字分组' });
    await groups.getByRole('button', { name: '选择文件夹' }).click();
    await groups.getByRole('textbox', { name: '数字 0 的文件夹名' }).fill('小林');
    await groups.getByRole('textbox', { name: '数字 9 的文件夹名' }).fill('小周');
    await groups.getByRole('button', { name: '保存分组' }).click();
    await groups.waitFor({ state: 'hidden' });
    await page.keyboard.press('0');
    await page.keyboard.press('9');
    await upcoming.getByRole('button', { name: '跳至 11.bmp' }).click();
    await verifyCurrent(page, '11.bmp');
    await previous.getByRole('img', { name: '10.bmp' }).waitFor();
    for (const group of ['小林', '小周']) {
      const copyPath = path.join(output, group, '2.bmp');
      await waitFor(async () => (await fs.stat(copyPath).catch(() => null))?.size === files[1][1].length,
        `No complete copy in ${group}`);
      assert.deepEqual(await fs.readFile(copyPath), files[1][1]);
    }

    await page.keyboard.press('Control+z');
    await verifyCurrent(page, '11.bmp');
    assert.equal((await fs.stat(path.join(source, '11.bmp'))).isFile(), true);
    await page.keyboard.press('z');
    await verifyCurrent(page, '12.bmp');
    await assert.rejects(fs.stat(path.join(source, '11.bmp')), { code: 'ENOENT' });
    assert.deepEqual(await upcoming.getByRole('button').allTextContents(), ['13.bmp', '14.bmp']);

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
    await reopened.page.keyboard.press('Control+o');
    await verifyCurrent(reopened.page, '1.bmp');
    await reopened.page.keyboard.press('ArrowRight');
    await verifyCurrent(reopened.page, '2.bmp');
    await currentPhoto(reopened.page).getByText('已收藏', { exact: true }).waitFor();
    await reopened.page.getByRole('button', { name: /归类到小林/ }).waitFor();
    assert.match(await reopened.page.getByRole('button', { name: '删除', exact: true }).getAttribute('title'), /D/);
    await reopened.page.keyboard.press('c');
    await currentPhoto(reopened.page).getByText('已收藏', { exact: true }).waitFor({ state: 'hidden' });
  } catch (failure) {
    if (activePage) failure.message += `\nDesktop state: ${await activePage.locator('body').innerText().catch(() => 'unavailable')}`;
    throw failure;
  } finally {
    if (application) await application.close();
    await fs.rm(fixture, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});
