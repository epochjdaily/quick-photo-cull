const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { _electron: electron } = require('playwright');
const { createTestRoot } = require('../tests/test-temp.cjs');

const project = path.resolve(__dirname, '..');
const currentImage = '.preview-panel--current .preview-image';
const targets = { first: 2000, warmP95: 80 };

function waitForReadyPreview(page, previousName) {
  return page.evaluate(({ selector, previous }) => new Promise((resolve, reject) => {
    const deadline = performance.now() + 15000;
    function check() {
      if (performance.now() > deadline) {
        reject(new Error('切图后未出现可操作的新照片。'));
        return;
      }
      const image = document.querySelector(selector);
      const action = document.querySelector('.toolbar button[aria-label="删除"]');
      if (!image?.complete || !image.naturalWidth || image.alt === previous || !image.getClientRects().length || !action || action.disabled) {
        requestAnimationFrame(check);
        return;
      }
      requestAnimationFrame((now) => {
        resolve({ name: image.alt, milliseconds: now - window.previewBenchStarted });
      });
    }
    requestAnimationFrame(check);
  }), { selector: currentImage, previous: previousName });
}

async function step(page, key, previousName) {
  await page.evaluate((expected) => {
    window.addEventListener('keydown', function stamp(event) {
      if (event.key !== expected) return;
      window.previewBenchStarted = performance.now();
      window.removeEventListener('keydown', stamp, true);
    }, true);
  }, key);
  await page.keyboard.press(key);
  return waitForReadyPreview(page, previousName);
}

async function benchmark() {
  const [sampleFolder, option] = process.argv.slice(2);
  if (!sampleFolder || (option && option !== '--verify') || process.argv.length > 4) {
    throw new Error('用法 npm run bench:preview -- "照片样本目录" [--verify]');
  }
  const source = await fs.realpath(sampleFolder);
  const sourceEntries = await fs.readdir(source, { withFileTypes: true });
  const jpegCount = sourceEntries.filter((entry) => entry.isFile() && /\.jpe?g$/i.test(entry.name)).length;
  if (jpegCount < 2) throw new Error('样本目录至少需要两张 JPEG。');
  const fixture = await createTestRoot('preview-benchmark');
  let app;
  try {
    const packaged = process.env.QUICK_CULL_ELECTRON_EXECUTABLE;
    const args = [`--user-data-dir=${fixture.root}`];
    if (!packaged) args.push(project);
    app = await electron.launch({ executablePath: packaged || require('electron'), cwd: project, args });
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async (window) => {
        await window.webContents.executeJavaScript('window.previewBenchStarted = performance.now()');
        return { canceled: false, filePaths: [folder] };
      };
    }, source);
    const page = await app.firstWindow();
    await page.getByRole('button', { name: '打开文件夹', exact: true }).first().click();
    const first = await waitForReadyPreview(page, null);

    let previous = (await step(page, 'ArrowRight', first.name)).name;
    const samples = [];
    for (let index = 0; index < 40; index++) {
      const frame = await step(page, index % 2 ? 'ArrowRight' : 'ArrowLeft', previous);
      samples.push(frame.milliseconds);
      previous = frame.name;
    }

    samples.sort((a, b) => a - b);
    const warmP95 = samples[Math.ceil(samples.length * 0.95) - 1];
    console.log(JSON.stringify({ platform: `${process.platform} ${process.arch}`, cpu: os.cpus()[0]?.model,
      jpegCount, firstPreviewMs: Math.round(first.milliseconds), warmSwitchP95Ms: Math.round(warmP95), samples: samples.length }, null, 2));
    if (option === '--verify' && (first.milliseconds > targets.first || warmP95 > targets.warmP95)) {
      process.exitCode = 1;
    }
  } finally {
    try { await app?.close(); }
    finally { await fixture.cleanup(); }
  }
}

benchmark().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
