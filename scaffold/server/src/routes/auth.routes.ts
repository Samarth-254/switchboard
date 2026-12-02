import { Router } from 'express';
import { callback, login, logout } from '../controllers/auth.controller.js';

export const authRoutes = Router();

authRoutes.get('/login', login);
authRoutes.get('/callback', callback);
authRoutes.post('/logout', logout);
