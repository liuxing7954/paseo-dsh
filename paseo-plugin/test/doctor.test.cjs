'use strict';
// 离线验证 doctor 对 DSH 版本线的判断：只伪造 CLI，不碰真实 ~/.dsh。
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const pluginDir = path.resolve(__dirname, '..');
const cli = path.join(pluginDir, 'bin', 'paseo-dsh.mjs');

function writeExecutable(filename, text) {
  fs.writeFileSync(filename, text, { mode: 0o755 });
  fs.chmodSync(filename, 0o755);
}

function doctorOutput(t, version) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-doctor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fakeDsh = path.join(dir, 'fake-dsh');
  const fakePaseo = path.join(dir, 'fake-paseo');
  writeExecutable(fakeDsh, [
    '#!/usr/bin/env node',
    `process.stdout.write(${JSON.stringify(`${version}\n`)})`,
    '',
  ].join('\n'));
  writeExecutable(fakePaseo, [
    '#!/usr/bin/env node',
    'process.stdout.write("1.0.0\\n")',
    '',
  ].join('\n'));
  const result = spawnSync(process.execPath, [cli, 'doctor'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      DSH_HOME: path.join(dir, 'dsh-home'),
      DSH_PASEO_PROFILE: 'paseo',
      DSH_BINARY: fakeDsh,
      PASEO_CLI: fakePaseo,
    },
  });
  assert.equal(result.error, undefined);
  // 缺 profile 会让整体退出码为 1；这里只看已经输出的 DSH 版本判断行。
  const clean = (result.stdout ?? '').replace(/\u001b\[[0-9;]*m/g, '');
  assert.match(clean, /paseo-dsh doctor/);
  return clean;
}

test('doctor 把 0.4.0-rc.1 视为已支持，不再给出过时告警', (t) => {
  const output = doctorOutput(t, '0.4.0-rc.1');
  assert.match(output, /\[ok\s*\] dsh 0\.4\.0-rc\.1/);
  assert.doesNotMatch(output, /\[warn\] dsh 0\.4\.0-rc\.1/);
});

test('doctor 保留对 0.3.x 与 0.2.x 的既有支持', (t) => {
  for (const version of ['0.3.0-rc.5', '0.3.1', '0.2.5']) {
    const output = doctorOutput(t, version);
    assert.match(output, new RegExp(`\\[ok\\s*\\] dsh ${version.replace(/\./g, '\\.')}`), version);
    assert.doesNotMatch(output, new RegExp(`\\[warn\\] dsh ${version.replace(/\./g, '\\.')}`), version);
  }
});

test('doctor 对未经验证的 0.5 及以上版本仍然明确告警', (t) => {
  const output = doctorOutput(t, '0.5.0');
  assert.match(output, /\[warn\] dsh 0\.5\.0/);
  assert.doesNotMatch(output, /\[ok\s*\] dsh 0\.5\.0/);
  // 告警说明当前验证范围包含 0.4.x，而不是旧的 0.2/0.3 两条线，且使用自然英文列举。
  assert.match(output, /0\.2\.x, 0\.3\.x, and 0\.4\.x/);
  assert.doesNotMatch(output, /is verified on dsh [^;]*\band\b[^;]*\band\b/);
});

test('formatSupportedLines 按自然英文列举拼接版本线', async () => {
  const { formatSupportedLines } = await import('../lib/doctor.mjs');
  assert.equal(formatSupportedLines([]), '');
  assert.equal(formatSupportedLines(['0.4']), '0.4.x');
  assert.equal(formatSupportedLines(['0.3', '0.4']), '0.3.x and 0.4.x');
  assert.equal(formatSupportedLines(['0.2', '0.3', '0.4']), '0.2.x, 0.3.x, and 0.4.x');
  assert.equal(formatSupportedLines(['0.1', '0.2', '0.3', '0.4']), '0.1.x, 0.2.x, 0.3.x, and 0.4.x');
});
