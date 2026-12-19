import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildAuthorizeUrl,
  buildListAllUrl,
  buildUserInfoUrl,
  exchangeAuthorizationCode,
  getAccessToken,
  getOpenUserInfo,
  listAllRecursive,
  mapListAllRecord,
  openApiReadiness,
  openConfigPath,
  openTokenPath,
  readOpenConfig,
  readOpenToken,
  writeOpenToken,
} from '../src/baidu-open-api.mjs';

const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'baidu-open-api-test-'));
const originalEnv = {
  BAIDU_APP_KEY: process.env.BAIDU_APP_KEY,
  BAIDU_SECRET_KEY: process.env.BAIDU_SECRET_KEY,
  BAIDU_APP_NAME: process.env.BAIDU_APP_NAME,
  BAIDU_REDIRECT_URI: process.env.BAIDU_REDIRECT_URI,
};

const isolatedConfigPath = path.join(tempWorkspace, 'config', 'baidu-open.local.json');
const isolatedTokenPath = path.join(tempWorkspace, 'data', 'runtime', 'baidu-open-token.json');
const realConfigPath = path.resolve(openConfigPath);
const realTokenPath = path.resolve(openTokenPath);
const realTokenDir = path.dirname(realTokenPath);

function resolveTestFilePath(targetPath) {
  const resolved = path.resolve(String(targetPath));
  if (resolved === realConfigPath) return isolatedConfigPath;
  if (resolved === realTokenPath) return isolatedTokenPath;
  if (resolved === realTokenDir) return path.dirname(isolatedTokenPath);
  return targetPath;
}

function isolateOpenFiles(t) {
  const origReadFileSync = fs.readFileSync.bind(fs);
  const origMkdir = fsp.mkdir.bind(fsp);
  const origWriteFile = fsp.writeFile.bind(fsp);
  t.mock.method(fs, 'readFileSync', (p, ...args) => origReadFileSync(resolveTestFilePath(p), ...args));
  t.mock.method(fsp, 'mkdir', (p, ...args) => origMkdir(resolveTestFilePath(p), ...args));
  t.mock.method(fsp, 'writeFile', (p, ...args) => origWriteFile(resolveTestFilePath(p), ...args));
}

async function resetWorkspaceFiles() {
  for (const key of ['BAIDU_APP_KEY', 'BAIDU_SECRET_KEY', 'BAIDU_APP_NAME', 'BAIDU_REDIRECT_URI']) {
    delete process.env[key];
  }
  await fsp.rm(path.join(tempWorkspace, 'config'), { recursive: true, force: true });
  await fsp.rm(path.join(tempWorkspace, 'data'), { recursive: true, force: true });
}

async function writeConfigFixture(config) {
  await fsp.mkdir(path.dirname(isolatedConfigPath), { recursive: true });
  await fsp.writeFile(isolatedConfigPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

async function writeTokenFixture(token) {
  await fsp.mkdir(path.dirname(isolatedTokenPath), { recursive: true });
  await fsp.writeFile(isolatedTokenPath, `${JSON.stringify(token, null, 2)}\n`, 'utf8');
}

function createJsonResponse(payload, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: async () => payload,
  };
}

beforeEach(async () => {
  await resetWorkspaceFiles();
});

after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tempWorkspace, { recursive: true, force: true });
});

test('readOpenConfig 默认回退、读取配置文件并允许环境变量覆盖', async t => {
  isolateOpenFiles(t);

  assert.deepEqual(readOpenConfig(), {
    appKey: '',
    secretKey: '',
    appName: '',
    redirectUri: 'oob',
  });

  await writeConfigFixture({
    appKey: 'file-key',
    secretKey: 'file-secret',
    appName: 'file-app',
    redirectUri: 'https://example.test/callback',
  });
  assert.deepEqual(readOpenConfig(), {
    appKey: 'file-key',
    secretKey: 'file-secret',
    appName: 'file-app',
    redirectUri: 'https://example.test/callback',
  });

  process.env.BAIDU_APP_KEY = 'env-key';
  process.env.BAIDU_APP_NAME = 'env-app';
  assert.deepEqual(readOpenConfig(), {
    appKey: 'env-key',
    secretKey: 'file-secret',
    appName: 'env-app',
    redirectUri: 'https://example.test/callback',
  });

  await fsp.writeFile(isolatedConfigPath, '{bad-json', 'utf8');
  delete process.env.BAIDU_APP_KEY;
  delete process.env.BAIDU_APP_NAME;
  assert.deepEqual(readOpenConfig(), {
    appKey: '',
    secretKey: '',
    appName: '',
    redirectUri: 'oob',
  });
});

test('writeOpenToken 与 readOpenToken 持久化读写并处理缺失或损坏 JSON', async t => {
  isolateOpenFiles(t);

  assert.equal(readOpenToken(), null);

  const token = {
    accessToken: 'at-1',
    refreshToken: 'rt-1',
    expiresAt: 1_800_000_000_000,
    scope: 'basic,netdisk',
  };
  await writeOpenToken(token);
  assert.deepEqual(readOpenToken(), token);

  const rawText = await fsp.readFile(isolatedTokenPath, 'utf8');
  assert.equal(rawText, `${JSON.stringify(token, null, 2)}\n`);

  await fsp.writeFile(isolatedTokenPath, 'not-valid-json', 'utf8');
  assert.equal(readOpenToken(), null);
});

test('openApiReadiness 正确判定配置、授权和 5 分钟刷新窗口', async t => {
  isolateOpenFiles(t);
  const now = 1_700_000_000_000;

  assert.deepEqual(openApiReadiness(now), {
    configured: false,
    authorized: false,
    tokenFresh: false,
    appName: null,
  });

  await writeConfigFixture({
    appKey: 'k1',
    secretKey: 's1',
    appName: 'demo-app',
  });

  await writeTokenFixture({
    accessToken: 'at-boundary',
    refreshToken: 'rt-1',
    expiresAt: now + 5 * 60_000,
  });
  assert.deepEqual(openApiReadiness(now), {
    configured: true,
    authorized: true,
    tokenFresh: false,
    appName: 'demo-app',
  });

  await writeTokenFixture({
    accessToken: 'at-fresh',
    refreshToken: 'rt-1',
    expiresAt: now + 5 * 60_000 + 1,
  });
  assert.deepEqual(openApiReadiness(now), {
    configured: true,
    authorized: true,
    tokenFresh: true,
    appName: 'demo-app',
  });

  await writeTokenFixture({
    refreshToken: 'rt-only',
  });
  assert.deepEqual(openApiReadiness(now), {
    configured: true,
    authorized: true,
    tokenFresh: false,
    appName: 'demo-app',
  });
});

test('buildAuthorizeUrl 校验 AppKey 并生成完整的扫码授权 URL', () => {
  assert.throws(
    () => buildAuthorizeUrl({ appKey: '', redirectUri: 'oob' }, 'state-1'),
    /缺少百度开放平台 AppKey/
  );

  const result = buildAuthorizeUrl(
    { appKey: 'app-123', redirectUri: 'https://localhost/cb' },
    'state-xyz'
  );
  assert.equal(result.state, 'state-xyz');
  const parsed = new URL(result.url);
  assert.equal(parsed.origin + parsed.pathname, 'https://openapi.baidu.com/oauth/2.0/authorize');
  assert.equal(parsed.searchParams.get('response_type'), 'code');
  assert.equal(parsed.searchParams.get('client_id'), 'app-123');
  assert.equal(parsed.searchParams.get('redirect_uri'), 'https://localhost/cb');
  assert.equal(parsed.searchParams.get('scope'), 'basic,netdisk');
  assert.equal(parsed.searchParams.get('state'), 'state-xyz');
  assert.equal(parsed.searchParams.get('qrcode'), '1');
  assert.equal(parsed.searchParams.get('qrcodeW'), '320');
  assert.equal(parsed.searchParams.get('qrcodeH'), '320');
});

test('exchangeAuthorizationCode 成功用授权码换取 Token 并持久化', async t => {
  isolateOpenFiles(t);
  await writeConfigFixture({
    appKey: 'app-key-1',
    secretKey: 'secret-key-1',
    appName: 'demo-app',
    redirectUri: 'oob',
  });

  const fetchMock = t.mock.fn(async () =>
    createJsonResponse({
      access_token: 'new-access-token',
      refresh_token: 'new-refresh-token',
      expires_in: 7200,
      scope: 'basic,netdisk',
    })
  );

  const beforeCall = Date.now();
  const token = await exchangeAuthorizationCode('auth-code-999', fetchMock);
  const afterCall = Date.now();

  assert.equal(fetchMock.mock.callCount(), 1);
  const [requestUrl, requestOptions] = fetchMock.mock.calls[0].arguments;
  assert.equal(requestUrl.origin + requestUrl.pathname, 'https://openapi.baidu.com/oauth/2.0/token');
  assert.equal(requestUrl.searchParams.get('grant_type'), 'authorization_code');
  assert.equal(requestUrl.searchParams.get('code'), 'auth-code-999');
  assert.equal(requestUrl.searchParams.get('client_id'), 'app-key-1');
  assert.equal(requestUrl.searchParams.get('client_secret'), 'secret-key-1');
  assert.equal(requestUrl.searchParams.get('redirect_uri'), 'oob');
  assert.deepEqual(requestOptions.headers, { 'User-Agent': 'pan.baidu.com' });

  assert.equal(token.accessToken, 'new-access-token');
  assert.equal(token.refreshToken, 'new-refresh-token');
  assert.equal(token.scope, 'basic,netdisk');
  assert.ok(token.expiresAt >= beforeCall + 7200 * 1000);
  assert.ok(token.expiresAt <= afterCall + 7200 * 1000);
  assert.ok(!Number.isNaN(Date.parse(token.updatedAt)));
  assert.deepEqual(readOpenToken(), token);
});

test('exchangeAuthorizationCode 在缺少凭据或 OAuth 返回错误时报错且不写入无效 Token', async t => {
  isolateOpenFiles(t);

  const neverCalledFetch = t.mock.fn(async () => createJsonResponse({}));
  await assert.rejects(
    exchangeAuthorizationCode('code-1', neverCalledFetch),
    /缺少百度开放平台 AppKey\/SecretKey/
  );
  assert.equal(neverCalledFetch.mock.callCount(), 0);

  await writeConfigFixture({
    appKey: 'app-key-1',
    secretKey: 'secret-key-1',
    appName: 'demo-app',
  });
  const existingToken = {
    accessToken: 'existing-at',
    refreshToken: 'existing-rt',
    expiresAt: Date.now() + 60_000,
  };
  await writeTokenFixture(existingToken);

  const oauthErrorFetch = t.mock.fn(async () =>
    createJsonResponse(
      { error: 'invalid_grant', error_description: 'authorization code expired' },
      { ok: false, status: 400 }
    )
  );
  await assert.rejects(
    exchangeAuthorizationCode('expired-code', oauthErrorFetch),
    /百度 OAuth 失败: authorization code expired/
  );
  assert.equal(oauthErrorFetch.mock.callCount(), 1);
  assert.deepEqual(readOpenToken(), existingToken);

  const httpErrorFetch = t.mock.fn(async () =>
    createJsonResponse({}, { ok: false, status: 502 })
  );
  await assert.rejects(
    exchangeAuthorizationCode('code-502', httpErrorFetch),
    /百度 OAuth 失败: 502/
  );
  assert.deepEqual(readOpenToken(), existingToken);
});

test('getAccessToken 在配置缺失、缺少 refreshToken 或本地 Token 仍新鲜时避免无效刷新请求', async t => {
  isolateOpenFiles(t);
  const fetchMock = t.mock.fn(async () => createJsonResponse({}));

  await writeConfigFixture({ appKey: 'k1', secretKey: 's1' });
  assert.equal(await getAccessToken(fetchMock), null);
  assert.equal(fetchMock.mock.callCount(), 0);

  await writeConfigFixture({ appKey: 'k1', secretKey: 's1', appName: 'demo-app' });
  assert.equal(await getAccessToken(fetchMock), null);
  assert.equal(fetchMock.mock.callCount(), 0);

  await writeTokenFixture({
    accessToken: 'fresh-token',
    refreshToken: 'rt-1',
    expiresAt: Date.now() + 10 * 60_000,
  });
  assert.equal(await getAccessToken(fetchMock), 'fresh-token');
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('getAccessToken 在 Token 过期时通过默认 globalThis.fetch 使用 refresh_token 刷新并落盘', async t => {
  isolateOpenFiles(t);
  await writeConfigFixture({
    appKey: 'app-key-refresh',
    secretKey: 'secret-key-refresh',
    appName: 'demo-app',
  });
  await writeTokenFixture({
    accessToken: 'stale-token',
    refreshToken: 'rt-old',
    expiresAt: Date.now() + 4 * 60_000,
  });

  const globalFetchMock = t.mock.method(globalThis, 'fetch', async () =>
    createJsonResponse({
      access_token: 'refreshed-access-token',
      refresh_token: 'rt-new',
      expires_in: 3600,
      scope: 'basic,netdisk',
    })
  );

  const accessToken = await getAccessToken();

  assert.equal(accessToken, 'refreshed-access-token');
  assert.equal(globalFetchMock.mock.callCount(), 1);
  const [requestUrl, requestOptions] = globalFetchMock.mock.calls[0].arguments;
  assert.equal(requestUrl.origin + requestUrl.pathname, 'https://openapi.baidu.com/oauth/2.0/token');
  assert.equal(requestUrl.searchParams.get('grant_type'), 'refresh_token');
  assert.equal(requestUrl.searchParams.get('refresh_token'), 'rt-old');
  assert.equal(requestUrl.searchParams.get('client_id'), 'app-key-refresh');
  assert.equal(requestUrl.searchParams.get('client_secret'), 'secret-key-refresh');
  assert.deepEqual(requestOptions.headers, { 'User-Agent': 'pan.baidu.com' });

  const persisted = readOpenToken();
  assert.equal(persisted.accessToken, 'refreshed-access-token');
  assert.equal(persisted.refreshToken, 'rt-new');
});

test('getAccessToken 在 refresh_token 刷新失败时抛出可识别错误且不重试', async t => {
  isolateOpenFiles(t);
  await writeConfigFixture({
    appKey: 'app-key-refresh',
    secretKey: 'secret-key-refresh',
    appName: 'demo-app',
  });
  const staleToken = {
    accessToken: 'stale-token',
    refreshToken: 'rt-revoked',
    expiresAt: Date.now() - 10_000,
  };
  await writeTokenFixture(staleToken);

  const fetchMock = t.mock.fn(async () =>
    createJsonResponse(
      { error: 'invalid_grant', error_description: 'refresh token revoked' },
      { ok: false, status: 400 }
    )
  );

  await assert.rejects(
    getAccessToken(fetchMock),
    /百度 OAuth 失败: refresh token revoked/
  );
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(readOpenToken(), staleToken);
});

test('buildUserInfoUrl 与 getOpenUserInfo 验证参数、Headers 及会员等级映射', async t => {
  const url = buildUserInfoUrl('token-uinfo');
  assert.equal(url.origin + url.pathname, 'https://pan.baidu.com/rest/2.0/xpan/nas');
  assert.equal(url.searchParams.get('method'), 'uinfo');
  assert.equal(url.searchParams.get('access_token'), 'token-uinfo');

  await assert.rejects(
    getOpenUserInfo('', t.mock.fn()),
    /缺少百度开放平台 Access Token/
  );

  const svipFetch = t.mock.fn(async () =>
    createJsonResponse({ errno: 0, uk: 987654, vip_type: 2 })
  );
  assert.deepEqual(await getOpenUserInfo('token-svip', svipFetch), {
    accountId: '987654',
    vipType: 2,
    membership: 'svip',
  });
  assert.equal(svipFetch.mock.callCount(), 1);
  const [reqUrl, reqOpts] = svipFetch.mock.calls[0].arguments;
  assert.equal(reqUrl.searchParams.get('method'), 'uinfo');
  assert.equal(reqUrl.searchParams.get('access_token'), 'token-svip');
  assert.deepEqual(reqOpts.headers, { 'User-Agent': 'pan.baidu.com' });

  const vipFetch = t.mock.fn(async () =>
    createJsonResponse({ errno: 0, netdisk_name: 'tester_vip', vip_type: 1 })
  );
  assert.deepEqual(await getOpenUserInfo('token-vip', vipFetch), {
    accountId: 'tester_vip',
    vipType: 1,
    membership: 'vip',
  });

  const standardFetch = t.mock.fn(async () =>
    createJsonResponse({ errno: 0, vip_type: 0 })
  );
  assert.deepEqual(await getOpenUserInfo('token-std', standardFetch), {
    accountId: '',
    vipType: 0,
    membership: 'standard',
  });
});

test('getOpenUserInfo 在鉴权错误或 HTTP 401 时抛出稳定错误且不重试', async t => {
  const errnoFetch = t.mock.fn(async () =>
    createJsonResponse({ errno: -6, errmsg: 'Invalid Access Token' })
  );
  await assert.rejects(
    getOpenUserInfo('expired-token', errnoFetch),
    /^Error: uinfo errno=-6 Invalid Access Token$/
  );
  assert.equal(errnoFetch.mock.callCount(), 1);

  const http401Fetch = t.mock.fn(async () =>
    createJsonResponse({}, { ok: false, status: 401 })
  );
  await assert.rejects(
    getOpenUserInfo('unauthorized-token', http401Fetch),
    /^Error: uinfo errno=401$/
  );
  assert.equal(http401Fetch.mock.callCount(), 1);
});

test('buildListAllUrl 与 listAllRecursive 验证递归分页请求参数、onPage 回调与结果汇总', async t => {
  const listUrl = buildListAllUrl({
    accessToken: 'tok-list',
    directory: '/apps/demo/Agent自动导入_1',
    start: 20,
    limit: 500,
  });
  assert.equal(listUrl.origin + listUrl.pathname, 'https://pan.baidu.com/rest/2.0/xpan/multimedia');
  assert.equal(listUrl.searchParams.get('method'), 'listall');
  assert.equal(listUrl.searchParams.get('access_token'), 'tok-list');
  assert.equal(listUrl.searchParams.get('path'), '/apps/demo/Agent自动导入_1');
  assert.equal(listUrl.searchParams.get('web'), '1');
  assert.equal(listUrl.searchParams.get('recursion'), '1');
  assert.equal(listUrl.searchParams.get('start'), '20');
  assert.equal(listUrl.searchParams.get('limit'), '500');

  const fetchMock = t.mock.fn(async url => {
    const start = url.searchParams.get('start');
    if (start === '0') {
      return createJsonResponse({
        errno: 0,
        has_more: 1,
        cursor: 'cursor-page-2',
        list: [{ fs_id: 101, path: '/apps/demo/Agent自动导入_1/A.wav' }],
      });
    }
    return createJsonResponse({
      errno: 0,
      has_more: 0,
      list: [{ fs_id: 102, path: '/apps/demo/Agent自动导入_1/B.zip' }],
    });
  });

  const pageEvents = [];
  const result = await listAllRecursive({
    accessToken: 'tok-list',
    directory: '/apps/demo/Agent自动导入_1',
    limit: 500,
    fetchImpl: fetchMock,
    onPage: async info => {
      pageEvents.push(info);
    },
  });

  assert.equal(fetchMock.mock.callCount(), 2);
  assert.equal(fetchMock.mock.calls[0].arguments[0].searchParams.get('start'), '0');
  assert.equal(fetchMock.mock.calls[1].arguments[0].searchParams.get('start'), 'cursor-page-2');
  assert.deepEqual(fetchMock.mock.calls[0].arguments[1].headers, { 'User-Agent': 'pan.baidu.com' });
  assert.deepEqual(fetchMock.mock.calls[1].arguments[1].headers, { 'User-Agent': 'pan.baidu.com' });

  assert.equal(result.pages, 2);
  assert.equal(result.records.length, 2);
  assert.deepEqual(pageEvents, [
    { pages: 1, count: 1, pageCount: 1, cursor: 'cursor-page-2', hasMore: true },
    { pages: 2, count: 2, pageCount: 1, cursor: undefined, hasMore: false },
  ]);
});

test('listAllRecursive 在鉴权错误码、HTTP 失败或无效/重复游标时抛出可识别异常', async t => {
  const authFailFetch = t.mock.fn(async () =>
    createJsonResponse({ errno: -6, errmsg: 'Access Token invalid' })
  );
  await assert.rejects(
    listAllRecursive({
      accessToken: 'bad-token',
      directory: '/apps/demo/Agent自动导入_2',
      fetchImpl: authFailFetch,
    }),
    /^Error: listall errno=-6 Access Token invalid$/
  );
  assert.equal(authFailFetch.mock.callCount(), 1);

  const emptyCursorFetch = t.mock.fn(async () =>
    createJsonResponse({ errno: 0, has_more: 1, cursor: '', list: [] })
  );
  await assert.rejects(
    listAllRecursive({
      accessToken: 'tok',
      directory: '/apps/demo/Agent自动导入_2',
      fetchImpl: emptyCursorFetch,
    }),
    /listall 返回了无效或重复游标/
  );

  const dupCursorFetch = t.mock.fn(async () =>
    createJsonResponse({ errno: 0, has_more: 1, cursor: 'same-cursor', list: [] })
  );
  await assert.rejects(
    listAllRecursive({
      accessToken: 'tok',
      directory: '/apps/demo/Agent自动导入_2',
      fetchImpl: dupCursorFetch,
    }),
    /listall 返回了无效或重复游标/
  );
  assert.equal(dupCursorFetch.mock.callCount(), 2);
});

test('mapListAllRecord 规范化路径、目录、扩展名截断与分享打开链接', () => {
  const dirItem = mapListAllRecord(
    {
      fs_id: 1,
      path: '/apps/demo/Agent自动导入_5/歌曲物料',
      is_dir: 1,
      size: 0,
      server_mtime: 1700000001,
      category: 6,
    },
    {
      sourceId: 5,
      tempRoot: '/apps/demo/Agent自动导入_5',
      sourceUrl: 'https://pan.baidu.com/s/1demo',
    }
  );
  assert.deepEqual(dirItem, {
    type: 'item',
    source_id: 5,
    fs_id: '1',
    path: '/歌曲物料',
    parent_path: '/',
    name: '歌曲物料',
    is_dir: true,
    size: 0,
    server_mtime: 1700000001,
    category: 6,
    md5: null,
    extension: '',
    open_url: 'https://pan.baidu.com/s/1demo#list/path=%2F%E6%AD%8C%E6%9B%B2%E7%89%A9%E6%96%99&vmode=list',
  });

  const fileItem = mapListAllRecord(
    {
      fs_id: 2,
      path: '/apps/demo/Agent自动导入_5//歌曲物料/分轨.SUPERLONGEXTENSIONNAME123',
      server_filename: '分轨.SUPERLONGEXTENSIONNAME123',
      isdir: 0,
      size: '4096',
      md5: 'abc123',
    },
    {
      sourceId: 5,
      tempRoot: '/apps/demo/Agent自动导入_5',
      sourceUrl: 'https://pan.baidu.com/s/1demo',
    }
  );
  assert.equal(fileItem.path, '/歌曲物料/分轨.SUPERLONGEXTENSIONNAME123');
  assert.equal(fileItem.parent_path, '/歌曲物料');
  assert.equal(fileItem.is_dir, false);
  assert.equal(fileItem.size, 4096);
  assert.equal(fileItem.extension, 'superlongextensionna');
  assert.equal(fileItem.md5, 'abc123');
  assert.equal(
    fileItem.open_url,
    'https://pan.baidu.com/s/1demo#list/path=%2F%E6%AD%8C%E6%9B%B2%E7%89%A9%E6%96%99&vmode=list'
  );
});
