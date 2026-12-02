import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { decryptNote, deriveWorkspaceKey, encryptNote } from './crypto';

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
interface NoteItem {
  id: string;
  author: string;
  ciphertext: string;
  iv: string;
  createdAt: string;
  plain?: string | null;
}

const fmtTime = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

const initials = (s: string) => s.replace(/[^a-zA-Z0-9]/g, '').slice(-2).toUpperCase() || '?';

export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [workspace, setWorkspace] = useState('');
  const [convs, setConvs] = useState<Conv[]>([]);
  const [filter, setFilter] = useState<'all' | 'open' | 'closed'>('all');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [thread, setThread] = useState<{ conv: Conv; msgs: Msg[] } | null>(null);
  const [text, setText] = useState('');
  const [notice, setNotice] = useState('');
  const [wsSeq, setWsSeq] = useState<number | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [cryptoKey, setCryptoKey] = useState<CryptoKey | null>(null);
  const [rawNotes, setRawNotes] = useState<NoteItem[]>([]);
  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [noteText, setNoteText] = useState('');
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

  useEffect(() => {
    if (!workspace) return;
    const saved = localStorage.getItem(`sb_note_key:${workspace}`) ?? '';
    setPassphrase(saved);
  }, [workspace]);

  useEffect(() => {
    if (!workspace || !passphrase) {
      setCryptoKey(null);
      return;
    }
    localStorage.setItem(`sb_note_key:${workspace}`, passphrase);
    let cancelled = false;
    void deriveWorkspaceKey(passphrase, workspace).then((k) => {
      if (!cancelled) setCryptoKey(k);
    });
    return () => { cancelled = true; };
  }, [workspace, passphrase]);

  useEffect(() => {
    let cancelled = false;
    if (!cryptoKey) {
      setNotes(rawNotes.map((n) => ({ ...n, plain: null })));
      return;
    }
    void Promise.all(
      rawNotes.map(async (n) => ({ ...n, plain: await decryptNote(cryptoKey, n.ciphertext, n.iv) })),
    ).then((decoded) => {
      if (!cancelled) setNotes(decoded);
    });
    return () => { cancelled = true; };
  }, [rawNotes, cryptoKey]);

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
    const [msgRes, noteRes] = await Promise.all([
      fetch(`/api/conversations/${encodeURIComponent(contact)}/messages?workspace=${encodeURIComponent(ws)}`),
      fetch(`/api/conversations/${encodeURIComponent(contact)}/notes?workspace=${encodeURIComponent(ws)}`),
    ]);
    if (msgRes.ok) {
      const data = (await msgRes.json()) as { conversation: Conv; messages: Msg[] };
      setThread({ conv: data.conversation, msgs: data.messages });
    }
    if (noteRes.ok) {
      const nData = (await noteRes.json()) as { notes: NoteItem[] };
      setRawNotes(nData.notes);
    }
  }, []);

  useEffect(() => {
    if (!workspace) return;
    setSelected(null);
    setThread(null);
    setRawNotes([]);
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
        } catch { /* ignore */ }
        void loadList(workspace);
        if (selectedRef.current) void loadThread(workspace, selectedRef.current);
      };
      socket.onclose = () => { if (!closed) timer = setTimeout(connect, 1000); };
    };
    connect();
    return () => { closed = true; if (timer) clearTimeout(timer); if (socket) socket.close(); };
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

  const saveNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspace || !selected || !cryptoKey || !noteText.trim()) return;
    const encrypted = await encryptNote(cryptoKey, noteText.trim());
    setNoteText('');
    await fetch(
      `/api/conversations/${encodeURIComponent(selected)}/notes?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(encrypted),
      },
    );
    await loadThread(workspace, selected);
  };

  const logout = async () => {
    await fetch('/auth/logout', { method: 'POST' });
    setMe(null);
  };

  const visibleConvs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return convs.filter((c) => {
      if (filter !== 'all' && c.status !== filter) return false;
      if (!q) return true;
      return c.contact.toLowerCase().includes(q) || (c.last?.text ?? '').toLowerCase().includes(q);
    });
  }, [convs, filter, search]);

  if (me === undefined) return <div className="center-card">Loading…</div>;
  if (me === null) {
    return (
      <div className="center-card">
        <div className="brand" style={{ justifyContent: 'center', marginBottom: 8 }}>
          <span className="brand-dot" /><span>Switchboard</span>
        </div>
        <p className="conv-meta">Shared team inbox for customer conversations</p>
        <a className="signin-btn" href="/auth/login">Sign in</a>
      </div>
    );
  }

  return (
    <>
      <header className="topbar">
        <div className="brand"><span className="brand-dot" /><span>Switchboard</span></div>
        <div className="topbar-right">
          <select value={workspace} onChange={(e) => setWorkspace(e.target.value)}>
            {me.workspaces.map((w) => <option key={w.id} value={w.id}>{w.id}</option>)}
          </select>
          <span className="user-chip">
            <span className="avatar avatar-sm">{(me.name || me.email).slice(0, 1).toUpperCase()}</span>
            {me.name || me.email}
          </span>
          <button className="btn-logout" onClick={logout}>Logout</button>
        </div>
      </header>
      <div className="layout">
        <aside className="sidebar">
          <div className="sidebar-head">
            <input
              className="search-input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter contacts or messages…"
            />
            <div className="filter-row">
              {(['all', 'open', 'closed'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  className={`filter-tab${filter === f ? ' active' : ''}`}
                  onClick={() => setFilter(f)}
                >
                  {f[0].toUpperCase() + f.slice(1)}
                </button>
              ))}
            </div>
          </div>
          <div className="conv-list">
            {visibleConvs.map((c) => (
              <div
                key={c.contact}
                className={`conv-item${selected === c.contact ? ' active' : ''}`}
                onClick={() => setSelected(c.contact)}
              >
                <span className="avatar">{initials(c.contact)}</span>
                <div className="conv-body">
                  <div className="conv-top">
                    <span>{c.contact}</span>
                    <span className={`pill pill-${c.status}`}>{c.status}</span>
                  </div>
                  <div className="conv-meta">{c.assignee ?? 'unassigned'} · {fmtTime(c.lastActivityAt)}</div>
                  <div className="conv-last">{c.last?.text ?? ''}</div>
                </div>
              </div>
            ))}
          </div>
        </aside>
        <section className="main">
          {thread ? (
            <>
              <div className="main-header">
                <div className="header-contact">
                  <span className="avatar">{initials(thread.conv.contact)}</span>
                  <div>
                    <strong>{thread.conv.contact}</strong>{' '}
                    <span className={`pill pill-${thread.conv.status}`}>{thread.conv.status}</span>{' '}
                    <span className="conv-meta">· {thread.conv.assignee ?? 'unassigned'}</span>
                    {notice && <span className="error">{notice}</span>}
                  </div>
                </div>
                <div className="actions">
                  <button className="btn-primary" onClick={() => act('claim')}>Claim</button>
                  <button onClick={() => act('release')}>Release</button>
                  <button onClick={() => act('close')}>Close</button>
                  <button onClick={() => act('reopen')}>Reopen</button>
                </div>
              </div>
              <div className="messages">
                {thread.msgs.map((m) => (
                  <div key={m.id} className={`msg ${m.direction}`}>
                    <div>{m.text}</div>
                    <div className="msg-footer">
                      <span>{fmtTime(m.at)}</span>
                      {m.direction === 'out' && m.status && (
                        <span className={`badge badge-${m.status}`}>{m.status}</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              <form className="reply-form" onSubmit={sendReply}>
                <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Type a reply…" />
                <button className="btn-primary" type="submit">Send</button>
              </form>
            </>
          ) : (
            <div className="empty-pane">Select a conversation from the left</div>
          )}
        </section>
        <aside className="notes-pane">
          <div className="notes-head">
            <div className="notes-title">🔒 Private Notes (E2E)</div>
            <div className="key-row">
              <input
                type="password"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                placeholder="Workspace encryption key…"
              />
            </div>
          </div>
          {selected ? (
            <>
              <div className="notes-list">
                {notes.map((n) => (
                  <div key={n.id} className={`note-card${n.plain == null ? ' locked' : ''}`}>
                    <div className="note-meta">
                      <span>{n.author}</span>
                      <span>{fmtTime(n.createdAt)}</span>
                    </div>
                    <div>{n.plain ?? 'Encrypted (enter workspace key to decrypt)'}</div>
                  </div>
                ))}
                {notes.length === 0 && (
                  <div className="conv-meta">No private notes yet.</div>
                )}
              </div>
              <form className="notes-form" onSubmit={saveNote}>
                <textarea
                  value={noteText}
                  onChange={(e) => setNoteText(e.target.value)}
                  placeholder={cryptoKey ? 'Add an encrypted note…' : 'Set workspace key above first…'}
                  disabled={!cryptoKey}
                />
                <button className="btn-primary" type="submit" disabled={!cryptoKey}>
                  Save Encrypted Note
                </button>
              </form>
            </>
          ) : (
            <div className="empty-pane">Open a conversation to view private notes</div>
          )}
        </aside>
      </div>
    </>
  );
}
