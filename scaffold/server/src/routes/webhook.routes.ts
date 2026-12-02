import express, { Router } from 'express';
import { handlePigeonWebhook } from '../controllers/webhook.controller.js';

export const webhookRoutes = Router();

webhookRoutes.post(
  '/webhooks/pigeon',
  express.raw({ type: '*/*', limit: '100kb' }),
  handlePigeonWebhook,
);
