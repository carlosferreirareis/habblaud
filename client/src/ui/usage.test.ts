import { describe, expect, it } from 'vitest';
import type { AccountInfo } from '../../../shared/types';
import { cardState, hasGeminiStats, showsUsageAge, sourceLabel, usageMessage, usageSubtitle } from './usage';

function acc(over: Partial<AccountInfo> = {}): AccountInfo {
  return {
    id: '.claude',
    short: 'C',
    name: 'Conta C',
    color: '#f08a3c',
    configDir: '~/.claude',
    sessions: 1,
    usageStatus: 'ok',
    ...over,
  };
}

describe('cartão de uso (Claude Code, Codex e Gemini)', () => {
  it('SOURCE_LABEL / sourceLabel cobre Gemini ao vivo', () => {
    expect(sourceLabel({ source: 'gemini', fetchedAt: 1000 })).toBe('ao vivo (transcripts do Gemini)');
    expect(sourceLabel({ source: 'statusline', via: 'mod', fetchedAt: 1000 })).toBe('ao vivo (mod do Habblaud)');
    expect(sourceLabel({ source: 'codex', fetchedAt: 1000 })).toBe('arquivos do Codex');
  });

  it('hasGeminiStats e cardState reconhecem stats de 5h / 7 dias do Gemini', () => {
    const gem = acc({
      id: '.gemini',
      provider: 'gemini',
      short: 'G',
      name: 'Gemini',
      email: 'dev@example.com',
      configDir: '~/.gemini',
      usage: {
        source: 'gemini',
        fetchedAt: 1000,
        geminiFiveHour: { tokensIn: 250_000, tokensOut: 62_400, sessions: 2, turns: 18 },
        geminiSevenDay: { tokensIn: 1_100_000, tokensOut: 300_000, sessions: 9, turns: 74 },
        lastModel: 'gemini-4-carbon-medium',
      },
    });
    expect(hasGeminiStats(gem)).toBe(true);
    expect(cardState(gem)).toBe('ok');
    expect(cardState({ ...gem, usageStatus: 'stale' })).toBe('stale');

    const gemEmpty = acc({ id: '.gemini', provider: 'gemini', usageStatus: 'disabled' });
    expect(hasGeminiStats(gemEmpty)).toBe(false);
    expect(cardState(gemEmpty)).toBe('empty');

    // hasGeminiStats é falso para contas que não são Gemini.
    expect(hasGeminiStats({ ...gem, provider: 'claude' })).toBe(false);
  });

  it('subtítulo, idade e mensagem sem dados para Gemini vs Claude/Codex', () => {
    const gemWithEmail = acc({ provider: 'gemini', email: 'dev@example.com', configDir: '~/.gemini' });
    const gemNoEmail = acc({ provider: 'gemini', configDir: '~/.gemini' });
    expect(usageSubtitle(gemWithEmail)).toBe('dev@example.com');
    expect(usageSubtitle(gemNoEmail)).toBe('Antigravity');
    expect(usageMessage({ provider: 'gemini', usageStatus: 'disabled' })).toEqual(['sem dados ainda', 'sem dados']);
    expect(usageMessage({ provider: 'claude', usageStatus: 'disabled' })).toEqual(['sem dados de uso', 'sem dados']);
    expect(showsUsageAge({ provider: 'gemini', usageStatus: 'ok', usage: { source: 'gemini', fetchedAt: 1000, geminiFiveHour: { tokensIn: 10, tokensOut: 5, sessions: 1, turns: 1 } } })).toBe(false);
    expect(showsUsageAge({ provider: 'gemini', usageStatus: 'stale', usage: { source: 'gemini', fetchedAt: 1000, geminiFiveHour: { tokensIn: 10, tokensOut: 5, sessions: 1, turns: 1 } } })).toBe(true);
  });
});
