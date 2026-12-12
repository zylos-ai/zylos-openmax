import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { zylosDir } from './sandbox.js';

export function coreScript(name) {
  const file = path.join(zylosDir(), '.claude/skills/comm-bridge/scripts', name);
  try {
    fs.lstatSync(file);
  } catch (error) {
    // Access errors and broken links must never enable the legacy upgrader.
    if (error.code === 'ENOENT') return null;
  }
  return file;
}

function run(file, input = '') {
  return new Promise(resolve => {
    const child = execFile(process.execPath, [file], { timeout: 30000, maxBuffer: 65536 },
      (error, stdout, stderr) => resolve({ error, stdout, stderr }));
    // Core may exit before reading stdin, e.g. on identity rejection.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export async function sendCoreNotice(file, text) {
  if (Buffer.byteLength(text) > 65536 || text.includes('\0')) return 'invalid';
  const { error, stderr } = await run(file, text);
  if (!error) return 'sent';
  switch (stderr.trim()) {
    case 'INVALID_ARGS': return 'invalid';
    case 'COMPONENT_IDENTITY_REQUIRED':
    case 'COMPONENT_IDENTITY_INVALID': return 'forbidden';
    default: return 'failed';
  }
}

export async function requestCoreUpgrade(file) {
  const { error, stdout } = await run(file);
  try {
    const result = JSON.parse(stdout);
    if (!error && result?.ok === true) return 'accepted';
    if (result?.ok === false && result.code === 'AUTO_UPGRADE_DISABLED') return 'disabled';
  } catch { /* Never log script output. */ }
  return 'failed';
}
