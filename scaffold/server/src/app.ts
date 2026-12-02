import express from 'express';
import { errorHandler } from './middleware/errorHandler.js';
import { apiRoutes } from './routes/api.routes.js';
import { authRoutes } from './routes/auth.routes.js';
import { graderRoutes } from './routes/grader.routes.js';
import { healthRoutes } from './routes/health.routes.js';
import { webhookRoutes } from './routes/webhook.routes.js';

export function createApp() {
  const app = express();
  app.locals.ready = false;

  app.use(webhookRoutes);
  app.use(express.json({ limit: '100kb' }));
  app.use('/auth', authRoutes);
  app.use('/api', apiRoutes);
  app.use('/__grader', graderRoutes);
  app.use(healthRoutes);
  app.use(errorHandler);

  return app;
}
