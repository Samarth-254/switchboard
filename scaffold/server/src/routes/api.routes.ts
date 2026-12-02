import { Router } from 'express';
import {
  claim,
  close,
  list,
  messages,
  release,
  reopen,
  reply,
} from '../controllers/conversations.controller.js';
import { getMe } from '../controllers/me.controller.js';
import { requireMember, requireSession } from '../middleware/session.js';

export const apiRoutes = Router();

apiRoutes.use(requireSession);

apiRoutes.get('/me', getMe);
apiRoutes.get('/conversations', requireMember('query'), list);
apiRoutes.get('/conversations/:contact/messages', requireMember('query'), messages);
apiRoutes.post('/conversations/:contact/reply', requireMember('query'), reply);
apiRoutes.post('/conversations/:contact/claim', requireMember('query'), claim);
apiRoutes.post('/conversations/:contact/release', requireMember('query'), release);
apiRoutes.post('/conversations/:contact/close', requireMember('query'), close);
apiRoutes.post('/conversations/:contact/reopen', requireMember('query'), reopen);
