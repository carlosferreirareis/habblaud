// Eventos dos hooks do Gemini / Antigravity (a parte "ao vivo" da fonte do Gemini):
// POST /api/gemini/events repassa o payload camelCase para cá.
// A fonte do Gemini (sources/gemini/source.ts) implementa esta interface.

export interface GeminiLive {
  /**
   * Aplica um evento de hook do Antigravity (`hookEventName`, `conversationId`, `workspacePaths`,
   * `cwd`, `modelName`, `lastUserInput`, `invocationNum`, `toolCall`, `error`, `terminationReason`).
   * Devolve false para evento desconhecido ou sessão que não casa com nenhuma conta do Gemini.
   */
  applyHookEvent(account: string | undefined, input: Record<string, unknown>): boolean;
}
