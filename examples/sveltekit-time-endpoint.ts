/**
 * Example SvelteKit server route: src/routes/api/time/+server.ts
 *
 * Host on a persistent Node/adapter-node server (avoid stateless edge runtimes
 * that freeze Date.now() across non-I/O execution).
 */

const bootWallMs = Date.now();
const bootHrNs = process.hrtime.bigint();

function serverNowMs(): number {
  return bootWallMs + Number(process.hrtime.bigint() - bootHrNs) / 1e6;
}

export function GET({ url }: { url: URL }): Response {
  const t1 = serverNowMs();
  const rawSeq = url.searchParams.get('seq');
  const seq = rawSeq && /^\d{1,10}$/.test(rawSeq) ? Number(rawSeq) : undefined;
  const t2 = serverNowMs();

  return new Response(
    JSON.stringify({
      t1,
      t2,
      ...(seq !== undefined ? { seq } : {}),
    }),
    {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store, no-cache, must-revalidate',
      },
    },
  );
}
