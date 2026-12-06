import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { initSchema } from './src/server/db.ts';
import { apiRouter } from './src/server/routes.ts';
import { seedInitialData } from './src/server/seed.ts';
import { smdrCollector } from './src/server/smdr/collector.ts';
import { startSmdrSimulator, stopSmdrSimulator } from './src/server/smdr/simulator.ts';

async function bootstrapServer() {
  initSchema();
  seedInitialData();

  // Start the built-in MiVoice Business SMDR TCP Simulator & connect enabled TCP collectors
  await startSmdrSimulator();
  smdrCollector.startAll();

  const app = express();
  const port = Number(process.env.PORT || 3000);

  app.use(express.json({ limit: '4mb' }));
  app.use('/api/v1', apiRouter);

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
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
    app.use(vite.middlewares);
  }

  const httpServer = app.listen(port, '0.0.0.0', () => {
    console.log(`SMDR Insight server listening on http://0.0.0.0:${port}`);
  });

  const shutdown = () => {
    smdrCollector.stopAll();
    stopSmdrSimulator();
    httpServer.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrapServer().catch((err) => {
  console.error('Failed to start SMDR Insight:', err);
  process.exit(1);
});
