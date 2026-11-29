import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { createServer } from 'vite';

const directory = fileURLToPath(new URL('../', import.meta.url));
const server = await createServer({ root: directory });
let child;
const closeElectron = () => child?.kill();

try {
  await server.listen();
  server.printUrls();
  child = spawn(electron, [...process.argv.slice(2), '.'], {
    cwd: directory,
    stdio: 'inherit',
    env: { ...process.env, VITE_DEV_SERVER_URL: server.resolvedUrls.local[0] },
    windowsHide: true,
  });
  process.once('SIGINT', closeElectron);
  process.once('SIGTERM', closeElectron);
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (status) => resolve(status ?? 0));
  });
} finally {
  process.removeListener('SIGINT', closeElectron);
  process.removeListener('SIGTERM', closeElectron);
  await server.close();
}
