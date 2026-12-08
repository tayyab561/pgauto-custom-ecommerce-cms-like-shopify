/** A fake `fetch` that records calls and answers from a queue (tests only). */
export interface RecordedCall {
  url: string;
  method: string;
  body: unknown;
  credentials: RequestCredentials | undefined;
}

export function fakeFetch(responses: Array<{ status: number; body?: unknown }>) {
  const calls: RecordedCall[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      credentials: init?.credentials,
    });
    const next = responses.shift();
    if (!next) throw new Error(`Unexpected request ${String(input)}`);
    const text = next.body === undefined ? '' : JSON.stringify(next.body);
    return new Response(next.status === 204 ? null : text, { status: next.status });
  }) as typeof fetch;
  return { fetcher, calls };
}
