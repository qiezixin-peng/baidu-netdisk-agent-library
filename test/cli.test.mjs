import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { parseCliArgs } from '../src/cli.mjs';
import { migrate } from '../src/db.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const cliPath = path.join(repoRoot, 'src', 'cli.mjs');

const EGO_CLI_STUB = `
import fs from 'node:fs';
const evalIndex = process.argv.indexOf('-e');
const script = evalIndex >= 0 ? process.argv[evalIndex + 1] || '' : '';
if (process.env.BAIDU_MOCK_EGO_LOG_FILE) {
  fs.appendFileSync(process.env.BAIDU_MOCK_EGO_LOG_FILE, script + '\\n', 'utf8');
}
const exitCode = Number(process.env.BAIDU_MOCK_EGO_EXIT_CODE || 0);
if (exitCode !== 0) {
  process.stderr.write(process.env.BAIDU_MOCK_EGO_STDERR || 'mock ego-browser failed\\n');
  process.exit(exitCode);
}
process.stdout.write((process.env.BAIDU_MOCK_EGO_STDOUT || '{"ok":true}') + '\\n');
`.trimStart();

async function createIsolatedWorkspace(t, { withNoopWorker = true } = {}) {
  const workspaceDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'baidu-cli-test-'));
  t.after(() => fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  await Promise.all([
    fsp.mkdir(path.join(workspaceDir, 'config'), { recursive: true }),
    fsp.mkdir(path.join(workspaceDir, 'data'), { recursive: true }),
    fsp.mkdir(path.join(workspaceDir, 'scripts'), { recursive: true }),
  ]);

  if (withNoopWorker) {
    await fsp.writeFile(path.join(workspaceDir, 'scripts', 'process-import-jobs.mjs'), '// test no-op worker\n', 'utf8');
  }

  return workspaceDir;
}

function seedDatabase(workspaceDir, seeder) {
  const dbPath = path.join(workspaceDir, 'data', 'library.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    migrate(db);
    seeder(db);
  } finally {
    db.close();
  }
}

function buildIsolatedEnv(workspaceDir, extraEnv = {}) {
  const env = { ...process.env };
  for (const key of [
    'BAIDU_APP_KEY',
    'BAIDU_SECRET_KEY',
    'BAIDU_APP_NAME',
    'BAIDU_REDIRECT_URI',
    'BAIDU_TASK_SPACE_ID',
    'BAIDU_IMPORT_PAGE',
    'BAIDU_EGO_BROWSER_BIN',
    'BAIDU_EGO_BROWSER_ARGS',
  ]) {
    delete env[key];
  }
  return {
    ...env,
    BAIDU_MATERIAL_WORKSPACE: workspaceDir,
    ...extraEnv,
  };
}

function spawnCli(workspaceDir, args = [], extraEnv = {}, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: workspaceDir,
      env: buildIsolatedEnv(workspaceDir, extraEnv),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`CLI timed out after ${timeoutMs}ms: ${args.join(' ')}`));
    }, timeoutMs);

    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

test('parseCliArgs 解析空参数、帮助标识、子命令与未知命令', () => {
  assert.deepEqual(parseCliArgs([]), { command: 'help', args: [], help: true });
  assert.deepEqual(parseCliArgs(['help']), { command: 'help', args: [], help: true });
  assert.deepEqual(parseCliArgs(['--help']), { command: 'help', args: [], help: true });
  assert.deepEqual(parseCliArgs(['-h']), { command: 'help', args: [], help: true });
  assert.deepEqual(parseCliArgs(['doctor']), { command: 'doctor', args: [], help: false });
  assert.deepEqual(parseCliArgs(['doctor', '--help']), { command: 'doctor', args: ['--help'], help: true });
  assert.deepEqual(
    parseCliArgs(['add-share', 'https://pan.baidu.com/s/1Abc', 'a1B2']),
    { command: 'add-share', args: ['https://pan.baidu.com/s/1Abc', 'a1B2'], help: false }
  );
  assert.deepEqual(parseCliArgs(['unknown-cmd', 'foo']), { command: 'unknown-cmd', args: ['foo'], help: false });
});

test('CLI 无参数、help 参数及未知命令均输出帮助信息且退出码为 0', async t => {
  const workspaceDir = await createIsolatedWorkspace(t);

  for (const args of [[], ['help'], ['--help'], ['-h'], ['unknown-command', '--flag']]) {
    const res = await spawnCli(workspaceDir, args);
    assert.equal(res.code, 0, `args=${JSON.stringify(args)} stderr=${res.stderr}`);
    assert.equal(res.stderr, '');
    assert.match(res.stdout, /Agent 命令：/);
    assert.match(res.stdout, /\bdoctor\b/);
    assert.match(res.stdout, /\bauth\b/);
    assert.match(res.stdout, /\badd-share\b/);
  }
});

test('CLI doctor 在隔离工作区返回预期诊断结果并在配置损坏时返回非零退出码', async t => {
  const emptyWorkspace = await createIsolatedWorkspace(t);
  const emptyRes = await spawnCli(emptyWorkspace, ['doctor']);
  assert.equal(emptyRes.code, 0, emptyRes.stderr);
  assert.equal(emptyRes.stderr, '');
  const emptyJson = JSON.parse(emptyRes.stdout);
  assert.equal(emptyJson.ok, true);
  assert.equal(emptyJson.readyForSearch, false);
  assert.equal(emptyJson.readyForFastImport, false);
  assert.equal(emptyJson.readyForDownload, false);
  assert.equal(emptyJson.account.membership, 'unknown');
  assert.deepEqual(emptyJson.issues, []);

  const readyWorkspace = await createIsolatedWorkspace(t);
  seedDatabase(readyWorkspace, db => {
    db.prepare(`INSERT INTO sources(id,name,root_name,url,pwd,enabled,scan_status,item_count)
      VALUES(1,'演示物料','根','https://pan.baidu.com/s/1Ready','',1,'complete',1)`).run();
    db.prepare(`INSERT INTO items(id,source_id,path,parent_path,name,extension,size)
      VALUES(1,1,'/根/伴奏.wav','/根','伴奏.wav','wav',1024)`).run();
  });
  const readyRes = await spawnCli(readyWorkspace, ['doctor']);
  assert.equal(readyRes.code, 0, readyRes.stderr);
  const readyJson = JSON.parse(readyRes.stdout);
  assert.equal(readyJson.ok, true);
  assert.equal(readyJson.readyForSearch, true);
  assert.deepEqual(readyJson.issues, []);

  const brokenWorkspace = await createIsolatedWorkspace(t);
  await fsp.writeFile(path.join(brokenWorkspace, 'config', 'sources.json'), '{invalid json', 'utf8');
  const brokenRes = await spawnCli(brokenWorkspace, ['doctor']);
  assert.equal(brokenRes.code, 1);
  assert.equal(brokenRes.stdout, '');
  assert.ok(brokenRes.stderr.trim().length > 0);
});

test('CLI auth 通过隔离 Stub 验证成功、待扫码及执行失败退出码', async t => {
  const workspaceDir = await createIsolatedWorkspace(t);
  const stubPath = path.join(workspaceDir, 'scripts', 'ego-stub.mjs');
  await fsp.writeFile(stubPath, EGO_CLI_STUB, 'utf8');

  const logFile = path.join(workspaceDir, 'ego-invocations.log');
  const okRes = await spawnCli(workspaceDir, ['auth'], {
    BAIDU_EGO_BROWSER_BIN: process.execPath,
    BAIDU_EGO_BROWSER_ARGS: JSON.stringify([stubPath]),
    BAIDU_MOCK_EGO_STDOUT: JSON.stringify({ ok: true, authenticated: true, taskSpaceId: 32, pageLabel: 'p1' }),
    BAIDU_MOCK_EGO_LOG_FILE: logFile,
  });
  assert.equal(okRes.code, 0, okRes.stderr);
  assert.equal(okRes.stderr, '');
  assert.match(await fsp.readFile(logFile, 'utf8'), /agent-auth\.mjs/);
  const okJson = JSON.parse(okRes.stdout);
  assert.equal(okJson.ok, true);
  assert.equal(okJson.authenticated, true);

  const qrRes = await spawnCli(workspaceDir, ['auth'], {
    BAIDU_EGO_BROWSER_BIN: process.execPath,
    BAIDU_EGO_BROWSER_ARGS: JSON.stringify([stubPath]),
    BAIDU_MOCK_EGO_STDOUT: JSON.stringify({ ok: false, authenticated: false, needsUserAction: 'scan_baidu_qr' }),
  });
  assert.equal(qrRes.code, 0, qrRes.stderr);
  const qrJson = JSON.parse(qrRes.stdout);
  assert.equal(qrJson.authenticated, false);
  assert.equal(qrJson.needsUserAction, 'scan_baidu_qr');

  const failRes = await spawnCli(workspaceDir, ['auth'], {
    BAIDU_EGO_BROWSER_BIN: process.execPath,
    BAIDU_EGO_BROWSER_ARGS: JSON.stringify([stubPath]),
    BAIDU_MOCK_EGO_EXIT_CODE: '2',
    BAIDU_MOCK_EGO_STDERR: 'mock auth browser error\n',
  });
  assert.equal(failRes.code, 1);
  assert.equal(failRes.stdout, '');
  assert.match(failRes.stderr, /mock auth browser error/);
});

test('CLI add-share 校验必选参数、非法链接与提取码，并在有效输入时写入隔离库', async t => {
  const workspaceDir = await createIsolatedWorkspace(t);

  const missingUrl = await spawnCli(workspaceDir, ['add-share']);
  assert.equal(missingUrl.code, 1);
  assert.equal(missingUrl.stdout, '');
  assert.match(missingUrl.stderr, /用法：node src\/cli\.mjs add-share/);

  const badUrl = await spawnCli(workspaceDir, ['add-share', 'https://example.com/not-baidu']);
  assert.equal(badUrl.code, 1);
  assert.equal(badUrl.stdout, '');
  assert.match(badUrl.stderr, /invalid_baidu_share_url/);

  const badPwd = await spawnCli(workspaceDir, ['add-share', 'https://pan.baidu.com/s/1TestShare', '12']);
  assert.equal(badPwd.code, 1);
  assert.equal(badPwd.stdout, '');
  assert.match(badPwd.stderr, /invalid_extract_code/);

  const validRes = await spawnCli(workspaceDir, ['add-share', 'https://pan.baidu.com/s/1TestShare', 'a1B2']);
  assert.equal(validRes.code, 0, validRes.stderr);
  assert.equal(validRes.stderr, '');
  const validJson = JSON.parse(validRes.stdout);
  assert.equal(validJson.ok, true);
  assert.equal(validJson.status, 'queued');
  assert.ok(Number.isInteger(validJson.jobId));
  assert.ok(Number.isInteger(validJson.sourceId));

  const textRes = await spawnCli(workspaceDir, ['add-share', '链接: https://pan.baidu.com/s/1TextShare 提取码: x9Y8']);
  assert.equal(textRes.code, 0, textRes.stderr);
  const textJson = JSON.parse(textRes.stdout);
  assert.equal(textJson.ok, true);
  assert.equal(textJson.status, 'queued');

  const db = new DatabaseSync(path.join(workspaceDir, 'data', 'library.sqlite'));
  try {
    const sources = db.prepare('SELECT id,url,pwd FROM sources ORDER BY id').all();
    assert.equal(sources.length, 2);
    assert.equal(sources[0].pwd, 'a1B2');
    assert.equal(sources[1].pwd, 'x9Y8');
  } finally {
    db.close();
  }
});

test('CLI search、plan、download 及参数校验子命令在隔离环境中按预期路由', async t => {
  const workspaceDir = await createIsolatedWorkspace(t);
  seedDatabase(workspaceDir, db => {
    db.prepare(`INSERT INTO sources(id,name,root_name,url,pwd,enabled,scan_status,item_count)
      VALUES(1,'歌曲来源','曲库','https://pan.baidu.com/s/1Music','',1,'complete',2)`).run();
    db.prepare(`INSERT INTO items(id,source_id,path,parent_path,name,extension,size) VALUES
      (1,1,'/曲库/晴天-伴奏.wav','/曲库','晴天-伴奏.wav','wav',2048),
      (2,1,'/曲库/分轨包.zip','/曲库','分轨包.zip','zip',4096)`).run();
    db.prepare(`INSERT INTO archive_scans(item_id,status,entry_count) VALUES(2,'complete',1)`).run();
    db.prepare(`INSERT INTO archive_entries(id,item_id,internal_path,parent_internal_path,name,size,extension)
      VALUES(10,2,'/晴天/主唱.wav','/晴天','主唱.wav',1024,'wav')`).run();
  });

  const searchRes = await spawnCli(workspaceDir, ['search', '晴天']);
  assert.equal(searchRes.code, 0, searchRes.stderr);
  assert.equal(searchRes.stderr, '');
  const searchJson = JSON.parse(searchRes.stdout);
  assert.equal(searchJson.query, '晴天');
  assert.equal(searchJson.count, 2);
  assert.equal(searchJson.items.length, 1);
  assert.equal(searchJson.archiveEntries.length, 1);
  assert.equal(searchJson.coverage.exhaustive, true);

  for (const args of [['plan'], ['download'], ['download', 'item:999999']]) {
    const res = await spawnCli(workspaceDir, args);
    assert.equal(res.code, 1);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /empty_download_plan/);
  }

  const planRes = await spawnCli(workspaceDir, ['plan', 'item:1']);
  assert.equal(planRes.code, 0, planRes.stderr);
  const planJson = JSON.parse(planRes.stdout);
  assert.equal(planJson.ok, true);
  assert.equal(planJson.count, 1);
  assert.equal(planJson.status, 'queued');

  const downloadRes = await spawnCli(workspaceDir, ['download', 'item:1']);
  assert.equal(downloadRes.code, 0, downloadRes.stderr);
  const downloadJson = JSON.parse(downloadRes.stdout);
  assert.equal(downloadJson.ok, false);
  assert.equal(downloadJson.needsUserAction, 'scan_svip_qr');
  assert.equal(downloadJson.nextCommand, 'node src/cli.mjs account-switch');

  const missingDownloadRun = await spawnCli(workspaceDir, ['download-run']);
  assert.equal(missingDownloadRun.code, 1);
  assert.match(missingDownloadRun.stderr, /用法：node src\/cli\.mjs download-run/);

  const notFoundDownloadRun = await spawnCli(workspaceDir, ['download-run', '999']);
  assert.equal(notFoundDownloadRun.code, 1);
  assert.match(notFoundDownloadRun.stderr, /找不到下载任务 999/);

  for (const args of [['job'], ['archive', 'abc'], ['wait']]) {
    const res = await spawnCli(workspaceDir, args);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /用法：node src\/cli\.mjs/);
  }
});
