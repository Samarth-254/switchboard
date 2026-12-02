import { useCallback, useEffect, useRef, useState } from 'react';

interface Me {
  sub: string;
  name: string;
  email: string;
  workspaces: { id: string; role: 'admin' | 'agent' }[];
}
interface Conv {
  contact: string;
  status: 'open' | 'closed';
  assignee: string | null;
  lastActivityAt: string;
  last: { text: string; direction: string; at: string } | null;
}
interface Msg {
  id: string;
  direction: 'in' | 'out';
  text: string;
  status?: 'queued' | 'sent' | 'delivered' | 'failed';
  at: string;
}

export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [workspace, setWorkspace] = useState('');
  const [convs, setConvs] = useState<Conv[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [thread, setThread] = useState<{ conv: Conv; msgs: Msg[] } | null>(null);
  const [text, setText] = useState('');
  const [notice, setNotice] = useState('');
  const [wsSeq, setWsSeq] = useState<number | null>(null);
  const seqRef = useRef<number>(0);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selected;

  useEffect(() => {
    fetch('/api/me')
      .then((r) => (r.status === 401 ? null : r.json()))
      .then((data: Me | null) => {
        setMe(data);
        if (data?.workspaces[0]) setWorkspace(data.workspaces[0].id);
      })
      .catch(() => setMe(null));
  }, []);

  const loadList = useCallback(async (ws: string, initWs = false) => {
    const res = await fetch(`/api/conversations?workspace=${encodeURIComponent(ws)}`);
    if (!res.ok) return;
    const data = (await res.json()) as { seq: number; conversations: Conv[] };
    setConvs(data.conversations);
    if (initWs) {
      seqRef.current = Math.max(seqRef.current, data.seq);
      setWsSeq(data.seq);
    }
  }, []);

  const loadThread = useCallback(async (ws: string, contact: string) => {
    const res = await fetch(
      `/api/conversations/${encodeURIComponent(contact)}/messages?workspace=${encodeURIComponent(ws)}`,
    );
    if (!res.ok) return;
    const data = (await res.json()) as { conversation: Conv; messages: Msg[] };
    setThread({ conv: data.conversation, msgs: data.messages });
  }, []);

  useEffect(() => {
    if (!workspace) return;
    setSelected(null);
    setThread(null);
    setWsSeq(null);
    seqRef.current = 0;
    void loadList(workspace, true);
  }, [workspace, loadList]);

  useEffect(() => {
    if (!workspace || !selected) return;
    setNotice('');
    void loadThread(workspace, selected);
  }, [workspace, selected, loadThread]);

  useEffect(() => {
    if (!workspace || wsSeq === null) return;
    let closed = false;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closed) return;
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      socket = new WebSocket(
        `${proto}//${location.host}/ws?workspace=${encodeURIComponent(workspace)}&after=${seqRef.current}`,
      );
      socket.onmessage = (ev) => {
        try {
          const frame = JSON.parse(String(ev.data)) as { seq?: number };
          if (typeof frame.seq === 'number' && frame.seq > seqRef.current) {
            seqRef.current = frame.seq;
          }
        } catch {
          // ignore malformed frame
        }
        void loadList(workspace);
        if (selectedRef.current) void loadThread(workspace, selectedRef.current);
      };
      socket.onclose = () => {
        if (!closed) timer = setTimeout(connect, 1000);
      };
    };

    connect();
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      if (socket) socket.close();
    };
  }, [workspace, wsSeq, loadList, loadThread]);

  const act = async (path: string, body?: unknown) => {
    if (!workspace || !selected) return;
    setNotice('');
    const res = await fetch(
      `/api/conversations/${encodeURIComponent(selected)}/${path}?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      },
    );
    if (path === 'claim' && res.status === 409) {
      setNotice('Already claimed');
      return;
    }
    await Promise.all([loadList(workspace), loadThread(workspace, selected)]);
  };

  const sendReply = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed) return;
    setText('');
    await act('reply', { text: trimmed, client_ref: crypto.randomUUID() });
  };

  const logout = async () => {
    await fetch('/auth/logout', { method: 'POST' });
    setMe(null);
  };

  if (me === undefined) return <div className="center">Loading…</div>;
  if (me === null) {
    return (
      <div className="center">
        <h1>Switchboard</h1>
        <a href="/auth/login">Sign in</a>
      </div>
    );
  }

  return (
    <>
      <header className="topbar">
        <strong>Switchboard</strong>
        <div className="topbar-right">
          <select value={workspace} onChange={(e) => setWorkspace(e.target.value)}>
            {me.workspaces.map((w) => (
              <option key={w.id} value={w.id}>{w.id}</option>
            ))}
          </select>
          <span>{me.name || me.email}</span>
          <button onClick={logout}>Logout</button>
        </div>
      </header>
      <div className="layout">
        <aside className="sidebar">
          {convs.map((c) => (
            <div
              key={c.contact}
              className={`conv-item${selected === c.contact ? ' active' : ''}`}
              onClick={() => setSelected(c.contact)}
            >
              <div className="conv-top">
                <span>{c.contact}</span>
                <span className="conv-meta">{c.status}</span>
              </div>
              <div className="conv-meta">Assignee: {c.assignee ?? 'unassigned'}</div>
              <div className="conv-last">{c.last?.text ?? ''}</div>
            </div>
          ))}
        </aside>
        <section className="main">
          {thread ? (
            <>
              <div className="main-header">
                <div>
                  <strong>{thread.conv.contact}</strong>{' '}
                  <span className="conv-meta">
                    ({thread.conv.status} · {thread.conv.assignee ?? 'unassigned'})
                  </span>
                  {notice && <span className="error"> · {notice}</span>}
                </div>
                <div className="actions">
                  <button onClick={() => act('claim')}>Claim</button>
                  <button onClick={() => act('release')}>Release</button>
                  <button onClick={() => act('close')}>Close</button>
                  <button onClick={() => act('reopen')}>Reopen</button>
                </div>
              </div>
              <div className="messages">
                {thread.msgs.map((m) => (
                  <div key={m.id} className={`msg ${m.direction}`}>
                    <div>{m.text}</div>
                    {m.direction === 'out' && m.status && (
                      <span className="badge">{m.status}</span>
                    )}
                  </div>
                ))}
              </div>
              <form className="reply-form" onSubmit={sendReply}>
                <input
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder="Type a reply…"
                />
                <button type="submit">Send</button>
              </form>
            </>
          ) : (
            <div className="center">Select a conversation</div>
          )}
        </section>
      </div>
    </>
  );
}
