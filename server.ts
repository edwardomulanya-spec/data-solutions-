import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  handleApiV1Request,
  runDailySalesReportSweepIfDue,
  runLivePaybillMonitorCycle,
  runPendingPaymentExpirySweep,
} from './src/server/mpesaCore.js';
import { buildSecurityHeaders } from './src/server/inputSanitizer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  const port = Number(process.env.port || process.env.PORT) || 3000;
  const host = (process.env.host || process.env.HOST || '0.0.0.0').trim();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use((req, res, next) => {
    const isApi = (req.originalUrl || req.url || '').startsWith('/api');
    const secHeaders = buildSecurityHeaders({ isApi, req });
    for (const [headerName, headerVal] of Object.entries(secHeaders)) {
      res.setHeader(headerName, headerVal);
    }
    next();
  });

  app.use('/api', express.json({ limit: '10mb' }));
  app.use('/api', (err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
      res.status(400).json({
        success: false,
        error: 'Bad Request',
        message: 'Invalid JSON request payload.',
      });
      return;
    }
    next(err);
  });

  app.use('/api', async (req, res) => {
    const rawUrl = req.originalUrl || req.url || '/api/v1/health';
    const [pathname, queryString] = rawUrl.split('?');
    try {
      await handleApiV1Request(req, res, pathname, queryString || '');
    } catch (err: any) {
      if (!res.writableEnded) {
        res.status(500).json({
          success: false,
          error: 'InternalServerError',
          message: err?.message || 'Unexpected backend server error.',
        });
      }
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    app.get('/@vite/client', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(`
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
  } else if (style.textContent !== content) {
    style.textContent = content;
  }
  sheetsMap.set(id, style);
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style && style.parentNode) {
    style.parentNode.removeChild(style);
  }
  sheetsMap.delete(id);
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    invalidate() {},
    decline() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url, queryToInject) {
  if (!url || (url[0] !== '.' && url[0] !== '/')) return url;
  const pathname = url.replace(/[?#].*$/, '');
  const { search, hash } = new URL(url, 'http://vite.dev');
  return pathname + '?' + queryToInject + (search ? '&' + search.slice(1) : '') + (hash || '');
}
export class ErrorOverlay {}
`);
    });

    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        watch: null,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir, { maxAge: '1h', index: false }));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(port, host, () => {
    console.log(`Server listening on http://${host}:${port}`);

    void runPendingPaymentExpirySweep().catch((err: unknown) => {
      console.warn('[Initial Payment Expiry Sweep]:', err);
    });
    const paymentExpiryTimer = setInterval(() => {
      try {
        runPendingPaymentExpirySweep();
      } catch (err: unknown) {
        console.warn('[Payment Expiry Sweep]:', err);
      }
    }, 60 * 1000);
    if (typeof paymentExpiryTimer.unref === 'function') paymentExpiryTimer.unref();

    // Periodic check every 15 minutes for automated end-of-day (20:00+ EAT) daily sales & commission report emails
    const sweepTimer = setInterval(() => {
      runDailySalesReportSweepIfDue(false).catch((err: unknown) => {
        console.warn('[Daily Sales Report Sweep]:', err);
      });
    }, 15 * 60 * 1000);
    if (typeof sweepTimer.unref === 'function') sweepTimer.unref();

    const initialTimer = setTimeout(() => {
      runDailySalesReportSweepIfDue(false).catch(() => {});
    }, 25000);
    if (typeof initialTimer.unref === 'function') initialTimer.unref();

    // Live background M-Pesa Paybill & B2C reader (refreshes every 10s for SIM Toolkit "Airtime" and "A<phone>" auto-awarding)
    const paybillIntervalMs = Math.max(
      5_000,
      Number(process.env.mpesa_paybill_poll_interval_ms || process.env.MPESA_PAYBILL_POLL_INTERVAL_MS || 10_000) || 10_000
    );
    const initialPaybillTimer = setTimeout(() => {
      void runLivePaybillMonitorCycle(false).catch((err: unknown) => {
        console.warn('[Initial Live Paybill Monitor]:', err);
      });
    }, 2000);
    if (typeof initialPaybillTimer.unref === 'function') initialPaybillTimer.unref();

    const paybillMonitorTimer = setInterval(() => {
      void runLivePaybillMonitorCycle(false).catch((err: unknown) => {
        console.warn('[Live Paybill Monitor]:', err);
      });
    }, paybillIntervalMs);
    if (typeof paybillMonitorTimer.unref === 'function') paybillMonitorTimer.unref();
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
