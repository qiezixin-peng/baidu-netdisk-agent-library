import path from 'node:path';
import { fileURLToPath } from 'node:url';

function getDefaultWorkspaceRoot() {
  try {
    if (import.meta?.url?.startsWith('file:')) {
      return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    }
  } catch {}
  return path.resolve(process.cwd());
}

/**
 * Resolve the workspace root from BAIDU_MATERIAL_WORKSPACE or relative to this module.
 * @returns {string}
 */
export function getWorkspaceRoot() {
  const configured = process.env.BAIDU_MATERIAL_WORKSPACE?.trim();
  if (configured) {
    return path.resolve(configured);
  }
  return getDefaultWorkspaceRoot();
}

export const workspaceRoot = getWorkspaceRoot();
export const projectRoot = workspaceRoot;
export const dataDir = path.join(projectRoot, 'data');
export const databasePath = path.join(dataDir, 'library.sqlite');
export const publicDir = path.join(projectRoot, 'public');
export const sourcesPath = path.join(projectRoot, 'config', 'sources.json');
