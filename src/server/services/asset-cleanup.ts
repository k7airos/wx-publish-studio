import { readdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Database } from "../db/schema";

const DEFAULT_GC_MIN_AGE_MS = 60 * 60 * 1000;

export interface CleanupOptions {
  /** 仅回收早于此时长的未引用素材记录，避免清理正在编辑或上传中的新素材。 */
  minAgeMs?: number;
  now?: Date;
}

// 回收不再被任何文章、封面模板修订或未裁剪任务引用的素材记录，并清理未入库的孤儿文件。
export async function cleanupUnreferencedAssets(sql: Database, dataDir = "./data", options: CleanupOptions = {}) {
  const minAgeMs = options.minAgeMs ?? DEFAULT_GC_MIN_AGE_MS;
  const cutoff = new Date((options.now ?? new Date()).getTime() - minAgeMs);

  const removedBody = await sql`
    DELETE FROM body_assets ba
    WHERE ba.created_at < ${cutoff}
      AND NOT EXISTS (SELECT 1 FROM cover_template_assets cta WHERE cta.owner_id = ba.owner_id AND cta.asset_id = ba.id)
      AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.owner_id = ba.owner_id AND d.body LIKE '%' || ba.id::text || '%')
      AND NOT EXISTS (
        SELECT 1 FROM jobs j
        WHERE j.owner_id = ba.owner_id
          AND j.pruned_at IS NULL
          AND (
            j.body LIKE '%' || ba.id::text || '%'
            OR j.cover_snapshot->'renderedAsset'->>'id' = ba.id::text
            OR (j.article_snapshot IS NOT NULL AND j.article_snapshot::text LIKE '%' || ba.id::text || '%')
          )
      )
    RETURNING id, storage_path
  `;
  const removedCover = await sql`
    DELETE FROM cover_assets ca
    WHERE ca.created_at < ${cutoff}
      AND NOT EXISTS (SELECT 1 FROM cover_template_revisions ctr WHERE ctr.asset_id = ca.id)
      AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.owner_id = ca.owner_id AND d.body LIKE '%' || ca.id::text || '%')
      AND NOT EXISTS (
        SELECT 1 FROM jobs j
        WHERE j.owner_id = ca.owner_id
          AND j.pruned_at IS NULL
          AND (
            j.body LIKE '%' || ca.id::text || '%'
            OR j.cover_snapshot->'asset'->>'id' = ca.id::text
          )
      )
    RETURNING id, storage_path
  `;

  for (const [directory, rows] of [["body-assets", removedBody], ["assets", removedCover]] as const) {
    const root = join(resolve(dataDir), directory);
    for (const row of rows as any[]) {
      if (row.storage_path) await unlink(join(root, row.storage_path)).catch(() => {});
    }
  }

  for (const [directory, table] of [["assets", "cover_assets"], ["body-assets", "body_assets"]] as const) {
    const root = join(resolve(dataDir), directory);
    const referenced = new Set((await sql.unsafe(`SELECT storage_path FROM ${table} WHERE storage_path IS NOT NULL`)).map((row: any) => row.storage_path));
    const owners = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const owner of owners) {
      if (!owner.isDirectory() || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(owner.name)) continue;
      for (const entry of await readdir(join(root, owner.name), { withFileTypes: true })) {
        const path = join(owner.name, entry.name);
        if (entry.isFile() && /^[a-f\d-]{36}(?:\.jpg)?$/i.test(entry.name) && !referenced.has(path)) await unlink(join(root, path));
      }
    }
  }

  return { removedBodyAssets: removedBody.length, removedCoverAssets: removedCover.length };
}
