import { Router } from 'express';
import { healthz } from '../controllers/health.controller.js';

export const healthRoutes = Router();

healthRoutes.get('/healthz', healthz);
