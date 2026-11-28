"use client";
import { useMemo, useState } from "react";
import {
  Activity, Bell, Ghost, Shield, Radio, Network, MessageSquare, Settings,
  Moon, Sun, Zap, Wifi, WifiOff, LockKeyhole, Route, RefreshCw, CircleHelp,
  Send, ChevronRight, ShieldCheck, AlertTriangle, Signal, Menu, X
} from "lucide-react";

type Theme = "day" | "night" | "haunted";
const nodes = [
  { id: "GN-ALPHA-01", name: "Command Node", state: "ONLINE", signal: 98, hops: 0, trusted: true },
  { id: "GN-BRAVO-02", name: "Relay · North", state: "ONLINE", signal: 86, hops: 1, trusted: true },
  { id: "GN-CHARLIE-03", name: "Field Unit 03", state: "DEGRADED", signal: 42, hops: 2, trusted: false },
  { id: "GN-DELTA-04", name: "Relay · East", state: "ONLINE", signal: 73, hops: 1, trusted: true },
];
const events = [
  { time: "22:41:18", kind: "ROUTE", node: "GN-BRAVO-02", text: "Alternate route selected for GN-CHARLIE-03", tone: "cyan" },
  { time: "22:40:52", kind: "SECURITY", node: "GN-ALPHA-01", text: "Message signature verified · Ed25519", tone: "green" },
  { time: "22:39:06", kind: "DELIVERY", node: "GN-DELTA-04", text: "Store-and-forward queue acknowledged", tone: "purple" },
  { time: "22:37:44", kind: "RADIO", node: "GN-CHARLIE-03", text: "Simulated LoRa link quality degraded", tone: "orange" },
];
export default function Home() {
  const [theme, setTheme] = useState<Theme>("haunted");
  const [tab, setTab] = useState("Overview");
  const [mobile, setMobile] = useState(false);
  const [message, setMessage] = useState("");
  const [sent, setSent] = useState(false);
  const online = nodes.filter(n => n.state === "ONLINE").length;
  const tabs = ["Overview", "Mesh Topology", "Messages", "Security", "Settings"];
  const subtitle = useMemo(() => ({
    Overview: "Your network at a glance",
    "Mesh Topology": "Neighbors, routes and simulated radio links",
    Messages: "Encrypted messaging · store and forward",
    Security: "Identity, trust and cryptographic protection",
    Settings: "Node and transport configuration",
  }[tab] ?? ""), [tab]);
  return <main className={`shell theme-${theme}`}>
    <div className="ambient ambient-one"/><div className="ambient ambient-two"/>
    <header className="topbar">
      <button className="brand" onClick={() => setTab("Overview")} aria-label="GhostNet home">
        <span className="brand-mark"><Ghost size={34}/></span>
        <span><strong>GHOSTNET</strong><small>◈ HAUNTED MESH CONSOLE ◈</small></span>
      </button>
      <div className="top-actions">
        <span className="live-pill"><i/> SIMULATION MODE</span>
        <div className="theme-switch">
          <button className={theme==="day"?"selected":""} onClick={()=>setTheme("day")}><Sun size={15}/> Day</button>
          <button className={theme==="night"?"selected":""} onClick={()=>setTheme("night")}><Moon size={15}/> Night</button>
          <button className={theme==="haunted"?"selected":""} onClick={()=>setTheme("haunted")}><Ghost size={15}/> Haunted</button>
        </div>
        <div className="profile"><span className="avatar">G</span><span>GN-ALPHA-01</span></div>
        <button className="icon-btn" aria-label="Notifications"><Bell size={18}/></button>
        <button className="menu-toggle" onClick={()=>setMobile(!mobile)} aria-label="Toggle navigation">{mobile?<X/>:<Menu/>}</button>
      </div>
    </header>
    <div className="layout">
      <aside className={`sidebar ${mobile?"open":""}`}>
        <div className="side-label">COMMAND CENTER</div>
        {tabs.map((item,i)=><button key={item} onClick={()=>{setTab(item);setMobile(false)}} className={`nav-item ${tab===item?"active":""}`}>
          {i===0?<Activity/>:i===1?<Network/>:i===2?<MessageSquare/>:i===3?<Shield/>:<Settings/>}
          <span>{item}</span>{tab===item&&<ChevronRight className="nav-arrow"/>}
        </button>)}
        <div className="side-card">
          <div className="side-card-icon"><Radio size={17}/></div>
          <b>RADIO LINK</b><span className="side-status">SIMULATED · ACTIVE</span>
          <div className="mini-meter"><i style={{width:"78%"}}/></div>
          <small>IN865 profile · listen-only safe default</small>
        </div>
        <div className="sidebar-bottom"><span className="green-dot"/> Local node operational <small>GhostNet build · Phase 8</small></div>
      </aside>
      <section className="content">
        <div className="page-heading">
          <div><div className="eyebrow">GHOSTNET / {tab.toUpperCase()}</div><h1>{tab==="Overview"?"Welcome back, Operator":tab}</h1><p>{subtitle}</p></div>
          <div className="heading-status"><span className="status-orb"/> NETWORK {online}/{nodes.length} NODES ONLINE</div>
        </div>
        <div className="notice"><CircleHelp size={16}/><span><b>Simulation preview:</b> the dashboard currently displays sample network telemetry. Connect real transport adapters to show live device state.</span></div>
        {tab==="Overview" && <>
          <div className="hero-grid">
            <div className="hero-card red"><div className="hero-icon"><Network/></div><div><span>ACTIVE MESH NODES</span><strong>{nodes.length.toString().padStart(2,"0")}</strong><small><i/> {online} online · 1 degraded</small></div><Network className="hero-watermark"/></div>
            <div className="hero-card purple"><div className="hero-icon"><LockKeyhole/></div><div><span>SECURITY STATUS</span><strong>GUARDED</strong><small><i/> AES-GCM · Ed25519 ready</small></div><ShieldCheck className="hero-watermark"/></div>
            <div className="hero-card orange"><div className="hero-icon"><Send/></div><div><span>QUEUED MESSAGES</span><strong>03</strong><small><i/> Store-and-forward enabled</small></div><MessageSquare className="hero-watermark"/></div>
          </div>
          <div className="section-title"><Zap size={19}/><h2>Live Mesh Activity</h2><span/></div>
          <div className="main-grid">
            <div className="panel activity-panel"><div className="panel-head"><div><h3>Network Event Feed</h3><p>Latest mesh events · simulated telemetry</p></div><span className="live-tag">● LIVE SIM</span></div>
              {events.map((e,i)=><div className="event-row" key={i}><span className={`event-icon ${e.tone}`}>{e.kind==="ROUTE"?<Route/>:e.kind==="SECURITY"?<ShieldCheck/>:e.kind==="DELIVERY"?<RefreshCw/>:<Radio/>}</span><div className="event-copy"><div><b>{e.kind}</b><small>{e.node}</small></div><p>{e.text}</p></div><time>{e.time}</time></div>)}
            </div>
            <div className="right-stack">
              <div className="panel health-panel"><div className="panel-head"><div><h3><Activity size={17}/> Network Health</h3><p>Aggregate simulated link quality</p></div></div><div className="health-score">84<span>/100</span></div><div className="health-track"><i/></div><div className="health-foot"><span>STABLE</span><span>Updated just now</span></div></div>
              <div className="panel transport-panel"><div className="panel-head"><div><h3><Radio size={17}/> Transport Status</h3><p>Available transport adapters</p></div></div><div className="transport-row"><span className="transport-icon"><Wifi/></span><div><b>LoRa Simulator</b><small>Virtual radio · IN865 profile</small></div><em>READY</em></div><div className="transport-row"><span className="transport-icon purple-icon"><Network/></span><div><b>Mesh Router</b><small>Multi-hop forwarding</small></div><em>ACTIVE</em></div></div>
            </div>
          </div>
          <div className="section-title second"><Signal size={19}/><h2>Mesh Nodes</h2><span/><button onClick={()=>setTab("Mesh Topology")}>View topology <ChevronRight size={15}/></button></div>
          <div className="panel node-panel"><div className="node-table-head"><span>NODE IDENTITY</span><span>STATUS</span><span>SIGNAL</span><span>HOPS</span><span>TRUST</span></div>
            {nodes.map(n=><div className="node-row" key={n.id}><div className="node-identity"><span className="node-avatar"><Radio size={17}/></span><span><b>{n.name}</b><small>{n.id}</small></span></div><span className={`node-state ${n.state.toLowerCase()}`}><i/>{n.state}</span><div className="signal-cell"><div className="signal-track"><i style={{width:`${n.signal}%`}}/></div><small>{n.signal}%</small></div><span className="hops">{n.hops}</span><span className={`trust ${n.trusted?"trusted":"unknown"}`}>{n.trusted?"TRUSTED":"UNVERIFIED"}</span></div>)}
          </div>
        </>}
        {tab==="Mesh Topology" && <div className="panel detail-panel"><h3>Mesh topology preview</h3><p>Logical topology for the simulator adapter. Links are illustrative and not evidence of physical RF connectivity.</p><div className="topology"><div className="topo-node central"><Network/><b>GN-ALPHA-01</b><small>Command</small></div><div className="topo-links"><i/><i/><i/></div><div className="topo-peers">{nodes.slice(1).map(n=><div className="topo-node" key={n.id}><Radio/><b>{n.id}</b><small>{n.name}</small><em>{n.signal}% link</em></div>)}</div></div></div>}
        {tab==="Messages" && <div className="panel detail-panel"><h3><LockKeyhole/> Secure message console</h3><p>Encryption primitives are available in <code>src/lib/security</code>. This UI composer is a local preview and does not transmit messages.</p><div className="composer"><label>DESTINATION NODE</label><select><option>GN-BRAVO-02 · Relay North</option><option>GN-DELTA-04 · Relay East</option></select><label>MESSAGE</label><textarea value={message} onChange={e=>{setMessage(e.target.value);setSent(false)}} placeholder="Write a message for the mesh…"/><button className="primary-btn" onClick={()=>{if(message.trim())setSent(true)}}><Send size={16}/> Preview message</button>{sent&&<div className="success-note">Preview created locally. No packet was transmitted.</div>}</div></div>}
        {tab==="Security" && <div className="security-grid"><div className="panel detail-panel"><h3><ShieldCheck/> Cryptographic protection</h3>{[["Node identity","Ed25519 + X25519","AVAILABLE"],["Message encryption","AES-256-GCM","AVAILABLE"],["Key derivation","HKDF-SHA-256","AVAILABLE"],["Replay protection","Sequence window","AVAILABLE"],["Peer authentication","Signed handshake","AVAILABLE"]].map(x=><div className="security-row" key={x[0]}><span><b>{x[0]}</b><small>{x[1]}</small></span><em>{x[2]}</em></div>)}</div><div className="panel detail-panel"><h3><Shield/> Trust registry</h3><p>Trust decisions are local to this browser session in the preview. The security library provides an in-memory NodeTrustManager.</p>{nodes.map(n=><div className="security-row" key={n.id}><span><b>{n.id}</b><small>{n.name}</small></span><em className={n.trusted?"trusted-text":"warning-text"}>{n.trusted?"TRUSTED":"UNKNOWN"}</em></div>)}</div></div>}
        {tab==="Settings" && <div className="panel detail-panel"><h3><Settings/> Console settings</h3><div className="security-row"><span><b>Visual theme</b><small>Choose the dashboard appearance</small></span><div className="theme-options">{(["day","night","haunted"] as Theme[]).map(t=><button className={theme===t?"chosen":""} key={t} onClick={()=>setTheme(t)}>{t}</button>)}</div></div><div className="security-row"><span><b>Transport mode</b><small>Hardware connection is not configured</small></span><em>SIMULATOR</em></div><div className="security-row"><span><b>Security module</b><small>Web Crypto API required · HTTPS in production</small></span><em>READY</em></div></div>}
        <footer>GHOSTNET <span>·</span> OFFLINE-FIRST MESH NETWORK <span>·</span> PHASE 8 SECURITY FOUNDATION</footer>
      </section>
    </div>
    <div className="corner-badge"><Shield size={17}/><span><b>GHOST PROTOCOL</b><small>SECURITY FOUNDATION ACTIVE</small></span></div>
  </main>;
}
