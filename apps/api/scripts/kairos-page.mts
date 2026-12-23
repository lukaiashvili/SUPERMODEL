// The Predictions page rendered from the real answers of a running server: React says what it needs and exactly that is fetched. Used by kairos-test.mts.
import React from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

export async function pageRenderer(origin: string) {
  const realFetch = globalThis.fetch;
  Object.assign(globalThis, { React, localStorage: { getItem: () => null, setItem() {} }, fetch: (u: any, o: any) => realFetch(typeof u === 'string' && u.startsWith('/') ? origin + u : u, o) });
  const Predictions = (await import('../../web/src/pages/Predictions.tsx')).default;
  return async (search: string) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: 60_000 } } });
    const render = () => renderToString(React.createElement(QueryClientProvider, { client }, React.createElement(MemoryRouter, { initialEntries: [`/predictions${search}`] }, React.createElement(Predictions)))).replace(/<!-- -->/g, '').replace(/&amp;/g, '&');
    const first = render(), asked: string[] = [];
    for (let i = 0; i < 6; i++) {
      const due = client.getQueryCache().getAll().filter((q) => q.state.status === 'pending' && (q.options as { enabled?: boolean }).enabled !== false);
      if (!due.length) break;
      asked.push(...due.map((q) => String(q.queryKey[0])));
      await Promise.all(due.map((q) => q.fetch().catch(() => null)));
      render();
    }
    const html = render();
    client.clear();
    return { first, html, text: html.replace(/<[^>]+>/g, '|'), asked };
  };
}
