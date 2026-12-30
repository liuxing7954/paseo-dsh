'use strict';
// 离线验证插件管理对 DSH 兼容性拒绝的分类、inspect 元数据，以及 package.json.lock/run.json 互操作。
// 所有 DSH 调用都由临时目录里的 fake CLI 承接，不触碰真实 ~/.dsh。
require('./register-typescript.cjs');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const {
  DshPlugins,
  ManagerError,
  parsePluginCompatibilityRejection,
  withPackageLock,
} = require('../server/dsh-plugins.ts');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tempDir(t, prefix = 'paseo-plugins-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const FAKE_DSH = [
  '#!/usr/bin/env node',
  '"use strict";',
  'const fs = require("node:fs");',
  'const fixture = JSON.parse(fs.readFileSync(process.env.FAKE_DSH_FIXTURE, "utf8"));',
  'const args = process.argv.slice(2);',
  'if (args[0] === "--version") { process.stdout.write((fixture.version || "0.4.0-rc.1") + "\\n"); process.exit(0); }',
  'if (args[0] === "plugin") {',
  '  const response = (fixture.responses || {})[args[3]];',
  '  if (!response) { process.stderr.write("fake dsh: unexpected command " + args.join(" ") + "\\n"); process.exit(97); }',
  '  process.stdout.write(response.stdout || "");',
  '  process.stderr.write(response.stderr || "");',
  '  process.exit(response.code === undefined ? 0 : response.code);',
  '}',
  'process.stderr.write("fake dsh: unexpected argv " + args.join(" ") + "\\n");',
  'process.exit(97);',
  '',
].join('\n');

/** 写一个可修改响应的 fake DSH，并临时把 DSH_BINARY 指向它。 */
function installFakeDsh(t, fixture) {
  const dir = tempDir(t, 'paseo-fake-dsh-');
  const binary = path.join(dir, 'fake-dsh');
  const fixturePath = path.join(dir, 'fixture.json');
  fs.writeFileSync(binary, FAKE_DSH, { mode: 0o755 });
  fs.chmodSync(binary, 0o755);
  const update = (next) => fs.writeFileSync(fixturePath, JSON.stringify(next));
  update(fixture);
  const previousBinary = process.env.DSH_BINARY;
  const previousFixture = process.env.FAKE_DSH_FIXTURE;
  process.env.DSH_BINARY = binary;
  process.env.FAKE_DSH_FIXTURE = fixturePath;
  t.after(() => {
    if (previousBinary === undefined) delete process.env.DSH_BINARY;
    else process.env.DSH_BINARY = previousBinary;
    if (previousFixture === undefined) delete process.env.FAKE_DSH_FIXTURE;
    else process.env.FAKE_DSH_FIXTURE = previousFixture;
  });
  return { update };
}

function createManager(t, root, fixture) {
  const fake = installFakeDsh(t, fixture);
  const dshHome = path.join(root, 'dsh-home');
  const profile = 'paseo';
  const profileDir = path.join(root, 'profiles', profile);
  fs.mkdirSync(profileDir, { recursive: true });
  const manager = new DshPlugins({ profile, dshHome, dir: profileDir });
  t.after(() => manager.dispose());
  return { manager, profileDir, fake };
}

function writeProfile(profileDir, { bundles = [], dependencies = {}, installed = {} } = {}) {
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'package.json'), `${JSON.stringify({
    name: 'paseo-profile',
    private: true,
    dependencies,
    dsh: { profile: { bundles } },
  }, null, 2)}\n`);
  for (const [name, manifest] of Object.entries(installed)) {
    const target = path.join(profileDir, 'node_modules', ...name.split('/'), 'package.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${JSON.stringify(manifest, null, 2)}\n`);
  }
}

async function waitJob(manager, id) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const status = manager.status(id);
    if (status.state !== 'running') return status;
    await sleep(10);
  }
  throw new Error(`fake DSH job ${id} did not finish`);
}

// ---- 真实的 DSH 输出形状 ---------------------------------------------------
// 摘自 0.4.0-rc.1 dsh-plugin-manager/src/operations.ts 与 dsh/src/plugin.ts；
// 0.3.0-rc.5 的 rejection 与 allow-version 指引使用同一形状。
const BACKTICK = String.fromCharCode(96);
const HINT = (profile, spec, runtime) =>
  `dsh: to accept the risk, run: dsh plugin --profile ${profile} allow-version ${spec} --dsh-version ${runtime} --accept-risk\n`;
const REJECTION = (spec, runtime, requirements, restoration = 'nothing was installed') =>
  `\ndsh: installation rejected: Plugin ${spec} is incompatible with dsh ${runtime}: requirements ${JSON.stringify(requirements)}. `
  + 'Running it may cause crashes or data loss. '
  + 'Update the plugin or install a plugin version compatible with this dsh runtime. '
  + `To accept this risk explicitly, grant the exact-version exemption for ${spec} on dsh ${runtime} with ${BACKTICK}dsh plugin allow-version${BACKTICK} or the plugin manager, then retry the installation or restart dsh. `
  + 'Exact-version exemption: not active.\n'
  + `dsh: ${restoration}.\n`;
const TAIL = '\ndsh: plugin command failed; diagnostics: /tmp/fake-dsh/pnpm.log\n';

test('分类 0.4 engines.dsh 预检拒绝，提取中性的包名、版本、运行时与要求', () => {
  const stderr = REJECTION('demo-plugin@1.2.3', '0.4.0-rc.1', { 'engines.dsh': '^0.5.0' })
    + HINT('paseo', 'demo-plugin@1.2.3', '0.4.0-rc.1')
    + TAIL;
  const parsed = parsePluginCompatibilityRejection(stderr);
  assert.deepEqual(parsed, {
    packages: [{
      name: 'demo-plugin',
      version: '1.2.3',
      runtimeVersion: '0.4.0-rc.1',
      requirements: { 'engines.dsh': '^0.5.0' },
    }],
    detail: 'demo-plugin@1.2.3 · DSH 0.4.0-rc.1 · engines.dsh: ^0.5.0',
  });
  // errorDetail 不应把 daemon 的英文整句交给界面。
  assert.doesNotMatch(parsed.detail, /incompatible|grant|exemption|installation/i);
});

test('分类 dsh-* peer 依赖与带作用域的包，含颜色控制符和重复指引也能去重', () => {
  const spec = '@acme/dsh-tool@2.0.0';
  const requirements = {
    '@deepseek-ai/dsh-base': '^0.5.0 || workspace:^',
    '@deepseek-ai/dsh': '>=0.5.0',
  };
  const diagnostic = REJECTION(spec, '0.4.0-rc.1', requirements);
  const colored = diagnostic.replace(
    /^dsh: installation rejected: (.*)$/m,
    '\u001b[33mdsh: installation rejected: \u001b[1m$1\u001b[22m\u001b[39m',
  );
  const hint = HINT('paseo', spec, '0.4.0-rc.1');
  const parsed = parsePluginCompatibilityRejection(colored.replace(/\n/g, '\r\n') + hint + hint + TAIL);
  assert.equal(parsed.packages.length, 1);
  assert.deepEqual(parsed.packages[0], {
    name: '@acme/dsh-tool',
    version: '2.0.0',
    runtimeVersion: '0.4.0-rc.1',
    requirements,
  });
  assert.equal(
    parsed.detail,
    '@acme/dsh-tool@2.0.0 · DSH 0.4.0-rc.1 · @deepseek-ai/dsh-base: ^0.5.0 || workspace:^ · @deepseek-ai/dsh: >=0.5.0',
  );
});

test('分类提权后撤销安装的拒绝（restored package.json, pnpm-lock.yaml, and node_modules）', () => {
  const stderr = REJECTION(
    'demo-plugin@1.2.3',
    '0.4.0-rc.1',
    { 'engines.dsh': '>=0.4.0 <0.5.0' },
    'restored package.json, pnpm-lock.yaml, and node_modules',
  ) + HINT('default', 'demo-plugin@1.2.3', '0.4.0-rc.1') + TAIL;
  assert.equal(
    parsePluginCompatibilityRejection(stderr).detail,
    'demo-plugin@1.2.3 · DSH 0.4.0-rc.1 · engines.dsh: >=0.4.0 <0.5.0',
  );
});

test('0.3.0-rc.5 的真实兼容性拒绝形状同样可识别，不依赖 0.4 专属文案', () => {
  const stderr = REJECTION('old-plugin@0.9.0', '0.3.0-rc.5', { 'engines.dsh': '^0.2.0' })
    + HINT('paseo', 'old-plugin@0.9.0', '0.3.0-rc.5') + TAIL;
  assert.equal(
    parsePluginCompatibilityRejection(stderr).detail,
    'old-plugin@0.9.0 · DSH 0.3.0-rc.5 · engines.dsh: ^0.2.0',
  );
});

test('普通安装失败和 0.3 旧式仅告警输出不会被误判为不兼容', () => {
  const cases = [
    'ERR_PNPM_FETCH_404  GET https://registry.invalid/demo-plugin: Not Found - 404\nThis modules directory was created using a different package.json.\n' + TAIL,
    'npm ERR! code E403\nnpm ERR! 403 Forbidden - GET https://registry.invalid/demo-plugin\n' + TAIL,
    'dsh: pnpm was not found; install pnpm and make it available on PATH.\n' + TAIL,
    'dsh: git-hosted plugins build on install via their prepare script, which pnpm blocks until allowed — add the exact key pnpm printed above under allowBuilds in pnpm-workspace.yaml, then re-run\n' + TAIL,
    // 0.3 及更早的启动告警只有诊断，没有 allow-version 指引，不足以断言 CLI 拒绝。
    'dsh: warning: Plugin demo-plugin@1.0.0 is incompatible with dsh 0.3.0-rc.5: requirements {"engines.dsh":"^0.2.0"}. Running it may cause crashes or data loss. Exact-version exemption: not active.\n',
    // 英文词句出现在普通日志/文档片段里但并非 CLI 的独立指引行。
    'some build log: Plugin demo-plugin@1.0.0 is incompatible with dsh 0.4.0-rc.1: requirements {"engines.dsh":"^0.5.0"}. Running it may cause crashes or data loss.\n' + TAIL,
    'postinstall: dsh: to accept the risk, run: dsh plugin --profile paseo allow-version demo-plugin@1.0.0 --dsh-version 0.4.0-rc.1 --accept-risk\n' + TAIL,
    '',
  ];
  for (const stderr of cases) {
    assert.equal(parsePluginCompatibilityRejection(stderr), undefined, stderr);
  }
});

// ---- DshPlugins 的 job 分类与 inspectSpec ---------------------------------
const VIEW_MANIFEST = JSON.stringify({
  name: 'demo-plugin',
  version: '1.2.3',
  description: 'fixture plugin',
  dsh: { bundle: { patch: 'cordis.patch.yml' } },
});

test('install job 把 0.4 兼容性拒绝映射为 incompatible-version 与中性 detail', async (t) => {
  const root = tempDir(t);
  const stderr = REJECTION('demo-plugin@1.2.3', '0.4.0-rc.1', { 'engines.dsh': '^0.5.0' })
    + HINT('paseo', 'demo-plugin@1.2.3', '0.4.0-rc.1') + TAIL;
  const { manager } = createManager(t, root, {
    responses: {
      view: { code: 0, stdout: VIEW_MANIFEST },
      add: { code: 1, stderr },
    },
  });
  const started = manager.startJob({ kind: 'install', spec: 'demo-plugin@1.2.3' });
  const job = await waitJob(manager, started.id);
  assert.equal(job.state, 'failed');
  assert.equal(job.errorCode, 'incompatible-version');
  assert.equal(job.errorDetail, 'demo-plugin@1.2.3 · DSH 0.4.0-rc.1 · engines.dsh: ^0.5.0');
  assert.match(job.output, /installation rejected/);
  assert.equal(fs.existsSync(path.join(root, 'profiles', 'paseo', 'package.json')), false);
});

test('update job 对 peer 依赖不兼容同样分类，保留原始输出供排查', async (t) => {
  const root = tempDir(t);
  const installed = {
    'demo-plugin': { name: 'demo-plugin', version: '1.2.3', dsh: { bundle: { patch: 'x.yml' } } },
  };
  const stderr = REJECTION('demo-plugin@1.3.0', '0.4.0-rc.1', {
    '@deepseek-ai/dsh-base': '^0.5.0',
    '@deepseek-ai/dsh': '^0.5.0',
  }) + HINT('paseo', 'demo-plugin@1.3.0', '0.4.0-rc.1') + TAIL;
  const { manager, profileDir } = createManager(t, root, {
    responses: { add: { code: 1, stderr } },
  });
  writeProfile(profileDir, {
    dependencies: { 'demo-plugin': '1.2.3' },
    installed,
  });
  const started = manager.startJob({ kind: 'update', name: 'demo-plugin', version: '1.3.0' });
  const job = await waitJob(manager, started.id);
  assert.equal(job.state, 'failed');
  assert.equal(job.errorCode, 'incompatible-version');
  assert.match(job.errorDetail, /^demo-plugin@1\.3\.0 · DSH 0\.4\.0-rc\.1 · /);
  assert.match(job.errorDetail, /@deepseek-ai\/dsh-base: \^0\.5\.0/);
  assert.match(job.output, /installation rejected/);
});

test('普通安装/移除失败仍是 command-failed，不退化为不兼容', async (t) => {
  const rootA = tempDir(t);
  const ordinary = 'ERR_PNPM_FETCH_404  demo-plugin is not in this registry\nFor help, run: pnpm help add\n' + TAIL;
  const install = createManager(t, rootA, {
    responses: {
      view: { code: 0, stdout: VIEW_MANIFEST },
      add: { code: 1, stderr: ordinary },
    },
  });
  const installJob = await waitJob(install.manager, install.manager.startJob({ kind: 'install', spec: 'demo-plugin@1.2.3' }).id);
  assert.equal(installJob.state, 'failed');
  assert.equal(installJob.errorCode, 'command-failed');
  assert.match(installJob.errorDetail, /^exit 1\n/);
  assert.match(installJob.errorDetail, /ERR_PNPM_FETCH_404/);

  const rootB = tempDir(t);
  const remove = createManager(t, rootB, {
    responses: { remove: { code: 1, stderr: 'ERR_PNPM_UNEXPECTED  failed to remove demo-plugin\n' + TAIL } },
  });
  writeProfile(remove.profileDir, {
    dependencies: { 'demo-plugin': '1.2.3' },
    installed: {
      'demo-plugin': { name: 'demo-plugin', version: '1.2.3', dsh: { bundle: { patch: 'x.yml' } } },
    },
  });
  const removeJob = await waitJob(remove.manager, remove.manager.startJob({ kind: 'remove', name: 'demo-plugin' }).id);
  assert.equal(removeJob.state, 'failed');
  assert.equal(removeJob.errorCode, 'command-failed');
  assert.match(removeJob.errorDetail, /ERR_PNPM_UNEXPECTED/);
});

test('inspectSpec 读取 engines.dsh；若声明则单独决定，不再混入 peers', async (t) => {
  const root = tempDir(t);
  const manifest = {
    name: '@acme/dsh-tool',
    version: '2.0.0',
    dsh: { bundle: { patch: 'x.yml' } },
    engines: { dsh: '>=0.5.0 <1' },
    peerDependencies: { '@deepseek-ai/dsh-base': '^0.5.0', '@deepseek-ai/dsh': '^0.5.0', react: '^19' },
  };
  const { manager } = createManager(t, root, {
    responses: { view: { code: 0, stdout: JSON.stringify(manifest) } },
  });
  const result = await manager.inspectSpec('@acme/dsh-tool@2.0.0');
  assert.equal(result.ok, true);
  assert.equal(result.name, '@acme/dsh-tool');
  assert.deepEqual(result.requirements, { enginesDsh: '>=0.5.0 <1' });
});

test('inspectSpec 无 engines.dsh 时只列出 DSH 相关 peers，且没有声明时不伪造字段', async (t) => {
  const rootA = tempDir(t);
  const peersManifest = {
    name: 'peer-plugin',
    version: '1.0.0',
    dsh: { bundle: { patch: 'x.yml' } },
    engines: { node: '>=20', dsh: '   ' },
    peerDependencies: {
      '@deepseek-ai/dsh': ' ^0.5.0 ',
      '@deepseek-ai/dsh-base': 'workspace:^',
      '@deepseek-ai/other-package': '^1.0.0',
      react: '^19.0.0',
    },
  };
  const a = createManager(t, rootA, {
    responses: { view: { code: 0, stdout: JSON.stringify(peersManifest) } },
  });
  const withPeers = await a.manager.inspectSpec('peer-plugin@1.0.0');
  assert.equal(withPeers.ok, true);
  assert.deepEqual(withPeers.requirements, {
    dshPeers: { '@deepseek-ai/dsh': '^0.5.0', '@deepseek-ai/dsh-base': 'workspace:^' },
  });

  const rootB = tempDir(t);
  const plain = { name: 'plain-plugin', version: '1.0.0', dsh: { bundle: { patch: 'x.yml' } }, engines: { node: '>=20' }, peerDependencies: { react: '^19' } };
  const b = createManager(t, rootB, {
    responses: { view: { code: 0, stdout: JSON.stringify(plain) } },
  });
  const without = await b.manager.inspectSpec('plain-plugin@1.0.0');
  assert.equal(without.ok, true);
  assert.equal(Object.hasOwn(without, 'requirements'), false);
});

test('inspectSpec 保留非 bundle 与非零退出失败语义', async (t) => {
  const rootA = tempDir(t);
  const notBundle = createManager(t, rootA, {
    responses: {
      view: {
        code: 0,
        stdout: JSON.stringify({ name: 'plain-lib', version: '1.0.0', engines: { dsh: '^0.5.0' } }),
      },
    },
  });
  assert.deepEqual(await notBundle.manager.inspectSpec('plain-lib@1.0.0'), {
    ok: false,
    client: false,
    errorCode: 'not-a-bundle',
  });

  const rootB = tempDir(t);
  const failing = createManager(t, rootB, {
    responses: { view: { code: 1, stderr: 'npm ERR! code E404\nnpm ERR! 404 Not Found\n' + TAIL } },
  });
  const failed = await failing.manager.inspectSpec('missing-plugin@1.0.0');
  assert.equal(failed.ok, false);
  assert.equal(failed.errorCode, 'command-failed');
  assert.match(failed.errorDetail, /E404/);
});

// ---- package.json.lock 互操作 ----------------------------------------------
function exitedPid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', () => resolve(child.pid));
  });
}

function spawnSleeper(t, { detached = false } = {}) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    detached,
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // 已退出。
      }
    }
  });
  return child;
}

function waitExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', () => resolve()));
}

// 与 dsh-atomic-write 一致：声明文件紧挨着锁文件，名为 package.json.lock.takeover-<sha256前16位>。
const claimName = (record) =>
  `package.json.lock.takeover-${createHash('sha256').update(record, 'utf8').digest('hex').slice(0, 16)}`;

test('withPackageLock 接管已退出进程留下的锁，进入时持有自己的记录并在结束时清理', async (t) => {
  const dir = tempDir(t);
  const dead = await exitedPid();
  const lock = path.join(dir, 'package.json.lock');
  fs.writeFileSync(lock, `${dead}\n`);
  let heldRecord;
  const result = await withPackageLock(dir, () => {
    heldRecord = fs.readFileSync(lock, 'utf8');
    return 'done';
  });
  assert.equal(result, 'done');
  assert.equal(heldRecord, `${process.pid}\n`);
  assert.equal(fs.existsSync(lock), false);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.takeover-')), []);
});

test('withPackageLock 不接管仍存活的其他进程持有的锁，退出后才接管', async (t) => {
  const dir = tempDir(t);
  const child = spawnSleeper(t);
  const lock = path.join(dir, 'package.json.lock');
  fs.writeFileSync(lock, `${child.pid}\n`);
  let entered = false;
  const pending = withPackageLock(dir, () => {
    entered = true;
    return 'acquired';
  });
  await sleep(250);
  assert.equal(entered, false);
  assert.equal(fs.readFileSync(lock, 'utf8'), `${child.pid}\n`);
  child.kill('SIGKILL');
  await waitExit(child);
  assert.equal(await pending, 'acquired');
  assert.equal(fs.existsSync(lock), false);
});

test('withPackageLock 尊重其他接管者已建立的 takeover 声明，不误删其锁', async (t) => {
  const dir = tempDir(t);
  const dead = await exitedPid();
  const record = `${dead}\n`;
  const lock = path.join(dir, 'package.json.lock');
  const foreignClaim = path.join(dir, claimName(record));
  fs.writeFileSync(lock, record);
  fs.writeFileSync(foreignClaim, `${process.pid}\n`);
  let entered = false;
  const pending = withPackageLock(dir, () => {
    entered = true;
    return 'acquired';
  });
  await sleep(250);
  assert.equal(entered, false);
  assert.equal(fs.readFileSync(lock, 'utf8'), record);
  assert.equal(fs.existsSync(foreignClaim), true);
  // 另一个接管者完成后清掉自己的声明，等待者下一次重试才接管。
  fs.rmSync(foreignClaim);
  assert.equal(await pending, 'acquired');
  assert.equal(fs.existsSync(lock), false);
});

test('withPackageLock 对不完整的锁记录不按死进程强删，人工清除后可继续', async (t) => {
  const dir = tempDir(t);
  const dead = await exitedPid();
  const lock = path.join(dir, 'package.json.lock');
  // 旧实现 parseInt 会把它当死 PID 直接 rm；写者尚未写完时这会把活锁抢走。
  fs.writeFileSync(lock, String(dead));
  let entered = false;
  const pending = withPackageLock(dir, () => {
    entered = true;
    return 'acquired';
  });
  await sleep(250);
  assert.equal(entered, false);
  assert.equal(fs.readFileSync(lock, 'utf8'), String(dead));
  fs.rmSync(lock);
  assert.equal(await pending, 'acquired');
  assert.equal(fs.existsSync(lock), false);
});

test('withPackageLock 结束时只删除自己写入的记录，不删除已被替换或损坏的锁', async (t) => {
  const dir = tempDir(t);
  const dead = await exitedPid();
  const lock = path.join(dir, 'package.json.lock');
  const result = await withPackageLock(dir, () => {
    assert.equal(fs.readFileSync(lock, 'utf8'), `${process.pid}\n`);
    // 模拟动作期间锁被外部接管或写坏：释放时不拥有它，就不能删除。
    fs.writeFileSync(lock, String(dead));
    return 'done';
  });
  assert.equal(result, 'done');
  assert.equal(fs.readFileSync(lock, 'utf8'), String(dead));
  assert.equal(fs.existsSync(lock), true);
});

// ---- setEnabled / run.json --------------------------------------------------
const demoInstalled = {
  demo: { name: 'demo', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } } },
};

test('setEnabled 在 .plugin-manager/run.json 指向存活进程时明确拒绝并保持 manifest 不变', async (t) => {
  const root = tempDir(t);
  installFakeDsh(t, { responses: {} });
  const profileDir = path.join(root, 'profiles', 'paseo');
  writeProfile(profileDir, { dependencies: { demo: '1.0.0' }, installed: demoInstalled });
  const manager = new DshPlugins({ profile: 'paseo', dshHome: path.join(root, 'dsh-home'), dir: profileDir });
  t.after(() => manager.dispose());
  const sleeper = spawnSleeper(t);
  const runDir = path.join(profileDir, '.plugin-manager');
  const runFile = path.join(runDir, 'run.json');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(runFile, JSON.stringify({ pid: sleeper.pid, grouped: false }));
  const before = fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8');

  await assert.rejects(manager.setEnabled('demo', true), (error) => {
    assert.ok(error instanceof ManagerError);
    assert.equal(error.code, 'operation-in-progress');
    assert.equal(error.detail, `pid ${sleeper.pid}`);
    return true;
  });
  assert.equal(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'), before);
  assert.equal(fs.existsSync(runFile), true);
  assert.equal(fs.existsSync(path.join(profileDir, 'package.json.lock')), false);

  // 记录进程退出后，同一个操作可以接管孤儿记录并完成。
  sleeper.kill('SIGKILL');
  await waitExit(sleeper);
  assert.deepEqual(await manager.setEnabled('demo', true), { ok: true, changed: true, enabled: true });
  assert.equal(fs.existsSync(runFile), false);
  assert.equal(fs.existsSync(path.join(profileDir, 'package.json.lock')), false);
  const manifest = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'));
  assert.deepEqual(manifest.dsh.profile.bundles, ['demo']);
  assert.deepEqual(await manager.setEnabled('demo', false), { ok: true, changed: true, enabled: false });
  const disabled = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'));
  assert.deepEqual(disabled.dsh.profile.bundles, []);
});

test('setEnabled 对损坏的 run.json 失败响亮，不猜测进程状态也不改动或删除它', async (t) => {
  const root = tempDir(t);
  installFakeDsh(t, { responses: {} });
  const profileDir = path.join(root, 'profiles', 'paseo');
  writeProfile(profileDir, { dependencies: { demo: '1.0.0' }, installed: demoInstalled });
  const manager = new DshPlugins({ profile: 'paseo', dshHome: path.join(root, 'dsh-home'), dir: profileDir });
  t.after(() => manager.dispose());
  const runDir = path.join(profileDir, '.plugin-manager');
  const runFile = path.join(runDir, 'run.json');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(runFile, '{"pid":');
  const before = fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8');
  await assert.rejects(manager.setEnabled('demo', true), (error) => {
    assert.ok(error instanceof ManagerError);
    assert.equal(error.code, 'operation-in-progress');
    assert.match(error.detail, /run\.json$/);
    return true;
  });
  assert.equal(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'), before);
  assert.equal(fs.readFileSync(runFile, 'utf8'), '{"pid":');
  assert.equal(fs.existsSync(path.join(profileDir, 'package.json.lock')), false);
});

test('setEnabled 在 POSIX 上按进程组探活 grouped run.json', { skip: process.platform === 'win32' }, async (t) => {
  const root = tempDir(t);
  installFakeDsh(t, { responses: {} });
  const profileDir = path.join(root, 'profiles', 'paseo');
  writeProfile(profileDir, { dependencies: { demo: '1.0.0' }, installed: demoInstalled });
  const manager = new DshPlugins({ profile: 'paseo', dshHome: path.join(root, 'dsh-home'), dir: profileDir });
  t.after(() => manager.dispose());
  const sleeper = spawnSleeper(t, { detached: true });
  const runDir = path.join(profileDir, '.plugin-manager');
  const runFile = path.join(runDir, 'run.json');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(runFile, JSON.stringify({ pid: sleeper.pid, grouped: true }));
  await assert.rejects(manager.setEnabled('demo', true), (error) => {
    assert.equal(error.code, 'operation-in-progress');
    assert.equal(error.detail, `pid ${sleeper.pid}`);
    return true;
  });
  process.kill(-sleeper.pid, 'SIGKILL');
  await waitExit(sleeper);
  assert.deepEqual(await manager.setEnabled('demo', true), { ok: true, changed: true, enabled: true });
  assert.equal(fs.existsSync(runFile), false);
});
