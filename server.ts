import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { db, initSchema } from './src/server/db.ts';
import {
  createOutboundReportDeliveryTransport,
  startNotificationWorker,
  stopNotificationWorker,
} from './src/server/notifications.ts';
import {
  setReportDeliveryTransport,
  startReportScheduler,
  stopReportScheduler,
} from './src/server/reportScheduler.ts';
import { startRetentionScheduler, stopRetentionScheduler } from './src/server/retention.ts';
import { apiRouter } from './src/server/routes.ts';
import { seedInitialData } from './src/server/seed.ts';
import { smdrCollector } from './src/server/smdr/collector.ts';
import { startSmdrSimulator, stopSmdrSimulator } from './src/server/smdr/simulator.ts';

async function bootstrapServer() {
  initSchema();
  seedInitialData();
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
    // Non-fatal if another connection holds a read snapshot
  }

  const walCheckpointTimer = setInterval(() => {
    try {
      db.pragma('wal_checkpoint(PASSIVE)');
    } catch {
      // Ignore transient busy errors
    }
  }, 60_000);
  walCheckpointTimer.unref();

  // Start the built-in MiVoice Business SMDR TCP Simulator (unless disabled) & connect enabled TCP collectors
  if (process.env.SMDR_ENABLE_SIMULATOR !== 'false') {
    await startSmdrSimulator();
  }
  smdrCollector.startAll();
  startRetentionScheduler();
  setReportDeliveryTransport(createOutboundReportDeliveryTransport());
  startReportScheduler();
  startNotificationWorker();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  const rawPort = Number(process.env.PORT);
  const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 3000;
  const listenHost =
    process.env.SMDR_HTTP_HOST?.trim() || (process.env.NODE_ENV === 'production' ? '127.0.0.1' : '0.0.0.0');
  const isProd = process.env.NODE_ENV === 'production';
  const frameAncestors = process.env.SMDR_CSP_FRAME_ANCESTORS?.trim() || "'self'";

  // Security headers compatible with embedded iframes (never set X-Frame-Options)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (isProd) {
      res.setHeader(
        'Content-Security-Policy',
        [
          "default-src 'self'",
          "script-src 'self' 'unsafe-inline'",
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data: blob:",
          "font-src 'self' data:",
          "connect-src 'self'",
          "object-src 'none'",
          "base-uri 'self'",
          `frame-ancestors ${frameAncestors}`,
        ].join('; ')
      );
    }
    next();
  });

  app.use(express.json({ limit: '4mb' }));
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use('/api/v1', apiRouter);
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  if (isProd) {
    const distDir = path.resolve(process.cwd(), 'dist');
    const assetsDir = path.join(distDir, 'assets');
    const indexHtmlPath = path.join(distDir, 'index.html');

    if (fs.existsSync(assetsDir)) {
      app.use('/assets', express.static(assetsDir, { maxAge: '1y', immutable: true }));
    }
    app.use(express.static(distDir, { index: false }));
    app.get('*', (req, res) => {
      if (
        req.path.startsWith('/assets/') ||
        req.path.startsWith('/src/assets/') ||
        /\.(js|css|map|png|jpe?g|gif|webp|svg|ico|pdf|woff2?|ttf|eot|json)$/i.test(req.path)
      ) {
        res.status(404).json({ error: 'Static asset not found' });
        return;
      }
      if (!fs.existsSync(indexHtmlPath)) {
        res.status(503).json({
          error: 'Production frontend build is missing. Run "npm run build" before starting in production mode.',
        });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile(indexHtmlPath);
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false, allowedHosts: true },
      appType: 'spa',
    });
    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const result = await vite.transformRequest('/@vite/client');
        if (result?.code) {
          res
            .type('application/javascript')
            .send(
              result.code.replace(
                'transport.connect(createHMRHandler(handleMessage));',
                '/* HMR WebSocket disabled */'
              )
            );
          return;
        }
      } catch {
        // Fall back to default Vite middleware
      }
      next();
    });
    // Serve immutable font binaries and versioned pre-bundled deps with browser caching in dev
    // so repeated reloads don't burst uncached requests through the preview proxy.
    const fontsourceDir = path.resolve(process.cwd(), 'node_modules/@fontsource');
    if (fs.existsSync(fontsourceDir)) {
      const staticFonts = express.static(fontsourceDir, { maxAge: '7d', immutable: true });
      app.use('/node_modules/@fontsource', (req, res, next) => {
        if (/\.(woff2?|ttf)$/i.test(req.path)) {
          staticFonts(req, res, next);
          return;
        }
        next();
      });
    }
    app.use('/node_modules/.vite/deps', (req, res, next) => {
      if (typeof req.query.v === 'string' && req.query.v.length > 0) {
        const origSetHeader = res.setHeader.bind(res);
        res.setHeader = (name: string, value: number | string | readonly string[]) => {
          if (name.toLowerCase() === 'cache-control') {
            return origSetHeader(name, 'public, max-age=86400, immutable');
          }
          return origSetHeader(name, value);
        };
      }
      next();
    });
    app.use(vite.middlewares);
  }

  app.use(
    (
      err: unknown,
      req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (res.headersSent) {
        next(err);
        return;
      }
      if (err instanceof SyntaxError && 'body' in err) {
        res.status(400).json({ error: 'Invalid JSON request body.' });
        return;
      }
      const errObj = err as { name?: string; code?: string; message?: string; status?: number };
      if (errObj?.name === 'MulterError') {
        const message =
          errObj.code === 'LIMIT_FILE_SIZE'
            ? 'Uploaded file exceeds the allowed upload size limit.'
            : errObj.message || 'File upload failed.';
        res.status(400).json({ error: message });
        return;
      }
      const status =
        typeof errObj?.status === 'number' && Number.isInteger(errObj.status) && errObj.status >= 400 && errObj.status <= 599
          ? errObj.status
          : 500;
      console.error('Unhandled server error on', req.method, req.originalUrl, err);
      res.status(status).json({
        error: status >= 500 ? 'Internal server error' : errObj?.message || 'Request failed',
      });
    }
  );

  const httpServer = app.listen(port, listenHost, () => {
    console.log(`SMDR Insight server listening on http://${listenHost}:${port}`);
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(walCheckpointTimer);
    stopNotificationWorker();
    stopReportScheduler();
    stopRetentionScheduler();
    smdrCollector.stopAll();
    stopSmdrSimulator();
    const forceCloseTimer = setTimeout(() => {
      httpServer.closeAllConnections?.();
    }, 5000);
    forceCloseTimer.unref?.();
    httpServer.close(() => {
      clearTimeout(forceCloseTimer);
      try {
        db.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        // Ignore checkpoint error during shutdown
      }
      try {
        db.close();
      } catch {
        // Ignore if already closed
      }
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrapServer().catch((err) => {
  console.error('Failed to start SMDR Insight:', err);
  process.exit(1);
});
