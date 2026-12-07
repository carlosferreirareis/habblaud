// Testes unitários e de integração da fonte Gemini / Antigravity:
// accounts, files, transcript, terminal, history e source (presença, subagentes, uso 5h/7d e hooks).
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentInfo, TerminalEntry } from '../../../shared/types';
import { ACCOUNT_COLORS } from '../../accounts/detect';
import { AccountsService } from '../../accounts/service';
import { setQuiet } from '../../log';
import { NameStore } from '../../model/names';
import { Office } from '../../model/office';
import { appendLines, symlinkOrSkip, tempDir, writeLines } from '../../test/fixtures';
import {
  defaultGeminiHome,
  detectGeminiAccounts,
  discoverGeminiDirs,
  isGeminiHome,
  readGeminiEmail,
} from './accounts';
import {
  matchWorkspaceFromDoc,
  pathFromUri,
  readLocks,
  readProjectDirs,
  TranscriptIndex,
} from './files';
import { GeminiHistory } from './history';
import { GeminiSource } from './source';
import { createGeminiTerminalParser } from './terminal';
import {
  createGeminiState,
  extractMetadataDocPath,
  extractUserPrompt,
  parseGeminiLine,
  unwrapArgs,
} from './transcript';

setQuiet(true);

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

const gid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const S1 = gid(1);
const S2 = gid(2);
const SUB1 = gid(3);
const SUB2 = gid(4);
const OLD1 = gid(5);

function makeGeminiHome(name = '.gemini') {
  const tmp = tempDir('habblaud-gemini-');
  cleanups.push(tmp.cleanup);
  const dir = join(tmp.dir, name);
  mkdirSync(join(dir, 'antigravity', 'presence'), { recursive: true });
  mkdirSync(join(dir, 'antigravity', 'brain'), { recursive: true });

  const transcriptPath = (sessionId: string, surface = 'antigravity') =>
    join(dir, surface, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');

  const writeTranscript = (
    sessionId: string,
    lines: string[],
    opts: { surface?: string; mtime?: number } = {},
  ): string => {
    const p = transcriptPath(sessionId, opts.surface ?? 'antigravity');
    writeLines(p, lines);
    if (opts.mtime !== undefined) {
      const d = new Date(opts.mtime);
      utimesSync(p, d, d);
    }
    return p;
  };

  const writeLock = (sessionId: string, mtimeMs?: number, surface = 'antigravity'): string => {
    const p = join(dir, surface, 'presence', `${sessionId}.lock`);
    mkdirSync(join(dir, surface, 'presence'), { recursive: true });
    writeFileSync(p, '');
    if (mtimeMs !== undefined) {
      const d = new Date(mtimeMs);
      utimesSync(p, d, d);
    }
    return p;
  };

  return {
    home: tmp.dir,
    dir,
    transcriptPath,
    writeTranscript,
    writeLock,
  };
}

const G = {
  user(step: number, prompt: string, at: number, opts: { activeDoc?: string; otherDocs?: string[] } = {}): string {
    const metaLines: string[] = [];
    if (opts.activeDoc) metaLines.push(`Active Document: ${opts.activeDoc} (LANGUAGE_TYPESCRIPT)`);
    if (opts.otherDocs?.length) {
      metaLines.push('Other open documents:');
      for (const d of opts.otherDocs) metaLines.push(`- ${d} (LANGUAGE_UNSPECIFIED)`);
    }
    const content = [
      `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`,
      metaLines.length ? `<ADDITIONAL_METADATA>\n${metaLines.join('\n')}\n</ADDITIONAL_METADATA>` : '',
    ]
      .filter(Boolean)
      .join('\n');
    return JSON.stringify({
      step_index: step,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date(at).toISOString(),
      content,
    });
  },
  planner(
    step: number,
    at: number,
    o: {
      model?: string;
      inTok?: number;
      cacheTok?: number;
      outTok?: number;
      thinking?: string;
      content?: string;
      toolCalls?: Array<{ id?: string; name: string; args?: Record<string, unknown> }>;
    } = {},
  ): string {
    return JSON.stringify({
      step_index: step,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(at).toISOString(),
      model: o.model ?? 'gemini-4-carbon-medium',
      input_tokens: o.inTok ?? 100,
      cache_read_tokens: o.cacheTok ?? 0,
      output_tokens: o.outTok ?? 25,
      ...(o.thinking ? { thinking: o.thinking } : {}),
      ...(o.content ? { content: o.content } : {}),
      ...(o.toolCalls ? { tool_calls: o.toolCalls } : {}),
    });
  },
  generic(step: number, at: number, content: string, status: 'RUNNING' | 'DONE' | 'ERROR' = 'DONE', error?: string): string {
    return JSON.stringify({
      step_index: step,
      source: 'MODEL',
      type: 'GENERIC',
      status,
      created_at: new Date(at).toISOString(),
      content,
      ...(error ? { error } : {}),
    });
  },
  sysMsg(step: number, at: number, sender: string, text: string): string {
    const content =
      `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n` +
      `<SYSTEM_MESSAGE>\n[Message] timestamp=${new Date(at).toISOString()} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${text}\n</SYSTEM_MESSAGE>`;
    return JSON.stringify({
      step_index: step,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: new Date(at).toISOString(),
      content,
    });
  },
};

// ------------------------------------------------------------------ accounts.ts

describe('contas do Gemini', () => {
  it('descoberta: GEMINI_HOME, ~/.gemini*, HABBLAUD_GEMINI_DIRS e exclusão de Claude/Codex', () => {
    const tmp = tempDir('habblaud-gemini-acc-');
    cleanups.push(tmp.cleanup);

    const gMain = join(tmp.dir, '.gemini');
    mkdirSync(join(gMain, 'antigravity'), { recursive: true });
    const gWork = join(tmp.dir, '.gemini-work');
    writeFileSync(join(gWork), ''); // arquivo, não dir -> ignorado
    const gWork2 = join(tmp.dir, '.gemini-cli');
    mkdirSync(join(gWork2, 'antigravity-cli'), { recursive: true });

    // Pasta do Claude Code (.gemini-claude com projects/) e Codex (.gemini-codex com config.toml) ficam de fora
    const fakeClaude = join(tmp.dir, '.gemini-claude');
    mkdirSync(join(fakeClaude, 'projects'), { recursive: true });
    mkdirSync(join(fakeClaude, 'antigravity'), { recursive: true });
    const fakeCodex = join(tmp.dir, '.gemini-codex');
    mkdirSync(join(fakeCodex, 'antigravity'), { recursive: true });
    writeFileSync(join(fakeCodex, 'config.toml'), '');

    expect(isGeminiHome(gMain)).toBe(true);
    expect(isGeminiHome(fakeClaude)).toBe(false);
    expect(isGeminiHome(fakeCodex)).toBe(false);

    expect(defaultGeminiHome({}, tmp.dir)).toBe(gMain);
    expect(defaultGeminiHome({ GEMINI_HOME: '~/.gemini-cli' }, tmp.dir)).toBe(gWork2);
    expect(discoverGeminiDirs({}, tmp.dir)).toEqual([gMain, gWork2]);

    const custom = join(tmp.dir, 'custom-gem');
    mkdirSync(custom, { recursive: true });
    expect(discoverGeminiDirs({ HABBLAUD_GEMINI_DIRS: `${custom}, /nao/existe` }, tmp.dir)).toEqual([custom]);
  });

  it('readGeminiEmail e detectGeminiAccounts: prefere G, M, N e evita letras/cores ocupadas', () => {
    const tmp = tempDir('habblaud-gemini-det-');
    cleanups.push(tmp.cleanup);

    const g1 = join(tmp.dir, '.gemini');
    mkdirSync(join(g1, 'antigravity'), { recursive: true });
    writeFileSync(join(g1, 'google_accounts.json'), JSON.stringify({ active: 'carlo@example.com', old: [] }));

    const g2 = join(tmp.dir, '.gemini-extra');
    mkdirSync(join(g2, 'antigravity-ide'), { recursive: true });
    writeFileSync(join(g2, 'google_accounts.json'), JSON.stringify({ active: 'invalid-no-at' }));

    expect(readGeminiEmail(g1)).toBe('carlo@example.com');
    expect(readGeminiEmail(g2)).toBeUndefined();

    const single = detectGeminiAccounts([g1], { home: tmp.dir, env: {} });
    expect(single[0]).toMatchObject({
      id: '.gemini',
      provider: 'gemini',
      short: 'G',
      name: 'Gemini',
      email: 'carlo@example.com',
      color: ACCOUNT_COLORS[0],
    });

    const multi = detectGeminiAccounts([g1, g2], {
      home: tmp.dir,
      env: {},
      taken: { shorts: ['G'], colors: [ACCOUNT_COLORS[0]] },
    });
    expect(multi[0]).toMatchObject({ short: 'M', name: 'Gemini M', color: ACCOUNT_COLORS[1] });
    expect(multi[1]).toMatchObject({ short: 'N', name: 'Gemini N', color: ACCOUNT_COLORS[2] });
  });
});

// ------------------------------------------------------------------ files.ts

describe('arquivos do Gemini', () => {
  it('readLocks: null sem presence/, senão lê locks válidos mantendo mtime mais novo', () => {
    const tmp = tempDir('habblaud-gemini-locks-');
    cleanups.push(tmp.cleanup);
    expect(readLocks(tmp.dir)).toBeNull();

    const now = Date.now();
    mkdirSync(join(tmp.dir, 'antigravity', 'presence'), { recursive: true });
    mkdirSync(join(tmp.dir, 'antigravity-ide', 'presence'), { recursive: true });
    writeFileSync(join(tmp.dir, 'antigravity', 'presence', 'not-a-uuid.lock'), '');
    const p1 = join(tmp.dir, 'antigravity', 'presence', `${S1}.lock`);
    const p2 = join(tmp.dir, 'antigravity-ide', 'presence', `${S1}.lock`);
    writeFileSync(p1, '');
    writeFileSync(p2, '');
    utimesSync(p1, new Date(now - 10_000), new Date(now - 10_000));
    utimesSync(p2, new Date(now - 1_000), new Date(now - 1_000));

    const locks = readLocks(tmp.dir)!;
    expect(locks.size).toBe(1);
    expect(locks.get(S1)?.path).toBe(p2);
  });

  it('pathFromUri, readProjectDirs e matchWorkspaceFromDoc', () => {
    const winUri = 'file:///c%3A/Users/user/Documents/repo/app';
    expect(pathFromUri(winUri)?.toLowerCase()).toContain('users');
    expect(pathFromUri(winUri)).toMatch(/^[cC]:[\\/]/);
    expect(pathFromUri('file:///home/carlo/proj')).toMatch(/home[\\/]carlo[\\/]proj/);

    const tmp = tempDir('habblaud-gemini-proj-');
    cleanups.push(tmp.cleanup);
    const repoRoot = join(tmp.dir, 'meu-repo');
    const subRepo = join(repoRoot, 'packages', 'web');
    mkdirSync(join(subRepo, 'src'), { recursive: true });
    mkdirSync(join(tmp.dir, 'config', 'projects'), { recursive: true });

    writeFileSync(
      join(tmp.dir, 'config', 'projects', 'p1.json'),
      JSON.stringify({
        id: 'p1',
        name: 'meu-repo',
        projectResources: { resources: [{ folderUri: pathToFileURL(repoRoot).href }] },
      }),
    );
    writeFileSync(
      join(tmp.dir, 'projects.json'),
      JSON.stringify({ projects: { [subRepo]: 'web-slug' } }),
    );

    const projects = readProjectDirs(tmp.dir);
    expect(projects).toContain(repoRoot);
    expect(projects).toContain(subRepo);
    // Maior prefixo vence
    expect(matchWorkspaceFromDoc(join(subRepo, 'src', 'index.ts'), projects)).toBe(subRepo);

    // Sem projeto conhecido: sobe até .git / .agents
    const gitProj = join(tmp.dir, 'git-proj');
    mkdirSync(join(gitProj, '.git'), { recursive: true });
    mkdirSync(join(gitProj, 'src', 'deep'), { recursive: true });
    expect(matchWorkspaceFromDoc(join(gitProj, 'src', 'deep', 'a.ts'), [])).toBe(gitProj);
  });

  it('TranscriptIndex: scanAll, find, recentlyModified e allWithin', () => {
    const h = makeGeminiHome();
    const now = Date.now();
    const p1 = h.writeTranscript(S1, [G.user(0, 'oi', now - 1_000)], { mtime: now - 1_000 });
    h.writeTranscript(OLD1, [G.user(0, 'velho', now - 10 * 86_400_000)], { mtime: now - 10 * 86_400_000 });

    const idx = new TranscriptIndex(h.dir, () => now);
    idx.scanAll();
    expect(idx.find(S1)).toBe(p1);
    expect(idx.recentlyModified(60_000).map((e) => e.sessionId)).toEqual([S1]);
    expect(idx.allWithin(7 * 86_400_000).map((e) => e.sessionId)).toEqual([S1]);
  });
});

// ------------------------------------------------------------------ transcript.ts

describe('parser de transcript do Gemini', () => {
  it('unwrapArgs desempacota strings JSON-serializadas recursivamente sem corromper texto normal', () => {
    const raw = {
      Path: '"c:\\\\Users\\\\carlo\\\\file.ts"',
      WaitMsBeforeAsync: '5000',
      Recursive: 'true',
      steps: '[{"title":"\\"Passo 1\\"","status":"in_progress"}]',
      nested: { inner: '"valor"' },
      plain: 'texto simples',
      Content: '"{\\"key\\": 123}"',
    };
    const unwrapped = unwrapArgs(raw);
    expect(unwrapped.Path).toBe('c:\\Users\\carlo\\file.ts');
    expect(unwrapped.WaitMsBeforeAsync).toBe(5000);
    expect(unwrapped.Recursive).toBe(true);
    expect(unwrapped.steps).toEqual([{ title: 'Passo 1', status: 'in_progress' }]);
    expect(unwrapped.nested).toEqual({ inner: 'valor' });
    expect(unwrapped.plain).toBe('texto simples');
    // String JSON dentro de Content não sofre double-parse para objeto
    expect(unwrapped.Content).toBe('{"key": 123}');
  });

  it('extractUserPrompt e extractMetadataDocPath limpam tags e extraem documento ativo', () => {
    const raw = [
      '<USER_REQUEST>\nCorrija o bug no checkout\n</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'Active Document: c:\\repo\\src\\app.ts (LANGUAGE_TYPESCRIPT)',
      'Other open documents:',
      '- c:\\repo\\README.md (LANGUAGE_MARKDOWN)',
      '</ADDITIONAL_METADATA>',
      '<USER_SETTINGS_CHANGE>Model changed</USER_SETTINGS_CHANGE>',
    ].join('\n');

    expect(extractUserPrompt(raw)).toBe('Corrija o bug no checkout');
    expect(extractMetadataDocPath(raw)).toBe('c:\\repo\\src\\app.ts');

    const fallbackRaw = [
      'Corrija algo',
      '<ADDITIONAL_METADATA>',
      'Other open documents:',
      '- /proj/other.py (LANGUAGE_PYTHON)',
      '</ADDITIONAL_METADATA>',
    ].join('\n');
    expect(extractUserPrompt(fallbackRaw)).toBe('Corrija algo');
    expect(extractMetadataDocPath(fallbackRaw)).toBe('/proj/other.py');
  });

  it('contabiliza tokens com deduplicação por step_index, ferramentas, tarefas, linhas e fim de turno', () => {
    const s = createGeminiState();
    const t0 = Date.parse('2026-12-01T10:00:00Z');
    const ctx = { idPrefix: '.gemini:s1', now: t0 };

    const r0 = parseGeminiLine(s, G.user(0, 'Implemente feature X', t0, { activeDoc: '/proj/src/a.ts' }), ctx);
    expect(r0.signals).toContainEqual({ type: 'turnStart' });
    expect(s.title).toBe('Implemente feature X');
    expect(s.docHint).toBe('/proj/src/a.ts');
    expect(s.turnOpen).toBe(true);

    const r1 = parseGeminiLine(
      s,
      G.planner(1, t0 + 1_000, {
        inTok: 1000,
        cacheTok: 500,
        outTok: 120,
        thinking: 'Analisando...',
        toolCalls: [
          { name: 'update_focus', args: { focus: '"Editando arquivo"' } },
          { name: 'update_steps', args: { steps: JSON.stringify([{ title: 'Ler', status: 'done' }, { title: 'Editar', status: 'in_progress' }]) } },
          { name: 'write_file', args: { Path: '"/proj/src/novo.ts"', Content: '"a\\nb\\nc"' } },
          { name: 'edit_file', args: { Path: '"/proj/src/a.ts"', Target: '"x"', Replacement: '"y\\nz"' } },
          { name: 'invoke_subagent', args: { TypeName: '"research"', Role: '"Code Explorer"', Prompt: '"Check"' } },
        ],
      }),
      ctx,
    );
    // update_focus e update_steps não incrementam toolCalls; write_file + edit_file + invoke_subagent = 3
    expect(s.stats.toolCalls).toBe(3);
    expect(s.stats.subagents).toBe(1);
    expect(s.stats.linesAdded).toBe(5);
    expect(s.stats.linesRemoved).toBe(1);
    expect(s.stats.tokensIn).toBe(1500);
    expect(s.stats.tokensOut).toBe(120);
    expect(s.tasks).toEqual([
      { id: '1', title: 'Ler', status: 'completed' },
      { id: '2', title: 'Editar', status: 'in_progress' },
    ]);
    expect(r1.activities.some((a) => a.activity.icon === '🎯')).toBe(true);

    // Repetição do mesmo step_index não duplica tokens
    parseGeminiLine(s, G.planner(1, t0 + 1_000, { inTok: 1000, cacheTok: 500, outTok: 120 }), ctx);
    expect(s.stats.tokensIn).toBe(1500);
    expect(s.stats.tokensOut).toBe(120);
    expect(s.tokenEvents).toHaveLength(1);
    expect(s.tokenEvents[0].turn).toBe(true);

    // Subagente criado em GENERIC
    const spawnRes = parseGeminiLine(
      s,
      G.generic(2, t0 + 2_000, `Created the following subagent: ${JSON.stringify({ conversationId: SUB1, workspaceUris: ['file:///proj'] })}`),
      ctx,
    );
    expect(spawnRes.signals).toContainEqual({
      type: 'subagentSpawned',
      childSessionId: SUB1,
      role: 'Code Explorer',
      cwd: '/proj',
    });
    expect(s.cwd).toBe('/proj');

    // Segundo step do modelo no mesmo turno tem turn: false e conclui o turno
    const r3 = parseGeminiLine(
      s,
      G.planner(3, t0 + 5_000, { inTok: 200, outTok: 40, content: 'Tudo pronto!' }),
      ctx,
    );
    expect(s.tokenEvents[1]).toMatchObject({ at: t0 + 5_000, tokensIn: 200, tokensOut: 40, turn: false });
    expect(s.turnOpen).toBe(false);
    expect(r3.signals).toContainEqual({ type: 'turnEnd' });
    expect(r3.activities.map((a) => a.activity.kind)).toEqual(['respond', 'done']);
    expect(r3.activities[1].activity.kind).toBe('done');
  });

  it('detecta subagente em SYSTEM_MESSAGE (sem /task-) e ignora /task- como pai', () => {
    const subState = createGeminiState();
    const t0 = Date.now();
    parseGeminiLine(subState, G.sysMsg(0, t0, S1, 'Pesquise a API'), { idPrefix: 'x', now: t0 });
    expect(subState.parentSessionId).toBe(S1);
    expect(subState.title).toBe('Pesquise a API');
    expect(subState.turnOpen).toBe(true);

    const parentState = createGeminiState();
    parseGeminiLine(parentState, G.sysMsg(4, t0, `${S1}/task-4`, 'Task id finished'), { idPrefix: 'y', now: t0 });
    expect(parentState.parentSessionId).toBeUndefined();
    expect(parentState.turnOpen).toBe(true);
  });

  it('ask_question emite sinal waiting com AskQuestion[] e mcp_* normaliza corretamente', () => {
    const s = createGeminiState();
    const t0 = Date.now();
    const r = parseGeminiLine(
      s,
      G.planner(1, t0, {
        toolCalls: [
          {
            name: 'mcp_chrome_devtools_navigate_page',
            args: { url: '"https://example.com"' },
          },
          {
            name: 'ask_question',
            args: {
              questions: JSON.stringify([
                { question: 'Qual porta?', is_multi_select: false, options: ['3000', '4000'] },
              ]),
            },
          },
        ],
      }),
      { idPrefix: 'g', now: t0 },
    );
    expect(r.activities[0].activity).toMatchObject({ kind: 'browser', tool: 'mcp__chrome_devtools__navigate_page' });
    expect(r.activities[1].activity).toMatchObject({
      kind: 'ask',
      questions: [
        {
          index: 0,
          question: 'Qual porta?',
          options: [
            { index: 0, label: '3000' },
            { index: 1, label: '4000' },
          ],
        },
      ],
    });
    expect(r.signals).toContainEqual({ type: 'waiting', reason: 'responder uma pergunta' });
  });
});

// ------------------------------------------------------------------ terminal.ts

describe('terminal do Gemini', () => {
  it('converte prompts, thinking, tool_calls pareados com GENERIC results e resposta final', () => {
    const p = createGeminiTerminalParser();
    const t0 = Date.parse('2026-12-01T10:00:00Z');
    const lines = [
      G.user(0, 'Rode os testes com sk-ant-secret123456', t0, { activeDoc: '/proj/README.md' }),
      G.planner(1, t0 + 1_000, {
        thinking: 'Vou rodar os testes',
        toolCalls: [
          { name: 'run_command', args: { CommandLine: '"npm test"', WaitMsBeforeAsync: '5000' } },
          { name: 'edit_file', args: { Path: '"/proj/src/a.ts"', Target: '"old"', Replacement: '"new"' } },
        ],
      }),
      G.generic(2, t0 + 2_000, 'FAIL test.ts', 'ERROR', 'Command exited with code 1'),
      G.generic(3, t0 + 3_000, 'Edited /proj/src/a.ts', 'DONE'),
      G.planner(4, t0 + 4_000, { content: 'Corrigido.' }),
    ];
    const entries: TerminalEntry[] = lines.flatMap((l) => p.push(l));
    expect(entries.map((e) => e.kind)).toEqual(['user', 'thinking', 'tool', 'tool', 'result', 'result', 'assistant']);
    expect(entries[0]).toMatchObject({ kind: 'user', text: 'Rode os testes com sk-***' });
    expect(entries[1]).toMatchObject({ kind: 'thinking', text: 'Vou rodar os testes' });
    expect(entries[2]).toMatchObject({ kind: 'tool', tool: 'Bash', title: 'Bash(npm test)', input: 'npm test', inputKind: 'command' });
    expect(entries[3]).toMatchObject({ kind: 'tool', tool: 'Edit', title: 'Edit(src/a.ts)', inputKind: 'diff' });
    expect(entries[4]).toMatchObject({ kind: 'result', toolUseId: (entries[2] as { id: string }).id, error: true, text: 'Command exited with code 1' });
    expect(entries[5]).toMatchObject({ kind: 'result', toolUseId: (entries[3] as { id: string }).id, text: 'Edited /proj/src/a.ts' });
    expect(entries[6]).toMatchObject({ kind: 'assistant', text: 'Corrigido.' });
  });
});

// ------------------------------------------------------------------ history.ts

describe('histórico do Gemini', () => {
  it('lista sessões principais dos últimos 7 dias, exclui subagentes/antigas e resolve com segurança', async ({ skip }) => {
    const h = makeGeminiHome();
    const now = Date.now();
    const proj = join(h.home, 'meu-app');
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(h.dir, 'projects.json'), JSON.stringify({ projects: { [proj]: 'meu-app' } }));

    h.writeTranscript(
      S1,
      [
        G.user(0, 'Primeira tarefa', now - 10_000, { activeDoc: join(proj, 'index.ts') }),
        G.planner(1, now - 5_000, { content: 'Feito.' }),
      ],
      { mtime: now - 5_000 },
    );
    h.writeTranscript(
      SUB1,
      [G.sysMsg(0, now - 4_000, S1, 'Subtarefa'), G.planner(1, now - 3_000, { content: 'Sub ok' })],
      { mtime: now - 3_000 },
    );
    h.writeTranscript(
      OLD1,
      [G.user(0, 'Muito antiga', now - 10 * 86_400_000)],
      { mtime: now - 10 * 86_400_000 },
    );

    const history = new GeminiHistory({
      accounts: () => [{ id: '.gemini', dir: h.dir }],
      openAgentOf: (acc, sid) => (sid === S1 ? `${acc}:${sid}` : undefined),
      now: () => now,
    });

    const list = await history.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      account: '.gemini',
      provider: 'gemini',
      sessionId: S1,
      project: proj,
      title: 'Primeira tarefa',
      open: true,
      agentId: `.gemini:${S1}`,
    });

    expect(history.resolve('.gemini', '../etc')).toEqual({ status: 400, error: 'id de sessão inválido' });
    expect(history.resolve('.desconhecida', S1)).toEqual({ status: 404, error: 'conta desconhecida' });

    const ok = history.resolve('.gemini', S1);
    expect('path' in ok).toBe(true);
    if ('path' in ok) {
      const parsed = ok.createParser().push(G.user(0, 'olá', now));
      expect(parsed[0]).toMatchObject({ kind: 'user', text: 'olá' });
    }

    // Symlink fora da pasta da conta é recusado
    const outside = tempDir('habblaud-outside-');
    cleanups.push(outside.cleanup);
    const outsideFile = join(outside.dir, 'leak.jsonl');
    writeLines(outsideFile, [G.user(0, 'segredo', now)]);
    const escapeDir = join(h.dir, 'antigravity', 'brain', S2, '.system_generated', 'logs');
    mkdirSync(escapeDir, { recursive: true });
    symlinkOrSkip(skip, outsideFile, join(escapeDir, 'transcript.jsonl'));
    expect(history.resolve('.gemini', S2)).toEqual({ status: 404, error: 'sessão não encontrada' });
  });
});

// ------------------------------------------------------------------ source.ts

describe('fonte do Gemini', () => {
  function setupSource(opts: { clockStart?: number } = {}) {
    const h = makeGeminiHome();
    let clock = opts.clockStart ?? Date.parse('2026-12-01T15:00:00Z');
    const now = () => clock;
    const late: { office?: Office } = {};
    const accounts = new AccountsService({
      dirs: [],
      home: h.home,
      env: {},
      now,
      onChange: () => late.office?.markDirty(),
    });
    const office = new Office({
      names: new NameStore(null),
      version: 'teste',
      startedAt: clock,
      accounts: (s) => accounts.list(s),
      sources: () => [],
      accountName: (id) => accounts.find(id)?.detected.name,
      now,
    });
    late.office = office;
    const source = new GeminiSource({ accounts, office, dirs: [h.dir], home: h.home, now, watch: false });
    cleanups.unshift(() => source.stop());
    return {
      h,
      accounts,
      office,
      source,
      now,
      advance(ms: number) {
        clock += ms;
      },
      poll() {
        source.poll();
        office.tick();
        office.commit();
      },
      agents(): AgentInfo[] {
        return office.commit().snapshot.agents;
      },
    };
  }

  it('filtra locks antigos (>6h) do IDE, aceita sessões recentes e vincula subagentes', () => {
    const ctx = setupSource();
    const t0 = ctx.now();
    const proj = join(ctx.h.home, 'proj-a');
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(ctx.h.dir, 'projects.json'), JSON.stringify({ projects: { [proj]: 'proj-a' } }));

    // Sessão antiga de aba esquecida (>6h)
    ctx.h.writeLock(OLD1, t0 - 12 * 3_600_000);
    ctx.h.writeTranscript(OLD1, [G.user(0, 'Antiga', t0 - 12 * 3_600_000, { activeDoc: join(proj, 'a.ts') })], {
      mtime: t0 - 12 * 3_600_000,
    });

    // Sessão principal ativa + subagente trabalhando
    ctx.h.writeLock(S1, t0 - 10_000);
    ctx.h.writeTranscript(
      S1,
      [
        G.user(0, 'Construa a API', t0 - 20_000, { activeDoc: join(proj, 'server.ts') }),
        G.planner(1, t0 - 15_000, {
          toolCalls: [{ name: 'invoke_subagent', args: { TypeName: '"research"', Role: '"Codebase Researcher"' } }],
        }),
        G.generic(2, t0 - 10_000, `Created the following subagent: ${JSON.stringify({ conversationId: SUB1, workspaceUris: [pathToFileURL(proj).href] })}`),
      ],
      { mtime: t0 - 10_000 },
    );

    ctx.h.writeTranscript(
      SUB1,
      [
        G.sysMsg(0, t0 - 9_000, S1, 'Mapeie os endpoints'),
        G.planner(1, t0 - 5_000, { toolCalls: [{ name: 'read_file', args: { Path: '"index.ts"' } }] }),
      ],
      { mtime: t0 - 5_000 },
    );

    ctx.source.boot();
    const agents = ctx.agents();
    expect(agents.map((a) => a.sessionId)).toEqual([S1, SUB1]);
    const main = agents.find((a) => a.sessionId === S1)!;
    const sub = agents.find((a) => a.sessionId === SUB1)!;
    expect(main).toMatchObject({
      provider: 'gemini',
      kind: 'main',
      role: 'Agente principal (Gemini)',
      status: 'working',
      title: 'Construa a API',
      model: 'gemini-4-carbon-medium',
    });
    expect(sub).toMatchObject({
      provider: 'gemini',
      kind: 'sub',
      parentId: main.id,
      role: 'Codebase Researcher',
      status: 'working',
    });
  });

  it('agrega uso de 5h e 7 dias com cache por mtime + size (sem reler arquivos intactos)', () => {
    const ctx = setupSource();
    const t0 = ctx.now();

    // Sessão dentro de 5h (2 turnos, 3 model steps)
    ctx.h.writeTranscript(
      S1,
      [
        G.user(0, 'Turno 1', t0 - 1_000_000),
        G.planner(1, t0 - 999_000, { model: 'gemini-4-hydrogen', inTok: 1000, cacheTok: 500, outTok: 100, toolCalls: [{ name: 'read_file', args: { Path: '"a.ts"' } }] }),
        G.planner(2, t0 - 998_000, { model: 'gemini-4-hydrogen', inTok: 200, cacheTok: 100, outTok: 50, content: 'ok' }),
        G.user(3, 'Turno 2', t0 - 500_000),
        G.planner(4, t0 - 499_000, { model: 'gemini-4-carbon-medium', inTok: 300, cacheTok: 0, outTok: 60, content: 'ok2' }),
      ],
      { mtime: t0 - 499_000 },
    );

    // Sessão de 2 dias atrás (fora de 5h, dentro de 7d)
    ctx.h.writeTranscript(
      S2,
      [
        G.user(0, 'Antigo 2d', t0 - 2 * 86_400_000),
        G.planner(1, t0 - 2 * 86_400_000 + 1_000, { model: 'gemini-4-old', inTok: 5000, cacheTok: 0, outTok: 400, content: 'ok' }),
      ],
      { mtime: t0 - 2 * 86_400_000 + 1_000 },
    );

    ctx.source.boot();
    expect(ctx.source.usageReads).toBe(2);

    const view1 = ctx.accounts.usageView('.gemini');
    expect(view1.status).toBe('ok');
    expect(view1.usage).toMatchObject({
      source: 'gemini',
      lastModel: 'gemini-4-carbon-medium',
      geminiFiveHour: { tokensIn: 2100, tokensOut: 210, sessions: 1, turns: 2 },
      geminiSevenDay: { tokensIn: 7100, tokensOut: 610, sessions: 2, turns: 3 },
    });

    // Avança 16s sem mudar arquivos: cache impede releitura
    ctx.advance(16_000);
    ctx.poll();
    expect(ctx.source.usageReads).toBe(2);

    // Atualiza S1: só o arquivo modificado é relido
    const s1Path = ctx.h.transcriptPath(S1);
    appendLines(s1Path, [
      G.user(5, 'Turno 3', ctx.now() - 100),
      G.planner(6, ctx.now(), { model: 'gemini-4-carbon-pro', inTok: 400, outTok: 80, content: 'ok3' }),
    ]);
    ctx.advance(16_000);
    ctx.poll();
    expect(ctx.source.usageReads).toBe(3);
    const view2 = ctx.accounts.usageView('.gemini');
    expect(view2.usage).toMatchObject({
      lastModel: 'gemini-4-carbon-pro',
      geminiFiveHour: { tokensIn: 2500, tokensOut: 290, sessions: 1, turns: 3 },
      geminiSevenDay: { tokensIn: 7500, tokensOut: 690, sessions: 2, turns: 4 },
    });
  });

  it('hooks do Gemini (camelCase): SessionStart, PreInvocation sem repetir prompt em invocationNum > 1, PreToolUse, PostToolUse e Stop', () => {
    const ctx = setupSource();
    ctx.source.boot();

    const ws = join(ctx.h.home, 'proj-hook');
    mkdirSync(ws, { recursive: true });

    expect(
      ctx.source.applyHookEvent('.gemini', {
        hookEventName: 'SessionStart',
        conversationId: SUB2,
        workspacePaths: [ws],
        modelName: 'gemini-4-carbon-medium',
      }),
    ).toBe(true);

    let agent = ctx.agents().find((a) => a.sessionId === SUB2)!;
    expect(agent).toMatchObject({ provider: 'gemini', status: 'idle', model: 'gemini-4-carbon-medium' });

    // PreInvocation #1: emite 'prompt'
    ctx.advance(1_000);
    ctx.source.applyHookEvent('.gemini', {
      hookEventName: 'PreInvocation',
      conversationId: SUB2,
      invocationNum: 1,
      lastUserInput: 'Corrija o build',
    });
    agent = ctx.agents().find((a) => a.sessionId === SUB2)!;
    expect(agent.status).toBe('working');
    expect(agent.title).toBe('Corrija o build');
    expect(agent.recent.filter((a) => a.kind === 'prompt')).toHaveLength(1);

    // PreInvocation #2 com o mesmo lastUserInput: NÃO repete 'prompt'
    ctx.advance(1_000);
    ctx.source.applyHookEvent('.gemini', {
      hookEventName: 'PreInvocation',
      conversationId: SUB2,
      invocationNum: 2,
      lastUserInput: 'Corrija o build',
    });
    agent = ctx.agents().find((a) => a.sessionId === SUB2)!;
    expect(agent.recent.filter((a) => a.kind === 'prompt')).toHaveLength(1);

    // PreToolUse
    ctx.advance(1_000);
    ctx.source.applyHookEvent('.gemini', {
      hookEventName: 'PreToolUse',
      conversationId: SUB2,
      toolCall: { id: 'tc1', name: 'run_command', args: { CommandLine: '"npm test"' } },
    });
    agent = ctx.agents().find((a) => a.sessionId === SUB2)!;
    expect(agent.activity).toMatchObject({ kind: 'test', tool: 'Bash', text: 'Rodando testes' });

    // PostToolUse com erro
    ctx.advance(1_000);
    ctx.source.applyHookEvent('.gemini', {
      hookEventName: 'PostToolUse',
      conversationId: SUB2,
      error: 'Falha no comando',
    });

    // Stop
    ctx.advance(1_000);
    ctx.source.applyHookEvent('.gemini', {
      hookEventName: 'Stop',
      conversationId: SUB2,
      terminationReason: 'done',
    });
    agent = ctx.agents().find((a) => a.sessionId === SUB2)!;
    expect(agent.status).toBe('idle');
  });
});
