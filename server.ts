import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { handleApiV1Request, runDailySalesReportSweepIfDue, runPendingPaymentExpirySweep } from './src/server/mpesaCore.js';
import { ensureSqliteReady } from './src/server/sqliteDb.js';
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
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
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

    // Ensure SQLite driver (better-sqlite3, node:sqlite on Node 22-26, or sql.js) is ready before initial sweep
    ensureSqliteReady()
      .then((ready) => {
        if (ready) {
          runPendingPaymentExpirySweep();
        }
      })
      .catch((err: unknown) => {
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
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
