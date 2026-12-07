// Instala (ou remove) os hooks do Habblaud no Google Gemini / Antigravity. Roda no HOST, com tsx:
//
//   npm run gemini:install     # acrescenta a chave "habblaud" em <GEMINI_HOME>/config/hooks.json (backup antes)
//   npm run gemini:uninstall   # remove só a chave "habblaud" (outros grupos de hooks ficam intactos)
//   npm run gemini:status      # mostra, por pasta, se está instalado e se o Habblaud está respondendo
//   (opções: --dry-run, --port <n>, --dir <caminho>, -h/--help)
//
// Formato do Antigravity (docs/hooks.md): chaves de topo são nomes de grupos de hooks; o Habblaud gerencia apenas
// a chave "habblaud". No Windows os hooks executam via `cmd /c`, portanto todos os caminhos usam aspas duplas ("...").
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readSettings, tildify, writeSettings, type Settings } from './statusline-install';
import { tr } from '../shared/i18n';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const HOOK_SCRIPT = join(ROOT, 'mod', 'habblaud-gemini', 'hook.mjs');
export const HABBLAUD_KEY = 'habblaud';
const HOOK_MARK = /habblaud-gemini[\\/]+hook\.mjs/;
export const DEFAULT_PORT = 4747;
export const OBSERVE_TIMEOUT_S = 5;
export const CONFIG_NAME = 'gemini-hook.json';
export const MIN_NODE_MAJOR = 22;

export const FLAT_EVENTS = ['SessionStart', 'PreInvocation', 'Stop'] as const;
export const MATCHER_EVENTS = ['PreToolUse', 'PostToolUse'] as const;
export const EVENTS = ['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop'] as const;

const USAGE = tr(
  'Uso: npm run gemini:<install|uninstall|status> [-- opções]\n\n  install     acrescenta a entrada "habblaud" em <GEMINI_HOME>/config/hooks.json (faz backup antes)\n  uninstall   remove a entrada "habblaud" (os outros hooks ficam intactos)\n  status      mostra se os hooks estão instalados e se o Habblaud está respondendo\n\nOpções:\n  --dry-run        mostra o que mudaria, sem gravar nada\n  --port <n>       porta do Habblaud (padrão: HABBLAUD_PORT ou {0})\n  --dir <caminho>  pasta do Gemini / Antigravity (padrão: HABBLAUD_GEMINI_DIRS, GEMINI_HOME ou ~/.gemini)\n  -h, --help       mostra esta ajuda',
  [DEFAULT_PORT],
);

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function splitList(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Expande `~`, `$HOME` e `${HOME}` e devolve caminho absoluto sem barra final. */
export function expandHome(p: string, home: string): string {
  const abs = resolve(p.trim().replace(/^~(?=[\\/]|$)/, home).replace(/\$\{HOME\}|\$HOME\b/g, home));
  return abs.length > 1 ? abs.replace(/[\\/]+$/, '') : abs;
}

/**
 * Aspas duplas compatíveis com `cmd /c` (Windows) e `sh -c` (Unix).
 * Nunca usa aspas simples porque o `cmd.exe` não as trata como delimitadores.
 */
export function doubleQuote(p: string): string {
  return `"${p.replace(/"/g, '\\"')}"`;
}

/** Comando do hook: `node "<hook>"` ou `"<node>" "<hook>"`, sempre com aspas duplas. */
export function hookCommand(scriptPath: string, nodeBin?: string): string {
  return `${nodeBin ? doubleQuote(nodeBin) : 'node'} ${doubleQuote(scriptPath)}`;
}

/** Major de uma versão (`v22.12.0` -> 22). */
export function nodeMajor(version: string | undefined): number | undefined {
  const m = /^v?(\d+)\./.exec(version?.trim() ?? '');
  return m ? Number(m[1]) : undefined;
}

/** Escolhe o binário do Node 22+: usa `node` se o shell já tiver 22+, senão o primeiro candidato 22+. */
export function chooseNode(
  probe: (bin: string | undefined) => string | undefined,
  candidates: readonly string[],
): { bin?: string; login?: string; chosen?: string } {
  const login = probe(undefined);
  if ((nodeMajor(login) ?? 0) >= MIN_NODE_MAJOR) return { login };
  for (const bin of candidates) {
    const v = probe(bin);
    if ((nodeMajor(v) ?? 0) >= MIN_NODE_MAJOR) return { bin, login, chosen: v };
  }
  return { login };
}

/** Extrai o caminho do script de um comando instalado. */
export function scriptPathOf(command: string): string | undefined {
  const m = /("[^"]*habblaud-gemini[\\/]+hook\.mjs"|'(?:[^']|'\\'')*habblaud-gemini[\\/]+hook\.mjs'|\S*habblaud-gemini[\\/]+hook\.mjs)/.exec(command);
  if (!m) return undefined;
  const q = m[1];
  if (q.startsWith('"')) return q.slice(1, -1);
  if (q.startsWith("'")) return q.slice(1, -1).replace(/'\\''/g, "'");
  return q;
}

export function isOurHandler(h: unknown): boolean {
  const r = rec(h);
  return !!r && typeof r.command === 'string' && HOOK_MARK.test(r.command);
}

/** JSON canônico com chaves ordenadas para comparação estável. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const r = rec(v);
  if (!r) return JSON.stringify(v) ?? 'null';
  return `{${Object.keys(r)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(r[k])}`)
    .join(',')}}`;
}

/** Grupo "habblaud" no formato nativo do Antigravity hooks.json. */
export function habblaudGroup(command: string): Rec {
  const flatHandler = (): Rec => ({ type: 'command', command, timeout: OBSERVE_TIMEOUT_S });
  const matcherGroup = (): Rec => ({ matcher: '*', hooks: [flatHandler()] });
  return {
    SessionStart: [flatHandler()],
    PreInvocation: [flatHandler()],
    PreToolUse: [matcherGroup()],
    PostToolUse: [matcherGroup()],
    Stop: [flatHandler()],
  };
}

export type PlanAction =
  | { action: 'install'; file: Settings; message: string }
  | { action: 'uninstall'; file: Settings; message: string }
  | { action: 'none'; message: string }
  | { action: 'skip'; message: string };

/** Plano de instalação para `<geminiDir>/config/hooks.json` (preserva todas as outras chaves de topo). */
export function planInstall(file: Settings, command: string): PlanAction {
  const expected = habblaudGroup(command);
  const current = file[HABBLAUD_KEY];
  if (current !== undefined) {
    if (!rec(current)) {
      return { action: 'skip', message: tr('chave "{0}" em formato desconhecido; nada foi alterado', [HABBLAUD_KEY]) };
    }
    if (canonical(current) === canonical(expected)) {
      return { action: 'none', message: tr('já instalado') };
    }
    return {
      action: 'install',
      file: { ...file, [HABBLAUD_KEY]: expected },
      message: tr('atualizado'),
    };
  }
  return {
    action: 'install',
    file: { ...file, [HABBLAUD_KEY]: expected },
    message: tr('instalado'),
  };
}

/** Plano de remoção: tira só a chave "habblaud", mantendo todos os outros grupos intactos. */
export function planUninstall(file: Settings): PlanAction {
  if (!(HABBLAUD_KEY in file) || file[HABBLAUD_KEY] === undefined) {
    return { action: 'none', message: tr('não estava instalado') };
  }
  const next: Settings = { ...file };
  delete next[HABBLAUD_KEY];
  return { action: 'uninstall', file: next, message: tr('hooks do Habblaud removidos') };
}

export interface InstallState {
  status: 'installed' | 'outdated' | 'missing';
  paths: string[];
}

function extractPaths(group: Rec): string[] {
  const paths: string[] = [];
  const pushHandler = (h: unknown) => {
    const r = rec(h);
    if (!r || typeof r.command !== 'string') return;
    const p = scriptPathOf(r.command);
    if (p && !paths.includes(p)) paths.push(p);
  };
  for (const val of Object.values(group)) {
    if (!Array.isArray(val)) continue;
    for (const item of val) {
      const r = rec(item);
      if (!r) continue;
      if (Array.isArray(r.hooks)) {
        for (const h of r.hooks) pushHandler(h);
      } else {
        pushHandler(r);
      }
    }
  }
  return paths;
}

/** Estado atual da entrada "habblaud" num hooks.json (para o status). */
export function installState(file: Settings, command: string): InstallState {
  const group = rec(file[HABBLAUD_KEY]);
  if (!group) return { status: 'missing', paths: [] };
  const paths = extractPaths(group);
  const status = canonical(group) === canonical(habblaudGroup(command)) ? 'installed' : 'outdated';
  return { status, paths };
}

/**
 * Descobre as pastas do Gemini / Antigravity:
 * `--dir`, ou `HABBLAUD_GEMINI_DIRS`, ou `GEMINI_HOME`, ou `~/.gemini` (e `~/.gemini*` do Antigravity).
 */
export function discoverGeminiDirs(
  env: NodeJS.ProcessEnv = process.env,
  home: string = env.HOME || env.USERPROFILE || homedir(),
  explicitDir?: string,
): string[] {
  if (explicitDir) {
    const abs = expandHome(explicitDir, home);
    return isDir(abs) ? [abs] : [];
  }
  const override = splitList(env.HABBLAUD_GEMINI_DIRS);
  if (override.length) {
    return [...new Set(override.map((p) => expandHome(p, home)))].filter(isDir);
  }
  const fromEnv = env.GEMINI_HOME?.trim();
  if (fromEnv) {
    const abs = expandHome(fromEnv, home);
    return isDir(abs) ? [abs] : [];
  }
  const found: string[] = [];
  const main = join(home, '.gemini');
  if (isDir(main)) found.push(main);
  try {
    for (const ent of readdirSync(home, { withFileTypes: true })) {
      if (!ent.name.startsWith('.gemini')) continue;
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const p = join(home, ent.name);
      if (p === main) continue;
      if (
        isDir(join(p, 'antigravity')) ||
        isDir(join(p, 'antigravity-ide')) ||
        isDir(join(p, 'antigravity-cli')) ||
        isDir(join(p, 'config'))
      ) {
        found.push(p);
      }
    }
  } catch {
    // $HOME ilegível
  }
  return [...new Set(found.map((p) => expandHome(p, home)))];
}

// ---------------------------------------------------------------------------------------------
// Efeitos (arquivos e /api/health)
// ---------------------------------------------------------------------------------------------

export interface HookConfig {
  port: number;
  permissions?: boolean;
  permissionTimeoutS?: number;
}

export interface RunOptions {
  command: 'install' | 'uninstall' | 'status';
  dryRun: boolean;
  port: number;
  dir?: string;
  node?: string;
}

export interface Health {
  ok?: boolean;
  geminiEvents?: boolean;
  permissions?: boolean;
}

export interface RunContext {
  env: NodeJS.ProcessEnv;
  home: string;
  now: Date;
  hookPath: string;
  out: (line: string) => void;
  health?: (port: number) => Promise<Health | undefined>;
  nodeProbe?: (bin: string | undefined) => string | undefined;
  nodeCandidates?: readonly string[];
}

class FatalError extends Error {}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): RunOptions | 'help' {
  let command: RunOptions['command'] | undefined;
  let dryRun = false;
  let dir: string | undefined;
  let node: string | undefined;
  const envPort = Number.parseInt(env.HABBLAUD_PORT ?? '', 10);
  let port = Number.isInteger(envPort) && envPort > 0 && envPort < 65_536 ? envPort : DEFAULT_PORT;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') return 'help';
    if (a === '--dry-run') dryRun = true;
    else if (a === '--port') {
      port = Number(argv[++i]);
      if (!Number.isInteger(port) || port <= 0 || port >= 65_536) {
        throw new FatalError(tr('--port precisa de um número entre 1 e 65535.'));
      }
    } else if (a === '--dir') {
      dir = argv[++i];
      if (!dir) throw new FatalError(tr('--dir precisa do caminho da pasta do Gemini.'));
    } else if (a === '--node') {
      node = argv[++i];
      if (!node || !isAbsolute(node)) {
        throw new FatalError(tr('--node precisa do caminho absoluto de um Node 22+.'));
      }
    } else if ((a === 'install' || a === 'uninstall' || a === 'status') && !command) {
      command = a;
    } else {
      throw new FatalError(tr('opção desconhecida: {0}\n\n{1}', [a, USAGE]));
    }
  }
  if (!command) throw new FatalError(tr('diga o que fazer: install, uninstall ou status.\n\n{0}', [USAGE]));
  return { command, dryRun, port, ...(dir ? { dir } : {}), ...(node ? { node } : {}) };
}

export function configPath(home: string): string {
  return join(home, '.habblaud', CONFIG_NAME);
}

export function readHookConfig(home: string): Partial<HookConfig> | undefined {
  try {
    const j = rec(JSON.parse(readFileSync(configPath(home), 'utf8')));
    if (!j) return undefined;
    const out: Partial<HookConfig> = {};
    if (typeof j.port === 'number') out.port = j.port;
    if (typeof j.permissions === 'boolean') out.permissions = j.permissions;
    if (typeof j.permissionTimeoutS === 'number') out.permissionTimeoutS = j.permissionTimeoutS;
    return out;
  } catch {
    return undefined;
  }
}

function writeHookConfig(home: string, port: number): boolean {
  const cur = readHookConfig(home);
  if (cur?.port === port) return false;
  const next: HookConfig = { ...cur, port };
  mkdirSync(join(home, '.habblaud'), { recursive: true });
  writeFileSync(configPath(home), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o644 });
  return true;
}

async function fetchHealth(port: number): Promise<Health | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1_500) });
    if (!res.ok) return undefined;
    return (await res.json()) as Health;
  } catch {
    return undefined;
  }
}

/** Executa install, uninstall ou status para as pastas do Gemini encontradas. */
export async function run(opts: RunOptions, ctx: RunContext): Promise<number> {
  const { env, home, out } = ctx;
  const dirs = discoverGeminiDirs(env, home, opts.dir);
  if (!dirs.length) {
    out(
      opts.dir
        ? tr('Pasta do Gemini não encontrada: {0}.', [opts.dir])
        : tr('Nenhuma pasta do Gemini encontrada (~/.gemini ou GEMINI_HOME). Use --dir ou HABBLAUD_GEMINI_DIRS.'),
    );
    return 1;
  }

  let nodeBin = opts.node;
  if (!nodeBin && ctx.nodeProbe) {
    const pick = chooseNode(ctx.nodeProbe, ctx.nodeCandidates ?? []);
    nodeBin = pick.bin;
    const login = pick.login ? `Node ${pick.login}` : tr('nenhum Node');
    if (pick.bin) {
      out(tr('i O shell tem {0}; o hook precisa do {1}+ e vai usar {2} ({3}).', [login, MIN_NODE_MAJOR, tildify(pick.bin, home), pick.chosen]));
    } else if ((nodeMajor(pick.login) ?? 0) < MIN_NODE_MAJOR) {
      out(tr('! O shell tem {0} e não achei um Node {1}+: os hooks podem falhar.', [login, MIN_NODE_MAJOR]));
    }
  }

  const command = hookCommand(ctx.hookPath, nodeBin);
  let failures = 0;
  let changed = 0;

  for (const dir of dirs) {
    const file = join(dir, 'config', 'hooks.json');
    const label = `${basename(dir)} (${tildify(file, home)})`;
    const read = readSettings(file);
    if ('error' in read) {
      out(`✗ ${label}: ${read.error}`);
      failures++;
      continue;
    }
    if (opts.command === 'status') {
      const st = installState(read.settings, command);
      if (st.status === 'missing') {
        out(tr('• {0}: não instalado', [label]));
        continue;
      }
      for (const p of st.paths) {
        if (resolve(p) === resolve(ctx.hookPath)) continue;
        const gone = !existsSync(p) ? tr(' (esse arquivo não existe mais)') : '';
        out(tr('! {0}: os hooks apontam para {1}{2}; rode npm run gemini:install para atualizar', [label, p, gone]));
      }
      if (st.status === 'outdated') {
        out(tr('! {0}: diferente do esperado; rode npm run gemini:install para atualizar', [label]));
      } else {
        out(tr('• {0}: instalado ({1} eventos)', [label, EVENTS.length]));
      }
      continue;
    }

    const plan = opts.command === 'install' ? planInstall(read.settings, command) : planUninstall(read.settings);
    if (plan.action === 'none') {
      out(`= ${label}: ${plan.message}`);
      continue;
    }
    if (plan.action === 'skip') {
      out(`✗ ${label}: ${plan.message}`);
      failures++;
      continue;
    }
    if (opts.dryRun) {
      out(tr('~ {0}: {1} (simulação: nada gravado)', [label, plan.message]));
      out(`    ${HABBLAUD_KEY} → ${JSON.stringify(plan.file[HABBLAUD_KEY] ?? null)}`);
      continue;
    }
    try {
      mkdirSync(dirname(file), { recursive: true });
      const backup = writeSettings(file, plan.file, read.raw, ctx.now);
      out(`✓ ${label}: ${plan.message}${backup ? tr(' · backup em {0}', [tildify(backup, home)]) : ''}`);
      changed++;
    } catch (err) {
      out(tr('✗ {0}: não consegui gravar ({1})', [label, (err as Error).message]));
      failures++;
    }
  }

  const cfgFile = tildify(configPath(home), home);
  if (opts.command === 'install') {
    if (opts.dryRun) {
      out(tr('~ configuração do hook ({0}): porta {1} (simulação: nada gravado)', [cfgFile, opts.port]));
    } else {
      try {
        if (writeHookConfig(home, opts.port)) {
          out(tr('✓ configuração do hook gravada em {0} (porta {1})', [cfgFile, opts.port]));
        } else {
          out(tr('= configuração do hook ({0}): porta {1}', [cfgFile, opts.port]));
        }
      } catch (err) {
        out(tr('✗ não consegui gravar {0} ({1}): o hook usa a porta {2}', [cfgFile, (err as Error).message, DEFAULT_PORT]));
        failures++;
      }
    }
  }

  if (opts.command === 'status') {
    const cfg = readHookConfig(home);
    out(
      cfg?.port !== undefined
        ? tr('Configuração do hook ({0}): porta {1}.', [cfgFile, cfg.port])
        : tr('Configuração do hook ({0}): não existe (o hook usa HABBLAUD_PORT ou a porta {1}).', [cfgFile, DEFAULT_PORT]),
    );
    const port = cfg?.port ?? opts.port;
    const health = await (ctx.health ?? fetchHealth)(port);
    if (!health) {
      out(tr('Habblaud em http://127.0.0.1:{0}: fora do ar (com ele parado, os hooks seguem sem atrasar o Gemini).', [port]));
    } else {
      const events = health.geminiEvents ? tr('recebendo os eventos do Gemini') : tr('no ar');
      out(tr('Habblaud em http://127.0.0.1:{0}: {1}.', [port, events]));
    }
  }

  if (opts.command === 'install' && changed && !opts.dryRun) {
    out('');
    out(tr('Pronto. As sessões do Gemini / Antigravity aparecerão ao vivo no Habblaud.'));
    out(tr('Para desfazer: npm run gemini:uninstall'));
  }
  if (opts.command === 'uninstall' && changed && !opts.dryRun) {
    out(tr('A configuração em ~/.habblaud/gemini-hook.json foi mantida (só o hook a lê).'));
  }

  return failures ? 1 : 0;
}

function probeNode(bin: string | undefined): string | undefined {
  try {
    const opts = { encoding: 'utf8' as const, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'] };
    const out = bin
      ? execFileSync(bin, ['--version'], opts)
      : process.platform === 'win32'
        ? execFileSync('cmd.exe', ['/c', 'node --version'], opts)
        : execFileSync(process.env.SHELL || '/bin/sh', ['-lc', 'node --version'], opts);
    return out.trim().split('\n').pop();
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === 'help') {
    console.log(USAGE);
    return;
  }
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  process.exitCode = await run(parsed, {
    env: process.env,
    home,
    now: new Date(),
    hookPath: HOOK_SCRIPT,
    out: (l) => console.log(l),
    nodeProbe: probeNode,
    nodeCandidates: process.platform === 'win32' ? [process.execPath] : ['/opt/homebrew/bin/node', '/usr/local/bin/node', process.execPath],
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err: unknown) => {
    console.error(err instanceof FatalError ? tr('[gemini] Erro: {0}', [err.message]) : tr('[gemini] Erro inesperado: {0}', [String(err)]));
    process.exitCode = 1;
  });
}
