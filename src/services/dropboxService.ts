import { Dropbox } from 'dropbox';
import { getEnv } from '../config/env.js';
import {
  dropboxAuthMode,
  getDropboxAccessToken,
  isExpiredDropboxTokenError,
  refreshDropboxAccessToken,
  staticTokenRetryHelp,
  usesDropboxRefreshToken,
} from './dropboxAuth.js';
import { logger } from '../utils/logger.js';

/** Resolved after first successful discovery (may differ from env). */
let resolvedCasesRoot: string | null = null;
/** Dropbox Business namespace for API path root (team vs home). */
let resolvedNamespaceId: string | null = null;

function getNamespaceId(): string | null {
  return resolvedNamespaceId ?? getEnv().DROPBOX_NAMESPACE_ID ?? null;
}

async function getDropboxClient(namespaceId?: string | null): Promise<Dropbox> {
  const token = await getDropboxAccessToken();
  // undefined → default env/resolved namespace; null → force no Path-Root (for ns: paths).
  const ns = namespaceId === undefined ? getNamespaceId() : namespaceId;
  if (ns) {
    return new Dropbox({
      accessToken: token,
      pathRoot: JSON.stringify({ '.tag': 'namespace_id', namespace_id: ns }),
    });
  }
  return new Dropbox({ accessToken: token });
}

/** Run a Dropbox API call; on expired_access_token refresh once and retry (refresh-token mode only). */
export async function withDropboxApi<T>(
  namespaceId: string | null | undefined,
  fn: (client: Dropbox) => Promise<T>
): Promise<T> {
  try {
    return await fn(await getDropboxClient(namespaceId));
  } catch (err) {
    const message = extractDropboxError(err);
    if (!isExpiredDropboxTokenError(message)) throw err;
    if (!usesDropboxRefreshToken()) {
      throw new Error(staticTokenRetryHelp());
    }
    logger.info('Dropbox API returned expired token — refreshing and retrying');
    await refreshDropboxAccessToken();
    return await fn(await getDropboxClient(namespaceId));
  }
}

export function getCasesRootPath(): string {
  return resolvedCasesRoot ?? getEnv().DROPBOX_CASES_ROOT;
}

export function getResolvedNamespaceId(): string | null {
  return resolvedNamespaceId;
}

function normalizePath(path: string): string {
  const p = path.startsWith('/') ? path : `/${path}`;
  return p.replace(/\/+/g, '/');
}

import {
  parseCaseNumberFromDropboxFolder,
} from '../constants/rjlFolders.js';

function matchesCasesRootHint(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.includes('ramos james law cases') ||
    lower.includes('ramos james law') ||
    (lower.includes('ramos') && lower.includes('cases'))
  );
}

export interface DropboxFolderEntry {
  name: string;
  path: string;
}

export interface DropboxTreeEntry {
  type: 'file' | 'folder';
  name: string;
  path: string;
  id: string | null;
  size: number | null;
}

async function listFolderEntriesInternal(
  path: string,
  namespaceId?: string | null
): Promise<{ entries: DropboxFolderEntry[]; error?: string }> {
  const normalized = path === '' ? '' : normalizePath(path);
  const entries: DropboxFolderEntry[] = [];

  try {
    await withDropboxApi(namespaceId, async (client) => {
      let result = await client.filesListFolder({ path: normalized });
      for (;;) {
        for (const e of result.result.entries) {
          if (e['.tag'] === 'folder') {
            entries.push({
              name: e.name,
              path: (e as { path_display: string }).path_display,
            });
          }
        }
        if (!result.result.has_more) break;
        result = await client.filesListFolderContinue({ cursor: result.result.cursor });
      }
    });
    return { entries };
  } catch (err) {
    const message = extractDropboxError(err);
    logger.warn('listFolderEntries failed', { path: normalized, namespaceId, error: message });
    return { entries: [], error: message };
  }
}

export function extractDropboxError(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as {
      error?:
        | string
        | {
            error_summary?: string;
            error?: { '.tag'?: string } | string;
            error_description?: string;
          };
      error_summary?: string;
      message?: string;
      status?: number;
      response?: { data?: unknown; body?: unknown };
      headers?: Record<string, string> | Headers;
    };
    if (typeof e.error_summary === 'string' && e.error_summary.trim()) return e.error_summary;
    if (typeof e.error === 'string' && e.error.trim()) return e.error;
    if (e.error && typeof e.error === 'object') {
      if (e.error.error_summary) {
        const summary = e.error.error_summary;
        // "other/..." is useless alone — include the raw body for diagnosis.
        if (/^other\/?\.*/i.test(summary) || summary === 'other') {
          try {
            return `${summary} ${JSON.stringify(e.error)}`;
          } catch {
            return summary;
          }
        }
        return summary;
      }
      if (typeof e.error.error === 'string') return e.error.error;
      if (e.error.error_description) return e.error.error_description;
      if (e.error.error && typeof e.error.error === 'object' && e.error.error['.tag']) {
        return e.error.error['.tag'];
      }
      try {
        return JSON.stringify(e.error);
      } catch {
        /* fall through */
      }
    }
    const responseBody = e.response?.data ?? e.response?.body;
    if (responseBody != null) {
      try {
        const text =
          typeof responseBody === 'string' ? responseBody : JSON.stringify(responseBody);
        if (text.trim()) return text;
      } catch {
        /* fall through */
      }
    }
    if (e.status && e.message) return `${e.message} (status ${e.status})`;
    if (e.message) return e.message;
    if (e.status) return `Response failed with a ${e.status} code`;
  }
  return String(err);
}

export function dropboxHttpStatus(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const status = (err as { status?: unknown }).status;
  return typeof status === 'number' ? status : null;
}

/** Dropbox / gateway 5xx — often transient; Approve should allow retry. */
export function isTransientDropboxError(err: unknown): boolean {
  const status = dropboxHttpStatus(err);
  if (status != null && status >= 500 && status <= 599) return true;
  const msg = extractDropboxError(err).toLowerCase();
  return (
    /\b50[0-4]\b/.test(msg) ||
    msg.includes('internal server error') ||
    msg.includes('service unavailable') ||
    msg.includes('bad gateway') ||
    msg.includes('not implemented')
  );
}

/** Dropbox metadata ids already look like `id:…` — never prefix twice. */
export function dropboxIdPath(fileId: string): string {
  const trimmed = fileId.trim();
  if (!trimmed) throw new Error('Empty Dropbox file id');
  return trimmed.startsWith('id:') ? trimmed : `id:${trimmed}`;
}

/** Dropbox filesUpload mode:add returns 409 when the path already exists. */
export function isDropboxFileConflict(err: unknown): boolean {
  const msg = extractDropboxError(err).toLowerCase();
  return (
    msg.includes('409') ||
    msg.includes('path/conflict/file') ||
    msg.includes('path/conflict') ||
    msg.includes('already exists')
  );
}

export function isDropboxSharedLinkExists(err: unknown): boolean {
  return extractDropboxError(err).toLowerCase().includes('shared_link_already_exists');
}

export interface DropboxConnectionStatus {
  ok: boolean;
  authMode?: 'refresh_token' | 'static_access_token' | 'misconfigured';
  accountEmail?: string;
  accountName?: string;
  homePath?: string;
  rootNamespaceId?: string;
  homeNamespaceId?: string;
  error?: string;
}

/** Verifies Dropbox credentials (refresh token or static access token). */
export async function verifyDropboxConnection(): Promise<DropboxConnectionStatus> {
  try {
    const account = await withDropboxApi(undefined, (client) =>
      client.usersGetCurrentAccount()
    );
    const root = account.result.root_info;
    const status: DropboxConnectionStatus = {
      ok: true,
      authMode: dropboxAuthMode(),
      accountEmail: account.result.email,
      accountName: account.result.name.display_name,
    };
    if (root['.tag'] === 'user') {
      const userRoot = root as { home_path?: string; root_namespace_id?: string; home_namespace_id?: string };
      status.homePath = userRoot.home_path;
      status.rootNamespaceId = userRoot.root_namespace_id;
      status.homeNamespaceId = userRoot.home_namespace_id;
    }
    return status;
  } catch (err) {
    return { ok: false, error: extractDropboxError(err) };
  }
}

export interface DiscoverCasesRootResult {
  path: string | null;
  source: string | null;
  namespaceId: string | null;
  caseFolderCount: number;
  tried: Array<{ path: string; source: string; folderCount: number; error?: string }>;
  dropboxConnection: DropboxConnectionStatus;
}

/**
 * Finds the RAMOS JAMES LAW CASES root — including shared/mounted folders.
 */
export async function discoverCasesRoot(): Promise<DiscoverCasesRootResult> {
  const tried: DiscoverCasesRootResult['tried'] = [];
  const dropboxConnection = await verifyDropboxConnection();

  if (!dropboxConnection.ok) {
    return {
      path: null,
      source: null,
      namespaceId: null,
      caseFolderCount: 0,
      tried,
      dropboxConnection,
    };
  }

  const finish = (
    path: string,
    source: string,
    caseFolderCount: number
  ): DiscoverCasesRootResult => ({
    path,
    source,
    namespaceId: resolvedNamespaceId,
    caseFolderCount,
    tried,
    dropboxConnection,
  });

  const envRoot = normalizePath(getEnv().DROPBOX_CASES_ROOT);

  const tryPath = async (
    path: string,
    source: string,
    namespaceId?: string | null
  ): Promise<string | null> => {
    const { entries, error } = await listFolderEntriesInternal(path, namespaceId);
    const label = namespaceId ? `${source} (ns:${namespaceId.slice(0, 8)}…)` : source;
    tried.push({ path, source: label, folderCount: entries.length, error });

    const caseFolders = entries.filter((e) => parseCaseNumberFromDropboxFolder(e.name));

    if (caseFolders.length > 0) {
      resolvedCasesRoot = normalizePath(path === '' && entries.length === 1 && matchesCasesRootHint(entries[0].name)
        ? `/${entries[0].name}`
        : path);
      if (namespaceId) resolvedNamespaceId = namespaceId;
      logger.info('Discovered Dropbox cases root', {
        path: resolvedCasesRoot,
        source: label,
        caseFolderCount: caseFolders.length,
        namespaceId,
      });
      return resolvedCasesRoot;
    }

    // Direct hit: listing the cases root itself (subfolders are case folders)
    if (entries.length > 0 && (path.includes('RAMOS') || matchesCasesRootHint(path))) {
      resolvedCasesRoot = normalizePath(path);
      if (namespaceId) resolvedNamespaceId = namespaceId;
      return resolvedCasesRoot;
    }

    return null;
  };

  // Dropbox Business: try team root namespace first (shared "RAMOS JAMES LAW CASES" lives here)
  if (dropboxConnection.rootNamespaceId) {
    const ns = dropboxConnection.rootNamespaceId;
    const teamCandidates = [
      { path: '/RAMOS JAMES LAW CASES', source: 'team_root_namespace' },
      { path: envRoot, source: 'team_root_env' },
      { path: '', source: 'team_root_list' },
    ];
    for (const c of teamCandidates) {
      const found = await tryPath(c.path, c.source, ns);
      if (found) {
        return finish(found, c.source, tried[tried.length - 1].folderCount);
      }
    }
  }

  // User home namespace (/David Eagan/...)
  if (dropboxConnection.homeNamespaceId) {
    const ns = dropboxConnection.homeNamespaceId;
    const homeCandidates = [
      { path: '/RAMOS JAMES LAW CASES', source: 'home_namespace' },
      { path: envRoot, source: 'home_namespace_env' },
      { path: '', source: 'home_namespace_list' },
    ];
    for (const c of homeCandidates) {
      const found = await tryPath(c.path, c.source, ns);
      if (found) {
        return finish(found, c.source, tried[tried.length - 1].folderCount);
      }
    }
  }

  const candidates: Array<{ path: string; source: string }> = [
    { path: envRoot, source: 'env_DROPBOX_CASES_ROOT' },
    { path: '/RAMOS JAMES LAW CASES', source: 'shared_name_default' },
    { path: '/David Eagan/RAMOS JAMES LAW CASES', source: 'nested_default' },
  ];

  for (const c of candidates) {
    const found = await tryPath(c.path, c.source);
    if (found) {
      return finish(found, c.source, tried[tried.length - 1].folderCount);
    }
  }

  // Scan default namespace home
  const homeResult = await listFolderEntriesInternal('');
  tried.push({
    path: '(account root)',
    source: 'account_root_scan',
    folderCount: homeResult.entries.length,
    error: homeResult.error,
  });

  for (const folder of homeResult.entries) {
    if (matchesCasesRootHint(folder.name)) {
      const found = await tryPath(folder.path, 'account_root_match');
      if (found) {
        return finish(found, 'account_root_match', tried[tried.length - 1].folderCount);
      }
    }
  }

  // Shared folders available to mount (and often already visible in /)
  try {
    const mountable = await withDropboxApi(undefined, (client) =>
      client.sharingListMountableFolders({})
    );
    for (const folder of mountable.result.entries) {
      if (!matchesCasesRootHint(folder.name)) continue;
      const folderPath = folder.path_lower
        ? normalizePath(folder.path_lower)
        : normalizePath(`/${folder.name}`);
      const found = await tryPath(folderPath, 'sharing_list_mountable');
      if (found) {
        return finish(found, 'sharing_list_mountable', tried[tried.length - 1].folderCount);
      }
    }
  } catch (err) {
    logger.warn('sharingListMountableFolders failed', { err: extractDropboxError(err) });
  }

  // Team / shared folders the user is a member of
  try {
    const shared = await withDropboxApi(undefined, (client) => client.sharingListFolders({}));
    for (const folder of shared.result.entries) {
      if (!matchesCasesRootHint(folder.name)) continue;
      const folderPath = folder.path_lower
        ? normalizePath(folder.path_lower)
        : normalizePath(`/${folder.name}`);
      const found = await tryPath(folderPath, 'sharing_list_folders');
      if (found) {
        return finish(found, 'sharing_list_folders', tried[tried.length - 1].folderCount);
      }
    }
  } catch (err) {
    logger.warn('sharingListFolders failed', { err: extractDropboxError(err) });
  }

  return {
    path: null,
    source: null,
    namespaceId: null,
    caseFolderCount: 0,
    tried,
    dropboxConnection,
  };
}

export async function listCaseFolders(
  rootPath: string,
  namespaceId?: string | null
): Promise<DropboxFolderEntry[]> {
  const { entries } = await listFolderEntriesInternal(rootPath, namespaceId ?? getNamespaceId());
  return entries;
}

/** List every file and folder below a Dropbox path, including nested provider folders. */
export async function listDropboxTree(folderPath: string): Promise<DropboxTreeEntry[]> {
  const normalized = normalizePath(folderPath);
  const entries: DropboxTreeEntry[] = [];

  await withDropboxApi(undefined, async (client) => {
    let result = await client.filesListFolder({
      path: normalized,
      recursive: true,
      include_deleted: false,
    });
    for (;;) {
      for (const entry of result.result.entries) {
        if (entry['.tag'] !== 'file' && entry['.tag'] !== 'folder') continue;
        const value = entry as {
          '.tag': 'file' | 'folder';
          name: string;
          path_display?: string;
          path_lower?: string;
          id?: string;
          size?: number;
        };
        // Prefer path_display, then path_lower. Never fall back to
        // `${case}/${name}` for nested files — that drops intermediate folders
        // and makes filesDownload fail with path/not_found.
        const path = value.path_display ?? value.path_lower;
        if (!path) {
          logger.warn('Dropbox tree entry missing path', {
            name: value.name,
            id: value.id ?? null,
            parent: normalized,
          });
          continue;
        }
        entries.push({
          type: value['.tag'],
          name: value.name,
          path,
          id: value.id ?? null,
          size: value.size ?? null,
        });
      }
      if (!result.result.has_more) break;
      result = await client.filesListFolderContinue({ cursor: result.result.cursor });
    }
  });

  return entries;
}

/**
 * Fast path: use DROPBOX_CASES_ROOT + DROPBOX_NAMESPACE_ID from env (no full discovery scan).
 */
export async function resolveCasesRootFromEnv(): Promise<{
  path: string;
  namespaceId: string;
  folderCount: number;
} | null> {
  const root = normalizePath(getEnv().DROPBOX_CASES_ROOT);
  const ns = getEnv().DROPBOX_NAMESPACE_ID;
  if (!ns) return null;

  if (usesDropboxRefreshToken()) {
    try {
      await refreshDropboxAccessToken();
    } catch (err) {
      logger.error('Dropbox token refresh failed before sync', { err: String(err) });
      return null;
    }
  }

  resolvedNamespaceId = ns;
  const { entries, error } = await listFolderEntriesInternal(root, ns);
  if (error) {
    logger.warn('resolveCasesRootFromEnv failed', {
      root,
      namespaceId: ns,
      error,
      hint: 'Usually expired token, wrong DROPBOX_NAMESPACE_ID, or path not visible in that namespace',
    });
    return null;
  }
  if (entries.length === 0) return null;

  resolvedCasesRoot = root;
  return { path: root, namespaceId: ns, folderCount: entries.length };
}

export async function ensureFolderExists(folderPath: string): Promise<boolean> {
  const normalized = folderPath.startsWith('/') ? folderPath : `/${folderPath}`;
  try {
    await withDropboxApi(undefined, (client) =>
      client.filesCreateFolderV2({ path: normalized, autorename: false })
    );
    return true;
  } catch (err: unknown) {
    const summary = extractDropboxError(err);
    if (summary.includes('path/conflict/folder')) return false;
    throw err;
  }
}

export async function fileExistsInDropbox(
  folderPath: string,
  filename: string
): Promise<boolean> {
  const normalized = folderPath.startsWith('/') ? folderPath : `/${folderPath}`;
  const fullPath = `${normalized}/${filename}`.replace(/\/+/g, '/');
  try {
    await withDropboxApi(undefined, (client) => client.filesGetMetadata({ path: fullPath }));
    return true;
  } catch {
    return false;
  }
}

export async function getDropboxFileMetadata(
  filePath: string
): Promise<{ id: string; path: string } | null> {
  const normalized = filePath.startsWith('/') ? filePath : `/${filePath}`;
  try {
    const response = await withDropboxApi(undefined, (client) =>
      client.filesGetMetadata({ path: normalized })
    );
    const result = response.result as { id?: string; path_display?: string };
    if (!result.id) return null;
    return {
      id: result.id,
      path: result.path_display ?? normalized,
    };
  } catch {
    return null;
  }
}

export async function uploadFileToDropbox(
  folderPath: string,
  filename: string,
  contents: Buffer
): Promise<{ path: string; id: string; rev: string; folderCreated: boolean }> {
  const normalized = folderPath.startsWith('/') ? folderPath : `/${folderPath}`;
  const folderCreated = await ensureFolderExists(normalized);
  const fullPath = `${normalized}/${filename}`.replace(/\/+/g, '/');
  // Node fetch/undici is happier with Uint8Array than Buffer for Content-Length.
  const bytes = Uint8Array.from(contents);
  const size = bytes.byteLength;

  // Simple upload for small files; session upload for larger ones (and as 501 fallback).
  const SIMPLE_UPLOAD_MAX = 8 * 1024 * 1024;

  const trySimple = async () => {
    const response = await withDropboxApi(undefined, (client) =>
      client.filesUpload({
        path: fullPath,
        contents: bytes,
        mode: { '.tag': 'add' },
        autorename: false,
        mute: true,
      })
    );
    return {
      path: response.result.path_display ?? fullPath,
      id: response.result.id, rev: response.result.rev,
    };
  };

  const trySession = async () => {
    const CHUNK = 4 * 1024 * 1024;

    if (size === 0) {
      const start = await withDropboxApi(undefined, (client) =>
        client.filesUploadSessionStart({
          close: true,
          contents: new Uint8Array(0),
        })
      );
      const finished = await withDropboxApi(undefined, (client) =>
        client.filesUploadSessionFinish({
          cursor: { session_id: start.result.session_id, offset: 0 },
          commit: {
            path: fullPath,
            mode: { '.tag': 'add' },
            autorename: false,
            mute: true,
          },
          contents: new Uint8Array(0),
        })
      );
      return {
        path: finished.result.path_display ?? fullPath,
        id: finished.result.id, rev: finished.result.rev,
      };
    }

    // Put all but the last chunk via start/append; commit the last chunk via finish.
    const lastChunkStart = size <= CHUNK ? 0 : size - (size % CHUNK || CHUNK);
    const bodyChunksEnd = lastChunkStart;

    let sessionId: string;
    let offset = 0;

    if (bodyChunksEnd === 0) {
      // Entire file fits in the finish call — open an empty session first.
      const start = await withDropboxApi(undefined, (client) =>
        client.filesUploadSessionStart({
          close: false,
          contents: new Uint8Array(0),
        })
      );
      sessionId = start.result.session_id;
      offset = 0;
    } else {
      const first = bytes.subarray(0, Math.min(CHUNK, bodyChunksEnd));
      const start = await withDropboxApi(undefined, (client) =>
        client.filesUploadSessionStart({
          close: false,
          contents: first,
        })
      );
      sessionId = start.result.session_id;
      offset = first.byteLength;

      while (offset < bodyChunksEnd) {
        const end = Math.min(offset + CHUNK, bodyChunksEnd);
        const chunk = bytes.subarray(offset, end);
        await withDropboxApi(undefined, (client) =>
          client.filesUploadSessionAppendV2({
            cursor: { session_id: sessionId, offset },
            close: false,
            contents: chunk,
          })
        );
        offset = end;
      }
    }

    const lastChunk = bytes.subarray(lastChunkStart);
    const finished = await withDropboxApi(undefined, (client) =>
      client.filesUploadSessionFinish({
        cursor: { session_id: sessionId, offset },
        commit: {
          path: fullPath,
          mode: { '.tag': 'add' },
          autorename: false,
          mute: true,
        },
        contents: lastChunk,
      })
    );
    return {
      path: finished.result.path_display ?? fullPath,
      id: finished.result.id, rev: finished.result.rev,
    };
  };

  const withRetry = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (!isTransientDropboxError(err)) throw err;
      logger.warn('Dropbox upload transient error — retrying once', {
        path: fullPath,
        size,
        mode: label,
        status: dropboxHttpStatus(err),
        err: extractDropboxError(err),
      });
      await new Promise((r) => setTimeout(r, 1500));
      return await fn();
    }
  };

  try {
    const uploaded =
      size > SIMPLE_UPLOAD_MAX
        ? await withRetry('session', trySession)
        : await withRetry('simple', trySimple);
    return { ...uploaded, folderCreated };
  } catch (err) {
    // Some environments reject simple filesUpload with 501; session upload often works.
    if (size <= SIMPLE_UPLOAD_MAX && isTransientDropboxError(err)) {
      logger.warn('Dropbox simple upload failed — falling back to upload session', {
        path: fullPath,
        size,
        status: dropboxHttpStatus(err),
        err: extractDropboxError(err),
      });
      const uploaded = await withRetry('session_fallback', trySession);
      return { ...uploaded, folderCreated };
    }
    logger.error('Dropbox upload exhausted retries', {
      path: fullPath,
      size,
      status: dropboxHttpStatus(err),
      err: extractDropboxError(err),
    });
    throw err;
  }
}

function coerceDropboxBinary(result: {
  fileBinary?: unknown;
  fileBlob?: unknown;
}): Buffer | null {
  const raw = result.fileBinary ?? result.fileBlob;
  if (raw == null) return null;
  if (Buffer.isBuffer(raw)) return raw.length ? raw : null;
  if (raw instanceof ArrayBuffer) {
    return raw.byteLength ? Buffer.from(raw) : null;
  }
  if (ArrayBuffer.isView(raw)) {
    const view = raw as ArrayBufferView;
    return view.byteLength
      ? Buffer.from(view.buffer, view.byteOffset, view.byteLength)
      : null;
  }
  if (typeof raw === 'string') {
    return raw.length ? Buffer.from(raw, 'binary') : null;
  }
  // Browser Blob / undici Blob in some runtimes
  if (typeof (raw as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer === 'function') {
    return null; // handled async by caller if needed
  }
  return null;
}

async function downloadDropboxFileOnce(path: string): Promise<Buffer> {
  const errors: string[] = [];
  const ns = getNamespaceId();
  const candidates = [path];
  // Team-space alternative: ns:<id>/<path> without Path-Root header.
  if (ns && !path.startsWith('id:') && !path.startsWith('ns:')) {
    candidates.push(`ns:${ns}${path.startsWith('/') ? path : `/${path}`}`);
  }

  for (const candidate of candidates) {
    const usePathRoot = !candidate.startsWith('ns:');
    try {
      return await downloadViaTemporaryLink(candidate, usePathRoot);
    } catch (err) {
      errors.push(`tempLink(${candidate}): ${extractDropboxError(err)}`);
    }

    try {
      return await downloadViaContentApi(candidate, usePathRoot);
    } catch (err) {
      errors.push(`contentApi(${candidate}): ${err instanceof Error ? err.message : extractDropboxError(err)}`);
    }

    try {
      return await downloadViaSdkFilesDownload(candidate, usePathRoot);
    } catch (err) {
      errors.push(`sdk(${candidate}): ${extractDropboxError(err)}`);
    }
  }

  throw new Error(`Dropbox download failed for ${path} — ${errors.join(' | ')}`);
}

async function downloadViaTemporaryLink(path: string, usePathRoot = true): Promise<Buffer> {
  const linkRes = await withDropboxApi(usePathRoot ? undefined : null, (client) =>
    client.filesGetTemporaryLink({ path })
  );
  const url = linkRes.result.link;
  if (!url) throw new Error(`Dropbox temporary link missing for ${path}`);
  const res = await fetch(url);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Dropbox temporary link fetch failed (${res.status}) for ${path}: ${body.slice(0, 200)}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error(`Dropbox temporary link returned no bytes for ${path}`);
  return buf;
}

/** Raw content download — avoids SDK fileBinary quirks; surfaces full error bodies. */
async function downloadViaContentApi(path: string, usePathRoot = true): Promise<Buffer> {
  const token = await getDropboxAccessToken();
  const ns = getNamespaceId();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Dropbox-API-Arg': JSON.stringify({ path }),
  };
  if (usePathRoot && ns) {
    headers['Dropbox-API-Path-Root'] = JSON.stringify({
      '.tag': 'namespace_id',
      namespace_id: ns,
    });
  }
  const res = await fetch('https://content.dropboxapi.com/2/files/download', {
    method: 'POST',
    headers,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Dropbox content download failed (${res.status}) for ${path}: ${body.slice(0, 400)}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error(`Dropbox content download returned no bytes for ${path}`);
  return buf;
}

async function downloadViaSdkFilesDownload(path: string, usePathRoot = true): Promise<Buffer> {
  const response = await withDropboxApi(usePathRoot ? undefined : null, (client) =>
    client.filesDownload({ path })
  );
  const result = response.result as { fileBinary?: unknown; fileBlob?: unknown };
  let binary = coerceDropboxBinary(result);
  if (!binary && result.fileBlob && typeof (result.fileBlob as Blob).arrayBuffer === 'function') {
    binary = Buffer.from(await (result.fileBlob as Blob).arrayBuffer());
  }
  if (!binary?.length) {
    throw new Error(`Dropbox SDK download returned no bytes for ${path}`);
  }
  return binary;
}

/**
 * Download file bytes by Dropbox path or id (`id:…`).
 */
export async function downloadDropboxFile(filePathOrId: string): Promise<Buffer> {
  const path = filePathOrId.startsWith('id:')
    ? dropboxIdPath(filePathOrId)
    : filePathOrId.startsWith('/')
      ? filePathOrId
      : `/${filePathOrId}`;
  return downloadDropboxFileOnce(path);
}

/** Try path first, then file id. */
export async function downloadDropboxFileByPathOrId(opts: {
  path: string;
  id?: string | null;
}): Promise<Buffer> {
  const normalizedPath = opts.path.startsWith('/') ? opts.path : `/${opts.path}`;
  try {
    return await downloadDropboxFileOnce(normalizedPath);
  } catch (pathErr) {
    if (!opts.id) throw pathErr;
    const idPath = dropboxIdPath(opts.id);
    try {
      return await downloadDropboxFileOnce(idPath);
    } catch (idErr) {
      throw new Error(
        `${pathErr instanceof Error ? pathErr.message : extractDropboxError(pathErr)} || ` +
          `${idErr instanceof Error ? idErr.message : extractDropboxError(idErr)}`
      );
    }
  }
}

export interface DropboxFileChange {
  type: 'file';
  id: string;
  name: string;
  path: string;
  rev: string;
  size: number | null;
  clientModified: string | null;
}

export interface DropboxDeletedChange {
  type: 'deleted';
  path: string;
}

export type DropboxListChange = DropboxFileChange | DropboxDeletedChange;

function toListChange(entry: unknown): DropboxListChange | null {
  const value = entry as {
    '.tag'?: string;
    id?: string;
    name?: string;
    path_display?: string;
    path_lower?: string;
    rev?: string;
    size?: number;
    client_modified?: string;
  };
  const path = value.path_display ?? value.path_lower;
  if (!path) return null;
  if (value['.tag'] === 'deleted') return { type: 'deleted', path };
  if (value['.tag'] !== 'file' || !value.id || !value.rev) return null;
  return {
    type: 'file',
    id: value.id,
    name: value.name ?? path.split('/').pop() ?? path,
    path,
    rev: value.rev,
    size: value.size ?? null,
    clientModified: value.client_modified ?? null,
  };
}

export function isDropboxPathNotFound(err: unknown): boolean {
  return extractDropboxError(err).toLowerCase().includes('not_found');
}

export function isDropboxCursorReset(err: unknown): boolean {
  const msg = extractDropboxError(err).toLowerCase();
  if (msg.includes('reset') || msg.includes('expired_cursor')) return true;
  // After token/app rotation the SDK often surfaces only "Response failed with a 400 code"
  // with no body — list_folder/continue 400 is Dropbox's invalid-cursor signal.
  return dropboxHttpStatus(err) === 400;
}

/** Every file below a folder (recursive) with rev + client_modified. */
export async function listDropboxFilesRecursive(folderPath: string): Promise<DropboxFileChange[]> {
  const normalized = normalizePath(folderPath);
  const files: DropboxFileChange[] = [];
  await withDropboxApi(undefined, async (client) => {
    files.length = 0;
    let result = await client.filesListFolder({
      path: normalized,
      recursive: true,
      include_deleted: false,
      limit: 2000,
    });
    for (;;) {
      for (const entry of result.result.entries) {
        const change = toListChange(entry);
        if (change?.type === 'file') files.push(change);
      }
      if (!result.result.has_more) break;
      result = await client.filesListFolderContinue({ cursor: result.result.cursor });
    }
  });
  return files;
}

/** Cursor for future changes below a folder, without listing current contents. */
export async function getLatestDropboxCursor(folderPath: string): Promise<string> {
  const response = await withDropboxApi(undefined, (client) =>
    client.filesListFolderGetLatestCursor({
      path: normalizePath(folderPath),
      recursive: true,
      include_deleted: true,
    })
  );
  return response.result.cursor;
}

/** One page of changes since `cursor` (files and deletions, in Dropbox order). */
export async function listDropboxChanges(cursor: string): Promise<{
  changes: DropboxListChange[];
  cursor: string;
  hasMore: boolean;
}> {
  const response = await withDropboxApi(undefined, (client) =>
    client.filesListFolderContinue({ cursor })
  );
  const changes: DropboxListChange[] = [];
  for (const entry of response.result.entries) {
    const change = toListChange(entry);
    if (change) changes.push(change);
  }
  return {
    changes,
    cursor: response.result.cursor,
    hasMore: response.result.has_more,
  };
}

/** Dropbox-API-Arg must be ASCII; escape everything else as \uXXXX. */
function dropboxApiArg(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

export const DROPBOX_THUMBNAIL_SIZES = ['w256h256', 'w480h320', 'w640h480', 'w1024h768'] as const;
export type DropboxThumbnailSize = (typeof DROPBOX_THUMBNAIL_SIZES)[number];

/** JPEG thumbnail (bestfit) — converts HEIC server-side. */
export async function getDropboxThumbnailJpeg(
  pathOrId: string,
  size: DropboxThumbnailSize = 'w1024h768'
): Promise<Buffer> {
  const path = pathOrId.startsWith('id:') || pathOrId.startsWith('/') ? pathOrId : `/${pathOrId}`;
  const request = async (): Promise<Response> => {
    const token = await getDropboxAccessToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Dropbox-API-Arg': dropboxApiArg({
        resource: { '.tag': 'path', path },
        format: { '.tag': 'jpeg' },
        size: { '.tag': size },
        mode: { '.tag': 'bestfit' },
      }),
    };
    const ns = getNamespaceId();
    if (ns) {
      headers['Dropbox-API-Path-Root'] = JSON.stringify({
        '.tag': 'namespace_id',
        namespace_id: ns,
      });
    }
    return fetch('https://content.dropboxapi.com/2/files/get_thumbnail_v2', {
      method: 'POST',
      headers,
    });
  };

  let res = await request();
  let body = res.ok ? '' : await res.text().catch(() => '');
  if (
    res.status === 401 &&
    !body.includes('missing_scope') &&
    usesDropboxRefreshToken()
  ) {
    await refreshDropboxAccessToken();
    res = await request();
    body = res.ok ? '' : await res.text().catch(() => '');
  }
  if (!res.ok) {
    if (body.includes('missing_scope')) {
      throw new Error(
        'Dropbox token missing files.content.read scope — enable it on the Dropbox app and re-issue DROPBOX_REFRESH_TOKEN'
      );
    }
    throw new Error(`Dropbox thumbnail failed (${res.status}): ${body.slice(0, 200)}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error('Dropbox thumbnail returned no bytes');
  return buf;
}

export async function generateDropboxPermalink(filePath: string): Promise<string> {
  const normalized = filePath.startsWith('/') ? filePath : `/${filePath}`;
  try {
    const shared = await withDropboxApi(undefined, (client) =>
      client.sharingCreateSharedLinkWithSettings({
        path: normalized,
        settings: { requested_visibility: { '.tag': 'team_only' } },
      })
    );
    return shared.result.url;
  } catch (err) {
    if (!isDropboxSharedLinkExists(err)) throw err;
    const listed = await withDropboxApi(undefined, (client) =>
      client.sharingListSharedLinks({ path: normalized, direct_only: true })
    );
    const url = listed.result.links[0]?.url;
    if (!url) {
      throw new Error(`Shared link exists but could not be listed for ${normalized}`);
    }
    return url;
  }
}
