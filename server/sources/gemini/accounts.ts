// Contas do Gemini / Antigravity: uma pasta GEMINI_HOME por conta (~/.gemini, ~/.gemini-trabalho...).
// Node puro e sem dependências do servidor: também pode ser importado por scripts no host.
//
// Descoberta: HABBLAUD_GEMINI_DIRS (lista separada por vírgula) substitui tudo; senão GEMINI_HOME e
// `$HOME/.gemini*` que tenham cara de pasta do Gemini (isGeminiHome). Letra da conta: G, M, N (sem colidir com
// Claude Code nem Codex). Cor: da paleta das contas, sem repetir as já usadas. Nome: "Gemini" (ou "Gemini X"
// com mais de uma conta). E-mail: lido somente de `google_accounts.json` (`active`).
//
// Privacidade: NUNCA lê `oauth_creds.json`, `config.json` nem `annotations`.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  ACCOUNT_COLORS,
  accountIds,
  expandHome,
  isCodexHome,
  parseAccountOverrides,
  type AccountOverride,
  type DetectedAccount,
} from '../../accounts/detect';

function splitList(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** Pasta padrão do Gemini: GEMINI_HOME ou $HOME/.gemini. */
export function defaultGeminiHome(env: NodeJS.ProcessEnv, home: string): string {
  const raw = env.GEMINI_HOME?.trim();
  return raw ? expandHome(raw, home) : join(home, '.gemini');
}

/**
 * A pasta é um GEMINI_HOME (Antigravity IDE, CLI ou app)? Fica de fora se for do Codex (isCodexHome)
 * ou do Claude Code (pasta `projects/` na raiz).
 */
export function isGeminiHome(p: string): boolean {
  if (isCodexHome(p) || isDir(join(p, 'projects'))) return false;
  return (
    isDir(join(p, 'antigravity')) ||
    isDir(join(p, 'antigravity-ide')) ||
    isDir(join(p, 'antigravity-cli')) ||
    isFile(join(p, 'google_accounts.json'))
  );
}

/**
 * Pastas do Gemini observadas. HABBLAUD_GEMINI_DIRS (lista separada por vírgula) substitui a detecção e vale
 * como veio (só precisa existir). Senão: GEMINI_HOME e `$HOME/.gemini*` que passem em isGeminiHome.
 * Ordem estável: a padrão primeiro, depois alfabética.
 */
export function discoverGeminiDirs(env: NodeJS.ProcessEnv = process.env, home: string = env.HOME || homedir()): string[] {
  const override = splitList(env.HABBLAUD_GEMINI_DIRS);
  if (override.length) return [...new Set(override.map((p) => expandHome(p, home)))].filter(isDir);
  const found: string[] = [];
  const main = defaultGeminiHome(env, home);
  if (isGeminiHome(main)) found.push(main);
  try {
    for (const ent of readdirSync(home, { withFileTypes: true })) {
      if (!ent.name.startsWith('.gemini')) continue;
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const p = join(home, ent.name);
      if (isGeminiHome(p)) found.push(p);
    }
  } catch {
    // $HOME ilegível (ex.: container sem home)
  }
  const dirs = [...new Set(found.map((p) => expandHome(p, home)))];
  dirs.sort((a, b) => (a === main ? 0 : 1) - (b === main ? 0 : 1) || a.localeCompare(b));
  return dirs;
}

/**
 * Lê apenas `google_accounts.json` (`active`) para identificar o e-mail da conta.
 * Nunca lê `oauth_creds.json`, `config.json` nem `annotations`.
 */
export function readGeminiEmail(dir: string): string | undefined {
  try {
    const raw = readFileSync(join(dir, 'google_accounts.json'), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const active = str((parsed as Record<string, unknown>).active);
    return active && active.includes('@') ? active : undefined;
  } catch {
    return undefined;
  }
}

/** Overrides das contas do Gemini em HABBLAUD_ACCOUNTS (vindos do host, no Docker). */
export function geminiOverrides(raw: string | undefined): AccountOverride[] {
  return parseAccountOverrides(raw).filter((o) => o.provider === 'gemini');
}

function matchOverride(overrides: AccountOverride[], id: string, dir: string, home: string): AccountOverride | undefined {
  const norm = (p: unknown) => (typeof p === 'string' && p.trim() ? expandHome(p, home) : undefined);
  return overrides.find((o) => norm(o.mountDir) === dir) ?? overrides.find((o) => norm(o.configDir) === dir) ?? overrides.find((o) => o.id === id);
}

/** Letras candidatas de uma conta Gemini: G, M, N, inicial do sufixo (".gemini-trabalho" -> T) e o alfabeto. */
function letterCandidates(dir: string): string[] {
  const suffix = /^\.?gemini[-_.]+([A-Za-z])/i.exec(basename(dir))?.[1]?.toUpperCase();
  const out = ['G', 'M', 'N'];
  if (suffix) out.push(suffix);
  for (let i = 0; i < 26; i++) out.push(String.fromCharCode(65 + i));
  return out;
}

export interface GeminiDetectOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Letras e cores já usadas por outras ferramentas (não se repetem). */
  taken?: { shorts?: Iterable<string>; colors?: Iterable<string> };
}

/**
 * Uma conta por pasta do Gemini, NA MESMA ORDEM de `dirs`.
 */
export function detectGeminiAccounts(dirs: string[], opts: GeminiDetectOptions = {}): DetectedAccount[] {
  const env = opts.env ?? process.env;
  const home = opts.home ?? (env.HOME || homedir());
  const overrides = geminiOverrides(env.HABBLAUD_ACCOUNTS);
  const ids = accountIds(dirs);
  const usedShorts = new Set([...(opts.taken?.shorts ?? [])].map((s) => s.toUpperCase()));
  const usedColors = new Set(opts.taken?.colors ?? []);

  const partial = dirs.map((dir, i) => {
    const ov = matchOverride(overrides, ids[i], resolve(dir), home);
    const ovShort = str(ov?.short)?.slice(0, 3);
    const short = ovShort && !usedShorts.has(ovShort.toUpperCase()) ? ovShort : undefined;
    return { dir, id: str(ov?.id) ?? ids[i], ov, short };
  });
  for (const p of partial) if (p.short) usedShorts.add(p.short.toUpperCase());

  return partial.map((p) => {
    const short = p.short ?? letterCandidates(p.dir).find((l) => !usedShorts.has(l)) ?? '?';
    usedShorts.add(short.toUpperCase());
    let color = str(p.ov?.color);
    if (!color) {
      color = ACCOUNT_COLORS.find((c) => !usedColors.has(c)) ?? ACCOUNT_COLORS[usedColors.size % ACCOUNT_COLORS.length];
      usedColors.add(color);
    }
    const acc: DetectedAccount = {
      id: p.id,
      provider: 'gemini',
      configDir: str(p.ov?.configDir) ?? p.dir,
      short,
      name: str(p.ov?.name) ?? (dirs.length > 1 ? `Gemini ${short}` : 'Gemini'),
      color,
    };
    const email = str(p.ov?.email) ?? readGeminiEmail(p.dir);
    if (email) acc.email = email;
    const plan = str(p.ov?.plan);
    if (plan) acc.plan = plan;
    return acc;
  });
}
