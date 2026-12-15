// launches vite dev server hidden in the background and opens studio manager once ready
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const PORT = 5173;
const STUDIO_URL = `http://localhost:${PORT}/#/manage`;

function isServerUp() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${PORT}/`, (res) => {
      res.resume();
      resolve(true);
    });
    req.setTimeout(400, () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

function openBrowser(url) {
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/c', 'start', '', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref();
  } else {
    const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
    spawn(cmd, [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

function resolveLogPath() {
  try {
    const { loadEnvConfig } = require('./lib/media-store.cjs');
    const { mediaRoot } = loadEnvConfig();
    fs.mkdirSync(mediaRoot, { recursive: true });
    return path.join(mediaRoot, 'studio.log');
  } catch {
    return path.join(PROJECT_ROOT, 'studio.log');
  }
}

async function main() {
  if (await isServerUp()) {
    openBrowser(STUDIO_URL);
    return;
  }

  const viteBin = path.join(PROJECT_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const logFd = fs.openSync(resolveLogPath(), 'w');

  const child = spawn(process.execPath, [viteBin, '--port', String(PORT)], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, STUDIO_AUTO_EXIT: '1' },
    detached: true,
    windowsHide: true,
    stdio: ['ignore', logFd, logFd],
  });
  child.unref();
  fs.closeSync(logFd);

  // wait until vite accepts connections, then open the studio tab immediately
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await isServerUp()) {
      openBrowser(STUDIO_URL);
      return;
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  // fallback: open anyway so user sees any browser error
  openBrowser(STUDIO_URL);
}

main().catch(() => process.exit(1));
