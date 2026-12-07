// Terminal do Gemini / Antigravity: converte linhas de `transcript.jsonl` em TerminalEntry
// (`user`, `thinking`, `tool`, `result`, `assistant`, `system`), com segredos mascarados e textos
// truncados pelas mesmas regras do terminal do Claude Code (sources/terminal.ts).
// Chamadas em `PLANNER_RESPONSE.tool_calls` são pareadas por fila FIFO com as linhas `GENERIC` seguintes.
import { maskSecrets } from '../../../shared/activity';
import type { TerminalEntry, TerminalInputKind } from '../../../shared/types';
import { tr } from '../../../shared/i18n';
import {
  DETAIL_MAX,
  marked,
  oneLine,
  prepare,
  RESULT_MAX,
  RESULT_MAX_LINES,
  TEXT_MAX,
  THINKING_MAX,
  toolView,
  type TerminalParser,
} from '../terminal';
import {
  extractMetadataDocPath,
  extractUserPrompt,
  normalizeMcpName,
  stepsToTasks,
  unwrapArgs,
} from './transcript';
import { matchWorkspaceFromDoc } from './files';

type Rec = Record<string, unknown>;
type ToolEntry = Extract<TerminalEntry, { kind: 'tool' }>;
type ResultEntry = Extract<TerminalEntry, { kind: 'result' }>;
type SystemEntry = Extract<TerminalEntry, { kind: 'system' }>;

const SEEN_MAX = 20_000;
const SUBAGENT_MSG_RE = /\[Message\]\s+timestamp=\S+\s+sender=([0-9a-f-]{36})\s+priority=\S+\s+content=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/i;
const TASK_MSG_RE = /\[Message\]\s+timestamp=\S+\s+sender=([0-9a-f-]{36})\/task-\d+\s+priority=\S+\s+content=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/i;

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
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

function mapGeminiToolInput(name: string, args: Rec): { tool: string; input: Rec } {
  switch (name) {
    case 'read_file':
      return { tool: 'Read', input: { file_path: args.Path } };
    case 'write_file':
      return { tool: 'Write', input: { file_path: args.Path, content: args.Content } };
    case 'edit_file':
      return { tool: 'Edit', input: { file_path: args.Path, old_string: args.Target, new_string: args.Replacement } };
    case 'run_command':
      return { tool: 'Bash', input: { command: args.CommandLine, description: args.toolSummary } };
    case 'search_web':
      return { tool: 'WebSearch', input: { query: args.query } };
    case 'invoke_subagent':
      return { tool: 'Agent', input: { subagent_type: args.TypeName, description: args.Role, prompt: args.Prompt } };
    case 'send_message':
      return { tool: 'SendMessage', input: { to: args.Recipient, message: args.Message } };
    case 'ask_question':
      return { tool: 'AskUserQuestion', input: { questions: args.questions } };
    case 'update_steps': {
      const tasks = stepsToTasks(args.steps) ?? [];
      return { tool: 'TodoWrite', input: { todos: tasks.map((t) => ({ content: t.title, status: t.status })) } };
    }
    default:
      if (name.startsWith('mcp_')) return { tool: normalizeMcpName(name), input: args };
      return { tool: name, input: args };
  }
}

class GeminiTerminalParser implements TerminalParser {
  private out: TerminalEntry[] = [];
  private readonly seen = new Set<string>();
  private readonly pendingTools: Array<{ id: string; tool: string }> = [];
  private cwd?: string;
  private lastAt?: number;
  private seq = 0;

  push(line: string): TerminalEntry[] {
    this.out = [];
    try {
      this.line(line);
    } catch {
      // Linha estranha demais: fica o que já tiver saído dela
    }
    return this.out;
  }

  private emit(e: TerminalEntry): void {
    if (this.seen.has(e.id)) return;
    this.seen.add(e.id);
    if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.values().next().value as string);
    this.out.push(e);
  }

  private user(id: string, at: number, raw: string): void {
    const text = marked(prepare(raw, TEXT_MAX));
    if (text) this.emit({ kind: 'user', id, at, text });
  }

  private assistant(id: string, at: number, raw: string): void {
    const text = marked(prepare(raw, TEXT_MAX));
    if (text) this.emit({ kind: 'assistant', id, at, text });
  }

  private thinking(id: string, at: number, raw: string): void {
    const text = raw.trim() ? marked(prepare(raw, THINKING_MAX)) : '';
    if (text) this.emit({ kind: 'thinking', id, at, text });
  }

  private sys(id: string, at: number, text: string, o: { level?: SystemEntry['level']; detail?: string } = {}): void {
    const e: SystemEntry = { kind: 'system', id, at, text: maskSecrets(text), level: o.level ?? 'info' };
    if (o.detail?.trim()) {
      const detail = marked(prepare(o.detail, DETAIL_MAX));
      if (detail) e.detail = detail;
    }
    this.emit(e);
  }

  private tool(id: string, at: number, tool: string, view: { title: string; input?: string; inputKind?: TerminalInputKind }): void {
    const e: ToolEntry = { kind: 'tool', id, at, tool, title: maskSecrets(view.title) };
    if (view.input) {
      e.input = view.input;
      e.inputKind = view.inputKind;
    }
    this.emit(e);
  }

  private result(toolId: string, at: number, raw: string, error: boolean): void {
    const p = prepare(raw, RESULT_MAX, RESULT_MAX_LINES);
    const e: ResultEntry = { kind: 'result', id: `${toolId}:r`, at, toolUseId: toolId, text: p.text || tr('(sem saída)') };
    if (error) e.error = true;
    if (p.truncated) e.truncated = true;
    this.emit(e);
  }

  private line(raw: string): void {
    if (raw.length < 2) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const j = rec(parsed);
    if (!j) return;
    const ts = toMs(j.created_at);
    if (ts !== undefined) this.lastAt = ts;
    const at = ts ?? this.lastAt ?? Date.now();
    const step = num(j.step_index);
    const key = step !== undefined ? `s${step}` : `l${++this.seq}`;
    const type = str(j.type);

    switch (type) {
      case 'USER_INPUT': {
        const content = typeof j.content === 'string' ? j.content : '';
        if (!this.cwd) {
          const doc = extractMetadataDocPath(content);
          if (doc) this.cwd = matchWorkspaceFromDoc(doc, []);
        }
        const prompt = extractUserPrompt(content);
        if (prompt) this.user(`${key}:u`, at, prompt);
        return;
      }
      case 'SYSTEM_MESSAGE': {
        if (str(j.source) !== 'SYSTEM') return;
        const content = typeof j.content === 'string' ? j.content : '';
        const sub = SUBAGENT_MSG_RE.exec(content);
        if (sub) {
          this.user(`${key}:u`, at, sub[2].trim());
          return;
        }
        const task = TASK_MSG_RE.exec(content);
        if (task) {
          const body = task[2].trim();
          const line = oneLine(body, 160);
          this.sys(`${key}:s`, at, line || tr('Notificação de tarefa em segundo plano'), { detail: body });
          return;
        }
        if (content.trim()) {
          const line = oneLine(content, 160);
          this.sys(`${key}:s`, at, line, { detail: content });
        }
        return;
      }
      case 'PLANNER_RESPONSE': {
        const thinking = typeof j.thinking === 'string' ? j.thinking : '';
        if (thinking.trim()) this.thinking(`${key}:k`, at, thinking);
        const calls = Array.isArray(j.tool_calls) ? j.tool_calls : [];
        calls.forEach((rawCall, i) => {
          const tc = rec(rawCall);
          if (!tc) return;
          const rawName = str(tc.name) ?? 'ferramenta';
          const id = str(tc.id) ?? `${key}:${i}`;
          const args = unwrapArgs(tc.args);
          const { tool, input } = mapGeminiToolInput(rawName, args);
          this.pendingTools.push({ id, tool });
          if (this.pendingTools.length > 512) this.pendingTools.shift();
          this.tool(id, at, tool, toolView(tool, input, this.cwd));
        });
        const content = typeof j.content === 'string' ? j.content : '';
        if (content.trim()) this.assistant(`${key}:a`, at, content);
        return;
      }
      case 'GENERIC': {
        const status = str(j.status);
        const isError = status === 'ERROR';
        const content = typeof j.content === 'string' ? j.content : '';
        const err = str(j.error);
        const text = isError ? (err ?? (content || tr('Erro'))) : content;
        const pending = this.pendingTools.shift();
        if (pending) {
          this.result(pending.id, at, text, isError);
        } else if (isError && text.trim()) {
          this.sys(`${key}:e`, at, oneLine(text, 160), { level: 'error', detail: text });
        }
        return;
      }
      case 'EPHEMERAL_MESSAGE':
      default:
        return;
    }
  }
}

/** Parser com estado do terminal do Gemini/Antigravity. */
export function createGeminiTerminalParser(): TerminalParser {
  return new GeminiTerminalParser();
}
