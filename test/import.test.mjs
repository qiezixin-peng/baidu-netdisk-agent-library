import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../src/db.mjs';
import { importJsonl, validateJsonlRecord } from '../src/importer.mjs';
import { runCli } from '../src/cli.mjs';

function createMemoryDb() {
  const db = new DatabaseSync(':memory:');
  migrate(db);
  db.prepare(`INSERT INTO sources(id,name,root_name,url,pwd) VALUES(1,'来源','根','https://example.test','')`).run();
  db.prepare(`INSERT INTO items(id,source_id,path,parent_path,name,extension) VALUES(9,1,'/根/物料.zip','/根','物料.zip','zip')`).run();
  return db;
}

function mockReadStream(t, contentOrChunks) {
  const chunks = Array.isArray(contentOrChunks) ? contentOrChunks : [contentOrChunks];
  return t.mock.method(fs, 'createReadStream', () => Readable.from(chunks));
}

test('validateJsonlRecord 接受所有合法记录类型', () => {
  assert.doesNotThrow(() => validateJsonlRecord({ type: 'source', source_id: 1, name: '来源' }));
  assert.doesNotThrow(() => validateJsonlRecord({ type: 'item', source_id: 1, path: '/根/a.wav', parent_path: '/根', name: 'a.wav', size: 10 }));
  assert.doesNotThrow(() => validateJsonlRecord({ type: 'archive', item_id: 9, status: 'complete' }));
  assert.doesNotThrow(() => validateJsonlRecord({ type: 'archive_entry', item_id: 9, internal_path: '/a.wav', parent_internal_path: '/', name: 'a.wav', size: 0 }));
});

test('importJsonl 遇畸形 JSON 行立即中止、回滚且不处理后续行', async t => {
  const db = createMemoryDb();
  t.after(() => db.close());

  const lines = [
    `${JSON.stringify({ type: 'source', source_id: 1, name: '来源', complete: false })}\n`,
    `${JSON.stringify({ type: 'item', source_id: 1, fs_id: '10', path: '/根/第一行.wav', parent_path: '/根', name: '第一行.wav', size: 10 })}\n`,
    '{bad json line\n',
    `${JSON.stringify({ type: 'item', source_id: 1, fs_id: '11', path: '/根/后续行.wav', parent_path: '/根', name: '后续行.wav', size: 20 })}\n`,
  ];
  const parseSpy = t.mock.method(JSON, 'parse');
  mockReadStream(t, lines.join(''));

  await assert.rejects(
    importJsonl(db, 'virtual-malformed.jsonl'),
    error => {
      assert.match(error.message, /第 3 行/);
      assert.match(error.message, /virtual-malformed\.jsonl/);
      return true;
    }
  );

  assert.equal(parseSpy.mock.callCount(), 3, '遇到第 3 行错误后不应继续解析第 4 行');
  assert.equal(db.prepare('SELECT COUNT(*) count FROM items WHERE path=?').get('/根/第一行.wav').count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM items WHERE path=?').get('/根/后续行.wav').count, 0);
});

test('importJsonl 拒绝非对象、缺失或未知 type 的记录', async t => {
  const cases = [
    '"just a string"\n',
    '123\n',
    'null\n',
    '[]\n',
    '{}\n',
    `${JSON.stringify({ type: 'unknown', source_id: 1 })}\n`,
  ];

  for (const raw of cases) {
    const db = createMemoryDb();
    mockReadStream(t, raw);
    await assert.rejects(importJsonl(db, 'invalid-type.jsonl'), /第 1 行/);
    db.close();
  }
});

test('importJsonl 对必填字段缺失或类型错误抛出明确校验错误', async t => {
  const badRecords = [
    { record: { type: 'source' }, expected: /source_id/ },
    { record: { type: 'source', source_id: 0 }, expected: /source_id/ },
    { record: { type: 'item', source_id: 1, parent_path: '/根', name: 'a.wav' }, expected: /path/ },
    { record: { type: 'item', source_id: 1, path: '/根/a.wav', name: 'a.wav' }, expected: /parent_path/ },
    { record: { type: 'item', source_id: 1, path: '/根/a.wav', parent_path: '/根', name: '' }, expected: /name/ },
    { record: { type: 'item', source_id: 1, path: '/根/a.wav', parent_path: '/根', name: 'a.wav', size: -1 }, expected: /size/ },
    { record: { type: 'archive' }, expected: /item_id/ },
    { record: { type: 'archive_entry', item_id: 9, parent_internal_path: '/', name: 'a.wav' }, expected: /internal_path/ },
    { record: { type: 'archive_entry', item_id: 9, internal_path: '/a.wav', name: 'a.wav' }, expected: /parent_internal_path/ },
    { record: { type: 'archive_entry', item_id: 9, internal_path: '/a.wav', parent_internal_path: '/', name: '  ' }, expected: /name/ },
  ];

  for (const { record, expected } of badRecords) {
    const db = createMemoryDb();
    mockReadStream(t, `\n${JSON.stringify(record)}\n`);
    await assert.rejects(
      importJsonl(db, 'missing-fields.jsonl'),
      error => {
        assert.match(error.message, /第 2 行/);
        assert.match(error.message, expected);
        return true;
      }
    );
    db.close();
  }
});

test('importJsonl 正常导入合法 JSONL（跳过空行）', async t => {
  const db = createMemoryDb();
  t.after(() => db.close());
  mockReadStream(t, [
    '\n',
    `${JSON.stringify({ type: 'source', source_id: 1, name: '来源', root_name: '根', complete: true })}\n`,
    '   \n',
    `${JSON.stringify({ type: 'item', source_id: 1, fs_id: '42', path: '/根/合法.wav', parent_path: '/根', name: '合法.wav', size: 512 })}\n`,
  ].join(''));

  const result = await importJsonl(db, 'valid.jsonl');
  assert.equal(result.sourceId, 1);
  assert.equal(result.imported, 1);
  assert.equal(result.complete, true);
  assert.equal(db.prepare('SELECT name FROM items WHERE path=?').get('/根/合法.wav').name, '合法.wav');
});

test('CLI import 遇到畸形 JSONL 时输出 stderr 并传播非零退出码', async t => {
  const db = createMemoryDb();
  let dbClosed = false;
  const origClose = db.close.bind(db);
  db.close = () => {
    dbClosed = true;
    origClose();
  };

  mockReadStream(t, [
    `${JSON.stringify({ type: 'source', source_id: 1, name: '来源' })}\n`,
    '{"type":"item","source_id":1\n',
  ].join(''));

  let stdoutText = '';
  let stderrText = '';
  let recordedExitCode = 0;

  const returnCode = await runCli(['import', 'bad-cli.jsonl'], {
    openDatabase: () => db,
    syncConfiguredSources: () => [],
    stdout: { write: chunk => { stdoutText += chunk; } },
    stderr: { write: chunk => { stderrText += chunk; } },
    setExitCode: code => { recordedExitCode = code; },
  });

  assert.equal(returnCode, 1);
  assert.equal(recordedExitCode, 1);
  assert.equal(stdoutText, '');
  assert.match(stderrText, /第 2 行/);
  assert.equal(dbClosed, true);
});

test('CLI import 缺少文件路径参数时返回非零退出码并输出用法', async () => {
  const db = createMemoryDb();
  let stderrText = '';
  let recordedExitCode = 0;

  const returnCode = await runCli(['import'], {
    openDatabase: () => db,
    syncConfiguredSources: () => [],
    stderr: { write: chunk => { stderrText += chunk; } },
    setExitCode: code => { recordedExitCode = code; },
  });

  assert.equal(returnCode, 1);
  assert.equal(recordedExitCode, 1);
  assert.match(stderrText, /用法：node src\/cli\.mjs import/);
});

test('CLI import 合法 JSONL 时返回 0 并输出导入结果', async t => {
  const db = createMemoryDb();
  mockReadStream(t, [
    `${JSON.stringify({ type: 'source', source_id: 1, name: '来源', complete: true })}\n`,
    `${JSON.stringify({ type: 'item', source_id: 1, path: '/根/正常.wav', parent_path: '/根', name: '正常.wav', size: 128 })}\n`,
  ].join(''));

  let stdoutText = '';
  let stderrText = '';
  let recordedExitCode = 0;

  const returnCode = await runCli(['import', 'ok.jsonl'], {
    openDatabase: () => db,
    syncConfiguredSources: () => [],
    stdout: { write: chunk => { stdoutText += chunk; } },
    stderr: { write: chunk => { stderrText += chunk; } },
    setExitCode: code => { recordedExitCode = code; },
  });

  assert.equal(returnCode, 0);
  assert.equal(recordedExitCode, 0);
  assert.equal(stderrText, '');
  const parsed = JSON.parse(stdoutText);
  assert.equal(parsed.imported, 1);
  assert.equal(parsed.complete, true);
});
