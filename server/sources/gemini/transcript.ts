// Interpretação dos transcripts JSONL do Gemini / Antigravity
// (<GEMINI_HOME>/<surface>/brain/<uuid>/.system_generated/logs/transcript.jsonl):
// cada linha atualiza um GeminiState (modelo, título, tarefas, tokens por turno, cwd/docHint, subagente...)
// e pode gerar atividades (o que o personagem está fazendo) e sinais (turno, espera, subagente criado, GitHub).
// Tipos desconhecidos são ignorados; uma linha inválida nunca derruba a leitura.
import {
  describePrompt,
  describeTool,
  maskSecrets,
  SPECIAL,
  truncate,
  type ActivityDescription,
} from '../../../shared/activity';
import type { GitHubEvent } from '../../../shared/github';
import type { Activity, AgentStats, AskQuestion, TaskItem, TaskStatus } from '../../../shared/types';
import { tr } from '../../../shared/i18n';
import { detectGitHubResult, githubCallOf, type GitHubCall } from '../github';
import type { ParsedActivity } from '../transcript';
import { isGeminiSessionId, pathFromUri } from './files';

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}

function strVal(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function toMs(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v !== 'string') return undefined;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t;
}

function firstLine(s: string, max = 140): string | undefined {
  const line = s.split('\n').find((l) => l.trim());
  return line ? truncate(maskSecrets(line), max) : undefined;
}

function lineCount(s: unknown): number {
  if (typeof s !== 'string' || !s.length) return 0;
  return s.replace(/\r\n/g, '\n').split('\n').length;
}

// ------------------------------------------------------------------ desempacotamento de args

const JSON_SCALAR_RE = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;

function unwrapValue(v: unknown, depth = 0): unknown {
  if (depth > 8) return v;
  if (Array.isArray(v)) return v.map((item) => unwrapValue(item, depth + 1));
  if (v && typeof v === 'object') {
    const out: Rec = {};
    for (const [k, val] of Object.entries(v as Rec)) out[k] = unwrapValue(val, depth + 1);
    return out;
  }
  if (typeof v !== 'string') return v;
  const s = v.trim();
  const maybeJson =
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith('{') && s.endsWith('}')) ||
    (s.startsWith('[') && s.endsWith(']')) ||
    JSON_SCALAR_RE.test(s);
  if (!maybeJson) return v;
  try {
    const parsed = JSON.parse(s) as unknown;
    if (Array.isArray(parsed) || (parsed && typeof parsed === 'object')) {
      return unwrapValue(parsed, depth + 1);
    }
    if (typeof parsed === 'string' || typeof parsed === 'number' || typeof parsed === 'boolean' || parsed === null) {
      return parsed;
    }
    return v;
  } catch {
    return v;
  }
}

/**
 * No transcript.jsonl do Antigravity, valores dentro de `tool_calls[].args` costumam vir como
 * strings JSON-serializadas (ex.: `"\"c:\\\\file.ts\""`, `"5000"`, `"[{\"title\":\"...\"}]"`).
 */
export function unwrapArgs(rawArgs: unknown): Rec {
  const o = rec(rawArgs);
  if (!o) return {};
  const out: Rec = {};
  for (const [k, v] of Object.entries(o)) out[k] = unwrapValue(v, 0);
  return out;
}

// ------------------------------------------------------------------ extração de prompt e metadados

const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/;
const META_BLOCK_RE = /<ADDITIONAL_METADATA>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/g;
const SETTINGS_BLOCK_RE = /<USER_SETTINGS_CHANGE>[\s\S]*?(?:<\/USER_SETTINGS_CHANGE>|$)/g;
const LANGUAGE_SUFFIX_RE = /\s+\(LANGUAGE_[^)]*\)\s*$/;

/** Limpa `<USER_REQUEST>`, `<ADDITIONAL_METADATA>` e `<USER_SETTINGS_CHANGE>` do conteúdo de USER_INPUT. */
export function extractUserPrompt(rawContent: string): string {
  const m = USER_REQUEST_RE.exec(rawContent);
  if (m) return m[1].trim();
  return rawContent.replace(META_BLOCK_RE, '').replace(SETTINGS_BLOCK_RE, '').trim();
}

function stripLangSuffix(p: string): string {
  return p.replace(LANGUAGE_SUFFIX_RE, '').trim();
}

/**
 * Extrai o caminho do documento ativo (`Active Document: ...`) ou o primeiro documento em
 * `Other open documents:` dentro de `<ADDITIONAL_METADATA>`.
 */
export function extractMetadataDocPath(rawContent: string): string | undefined {
  const metaMatch = /<ADDITIONAL_METADATA>([\s\S]*?)(?:<\/ADDITIONAL_METADATA>|$)/.exec(rawContent);
  const block = metaMatch ? metaMatch[1] : rawContent;
  const active = /^Active Document:\s*(.+)$/m.exec(block);
  if (active) {
    const p = stripLangSuffix(active[1]);
    if (p && !/^none$/i.test(p)) return p;
  }
  const othersIdx = block.indexOf('Other open documents:');
  if (othersIdx >= 0) {
    const after = block.slice(othersIdx);
    const item = /^\s*-\s+(.+)$/m.exec(after);
    if (item) {
      const p = stripLangSuffix(item[1]);
      if (p && !/^none$/i.test(p)) return p;
    }
  }
  return undefined;
}

export function describeGeminiPrompt(text: string): ActivityDescription {
  const shown = truncate(maskSecrets(text.slice(0, 1_000)), 34);
  return { ...describePrompt(text), text: truncate(tr('Nova tarefa: “{0}”', [shown]), 46) };
}

// ------------------------------------------------------------------ ferramentas

const MAX_QUESTIONS = 4;
const MAX_OPTIONS = 6;

function parseAskQuestions(raw: unknown): AskQuestion[] {
  const clean = (v: unknown, n: number) => (typeof v === 'string' && v.trim() ? truncate(maskSecrets(v.slice(0, n * 4)), n) : '');
  const qs = Array.isArray(raw) ? raw.slice(0, MAX_QUESTIONS) : [];
  return qs.flatMap((item, index) => {
    const q = rec(item);
    if (!q) return [];
    const question = clean(q.question, 300);
    if (!question) return [];
    const opts = Array.isArray(q.options) ? q.options.slice(0, MAX_OPTIONS) : [];
    const options = opts.flatMap((rawOpt, optIdx) => {
      if (typeof rawOpt === 'string' || typeof rawOpt === 'number' || typeof rawOpt === 'boolean') {
        const label = clean(String(rawOpt), 80);
        return label ? [{ index: optIdx, label }] : [];
      }
      const o = rec(rawOpt);
      if (!o) return [];
      const label = clean(o.label, 80);
      if (!label) return [];
      const description = clean(o.description, 200);
      return [{ index: optIdx, label, ...(description ? { description } : {}) }];
    });
    const header = clean(q.header, 30);
    const multi = q.is_multi_select === true || q.multiSelect === true;
    return [{ index, question, ...(header ? { header } : {}), ...(multi ? { multiSelect: true } : {}), options }];
  });
}

/** Converte `mcp_<server>_<tool>` do Antigravity para `mcp__<server>__<tool>` do describeTool. */
export function normalizeMcpName(name: string): string {
  if (!name.startsWith('mcp_') || name.startsWith('mcp__')) return name;
  const rest = name.slice('mcp_'.length);
  if (rest.startsWith('chrome_devtools_')) {
    return `mcp__chrome_devtools__${rest.slice('chrome_devtools_'.length)}`;
  }
  const idx = rest.indexOf('_');
  if (idx > 0) return `mcp__${rest.slice(0, idx)}__${rest.slice(idx + 1)}`;
  return `mcp__${rest}__?`;
}

export function stepsToTasks(raw: unknown): TaskItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: TaskItem[] = [];
  raw.forEach((item, i) => {
    const s = rec(item);
    const title = str(s?.title) ?? str(s?.content) ?? str(s?.subject);
    if (!s || !title) return;
    const rawStatus = str(s.status)?.toLowerCase();
    const status: TaskStatus =
      rawStatus === 'done' || rawStatus === 'completed'
        ? 'completed'
        : rawStatus === 'in_progress'
          ? 'in_progress'
          : 'pending';
    out.push({ id: str(s.id) ?? String(i + 1), title: truncate(maskSecrets(title.slice(0, 480)), 120), status });
  });
  return out;
}

export interface GeminiToolDescription {
  desc: ActivityDescription;
  tool: string;
  countTool: boolean;
}

export function describeGeminiTool(name: string, rawArgs: unknown): GeminiToolDescription {
  const args = unwrapArgs(rawArgs);
  switch (name) {
    case 'update_focus': {
      const focus = str(args.focus) ?? tr('Atualizando foco');
      return {
        desc: { kind: 'plan', icon: '🎯', text: truncate(maskSecrets(focus.slice(0, 360)), 46) },
        tool: 'update_focus',
        countTool: false,
      };
    }
    case 'update_steps':
      return {
        desc: { kind: 'plan', icon: '🗒️', text: tr('Atualizando o plano') },
        tool: 'update_steps',
        countTool: false,
      };
    case 'run_command':
      return {
        desc: describeTool('Bash', { command: strVal(args.CommandLine), description: strVal(args.toolSummary) }),
        tool: 'Bash',
        countTool: true,
      };
    case 'read_file':
      return {
        desc: describeTool('Read', { file_path: strVal(args.Path) }),
        tool: 'Read',
        countTool: true,
      };
    case 'write_file':
      return {
        desc: describeTool('Write', { file_path: strVal(args.Path) }),
        tool: 'Write',
        countTool: true,
      };
    case 'edit_file':
      return {
        desc: describeTool('Edit', { file_path: strVal(args.Path) }),
        tool: 'Edit',
        countTool: true,
      };
    case 'search_web':
      return {
        desc: describeTool('WebSearch', { query: strVal(args.query) }),
        tool: 'WebSearch',
        countTool: true,
      };
    case 'invoke_subagent': {
      const desc = str(args.Role) ?? str(args.TypeName);
      return {
        desc: describeTool('Agent', { description: desc ?? '', subagent_type: strVal(args.TypeName), prompt: strVal(args.Prompt) }),
        tool: 'Agent',
        countTool: true,
      };
    }
    case 'send_message':
      return {
        desc: { kind: 'communicate', icon: '💬', text: tr('Mensagem para um subagente') },
        tool: 'send_message',
        countTool: true,
      };
    case 'ask_question': {
      const questions = parseAskQuestions(args.questions);
      const firstQ = questions[0]?.question;
      return {
        desc: {
          kind: 'ask',
          icon: '❓',
          text: truncate(tr('Fazendo uma pergunta a você'), 46),
          ...(firstQ ? { detail: truncate(maskSecrets(firstQ), 300) } : {}),
          ...(questions.length ? { questions } : {}),
        },
        tool: 'ask_question',
        countTool: true,
      };
    }
    default: {
      if (name.startsWith('mcp_')) {
        const normalized = normalizeMcpName(name);
        return { desc: describeTool(normalized, args), tool: normalized, countTool: true };
      }
      return { desc: describeTool(name, args), tool: name, countTool: true };
    }
  }
}

// ------------------------------------------------------------------ estado e parser

export interface GeminiTokenEvent {
  at: number;
  tokensIn: number;
  tokensOut: number;
  turn: boolean;
  model?: string;
}

export interface GeminiState {
  model?: string;
  title?: string;
  cwd?: string;
  docHint?: string;
  gitBranch?: string;
  parentSessionId?: string;
  tasks: TaskItem[];
  stats: AgentStats;
  seenSteps: Set<number>;
  tokenEvents: GeminiTokenEvent[];
  turnOpen?: boolean;
  turnStartAt?: number;
  turnModelCount: number;
  sawUserInput: boolean;
  sawModelStep: boolean;
  firstAt?: number;
  lastAt?: number;
  pendingSubagents: Array<{ role?: string }>;
  pendingGithub: GitHubCall[];
  current?: { id: string; kind: Activity['kind']; at: number };
}

export function createGeminiState(): GeminiState {
  return {
    tasks: [],
    stats: { toolCalls: 0, tokensIn: 0, tokensOut: 0, subagents: 0 },
    seenSteps: new Set(),
    tokenEvents: [],
    turnModelCount: 0,
    sawUserInput: false,
    sawModelStep: false,
    pendingSubagents: [],
    pendingGithub: [],
  };
}

export type GeminiSignal =
  | { type: 'turnStart' }
  | { type: 'turnEnd' }
  | { type: 'waiting'; reason: string }
  | { type: 'progress' }
  | { type: 'meta'; parentSessionId: string }
  | { type: 'subagentSpawned'; childSessionId: string; role?: string; cwd?: string }
  | { type: 'github'; event: GitHubEvent; key: string };

export interface GeminiLineResult {
  activities: ParsedActivity[];
  signals: GeminiSignal[];
  changed: boolean;
  at: number;
}

export interface GeminiParseContext {
  idPrefix: string;
  now: number;
  activities?: boolean;
}

const TITLE_MAX = 90;
const SUBAGENT_MSG_RE = /\[Message\]\s+timestamp=\S+\s+sender=([0-9a-f-]{36})\s+priority=\S+\s+content=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/i;
const TASK_MSG_RE = /\[Message\]\s+timestamp=\S+\s+sender=([0-9a-f-]{36})\/task-\d+\s+priority=\S+\s+content=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/i;
const SUBAGENT_SPAWN_RE = /Created the following subagent:\s*(\{[\s\S]*?\})/;

class GeminiLineParser {
  readonly out: GeminiLineResult;
  private readonly withActivities: boolean;
  private seq = 0;

  constructor(
    private readonly s: GeminiState,
    private readonly ctx: GeminiParseContext,
    private readonly j: Rec,
    private readonly at: number,
  ) {
    this.withActivities = ctx.activities !== false;
    this.out = { activities: [], signals: [], changed: false, at };
  }

  private stepKey(): string {
    const idx = num(this.j.step_index);
    return idx !== undefined ? `s${idx}` : `t${this.at.toString(36)}`;
  }

  private push(desc: ActivityDescription, opts: { key?: string; tool?: string; current?: boolean; durationMs?: number } = {}): void {
    if (!this.withActivities) return;
    const key = opts.key ?? `${this.stepKey()}:${this.seq++}`;
    const activity: Activity = { id: `${this.ctx.idPrefix}#${key}`, at: this.at, ...desc };
    if (opts.tool) activity.tool = opts.tool;
    if (opts.durationMs !== undefined) activity.durationMs = opts.durationMs;
    if (desc.kind === 'error') activity.error = true;
    const current = opts.current ?? true;
    this.out.activities.push({ activity, current });
    if (current) this.s.current = { id: activity.id, kind: desc.kind, at: this.at };
  }

  run(): void {
    const type = str(this.j.type);
    const source = str(this.j.source);
    if (!type) return;

    switch (type) {
      case 'USER_INPUT':
        return this.userInput();
      case 'SYSTEM_MESSAGE':
        if (source === 'SYSTEM') return this.systemMessage();
        return;
      case 'PLANNER_RESPONSE':
        return this.plannerResponse();
      case 'GENERIC':
        return this.generic();
      case 'EPHEMERAL_MESSAGE':
      default:
        return;
    }
  }

  private userInput(): void {
    const raw = typeof this.j.content === 'string' ? this.j.content : '';
    const doc = extractMetadataDocPath(raw);
    if (doc && doc !== this.s.docHint) {
      this.s.docHint = doc;
      this.out.changed = true;
    }
    const prompt = extractUserPrompt(raw);
    this.s.sawUserInput = true;
    this.s.turnModelCount = 0;
    this.s.turnOpen = true;
    this.s.turnStartAt = this.at;
    if (prompt) {
      if (this.s.title === undefined) {
        this.s.title = truncate(maskSecrets(prompt.slice(0, 1_000)), TITLE_MAX);
        this.out.changed = true;
      }
      this.push(describeGeminiPrompt(prompt), { key: `${this.stepKey()}:u` });
    }
    this.out.signals.push({ type: 'turnStart' });
  }

  private systemMessage(): void {
    const raw = typeof this.j.content === 'string' ? this.j.content : '';
    const subMatch = SUBAGENT_MSG_RE.exec(raw);
    if (subMatch) {
      const sender = subMatch[1].toLowerCase();
      const msg = subMatch[2].trim();
      const stepIdx = num(this.j.step_index);
      const isInitial = stepIdx === 0 || (!this.s.sawUserInput && !this.s.sawModelStep);
      if (isInitial && isGeminiSessionId(sender) && !this.s.parentSessionId) {
        this.s.parentSessionId = sender;
        this.out.signals.push({ type: 'meta', parentSessionId: sender });
        this.out.changed = true;
      }
      if (msg && this.s.title === undefined) {
        this.s.title = truncate(maskSecrets(msg.slice(0, 1_000)), TITLE_MAX);
        this.out.changed = true;
      }
      this.s.turnOpen = true;
      this.s.turnStartAt = this.at;
      this.s.turnModelCount = 0;
      if (msg) this.push(describeGeminiPrompt(msg), { key: `${this.stepKey()}:sys` });
      this.out.signals.push({ type: 'turnStart' });
      return;
    }

    const taskMatch = TASK_MSG_RE.exec(raw);
    if (taskMatch) {
      const body = taskMatch[2].trim();
      this.s.turnOpen = true;
      this.s.turnStartAt = this.at;
      this.s.turnModelCount = 0;
      this.push(SPECIAL.backgroundResult(firstLine(body)), { key: `${this.stepKey()}:task` });
      this.out.signals.push({ type: 'turnStart' });
    }
  }

  private plannerResponse(): void {
    this.s.sawModelStep = true;
    const model = str(this.j.model);
    if (model && model !== this.s.model) {
      this.s.model = model;
      this.out.changed = true;
    }

    const stepIdx = num(this.j.step_index);
    const inTok = (num(this.j.input_tokens) ?? 0) + (num(this.j.cache_read_tokens) ?? 0);
    const outTok = num(this.j.output_tokens) ?? 0;
    if ((inTok > 0 || outTok > 0) && (stepIdx === undefined || !this.s.seenSteps.has(stepIdx))) {
      if (stepIdx !== undefined) this.s.seenSteps.add(stepIdx);
      const turn = this.s.turnModelCount === 0;
      this.s.turnModelCount++;
      this.s.stats.tokensIn += inTok;
      this.s.stats.tokensOut += outTok;
      this.s.tokenEvents.push({ at: this.at, tokensIn: inTok, tokensOut: outTok, turn, ...(this.s.model ? { model: this.s.model } : {}) });
      this.out.changed = true;
    }

    const calls = Array.isArray(this.j.tool_calls) ? this.j.tool_calls : [];
    const thinking = str(this.j.thinking);
    if (thinking) {
      const cur = this.s.current;
      if (!(cur?.kind === 'think' && this.at - cur.at < 30_000) || calls.length === 0) {
        this.push(SPECIAL.think(), { key: `${this.stepKey()}:k`, current: calls.length === 0 && !str(this.j.content) });
      }
    }

    if (calls.length > 0) {
      if (this.s.turnStartAt === undefined) this.s.turnStartAt = this.at;
      let waitingReason: string | undefined;
      calls.forEach((rawCall, i) => {
        const tc = rec(rawCall);
        if (!tc) return;
        const rawName = str(tc.name) ?? 'ferramenta';
        const args = unwrapArgs(tc.args);
        const { desc, tool, countTool } = describeGeminiTool(rawName, args);

        if (countTool) {
          this.s.stats.toolCalls++;
          this.out.changed = true;
        }
        if (rawName === 'update_steps') {
          const tasks = stepsToTasks(args.steps);
          if (tasks) {
            this.s.tasks = tasks;
            this.out.changed = true;
          }
        } else if (rawName === 'write_file') {
          const added = lineCount(args.Content);
          if (added > 0) {
            this.s.stats.linesAdded = (this.s.stats.linesAdded ?? 0) + added;
            this.out.changed = true;
          }
        } else if (rawName === 'edit_file') {
          const added = lineCount(args.Replacement);
          const removed = lineCount(args.Target);
          if (added > 0) this.s.stats.linesAdded = (this.s.stats.linesAdded ?? 0) + added;
          if (removed > 0) this.s.stats.linesRemoved = (this.s.stats.linesRemoved ?? 0) + removed;
          if (added > 0 || removed > 0) this.out.changed = true;
        } else if (rawName === 'invoke_subagent') {
          this.s.stats.subagents++;
          this.s.pendingSubagents.push({ role: str(args.Role) ?? str(args.TypeName) });
          this.out.changed = true;
        } else if (rawName === 'ask_question') {
          waitingReason = tr('responder uma pergunta');
        }

        const gh = tool === 'Bash' ? githubCallOf('Bash', { command: strVal(args.CommandLine) }) : tool.startsWith('mcp__') ? githubCallOf(tool, args) : undefined;
        if (gh) this.s.pendingGithub.push(gh);

        const callId = str(tc.id) ?? `${this.stepKey()}:${i}`;
        this.push(desc, { key: callId, tool });
      });

      if (waitingReason) {
        this.s.turnOpen = false;
        this.out.signals.push({ type: 'waiting', reason: waitingReason });
      } else {
        this.s.turnOpen = true;
        this.out.signals.push({ type: 'turnStart' });
      }
      return;
    }

    // Resposta final sem tool_calls: conclui o turno.
    if (str(this.j.status) === 'ERROR') {
      const err = str(this.j.error) ?? firstLine(strVal(this.j.content));
      this.push(SPECIAL.error(undefined, err), { key: `${this.stepKey()}:err`, current: false });
    }
    const content = typeof this.j.content === 'string' ? this.j.content : '';
    if (content.trim() && str(this.j.status) !== 'ERROR') {
      this.push(SPECIAL.respond(content), { key: `${this.stepKey()}:resp` });
    }
    this.s.turnOpen = false;
    const durationMs = this.s.turnStartAt !== undefined ? Math.max(0, this.at - this.s.turnStartAt) : undefined;
    this.s.turnStartAt = undefined;
    this.push(SPECIAL.turnDone(durationMs), { key: `${this.stepKey()}:done`, durationMs });
    this.out.signals.push({ type: 'turnEnd' });
  }

  private generic(): void {
    const content = typeof this.j.content === 'string' ? this.j.content : '';
    const status = str(this.j.status);

    const spawnMatch = SUBAGENT_SPAWN_RE.exec(content);
    if (spawnMatch) {
      const pending = this.s.pendingSubagents.shift();
      try {
        const parsed = JSON.parse(spawnMatch[1]) as unknown;
        const o = rec(parsed);
        const childSessionId = str(o?.conversationId)?.toLowerCase();
        const uris = Array.isArray(o?.workspaceUris) ? o.workspaceUris : [];
        const cwd = pathFromUri(uris[0]);
        if (cwd && !this.s.cwd) {
          this.s.cwd = cwd;
          this.out.changed = true;
        }
        if (childSessionId && isGeminiSessionId(childSessionId)) {
          this.out.signals.push({
            type: 'subagentSpawned',
            childSessionId,
            ...(pending?.role ? { role: pending.role } : {}),
            ...(cwd ? { cwd } : {}),
          });
        }
      } catch {
        // JSON malformado
      }
    }

    if (this.s.pendingGithub.length > 0 && (status === 'DONE' || status === 'ERROR')) {
      const gh = this.s.pendingGithub.shift()!;
      const ev = detectGitHubResult(gh, {
        content,
        tur: {},
        isError: status === 'ERROR',
        branch: this.s.gitBranch,
      });
      if (ev) this.out.signals.push({ type: 'github', event: ev, key: this.stepKey() });
    }

    if (status === 'ERROR') {
      const err = str(this.j.error) ?? firstLine(content);
      this.push(SPECIAL.error(undefined, err), { key: `${this.stepKey()}:err`, current: false });
    }
  }
}

/** Interpreta uma linha do transcript.jsonl do Gemini/Antigravity. */
export function parseGeminiLine(state: GeminiState, raw: string, ctx: GeminiParseContext): GeminiLineResult {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return { activities: [], signals: [], changed: false, at: ctx.now };
  }
  const r = rec(j);
  if (!r) return { activities: [], signals: [], changed: false, at: ctx.now };
  const at = toMs(r.created_at);
  if (at !== undefined) {
    if (state.firstAt === undefined || at < state.firstAt) state.firstAt = at;
    if (state.lastAt === undefined || at > state.lastAt) state.lastAt = at;
  }
  const p = new GeminiLineParser(state, ctx, r, at ?? ctx.now);
  try {
    p.run();
  } catch {
    // linha estranha demais: fica o que já tiver saído dela
  }
  return p.out;
}
