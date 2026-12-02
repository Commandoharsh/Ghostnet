"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  Activity, AlertTriangle, Bell, Ghost, MessageSquare, Moon, Network,
  Radio, ShieldCheck, Wifi, Zap, ArrowUpRight, RadioTower,
} from "lucide-react";

type Snapshot = {
  nodes: Array<{ id: string; label: string; status: string; transport: string }>;
  links: Array<{ source: string; target: string; quality: number }>;
  mode: string;
};

export default function Dashboard() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);

  useEffect(() => {
    fetch("/api/network", { cache: "no-store" })
      .then((response) => response.json())
      .then(setSnapshot)
      .catch(() => setSnapshot(null));
  }, []);

  return (
    <main className="app-shell halloween-theme">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark"><Ghost size={23} /></span>
          <div><b>ghostnet<span>.</span></b><small>THE NIGHT WATCH NETWORK</small></div>
        </div>

        <div className="workspace">
          <div className="workspace-orb"><Moon size={16} /></div>
          <div><b>Midnight operations</b><small>Halloween response zone · 31.10</small></div>
        </div>

        <p className="nav-label">COMMAND</p>
        <Link className="nav active" href="/"><Network size={17} /> Overview</Link>
        <Link className="nav" href="/messages"><MessageSquare size={17} /> Message center</Link>
        <div className="nav"><AlertTriangle size={17} /> Emergency feed <span className="nav-soon">SOON</span></div>
        <p className="nav-label nav-label-spaced">NETWORK</p>
        <div className="nav"><Radio size={17} /> Transport adapters</div>
        <div className="nav"><Wifi size={17} /> Network status</div>
        <div className="nav"><ShieldCheck size={17} /> Security</div>

        <div className="sidebar-bottom">
          <div className="moon-card"><span className="moon-emoji">🌙</span><div><b>Stay connected.</b><small>Even after dark.</small></div></div>
          <div className="side-note">OFFLINE-FIRST PROTOTYPE <span>●</span></div>
        </div>
      </aside>

      <section className="main-area">
        <header className="topbar">
          <span className="breadcrumb">GhostNet <i>/</i> <b>Overview</b></span>
          <div className="topbar-right"><span className="season-tag"><span>✦</span> HALLOWEEN EDITION</span><span className="simulation"><span className="pulse-dot" /> SIMULATION ENVIRONMENT</span></div>
        </header>

        <div className="content">
          <section className="hero-banner">
            <div className="hero-copy">
              <div className="hero-kicker"><span className="sparkle">✦</span> OCTOBER 31 · MIDNIGHT WATCH</div>
              <h1>Keep the signal<br /><em>alive after dark.</em></h1>
              <p>Your resilient network, watching over every connection when the lights go out.</p>
              <Link className="primary-link" href="/messages"><MessageSquare size={15} /> Open message center <ArrowUpRight size={14} /></Link>
            </div>
            <div className="haunted-art" aria-hidden="true">
              <div className="moon-glow" /><div className="moon-disc" />
              <div className="bat bat-one">✦</div><div className="bat bat-two">✧</div>
              <div className="haunted-tower"><span /><span /><span /><i /></div>
              <div className="pumpkin">🎃</div>
              <div className="hero-signal"><RadioTower size={18} /><span>LINK ACTIVE</span></div>
            </div>
            <div className="hero-bottom-line"><span>GHOSTNET // RESILIENT EMERGENCY COMMUNICATIONS</span><span>NO SIGNAL LEFT BEHIND <b>✦</b></span></div>
          </section>

          <div className="section-title-row"><div><small className="eyebrow">NIGHT WATCH / LIVE SNAPSHOT</small><h2>Network at a glance</h2></div><span className="last-updated"><span className="pulse-dot" /> LOCAL SIMULATOR DATA</span></div>

          <div className="stat-grid">
            <article className="stat stat-orange"><div className="stat-top"><small>Virtual nodes</small><span className="stat-icon"><Radio size={17} /></span></div><strong>{snapshot?.nodes.length ?? "—"}</strong><span>Nodes in the night watch</span></article>
            <article className="stat stat-purple"><div className="stat-top"><small>Simulated links</small><span className="stat-icon"><Network size={17} /></span></div><strong>{snapshot?.links.length ?? "—"}</strong><span>Virtual connections only</span></article>
            <article className="stat stat-green"><div className="stat-top"><small>Network mode</small><span className="stat-icon"><Activity size={17} /></span></div><strong className="stat-word">SIMULATED</strong><span>Local development environment</span></article>
            <Link href="/messages" className="stat stat-message"><div className="stat-top"><small>Message center</small><span className="stat-icon"><MessageSquare size={17} /></span></div><strong>Send a signal</strong><span>Compose · queue · sync <ArrowUpRight size={12} /></span></Link>
          </div>

          <section className="panel topology-panel">
            <div className="panel-heading"><div><small className="panel-kicker">THE HAUNTED GRID</small><h2>Virtual network topology</h2><p>Node inventory returned by the local simulator API.</p></div><span className="status-pill"><span className="pulse-dot" /> SIMULATION</span></div>
            <div className="node-grid">{(snapshot?.nodes ?? []).map((node) => <div className="node-card" key={node.id}><span className="node-icon"><Radio size={18} /></span><div><b>{node.label}</b><small>{node.id} · {node.transport}</small></div><span className={`node-state ${node.status}`}>{node.status}</span></div>)}</div>
            {!snapshot && <p className="empty">The night watch simulator is unavailable. The dashboard remains online.</p>}
            <div className="panel-footnote"><span>✦</span> Simulated topology · not physical radio links</div>
          </section>

          <section className="panel transport-panel">
            <div className="panel-heading"><div><small className="panel-kicker">WAYS THROUGH THE DARK</small><h2>Transport adapters</h2><p>Interchangeable paths for resilient communication.</p></div><span className="ghost-stamp">GHOSTNET / 010</span></div>
            <div className="transport-grid">{[["LoRa", "Long-range, low-bandwidth", "radio"], ["Wi-Fi / LAN", "Local IP networking", "wifi"], ["Bluetooth LE", "Nearby discovery", "bluetooth"], ["Ethernet", "Wired gateway link", "ethernet"]].map(([name, desc]) => <div className="transport-card" key={name}><span className="transport-icon"><Zap size={16} /></span><b>{name}</b><small>{desc}</small><label>ADAPTER PLANNED</label></div>)}</div>
          </section>

          <footer><span>GHOSTNET v0.2.0 <i>·</i> THE NIGHT WATCH EDITION</span><span><Bell size={13} /> Simulation only <b>✦</b></span></footer>
        </div>
      </section>
    </main>
  );
}
