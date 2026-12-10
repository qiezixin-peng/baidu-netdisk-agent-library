import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  dataDir,
  databasePath,
  getWorkspaceRoot,
  projectRoot,
  publicDir,
  sourcesPath,
  workspaceRoot,
} from '../src/paths.mjs';

const expectedRepoRoot = path.resolve(import.meta.dirname, '..');

test('默认解析至当前仓库根目录并导出兼容路径常量', () => {
  const original = process.env.BAIDU_MATERIAL_WORKSPACE;
  delete process.env.BAIDU_MATERIAL_WORKSPACE;
  try {
    assert.equal(getWorkspaceRoot(), expectedRepoRoot);
    assert.equal(workspaceRoot, expectedRepoRoot);
    assert.equal(projectRoot, expectedRepoRoot);
    assert.equal(dataDir, path.join(expectedRepoRoot, 'data'));
    assert.equal(databasePath, path.join(expectedRepoRoot, 'data', 'library.sqlite'));
    assert.equal(publicDir, path.join(expectedRepoRoot, 'public'));
    assert.equal(sourcesPath, path.join(expectedRepoRoot, 'config', 'sources.json'));
  } finally {
    if (original === undefined) delete process.env.BAIDU_MATERIAL_WORKSPACE;
    else process.env.BAIDU_MATERIAL_WORKSPACE = original;
  }
});

test('BAIDU_MATERIAL_WORKSPACE 为空或空白时回退到默认仓库根目录', () => {
  const original = process.env.BAIDU_MATERIAL_WORKSPACE;
  try {
    process.env.BAIDU_MATERIAL_WORKSPACE = '   ';
    assert.equal(getWorkspaceRoot(), expectedRepoRoot);
    process.env.BAIDU_MATERIAL_WORKSPACE = '';
    assert.equal(getWorkspaceRoot(), expectedRepoRoot);
  } finally {
    if (original === undefined) delete process.env.BAIDU_MATERIAL_WORKSPACE;
    else process.env.BAIDU_MATERIAL_WORKSPACE = original;
  }
});

test('BAIDU_MATERIAL_WORKSPACE 环境变量可覆盖工作区根目录（绝对与相对路径）', () => {
  const original = process.env.BAIDU_MATERIAL_WORKSPACE;
  const customAbs = path.join(os.tmpdir(), 'custom-baidu-workspace');
  try {
    process.env.BAIDU_MATERIAL_WORKSPACE = `  ${customAbs}  `;
    assert.equal(getWorkspaceRoot(), path.resolve(customAbs));

    process.env.BAIDU_MATERIAL_WORKSPACE = './relative-workspace';
    assert.equal(getWorkspaceRoot(), path.resolve('./relative-workspace'));
  } finally {
    if (original === undefined) delete process.env.BAIDU_MATERIAL_WORKSPACE;
    else process.env.BAIDU_MATERIAL_WORKSPACE = original;
  }
});

test('子进程设置 BAIDU_MATERIAL_WORKSPACE 时模块级派生路径同步生效', () => {
  const customRoot = path.join(os.tmpdir(), 'env-override-workspace');
  const pathsUrl = pathToFileURL(path.join(expectedRepoRoot, 'src', 'paths.mjs')).href;
  const script = `
    import { getWorkspaceRoot, workspaceRoot, projectRoot, dataDir, databasePath, publicDir, sourcesPath } from ${JSON.stringify(pathsUrl)};
    console.log(JSON.stringify({ fn: getWorkspaceRoot(), workspaceRoot, projectRoot, dataDir, databasePath, publicDir, sourcesPath }));
  `;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, BAIDU_MATERIAL_WORKSPACE: customRoot },
    encoding: 'utf8',
  });
  const parsed = JSON.parse(output.trim());
  const resolved = path.resolve(customRoot);
  assert.equal(parsed.fn, resolved);
  assert.equal(parsed.workspaceRoot, resolved);
  assert.equal(parsed.projectRoot, resolved);
  assert.equal(parsed.dataDir, path.join(resolved, 'data'));
  assert.equal(parsed.databasePath, path.join(resolved, 'data', 'library.sqlite'));
  assert.equal(parsed.publicDir, path.join(resolved, 'public'));
  assert.equal(parsed.sourcesPath, path.join(resolved, 'config', 'sources.json'));
});

test('仓库置于任意临时目录时可基于 import.meta.url 正确推导工作区', t => {
  const movedRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'moved-baidu-repo-'));
  t.after(() => fs.rmSync(movedRepo, { recursive: true, force: true }));

  const movedSrc = path.join(movedRepo, 'src');
  fs.mkdirSync(movedSrc, { recursive: true });
  fs.copyFileSync(path.join(expectedRepoRoot, 'src', 'paths.mjs'), path.join(movedSrc, 'paths.mjs'));

  const movedPathsUrl = pathToFileURL(path.join(movedSrc, 'paths.mjs')).href;
  const env = { ...process.env };
  delete env.BAIDU_MATERIAL_WORKSPACE;
  const output = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', `import { getWorkspaceRoot, dataDir } from ${JSON.stringify(movedPathsUrl)}; console.log(JSON.stringify({ root: getWorkspaceRoot(), dataDir }));`],
    { env, cwd: os.tmpdir(), encoding: 'utf8' }
  );
  const parsed = JSON.parse(output.trim());
  assert.equal(parsed.root, path.resolve(movedRepo));
  assert.equal(parsed.dataDir, path.join(path.resolve(movedRepo), 'data'));
});

test('scripts/*.mjs 不再包含硬编码仓库绝对路径', () => {
  const scriptsDir = path.join(expectedRepoRoot, 'scripts');
  const files = fs.readdirSync(scriptsDir).filter(name => name.endsWith('.mjs'));
  assert.ok(files.length > 0);
  for (const name of files) {
    const content = fs.readFileSync(path.join(scriptsDir, name), 'utf8');
    assert.equal(
      /百度网盘物料库/.test(content),
      false,
      `scripts/${name} 仍包含硬编码仓库路径`
    );
  }
});
