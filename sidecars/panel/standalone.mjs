/**
 * 脱离 Antigravity 单独运行面板（本地调试，或在 Antigravity IDE / 浏览器里查看）。
 *   node standalone.mjs [端口，默认 47800] [--project <项目绝对路径>]
 * 打开 http://127.0.0.1:<端口>/ 即可；没有宿主时「发给协调者」「打开文件」不可用。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const port = Number(args.find((a) => /^\d+$/.test(a))) || 47800;
const pi = args.indexOf('--project');
const project = pi >= 0 ? args[pi + 1] : '';

const sdkCandidates = [
  process.env.SIDECAR_SDK_DIR,
  join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk'),
  join(homedir(), '.gemini', 'config', 'node_modules', 'sidecar_sdk'),
].filter(Boolean);
const sdk = sdkCandidates.find((d) => existsSync(join(d, 'register_loader.js')));
if (!sdk) {
  console.error('找不到 Antigravity 的 sidecar_sdk（可设置 SIDECAR_SDK_DIR）');
  process.exit(1);
}

const token = randomBytes(12).toString('hex');
const child = spawn(process.execPath, ['--import', pathToFileURL(join(sdk, 'register_loader.js')).href, join(HERE, 'main.mjs')], {
  cwd: HERE,
  stdio: 'inherit',
  env: {
    ...process.env,
    ANTIGRAVITY_LS_ADDRESS: 'standalone.invalid',
    ANTIGRAVITY_CSRF_TOKEN: 'standalone',
    ANTIGRAVITY_SIDECAR_WEB_PORT: String(port),
    ANTIGRAVITY_SIDECAR_UI_TOKEN: token,
  },
});
const q = new URLSearchParams({ token });
if (project) q.set('project', project);
console.log(`[cc-for-agy-panel] http://127.0.0.1:${port}/?${q}`);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill());
child.on('exit', (code) => process.exit(code ?? 0));
