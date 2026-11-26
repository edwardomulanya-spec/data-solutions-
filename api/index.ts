import type { IncomingMessage, ServerResponse } from 'http';

type HandleApiFn = (
  req: IncomingMessage,
  res: ServerResponse,
  rawPathname: string,
  queryString?: string
) => Promise<any>;

let cachedHandleApi: HandleApiFn | null = null;
let pendingLoader: Promise<HandleApiFn> | null = null;

async function loadHandleApi(): Promise<HandleApiFn> {
  if (cachedHandleApi) return cachedHandleApi;
  if (!pendingLoader) {
    pendingLoader = import('../src/server/mpesaCore.js')
      .then((mod) => {
        if (typeof mod?.handleApiV1Request !== 'function') {
          throw new Error('Backend module loaded without handleApiV1Request export.');
        }
        cachedHandleApi = mod.handleApiV1Request;
        return cachedHandleApi;
      })
      .catch((err) => {
        pendingLoader = null;
        console.error('[Vercel API Module Load Error]:', err);
        throw err;
      });
  }
  return pendingLoader;
}

export default async function handler(
  req: IncomingMessage & { query?: Record<string, string | string[]> },
  res: ServerResponse
) {
  req.on('error', (streamErr) => {
    console.error('[Vercel API Request Stream Error]:', streamErr);
  });

  const rawUrl = req.url || '/api/v1/health';
  const [rawPathOnly, rawQuery = ''] = rawUrl.split('?');
  const rawPath = (rawPathOnly || '/').replace(/\/+$/, '') || '/';

  const qsParams = new URLSearchParams(rawQuery);
  const vpathQuery = qsParams.get('__vpath') || (typeof req.query?.__vpath === 'string' ? req.query.__vpath : '');
  const slugParam = req.query?.slug ?? req.query?.['...slug'];
  const slugPath = Array.isArray(slugParam)
    ? slugParam.filter(Boolean).join('/')
    : typeof slugParam === 'string'
    ? slugParam.replace(/^\/+/, '')
    : '';

  let normalizedPath = '/api/v1/health';
  if (vpathQuery) {
    const cleanVpath = (vpathQuery.split('?')[0] || '/').replace(/\/+$/, '') || '/';
    normalizedPath = cleanVpath.startsWith('/api/v1')
      ? cleanVpath === '/api/v1'
        ? '/api/v1/health'
        : cleanVpath
      : `/api/v1/${cleanVpath.replace(/^\/+/, '')}`;
  } else if (rawPath.startsWith('/api/v1/')) {
    normalizedPath = rawPath;
  } else if (slugPath) {
    normalizedPath = `/api/v1/${slugPath}`;
  } else if (rawPath !== '/' && rawPath !== '/api/index' && rawPath !== '/api/v1' && rawPath !== '/api') {
    normalizedPath = rawPath.startsWith('/api/')
      ? `/api/v1/${rawPath.slice('/api/'.length)}`
      : `/api/v1/${rawPath.replace(/^\/+/, '')}`;
  }

  qsParams.delete('__vpath');
  qsParams.delete('slug');
  qsParams.delete('...slug');
  const cleanQueryString = qsParams.toString();

  try {
    const handleApiV1Request = await loadHandleApi();
    return await handleApiV1Request(req, res, normalizedPath, cleanQueryString);
  } catch (err: any) {
    console.error('[Vercel API Handler Error]:', {
      path: normalizedPath,
      method: req.method,
      region: process.env.VERCEL_REGION || null,
      error: err?.stack || err?.message || String(err),
    });
    if (!res.writableEnded) {
      if (!res.headersSent) {
        res.writeHead(500, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
      }
      res.end(
        JSON.stringify({
          ok: false,
          success: false,
          error: 'InternalServerError',
          message: err?.message || 'Unexpected serverless API error.',
          path: normalizedPath,
          region: process.env.VERCEL_REGION || null,
        })
      );
    }
  }
}
