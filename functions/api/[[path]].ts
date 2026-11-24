interface PagesEnv {
  API_ORIGIN?: string;
  BACKEND_API_URL?: string;
  VITE_API_BASE_URL?: string;
}

interface PagesFunctionContext {
  request: Request;
  env: PagesEnv;
}

export async function onRequest(context: PagesFunctionContext): Promise<Response> {
  const { request, env } = context;
  const upstreamBase = (env.API_ORIGIN || env.BACKEND_API_URL || env.VITE_API_BASE_URL || '')
    .trim()
    .replace(/\/+$/, '');

  const url = new URL(request.url);
  if (!upstreamBase) {
    if (url.pathname === '/api/v1/health') {
      return new Response(
        JSON.stringify({
          status: 'frontend-only',
          hostingRuntime: 'cloudflare-pages',
          message:
            'Cloudflare Pages SPA is active. Set API_ORIGIN (or VITE_API_BASE_URL) to connect the Node/SQLite backend API.',
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        }
      );
    }

    return new Response(
      JSON.stringify({
        success: false,
        error: 'BackendOriginNotConfigured',
        message:
          'Cloudflare Pages proxy requires API_ORIGIN or BACKEND_API_URL pointing to your Node/Vercel SQLite backend.',
      }),
      {
        status: 503,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      }
    );
  }

  const targetUrl = `${upstreamBase}${url.pathname}${url.search}`;
  const headers = new Headers(request.headers);
  headers.delete('host');

  const init: RequestInit = {
    method: request.method,
    headers,
    redirect: 'follow',
  };

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = await request.arrayBuffer();
  }

  return fetch(targetUrl, init);
}
