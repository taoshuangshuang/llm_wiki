/** Only retry a transport failure here when the caller buffers the entire response. */
export function isInterruptedLlmStream(error: unknown): boolean {
  return error instanceof Error && error.message === "Connection lost during streaming. Try again."
}

/** A provider can reject a request if it cannot estimate its maximum cost. */
export function isProviderBudgetRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /\bHTTP 400\b/i.test(message) && /硬限额预算|hard[- ]limit(?:ed)? budget|(?:cannot|unable to) (?:determine|estimate).{0,50}(?:maximum cost|cost limit)/i.test(message)
}

export function reducedLlmOutputBudget(remaining: number): number {
  return Math.min(4_096, Math.max(1, Math.floor(remaining / 2)))
}
