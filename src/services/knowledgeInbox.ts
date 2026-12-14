import { getClientSupabase } from "../db/clientSupabase.js";
import type { DocumentExtractionResult } from "./documentExtractor.js";
import { logger } from "../utils/logger.js";

export async function signalDocument(
  caseNumber: string,
  file: { id: string; path: string; rev: string },
  hint?: DocumentExtractionResult | null,
) {
  if (process.env.CASE_KNOWLEDGE_ENABLED !== "true") return;
  try {
    const client = getClientSupabase();
    if (!client) throw Error("Client Supabase missing");
    const { error } = await client
      .from("case_ai_inbox")
      .upsert(
        {
          file_id: file.id,
          case_number: caseNumber,
          path: file.path,
          rev: file.rev,
          excerpt: hint?.excerpt ?? null,
          method: hint?.method ?? null,
          created_at: new Date().toISOString(),
        },
        { onConflict: "file_id" },
      )
      .abortSignal(AbortSignal.timeout(4000));
    if (error) throw error;
  } catch {
    logger.warn(
      "Document notification failed; Dropbox reconciliation required",
      { caseNumber },
    );
  }
}
