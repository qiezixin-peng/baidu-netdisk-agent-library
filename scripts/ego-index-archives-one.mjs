const fs = await import('node:fs');
const path = await import('node:path');
const { pathToFileURL } = await import('node:url');
const { getWorkspaceRoot } = await import('../src/paths.mjs');

const workspaceRoot = getWorkspaceRoot();
globalThis.BAIDU_MATERIAL_SPACE_ID = 32;
globalThis.BAIDU_ARCHIVE_PAGE_LABEL = 'p6';
globalThis.BAIDU_ARCHIVE_MAX = 1;
const targetScript = path.join(workspaceRoot, 'scripts', 'ego-index-archives.mjs');
await import(fs.existsSync(targetScript) ? pathToFileURL(targetScript).href : './ego-index-archives.mjs');
