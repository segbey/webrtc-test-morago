import { useEffect, useMemo, useRef, useState } from "react";
import { Client } from "@stomp/stompjs";
import type { IMessage } from "@stomp/stompjs";
import SockJS from "sockjs-client";

const API_BASE = (import.meta.env.VITE_API_BASE ?? "/").replace(/\/+$/, "");
const WS_URL: string | undefined = import.meta.env.VITE_WS_URL;
const WS_PATH: string = import.meta.env.VITE_WS_PATH ?? "/ws-native";

// ======= configurable ICE servers (add your TURN here) =======
const ICE_SERVERS: RTCConfiguration["iceServers"] = [
  { urls: "stun:stun.l.google.com:19302" },
  // { urls: ["turn:turn.yourdomain.com:3478"], username: "user", credential: "pass" },
];

function makeClient(token: string) {
  const withToken = (u: string) => {
    const sep = u.includes("?") ? "&" : "?";
    return `${u}${sep}token=${encodeURIComponent(token)}`;
  };

  const cfg: Partial<Client> =
    WS_URL
      ? { brokerURL: withToken(WS_URL) }
      : WS_PATH === "/ws"
        ? { webSocketFactory: () => new SockJS(withToken(WS_PATH)) }
        : { webSocketFactory: () => new WebSocket(withToken(WS_PATH)) };

  const client = new Client({
    reconnectDelay: 5000,
    heartbeatIncoming: 10000,
    heartbeatOutgoing: 10000,
    // debug: (m) => console.log("[STOMP]", m),
    connectHeaders: token ? { Authorization: `Bearer ${token}` } : {},
    ...cfg,
  });

  return client;
}

// ======= token utils =======

type TokenMeta = {
  sub?: string;
  tokenType?: string;
  exp?: number;
  expiresAt?: Date;
  expired: boolean;
};

function decodeToken(token: string): TokenMeta | null {
  if (!token) return null;
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const data = JSON.parse(atob(padded));
    const exp = typeof data.exp === "number" ? data.exp : undefined;
    const expiresAt = exp ? new Date(exp * 1000) : undefined;
    const expired = expiresAt ? expiresAt.getTime() <= Date.now() : false;
    return {
      sub: data.sub ?? data.id ?? undefined,
      tokenType: data.token_type ?? data.tokenType ?? undefined,
      exp,
      expiresAt,
      expired,
    };
  } catch {
    return null;
  }
}

// ======= signaling payloads =======
// NOTE: backend may send callId as number; accept both
type SigMsg =
  | { type: "OFFER" | "ANSWER"; callId: string | number; fromUserId: string; toUserId: string; sdp: RTCSessionDescriptionInit }
  | { type: "ICE_CANDIDATE"; callId: string | number; fromUserId: string; toUserId: string; candidate: RTCIceCandidateInit }
  | { type: string; callId: string | number; [k: string]: unknown };

export default function WebRtcAVTest() {
  // basics
  const [token, setToken] = useState<string>(() => localStorage.getItem("token") ?? "");
  const [me, setMe] = useState<string>("");
  const [peerId, setPeerId] = useState<string>("");
  const [peerUsername, setPeerUsername] = useState<string>("");
  const [themeId, setThemeId] = useState<string>("1");
  const [callId, setCallId] = useState<string>("");
  const [connected, setConnected] = useState(false);
  const stompRef = useRef<Client | null>(null);

  // media / WebRTC
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const hasRemoteRef = useRef(false);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);      // remote ICE queue (before remoteDescription)
  const outgoingIceRef = useRef<RTCIceCandidateInit[]>([]);     // local ICE queue (before callId/peer known)
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);

  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);

  // logs
  const [log, setLog] = useState<string[]>([]);
  const logLine = (s: string) => setLog((list) => [...list, `[${new Date().toLocaleTimeString()}] ${s}`]);
  const tokenMeta = useMemo(() => decodeToken(token), [token]);

  // auto-fill me from JWT if present
  useEffect(() => {
    if (!me && tokenMeta?.sub) {
      setMe(String(tokenMeta.sub));
    }
  }, [me, tokenMeta]);

  // token persistence
  useEffect(() => {
    if (token) localStorage.setItem("token", token);
  }, [token]);

  // ======= Connect / Disconnect =======
  const connect = () => {
    if (!token) {
      alert("Paste a JWT access token first (from /auth/login).");
      return;
    }
    if (tokenMeta?.expired) {
      logLine("Token appears expired; refresh it before connecting.");
      return;
    }
    if (!tokenMeta?.sub) {
      logLine("Token payload missing subject/username; backend may reject the WS handshake.");
    }
    const client = makeClient(token);
    stompRef.current = client;
    client.onConnect = () => {
      setConnected(true);
      logLine("STOMP connected");

      client.subscribe("/user/queue/call-notifications", onCallNotif);

      // Wrap webrtc subscriber to log raw payload *and* then process
      client.subscribe("/user/queue/webrtc-signals", (msg) => {
        try {
          const body = typeof msg.body === "string" ? msg.body : "";
          logLine("raw webrtc: " + body.slice(0, 400));
        } catch {}
        onSignal(msg);
      });
    };
    client.onStompError = (frame) => logLine("STOMP error: " + (frame.headers["message"] ?? ""));
    client.onWebSocketClose = () => setConnected(false);
    client.activate();
  };

  const disconnect = () => {
    stompRef.current?.deactivate();
    stompRef.current = null;
    setConnected(false);
    logLine("Disconnected");
  };

  // ======= Publish helper =======
  const send = (dest: string, body: unknown) => {
    stompRef.current?.publish({
      destination: `/app${dest}`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  };

  // ======= Outgoing ICE buffer flush =======
  const flushOutgoingIce = () => {
    if (!callId || !peerUsername) return;
    const batch = outgoingIceRef.current.splice(0);
    if (batch.length) {
      logLine(`flushing ${batch.length} buffered ICE`);
      for (const candidate of batch) {
        send("/webrtc.ice", {
          type: "ICE_CANDIDATE",
          callId,
          fromUserId: me,
          toUserId: peerUsername,
          candidate,
        });
      }
    }
  };

  // ======= REST: create call =======
  const createCall = async () => {
    if (!token) return alert("Need token");
    if (!peerId) return alert("Set translatorId before creating a call");
    const recipientId = Number(peerId);
    if (Number.isNaN(recipientId)) return alert("translatorId must be numeric");

    const themeValue = Number(themeId);
    const payload: Record<string, unknown> = { recipientId };
    if (!Number.isNaN(themeValue)) payload.themeId = themeValue;

    const res = await fetch(`${API_BASE}/call/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      logLine(`createCall failed: ${res.status}`);
      return;
    }

    const data = await res.json();
    const id = data?.id ?? data?.callId ?? callId;
    if (id) {
      setCallId(String(id));
      setTimeout(flushOutgoingIce, 0);
    }

    if (!peerUsername) {
      const recipient =
        data?.recipientId ??
        data?.recipientUsername ??
        data?.recipient?.username ??
        data?.recipient?.phoneNumber ??
        data?.translatorPhone;
      if (recipient) {
        setPeerUsername(String(recipient));
        setTimeout(flushOutgoingIce, 0);
      }
    }
    logLine(`Call created: ${id}`);
    logLine("Translator should get INCOMING_CALL");
  };

  // ======= Call actions =======
  const accept = () => send("/call.accept", { callId });
  const reject = () => send("/call.reject", { callId, reason: "busy" });
  const end = () => {
    send("/call.end", { callId });
    teardownPc();
    stopMedia();
  };

  // ======= Media control =======
  const startMedia = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
      localStreamRef.current = stream;
      attachLocalStream(stream);
      if (pcRef.current) addLocalTracksToPc(pcRef.current, stream);
      logLine("Media started (camera + mic)");
    } catch (err: any) {
      logLine("getUserMedia error: " + (err?.message ?? String(err)));
    }
  };

  const stopMedia = () => {
    localStreamRef.current?.getTracks().forEach((t) => t.stop());
    localStreamRef.current = null;
    if (localVideoRef.current) localVideoRef.current!.srcObject = null;
    logLine("Media stopped");
  };

  const toggleAudio = () => {
    const tracks = localStreamRef.current?.getAudioTracks() ?? [];
    tracks.forEach((t) => (t.enabled = !t.enabled));
    logLine(`Audio ${tracks[0]?.enabled ? "unmuted" : "muted"}`);
  };

  const toggleVideo = () => {
    const tracks = localStreamRef.current?.getVideoTracks() ?? [];
    tracks.forEach((t) => (t.enabled = !t.enabled));
    logLine(`Video ${tracks[0]?.enabled ? "on" : "off"}`);
  };

  const unmuteRemote = () => {
    const v = remoteVideoRef.current;
    if (v) {
      v.muted = false;
      v.play().catch(() => {});
      logLine("Remote unmuted");
    }
  };

  const attachLocalStream = (stream: MediaStream) => {
    const v = localVideoRef.current;
    if (v) {
      v.srcObject = stream;
      const playIfNeeded = async () => {
        try { await v.play(); } catch {}
      };
      v.onloadedmetadata = playIfNeeded;
    }
  };

  const addLocalTracksToPc = (pc: RTCPeerConnection, stream: MediaStream) => {
    const senders = pc.getSenders();
    const have = new Set(senders.map((s) => s.track?.kind));
    for (const track of stream.getTracks()) {
      if (have.has(track.kind)) {
        const sender = senders.find((s) => s.track?.kind === track.kind);
        if (sender) sender.replaceTrack(track);
      } else {
        pc.addTrack(track, stream);
      }
    }
  };

  // ======= Signaling handlers =======
  const onCallNotif = (msg: IMessage) => {
    const payload = safeParse<any>(msg.body);
    if (!payload) return;
    if (payload.callId !== undefined) {
      setCallId(String(payload.callId));
      setTimeout(flushOutgoingIce, 0);
    }
    const other =
      payload.otherParticipant ??
      (payload.callerId === me ? payload.recipientId : payload.callerId) ??
      payload.callerId ??
      payload.recipientId;
    if (other && typeof other === "string") {
      setPeerUsername(other);
      setTimeout(flushOutgoingIce, 0);
    }
    logLine(`CALL NOTIF: ${payload.type} ${payload.callId ?? ""}`);
  };

  const onSignal = async (msg: IMessage) => {
    const payload = safeParse<SigMsg>(msg.body);
    if (!payload) return;

    // Also log the parsed payload for easier debugging
    try {
      logLine("parsed webrtc: " + JSON.stringify(payload).slice(0, 400));
    } catch {}

    // normalize callId from server (string | number) to string for comparison
    const payloadCallId = String((payload as any).callId);

    // Latch callId from the first incoming signal if we don't have one yet
    if (!callId && payloadCallId) {
      setCallId(payloadCallId);
      setTimeout(flushOutgoingIce, 0);
      logLine(`latched callId from signal: ${payloadCallId}`);
    }

    // If we already have a callId, ignore different calls
    if (callId && payloadCallId !== callId) {
      logLine(`ignoring signal for other call: got=${payloadCallId} mine=${callId}`);
      return;
    }

    logLine(`Signal received: type=${payload.type}, callId=${payloadCallId}`);

    switch (payload.type) {
      case "OFFER": {
        // Latch peer from sender of OFFER if we don't have it
        if (!peerUsername && (payload as any).fromUserId) {
          setPeerUsername((payload as any).fromUserId);
          setTimeout(flushOutgoingIce, 0);
          logLine(`latched peer from OFFER: ${(payload as any).fromUserId}`);
        }

        logLine(`OFFER received (call=${payloadCallId}, from=${payload.fromUserId})`);
        const pc = ensurePc();

        // Ensure callee has local media BEFORE answering (so SDP is sendrecv)
        if (!localStreamRef.current) {
          await startMedia().catch(() => logLine("callee: media permission not granted"));
        }
        if (localStreamRef.current) addLocalTracksToPc(pc, localStreamRef.current);

        // 🔎 Callee-side diagnostics
        try {
          const snd = pc.getSenders().filter(s => s.track);
          logLine("callee senders: " + snd.map(s => `${s.track?.kind}:${s.track?.enabled}`).join(","));
          const xcv = pc.getTransceivers();
          logLine("callee xcvrs: " + xcv.map(t =>
            `${t.mid ?? "?"}/${t.receiver.track?.kind ?? "?"}:${t.direction}`
          ).join(","));
        } catch {}

        await pc.setRemoteDescription(payload.sdp);
        hasRemoteRef.current = true;
        await drainIce(pc);

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);

        const targetUser = peerUsername || (payload as any).fromUserId;
        if (!targetUser) {
          logLine("Cannot reply with ANSWER because peer username is unknown.");
          return;
        }

        send("/webrtc.answer", {
          type: "ANSWER",
          callId: payloadCallId,
          fromUserId: me,
          toUserId: targetUser,
          sdp: answer,
        });
        logLine("ANSWER sent");
        break;
      }

      case "ANSWER": {
        logLine(`ANSWER received (call=${payloadCallId}, from=${payload.fromUserId})`);
        const pc = ensurePc();
        await pc.setRemoteDescription(payload.sdp);
        hasRemoteRef.current = true;
        await drainIce(pc);
        logLine("ANSWER set");

        // 🛠 If remote tracks don't show up quickly, try a polite renegotiation
        setTimeout(async () => {
          const haveRemote = pc.getReceivers().some(r => r.track && r.track.readyState === "live");
          if (!haveRemote) {
            logLine("No remote tracks after ANSWER; trying renegotiation");
            const offer = await pc.createOffer({ iceRestart: false });
            await pc.setLocalDescription(offer);
            send("/webrtc.offer", {
              type: "OFFER",
              callId: payloadCallId,
              fromUserId: me,
              toUserId: peerUsername,
              sdp: offer,
            });
          }
        }, 1500);

        break;
      }

      case "ICE_CANDIDATE": {
        const pc = ensurePc();
        logLine(`ICE received (call=${payloadCallId})`);
        if (!hasRemoteRef.current) {
          pendingIceRef.current.push(payload.candidate);
          logLine(`queued ICE (${pendingIceRef.current.length} pending)`);
        } else {
          try {
            await pc.addIceCandidate(payload.candidate);
          } catch (err) {
            logLine("addIce error " + err);
          }
        }
        break;
      }

      default:
        logLine(`Signal received: ${payload.type}`);
    }
  };

  // ======= Start WebRTC (caller) =======
  const startOffer = async () => {
    if (!callId) return logLine("Set callId before sending an OFFER.");
    if (!peerUsername) return logLine("Set peer username (phone) before sending an OFFER.");

    const pc = ensurePc(true);

    // Ensure local media is present before creating the offer (so m-lines are correct)
    if (!localStreamRef.current) {
      await startMedia();
    }
    if (localStreamRef.current) addLocalTracksToPc(pc, localStreamRef.current);

    const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true });
    await pc.setLocalDescription(offer);
    send("/webrtc.offer", {
      type: "OFFER",
      callId,
      fromUserId: me,
      toUserId: peerUsername,
      sdp: offer,
    });
    logLine("OFFER sent");
  };

  // ======= RTCPeerConnection creation =======
  function ensurePc(isCaller = false) {
    if (pcRef.current) return pcRef.current;
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    pcRef.current = pc;

    // Ensure A/V directions are present in SDP
    try {
      pc.addTransceiver("audio", { direction: "sendrecv" });
      pc.addTransceiver("video", { direction: "sendrecv" });
    } catch {}

    // remote media (explicit track add + autoplay nudge)
    if (!remoteStreamRef.current) remoteStreamRef.current = new MediaStream();
    pc.ontrack = (ev) => {
      remoteStreamRef.current!.addTrack(ev.track);
      const v = remoteVideoRef.current;
      if (v && v.srcObject !== remoteStreamRef.current) {
        v.srcObject = remoteStreamRef.current;
        v.muted = true; // autoplay-friendly
        Promise.resolve().then(() => v.play().catch((e) => logLine("remote play() blocked: " + e)));
      }
      logLine(`ontrack: kind=${ev.track.kind}, state=${ev.track.readyState}, streams=${ev.streams?.length ?? 0}`);
    };

    // helpful connection diagnostics
    pc.oniceconnectionstatechange = () => logLine(`ice.state = ${pc.iceConnectionState}`);
    pc.onconnectionstatechange = () => logLine(`pc.state  = ${pc.connectionState}`);
    pc.onicegatheringstatechange = () => logLine(`ice.gather=${pc.iceGatheringState}`);

    pc.onicecandidate = (event) => {
      if (!event.candidate) {
        logLine("end-of-candidates (local)");
        return;
      }

      const json = event.candidate.toJSON();

      // 🚦 Never send ICE without both callId and peerUsername → buffer & flush later
      if (!callId) {
        outgoingIceRef.current.push(json);
        logLine(`buffering ICE (no callId yet) — total ${outgoingIceRef.current.length}`);
        return;
      }
      if (!peerUsername) {
        outgoingIceRef.current.push(json);
        logLine(`buffering ICE (no peer yet) — total ${outgoingIceRef.current.length}`);
        return;
      }

      logLine(`sending ICE to ${peerUsername}`);
      send("/webrtc.ice", {
        type: "ICE_CANDIDATE",
        callId,
        fromUserId: me,
        toUserId: peerUsername,
        candidate: json,
      });
    };

    // datachannel (optional, still useful for debugging)
    if (isCaller) {
      const dc = pc.createDataChannel("test");
      dcRef.current = dc;
      dc.onopen = () => {
        logLine("datachannel open (caller)");
        try { dc.send("ping-from-caller"); } catch {}
      };
      dc.onmessage = (ev) => logLine("caller got: " + ev.data);
    } else {
      pc.ondatachannel = (ev) => {
        dcRef.current = ev.channel;
        dcRef.current.onopen = () => logLine("datachannel open (callee)");
        dcRef.current.onmessage = (event) => logLine("callee got: " + event.data);
      };
    }

    // If we already have local media (started before PC), attach now
    if (localStreamRef.current) addLocalTracksToPc(pc, localStreamRef.current);

    return pc;
  }

  async function drainIce(pc: RTCPeerConnection) {
    const queue = pendingIceRef.current.splice(0);
    if (queue.length) logLine(`draining ${queue.length} ICE`);
    for (const candidate of queue) {
      try {
        await pc.addIceCandidate(candidate);
      } catch (err) {
        logLine("drain addIce error " + err);
      }
    }
  }

  function teardownPc() {
    try { dcRef.current?.close(); } catch {}
    try { pcRef.current?.getSenders().forEach((s) => s.replaceTrack(null)); } catch {}
    try { pcRef.current?.close(); } catch {}
    dcRef.current = null;
    pcRef.current = null;
    hasRemoteRef.current = false;
    pendingIceRef.current = [];
    // keep remote stream for UI; it will be cleared when a new call starts
  }

  function safeParse<T>(s?: string): T | null {
    try { return s ? (JSON.parse(s) as T) : null; }
    catch { return null; }
  }

  // ======= UI =======
  return (
    <div className="p-4 font-sans">
      <h2 className="text-2xl font-semibold mb-3">Morago WebRTC A/V Test</h2>

      <section className="grid gap-2 max-w-4xl">
        <label className="text-sm">JWT token
          <input value={token} onChange={(e) => setToken(e.target.value)} className="w-full border rounded px-2 py-1" />
        </label>
        {tokenMeta && (
          <div className="text-xs" style={{ color: tokenMeta.expired ? "#c22" : "#555" }}>
            {[
              tokenMeta.tokenType ?? "access",
              tokenMeta.sub ? `sub: ${tokenMeta.sub}` : null,
              tokenMeta.expiresAt ? `exp: ${tokenMeta.expiresAt.toLocaleString()}` : null,
              tokenMeta.expired ? "expired" : null,
            ].filter(Boolean).join(" | ")}
          </div>
        )}

        <div className="flex gap-2 flex-wrap">
          <label className="flex-1 text-sm">me (phone from token)
            <input value={me} onChange={(e) => setMe(e.target.value)} className="w-full border rounded px-2 py-1" />
          </label>
          <label className="flex-1 text-sm">peer username (phone)
            <input value={peerUsername} onChange={(e) => setPeerUsername(e.target.value)} className="w-full border rounded px-2 py-1" />
          </label>
          <label className="flex-1 text-sm">callId
            <input value={callId} onChange={(e) => setCallId(e.target.value)} className="w-full border rounded px-2 py-1" />
          </label>
        </div>

        <div className="flex gap-2 flex-wrap items-end">
          <label className="flex-1 text-sm">translatorId (numeric)
            <input value={peerId} onChange={(e) => setPeerId(e.target.value)} className="w-full border rounded px-2 py-1" />
          </label>
          <label className="w-40 text-sm">themeId
            <input value={themeId} onChange={(e) => setThemeId(e.target.value)} className="w-full border rounded px-2 py-1" />
          </label>
        </div>

        <div className="flex flex-wrap gap-2 my-2">
          {!connected
            ? <button onClick={connect} className="px-3 py-1 rounded bg-black text-white">Connect WS</button>
            : <button onClick={disconnect} className="px-3 py-1 rounded bg-gray-200">Disconnect WS</button>}
          <button onClick={createCall} disabled={!connected} className="px-3 py-1 rounded bg-blue-600 text-white disabled:opacity-50">Create Call</button>
          <button onClick={accept} disabled={!connected || !callId} className="px-3 py-1 rounded bg-green-600 text-white disabled:opacity-50">Accept</button>
          <button onClick={reject} disabled={!connected || !callId} className="px-3 py-1 rounded bg-yellow-500 text-white disabled:opacity-50">Reject</button>
          <button onClick={startOffer} disabled={!connected || !callId} className="px-3 py-1 rounded bg-purple-600 text-white disabled:opacity-50">Start WebRTC</button>
          <button onClick={end} disabled={!connected || !callId} className="px-3 py-1 rounded bg-red-600 text-white disabled:opacity-50">End</button>
        </div>

        {/* Media Controls */}
        <div className="flex flex-wrap gap-2 my-2">
          <button onClick={startMedia} className="px-3 py-1 rounded border">Start Camera & Mic</button>
          <button onClick={stopMedia} className="px-3 py-1 rounded border">Stop Media</button>
          <button onClick={toggleAudio} className="px-3 py-1 rounded border">Toggle Mute</button>
          <button onClick={toggleVideo} className="px-3 py-1 rounded border">Toggle Video</button>
          <button onClick={unmuteRemote} className="px-3 py-1 rounded border">Unmute Remote</button>
        </div>

        {/* Two-Video UI */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-start">
          <div>
            <div className="text-sm mb-1">Local</div>
            <video
              ref={localVideoRef}
              className="w-full bg-black rounded-lg"
              muted
              playsInline
              autoPlay
            />
          </div>
          <div>
            <div className="text-sm mb-1">Remote</div>
            <video
              ref={remoteVideoRef}
              className="w-full bg-black rounded-lg"
              playsInline
              autoPlay
              muted
            />
          </div>
        </div>

        <pre className="bg-black text-green-500 p-3 h-72 overflow-auto rounded">
{log.join("\n")}
        </pre>
      </section>
    </div>
  );
}
