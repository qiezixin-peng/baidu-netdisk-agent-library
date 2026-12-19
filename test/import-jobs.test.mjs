import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../src/db.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, '..');
const workerScriptPath = path.join(repoRoot, 'scripts', 'process-import-jobs.mjs');

const EGO_RUNNER_STUB = `
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const code = Buffer.concat(chunks).toString('utf8');
const tempRoot = process.env.BAIDU_TEMP_ROOT || process.cwd();
await fs.mkdir(tempRoot, { recursive: true });
const runnerFile = path.join(tempRoot, \`ego-stdin-\${process.pid}-\${Date.now()}.mjs\`);
await fs.writeFile(runnerFile, code, 'utf8');
try {
  await import(pathToFileURL(runnerFile).href);
} finally {
  await fs.rm(runnerFile, { force: true });
}
`.trimStart();

async function setupIsolatedWorkspace(t, { sources, queuedSourceIds, exportScript }) {
  const workspaceDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'baidu-import-jobs-'));
  t.after(() => fs.rmSync(workspaceDir, { recursive: true, force: true }));

  const dataDir = path.join(workspaceDir, 'data');
  const importDir = path.join(dataDir, 'import');
  const tempDir = path.join(workspaceDir, 'temp');
  const scriptsDir = path.join(workspaceDir, 'scripts');
  const mockBinDir = path.join(workspaceDir, 'mock-bin');

  await Promise.all([
    fsp.mkdir(importDir, { recursive: true }),
    fsp.mkdir(tempDir, { recursive: true }),
    fsp.mkdir(scriptsDir, { recursive: true }),
    fsp.mkdir(mockBinDir, { recursive: true }),
  ]);

  const egoRunnerPath = path.join(mockBinDir, 'ego-runner.mjs');
  await fsp.writeFile(egoRunnerPath, EGO_RUNNER_STUB, 'utf8');
  await fsp.writeFile(path.join(scriptsDir, 'ego-export.mjs'), exportScript, 'utf8');

  const dbPath = path.join(dataDir, 'library.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  migrate(db);

  const now = new Date().toISOString();
  const insertSource = db.prepare(
    `INSERT INTO sources(id,name,root_name,url,pwd,enabled,scan_status,item_count) VALUES(?,?,?,?,?,1,'not_scanned',0)`
  );
  for (const source of sources) {
    insertSource.run(source.id, source.name, source.rootName || '', source.url, source.pwd || '');
  }

  const jobIds = [];
  const insertJob = db.prepare(
    `INSERT INTO import_jobs(source_id,status,stage,progress,message,created_at,updated_at) VALUES(?,'queued','waiting_for_agent',0,'等待测试执行',?,?)`
  );
  for (const sourceId of queuedSourceIds) {
    const res = insertJob.run(sourceId, now, now);
    jobIds.push(Number(res.lastInsertRowid));
  }
  db.close();

  return { workspaceDir, importDir, tempDir, dbPath, egoRunnerPath, jobIds };
}

async function runImportWorker({ workspaceDir, tempDir, egoRunnerPath }) {
  const env = { ...process.env };
  for (const key of [
    'BAIDU_APP_KEY',
    'BAIDU_SECRET_KEY',
    'BAIDU_APP_NAME',
    'BAIDU_REDIRECT_URI',
    'BAIDU_TASK_SPACE_ID',
    'BAIDU_IMPORT_PAGE',
  ]) {
    delete env[key];
  }
  env.BAIDU_MATERIAL_WORKSPACE = workspaceDir;
  env.BAIDU_TEMP_ROOT = tempDir;
  env.BAIDU_EGO_BROWSER_BIN = process.execPath;
  env.BAIDU_EGO_BROWSER_ARGS = JSON.stringify([egoRunnerPath]);

  return execFileAsync(process.execPath, [workerScriptPath], {
    cwd: workspaceDir,
    env,
    encoding: 'utf8',
  });
}

function readDbState(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    return {
      jobs: db.prepare('SELECT id,source_id,status,stage,progress,message FROM import_jobs ORDER BY id').all(),
      sources: db.prepare('SELECT id,name,scan_status,item_count,error FROM sources ORDER BY id').all(),
      items: db.prepare('SELECT id,source_id,path,name,size FROM items ORDER BY source_id,path').all(),
    };
  } finally {
    db.close();
  }
}

test('空扫描场景：扫描器输出 0 条且未确认空目录时标记为 empty_scan_unverified 而非 complete', async t => {
  const ctx = await setupIsolatedWorkspace(t, {
    sources: [{ id: 1, name: '空扫描分享', rootName: '根目录', url: 'https://pan.baidu.com/s/1EmptyTest' }],
    queuedSourceIds: [1],
    exportScript: `
      import fs from 'node:fs/promises';
      import path from 'node:path';
      const workspaceRoot = process.env.BAIDU_MATERIAL_WORKSPACE;
      for (const source of globalThis.BAIDU_SCAN_SOURCES || []) {
        const filename = path.join(workspaceRoot, 'data', 'import', \`source-\${source.id}.jsonl\`);
        const meta = {
          type: 'source',
          source_id: source.id,
          name: source.name,
          root_name: source.rootName,
          scanned_at: new Date().toISOString(),
          complete: false,
          empty_confirmed: false,
          error: 'empty_scan_unverified',
        };
        await fs.mkdir(path.dirname(filename), { recursive: true });
        await fs.writeFile(filename, JSON.stringify(meta) + '\\n', 'utf8');
        console.log(JSON.stringify({
          exported: true,
          source: source.id,
          filename,
          complete: false,
          emptyConfirmed: false,
          processedDirs: 1,
          items: 0,
        }));
      }
    `,
  });

  await runImportWorker(ctx);
  const state = readDbState(ctx.dbPath);

  assert.equal(state.jobs.length, 1);
  assert.notEqual(state.jobs[0].status, 'complete');
  assert.equal(state.jobs[0].status, 'error');
  assert.equal(state.jobs[0].message, 'empty_scan_unverified');
  assert.notEqual(state.sources[0].scan_status, 'complete');
  assert.equal(state.sources[0].item_count, 0);
  assert.equal(state.items.length, 0);
});

test('空扫描场景（误报 complete 防伪）：0 条结果即使声称 complete 仍阻断并标记 empty_scan_unverified', async t => {
  const ctx = await setupIsolatedWorkspace(t, {
    sources: [{ id: 1, name: '误报空扫描', rootName: '根目录', url: 'https://pan.baidu.com/s/1FakeComplete' }],
    queuedSourceIds: [1],
    exportScript: `
      import fs from 'node:fs/promises';
      import path from 'node:path';
      const workspaceRoot = process.env.BAIDU_MATERIAL_WORKSPACE;
      for (const source of globalThis.BAIDU_SCAN_SOURCES || []) {
        const filename = path.join(workspaceRoot, 'data', 'import', \`source-\${source.id}.jsonl\`);
        const meta = {
          type: 'source',
          source_id: source.id,
          name: source.name,
          root_name: source.rootName,
          scanned_at: new Date().toISOString(),
          complete: true,
        };
        await fs.mkdir(path.dirname(filename), { recursive: true });
        await fs.writeFile(filename, JSON.stringify(meta) + '\\n', 'utf8');
        console.log(JSON.stringify({
          exported: true,
          source: source.id,
          filename,
          complete: true,
          emptyConfirmed: false,
          processedDirs: 1,
          items: 0,
        }));
      }
    `,
  });

  await runImportWorker(ctx);
  const state = readDbState(ctx.dbPath);

  assert.equal(state.jobs.length, 1);
  assert.notEqual(state.jobs[0].status, 'complete');
  assert.equal(state.jobs[0].status, 'error');
  assert.equal(state.jobs[0].message, 'empty_scan_unverified');
  assert.notEqual(state.sources[0].scan_status, 'complete');
  assert.equal(state.sources[0].scan_status, 'error');
  assert.equal(state.sources[0].error, 'empty_scan_unverified');
  assert.equal(state.items.length, 0);
});

test('旧 JSONL 残留场景：预置旧 JSONL 但本轮未生成新结果时不会写入旧条目', async t => {
  const ctx = await setupIsolatedWorkspace(t, {
    sources: [{ id: 1, name: '残留测试分享', rootName: '旧目录', url: 'https://pan.baidu.com/s/1StaleJsonl' }],
    queuedSourceIds: [1],
    exportScript: `
      for (const source of globalThis.BAIDU_SCAN_SOURCES || []) {
        console.log(JSON.stringify({ exported: false, source: source.id, error: '本轮扫描中断' }));
      }
    `,
  });

  const staleFile = path.join(ctx.importDir, 'source-1.jsonl');
  await fsp.writeFile(
    staleFile,
    [
      JSON.stringify({ type: 'source', source_id: 1, name: '旧来源', root_name: '旧目录', complete: true }),
      JSON.stringify({
        type: 'item',
        source_id: 1,
        fs_id: '9001',
        path: '/旧目录/旧残留文件.wav',
        parent_path: '/旧目录',
        name: '旧残留文件.wav',
        size: 1024,
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  await runImportWorker(ctx);
  const state = readDbState(ctx.dbPath);

  assert.equal(state.jobs.length, 1);
  assert.notEqual(state.jobs[0].status, 'complete');
  assert.equal(state.jobs[0].status, 'error');
  assert.notEqual(state.sources[0].scan_status, 'complete');
  assert.equal(state.sources[0].item_count, 0);
  assert.equal(state.items.length, 0);
});

test('本轮新生成 JSONL 场景：仅导入本轮实际生成的条目且来源与数量准确', async t => {
  const ctx = await setupIsolatedWorkspace(t, {
    sources: [
      { id: 1, name: '目标分享', rootName: '新物料', url: 'https://pan.baidu.com/s/1FreshTarget' },
      { id: 2, name: '无关分享', rootName: '其他物料', url: 'https://pan.baidu.com/s/2Unrelated' },
    ],
    queuedSourceIds: [1],
    exportScript: `
      import fs from 'node:fs/promises';
      import path from 'node:path';
      const workspaceRoot = process.env.BAIDU_MATERIAL_WORKSPACE;
      for (const source of globalThis.BAIDU_SCAN_SOURCES || []) {
        const filename = path.join(workspaceRoot, 'data', 'import', \`source-\${source.id}.jsonl\`);
        const lines = [
          JSON.stringify({
            type: 'source',
            source_id: source.id,
            name: source.name,
            root_name: source.rootName,
            scanned_at: new Date().toISOString(),
            complete: true,
          }),
          JSON.stringify({
            type: 'item',
            source_id: source.id,
            fs_id: '101',
            path: '/新物料/曲目A.wav',
            parent_path: '/新物料',
            name: '曲目A.wav',
            size: 2048,
          }),
          JSON.stringify({
            type: 'item',
            source_id: source.id,
            fs_id: '102',
            path: '/新物料/曲目B.mp3',
            parent_path: '/新物料',
            name: '曲目B.mp3',
            size: 4096,
          }),
        ];
        await fs.mkdir(path.dirname(filename), { recursive: true });
        await fs.writeFile(filename, lines.join('\\n') + '\\n', 'utf8');
        console.log(JSON.stringify({
          exported: true,
          source: source.id,
          filename,
          complete: true,
          emptyConfirmed: false,
          processedDirs: 1,
          items: 2,
        }));
      }
    `,
  });

  // 预置旧的 source-1.jsonl 与无关的 source-2.jsonl，验证不会被混入或误导入
  await fsp.writeFile(
    path.join(ctx.importDir, 'source-1.jsonl'),
    [
      JSON.stringify({ type: 'source', source_id: 1, name: '过期来源', root_name: '过期目录', complete: true }),
      JSON.stringify({
        type: 'item',
        source_id: 1,
        fs_id: '888',
        path: '/过期目录/旧曲目.wav',
        parent_path: '/过期目录',
        name: '旧曲目.wav',
        size: 512,
      }),
    ].join('\n') + '\n',
    'utf8'
  );
  await fsp.writeFile(
    path.join(ctx.importDir, 'source-2.jsonl'),
    [
      JSON.stringify({ type: 'source', source_id: 2, name: '无关分享', root_name: '其他物料', complete: true }),
      JSON.stringify({
        type: 'item',
        source_id: 2,
        fs_id: '999',
        path: '/其他物料/不应导入.wav',
        parent_path: '/其他物料',
        name: '不应导入.wav',
        size: 512,
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  await runImportWorker(ctx);
  const state = readDbState(ctx.dbPath);

  assert.equal(state.jobs.length, 1);
  assert.equal(state.jobs[0].status, 'complete');
  assert.equal(state.jobs[0].progress, 100);

  const source1 = state.sources.find(s => s.id === 1);
  const source2 = state.sources.find(s => s.id === 2);
  assert.equal(source1.scan_status, 'complete');
  assert.equal(source1.item_count, 2);
  assert.equal(source2.scan_status, 'not_scanned');
  assert.equal(source2.item_count, 0);

  assert.equal(state.items.length, 2);
  assert.ok(state.items.every(item => item.source_id === 1));
  assert.deepEqual(
    state.items.map(item => item.path),
    ['/新物料/曲目A.wav', '/新物料/曲目B.mp3']
  );
});
