import { getAppSetting, upsertAppSetting } from "../db/supabase.js";
import { requireClientSupabase } from "../db/clientSupabase.js";
import {
  getCasesRootPath,
  getLatestDropboxCursor,
  isDropboxCursorReset,
  listDropboxChanges,
} from "./dropboxService.js";
import { logger } from "../utils/logger.js";

const setting = "case_knowledge_changes_v1";
let running = false;
let again = false;
export function changedCases(root: string, changes: Array<{ path: string }>) {
  const prefix = root.replace(/\/+$/, "").toLowerCase() + "/";
  const numbers = new Set<string>();
  for (const { path } of changes) {
    if (!path.toLowerCase().startsWith(prefix)) continue;
    const match = path.substring(prefix.length).match(/^(\d+)\./);
    if (match) numbers.add(match[1]);
  }
  return [...numbers];
}
// Hints only. The assistant owns historical discovery and validates the actual file inventory.
async function drain() {
  const root = getCasesRootPath();
  const saved = await getAppSetting<{ root: string; cursor: string }>(setting);
  let cursor = saved?.root === root ? saved.cursor : null;
  if (!cursor) {
    await upsertAppSetting(setting, {
      root,
      cursor: await getLatestDropboxCursor(root),
    });
    return;
  }
  for (;;) {
    let page;
    try {
      page = await listDropboxChanges(cursor);
    } catch (e) {
      if (!isDropboxCursorReset(e)) throw e;
      await upsertAppSetting(setting, {
        root,
        cursor: await getLatestDropboxCursor(root),
      });
      logger.warn(
        "Change cursor reset. Scheduled assistant reconciliation will cover the gap.",
      );
      return;
    }
    const batch = changedCases(root, page.changes).map((case_number) => ({
      case_number,
      file_id: "refresh:" + case_number,
      rev: crypto.randomUUID(),
      created_at: new Date().toISOString(),
    }));
    if (batch.length) {
      const { error } = await requireClientSupabase()
        .from("case_ai_inbox")
        .upsert(batch, { onConflict: "file_id" });
      if (error) throw error;
    }
    cursor = page.cursor;
    await upsertAppSetting(setting, { root, cursor });
    if (!page.hasMore) return;
  }
}
export async function queueDocumentChanges() {
  if (process.env.CASE_KNOWLEDGE_ENABLED !== "true") return;
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      await drain();
    } while (again);
  } catch {
    logger.warn(
      "Dropbox document hints unavailable. Assistant polling remains independent.",
    );
  } finally {
    running = false;
  }
}
