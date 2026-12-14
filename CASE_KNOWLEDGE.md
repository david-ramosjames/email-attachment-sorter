# Approved uploads and Dropbox changes

Set CASE_KNOWLEDGE_ENABLED=true only after client Supabase migration 008 and the assistant worker are ready. Confirm the same client database, Dropbox namespace and case root on both services. Leave the flag unset to disable notifications.

Approved uploads send a revision-specific classification excerpt through the service-only case_ai_inbox. The excerpt is a hint, never proof of full coverage. The signed Dropbox webhook also queues case numbers via a dedicated cursor in app_settings. Neither path blocks the existing photo workflow. The assistant scans existing folders independently and verifies case identity and file revision. Polling and weekly reconciliation cover missed events. No content goes to a new external endpoint.

## Optional model routing

SORTER_MODEL sets classification and expense extraction. SORTER_MEDICAL_MODEL selects medical extraction. SORTER_VISION_MODEL selects OCR and captions unless the Evidence Photos settings explicitly choose a model. The initial targets are gpt-6-luna for text and gpt-6.1-terra for medical and vision.

An unavailable primary, incomplete output or malformed JSON falls back to the original OPENAI_MODEL or OPENAI_VISION_MODEL. Refusals are respected. The retry wraps only model calls. Disable overrides by removing these three SORTER variables and restarting. Approval, exact case checks and confidence rules are unchanged. Disable CASE_KNOWLEDGE_ENABLED independently to stop hints.

Run npm run build and npx tsx --test tests/*.test.ts before deployment.
