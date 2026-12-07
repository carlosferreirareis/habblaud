// Fonte de agentes do Gemini / Antigravity (AgentSource 'gemini', ver sources/source.ts):
// observa as sessões abertas em `<geminiDir>/<surface>/presence/<uuid>.lock` e os transcripts
// `<geminiDir>/<surface>/brain/<uuid>/.system_generated/logs/transcript.jsonl`, além de eventos
// ao vivo dos hooks (GeminiLive, via POST /api/gemini/events).
//
// Presença:
// - `presence/*.lock` (exige atividade recente de até 6h no lock ou no transcript, pois o Antigravity IDE
//   mantém arquivos `.lock` de abas antigas em segundo plano por dias);
// - `index.recentlyModified(30 min)` para superfícies ou subagentes sem lock visível;
// - eventos de hook seguram presença por `HOOK_PRESENCE_MS` (60 s).
//
// Uso: agrega janelas móveis de 5h e 7 dias (`geminiFiveHour`, `geminiSevenDay`, `lastModel`) no boot e a
// cada 15 segundos, usando cache por `(mtimeMs, size)` de cada arquivo de transcript.
import { createReadStream, closeSync, openSync, readFileSync, readSync, realpathSync, statSync, watch, type FSWatcher } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { maskSecrets, SPECIAL, truncate } from '../../../shared/activity';
import { tr } from '../../../shared/i18n';
import type { AccountUsage, Activity, AgentStatus, GeminiWindowStats, SourceInfo } from '../../../shared/types';
import type { DetectedAccount } from '../../accounts/detect';
import type { AccountEntry, AccountsService } from '../../accounts/service';
import { errMsg, log } from '../../log';
import type { Office, TranscriptSummary } from '../../model/office';
import type { AgentSource } from '../source';
import { FileTail, LineBuffer, warnOversizedLine } from '../tail';
import type { TerminalParser } from '../terminal';
import { detectGeminiAccounts } from './accounts';
import {
  GEMINI_SURFACES,
  isGeminiSessionId,
  matchWorkspaceFromDoc,
  pathFromUri,
  readLocks,
  readProjectDirs,
  TranscriptIndex,
  type LockInfo,
} from './files';
import type { GeminiLive } from './live';
import { createGeminiTerminalParser } from './terminal';
import {
  createGeminiState,
  describeGeminiPrompt,
  describeGeminiTool,
  parseGeminiLine,
  unwrapArgs,
  type GeminiLineResult,
  type GeminiState,
  type GeminiTokenEvent,
} from './transcript';

/** Locks de abas antigas do IDE só contam se o lock ou o transcript teve atividade nas últimas 6 horas. */
export const LOCK_ACTIVE_MS = 6 * 3_600_000;
/** Presença por modificação recente do transcript (30 min). */
export const FALLBACK_RECENT_MS = 30 * 60_000;
/** Um evento de hook segura o agente presente por este tempo. */
export const HOOK_PRESENCE_MS = 60_000;
/** Intervalo de agregação de uso (5h / 7 dias). */
export const USAGE_REFRESH_MS = 15_000;
export const FIVE_HOURS_MS = 5 * 3_600_000;
export const SEVEN_DAYS_MS = 7 * 86_400_000;
export const DEFAULT_GEMINI_5H_LIMIT = 100_000_000;
export const DEFAULT_GEMINI_7D_LIMIT = 430_000_000;
const CLOSE_AFTER_MISSING_MS = 1_500;
export const WORKING_QUIET_MS = 30 * 60_000;
const PREFIX_HISTORY = 120;
const BACKLOG_MAX = 400;
const HEAD_BYTES = 64 * 1024;
const MAIN_ROLE = tr('Agente principal (Gemini)');
const SUB_ROLE = tr('Subagente (Gemini)');

const HOOK_EVENTS = new Set([
  'SessionStart',
  'PreInvocation',
  'PreToolUse',
  'PostToolUse',
  'Stop',
]);

export interface GeminiSourceOptions {
  accounts: AccountsService;
  office: Office;
  /** Pastas do Gemini lidas por este processo, uma por conta. */
  dirs: string[];
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => number;
  pollMs?: number;
  tailBytes?: number;
  watch?: boolean;
}

interface SpawnedSubMeta {
  parentSessionId: string;
  role?: string;
  cwd?: string;
}

interface GeminiAccount {
  id: string;
  dir: string;
  configDir: string;
  index: TranscriptIndex;
  projects: string[];
  projectsAt: number;
  locks: Map<string, LockInfo> | null;
  recent: Map<string, { mtimeMs: number; size: number }>;
  recentAt: number;
  spawnedSubs: Map<string, SpawnedSubMeta>;
  error?: string;
}

interface SessionTracker {
  key: string;
  acc: GeminiAccount;
  sessionId: string;
  kind: 'main' | 'sub';
  parentSessionId?: string;
  subagentRole?: string;
  spawnCwd?: string;
  transcriptPath?: string;
  nextResolveAt: number;
  tail?: FileTail;
  state: GeminiState;
  backlog: GeminiLineResult[];
  inOffice: boolean;
  hookCwd?: string;
  hookModel?: string;
  lastHookPrompt?: string;
  status: AgentStatus;
  statusAt: number;
  waitingFor?: string;
  lastHookAt?: number;
  lastWriteAt?: number;
  missingSince?: number;
  subDone: boolean;
  watcher?: FSWatcher;
}

interface CachedUsageFile {
  mtimeMs: number;
  size: number;
  events: GeminiTokenEvent[];
  lastModel?: string;
  lastEventAt?: number;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function rec(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function roleOf(raw: string | undefined): string {
  if (!raw) return SUB_ROLE;
  const r = raw.trim();
  return r ? `${r[0].toUpperCase()}${r.slice(1)}` : SUB_ROLE;
}

export class GeminiSource implements AgentSource, GeminiLive {
  readonly provider = 'gemini' as const;
  private accs: GeminiAccount[] = [];
  private entries: readonly AccountEntry[] = [];
  private detected: DetectedAccount[] = [];
  private sessions = new Map<string, SessionTracker>();
  private usageCache = new Map<string, CachedUsageFile>();
  private dirWatchers = new Map<string, FSWatcher>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private kick: ReturnType<typeof setTimeout> | null = null;
  private lastPollAt = 0;
  private lastUsageRefreshAt = -Infinity;
  private prefixChain: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly tailBytes: number;
  private readonly useWatch: boolean;
  private stopped = false;

  /** Contador de leituras reais na agregação de uso (útil para testes do cache). */
  usageReads = 0;

  constructor(private readonly opts: GeminiSourceOptions) {
    this.now = opts.now ?? Date.now;
    this.tailBytes = opts.tailBytes ?? 1024 * 1024;
    this.useWatch = opts.watch ?? true;
    const env = opts.env ?? process.env;
    const existing = opts.accounts.allEntries();
    this.detected = detectGeminiAccounts(opts.dirs, {
      env,
      home: opts.home,
      taken: { shorts: existing.map((e) => e.detected.short), colors: existing.map((e) => e.detected.color) },
    });
    this.register();
  }

  private register(): void {
    const entries = this.opts.accounts.setProviderAccounts(
      'gemini',
      this.opts.dirs.map((dir, i) => ({ dir, detected: this.detected[i] })),
    );
    this.entries = entries;
    const prev = new Map(this.accs.map((a) => [a.dir, a]));
    this.accs = entries.map((e) => {
      const old = prev.get(e.dir);
      if (old) {
        old.id = e.id;
        old.configDir = e.detected.configDir;
        return old;
      }
      return {
        id: e.id,
        dir: e.dir,
        configDir: e.detected.configDir,
        index: new TranscriptIndex(e.dir, this.now),
        projects: readProjectDirs(e.dir),
        projectsAt: this.now(),
        locks: null,
        recent: new Map(),
        recentAt: -Infinity,
        spawnedSubs: new Map(),
      };
    });
  }

  accountEntries(): readonly AccountEntry[] {
    return this.entries;
  }

  start(): void {
    this.boot();
    this.timer = setInterval(() => this.safePoll(), this.opts.pollMs ?? 1_000);
    this.timer.unref?.();
  }

  boot(): void {
    this.opts.office.beginBoot();
    try {
      for (const acc of this.accs) {
        acc.projects = readProjectDirs(acc.dir);
        acc.projectsAt = this.now();
        acc.index.scanAll();
      }
      this.poll(true);
      this.refreshUsage(this.now());
    } finally {
      this.opts.office.endBoot();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.kick) clearTimeout(this.kick);
    this.timer = null;
    this.kick = null;
    for (const w of this.dirWatchers.values()) w.close();
    this.dirWatchers.clear();
    for (const t of this.sessions.values()) this.unwatch(t);
  }

  sources(): SourceInfo[] {
    return this.accs.map((acc) => {
      let sessions = 0;
      for (const t of this.sessions.values()) if (t.acc === acc && t.kind === 'main' && t.inOffice) sessions++;
      const info: SourceInfo = { label: acc.id, provider: 'gemini', path: acc.configDir, sessions, ok: !acc.error };
      if (acc.error) info.error = acc.error;
      return info;
    });
  }

  transcriptPathOf(agentId: string): string | undefined {
    const t = this.sessions.get(agentId);
    return t?.inOffice ? t.transcriptPath : undefined;
  }

  terminalParser(agentId: string): TerminalParser | undefined {
    return this.sessions.has(agentId) ? createGeminiTerminalParser() : undefined;
  }

  idle(): Promise<void> {
    return this.prefixChain;
  }

  // ---------------------------------------------------------------- polling

  private safePoll(): void {
    try {
      this.poll(false);
    } catch (err) {
      log.warnOnce(`gemini-poll:${errMsg(err)}`, tr('Gemini: falha no ciclo de leitura: {0}', [errMsg(err)]));
    }
  }

  private schedule(): void {
    if (this.kick || this.stopped) return;
    const wait = Math.max(60, 150 - (this.now() - this.lastPollAt));
    this.kick = setTimeout(() => {
      this.kick = null;
      this.safePoll();
    }, wait);
    this.kick.unref?.();
  }

  poll(boot = false): void {
    const now = (this.lastPollAt = this.now());
    const seen = new Set<string>();
    for (const acc of this.accs) {
      if (now - acc.projectsAt >= 30_000) {
        acc.projectsAt = now;
        acc.projects = readProjectDirs(acc.dir);
      }
      const present = this.presentSessions(acc, now, boot);
      for (const [sessionId, via] of present) {
        const key = `${acc.id}:${sessionId}`;
        let t = this.sessions.get(key);
        if (!t) {
          t = this.newTracker(acc, sessionId);
          this.sessions.set(key, t);
        }
        try {
          this.syncSession(t, via, now, boot);
        } catch (err) {
          log.warnOnce(`gemini-session:${key}:${errMsg(err)}`, tr('Gemini: sessão {0}: {1}', [key, errMsg(err)]));
        }
        seen.add(key);
      }
    }

    for (const [key, t] of [...this.sessions]) {
      if (seen.has(key)) continue;
      t.missingSince ??= now;
      if (!boot && now - t.missingSince < CLOSE_AFTER_MISSING_MS) continue;
      this.leave(t);
      this.unwatch(t);
      this.sessions.delete(key);
    }

    for (const t of this.sessions.values()) {
      if (t.kind === 'sub' && !t.inOffice && seen.has(t.key)) this.reconcile(t, now);
    }

    if (!boot && now - this.lastUsageRefreshAt >= USAGE_REFRESH_MS) {
      this.refreshUsage(now);
    }
  }

  private presentSessions(acc: GeminiAccount, now: number, boot: boolean): Map<string, 'lock' | 'recent' | 'hook'> {
    const out = new Map<string, 'lock' | 'recent' | 'hook'>();
    if (boot || now - acc.recentAt >= 5_000) {
      acc.recentAt = now;
      acc.recent = new Map(
        acc.index.recentlyModified(FALLBACK_RECENT_MS).map((r) => [r.sessionId, { mtimeMs: r.mtimeMs, size: r.size }]),
      );
    }

    acc.locks = readLocks(acc.dir);
    for (const surface of GEMINI_SURFACES) {
      this.watchDir(join(acc.dir, surface, 'presence'), acc);
      this.watchDir(join(acc.dir, surface, 'brain'), acc);
    }

    if (acc.locks) {
      for (const lock of acc.locks.values()) {
        const key = `${acc.id}:${lock.sessionId}`;
        const t = this.sessions.get(key);
        const hookRecent = t?.lastHookAt !== undefined && now - t.lastHookAt < HOOK_PRESENCE_MS;
        const transcriptMtime = t?.lastWriteAt ?? acc.recent.get(lock.sessionId)?.mtimeMs ?? acc.index.entryOf(lock.sessionId)?.mtimeMs ?? 0;
        if (!hookRecent && Math.max(lock.mtimeMs, transcriptMtime) < now - LOCK_ACTIVE_MS) continue;
        out.set(lock.sessionId, 'lock');
      }
    }

    for (const [sessionId, info] of acc.recent) {
      if (out.has(sessionId)) continue;
      const t = this.sessions.get(`${acc.id}:${sessionId}`);
      const last = Math.max(info.mtimeMs, t?.lastWriteAt ?? 0);
      if (now - last <= FALLBACK_RECENT_MS) out.set(sessionId, 'recent');
    }

    for (const t of this.sessions.values()) {
      if (t.acc !== acc || out.has(t.sessionId)) continue;
      if (t.lastHookAt !== undefined && now - t.lastHookAt < HOOK_PRESENCE_MS) out.set(t.sessionId, 'hook');
    }

    return out;
  }

  private newTracker(acc: GeminiAccount, sessionId: string): SessionTracker {
    const spawned = acc.spawnedSubs.get(sessionId);
    return {
      key: `${acc.id}:${sessionId}`,
      acc,
      sessionId,
      kind: spawned ? 'sub' : 'main',
      ...(spawned ? { parentSessionId: spawned.parentSessionId, subagentRole: spawned.role, spawnCwd: spawned.cwd } : {}),
      nextResolveAt: 0,
      state: createGeminiState(),
      backlog: [],
      inOffice: false,
      status: 'idle',
      statusAt: 0,
      subDone: false,
    };
  }

  private syncSession(t: SessionTracker, via: 'lock' | 'recent' | 'hook', now: number, boot: boolean): void {
    delete t.missingSince;
    if (t.inOffice && !this.opts.office.has(t.key)) t.inOffice = false;
    this.pump(t, boot);
    this.reconcile(t, now, via);
    if (t.inOffice && t.kind === 'main') {
      this.quietCheck(t, now);
      this.opts.office.fillWorkingActivity(t.key);
    }
  }

  private reconcile(t: SessionTracker, now: number, _via?: 'lock' | 'recent' | 'hook'): void {
    const want = this.wanted(t);
    if (!want) {
      if (t.inOffice) this.leave(t);
      return;
    }
    if (!t.inOffice) this.enter(t, now);
  }

  private wanted(t: SessionTracker): boolean {
    if (t.kind === 'main' && !this.cwdOf(t)) return false;
    if (t.kind === 'sub') {
      const parent = this.parentKey(t);
      if (!parent || !this.opts.office.has(parent) || this.opts.office.isSubDone(parent) || this.opts.office.get(parent)?.status === 'offline') {
        return false;
      }
      if (!t.inOffice && t.status !== 'working' && t.status !== 'waiting') return false;
    }
    return true;
  }

  private parentKey(t: SessionTracker): string | undefined {
    const p = t.parentSessionId ?? t.state.parentSessionId;
    return p ? `${t.acc.id}:${p}` : undefined;
  }

  private cwdOf(t: SessionTracker): string | undefined {
    return t.hookCwd ?? t.state.cwd ?? t.spawnCwd ?? matchWorkspaceFromDoc(t.state.docHint, t.acc.projects);
  }

  private enter(t: SessionTracker, now: number): void {
    const office = this.opts.office;
    if (t.kind === 'main') {
      const cwd = this.cwdOf(t)!;
      office.addMain({
        id: t.key,
        provider: 'gemini',
        account: t.acc.id,
        sessionId: t.sessionId,
        cwd,
        role: MAIN_ROLE,
        startedAt: t.state.firstAt ?? now,
        status: t.status,
        waitingFor: t.waitingFor,
      });
      t.inOffice = office.has(t.key);
      if (!t.inOffice) return;
      office.setStatus(t.key, t.status, t.waitingFor);
    } else {
      const parent = this.parentKey(t)!;
      const added = office.addSub({
        id: t.key,
        parentId: parent,
        sessionId: t.sessionId,
        role: roleOf(t.subagentRole),
        title: t.state.title,
        background: false,
        startedAt: t.state.firstAt ?? now,
      });
      if (!added) return;
      t.inOffice = true;
      t.subDone = false;
      if (t.status === 'waiting') office.setStatus(t.key, 'waiting', t.waitingFor);
    }
    this.flushBacklog(t);
    this.applySummary(t);
  }

  private leave(t: SessionTracker): void {
    if (!t.inOffice) return;
    const office = this.opts.office;
    if (t.kind === 'sub') {
      if (!t.subDone) office.completeSub(t.key);
      t.subDone = true;
    } else {
      office.closeMain(t.key);
    }
    t.inOffice = false;
  }

  private statusToOffice(t: SessionTracker): void {
    if (!t.inOffice) return;
    const office = this.opts.office;
    if (t.kind === 'main') {
      office.setStatus(t.key, t.status, t.waitingFor);
      return;
    }
    if (t.status === 'idle') {
      if (!t.subDone) office.completeSub(t.key);
      t.subDone = true;
      return;
    }
    if (t.subDone) {
      office.reactivateSub(t.key);
      t.subDone = office.isSubDone(t.key);
    }
    if (!t.subDone) office.setStatus(t.key, t.status, t.waitingFor);
  }

  // ---------------------------------------------------------------- leitura do transcript

  private pump(t: SessionTracker, boot: boolean): void {
    const now = this.now();
    if (now >= t.nextResolveAt) {
      t.nextResolveAt = now + (boot ? 0 : 3_000);
      const path = t.acc.index.find(t.sessionId);
      if (path && !samePath(path, t.tail?.path)) {
        this.load(t, path);
        return;
      }
    }
    if (!t.tail) return;
    for (let i = 0; i < 4; i++) {
      let r;
      try {
        r = t.tail.read();
      } catch (err) {
        log.warnOnce(`gemini-read:${t.key}`, tr('Gemini: transcript de {0} ilegível ({1}).', [t.key, errMsg(err)]));
        return;
      }
      if (r.missing) {
        this.unwatch(t);
        delete t.tail;
        delete t.transcriptPath;
        t.nextResolveAt = 0;
        return;
      }
      t.lastWriteAt = t.tail.mtimeMs;
      if (r.reset) {
        this.load(t, t.tail.path);
        return;
      }
      for (const line of r.lines) this.apply(t, parseGeminiLine(t.state, line, { idPrefix: t.key, now: this.now() }), true);
      if (r.lines.length) this.applySummary(t);
      if (!r.more) break;
    }
  }

  private load(t: SessionTracker, path: string): void {
    this.unwatch(t);
    const head = readGeminiHead(path);
    if (head.parentSessionId) this.promoteToSub(t, head.parentSessionId);

    const tail = new FileTail(path);
    const start = tail.seekTail(this.tailBytes);
    t.tail = tail;
    t.transcriptPath = path;
    t.state = createGeminiState();
    if (head.parentSessionId) t.state.parentSessionId = head.parentSessionId;
    if (head.title) t.state.title = head.title;
    if (head.docHint) t.state.docHint = head.docHint;
    if (head.cwd) t.state.cwd = head.cwd;
    if (head.firstAt !== undefined) t.state.firstAt = head.firstAt;
    if (t.hookModel) t.state.model = t.hookModel;

    t.backlog = [];
    for (let i = 0; i < 64; i++) {
      const r = tail.read();
      for (const line of r.lines) this.apply(t, parseGeminiLine(t.state, line, { idPrefix: t.key, now: this.now() }), false);
      if (!r.more) break;
    }
    t.lastWriteAt = tail.mtimeMs;
    this.settleStatus(t);
    if (t.inOffice) {
      this.flushBacklog(t);
      this.statusToOffice(t);
    }
    this.applySummary(t);
    this.watchFile(t, path);
    if (start > 0) this.queuePrefix(t, path, start);
  }

  private promoteToSub(t: SessionTracker, parentSessionId: string, role?: string, cwd?: string): void {
    const parent = parentSessionId.toLowerCase();
    if (parent === t.sessionId) return;
    if (t.kind === 'main' && t.inOffice) {
      this.opts.office.closeMain(t.key);
      t.inOffice = false;
    }
    t.kind = 'sub';
    t.parentSessionId = parent;
    if (role) t.subagentRole ??= role;
    if (cwd) t.spawnCwd ??= cwd;
  }

  private settleStatus(t: SessionTracker): void {
    const s = t.state;
    const at = s.lastAt ?? 0;
    if (at < t.statusAt) return;
    let status: AgentStatus;
    if (s.turnOpen !== undefined) status = s.turnOpen ? 'working' : 'idle';
    else status = s.lastAt !== undefined && this.now() - s.lastAt < 90_000 ? 'working' : 'idle';
    if (status === 'working' && this.now() - Math.max(t.lastWriteAt ?? 0, at) > WORKING_QUIET_MS) status = 'idle';
    t.status = status;
    t.statusAt = at;
    delete t.waitingFor;
  }

  private apply(t: SessionTracker, r: GeminiLineResult, live: boolean): void {
    for (const sig of r.signals) {
      switch (sig.type) {
        case 'meta':
          this.promoteToSub(t, sig.parentSessionId);
          break;
        case 'subagentSpawned': {
          t.acc.spawnedSubs.set(sig.childSessionId, {
            parentSessionId: t.sessionId,
            role: sig.role,
            cwd: sig.cwd,
          });
          const child = this.sessions.get(`${t.acc.id}:${sig.childSessionId}`);
          if (child) this.promoteToSub(child, t.sessionId, sig.role, sig.cwd);
          break;
        }
        case 'turnStart':
          this.decide(t, 'working', r.at, undefined, live);
          break;
        case 'turnEnd':
          this.decide(t, 'idle', r.at, undefined, live);
          break;
        case 'waiting':
          this.decide(t, 'waiting', r.at, sig.reason, live);
          break;
        case 'progress':
          if (t.status === 'waiting') this.decide(t, 'working', r.at, undefined, live);
          break;
        default:
          break;
      }
    }

    if (!live || !t.inOffice) {
      if (r.activities.length || r.signals.some((s) => s.type === 'github')) {
        t.backlog.push(r);
        if (t.backlog.length > BACKLOG_MAX) t.backlog.splice(0, t.backlog.length - BACKLOG_MAX);
      }
      return;
    }
    this.toOffice(t, r, true);
  }

  private toOffice(t: SessionTracker, r: GeminiLineResult, live: boolean): void {
    const office = this.opts.office;
    for (const a of r.activities) office.addActivity(t.key, a.activity, a.current, { feed: live });
    for (const sig of r.signals) {
      if (sig.type === 'github') office.githubEvent(t.key, sig.event, { key: sig.key, at: r.at, live });
    }
  }

  private flushBacklog(t: SessionTracker): void {
    const backlog = t.backlog;
    t.backlog = [];
    for (const r of backlog) this.toOffice(t, r, false);
  }

  private decide(t: SessionTracker, status: AgentStatus, at: number, waitingFor: string | undefined, live: boolean): void {
    if (at < t.statusAt) return;
    t.statusAt = at;
    t.status = status;
    if (waitingFor) t.waitingFor = waitingFor;
    else delete t.waitingFor;
    if (live) this.statusToOffice(t);
  }

  private quietCheck(t: SessionTracker, now: number): void {
    if (t.status !== 'working') return;
    const last = Math.max(t.lastWriteAt ?? 0, t.lastHookAt ?? 0, t.statusAt);
    if (now - last > WORKING_QUIET_MS) this.decide(t, 'idle', now, undefined, true);
  }

  private applySummary(t: SessionTracker): void {
    if (!t.inOffice) return;
    const s = t.state;
    const summary: TranscriptSummary = { tasks: s.tasks, stats: { ...s.stats } };
    if (s.title) summary.title = s.title;
    const model = s.model ?? t.hookModel;
    if (model) summary.model = model;
    if (s.gitBranch) summary.gitBranch = s.gitBranch;
    if (s.firstAt !== undefined) summary.firstAt = s.firstAt;
    if (s.lastAt !== undefined) summary.lastAt = s.lastAt;
    this.opts.office.applyTranscript(t.key, summary);
  }

  private queuePrefix(t: SessionTracker, path: string, end: number): void {
    const state = t.state;
    this.prefixChain = this.prefixChain
      .then(async () => {
        if (this.stopped) return;
        const prefix = await scanGeminiPrefix(path, end, t.key, PREFIX_HISTORY);
        if (this.sessions.get(t.key) !== t || t.state !== state) return;
        state.stats.toolCalls += prefix.state.stats.toolCalls;
        state.stats.subagents += prefix.state.stats.subagents;
        if (prefix.state.stats.linesAdded) state.stats.linesAdded = (state.stats.linesAdded ?? 0) + prefix.state.stats.linesAdded;
        if (prefix.state.stats.linesRemoved) state.stats.linesRemoved = (state.stats.linesRemoved ?? 0) + prefix.state.stats.linesRemoved;
        for (const ev of prefix.state.tokenEvents) {
          // Prefix is strictly before the tail window; avoid double counting if step_index overlaps.
          state.stats.tokensIn += ev.tokensIn;
          state.stats.tokensOut += ev.tokensOut;
        }
        state.title ??= prefix.state.title;
        state.model ??= prefix.state.model;
        state.docHint ??= prefix.state.docHint;
        state.cwd ??= prefix.state.cwd;
        if (!state.tasks.length && prefix.state.tasks.length) state.tasks = prefix.state.tasks;
        if (prefix.state.firstAt !== undefined && (state.firstAt === undefined || prefix.state.firstAt < state.firstAt)) {
          state.firstAt = prefix.state.firstAt;
        }
        this.applySummary(t);
        if (t.inOffice) this.opts.office.mergeHistory(t.key, prefix.activities);
      })
      .catch((err) => log.warnOnce(`gemini-prefix:${path}`, tr('Gemini: não foi possível ler o início de um transcript ({0}).', [errMsg(err)])));
  }

  // ---------------------------------------------------------------- uso (janelas de 5h e 7 dias)

  refreshUsage(now = this.now()): void {
    this.lastUsageRefreshAt = now;
    const livePaths = new Set<string>();

    for (const acc of this.accs) {
      const files = acc.index.allWithin(SEVEN_DAYS_MS);
      const env = this.opts.env ?? process.env;
      const limit5h = Number(env.HABBLAUD_GEMINI_5H_TOKENS) || DEFAULT_GEMINI_5H_LIMIT;
      const limit7d = Number(env.HABBLAUD_GEMINI_7D_TOKENS) || DEFAULT_GEMINI_7D_LIMIT;
      const cycle = this.readCycleResets(now);
      const fiveHour: GeminiWindowStats = { tokensIn: 0, tokensOut: 0, sessions: 0, turns: 0, limitTokens: limit5h };
      const sevenDay: GeminiWindowStats = { tokensIn: 0, tokensOut: 0, sessions: 0, turns: 0, limitTokens: limit7d };
      let oldest5hAt = Infinity;
      let oldest7dAt = Infinity;
      let newestModel: string | undefined;
      let newestModelAt = -Infinity;

      for (const file of files) {
        livePaths.add(file.path);
        let cached = this.usageCache.get(file.path);
        if (!cached || cached.mtimeMs !== file.mtimeMs || cached.size !== file.size) {
          cached = this.readUsageFile(file.path, file.mtimeMs, file.size, now);
          this.usageCache.set(file.path, cached);
        }

        let saw5h = false;
        let saw7d = false;
        for (const ev of cached.events) {
          if (ev.model && !/^gemini/i.test(ev.model)) continue;
          if (ev.at >= now - FIVE_HOURS_MS) {
            fiveHour.tokensIn += ev.tokensIn;
            fiveHour.tokensOut += ev.tokensOut;
            if (ev.turn) fiveHour.turns++;
            if (ev.at < oldest5hAt) oldest5hAt = ev.at;
            saw5h = true;
          }
          if (ev.at >= now - SEVEN_DAYS_MS) {
            sevenDay.tokensIn += ev.tokensIn;
            sevenDay.tokensOut += ev.tokensOut;
            if (ev.turn) sevenDay.turns++;
            if (ev.at < oldest7dAt) oldest7dAt = ev.at;
            saw7d = true;
          }
        }
        if (saw5h) fiveHour.sessions++;
        if (saw7d) sevenDay.sessions++;

        const fileAt = cached.lastEventAt ?? file.mtimeMs;
        if (cached.lastModel && /^gemini/i.test(cached.lastModel) && fileAt >= newestModelAt) {
          newestModelAt = fileAt;
          newestModel = cached.lastModel;
        }
      }

      if (cycle.fiveHourResetsAt !== undefined) fiveHour.resetsAt = cycle.fiveHourResetsAt;
      else if (Number.isFinite(oldest5hAt)) fiveHour.resetsAt = oldest5hAt + FIVE_HOURS_MS;
      if (cycle.sevenDayResetsAt !== undefined) sevenDay.resetsAt = cycle.sevenDayResetsAt;
      else if (Number.isFinite(oldest7dAt)) sevenDay.resetsAt = oldest7dAt + SEVEN_DAYS_MS;

      if (files.length > 0) {
        const usage: AccountUsage = {
          source: 'gemini',
          fetchedAt: now,
          geminiFiveHour: fiveHour,
          geminiSevenDay: sevenDay,
          ...(newestModel ? { lastModel: newestModel } : {}),
        };
        this.opts.accounts.setUsage(acc.id, usage);
      }
    }

    for (const p of this.usageCache.keys()) {
      if (!livePaths.has(p)) this.usageCache.delete(p);
    }
  }

  private readCycleResets(now: number): { fiveHourResetsAt?: number; sevenDayResetsAt?: number } {
    const parseTs = (v: unknown): number | undefined => {
      if (typeof v === 'number' && Number.isFinite(v) && v > now) return Math.round(v);
      if (typeof v === 'string' && v.trim()) {
        const n = Number(v);
        if (Number.isFinite(n) && n > now) return Math.round(n);
        const ms = Date.parse(v);
        if (!Number.isNaN(ms) && ms > now) return ms;
      }
      return undefined;
    };
    const env = this.opts.env ?? process.env;
    let fiveHourResetsAt = parseTs(env.HABBLAUD_GEMINI_5H_RESET);
    let sevenDayResetsAt = parseTs(env.HABBLAUD_GEMINI_7D_RESET);
    if (fiveHourResetsAt !== undefined && sevenDayResetsAt !== undefined) {
      return { fiveHourResetsAt, sevenDayResetsAt };
    }
    try {
      const home = this.opts.home ?? (env.HOME || env.USERPROFILE || '');
      if (home) {
        const raw = JSON.parse(readFileSync(join(home, '.habblaud', 'gemini-cycle.json'), 'utf8')) as Record<string, unknown>;
        fiveHourResetsAt ??= parseTs(raw.fiveHourResetsAt);
        sevenDayResetsAt ??= parseTs(raw.sevenDayResetsAt);
      }
    } catch {
      // arquivo opcional ausente ou inválido
    }
    return { fiveHourResetsAt, sevenDayResetsAt };
  }

  private readUsageFile(path: string, mtimeMs: number, size: number, now: number): CachedUsageFile {
    this.usageReads++;
    const state = createGeminiState();
    const ctx = { idPrefix: '', now, activities: false };
    let fd: number | undefined;
    try {
      fd = openSync(path, 'r');
      const pending = new LineBuffer();
      const buf = Buffer.allocUnsafe(256 * 1024);
      let pos = 0;
      let discarded = 0;
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, pos);
        if (n <= 0) break;
        pos += n;
        const fed = pending.push(buf.subarray(0, n));
        discarded += fed.discarded;
        for (const lineBuf of fed.lines) {
          const line = lineBuf.toString('utf8').replace(/\r$/, '');
          if (line.trim()) parseGeminiLine(state, line, ctx);
        }
      }
      const rest = pending.flush();
      if (rest?.length) {
        const line = rest.toString('utf8').replace(/\r$/, '');
        if (line.trim()) parseGeminiLine(state, line, ctx);
      }
      if (discarded) warnOversizedLine(path);
    } catch {
      // ilegível agora
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    return {
      mtimeMs,
      size,
      events: state.tokenEvents,
      lastModel: state.model,
      lastEventAt: state.lastAt,
    };
  }

  // ---------------------------------------------------------------- hooks (GeminiLive)

  applyHookEvent(account: string | undefined, input: Record<string, unknown>): boolean {
    try {
      return this.hookEvent(account, input);
    } catch (err) {
      log.warnOnce(`gemini-hook:${errMsg(err)}`, tr('Gemini: evento de hook ignorado ({0}).', [errMsg(err)]));
      return false;
    }
  }

  private hookEvent(account: string | undefined, input: Record<string, unknown>): boolean {
    const event = str(input.hookEventName);
    if (!event || !HOOK_EVENTS.has(event)) return false;

    const sessionId = str(input.conversationId)?.toLowerCase() ?? str(input.sessionId)?.toLowerCase();
    if (!isGeminiSessionId(sessionId)) return false;

    const acc = this.accountFor(account, input, sessionId);
    if (!acc) return false;

    const now = this.now();
    const wsRaw = Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : undefined;
    const cwd = str(input.cwd) ?? pathFromUri(wsRaw);
    const modelName = str(input.modelName);
    const t = this.touch(acc, sessionId, now, cwd, modelName);
    this.reconcile(t, now, 'hook');

    const office = this.opts.office;
    switch (event) {
      case 'SessionStart':
        if (t.status !== 'working') this.decide(t, 'idle', now, undefined, true);
        break;
      case 'PreInvocation': {
        this.decide(t, 'working', now, undefined, true);
        const prompt = str(input.lastUserInput);
        const invNum = typeof input.invocationNum === 'number' ? input.invocationNum : undefined;
        if (prompt && (invNum === undefined || invNum <= 1) && prompt !== t.lastHookPrompt) {
          t.lastHookPrompt = prompt;
          if (!t.state.title) {
            t.state.title = truncate(maskSecrets(prompt.slice(0, 1_000)), 90);
            this.applySummary(t);
          }
          if (t.inOffice) {
            office.addActivity(
              t.key,
              { id: `${t.key}#hookp:${now.toString(36)}`, at: now, ...describeGeminiPrompt(prompt) },
              true,
            );
          }
        }
        break;
      }
      case 'PreToolUse': {
        this.decide(t, 'working', now, undefined, true);
        const tc = rec(input.toolCall);
        const toolName = str(tc?.name) ?? str(input.toolName) ?? 'ferramenta';
        const rawArgs = rec(tc?.args) ?? rec(input.args) ?? {};
        const { desc, tool } = describeGeminiTool(toolName, unwrapArgs(rawArgs));
        const id = str(tc?.id) ?? str(tc?.tool_use_id);
        const act: Activity = { id: `${t.key}#${id ?? `hook${now.toString(36)}`}`, at: now, ...desc, tool };
        if (t.inOffice) office.addActivity(t.key, act, true);
        break;
      }
      case 'PostToolUse': {
        this.decide(t, 'working', now, undefined, true);
        const errText = str(input.error) ?? str(rec(input.error)?.message);
        if (errText && t.inOffice) {
          office.addActivity(
            t.key,
            { id: `${t.key}#hooke:${now.toString(36)}`, at: now, ...SPECIAL.error(undefined, truncate(maskSecrets(errText), 140)) },
            false,
          );
        }
        break;
      }
      case 'Stop': {
        const reason = str(input.terminationReason)?.toLowerCase();
        if (reason === 'interrupted' || reason === 'cancelled' || reason === 'user_cancelled') {
          if (t.inOffice) {
            office.addActivity(t.key, { id: `${t.key}#int:${now.toString(36)}`, at: now, ...SPECIAL.interrupted() }, true);
          }
        }
        this.decide(t, 'idle', now, undefined, true);
        break;
      }
      default:
        break;
    }

    if (modelName) this.applySummary(t);
    return true;
  }

  private touch(acc: GeminiAccount, sessionId: string, now: number, cwd: string | undefined, modelName?: string): SessionTracker {
    const key = `${acc.id}:${sessionId}`;
    let t = this.sessions.get(key);
    if (!t) {
      t = this.newTracker(acc, sessionId);
      this.sessions.set(key, t);
    }
    t.lastHookAt = now;
    delete t.missingSince;
    if (cwd) t.hookCwd ??= cwd;
    if (modelName) {
      t.hookModel = modelName;
      t.state.model ??= modelName;
    }
    if (t.inOffice && !this.opts.office.has(t.key)) t.inOffice = false;
    this.pump(t, false);
    return t;
  }

  private accountFor(account: string | undefined, input: Record<string, unknown>, sessionId: string): GeminiAccount | undefined {
    const norm = (p: string) => {
      try {
        return resolve(p);
      } catch {
        return p;
      }
    };
    if (account) {
      const byId = this.accs.find((a) => a.id === account);
      if (byId) return byId;
      const abs = norm(account);
      const byDir = this.accs.find((a) => norm(a.dir) === abs || norm(a.configDir) === abs);
      if (byDir) return byDir;
    }
    for (const raw of [str(input.transcriptPath), str(input.transcript_path)]) {
      if (!raw) continue;
      const p = norm(raw);
      const byPath = this.accs.find((a) => p.startsWith(norm(a.dir) + sep) || p.startsWith(norm(a.configDir) + sep));
      if (byPath) return byPath;
    }
    const known = this.accs.filter((a) => this.sessions.has(`${a.id}:${sessionId}`));
    if (known.length === 1) return known[0];
    if (account) {
      const byName = this.accs.find((a) => basename(a.dir) === basename(account) || basename(a.configDir) === basename(account));
      if (byName) return byName;
    }
    return this.accs.length === 1 ? this.accs[0] : undefined;
  }

  // ---------------------------------------------------------------- fs.watch

  private watchDir(dir: string, acc: GeminiAccount): void {
    if (!this.useWatch || this.dirWatchers.has(dir)) return;
    try {
      const w = watch(dir, { persistent: false }, () => {
        acc.recentAt = -Infinity;
        this.schedule();
      });
      w.on('error', () => {
        w.close();
        this.dirWatchers.delete(dir);
      });
      this.dirWatchers.set(dir, w);
    } catch {
      // sem suporte ou pasta ainda não existe
    }
  }

  private watchFile(t: SessionTracker, path: string): void {
    if (!this.useWatch) return;
    this.unwatch(t);
    try {
      const w = watch(path, { persistent: false }, () => this.schedule());
      w.on('error', () => w.close());
      t.watcher = w;
    } catch {
      // sem suporte
    }
  }

  private unwatch(t: SessionTracker): void {
    t.watcher?.close();
    delete t.watcher;
  }
}

function samePath(a: string, b: string | undefined): boolean {
  if (b === undefined) return false;
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

interface GeminiHead {
  parentSessionId?: string;
  title?: string;
  docHint?: string;
  cwd?: string;
  firstAt?: number;
}

function readGeminiHead(path: string): GeminiHead {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return {};
  }
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = readSync(fd, buf, 0, HEAD_BYTES, 0);
    if (n <= 0) return {};
    const st = statSync(path);
    const lines = buf.subarray(0, n).toString('utf8').split('\n');
    if (n < st.size) lines.pop();
    const state = createGeminiState();
    const ctx = { idPrefix: '', now: 0, activities: false };
    for (const line of lines) {
      if (!line.trim()) continue;
      parseGeminiLine(state, line, ctx);
      if (state.parentSessionId) break;
      if (state.title !== undefined && (state.docHint !== undefined || state.cwd !== undefined) && state.sawModelStep) break;
    }
    return {
      parentSessionId: state.parentSessionId,
      title: state.title,
      docHint: state.docHint,
      cwd: state.cwd,
      firstAt: state.firstAt,
    };
  } catch {
    return {};
  } finally {
    closeSync(fd);
  }
}

export async function scanGeminiPrefix(
  path: string,
  end: number,
  idPrefix: string,
  keep: number,
): Promise<{ state: GeminiState; activities: Activity[] }> {
  const state = createGeminiState();
  let activities: Activity[] = [];
  if (end <= 0) return { state, activities };
  const ctx = { idPrefix, now: Date.now(), activities: keep > 0 };
  const take = (line: string) => {
    const r = parseGeminiLine(state, line, ctx);
    for (const a of r.activities) activities.push(a.activity);
    if (activities.length > keep * 2) activities = activities.slice(-keep);
  };
  const pending = new LineBuffer();
  let discarded = 0;
  const stream = createReadStream(path, { start: 0, end: end - 1, highWaterMark: 1024 * 1024 });
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    const fed = pending.push(chunk);
    discarded += fed.discarded;
    for (const buf of fed.lines) {
      const line = buf.toString('utf8');
      if (line) take(line);
    }
  }
  const rest = pending.flush();
  if (rest?.length) take(rest.toString('utf8'));
  if (discarded) warnOversizedLine(path);
  return { state, activities: activities.slice(-keep) };
}
