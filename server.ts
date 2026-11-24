import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { handleApiV1Request } from './src/server/mpesaCore.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  const port = Number(process.env.port || process.env.PORT) || 3000;
  const host = (process.env.host || process.env.HOST || '0.0.0.0').trim();

  app.set('trust proxy', 1);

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
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
