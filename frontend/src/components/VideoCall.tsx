import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, PointerEvent } from "react";
import type { Socket } from "socket.io-client";
import { API_URL, connectSocket } from "../socket";

type User = { socketId: string; id: string; name: string };
type RemoteStream = { socketId: string; name: string; stream: MediaStream };
type Message = { id: string; name: string; text: string; mine?: boolean };
type SharedFile = { id: string; name: string; fileName: string; mime: string; dataUrl: string; mine?: boolean };
type SecureBox = { iv: string; data: string };
type DrawPoint = { x: number; y: number; px: number; py: number; color: string; size: number };

const rtcConfig: RTCConfiguration = {
  iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes));
}

function fromBase64(value: string) {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

async function roomKey(passphrase: string, roomId: string) {
  const material = await crypto.subtle.importKey("raw", encoder.encode(passphrase), "PBKDF2", false, [
    "deriveKey",
  ]);

  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: encoder.encode(`rtc-room:${roomId}`), iterations: 140000, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function encryptJson(key: CryptoKey, value: unknown): Promise<SecureBox> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(JSON.stringify(value)));
  return { iv: toBase64(iv), data: toBase64(new Uint8Array(encrypted)) };
}

async function decryptJson<T>(key: CryptoKey, box: SecureBox): Promise<T> {
  const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(box.iv) }, key, fromBase64(box.data));
  return JSON.parse(decoder.decode(decrypted)) as T;
}

function VideoTile({ label, stream, muted = false }: { label: string; stream: MediaStream | null; muted?: boolean }) {
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (videoRef.current) videoRef.current.srcObject = stream;
  }, [stream]);

  return (
    <div className="video-tile">
      <video ref={videoRef} autoPlay playsInline muted={muted} />
      <span>{label}</span>
    </div>
  );
}

function VideoCall() {
  const [profile, setProfile] = useState({ name: "Guest", password: "secret123", room: "team-room", key: "demo-key" });
  const [session, setSession] = useState<{ token: string; user: { id: string; name: string } } | null>(null);
  const [socket, setSocket] = useState<Socket | null>(null);
  const [cryptoKey, setCryptoKey] = useState<CryptoKey | null>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remotes, setRemotes] = useState<RemoteStream[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [files, setFiles] = useState<SharedFile[]>([]);
  const [chatDraft, setChatDraft] = useState("");
  const [status, setStatus] = useState("Sign in to create or join a room.");
  const [micOn, setMicOn] = useState(true);
  const [cameraOn, setCameraOn] = useState(true);
  const [sharingScreen, setSharingScreen] = useState(false);
  const [drawColor, setDrawColor] = useState("#0f766e");
  const [drawSize, setDrawSize] = useState(4);

  const peersRef = useRef(new Map<string, RTCPeerConnection>());
  const userNamesRef = useRef(new Map<string, string>());
  const localStreamRef = useRef<MediaStream | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawingRef = useRef(false);
  const lastPointRef = useRef<{ x: number; y: number } | null>(null);

  const participantCount = useMemo(() => remotes.length + (localStream ? 1 : 0), [localStream, remotes]);

  useEffect(() => {
    localStreamRef.current = localStream;
  }, [localStream]);

  useEffect(() => {
    return () => {
      socketRef.current?.disconnect();
      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      peersRef.current.forEach((peer) => peer.close());
    };
  }, []);

  function draw(point: DrawPoint) {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    context.strokeStyle = point.color;
    context.lineWidth = point.size;
    context.lineCap = "round";
    context.beginPath();
    context.moveTo(point.px * canvas.width, point.py * canvas.height);
    context.lineTo(point.x * canvas.width, point.y * canvas.height);
    context.stroke();
  }

  function clearBoard(emit = true) {
    const canvas = canvasRef.current;
    canvas?.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
    if (emit && socket && cryptoKey) {
      encryptJson(cryptoKey, { at: Date.now() }).then((box) => socket.emit("whiteboard-clear", box));
    }
  }

  function createPeer(target: string, name: string) {
    const existing = peersRef.current.get(target);
    if (existing) return existing;

    const peer = new RTCPeerConnection(rtcConfig);
    peersRef.current.set(target, peer);
    userNamesRef.current.set(target, name);
    localStreamRef.current?.getTracks().forEach((track) => peer.addTrack(track, localStreamRef.current as MediaStream));

    peer.onicecandidate = (event) => {
      if (event.candidate) socketRef.current?.emit("webrtc-ice", { target, candidate: event.candidate });
    };

    peer.ontrack = (event) => {
      const [stream] = event.streams;
      setRemotes((current) => {
        const filtered = current.filter((remote) => remote.socketId !== target);
        return [...filtered, { socketId: target, name: userNamesRef.current.get(target) || name, stream }];
      });
    };

    peer.onconnectionstatechange = () => {
      if (["closed", "failed", "disconnected"].includes(peer.connectionState)) {
        setRemotes((current) => current.filter((remote) => remote.socketId !== target));
      }
    };

    return peer;
  }

  async function callUser(user: User) {
    const peer = createPeer(user.socketId, user.name);
    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    socketRef.current?.emit("webrtc-offer", { target: user.socketId, offer });
  }

  async function replaceVideoTrack(track: MediaStreamTrack) {
    peersRef.current.forEach((peer) => {
      const sender = peer.getSenders().find((item) => item.track?.kind === "video");
      sender?.replaceTrack(track);
    });
  }

  async function joinRoom(event: FormEvent) {
    event.preventDefault();
    setStatus("Preparing encrypted room...");

    try {
      const authResponse = await fetch(`${API_URL}/api/auth`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: profile.name, password: profile.password }),
      });
      const auth = await authResponse.json();
      if (!authResponse.ok) throw new Error(auth.message || "Authentication failed.");

      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      const key = await roomKey(profile.key, profile.room);
      const nextSocket = connectSocket(auth.token);
      socketRef.current = nextSocket;
      localStreamRef.current = stream;

      setSession(auth);
      setCryptoKey(key);
      setLocalStream(stream);
      setSocket(nextSocket);
      setStatus("Connected. Waiting for peers...");

      nextSocket.emit("join-room", { roomId: profile.room });

      nextSocket.on("room-users", async ({ users: roomUsers, files: roomFiles, strokes }) => {
        setUsers(roomUsers);
        roomUsers.forEach((user: User) => userNamesRef.current.set(user.socketId, user.name));
        roomUsers.forEach(callUser);
        for (const file of roomFiles || []) {
          try {
            const decrypted = await decryptJson<Omit<SharedFile, "id" | "name">>(key, file.box);
            setFiles((current) => [...current, { ...decrypted, id: crypto.randomUUID(), name: file.name }]);
          } catch {
            setStatus("Some shared files could not be decrypted with this room key.");
          }
        }
        for (const stroke of strokes || []) {
          try {
            draw(await decryptJson<DrawPoint>(key, stroke.box || stroke));
          } catch {
            setStatus("Some whiteboard history could not be decrypted with this room key.");
          }
        }
      });

      nextSocket.on("user-joined", (user: User) => {
        userNamesRef.current.set(user.socketId, user.name);
        setUsers((current) => [...current.filter((item) => item.socketId !== user.socketId), user]);
      });

      nextSocket.on("user-left", ({ socketId }) => {
        peersRef.current.get(socketId)?.close();
        peersRef.current.delete(socketId);
        userNamesRef.current.delete(socketId);
        setUsers((current) => current.filter((user) => user.socketId !== socketId));
        setRemotes((current) => current.filter((remote) => remote.socketId !== socketId));
      });

      nextSocket.on("webrtc-offer", async ({ from, name, offer }) => {
        const peer = createPeer(from, name);
        await peer.setRemoteDescription(new RTCSessionDescription(offer));
        const answer = await peer.createAnswer();
        await peer.setLocalDescription(answer);
        nextSocket.emit("webrtc-answer", { target: from, answer });
      });

      nextSocket.on("webrtc-answer", async ({ from, answer }) => {
        await peersRef.current.get(from)?.setRemoteDescription(new RTCSessionDescription(answer));
      });

      nextSocket.on("webrtc-ice", async ({ from, candidate }) => {
        await peersRef.current.get(from)?.addIceCandidate(new RTCIceCandidate(candidate));
      });

      nextSocket.on("collab-message", async ({ box, name }) => {
        const text = await decryptJson<string>(key, box);
        setMessages((current) => [...current, { id: crypto.randomUUID(), name, text }]);
      });

      nextSocket.on("file-share", async ({ box, name }) => {
        const file = await decryptJson<Omit<SharedFile, "id" | "name">>(key, box);
        setFiles((current) => [...current, { ...file, id: crypto.randomUUID(), name }]);
      });

      nextSocket.on("whiteboard-draw", async ({ box }) => draw(await decryptJson<DrawPoint>(key, box)));
      nextSocket.on("whiteboard-clear", async (box) => {
        await decryptJson(key, box);
        clearBoard(false);
      });
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not join the room.");
    }
  }

  function toggleMic() {
    localStream?.getAudioTracks().forEach((track) => {
      track.enabled = !micOn;
    });
    setMicOn((value) => !value);
  }

  function toggleCamera() {
    localStream?.getVideoTracks().forEach((track) => {
      track.enabled = !cameraOn;
    });
    setCameraOn((value) => !value);
  }

  async function shareScreen() {
    if (!localStream) return;

    if (sharingScreen) {
      const camera = await navigator.mediaDevices.getUserMedia({ video: true });
      const [track] = camera.getVideoTracks();
      localStream.getVideoTracks().forEach((item) => item.stop());
      localStream.removeTrack(localStream.getVideoTracks()[0]);
      localStream.addTrack(track);
      await replaceVideoTrack(track);
      setLocalStream(new MediaStream(localStream.getTracks()));
      setSharingScreen(false);
      return;
    }

    const screen = await navigator.mediaDevices.getDisplayMedia({ video: true });
    const [track] = screen.getVideoTracks();
    localStream.getVideoTracks().forEach((item) => item.stop());
    localStream.removeTrack(localStream.getVideoTracks()[0]);
    localStream.addTrack(track);
    track.onended = () => setSharingScreen(false);
    await replaceVideoTrack(track);
    setLocalStream(new MediaStream(localStream.getTracks()));
    setSharingScreen(true);
  }

  async function sendMessage(event: FormEvent) {
    event.preventDefault();
    if (!chatDraft.trim() || !socket || !cryptoKey || !session) return;
    socket.emit("collab-message", { box: await encryptJson(cryptoKey, chatDraft.trim()) });
    setMessages((current) => [...current, { id: crypto.randomUUID(), name: session.user.name, text: chatDraft, mine: true }]);
    setChatDraft("");
  }

  async function shareFile(file: File | undefined) {
    if (!file || !socket || !cryptoKey || !session) return;
    if (file.size > 900000) {
      setStatus("Choose a file under 900 KB for this demo relay.");
      return;
    }

    const reader = new FileReader();
    reader.onload = async () => {
      const shared = { fileName: file.name, mime: file.type || "application/octet-stream", dataUrl: String(reader.result) };
      socket.emit("file-share", { box: await encryptJson(cryptoKey, shared) });
      setFiles((current) => [...current, { ...shared, id: crypto.randomUUID(), name: session.user.name, mine: true }]);
    };
    reader.readAsDataURL(file);
  }

  async function emitDraw(point: DrawPoint) {
    draw(point);
    if (socket && cryptoKey) socket.emit("whiteboard-draw", { box: await encryptJson(cryptoKey, point) });
  }

  function canvasPoint(event: PointerEvent<HTMLCanvasElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
  }

  return (
    <main className="app-shell">
      {!session ? (
        <section className="auth-panel">
          <div>
            <p className="eyebrow">Encrypted WebRTC workspace</p>
            <h1>Real-time Communication App</h1>
            <p>{status}</p>
          </div>
          <form onSubmit={joinRoom} className="auth-form">
            <label>
              Display name
              <input value={profile.name} onChange={(event) => setProfile({ ...profile, name: event.target.value })} />
            </label>
            <label>
              Password
              <input
                type="password"
                value={profile.password}
                onChange={(event) => setProfile({ ...profile, password: event.target.value })}
              />
            </label>
            <label>
              Room
              <input value={profile.room} onChange={(event) => setProfile({ ...profile, room: event.target.value })} />
            </label>
            <label>
              Encryption key
              <input type="password" value={profile.key} onChange={(event) => setProfile({ ...profile, key: event.target.value })} />
            </label>
            <button type="submit">Join meeting</button>
          </form>
        </section>
      ) : (
        <>
          <header className="topbar">
            <div>
              <strong>{profile.room}</strong>
              <span>{participantCount} participant{participantCount === 1 ? "" : "s"} - encrypted collaboration</span>
            </div>
            <div className="controls">
              <button onClick={toggleMic}>{micOn ? "Mute" : "Unmute"}</button>
              <button onClick={toggleCamera}>{cameraOn ? "Camera off" : "Camera on"}</button>
              <button onClick={shareScreen}>{sharingScreen ? "Stop share" : "Share screen"}</button>
            </div>
          </header>

          <section className="workspace">
            <div className="stage">
              <div className="video-grid">
                <VideoTile label={`${session.user.name} (you)`} stream={localStream} muted />
                {remotes.map((remote) => (
                  <VideoTile key={remote.socketId} label={remote.name} stream={remote.stream} />
                ))}
              </div>
              <div className="board-panel">
                <div className="board-toolbar">
                  <strong>Whiteboard</strong>
                  <input type="color" value={drawColor} onChange={(event) => setDrawColor(event.target.value)} aria-label="Brush color" />
                  <input
                    type="range"
                    min="2"
                    max="16"
                    value={drawSize}
                    onChange={(event) => setDrawSize(Number(event.target.value))}
                    aria-label="Brush size"
                  />
                  <button onClick={() => clearBoard()}>Clear</button>
                </div>
                <canvas
                  ref={canvasRef}
                  width="1200"
                  height="520"
                  onPointerDown={(event) => {
                    drawingRef.current = true;
                    lastPointRef.current = canvasPoint(event);
                    event.currentTarget.setPointerCapture(event.pointerId);
                  }}
                  onPointerMove={(event) => {
                    if (!drawingRef.current || !lastPointRef.current) return;
                    const point = canvasPoint(event);
                    emitDraw({ ...point, px: lastPointRef.current.x, py: lastPointRef.current.y, color: drawColor, size: drawSize });
                    lastPointRef.current = point;
                  }}
                  onPointerUp={() => {
                    drawingRef.current = false;
                    lastPointRef.current = null;
                  }}
                />
              </div>
            </div>

            <aside className="side-panel">
              <section>
                <h2>People</h2>
                <ul className="people-list">
                  <li>{session.user.name} <span>you</span></li>
                  {users.map((user) => (
                    <li key={user.socketId}>{user.name}</li>
                  ))}
                </ul>
              </section>

              <section>
                <h2>Chat</h2>
                <div className="chat-log">
                  {messages.map((message) => (
                    <p key={message.id} className={message.mine ? "mine" : ""}>
                      <strong>{message.name}</strong>
                      {message.text}
                    </p>
                  ))}
                </div>
                <form className="chat-form" onSubmit={sendMessage}>
                  <input value={chatDraft} onChange={(event) => setChatDraft(event.target.value)} placeholder="Encrypted message" />
                  <button type="submit">Send</button>
                </form>
              </section>

              <section>
                <h2>Files</h2>
                <label className="file-picker">
                  Share file
                  <input type="file" onChange={(event) => shareFile(event.target.files?.[0])} />
                </label>
                <div className="file-list">
                  {files.map((file) => (
                    <a key={file.id} href={file.dataUrl} download={file.fileName}>
                      <strong>{file.fileName}</strong>
                      <span>{file.name}{file.mine ? " (you)" : ""}</span>
                    </a>
                  ))}
                </div>
              </section>
            </aside>
          </section>
          <p className="status">{status}</p>
        </>
      )}
    </main>
  );
}

export default VideoCall;
