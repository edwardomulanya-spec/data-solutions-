interface PagesEnv {
  api_origin?: string;
  API_ORIGIN?: string;
  backend_api_url?: string;
  BACKEND_API_URL?: string;
  vite_api_base_url?: string;
  VITE_API_BASE_URL?: string;
}

interface PagesFunctionContext {
  request: Request;
  env: PagesEnv;
}

export async function onRequest(context: PagesFunctionContext): Promise<Response> {
  const { request, env } = context;
  const upstreamBase = (
    env.api_origin ||
    env.API_ORIGIN ||
    env.backend_api_url ||
    env.BACKEND_API_URL ||
    env.vite_api_base_url ||
    env.VITE_API_BASE_URL ||
    ''
  )
    .trim()
    .replace(/\/+$/, '');

  const url = new URL(request.url);
  if (!upstreamBase) {
    if (url.pathname === '/api/v1/health' || url.pathname === '/api/health') {
      return new Response(
        JSON.stringify({
          status: 'frontend-only',
          hostingRuntime: 'cloudflare-pages',
          message:
            'Cloudflare Pages SPA is active. Set api_origin (or vite_api_base_url) to connect the Node/Firebase backend API.',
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
          'Cloudflare Pages proxy requires api_origin or backend_api_url pointing to your Node/Vercel Firebase backend.',
      }),
      {
        status: 503,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      }
    );
  }

  let targetUrl: string;
  try {
    const parsedUpstream = new URL(upstreamBase);
    if (parsedUpstream.protocol !== 'http:' && parsedUpstream.protocol !== 'https:') {
      throw new Error('Invalid upstream protocol.');
    }
    targetUrl = `${parsedUpstream.origin}${parsedUpstream.pathname.replace(/\/+$/, '')}${url.pathname}${url.search}`;
  } catch {
    return new Response(
      JSON.stringify({
        success: false,
        error: 'InvalidBackendOrigin',
        message: 'api_origin must be a valid http(s) URL.',
      }),
      {
        status: 500,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      }
    );
  }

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

  try {
    return await fetch(targetUrl, init);
  } catch {
    return new Response(
      JSON.stringify({
        success: false,
        error: 'UpstreamUnavailable',
        message: 'Could not reach the configured backend API origin.',
      }),
      {
        status: 502,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      }
    );
  }
}
