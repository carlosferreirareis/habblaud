#!/usr/bin/env node
// Hook do Habblaud para o Google Gemini / Antigravity (CLI, IDE e Antigravity 2.0):
// envia os eventos do ciclo de vida (SessionStart, PreInvocation, PreToolUse, PostToolUse,
// PostInvocation, Stop) para POST http://127.0.0.1:<porta>/api/gemini/events.
//
// Contrato obrigatório do Antigravity (stdout):
// - PreToolUse: {"decision":"allow"} (ou deny/ask se permissions estiver habilitado)
// - Stop: {"decision":"allow"} (qualquer valor diferente de "continue" permite parar)
// - SessionStart, PreInvocation, PostToolUse, PostInvocation: {}
//
// Regras: Node 22+ puro (`node:*`), zero dependências; nunca sai com código diferente de 0
// e nunca deixa o stdout vazio — mesmo com stdin inválido ou Habblaud fora do ar.
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DEFAULT_PORT = 4747;
export const DEFAULT_WAIT_S = 25;
export const MIN_WAIT_S = 5;
export const MAX_WAIT_S = 120;
export const CONFIG_FILE = 'gemini-hook.json';
export const OBSERVED = new Set([
  'SessionStart',
  'PreInvocation',
  'PreToolUse',
  'PostToolUse',
  'PostInvocation',
  'Stop',
]);

export const EVENT_TIMEOUT_MS = 1_200;
export const STOP_TIMEOUT_MS = 800;
const REGISTER_TIMEOUT_MS = 2_000;
const POLL_S = 25;
const STDIN_TIMEOUT_MS = 5_000;
const MAX_STDIN = 8 * 1024 * 1024;
export const MAX_STRING = 4_000;
export const MAX_BODY = 200_000;

const debug =
  process.env.HABBLAUD_HOOK_DEBUG === '1'
    ? (msg) => process.stderr.write(`[habblaud-gemini] ${msg}\n`)
    : () => {};

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const validPort = (p) => Number.isInteger(p) && p > 0 && p < 65_536;
const isWinAbs = (p) => /^[A-Za-z]:[\\/]/.test(p);

/** Caminho absoluto, com `~`/`$HOME` expandidos e sem barra final. */
function expandHome(p, home) {
  const expanded = p.trim().replace(/^~(?=[\\/]|$)/, home).replace(/\$\{HOME\}|\$HOME\b/g, home);
  if (isWinAbs(expanded) && !isAbsolute(expanded)) {
    return expanded.length > 3 ? expanded.replace(/[\\/]+$/, '') : expanded;
  }
  const abs = resolve(expanded);
  return abs.length > 1 ? abs.replace(/[\\/]+$/, '') : abs;
}

/**
 * Lê ~/.habblaud/gemini-hook.json ({ port, permissions, permissionTimeoutS }),
 * com fallback para HABBLAUD_PORT ou 4747. Arquivo ausente ou inválido = padrões.
 */
export function readConfig(env = process.env) {
  const home = env.HOME || env.USERPROFILE || homedir();
  let file;
  try {
    file = JSON.parse(readFileSync(join(home, '.habblaud', CONFIG_FILE), 'utf8'));
  } catch {
    file = undefined;
  }
  const f = isObject(file) ? file : {};
  const filePort = Number(f.port);
  const envPort = Number.parseInt(env.HABBLAUD_PORT ?? '', 10);
  const wait = Number(f.permissionTimeoutS);
  return {
    port: validPort(filePort) ? filePort : validPort(envPort) ? envPort : DEFAULT_PORT,
    permissions: f.permissions === true,
    waitMs: (Number.isFinite(wait) && wait > 0 ? Math.min(MAX_WAIT_S, Math.max(MIN_WAIT_S, wait)) : DEFAULT_WAIT_S) * 1_000,
  };
}

/**
 * Determina o geminiHome:
 * 1. env.GEMINI_HOME se definido;
 * 2. diretório pai acima de `antigravity`, `antigravity-ide` ou `antigravity-cli` em `transcriptPath` ou `artifactDirectoryPath`;
 * 3. `join(homedir, '.gemini')`.
 */
export function geminiHomeOf(env = process.env, input) {
  const home = env.HOME || env.USERPROFILE || homedir();
  const fromEnv = typeof env.GEMINI_HOME === 'string' ? env.GEMINI_HOME.trim() : '';
  if (fromEnv) return expandHome(fromEnv, home);

  const candidates = [input?.transcriptPath, input?.artifactDirectoryPath];
  const re = /^(.+)[\\/](?:antigravity|antigravity-ide|antigravity-cli)(?:[\\/]|$)/i;
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const m = re.exec(raw.trim());
    if (m && (isAbsolute(m[1]) || isWinAbs(m[1]))) return expandHome(m[1], home);
  }
  return join(home, '.gemini');
}

/** Id da conta = basename do geminiHome (ou '.gemini'). */
export function accountOf(geminiHome) {
  if (typeof geminiHome !== 'string' || !geminiHome.trim()) return '.gemini';
  const clean = geminiHome.trim().replace(/[\\/]+$/, '');
  const normalized = clean.includes('\\') ? clean.replace(/\\/g, '/') : clean;
  return basename(normalized) || '.gemini';
}

/** Saída JSON obrigatória no stdout do Antigravity para cada tipo de evento. */
export function defaultOutput(hookEventName) {
  if (hookEventName === 'PreToolUse' || hookEventName === 'Stop') return { decision: 'allow' };
  return {};
}

/** Corta textos longos recursivamente para caber no limite do servidor. */
export function trimInput(v, max = MAX_STRING, depth = 0) {
  if (typeof v === 'string') return v.length > max ? v.slice(0, max) : v;
  if (depth > 8 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => trimInput(x, max, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = trimInput(x, max, depth + 1);
  return out;
}

/** Ajusta os textos cortados para que o JSON completo não passe de MAX_BODY. */
function fitted(v, size) {
  let out = v;
  for (const max of [MAX_STRING, 1_000, 200]) {
    out = trimInput(v, max);
    if (size(out) <= MAX_BODY) break;
  }
  return out;
}

/** Corpo de POST /api/gemini/events: `{ account, geminiHome, event }`. */
export function eventBody(input, account, geminiHome) {
  const body = { account, geminiHome, event: input };
  body.event = fitted(input, (event) => JSON.stringify({ ...body, event }).length);
  return body;
}

/** Corpo de POST /api/permissions quando o modo de permissões no escritório está habilitado. */
export function permissionBody(input, account, geminiHome, timeoutMs) {
  const toolCall = isObject(input.toolCall) ? input.toolCall : {};
  const body = {
    provider: 'gemini',
    account,
    geminiHome,
    session_id: input.conversationId,
    tool_name: toolCall.name,
    tool_input: {},
    timeout_ms: timeoutMs,
  };
  if (typeof input.cwd === 'string') body.cwd = input.cwd;
  body.tool_input = fitted(
    isObject(toolCall.args) ? toolCall.args : {},
    (toolInput) => JSON.stringify({ ...body, tool_input: toolInput }).length,
  );
  return body;
}

/** Converte decisão de /api/permissions para o contrato PreToolUse do Antigravity. */
export function decisionOutput(result) {
  if (!result) return undefined;
  if (result.status === 'released' && result.reason === 'terminal') return { decision: 'ask' };
  if (result.status !== 'decided') return undefined;
  if (result.behavior === 'allow') return { decision: 'allow' };
  if (result.behavior === 'deny') {
    const reason = typeof result.message === 'string' && result.message.trim() ? result.message.trim().slice(0, 1_000) : '';
    return {
      decision: 'deny',
      reason: reason ? `Recusado pelo usuário no Habblaud: ${reason}` : 'Recusado pelo usuário no Habblaud.',
    };
  }
  return undefined;
}

function readStdin() {
  return new Promise((ok) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (text) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ok(text);
    };
    const timer = setTimeout(() => finish(undefined), STDIN_TIMEOUT_MS);
    process.stdin.on('data', (c) => {
      size += c.length;
      if (size > MAX_STDIN) return finish(undefined);
      chunks.push(c);
    });
    process.stdin.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => finish(undefined));
  });
}

/** Chamada HTTP ao Habblaud local; null = fora do ar, tempo esgotado ou resposta inválida. */
async function call(base, method, path, body, timeoutMs) {
  try {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, json };
  } catch (err) {
    debug(`${method} ${path}: ${err?.name ?? 'erro'} ${err?.message ?? ''}`);
    return null;
  }
}

/**
 * Envia o evento ao Habblaud e retorna o objeto JSON que deve ir para stdout.
 * Nunca lança exceção.
 */
export async function run(env = process.env, stdinText) {
  const startedAt = Date.now();
  let eventName;
  try {
    const raw = stdinText !== undefined ? stdinText : await readStdin();
    if (!raw || typeof raw !== 'string') return defaultOutput(undefined);
    let input;
    try {
      input = JSON.parse(raw);
    } catch {
      return defaultOutput(undefined);
    }
    if (!isObject(input) || typeof input.hookEventName !== 'string') return defaultOutput(undefined);
    eventName = input.hookEventName;
    if (!OBSERVED.has(eventName)) return defaultOutput(eventName);

    const cfg = readConfig(env);
    const geminiHome = geminiHomeOf(env, input);
    const account = accountOf(geminiHome);
    const base = `http://127.0.0.1:${cfg.port}`;
    const timeoutMs = eventName === 'Stop' ? STOP_TIMEOUT_MS : EVENT_TIMEOUT_MS;
    const sent = await call(base, 'POST', '/api/gemini/events', eventBody(input, account, geminiHome), timeoutMs);
    debug(`${eventName}: ${sent ? `${sent.status} ${JSON.stringify(sent.json ?? null)}` : 'Habblaud fora do ar'}`);

    if (
      eventName === 'PreToolUse' &&
      cfg.permissions &&
      sent &&
      typeof input.conversationId === 'string' &&
      input.conversationId &&
      isObject(input.toolCall) &&
      typeof input.toolCall.name === 'string' &&
      input.toolCall.name
    ) {
      const deadline = startedAt + cfg.waitMs;
      const reg = await call(
        base,
        'POST',
        '/api/permissions',
        permissionBody(input, account, geminiHome, Math.max(0, deadline - Date.now())),
        REGISTER_TIMEOUT_MS,
      );
      if (reg && reg.status === 201 && typeof reg.json?.id === 'string') {
        const id = encodeURIComponent(reg.json.id);
        for (;;) {
          const left = deadline - Date.now();
          if (left <= 0) break;
          const waitS = Math.max(0.05, Math.min(POLL_S, left / 1_000));
          const r = await call(base, 'GET', `/api/permissions/${id}/wait?timeout=${waitS}`, undefined, waitS * 1_000 + 5_000);
          if (!r || r.status !== 200) break;
          if (r.json?.status === 'pending') continue;
          const decided = decisionOutput(r.json);
          if (decided) return decided;
          break;
        }
      }
    }

    return defaultOutput(eventName);
  } catch (err) {
    debug(`erro: ${err?.message ?? err}`);
    return defaultOutput(eventName);
  }
}

export async function main() {
  const { waitMs, permissions } = readConfig();
  let written = false;
  const writeAndExit = (out) => {
    if (written) return;
    written = true;
    const payload = `${JSON.stringify(isObject(out) ? out : {})}\n`;
    const finish = () => setTimeout(() => process.exit(0), 1_000).unref();
    process.stdout.write(payload, finish);
  };

  // Rede de segurança: garante stdout válido e saída 0 mesmo se algo travar.
  const safetyMs = permissions ? waitMs + 15_000 : 10_000;
  setTimeout(() => {
    if (!written) {
      written = true;
      try {
        process.stdout.write('{}\n', () => process.exit(0));
      } catch {
        process.exit(0);
      }
    }
  }, safetyMs).unref();

  let out;
  try {
    out = await run();
  } catch {
    out = {};
  }
  writeAndExit(out);
}

function isMain() {
  try {
    if (!process.argv[1]) return false;
    const realArgv = realpathSync(process.argv[1]);
    return import.meta.url === pathToFileURL(realArgv).href || realArgv === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main().catch(() => {
    try {
      process.stdout.write('{}\n', () => process.exit(0));
    } catch {
      process.exit(0);
    }
  });
}
