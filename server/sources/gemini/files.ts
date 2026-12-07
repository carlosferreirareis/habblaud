// Arquivos de uma pasta do Gemini (GEMINI_HOME) que a fonte lê:
// - <geminiDir>/<surface>/presence/<uuid>.lock (locks de sessões abertas; nunca abertos com flock);
// - <geminiDir>/<surface>/brain/<uuid>/.system_generated/logs/transcript.jsonl (conversas);
// - <geminiDir>/projects.json e <geminiDir>/config/projects/*.json (workspaces conhecidos).
// Nunca lê oauth_creds.json, config.json nem annotations.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const GEMINI_SURFACES = ['antigravity', 'antigravity-ide', 'antigravity-cli'] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCK_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i;

export function isGeminiSessionId(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function isDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** Caminho de um `file://` (inclusive Windows `file:///c%3A/...`). */
export function pathFromUri(v: unknown): string | undefined {
  const s = str(v);
  if (!s) return undefined;
  if (!s.startsWith('file://')) return s;
  try {
    const url = new URL(s);
    const decoded = decodeURIComponent(url.pathname);
    const windows = (url.hostname !== '' && url.hostname !== 'localhost') || /^\/[A-Za-z]:/.test(decoded);
    return fileURLToPath(url, { windows });
  } catch {
    try {
      return decodeURIComponent(new URL(s).pathname);
    } catch {
      return s.slice('file://'.length);
    }
  }
}

export interface LockInfo {
  sessionId: string;
  createdAt: number;
  mtimeMs: number;
  path: string;
}

/**
 * Locks das sessões presentes em `<geminiDir>/<surface>/presence/<uuid>.lock`;
 * null se nenhuma pasta `presence/` existir ainda. Se o mesmo UUID aparecer em mais de uma superfície,
 * fica o lock com mtime mais novo.
 */
export function readLocks(geminiDir: string): Map<string, LockInfo> | null {
  let hasPresenceDir = false;
  const out = new Map<string, LockInfo>();
  for (const surface of GEMINI_SURFACES) {
    const dir = join(geminiDir, surface, 'presence');
    let names: string[];
    try {
      names = readdirSync(dir);
      hasPresenceDir = true;
    } catch {
      continue;
    }
    for (const name of names) {
      const m = LOCK_FILE.exec(name);
      if (!m) continue;
      const sessionId = m[1].toLowerCase();
      const path = join(dir, name);
      try {
        const st = statSync(path);
        const createdAt = st.birthtimeMs > 0 ? Math.min(st.birthtimeMs, st.mtimeMs) : st.mtimeMs;
        const prev = out.get(sessionId);
        if (!prev || st.mtimeMs >= prev.mtimeMs) {
          out.set(sessionId, { sessionId, createdAt, mtimeMs: st.mtimeMs, path });
        }
      } catch {
        // sumiu entre a listagem e o stat
      }
    }
  }
  return hasPresenceDir ? out : null;
}

export interface TranscriptEntryInfo {
  sessionId: string;
  surface: string;
  path: string;
  mtimeMs: number;
  size: number;
}

/**
 * Índice dos transcripts em `<geminiDir>/<surface>/brain/<uuid>/.system_generated/logs/transcript.jsonl`.
 * Se uma sessão existir em mais de uma superfície, prevalece a modificada por último.
 */
export class TranscriptIndex {
  private entries = new Map<string, TranscriptEntryInfo>();
  private lastScan = -Infinity;

  constructor(
    readonly home: string,
    private readonly now: () => number = Date.now,
  ) {}

  hint(sessionId: string, path: string, surface = 'antigravity'): void {
    const id = sessionId.toLowerCase();
    try {
      const st = statSync(path);
      if (!st.isFile()) return;
      this.entries.set(id, { sessionId: id, surface, path, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      // ainda não existe
    }
  }

  scanAll(): void {
    const now = this.now();
    this.lastScan = now;
    const next = new Map<string, TranscriptEntryInfo>();
    for (const surface of GEMINI_SURFACES) {
      const brainDir = join(this.home, surface, 'brain');
      for (const name of listDir(brainDir)) {
        if (!UUID_RE.test(name)) continue;
        const sessionId = name.toLowerCase();
        const path = join(brainDir, name, '.system_generated', 'logs', 'transcript.jsonl');
        let st;
        try {
          st = statSync(path);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        const prev = next.get(sessionId);
        if (!prev || st.mtimeMs >= prev.mtimeMs) {
          next.set(sessionId, { sessionId, surface, path, mtimeMs: st.mtimeMs, size: st.size });
        }
      }
    }
    this.entries = next;
  }

  find(sessionId: string): string | undefined {
    const id = sessionId.toLowerCase();
    const hit = this.entries.get(id);
    if (hit && !existsSync(hit.path)) this.entries.delete(id);
    const now = this.now();
    if (!this.entries.has(id) && now - this.lastScan >= 2_000) {
      this.scanAll();
    } else if (now - this.lastScan >= 30_000) {
      this.scanAll();
    }
    return this.entries.get(id)?.path;
  }

  entryOf(sessionId: string): TranscriptEntryInfo | undefined {
    this.find(sessionId);
    return this.entries.get(sessionId.toLowerCase());
  }

  recentlyModified(withinMs: number): TranscriptEntryInfo[] {
    return this.allWithin(withinMs);
  }

  allWithin(withinMs: number): TranscriptEntryInfo[] {
    this.scanAll();
    const now = this.now();
    const out: TranscriptEntryInfo[] = [];
    for (const entry of this.entries.values()) {
      if (now - entry.mtimeMs <= withinMs) out.push(entry);
    }
    return out;
  }
}

// ------------------------------------------------------------------ projetos e workspace

function isWindowsStylePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

function normKey(p: string): string {
  const stripped = p.replace(/[\\/]+$/, '');
  const unified = stripped.replace(/\\/g, '/');
  return isWindowsStylePath(p) ? unified.toLowerCase() : unified;
}

/**
 * Lê os diretórios de projetos conhecidos em:
 * - `<geminiDir>/config/projects/*.json` (`projectResources.resources[].folderUri`)
 * - `<geminiDir>/projects.json` (`{ projects: { "<path>": "<slug>" } }`)
 */
export function readProjectDirs(geminiDir: string): string[] {
  const byKey = new Map<string, string>();
  const add = (raw: unknown) => {
    const p = pathFromUri(raw);
    if (!p) return;
    const clean = p.length > 1 ? p.replace(/[\\/]+$/, '') : p;
    const key = normKey(clean);
    if (!key) return;
    // Prefere o caminho com capitalização original (config/projects/*.json vem antes de projects.json).
    if (!byKey.has(key)) byKey.set(key, clean);
  };

  const cfgProjectsDir = join(geminiDir, 'config', 'projects');
  for (const name of listDir(cfgProjectsDir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(cfgProjectsDir, name), 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const pr = (parsed as Record<string, unknown>).projectResources;
      if (!pr || typeof pr !== 'object' || Array.isArray(pr)) continue;
      const resources = (pr as Record<string, unknown>).resources;
      if (!Array.isArray(resources)) continue;
      for (const r of resources) {
        if (r && typeof r === 'object') add((r as Record<string, unknown>).folderUri);
      }
    } catch {
      // JSON inválido ou sendo gravado
    }
  }

  try {
    const parsed = JSON.parse(readFileSync(join(geminiDir, 'projects.json'), 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const projects = (parsed as Record<string, unknown>).projects;
      if (projects && typeof projects === 'object' && !Array.isArray(projects)) {
        for (const key of Object.keys(projects)) add(key);
      }
    }
  } catch {
    // ausente ou inválido
  }

  return [...byKey.values()];
}

/**
 * Resolve o workspace de um documento aberto (`Active Document` / `Other open documents`):
 * 1. Maior prefixo correspondente em `knownProjects`;
 * 2. Sobe a árvore até encontrar `.git` ou `.agents`;
 * 3. Fallback: `dirname(docPath)`.
 */
export function matchWorkspaceFromDoc(docPath: string | undefined, knownProjects: readonly string[]): string | undefined {
  const raw = str(docPath);
  if (!raw) return undefined;
  const docNorm = normKey(raw);

  let best: string | undefined;
  let bestLen = -1;
  for (const proj of knownProjects) {
    const pNorm = normKey(proj);
    if (!pNorm) continue;
    const matches = docNorm === pNorm || (pNorm === '/' ? docNorm.startsWith('/') : docNorm.startsWith(`${pNorm}/`));
    if (matches && pNorm.length > bestLen) {
      best = proj;
      bestLen = pNorm.length;
    }
  }
  if (best) return best;

  let cur = dirname(raw);
  for (let i = 0; i < 32; i++) {
    if (isDir(join(cur, '.git')) || isDir(join(cur, '.agents'))) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  const dir = dirname(raw);
  return dir && dir !== '.' ? dir : undefined;
}
