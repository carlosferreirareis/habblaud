// Eventos dos hooks do Gemini / Antigravity (mod/habblaud-gemini/hook.mjs, instalado via npm run gemini:install
// em <GEMINI_HOME>/config/hooks.json): SessionStart, PreInvocation, PreToolUse, PostToolUse, PostInvocation e Stop
// chegam aqui com a conta e vão para a fonte do Gemini (GeminiLive), atualizando o agente em tempo real.
// Só aceita requisições locais (Host local e, fora do Docker, loopback; conferido em http/app.ts).
//
//   POST /api/gemini/events   (hook)   {account?, geminiHome?, event: <stdin do hook, textos cortados>}: 200 {ok}
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute, resolve } from 'node:path';
import type { AccountEntry } from '../accounts/service';
import { HttpError, readJson, sendJson } from '../http/app';
import { errMsg, log } from '../log';
import type { GeminiLive } from '../sources/gemini/live';
import { tr } from '../../shared/i18n';

type Rec = Record<string, unknown>;

export interface GeminiHookEvent {
  /** Conta calculada pelo hook (basename do GEMINI_HOME). */
  account?: string;
  /** Pasta GEMINI_HOME da sessão, no computador onde o hook roda. */
  geminiHome?: string;
  /** O stdin do hook (hookEventName, conversationId...). */
  event: Rec;
}

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

function shortStr(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : undefined;
}

/** Corpo de POST /api/gemini/events. Sem `event` (objeto com hookEventName): 400. */
export function parseGeminiEvent(raw: unknown): GeminiHookEvent {
  const r = rec(raw);
  const event = rec(r?.event);
  if (!r || !event || typeof event.hookEventName !== 'string') {
    throw new HttpError(400, 'esperado {account?, geminiHome?, event: <JSON do hook do Gemini>}');
  }
  const out: GeminiHookEvent = { event };
  const account = shortStr(r.account, 200);
  const geminiHome = shortStr(r.geminiHome, 4_096);
  if (account) out.account = account;
  if (geminiHome) out.geminiHome = geminiHome;
  return out;
}

/**
 * Conta do Gemini de um evento do hook: resolve pela pasta GEMINI_HOME enviada (AccountInfo.configDir ou dir lido
 * pelo processo); senão usa a conta calculada pelo hook (basename).
 */
export function geminiAccountOf(
  entries: readonly AccountEntry[],
  account: string | undefined,
  geminiHome: string | undefined,
): string | undefined {
  if (geminiHome && isAbsolute(geminiHome)) {
    const abs = resolve(geminiHome);
    const e = entries.find((x) => resolve(x.detected.configDir) === abs || resolve(x.dir) === abs);
    if (e) return e.id;
  }
  return account;
}

/** Trata POST /api/gemini/events (método e Host já conferidos). `ok` = a fonte do Gemini aproveitou o evento. */
export async function handleGeminiEvent(
  req: IncomingMessage,
  res: ServerResponse,
  deps: { live?: GeminiLive; entries: () => readonly AccountEntry[] },
): Promise<void> {
  const body = parseGeminiEvent(await readJson(req));
  let ok = false;
  if (deps.live) {
    try {
      ok = deps.live.applyHookEvent(geminiAccountOf(deps.entries(), body.account, body.geminiHome), body.event) === true;
    } catch (err) {
      log.warnOnce(`gemini-event:${errMsg(err)}`, tr('Eventos do Gemini: falha ao aplicar um evento ({0}).', [errMsg(err)]));
    }
  }
  sendJson(res, 200, { ok });
}
