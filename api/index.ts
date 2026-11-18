import type { IncomingMessage, ServerResponse } from 'http';
import { handleApiV1Request } from '../src/server/mpesaCore.js';

export default async function handler(
  req: IncomingMessage & { query?: Record<string, string | string[]> },
  res: ServerResponse
) {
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
    return await handleApiV1Request(req, res, normalizedPath, cleanQueryString);
  } catch (err: any) {
    if (!res.writableEnded) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
      }
      res.end(
        JSON.stringify({
          success: false,
          error: 'InternalServerError',
          message: err?.message || 'Unexpected serverless API error.',
        })
      );
    }
  }
}
