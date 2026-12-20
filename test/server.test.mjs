import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../src/db.mjs';
import { start, stop } from '../src/server.mjs';

function createSeededDb() {
  const db = new DatabaseSync(':memory:');
  migrate(db);
  db.prepare(`INSERT INTO sources(id,name,root_name,url,pwd,enabled,scan_status,item_count)
    VALUES(1,'测试物料库','根目录','https://pan.baidu.com/s/1TestShare','a1B2',1,'complete',3)`).run();
  db.prepare(`INSERT INTO items(id,source_id,fs_id,path,parent_path,name,is_dir,size,extension) VALUES
    (1,1,'101','/根目录/分轨文件夹','/根目录','分轨文件夹',1,0,''),
    (2,1,'102','/根目录/分轨文件夹/鼓组.zip','/根目录/分轨文件夹','鼓组.zip',0,2048,'zip'),
    (3,1,'103','/根目录/主唱干声.wav','/根目录','主唱干声.wav',0,1024,'wav')`).run();
  db.prepare(`INSERT INTO archive_scans(item_id,status,provider,errno,message,entry_count,scanned_at)
    VALUES(2,'complete','baidu_zipfile',0,'ok',3,'2026-01-01T00:00:00.000Z')`).run();
  db.prepare(`INSERT INTO archive_entries(id,item_id,internal_path,parent_internal_path,name,is_dir,size,extension,crc32) VALUES
    (10,2,'/鼓组','/','鼓组',1,0,'',NULL),
    (11,2,'/鼓组/底鼓.wav','/鼓组','底鼓.wav',0,512,'wav','1234abcd'),
    (12,2,'/鼓组/._底鼓.wav','/鼓组','._底鼓.wav',0,128,'wav','00000000')`).run();
  db.prepare(`INSERT INTO import_jobs(id,source_id,status,stage,progress,message,created_at,updated_at)
    VALUES(1,1,'queued','waiting_for_agent',0,'等待导入','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`).run();
  return db;
}

async function startTestServer(t, { db = createSeededDb(), startImportWorker = () => {} } = {}) {
  const emptyPublicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baidu-server-public-'));
  const app = await start({ port: 0, host: '127.0.0.1', db, publicDir: emptyPublicDir, startImportWorker });
  t.after(async () => {
    await stop(app);
    db.close();
    fs.rmSync(emptyPublicDir, { recursive: true, force: true });
  });
  return { app, db, baseUrl: `http://${app.host}:${app.port}` };
}

async function readJsonResponse(res) {
  const text = await res.text();
  assert.match(res.headers.get('content-type') || '', /application\/json/i);
  assert.equal(text.trimStart().startsWith('<'), false, `预期 JSON 响应而非 HTML: ${text}`);
  return JSON.parse(text);
}

test('导入 src/server.mjs 不会自动监听且 start/stop 可使用随机端口启停', async t => {
  const db = createSeededDb();
  const emptyPublicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baidu-server-lifecycle-'));
  t.after(async () => {
    await stop();
    db.close();
    fs.rmSync(emptyPublicDir, { recursive: true, force: true });
  });

  const app = await start({ port: 0, host: '127.0.0.1', db, publicDir: emptyPublicDir, startImportWorker: () => {} });
  assert.ok(Number.isInteger(app.port) && app.port > 0);

  const res = await fetch(`http://${app.host}:${app.port}/api/status`);
  assert.equal(res.status, 200);
  const status = await readJsonResponse(res);
  assert.equal(status.ok, true);
  assert.equal(status.database, true);
  assert.equal(status.item_count, 3);

  await stop();
  await assert.rejects(fetch(`http://${app.host}:${app.port}/api/status`));

  // 关闭后可再次调用 start() 且 stop() 幂等
  const app2 = await start({ port: 0, host: '127.0.0.1', db, publicDir: emptyPublicDir, startImportWorker: () => {} });
  assert.ok(app2.port > 0);
  await stop();
  await stop();
});

test('GET /api/agent/search、browse、archive、archive-entry 与 preview 返回预期 200 JSON 结构', async t => {
  const { baseUrl } = await startTestServer(t);

  const searchRes = await fetch(`${baseUrl}/api/agent/search?q=${encodeURIComponent('鼓')}`);
  assert.equal(searchRes.status, 200);
  const searchBody = await readJsonResponse(searchRes);
  assert.equal(searchBody.q, '鼓');
  assert.equal(searchBody.total, 1);
  assert.equal(searchBody.items.length, 1);
  assert.equal(searchBody.items[0].name, '鼓组.zip');
  assert.equal(searchBody.items[0].is_dir, false);
  assert.equal(searchBody.items[0].type, 'archive');
  assert.equal(searchBody.archiveEntryTotal, 2);
  assert.equal(searchBody.archiveEntries.length, 2);
  assert.equal(searchBody.archiveEntries.some(entry => entry.name === '._底鼓.wav'), false);

  const browseRes = await fetch(`${baseUrl}/api/agent/browse?source=1&path=${encodeURIComponent('/根目录')}`);
  assert.equal(browseRes.status, 200);
  const browseBody = await readJsonResponse(browseRes);
  assert.equal(browseBody.source, 1);
  assert.equal(browseBody.path, '/根目录');
  assert.equal(browseBody.items.length, 2);
  assert.equal(browseBody.items[0].is_dir, true);
  assert.equal(browseBody.items[0].type, 'folder');

  const archiveRes = await fetch(`${baseUrl}/api/agent/archive?item=2&path=${encodeURIComponent('/鼓组')}`);
  assert.equal(archiveRes.status, 200);
  const archiveBody = await readJsonResponse(archiveRes);
  assert.equal(archiveBody.archive.id, 2);
  assert.equal(archiveBody.path, '/鼓组');
  assert.deepEqual(archiveBody.entries.map(entry => entry.name), ['底鼓.wav']);

  const entryRes = await fetch(`${baseUrl}/api/agent/archive-entry/11`);
  assert.equal(entryRes.status, 200);
  const entryBody = await readJsonResponse(entryRes);
  assert.equal(entryBody.entry.id, 11);
  assert.equal(entryBody.entry.type, 'archive_entry');

  const previewRes = await fetch(`${baseUrl}/api/agent/preview/2`);
  assert.equal(previewRes.status, 200);
  const previewBody = await readJsonResponse(previewRes);
  assert.equal(previewBody.item.id, 2);
  assert.equal(previewBody.archivePath, '/');
  assert.deepEqual(previewBody.archiveEntries.map(entry => entry.name), ['鼓组']);
});

test('/api/agent/download-plan、download-jobs 与 import-jobs 读写及状态更新正常', async t => {
  let workerCalled = 0;
  const { baseUrl } = await startTestServer(t, {
    startImportWorker: () => { workerCalled += 1; }
  });

  const planRes = await fetch(`${baseUrl}/api/agent/download-plan`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ itemIds: [3], archiveEntryIds: [11], mode: 'download' })
  });
  assert.equal(planRes.status, 201);
  const planBody = await readJsonResponse(planRes);
  assert.equal(planBody.ok, true);
  assert.equal(planBody.status, 'queued');
  assert.equal(planBody.count, 2);
  assert.equal(planBody.plan.length, 2);

  const listJobsRes = await fetch(`${baseUrl}/api/agent/download-jobs`);
  assert.equal(listJobsRes.status, 200);
  const listJobsBody = await readJsonResponse(listJobsRes);
  assert.equal(listJobsBody.jobs.length, 1);
  assert.equal(listJobsBody.jobs[0].id, planBody.jobId);

  const detailRes = await fetch(`${baseUrl}/api/agent/download-jobs/${planBody.jobId}`);
  assert.equal(detailRes.status, 200);
  const detailBody = await readJsonResponse(detailRes);
  assert.equal(detailBody.job.id, planBody.jobId);
  assert.equal(detailBody.entries.length, 2);

  const patchDownloadRes = await fetch(`${baseUrl}/api/agent/download-jobs/${planBody.jobId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'complete', message: '已提取', outputDir: 'D:/temp/out' })
  });
  assert.equal(patchDownloadRes.status, 200);
  const patchDownloadBody = await readJsonResponse(patchDownloadRes);
  assert.equal(patchDownloadBody.ok, true);
  assert.equal(patchDownloadBody.job.status, 'complete');
  assert.equal(patchDownloadBody.job.output_dir, 'D:/temp/out');

  const enqueueRes = await fetch(`${baseUrl}/api/imports`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://pan.baidu.com/s/1NewShareTest', pwd: 'x9Y8' })
  });
  assert.equal(enqueueRes.status, 201);
  const enqueueBody = await readJsonResponse(enqueueRes);
  assert.equal(enqueueBody.ok, true);
  assert.equal(enqueueBody.status, 'queued');
  assert.equal(workerCalled, 1);

  const importJobsRes = await fetch(`${baseUrl}/api/agent/import-jobs`);
  assert.equal(importJobsRes.status, 200);
  const importJobsBody = await readJsonResponse(importJobsRes);
  assert.ok(importJobsBody.jobs.some(job => job.id === enqueueBody.jobId));

  const patchImportRes = await fetch(`${baseUrl}/api/agent/import-jobs/${enqueueBody.jobId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'running', stage: 'scanning', progress: 45, message: '扫描中' })
  });
  assert.equal(patchImportRes.status, 200);
  const patchImportBody = await readJsonResponse(patchImportRes);
  assert.equal(patchImportBody.ok, true);
  assert.equal(patchImportBody.job.status, 'running');
  assert.equal(patchImportBody.job.progress, 45);
});

test('未知路径与不存在的资源均返回 404 JSON 响应', async t => {
  const { baseUrl } = await startTestServer(t);

  for (const pathname of [
    '/api/agent/unknown-endpoint',
    '/nonexistent-static-page',
    '/api/agent/download-jobs/99999',
    '/api/agent/archive-entry/99999',
    '/api/agent/preview/99999',
  ]) {
    const res = await fetch(`${baseUrl}${pathname}`);
    assert.equal(res.status, 404, `pathname=${pathname}`);
    const body = await readJsonResponse(res);
    assert.equal(typeof body.error, 'string');
    assert.ok(body.error.length > 0);
  }
});

test('错误输入与异常路径返回结构化 4xx/5xx JSON 错误响应而非 HTML', async t => {
  const { baseUrl } = await startTestServer(t);

  const missingItemRes = await fetch(`${baseUrl}/api/agent/archive`);
  assert.equal(missingItemRes.status, 400);
  assert.deepEqual(await readJsonResponse(missingItemRes), { error: 'item_required' });

  const emptyPlanRes = await fetch(`${baseUrl}/api/agent/download-plan`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ itemIds: [], archiveEntryIds: [] })
  });
  assert.equal(emptyPlanRes.status, 400);
  assert.deepEqual(await readJsonResponse(emptyPlanRes), { error: 'empty_download_plan' });

  const malformedJsonRes = await fetch(`${baseUrl}/api/agent/download-plan`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{invalid-json'
  });
  assert.equal(malformedJsonRes.status, 400);
  const malformedBody = await readJsonResponse(malformedJsonRes);
  assert.equal(typeof malformedBody.error, 'string');

  const invalidStatusRes = await fetch(`${baseUrl}/api/agent/import-jobs/1`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'unsupported_status' })
  });
  assert.equal(invalidStatusRes.status, 400);
  assert.deepEqual(await readJsonResponse(invalidStatusRes), { error: 'invalid_status' });

  const invalidShareRes = await fetch(`${baseUrl}/api/imports`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com/not-baidu' })
  });
  assert.equal(invalidShareRes.status, 400);
  assert.deepEqual(await readJsonResponse(invalidShareRes), { error: 'invalid_baidu_share_url' });

  const invalidAuthModeRes = await fetch(`${baseUrl}/api/auth/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'password' })
  });
  assert.equal(invalidAuthModeRes.status, 400);
  assert.deepEqual(await readJsonResponse(invalidAuthModeRes), { error: 'unsupported_login_mode' });
});

test('未预期的服务端异常返回 500 结构化 JSON 错误响应', async t => {
  const brokenDb = {
    prepare() {
      throw new Error('simulated_db_failure');
    },
    close() {}
  };
  const { baseUrl } = await startTestServer(t, { db: brokenDb });

  const res = await fetch(`${baseUrl}/api/agent/search?q=test`);
  assert.equal(res.status, 500);
  assert.deepEqual(await readJsonResponse(res), { error: 'simulated_db_failure' });
});
