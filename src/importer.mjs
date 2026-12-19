import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { extensionOf } from './db.mjs';

function assertPositiveInteger(value, field) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`字段 ${field} 必须是正整数`);
  }
}

function assertNonEmptyString(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`字段 ${field} 必须是非空字符串`);
  }
}

function assertOptionalNonNegativeNumber(value, field) {
  if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
    throw new Error(`字段 ${field} 必须是非负数字`);
  }
}

/**
 * 校验单行 JSONL 记录的类型与必填字段结构。
 */
export function validateJsonlRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('JSONL 记录必须是对象');
  }
  assertNonEmptyString(value.type, 'type');
  switch (value.type) {
    case 'source':
      assertPositiveInteger(value.source_id, 'source_id');
      return;
    case 'archive':
      assertPositiveInteger(value.item_id, 'item_id');
      return;
    case 'archive_entry':
      assertPositiveInteger(value.item_id, 'item_id');
      assertNonEmptyString(value.internal_path, 'internal_path');
      assertNonEmptyString(value.parent_internal_path, 'parent_internal_path');
      assertNonEmptyString(value.name, 'name');
      assertOptionalNonNegativeNumber(value.size, 'size');
      return;
    case 'item':
      assertPositiveInteger(value.source_id, 'source_id');
      assertNonEmptyString(value.path, 'path');
      assertNonEmptyString(value.parent_path, 'parent_path');
      assertNonEmptyString(value.name, 'name');
      assertOptionalNonNegativeNumber(value.size, 'size');
      return;
    default:
      throw new Error(`不支持的记录类型 type=${value.type}`);
  }
}

export async function importJsonl(db, filename) {
  const upsertItem = db.prepare(`
    INSERT INTO items(source_id,fs_id,path,parent_path,name,is_dir,size,server_mtime,category,md5,extension,open_url)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(source_id,path) DO UPDATE SET
      fs_id=excluded.fs_id, parent_path=excluded.parent_path, name=excluded.name,
      is_dir=excluded.is_dir, size=excluded.size, server_mtime=excluded.server_mtime,
      category=excluded.category, md5=excluded.md5, extension=excluded.extension,
      open_url=excluded.open_url
  `);
  const upsertArchiveEntry = db.prepare(`
    INSERT INTO archive_entries(item_id,internal_path,parent_internal_path,name,is_dir,size,extension,crc32)
    VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(item_id,internal_path) DO UPDATE SET
      parent_internal_path=excluded.parent_internal_path, name=excluded.name,
      is_dir=excluded.is_dir, size=excluded.size, extension=excluded.extension,
      crc32=excluded.crc32
  `);
  const upsertArchiveScan = db.prepare(`
    INSERT INTO archive_scans(item_id,status,provider,errno,message,entry_count,scanned_at)
    VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(item_id) DO UPDATE SET status=excluded.status, provider=excluded.provider,
      errno=excluded.errno, message=excluded.message, entry_count=excluded.entry_count,
      scanned_at=excluded.scanned_at
  `);
  let sourceMeta = null;
  let archiveMeta = null;
  let count = 0;
  let archiveEntries = 0;
  let lineNumber = 0;
  let inTransaction = false;
  let input = null;
  let lines = null;
  try {
    input = fs.createReadStream(filename, { encoding: 'utf8' });
    lines = readline.createInterface({ input, crlfDelay: Infinity });
    db.exec('BEGIN');
    inTransaction = true;
    for await (const raw of lines) {
      lineNumber += 1;
      if (!raw.trim()) continue;
      let value;
      try {
        value = JSON.parse(raw);
        validateJsonlRecord(value);
      } catch (error) {
        throw new Error(`JSONL 第 ${lineNumber} 行无效 (${path.basename(filename)}): ${error.message}`, { cause: error });
      }
      if (value.type === 'source') {
        sourceMeta = value;
        continue;
      }
      if (value.type === 'archive') {
        archiveMeta = value;
        if (value.replace_entries && value.item_id) {
          db.prepare('DELETE FROM archive_entries WHERE item_id=?').run(value.item_id);
        }
        continue;
      }
      if (value.type === 'archive_entry') {
        const isDir = value.is_dir ? 1 : 0;
        upsertArchiveEntry.run(
          value.item_id, value.internal_path, value.parent_internal_path,
          value.name, isDir, Number(value.size || 0),
          value.extension || extensionOf(value.name, isDir), value.crc32 || null
        );
        archiveEntries += 1;
        continue;
      }
      const isDir = value.is_dir ? 1 : 0;
      upsertItem.run(
        value.source_id, String(value.fs_id || ''), value.path, value.parent_path,
        value.name, isDir, Number(value.size || 0), value.server_mtime || null,
        value.category ?? null, value.md5 || null,
        value.extension || extensionOf(value.name, isDir), value.open_url || null
      );
      count += 1;
    }
    if (sourceMeta?.source_id) {
      const emptyUnverified = Boolean(sourceMeta.complete) && count === 0 && sourceMeta.empty_confirmed !== true;
      db.prepare(`UPDATE sources SET
        name=CASE WHEN ?!='' THEN ? ELSE name END,
        root_name=CASE WHEN ?!='' THEN ? ELSE root_name END,
        last_scan_at=?, scan_status=?, item_count=(SELECT COUNT(*) FROM items WHERE source_id=?), error=? WHERE id=?`)
        .run(sourceMeta.name || '', sourceMeta.name || '', sourceMeta.root_name || '', sourceMeta.root_name || '',
          sourceMeta.scanned_at || new Date().toISOString(), emptyUnverified ? 'error' : sourceMeta.complete ? 'complete' : 'partial',
          sourceMeta.source_id, emptyUnverified ? 'empty_scan_unverified' : null, sourceMeta.source_id);
      if (emptyUnverified) sourceMeta.complete = false;
    }
    if (archiveMeta?.item_id) {
      upsertArchiveScan.run(
        archiveMeta.item_id, archiveMeta.status || 'complete', archiveMeta.provider || 'baidu_zipfile',
        archiveMeta.errno ?? null, archiveMeta.message || null,
        archiveMeta.entry_count ?? archiveEntries, archiveMeta.scanned_at || new Date().toISOString()
      );
    }
    if (!sourceMeta?.source_id && !archiveMeta?.item_id) throw new Error('导入文件缺少 source 或 archive 元数据');
    db.exec('COMMIT');
    inTransaction = false;
  } catch (error) {
    if (inTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    lines?.close();
    input?.destroy?.();
  }
  return {
    sourceId: sourceMeta?.source_id || null,
    archiveItemId: archiveMeta?.item_id || null,
    imported: count,
    archiveEntries,
    complete: Boolean(sourceMeta?.complete || archiveMeta?.status === 'complete')
  };
}
