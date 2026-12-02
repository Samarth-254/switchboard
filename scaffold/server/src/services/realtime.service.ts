import type { Server } from 'node:http';
import type { Db } from 'mongodb';
import { WebSocket, WebSocketServer } from 'ws';
import { countersCollection, eventsCollection } from '../models/collections.js';
import { getRedis } from '../redis.js';
import { loadSession } from './auth.service.js';

interface ClientState {
  ws: WebSocket;
  workspace: string;
  lastSeq: number;
  running: boolean;
  again: boolean;
  alive: boolean;
  closed: boolean;
}

export function attachWebSocket(server: Server, db: Db): void {
  const wss = new WebSocketServer({ noServer: true });
  const clientsByWorkspace = new Map<string, Set<ClientState>>();

  const sub = getRedis().duplicate();
  sub.on('error', (err) => {
    console.error('ws redis subscriber error:', err);
  });
  void sub.psubscribe('sb:ws:*');

  const drain = async (state: ClientState): Promise<void> => {
    if (state.closed || state.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    if (state.running) {
      state.again = true;
      return;
    }
    state.running = true;
    try {
      do {
        state.again = false;
        while (!state.closed && state.ws.readyState === WebSocket.OPEN) {
          const events = await eventsCollection<{ seq: number; frame: unknown }>(db)
            .find({ workspace: state.workspace, seq: { $gt: state.lastSeq } })
            .sort({ seq: 1 })
            .limit(200)
            .toArray();

          for (const ev of events) {
            if (state.closed || state.ws.readyState !== WebSocket.OPEN) {
              break;
            }
            if (ev.seq <= state.lastSeq) {
              continue;
            }
            state.ws.send(JSON.stringify(ev.frame));
            state.lastSeq = ev.seq;
          }

          if (events.length < 200) {
            break;
          }
        }
      } while (state.again && !state.closed && state.ws.readyState === WebSocket.OPEN);
    } catch (err) {
      console.error('ws drain error:', err);
    } finally {
      state.running = false;
    }
  };

  sub.on('pmessage', (_pattern, channel) => {
    try {
      const workspace = channel.startsWith('sb:ws:')
        ? channel.slice('sb:ws:'.length)
        : '';
      if (!workspace) return;
      const set = clientsByWorkspace.get(workspace);
      if (!set) return;
      for (const state of set) {
        void drain(state);
      }
    } catch (err) {
      console.error('ws pmessage error:', err);
    }
  });

  wss.on('connection', (ws: WebSocket, workspace: string, initialSeq: number) => {
    const state: ClientState = {
      ws,
      workspace,
      lastSeq: initialSeq,
      running: false,
      again: false,
      alive: true,
      closed: false,
    };

    let set = clientsByWorkspace.get(workspace);
    if (!set) {
      set = new Set();
      clientsByWorkspace.set(workspace, set);
    }
    set.add(state);

    const safetyTimer = setInterval(() => {
      void drain(state);
    }, 2000);

    const heartbeatTimer = setInterval(() => {
      try {
        if (!state.alive) {
          ws.terminate();
          return;
        }
        state.alive = false;
        ws.ping();
      } catch {
        // ignore ping errors on closing sockets
      }
    }, 30_000);

    const cleanup = () => {
      if (state.closed) return;
      state.closed = true;
      clearInterval(safetyTimer);
      clearInterval(heartbeatTimer);
      const wsSet = clientsByWorkspace.get(workspace);
      if (wsSet) {
        wsSet.delete(state);
        if (wsSet.size === 0) {
          clientsByWorkspace.delete(workspace);
        }
      }
    };

    ws.on('pong', () => {
      state.alive = true;
    });
    ws.on('message', () => {
      // Client messages are ignored.
    });
    ws.on('close', cleanup);
    ws.on('error', cleanup);

    void drain(state);
  });

  server.on('upgrade', async (req, socket, head) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== '/ws') {
        socket.destroy();
        return;
      }

      const session = await loadSession(req);
      if (!session) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      const workspace = url.searchParams.get('workspace');
      if (!workspace || !session.workspaces.some((w) => w.id === workspace)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      const afterParam = url.searchParams.get('after');
      let initialSeq: number;
      if (afterParam !== null && /^\d+$/.test(afterParam)) {
        initialSeq = Number(afterParam);
      } else {
        const counter = await countersCollection<{ _id: string; seq: number }>(db).findOne(
          { _id: workspace },
          { projection: { seq: 1 } },
        );
        initialSeq = counter?.seq ?? 0;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, workspace, initialSeq);
      });
    } catch (err) {
      console.error('ws upgrade error:', err);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
  });
}
