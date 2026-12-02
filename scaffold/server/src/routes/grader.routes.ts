import { Router } from 'express';
import { claim, reply, reset, snapshot } from '../controllers/grader.controller.js';
import { requireGraderToken } from '../middleware/graderToken.js';

export const graderRoutes = Router();

graderRoutes.use(requireGraderToken);
graderRoutes.post('/reset', reset);
graderRoutes.post('/reply', reply);
graderRoutes.post('/claim', claim);
graderRoutes.get('/snapshot', snapshot);
