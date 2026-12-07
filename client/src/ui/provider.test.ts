import { describe, expect, it } from 'vitest';
import type { AgentInfo, OfficeSnapshot } from '../../../shared/types';
import {
  accountChipLabel,
  accountProvider,
  CODEX_LIVE_HINT,
  codexApprovalLabel,
  emptyOfficeHint,
  fallbackShort,
  GEMINI_LIVE_HINT,
  hasCodexPermission,
  isCodex,
  isGemini,
  looksLikeCodexId,
  looksLikeGeminiId,
  PROVIDER_NAME,
  providerOf,
  showsProviderTag,
} from './provider';

describe('ferramenta (Claude Code, Codex ou Gemini)', () => {
  it('provider ausente = Claude Code', () => {
    expect(providerOf(undefined)).toBe('claude');
    expect(providerOf({})).toBe('claude');
    expect(providerOf({ provider: 'codex' })).toBe('codex');
    expect(providerOf({ provider: 'gemini' })).toBe('gemini');
    expect(isCodex({ provider: 'codex' })).toBe(true);
    expect(isCodex({ provider: 'claude' })).toBe(false);
    expect(isCodex(null)).toBe(false);
    expect(isGemini({ provider: 'gemini' })).toBe(true);
    expect(isGemini({ provider: 'codex' })).toBe(false);
    expect(isGemini(null)).toBe(false);
    expect(PROVIDER_NAME).toMatchObject({ claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini' });
  });

  it('id com cara de pasta do Codex ou do Gemini (só quando a conta já não está no snapshot)', () => {
    for (const id of ['.codex', 'demo:.codex', '.codex-trabalho', '.codex~2', '/Users/ana/.codex', 'codex']) expect(looksLikeCodexId(id), id).toBe(true);
    for (const id of ['.claude', '.claude-conta2', 'demo:.claude', 'meucodex', '.codexy', '']) expect(looksLikeCodexId(id), id).toBe(false);
    for (const id of ['.gemini', 'demo:.gemini', '.gemini-pessoal', '.gemini~2', '/Users/ana/.gemini', 'gemini']) expect(looksLikeGeminiId(id), id).toBe(true);
    for (const id of ['.claude', '.codex', 'meugemini', '.geminix', '']) expect(looksLikeGeminiId(id), id).toBe(false);
    // Com a conta à mão, vale o provider dela; sem ela, a dica de quem chamou e, por fim, o id.
    expect(accountProvider({ provider: 'codex' }, '.claude')).toBe('codex');
    expect(accountProvider({ provider: 'gemini' }, '.claude')).toBe('gemini');
    expect(accountProvider({}, '.codex')).toBe('claude');
    expect(accountProvider(undefined, '.claude', 'codex')).toBe('codex');
    expect(accountProvider(undefined, '.claude', 'gemini')).toBe('gemini');
    expect(accountProvider(undefined, '.codex')).toBe('codex');
    expect(accountProvider(undefined, '.gemini')).toBe('gemini');
    expect(accountProvider(undefined, 'x')).toBe('claude');
  });

  it('letra do chip sem a conta no snapshot: nunca "." nem vazio', () => {
    expect(fallbackShort('.claude-conta2')).toBe('C');
    expect(fallbackShort('.claude')).toBe('?');
    expect(fallbackShort('.codex')).toBe('X');
    expect(fallbackShort('.codex-trabalho')).toBe('T');
    expect(fallbackShort('.codex~2')).toBe('X');
    expect(fallbackShort('demo:.codex')).toBe('X');
    expect(fallbackShort('.gemini')).toBe('G');
    expect(fallbackShort('.gemini-pessoal')).toBe('P');
    expect(fallbackShort('.gemini~2')).toBe('G');
    expect(fallbackShort('demo:.gemini')).toBe('G');
    expect(fallbackShort('minha-conta')).toBe('M');
    expect(fallbackShort('')).toBe('?');
    expect(fallbackShort('...', 'codex')).toBe('X');
    expect(fallbackShort('...', 'gemini')).toBe('G');
  });

  it('selo "Codex" e "Gemini": não repete quando o nome da conta já traz a ferramenta', () => {
    expect(showsProviderTag('codex', 'Conta X')).toBe(true);
    expect(showsProviderTag('codex', 'Codex')).toBe(false);
    expect(showsProviderTag('codex', 'Demo Codex')).toBe(false);
    expect(showsProviderTag('gemini', 'Conta G')).toBe(true);
    expect(showsProviderTag('gemini', 'Gemini')).toBe(false);
    expect(showsProviderTag('gemini', 'Demo Gemini')).toBe(false);
    expect(showsProviderTag('claude', 'Conta C')).toBe(false);
  });

  it('rótulo do chip: e-mail no Claude Code; ferramenta e plano no Codex; e-mail/plano no Gemini', () => {
    expect(accountChipLabel({ name: 'Conta C', email: 'a@b.c' }, '.claude', 'claude')).toBe('Conta C (a@b.c)');
    expect(accountChipLabel({ name: 'Conta X', plan: 'Team', provider: 'codex' }, '.codex', 'codex')).toBe('Conta X · Codex · plano Team');
    expect(accountChipLabel({ name: 'Codex', plan: 'Team', provider: 'codex' }, '.codex', 'codex')).toBe('Codex · plano Team');
    expect(accountChipLabel({ name: 'Gemini', email: 'dev@example.com', provider: 'gemini' }, '.gemini', 'gemini')).toBe('Gemini (dev@example.com)');
    expect(accountChipLabel({ name: 'Conta G', email: 'dev@example.com', provider: 'gemini' }, '.gemini', 'gemini')).toBe('Conta G · Gemini (dev@example.com)');
    expect(accountChipLabel({ name: 'Conta G', plan: 'Ultra', provider: 'gemini' }, '.gemini', 'gemini')).toBe('Conta G · Gemini · plano Ultra');
    expect(accountChipLabel(undefined, '.codex', 'codex')).toBe('.codex · Codex');
    expect(accountChipLabel(undefined, '.gemini', 'gemini')).toBe('.gemini · Gemini');
    expect(accountChipLabel(undefined, '', 'claude')).toBe('Conta desconhecida');
  });

  it('escritório vazio: atalhos só das contas do Claude Code; Codex e Gemini entram quando há conta deles', () => {
    const c = { short: 'C' };
    const d = { short: 'D' };
    const x = { short: 'X', provider: 'codex' as const };
    const g = { short: 'G', provider: 'gemini' as const };
    expect(emptyOfficeHint([c, d])).toBe('Abra o Claude Code em qualquer projeto (atalhos c ou d) e veja seu agente chegar.');
    expect(emptyOfficeHint([c, d, x])).toBe('Abra o Claude Code (atalhos c ou d) ou o Codex em qualquer projeto e veja seu agente chegar.');
    expect(emptyOfficeHint([x])).toBe('Abra o Claude Code ou o Codex em qualquer projeto e veja seu agente chegar.');
    expect(emptyOfficeHint([c, d, g])).toBe('Abra o Claude Code (atalhos c ou d) ou o Gemini em qualquer projeto e veja seu agente chegar.');
    expect(emptyOfficeHint([g])).toBe('Abra o Claude Code ou o Gemini em qualquer projeto e veja seu agente chegar.');
    expect(emptyOfficeHint([c, x, g])).toBe('Abra o Claude Code (atalho c), o Codex ou o Gemini em qualquer projeto e veja seu agente chegar.');
    expect(emptyOfficeHint([x, g])).toBe('Abra o Claude Code, o Codex ou o Gemini em qualquer projeto e veja seu agente chegar.');
    expect(emptyOfficeHint([])).toBe('Abra o Claude Code em qualquer projeto e veja seu agente chegar.');
    expect(GEMINI_LIVE_HINT).toContain('npm run gemini:install');
  });

  it('escritório vazio: o Grok Build entra na dica, e a letra dele não vira atalho do Claude Code', () => {
    const c = { short: 'C' };
    const g = { short: 'G', provider: 'grok' as const };
    const x = { short: 'X', provider: 'codex' as const };
    expect(emptyOfficeHint([c, g])).toBe('Abra o Claude Code (atalho c) ou o Grok Build em qualquer projeto e veja seu agente chegar.');
    expect(emptyOfficeHint([g])).toBe('Abra o Claude Code ou o Grok Build em qualquer projeto e veja seu agente chegar.');
    expect(emptyOfficeHint([c, x, g])).toBe('Abra o Claude Code (atalho c), o Codex ou o Grok Build em qualquer projeto e veja seu agente chegar.');
  });

  it('escritório vazio: a conta do OpenCode não entra nos atalhos (a dica não muda por causa dela)', () => {
    const c = { short: 'C' };
    const o = { short: 'O', provider: 'opencode' as const };
    expect(emptyOfficeHint([c, o])).toBe(emptyOfficeHint([c]));
    expect(emptyOfficeHint([o])).toBe(emptyOfficeHint([]));
  });

  it('relógio de 1 s enquanto há pedido do hook do Codex esperando (o do canal paralelo não tem prazo nem contador)', () => {
    const agent = (permission?: AgentInfo['permission'], status: AgentInfo['status'] = 'waiting') => ({ status, permission }) as AgentInfo;
    const p = { id: 'p', tool: 'Bash', title: 'Bash(ls)', text: 'Listando', icon: '💻', createdAt: 0, expiresAt: 25_000 };
    const snap = (agents: AgentInfo[]) => ({ agents }) as Pick<OfficeSnapshot, 'agents'>;
    expect(hasCodexPermission(snap([agent({ ...p, provider: 'codex' })]))).toBe(true);
    expect(hasCodexPermission(snap([agent({ ...p, provider: 'codex', mode: 'blocking' })]))).toBe(true);
    expect(hasCodexPermission(snap([agent(p)]))).toBe(false);
    expect(hasCodexPermission(snap([agent({ ...p, provider: 'codex' }, 'offline')]))).toBe(false);
    expect(hasCodexPermission(snap([agent({ ...p, provider: 'codex', mode: 'parallel', expiresAt: Number.MAX_SAFE_INTEGER })]))).toBe(false);
    expect(hasCodexPermission(snap([agent({ ...p, provider: 'codex', mode: 'parallel' }), agent({ ...p, provider: 'codex' })]))).toBe(true);
    expect(hasCodexPermission(null)).toBe(false);
  });

  it('dica do Codex ao vivo: os hooks para ver ao vivo e aprovar no app/VS Code/CLI fora do daemon; o terminal no daemon aprova sem eles só no modo Node com o terminal do Habblaud; no Docker, o hook', () => {
    expect(CODEX_LIVE_HINT).toContain('`npm run codex:install`');
    expect(CODEX_LIVE_HINT).toContain('`/hooks`');
    expect(CODEX_LIVE_HINT).toMatch(/app, do VS Code e da CLI fora do daemon/);
    expect(CODEX_LIVE_HINT).toMatch(/ligado ao daemon aprova por aqui sem eles/);
    expect(CODEX_LIVE_HINT).toContain('modo Node');
    expect(CODEX_LIVE_HINT).toContain('terminal do Habblaud ligado');
    expect(CODEX_LIVE_HINT).toMatch(/no Docker, vale o hook/);
  });

  it('aprovações do Codex em português (valor desconhecido passa como veio)', () => {
    expect(codexApprovalLabel('on-request')).toBe('Pergunta quando precisa');
    expect(codexApprovalLabel('never')).toBe('Nunca pergunta');
    expect(codexApprovalLabel('outra')).toBe('outra');
    expect(codexApprovalLabel(undefined)).toBe('—');
  });
});
