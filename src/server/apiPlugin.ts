import type { Plugin } from 'vite';
import { handleApiV1Request } from './mpesaCore.js';

function attachApiMiddleware(middlewares: {
  use: (fn: (req: any, res: any, next: () => void) => any) => void;
}) {
  middlewares.use(async (req, res, next) => {
    const url = req.url || '';
    if (!url.startsWith('/api/') && url !== '/api') {
      return next();
    }
    const [pathname, queryString] = url.split('?');
    try {
      return await handleApiV1Request(req, res, pathname, queryString || '');
    } catch (err: any) {
      if (!res.writableEnded) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
        }
        res.end(
          JSON.stringify({
            success: false,
            error: 'InternalServerError',
            message: err?.message || 'Unexpected backend middleware error.',
          })
        );
      }
    }
  });
}

export function apiEndpointsPlugin(): Plugin {
  return {
    name: 'vidziko-cross-app-api',
    configureServer(server) {
      attachApiMiddleware(server.middlewares);
    },
    configurePreviewServer(server) {
      attachApiMiddleware(server.middlewares);
    },
  };
}
