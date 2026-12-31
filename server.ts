import express from 'express';
import http from 'http';
import path from 'path';
import dotenv from 'dotenv';

dotenv.config({ override: true });

const PORT = Number(process.env.PORT) || 3000;
const bootstrapApp = express();

let activeExpressApp: express.Express | null = null;
let initError: Error | null = null;

// Quick health-check endpoint so container readiness probes succeed immediately
bootstrapApp.get('/api/health', (req, res, next) => {
  if (activeExpressApp) return next();
  res.status(200).json({ status: 'ok', initializing: true, timestamp: new Date().toISOString() });
});

const readyPromise = (async () => {
  try {
    const { expressApp } = await import('./src/api/expressApp.js');

    const distPath = path.join(process.cwd(), 'dist');
    const distIndexPath = path.join(distPath, 'index.html');
    const fs = await import('fs');
    const useBundledDist =
      process.env.NODE_ENV === 'production' ||
      (process.env.VITE_DEV_UNBUNDLED !== 'true' && fs.existsSync(distIndexPath));

    if (!useBundledDist) {
      const publicPath = path.join(process.cwd(), 'public');
      const devPublicStatic = express.static(publicPath, {
        maxAge: '1h',
        index: false,
      });
      expressApp.use((req, res, next) => {
        if (
          (req.method === 'GET' || req.method === 'HEAD') &&
          (req.path === '/manifest.json' ||
            /^\/(?:DIOMS-|DEPOTEL|assets\/).*\.(?:png|jpe?g|webp|svg|ico)$/i.test(req.path))
        ) {
          return devPublicStatic(req, res, next);
        }
        next();
      });
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      expressApp.use(vite.middlewares);
    } else {
      expressApp.use(
        express.static(distPath, {
          setHeaders: (res, filePath) => {
            const normalized = filePath.replace(/\\/g, '/');
            if (
              normalized.endsWith('/version.json') ||
              normalized.endsWith('/index.html') ||
              normalized.endsWith('/sw.js')
            ) {
              res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
            } else if (
              normalized.includes('/dist/assets/') &&
              !normalized.includes('/dist/assets/aistudio/') &&
              /\.(?:js|css)$/i.test(normalized)
            ) {
              res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            } else if (
              normalized.endsWith('/manifest.json') ||
              /\.(?:png|jpe?g|webp|svg|ico)$/i.test(normalized)
            ) {
              res.setHeader('Cache-Control', 'public, max-age=3600');
            }
          },
        })
      );
      expressApp.get('*', (_req, res) => {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
        res.sendFile(distIndexPath);
      });
    }

    activeExpressApp = expressApp;
    console.log(
      `Application routes initialized (${useBundledDist ? 'bundled-dist' : 'vite-dev'} mode).`
    );
  } catch (err: any) {
    initError = err instanceof Error ? err : new Error(String(err));
    console.error('Failed to initialize application middleware:', err);
  }
})();

// Hold non-health requests until initialization completes so initial page loads never fail
bootstrapApp.use(async (req, res, next) => {
  if (!activeExpressApp) {
    await readyPromise;
  }
  if (initError || !activeExpressApp) {
    res.status(500).send(`Server initialization error: ${initError?.message || 'Unknown error'}`);
    return;
  }
  activeExpressApp(req, res, next);
});

const server = http.createServer(bootstrapApp);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server listening immediately on http://0.0.0.0:${PORT}`);
});


