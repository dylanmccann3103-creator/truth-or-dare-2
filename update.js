// Self-updater: run by start.bat/start.sh before the server. Never blocks startup on failure.
// shortcut: keeps data/, node binaries and start scripts as-is (they can be locked while running); re-download the zip for those.
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const REPO = 'dylanmccann3103-creator/truth-or-dare-2';
const ROOT = __dirname;
const SKIP = new Set(['data', 'node.exe', 'node-arm64', 'node-x64', 'start.bat', 'start.sh', 'start.command']);
const num = v => v.replace(/^v/, '').split('.').map(Number);
const newer = (a, b) => { const [x, y] = [num(a), num(b)]; for (let i = 0; i < 3; i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0; } return false; };

(async () => {
  if (process.env.SKIP_UPDATE) return;
  const cur = require('./package.json').version;
  const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { 'User-Agent': 'truth-or-dare-2-updater' }, signal: AbortSignal.timeout(6000),
  });
  if (!r.ok) return;
  const rel = await r.json();
  if (!newer(rel.tag_name, cur)) return console.log(` Up to date (v${cur}).`);
  const asset = (rel.assets || []).find(a => a.name === 'truth-or-dare-2.zip');
  if (!asset) return;
  console.log(` Updating v${cur} -> ${rel.tag_name} ...`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tod2-'));
  try {
    const zip = path.join(tmp, 'u.zip');
    fs.writeFileSync(zip, Buffer.from(await (await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(120000) })).arrayBuffer()));
    // Windows 10+ ships bsdtar (reads zip); mac/linux have unzip
    if (process.platform === 'win32') execFileSync('tar', ['-xf', zip, '-C', tmp]);
    else execFileSync('unzip', ['-q', zip, '-d', tmp]);
    const src = path.join(tmp, 'truth-or-dare-2');
    if (!fs.existsSync(path.join(src, 'server.js'))) throw new Error('bad zip');
    for (const name of fs.readdirSync(src)) {
      if (SKIP.has(name)) continue;
      fs.rmSync(path.join(ROOT, name), { recursive: true, force: true });
      fs.cpSync(path.join(src, name), path.join(ROOT, name), { recursive: true });
    }
    console.log(` Updated to ${rel.tag_name}.`);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch(e => console.log(' Update check skipped:', e.message));
