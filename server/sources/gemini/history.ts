// Histórico do terminal do Gemini / Antigravity (o HistoryProvider 'gemini', ver sources/source.ts):
// lista as sessões principais recentes (últimos 7 dias) a partir de
// `<geminiDir>/<surface>/brain/<uuid>/.system_generated/logs/transcript.jsonl`, excluindo subagentes
// (onde `parentSessionId` é detectado) e resolvendo caminhos com `realpathSync` dentro da pasta da conta.
import { realpathSync, statSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { RecentSession } from '../../../shared/types';
import { tr } from '../../../shared/i18n';
import { errMsg, log } from '../../log';
import { HISTORY_LIMIT, HISTORY_MAX_AGE_MS } from '../history';
import type { HistoryProvider, HistoryResolveResult } from '../source';
import { encodeCwd } from '../watcher';
import {
  GEMINI_SURFACES,
  isGeminiSessionId,
  matchWorkspaceFromDoc,
  readProjectDirs,
} from './files';
import { createGeminiTerminalParser } from './terminal';
import { createGeminiState, parseGeminiLine } from './transcript';

const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 64 * 1024;
const READ_CONCURRENCY = 8;

export interface GeminiHistoryAccount {
  id: string;
  /** Pasta do Gemini lida por este processo. */
  dir: string;
}

export interface GeminiHistoryOptions {
  accounts: () => readonly GeminiHistoryAccount[];
  /** Agente principal da sessão, se ela ainda estiver aberta no escritório. */
  openAgentOf: (account: string, sessionId: string) => string | undefined;
  now?: () => number;
  maxAgeMs?: number;
  limit?: number;
}

export interface GeminiTranscriptSummary {
  parentSessionId?: string;
  title?: string;
  cwd?: string;
  docHint?: string;
  firstAt?: number;
  lastAt?: number;
}

interface Candidate {
  account: string;
  dir: string;
  surface: string;
  sessionId: string;
  path: string;
  mtimeMs: number;
  size: number;
}

export class GeminiHistory implements HistoryProvider {
  readonly provider = 'gemini' as const;
  private cache = new Map<string, { mtimeMs: number; size: number; summary: GeminiTranscriptSummary }>();
  private readonly now: () => number;
  private readonly maxAgeMs: number;
  private readonly limit: number;

  constructor(private readonly opts: GeminiHistoryOptions) {
    this.now = opts.now ?? Date.now;
    this.maxAgeMs = opts.maxAgeMs ?? HISTORY_MAX_AGE_MS;
    this.limit = opts.limit ?? HISTORY_LIMIT;
  }

  hasAccount(account: string): boolean {
    return this.opts.accounts().some((a) => a.id === account);
  }

  async list(): Promise<RecentSession[]> {
    const now = this.now();
    const accounts = this.opts.accounts();
    const all: Candidate[] = [];
    for (const acc of accounts) all.push(...(await this.candidates(acc, now)));
    all.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const picked = all.slice(0, this.limit);
    const summaries = await mapLimit(picked, READ_CONCURRENCY, (c) => this.summaryOf(c));
    const keep = new Set(picked.map((c) => c.path));
    for (const path of this.cache.keys()) if (!keep.has(path)) this.cache.delete(path);

    const projectsByAcc = new Map<string, string[]>();
    for (const acc of accounts) {
      if (!projectsByAcc.has(acc.id)) projectsByAcc.set(acc.id, readProjectDirs(acc.dir));
    }

    const out: RecentSession[] = [];
    picked.forEach((c, i) => {
      const s = summaries[i];
      // Subagentes ficam de fora da listagem principal.
      if (s.parentSessionId) return;
      const agentId = this.opts.openAgentOf(c.account, c.sessionId);
      if (!agentId && s.firstAt === undefined && s.lastAt === undefined) return;
      const projects = projectsByAcc.get(c.account) ?? [];
      const project = s.cwd ?? matchWorkspaceFromDoc(s.docHint, projects);
      const r: RecentSession = {
        account: c.account,
        provider: 'gemini',
        sessionId: c.sessionId,
        projectDir: project ? encodeCwd(project) : c.surface,
        lastAt: s.lastAt ?? c.mtimeMs,
        size: c.size,
        open: !!agentId,
      };
      if (project) r.project = project;
      if (s.title) r.title = s.title;
      if (s.firstAt !== undefined) r.firstAt = s.firstAt;
      if (agentId) r.agentId = agentId;
      out.push(r);
    });
    return out.sort((a, b) => b.lastAt - a.lastAt);
  }

  resolve(account: string, sessionId: string): HistoryResolveResult {
    if (!isGeminiSessionId(sessionId)) return { status: 400, error: tr('id de sessão inválido') };
    const acc = this.opts.accounts().find((a) => a.id === account);
    if (!acc) return { status: 404, error: tr('conta desconhecida') };
    let root: string;
    try {
      root = realpathSync(acc.dir);
    } catch {
      return { status: 404, error: tr('sessão não encontrada') };
    }
    const prefix = root.endsWith(sep) ? root : root + sep;
    const id = sessionId.toLowerCase();
    let best: { path: string; mtimeMs: number } | undefined;

    for (const surface of GEMINI_SURFACES) {
      const candidate = join(acc.dir, surface, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const real = realpathSync(candidate);
        if (!real.startsWith(prefix)) continue;
        const st = statSync(real);
        if (!st.isFile()) continue;
        if (!best || st.mtimeMs > best.mtimeMs) best = { path: real, mtimeMs: st.mtimeMs };
      } catch {
        // ausente ou fora da pasta da conta
      }
    }

    if (best) return { path: best.path, createParser: createGeminiTerminalParser };
    return { status: 404, error: tr('sessão não encontrada') };
  }

  private async candidates(acc: GeminiHistoryAccount, now: number): Promise<Candidate[]> {
    const bySession = new Map<string, Candidate>();
    for (const surface of GEMINI_SURFACES) {
      const brainDir = join(acc.dir, surface, 'brain');
      let names: string[];
      try {
        names = await readdir(brainDir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!isGeminiSessionId(name)) continue;
        const sessionId = name.toLowerCase();
        const path = join(brainDir, name, '.system_generated', 'logs', 'transcript.jsonl');
        try {
          const st = await stat(path);
          if (!st.isFile() || now - st.mtimeMs > this.maxAgeMs) continue;
          const prev = bySession.get(sessionId);
          if (!prev || st.mtimeMs > prev.mtimeMs) {
            bySession.set(sessionId, {
              account: acc.id,
              dir: acc.dir,
              surface,
              sessionId,
              path,
              mtimeMs: st.mtimeMs,
              size: st.size,
            });
          }
        } catch {
          // sem transcript ou apagado no meio da listagem
        }
      }
    }
    return [...bySession.values()];
  }

  private async summaryOf(c: Candidate): Promise<GeminiTranscriptSummary> {
    const hit = this.cache.get(c.path);
    if (hit && hit.mtimeMs === c.mtimeMs && hit.size === c.size) return hit.summary;
    let summary: GeminiTranscriptSummary;
    try {
      summary = await readGeminiSummary(c.path, c.size);
    } catch (err) {
      log.warnOnce(`gemini-history:${errMsg(err)}`, tr('Histórico do Gemini: transcript ilegível ({0}).', [errMsg(err)]));
      summary = {};
    }
    this.cache.set(c.path, { mtimeMs: c.mtimeMs, size: c.size, summary });
    return summary;
  }
}

/** Lê o começo e o fim de um `transcript.jsonl` para o resumo do histórico. */
export async function readGeminiSummary(path: string, size: number): Promise<GeminiTranscriptSummary> {
  const fh = await open(path, 'r');
  try {
    const read = async (start: number, length: number): Promise<Buffer> => {
      const buf = Buffer.alloc(Math.max(0, Math.min(length, size - start)));
      const { bytesRead } = await fh.read(buf, 0, buf.length, start);
      return buf.subarray(0, bytesRead);
    };

    const head = await read(0, HEAD_BYTES);
    const headLines = head.toString('utf8').split('\n');
    if (head.length < size) headLines.pop();

    const state = createGeminiState();
    const ctx = { idPrefix: '', now: 0, activities: false };
    for (const line of headLines) {
      if (!line.trim()) continue;
      parseGeminiLine(state, line, ctx);
      if (state.parentSessionId) break;
      if (state.title !== undefined && (state.docHint !== undefined || state.cwd !== undefined) && state.sawModelStep) break;
    }

    const summary: GeminiTranscriptSummary = {};
    if (state.parentSessionId) summary.parentSessionId = state.parentSessionId;
    if (state.title) summary.title = state.title;
    if (state.cwd) summary.cwd = state.cwd;
    if (state.docHint) summary.docHint = state.docHint;
    if (state.firstAt !== undefined) summary.firstAt = state.firstAt;

    const tailStart = Math.max(0, size - TAIL_BYTES);
    const tailLines = (await read(tailStart, TAIL_BYTES)).toString('utf8').split('\n');
    if (tailStart > 0) tailLines.shift();
    for (const line of tailLines) {
      const at = /"created_at":"([^"]+)"/.exec(line.slice(0, 300))?.[1];
      const ms = at ? Date.parse(at) : NaN;
      if (!Number.isNaN(ms) && (summary.lastAt === undefined || ms > summary.lastAt)) summary.lastAt = ms;
    }
    if (summary.lastAt === undefined && state.lastAt !== undefined) summary.lastAt = state.lastAt;
    return summary;
  } finally {
    await fh.close();
  }
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
