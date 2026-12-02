"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, Ghost, MessageSquare, Moon, RefreshCw, Send, ShieldAlert, Sparkles } from "lucide-react";
import { enqueueMessage, getQueuedMessages, syncOutbox, type QueuedMessage } from "../../src/lib/offline/outbox";

type Message = QueuedMessage & { status?: string; classification?: string };

export default function MessagesPage() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [body, setBody] = useState("");
  const [priority, setPriority] = useState<"critical" | "high" | "normal">("normal");
  const [status, setStatus] = useState("Loading local message store…");
  const [busy, setBusy] = useState(false);

  async function refresh() {
    const local = await getQueuedMessages();
    let remote: Message[] = [];
    try {
      const response = await fetch("/api/messages", { cache: "no-store" });
      if (response.ok) { const data = await response.json(); remote = data.messages ?? []; }
      setStatus(navigator.onLine ? "Server reachable · local outbox retained" : "Offline · messages remain on this device");
    } catch { setStatus("Offline or server unavailable · local outbox active"); }
    const byId = new Map<string, Message>();
    [...remote, ...local].forEach((message) => byId.set(message.id, message));
    setMessages([...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  }

  useEffect(() => {
    void refresh();
    const onOnline = () => { void runSync(); };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, []);

  async function sendMessage() {
    if (!body.trim()) return;
    const message: QueuedMessage = {
      id: crypto.randomUUID(),
      senderId: process.env.NEXT_PUBLIC_GHOSTNET_NODE_ID || "GN-LOCAL-001",
      destinationId: "broadcast",
      body: body.trim(),
      priority,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      state: "queued",
    };
    await enqueueMessage(message);
    setBody("");
    setStatus("Saved to this device before network transmission.");
    await refresh();
    if (navigator.onLine) await runSync();
  }

  async function runSync() {
    if (busy || !navigator.onLine) return;
    setBusy(true);
    try {
      const result = await syncOutbox();
      setStatus(`Sync complete · ${result.sent} sent · ${result.pending} pending · ${result.failed} failed`);
    } finally { setBusy(false); await refresh(); }
  }

  const pending = useMemo(() => messages.filter((message) => message.state === "queued" || message.state === "failed").length, [messages]);

  return (
    <main className="message-page halloween-theme">
      <header className="message-top"><Link href="/" className="back-link"><ArrowLeft size={16} /> Back to the night watch</Link><div className="message-top-right"><span className="season-tag"><Sparkles size={12} /> HALLOWEEN EDITION</span><span className="simulation">OFFLINE-FIRST MESSAGE CENTER</span></div></header>
      <section className="message-wrap">
        <div className="message-hero">
          <div><small className="eyebrow"><span>✦</span> MIDNIGHT TRANSMISSION</small><h1>Send a signal<br /><em>through the silence.</em></h1><p>Compose a message. GhostNet saves it locally before attempting to sync.</p></div>
          <div className="message-ghost" aria-hidden="true"><div className="message-moon" /><Ghost size={100} strokeWidth={1.15} /><span>BOO—T NOT LOST</span></div>
        </div>

        <div className="notice"><ShieldAlert size={18} /><span><b>Prototype limitation:</b> Sync currently posts to this application's API. It does not transmit through physical radio hardware.</span></div>

        <section className="compose-panel">
          <div className="compose-heading"><div><span className="compose-icon"><MessageSquare size={17} /></span><div><h2>Compose transmission</h2><p>Your message is stored on this device first.</p></div></div><span className="local-badge"><span className="pulse-dot" /> LOCAL OUTBOX</span></div>
          <label className="field-label" htmlFor="message-body">MESSAGE CONTENT</label>
          <textarea id="message-body" value={body} onChange={(event) => setBody(event.target.value)} placeholder="Type your emergency or network message…" maxLength={2000} />
          <div className="compose-actions"><label className="priority-select-label">PRIORITY<select value={priority} onChange={(event) => setPriority(event.target.value as typeof priority)}><option value="critical">Critical</option><option value="high">High</option><option value="normal">Normal</option></select></label><span className="character-count">{body.length}/2000</span><button className="primary-button" onClick={sendMessage} disabled={!body.trim()}><Send size={15} /> Save and send</button></div>
        </section>

        <section className="message-list-panel">
          <div className="list-heading"><div><small className="panel-kicker">RECENT TRANSMISSIONS</small><h2>Message history</h2><p>{status}</p></div><div className="list-heading-actions"><span className="pending-count">{pending} pending</span><button className="secondary-button" onClick={runSync} disabled={busy || !navigator.onLine}><RefreshCw size={14} className={busy ? "spin" : ""} /> Sync outbox</button></div></div>
          {messages.length ? messages.map((message) => <article className="message-row" key={message.id}><span className="message-symbol"><MessageSquare size={17} /></span><div className="message-copy"><div><b>{message.senderId}</b><time>{new Date(message.createdAt).toLocaleString()}</time></div><p>{message.body}</p><small>{message.destinationId} · expires {new Date(message.expiresAt).toLocaleString()}</small></div><span className={`priority ${message.priority}`}>{message.priority}</span><span className="delivery-state">{message.state}</span></article>) : <div className="empty-message"><span>👻</span><b>No transmissions yet</b><p>It's quiet out there. Compose a message to start the local outbox.</p></div>}
        </section>
        <footer><span>GHOSTNET v0.2.0 <i>·</i> MIDNIGHT MESSAGE SERVICE</span><span><Moon size={13} /> Messages stay local until sync <b>✦</b></span></footer>
      </section>
    </main>
  );
}
