// Testes do hook do Gemini / Antigravity (mod/habblaud-gemini/hook.mjs), da rota HTTP
// (server/gemini/http.ts) e do instalador (scripts/gemini-install.ts). Tudo roda contra
// diretórios temporários e servidores HTTP locais sintéticos.
import { spawn, spawnSync } from 'node:child_process';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountsService } from '../accounts/service';
import { HttpError, sendJson } from '../http/app';
import { setQuiet } from '../log';
import { geminiAccountOf, handleGeminiEvent, parseGeminiEvent } from '../gemini/http';
import type { GeminiLive } from '../sources/gemini/live';
import {
  DEFAULT_PORT,
  discoverGeminiDirs,
  doubleQuote,
  EVENTS,
  HABBLAUD_KEY,
  habblaudGroup,
  HOOK_SCRIPT,
  hookCommand,
  installState,
  parseArgs,
  planInstall,
  planUninstall,
  run as runInstall,
  scriptPathOf,
  type RunOptions,
} from '../../scripts/gemini-install';
import { posixShell, tempDir } from './fixtures';

setQuiet(true);

const HOOK = resolve(__dirname, '../../mod/habblaud-gemini/hook.mjs');

interface HookModule {
  readConfig(env?: NodeJS.ProcessEnv): { port: number; permissions: boolean; waitMs: number };
  geminiHomeOf(env: NodeJS.ProcessEnv, input?: unknown): string;
  accountOf(geminiHome: string): string;
  defaultOutput(hookEventName: unknown): Record<string, unknown>;
  trimInput(v: unknown, max?: number, depth?: number): unknown;
  eventBody(input: Record<string, unknown>, account: string, geminiHome: string): Record<string, unknown>;
  decisionOutput(result: unknown): unknown;
  run(env?: NodeJS.ProcessEnv, stdinText?: string): Promise<Record<string, unknown>>;
}

const hook = (await import(pathToFileURL(HOOK).href)) as HookModule;

class FakeGeminiLive implements GeminiLive {
  calls: Array<{ account: string | undefined; input: Record<string, unknown> }> = [];
  fail = false;
  applyHookEvent(account: string | undefined, input: Record<string, unknown>): boolean {
    if (this.fail) throw new Error('boom');
    this.calls.push({ account, input });
    return true;
  }
}

interface HookRun {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

function runHookProcess(stdin: string, home: string, env: NodeJS.ProcessEnv = {}): Promise<HookRun> {
  return new Promise((ok, fail) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [HOOK], {
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c));
    child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
    const kill = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.on('error', fail);
    child.on('close', (code) => {
      clearTimeout(kill);
      ok({ code, stdout, stderr, ms: Date.now() - t0 });
    });
    child.stdin.end(stdin);
  });
}

async function deadPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((ok) => s.close(() => ok()));
  return port;
}

async function startGeminiHttp(live?: GeminiLive): Promise<{
  port: number;
  base: string;
  accounts: AccountsService;
  close: () => Promise<void>;
}> {
  const tmp = tempDir();
  const accounts = new AccountsService({ dirs: [], home: tmp.dir, env: {}, onChange: () => {} });
  accounts.setProviderAccounts('gemini', [
    { dir: '/montada/a', detected: { id: '.gemini', configDir: '/Users/x/.gemini', short: 'G', name: 'Gemini G', color: '#000' } },
    { dir: '/montada/b', detected: { id: '.gemini', configDir: '/Volumes/y/.gemini', short: 'H', name: 'Gemini H', color: '#111' } },
  ]);
  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && u.pathname === '/api/gemini/events') {
      handleGeminiEvent(req, res, { live, entries: () => accounts.entriesOf('gemini') }).catch((err: unknown) => {
        if (err instanceof HttpError) sendJson(res, err.status, { error: err.message });
        else sendJson(res, 500, { error: 'erro interno' });
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    base: `http://127.0.0.1:${port}`,
    accounts,
    close: () =>
      new Promise<void>((ok) => {
        server.closeAllConnections();
        server.close(() => {
          tmp.cleanup();
          ok();
        });
      }),
  };
}

function geminiEvent(hookEventName: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    conversationId: 'ec33ebf9-0cba-4100-8142-c61503f6c587',
    workspacePaths: ['/p/loja'],
    transcriptPath: '/p/loja/.gemini/antigravity/transcript.jsonl',
    artifactDirectoryPath: '/p/loja/.gemini/antigravity/brain/ec33',
    modelName: 'gemini-2.5-pro',
    lastUserInput: 'Fix the test',
    hookEventName,
    cwd: '/p/loja',
    ...over,
  };
}

describe('mod/habblaud-gemini/hook.mjs (funções & processo)', () => {
  let tmp: ReturnType<typeof tempDir>;
  let home: string;
  let geminiHome: string;
  let srv: Awaited<ReturnType<typeof startGeminiHttp>> | undefined;
  let live: FakeGeminiLive;

  beforeEach(() => {
    tmp = tempDir();
    home = join(tmp.dir, 'home');
    geminiHome = join(home, '.gemini-work');
    mkdirSync(geminiHome, { recursive: true });
    live = new FakeGeminiLive();
  });

  afterEach(async () => {
    await srv?.close();
    srv = undefined;
    tmp.cleanup();
  });

  const writeConfig = (cfg: Record<string, unknown>) => {
    mkdirSync(join(home, '.habblaud'), { recursive: true });
    writeFileSync(join(home, '.habblaud', 'gemini-hook.json'), JSON.stringify(cfg));
  };

  it('contrato obrigatório do stdout para cada evento e entrega via POST /api/gemini/events', async () => {
    srv = await startGeminiHttp(live);
    writeConfig({ port: srv.port });

    const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ['SessionStart', {}, {}],
      ['PreInvocation', { invocationNum: 1, initialNumSteps: 0 }, {}],
      ['PreToolUse', { toolCall: { id: 'toolu_01', name: 'run_command', args: { CommandLine: 'npm test' } }, stepIdx: 4 }, { decision: 'allow' }],
      ['PostToolUse', { toolCall: { id: 'toolu_01', name: 'run_command', args: { CommandLine: 'npm test' } }, stepIdx: 5 }, {}],
      ['PostInvocation', { invocationNum: 1, initialNumSteps: 5 }, {}],
      ['Stop', { executionNum: 1, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: false }, { decision: 'allow' }],
    ];

    for (const [ev, extra, expectedStdout] of cases) {
      const payload = geminiEvent(ev, {
        transcriptPath: join(geminiHome, 'antigravity', 'brain', 'abc', 'transcript.jsonl'),
        ...extra,
      });
      const sh = process.platform === 'win32' ? undefined : posixShell();
    if (process.platform !== 'win32' && !sh) return;
    const r = await runHookProcess(JSON.stringify(payload), home);
      expect(r.code, ev).toBe(0);
      expect(JSON.parse(r.stdout), ev).toEqual(expectedStdout);
    }

    expect(live.calls.map((c) => c.input.hookEventName)).toEqual([
      'SessionStart',
      'PreInvocation',
      'PreToolUse',
      'PostToolUse',
      'PostInvocation',
      'Stop',
    ]);
    expect(live.calls.every((c) => c.account === '.gemini-work')).toBe(true);
  });

  it('resiliência a stdin inválido: sempre sai 0 e imprime JSON válido ({})', async () => {
    srv = await startGeminiHttp(live);
    writeConfig({ port: srv.port });
    for (const stdin of ['', 'não é json', '[]', '{}', JSON.stringify({ conversationId: '1' })]) {
      const sh = process.platform === 'win32' ? undefined : posixShell();
    if (process.platform !== 'win32' && !sh) return;
    const r = await runHookProcess(stdin, home);
      expect(r.code, stdin).toBe(0);
      expect(JSON.parse(r.stdout), stdin).toEqual({});
    }
    expect(live.calls).toHaveLength(0);
  });

  it('resiliência com Habblaud fora do ar: sai rápido com 0 e mantém contrato de stdout', async () => {
    const port = await deadPort();
    writeConfig({ port });
    const pre = await runHookProcess(JSON.stringify(geminiEvent('PreToolUse')), home);
    expect(pre.code).toBe(0);
    expect(JSON.parse(pre.stdout)).toEqual({ decision: 'allow' });
    expect(pre.ms).toBeLessThan(3_000);

    const stop = await runHookProcess(JSON.stringify(geminiEvent('Stop')), home);
    expect(stop.code).toBe(0);
    expect(JSON.parse(stop.stdout)).toEqual({ decision: 'allow' });

    const post = await runHookProcess(JSON.stringify(geminiEvent('PostToolUse')), home);
    expect(post.code).toBe(0);
    expect(JSON.parse(post.stdout)).toEqual({});
  });

  it('geminiHomeOf e accountOf em caminhos Windows e Unix (antigravity, antigravity-ide, antigravity-cli)', () => {
    expect(hook.geminiHomeOf({ HOME: '/u', GEMINI_HOME: '~/.gemini-custom/' }, {})).toBe(resolve('/u/.gemini-custom'));
    expect(
      hook.geminiHomeOf({ HOME: '/u' }, { transcriptPath: '/home/carlo/.gemini-ide/antigravity-ide/brain/123/transcript.jsonl' }),
    ).toBe(resolve('/home/carlo/.gemini-ide'));
    expect(
      hook.geminiHomeOf({ HOME: '/u' }, { artifactDirectoryPath: '/home/carlo/.gemini-cli/antigravity-cli/artifacts' }),
    ).toBe(resolve('/home/carlo/.gemini-cli'));

    const winHome = hook.geminiHomeOf(
      { HOME: '/u' },
      { transcriptPath: 'C:\\Users\\carlo\\.gemini-win\\antigravity\\brain\\123\\transcript.jsonl' },
    );
    expect(winHome.replace(/\\/g, '/').endsWith('Users/carlo/.gemini-win')).toBe(true);
    expect(hook.accountOf('C:\\Users\\carlo\\.gemini-win')).toBe('.gemini-win');
    expect(hook.accountOf('/home/carlo/.gemini')).toBe('.gemini');
    expect(hook.geminiHomeOf({ HOME: '/u' }, { transcriptPath: 'relativo/antigravity/transcript.jsonl' })).toBe(join('/u', '.gemini'));
  });

  it('readConfig, defaultOutput, trimInput e eventBody (limites MAX_STRING=4000 e MAX_BODY=200000)', () => {
    expect(hook.readConfig({ HOME: home })).toEqual({ port: 4747, permissions: false, waitMs: 25_000 });
    expect(hook.readConfig({ HOME: home, HABBLAUD_PORT: '4851' })).toEqual({ port: 4851, permissions: false, waitMs: 25_000 });
    writeConfig({ port: 4999, permissions: true, permissionTimeoutS: 60 });
    expect(hook.readConfig({ HOME: home, HABBLAUD_PORT: '4851' })).toEqual({ port: 4999, permissions: true, waitMs: 60_000 });

    expect(hook.defaultOutput('PreToolUse')).toEqual({ decision: 'allow' });
    expect(hook.defaultOutput('Stop')).toEqual({ decision: 'allow' });
    expect(hook.defaultOutput('SessionStart')).toEqual({});
    expect(hook.defaultOutput('PreInvocation')).toEqual({});
    expect(hook.defaultOutput('PostToolUse')).toEqual({});
    expect(hook.defaultOutput('PostInvocation')).toEqual({});

    const trimmed = hook.trimInput({ text: 'a'.repeat(10_000) }) as { text: string };
    expect(trimmed.text.length).toBe(4_000);

    const huge = geminiEvent('PostToolUse', {
      toolCall: { id: 't1', name: 'run_command', args: { out: 'z'.repeat(600_000) } },
    });
    const body = hook.eventBody(huge, '.gemini', '/u/.gemini') as { event: { toolCall: { args: { out: string } } } };
    expect(body.event.toolCall.args.out.length).toBe(4_000);
    expect(JSON.stringify(body).length).toBeLessThanOrEqual(200_000);

    expect(hook.decisionOutput({ status: 'decided', behavior: 'allow' })).toEqual({ decision: 'allow' });
    expect(hook.decisionOutput({ status: 'decided', behavior: 'deny', message: 'bloqueado' })).toEqual({
      decision: 'deny',
      reason: 'Recusado pelo usuário no Habblaud: bloqueado',
    });
    expect(hook.decisionOutput({ status: 'released', reason: 'terminal' })).toEqual({ decision: 'ask' });
  });
});

describe('server/gemini/http.ts', () => {
  let srv: Awaited<ReturnType<typeof startGeminiHttp>> | undefined;
  let live: FakeGeminiLive;

  beforeEach(() => {
    live = new FakeGeminiLive();
  });

  afterEach(async () => {
    await srv?.close();
    srv = undefined;
  });

  it('parseGeminiEvent e geminiAccountOf', () => {
    const ev = geminiEvent('PreToolUse');
    expect(parseGeminiEvent({ account: ' .gemini ', geminiHome: '/u/.gemini', event: ev })).toEqual({
      account: '.gemini',
      geminiHome: '/u/.gemini',
      event: ev,
    });
    expect(() => parseGeminiEvent(null)).toThrow(HttpError);
    expect(() => parseGeminiEvent({ event: {} })).toThrow(HttpError);
    expect(() => parseGeminiEvent({ event: { hookEventName: 123 } })).toThrow(HttpError);

    expect(geminiAccountOf([], '.gemini', 'relativo/.gemini')).toBe('.gemini');
    expect(
      geminiAccountOf(
        [
          {
            id: '.gemini~2',
            provider: 'gemini' as never,
            dir: '/montada/b',
            detected: { id: '.gemini', configDir: '/Volumes/y/.gemini', short: 'H', name: 'H', color: '#111' },
          },
        ],
        '.gemini',
        '/Volumes/y/.gemini',
      ),
    ).toBe('.gemini~2');
  });

  it('handleGeminiEvent repassa para live.applyHookEvent e responde 200 {ok}', async () => {
    srv = await startGeminiHttp(live);
    const ev = geminiEvent('Stop');

    const res1 = await fetch(`${srv.base}/api/gemini/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: '.gemini', geminiHome: '/Volumes/y/.gemini', event: ev }),
    });
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ ok: true });
    expect(live.calls).toEqual([{ account: '.gemini~2', input: ev }]);

    live.fail = true;
    const res2 = await fetch(`${srv.base}/api/gemini/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: ev }),
    });
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ ok: false });

    const res400 = await fetch(`${srv.base}/api/gemini/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: {} }),
    });
    expect(res400.status).toBe(400);
  });

  it('handleGeminiEvent sem live responde 200 {ok: false}', async () => {
    srv = await startGeminiHttp(undefined);
    const res = await fetch(`${srv.base}/api/gemini/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: geminiEvent('SessionStart') }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false });
  });
});

describe('scripts/gemini-install.ts', () => {
  let tmp: ReturnType<typeof tempDir>;
  let home: string;
  let geminiDir: string;
  let out: string[];

  const OTHER_HOOKS = {
    'lint-checker': {
      PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: './lint.sh', timeout: 10 }] }],
    },
    reminder: {
      PreInvocation: [{ type: 'command', command: './reminder.sh' }],
    },
  };

  beforeEach(() => {
    tmp = tempDir();
    home = join(tmp.dir, 'home');
    geminiDir = join(home, '.gemini');
    out = [];
    mkdirSync(join(geminiDir, 'config'), { recursive: true });
    writeFileSync(join(geminiDir, 'config', 'hooks.json'), `${JSON.stringify(OTHER_HOOKS, null, 2)}\n`);
  });

  afterEach(() => tmp.cleanup());

  const exec = (command: RunOptions['command'], extra: Partial<RunOptions> = {}, env: NodeJS.ProcessEnv = {}, health?: object) =>
    runInstall(
      { command, dryRun: false, port: DEFAULT_PORT, ...extra },
      {
        env: { HOME: home, ...env },
        home,
        now: new Date(2026, 11, 1, 16, 0, 0),
        hookPath: HOOK_SCRIPT,
        out: (l) => out.push(l),
        health: async () => health,
      },
    );

  it('doubleQuote e hookCommand usam aspas duplas compatíveis com Windows cmd /c e Unix sh -c', () => {
    expect(doubleQuote('C:\\Program Files\\nodejs\\node.exe')).toBe('"C:\\Program Files\\nodejs\\node.exe"');
    const winCmd = hookCommand('C:\\Users\\carlo\\Tools\\habblaud\\mod\\habblaud-gemini\\hook.mjs');
    expect(winCmd).toBe('node "C:\\Users\\carlo\\Tools\\habblaud\\mod\\habblaud-gemini\\hook.mjs"');
    expect(winCmd).not.toContain("'");

    const winWithNode = hookCommand(
      'C:\\Users\\carlo\\Tools\\habblaud\\mod\\habblaud-gemini\\hook.mjs',
      'C:\\Program Files\\nodejs\\node.exe',
    );
    expect(winWithNode).toBe(
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\carlo\\Tools\\habblaud\\mod\\habblaud-gemini\\hook.mjs"',
    );
    expect(winWithNode).not.toContain("'");
    expect(scriptPathOf(winWithNode)).toBe('C:\\Users\\carlo\\Tools\\habblaud\\mod\\habblaud-gemini\\hook.mjs');
    expect(scriptPathOf('node "/repo/mod/habblaud-gemini/hook.mjs"')).toBe('/repo/mod/habblaud-gemini/hook.mjs');
  });

  it('planInstall, idempotência e planUninstall preservam outros grupos em hooks.json', () => {
    const cmd = hookCommand('/repo/mod/habblaud-gemini/hook.mjs');
    const p = planInstall(OTHER_HOOKS, cmd);
    expect(p.action).toBe('install');
    if (p.action !== 'install') return;

    expect(p.file['lint-checker']).toEqual(OTHER_HOOKS['lint-checker']);
    expect(p.file.reminder).toEqual(OTHER_HOOKS.reminder);
    expect(p.file[HABBLAUD_KEY]).toEqual(habblaudGroup(cmd));
    expect(Object.keys((p.file[HABBLAUD_KEY] as Record<string, unknown>))).toEqual([...EVENTS]);

    expect(planInstall(p.file, cmd)).toEqual({ action: 'none', message: 'já instalado' });
    expect(installState(p.file, cmd)).toEqual({ status: 'installed', paths: ['/repo/mod/habblaud-gemini/hook.mjs'] });

    const u = planUninstall(p.file);
    expect(u).toEqual({ action: 'uninstall', file: OTHER_HOOKS, message: 'hooks do Habblaud removidos' });
    expect(planUninstall(OTHER_HOOKS)).toEqual({ action: 'none', message: 'não estava instalado' });
  });

  it('parseArgs', () => {
    expect(parseArgs(['install'], {})).toEqual({ command: 'install', dryRun: false, port: 4747 });
    expect(parseArgs(['status', '--port', '4851', '--dir', '/tmp/g', '--dry-run'], {})).toEqual({
      command: 'status',
      dryRun: true,
      port: 4851,
      dir: '/tmp/g',
    });
    expect(parseArgs(['--help'], {})).toBe('help');
    expect(() => parseArgs([], {})).toThrow();
    expect(() => parseArgs(['install', '--port', '99999'], {})).toThrow(/--port/);
  });

  it('install cria config/hooks.json (e backup), grava gemini-hook.json, é idempotente e uninstall restaura', async () => {
    expect(await exec('install', { port: 4851 })).toBe(0);
    const installed = JSON.parse(readFileSync(join(geminiDir, 'config', 'hooks.json'), 'utf8'));
    expect(installed['lint-checker']).toEqual(OTHER_HOOKS['lint-checker']);
    expect(installed.reminder).toEqual(OTHER_HOOKS.reminder);
    expect(installed[HABBLAUD_KEY]).toEqual(habblaudGroup(hookCommand(HOOK_SCRIPT)));
    expect(JSON.parse(readFileSync(join(geminiDir, 'config', 'hooks.json.habblaud-backup-20261201-160000'), 'utf8'))).toEqual(
      OTHER_HOOKS,
    );
    expect(JSON.parse(readFileSync(join(home, '.habblaud', 'gemini-hook.json'), 'utf8'))).toEqual({ port: 4851 });

    // Reinstalação idempotente: não cria segundo backup.
    out = [];
    expect(await exec('install', { port: 4851 })).toBe(0);
    expect(out.join('\n')).toContain('já instalado');
    expect(readdirSync(join(geminiDir, 'config')).filter((f) => f.includes('backup'))).toHaveLength(1);

    // Status online e offline.
    out = [];
    await exec('status', {}, {}, { ok: true, geminiEvents: true });
    expect(out.join('\n')).toContain('instalado');
    expect(out.join('\n')).toContain('recebendo os eventos do Gemini');

    out = [];
    await exec('status');
    expect(out.join('\n')).toContain('fora do ar');

    // Uninstall preserva outros grupos.
    out = [];
    expect(await exec('uninstall')).toBe(0);
    expect(JSON.parse(readFileSync(join(geminiDir, 'config', 'hooks.json'), 'utf8'))).toEqual(OTHER_HOOKS);
  });

  it('cria <geminiDir>/config quando <geminiDir> existe mas config/ ainda não existe; --dir e --dry-run', async () => {
    const customDir = join(tmp.dir, 'custom-gemini');
    mkdirSync(customDir, { recursive: true });

    expect(await exec('install', { dryRun: true, dir: customDir })).toBe(0);
    expect(existsSync(join(customDir, 'config', 'hooks.json'))).toBe(false);
    expect(out.join('\n')).toContain('simulação');

    out = [];
    expect(await exec('install', { dir: customDir })).toBe(0);
    expect(existsSync(join(customDir, 'config', 'hooks.json'))).toBe(true);
    expect(discoverGeminiDirs({ HABBLAUD_GEMINI_DIRS: `${customDir}, /nao/existe` }, home)).toEqual([customDir]);
  });

  it('executa o comando instalado via shell real (cmd /c no Windows ou sh -c no Unix) sem quebrar', async () => {
    await exec('install', { port: 1 });
    const installed = JSON.parse(readFileSync(join(geminiDir, 'config', 'hooks.json'), 'utf8'));
    const command: string = installed.habblaud.PreToolUse[0].hooks[0].command;

    const sh = process.platform === 'win32' ? undefined : posixShell();
    if (process.platform !== 'win32' && !sh) return;
    const r =
      process.platform === 'win32'
        ? spawnSync(command, [], {
            shell: true,
            input: JSON.stringify(geminiEvent('PreToolUse')),
            encoding: 'utf8',
            env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home },
            timeout: 10_000,
          })
        : spawnSync(sh!, ['-c', command], {
            input: JSON.stringify(geminiEvent('PreToolUse')),
            encoding: 'utf8',
            env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home },
            timeout: 10_000,
          });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ decision: 'allow' });
  });
});
