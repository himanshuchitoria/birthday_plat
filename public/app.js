// public/app.js

// Elements
const preview = document.getElementById('preview');
const camSel = document.getElementById('camera');
const micSel = document.getElementById('microphone');
const startBtn = document.getElementById('start');
const stopBtn = document.getElementById('stop');

const roomEl = document.getElementById('room');
const meEl = document.getElementById('me');
const connectBtn = document.getElementById('connect');
const disconnectBtn = document.getElementById('disconnect');
const remotes = document.getElementById('remotes');
const bar = document.getElementById('bar');

// State
let currentStream = null;
let audioContext = null;
let analyser = null;
let rafId = null;

let ws = null; // WebSocket for signaling
const pcByPeer = new Map(); // peerId -> RTCPeerConnection

// Helpers
function uid() {
  return 'u-' + Math.random().toString(36).slice(2, 8);
} // Unique peer id for signaling [web:44]

if (!meEl.value) meEl.value = uid(); // initialize self id for signaling [web:44]

// Device listing
async function listDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const cams = devices.filter(d => d.kind === 'videoinput');
  const mics = devices.filter(d => d.kind === 'audioinput');

  camSel.innerHTML = '';
  cams.forEach((d, i) => {
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.textContent = d.label || `Camera ${i+1}`;
    camSel.appendChild(opt);
  });

  micSel.innerHTML = '';
  mics.forEach((d, i) => {
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.textContent = d.label || `Microphone ${i+1}`;
    micSel.appendChild(opt);
  });
} // enumerateDevices; labels appear after permission on the current origin [web:27][web:33]

// Audio meter teardown
function stopMeter() {
  if (rafId) cancelAnimationFrame(rafId);
  rafId = null;
  if (audioContext) {
    audioContext.close?.();
    audioContext = null;
    analyser = null;
  }
  if (bar) bar.style.width = '2%';
} // cleanup AudioContext/RAF for mic meter [web:30]

// Stop local media
function stopStream() {
  if (currentStream) {
    currentStream.getTracks().forEach(t => t.stop());
    currentStream = null;
  }
  preview.srcObject = null;
  stopMeter();
  startBtn.disabled = false;
  stopBtn.disabled = true;
} // stop tracks and reset UI [web:27][web:93]

// Start local media (must be before Connect)
async function startStream() {
  try {
    stopStream();

    const videoConstraint = camSel.value ? { deviceId: { exact: camSel.value } } : true;
    const audioConstraint = micSel.value ? {
      deviceId: { exact: micSel.value },
      echoCancellation: true, noiseSuppression: true, autoGainControl: true
    } : {
      echoCancellation: true, noiseSuppression: true, autoGainControl: true
    };

    const stream = await navigator.mediaDevices.getUserMedia({
      video: videoConstraint,
      audio: audioConstraint
    }); // secure origin or localhost recommended for best behavior [web:27][web:46]

    currentStream = stream;
    preview.srcObject = stream;

    // Mic level meter
    const audioTrack = stream.getAudioTracks()[0];
    if (audioTrack) {
      audioContext = new (window.AudioContext || window.webkitAudioContext)();
      const source = audioContext.createMediaStreamSource(stream);
      analyser = audioContext.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);

      const data = new Uint8Array(analyser.frequencyBinCount);
      const loop = () => {
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) {
          const v = (data[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / data.length);
        const pct = Math.min(100, Math.max(2, Math.round(rms * 160)));
        bar.style.width = pct + '%';
        rafId = requestAnimationFrame(loop);
      };
      loop();
    } // Web Audio Analyser as mic level meter [web:30]

    await listDevices();
    startBtn.disabled = true;
    stopBtn.disabled = false;

    // If already connected, ensure each PC has actual tracks (replaceTrack if needed)
    for (const [, pc] of pcByPeer) {
      const senders = pc.getSenders();
      const vTrack = stream.getVideoTracks()[0];
      const aTrack = stream.getAudioTracks()[0];
      if (vTrack) {
        const vSender = senders.find(s => s.track && s.track.kind === 'video');
        if (vSender) await vSender.replaceTrack(vTrack); else pc.addTrack(vTrack, stream);
      }
      if (aTrack) {
        const aSender = senders.find(s => s.track && s.track.kind === 'audio');
        if (aSender) await aSender.replaceTrack(aTrack); else pc.addTrack(aTrack, stream);
      }
    } // ensures media present after device restart [web:44]
  } catch (err) {
    alert('Error accessing camera/microphone: ' + err.name);
    console.error(err);
  }
} // getUserMedia + device relist + replaceTrack [web:27][web:29]

// DOM helper to create/show a remote <video>
function addRemoteVideo(peerId, stream) {
  console.log('ADD REMOTE VIDEO for', peerId, stream);
  if (!remotes) {
    console.warn('Remotes container not found');
    return;
  }
  let v = document.getElementById('v-' + peerId);
  if (!v) {
    v = document.createElement('video');
    v.id = 'v-' + peerId;
    v.autoplay = true;
    v.playsInline = true;
    v.muted = false; // remote audio should be audible
    v.style.width = '100%';
    v.style.background = '#0b1020';
    v.style.border = '1px solid #243055';
    v.style.borderRadius = '10px';
    remotes.appendChild(v);
  }
  v.srcObject = stream;
  const play = async () => {
    try { await v.play(); } catch (e) { console.log('Autoplay defer for', v.id, e?.name); }
  };
  play();
} // attach stream and attempt playback for autoplay policies [web:46][web:94]

// Remove remote tile
function removeRemoteVideo(peerId) {
  const v = document.getElementById('v-' + peerId);
  if (v) v.remove();
} // cleanup on leave/disconnect [web:95]

// Create RTCPeerConnection per peer
function createPC(peerId) {
  const pc = new RTCPeerConnection({
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' }
      // For stricter networks, add TURN servers (udp, tcp, and turns:443) with credentials
      // { urls: 'turn:turn.example.org:3478?transport=udp', username: 'user', credential: 'pass' },
      // { urls: 'turn:turn.example.org:3478?transport=tcp', username: 'user', credential: 'pass' },
      // { urls: 'turns:turn.example.org:443', username: 'user', credential: 'pass' }
    ]
  }); // STUN baseline; TURN needed across restrictive NATs [web:52][web:55]

  // Ensure local tracks are attached before negotiating
  if (currentStream) {
    currentStream.getTracks().forEach(t => pc.addTrack(t, currentStream));
  } // guarantees offers include media [web:44]

  // Remote tracks
  pc.ontrack = (ev) => {
    const [stream] = ev.streams || [];
    console.log('ONTRACK from', peerId, stream);
    if (stream) addRemoteVideo(peerId, stream);
  }; // attach remote media on receipt [web:44]

  // ICE candidates
  pc.onicecandidate = (ev) => {
    if (ev.candidate && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'ice',
        roomId: roomEl.value,
        to: peerId,
        from: meEl.value,
        data: ev.candidate
      }));
      console.log('SEND ICE to', peerId, ev.candidate?.type);
    }
  }; // candidate exchange over signaling [web:44]

  // Connection state logs
  pc.onconnectionstatechange = () => {
    console.log('PC state', peerId, pc.connectionState);
    if (['failed','disconnected','closed'].includes(pc.connectionState)) {
      pc.close();
      pcByPeer.delete(peerId);
      removeRemoteVideo(peerId);
    }
  }; // observe failures/disconnects [web:44]

  pc.oniceconnectionstatechange = () => {
    console.log('ICE state', peerId, pc.iceConnectionState);
  }; // verify ICE reaches connected/completed [web:44]

  pcByPeer.set(peerId, pc);
  return pc;
} // RTCPeerConnection lifecycle [web:44]

// Offer -> send to target
async function callPeer(peerId) {
  const pc = pcByPeer.get(peerId) || createPC(peerId);
  const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true });
  await pc.setLocalDescription(offer);
  ws?.send(JSON.stringify({
    type: 'offer',
    roomId: roomEl.value,
    to: peerId,
    from: meEl.value,
    data: offer
  }));
  console.log('SEND OFFER to', peerId);
} // start negotiation towards an existing peer [web:44]

// Answer -> reply to offer
async function answerPeer(peerId, offer) {
  const pc = pcByPeer.get(peerId) || createPC(peerId);
  await pc.setRemoteDescription(new RTCSessionDescription(offer));
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  ws?.send(JSON.stringify({
    type: 'answer',
    roomId: roomEl.value,
    to: peerId,
    from: meEl.value,
    data: answer
  }));
  console.log('SEND ANSWER to', peerId);
} // answer incoming offer [web:44]

// Apply remote answer
function handleAnswer(peerId, answer) {
  const pc = pcByPeer.get(peerId);
  if (!pc) return;
  pc.setRemoteDescription(new RTCSessionDescription(answer));
  console.log('APPLY ANSWER from', peerId);
} // finalize negotiation on caller side [web:44]

// Apply ICE
function handleIce(peerId, candidate) {
  const pc = pcByPeer.get(peerId) || createPC(peerId);
  pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(console.warn);
  console.log('APPLY ICE from', peerId);
} // build path candidates [web:44]

// Connect to signaling and join room
function connect() {
  if (!currentStream) {
    alert('Start your camera/mic first.');
    return;
  } // must have tracks before negotiating [web:44]

  const url = (location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host;
  ws = new WebSocket(url);

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'join', roomId: roomEl.value, from: meEl.value || uid() }));
    connectBtn.disabled = true;
    disconnectBtn.disabled = false;
    console.log('WS OPEN, joined', roomEl.value, 'as', meEl.value);
  }; // socket up; join room [web:94]

  ws.onmessage = async (ev) => {
    const msg = JSON.parse(ev.data);
    console.log('SIGNAL', msg.type, msg);

    if (msg.type === 'peers') {
      for (const pid of msg.peers) {
        if (pid !== meEl.value) callPeer(pid);
      }
    } else if (msg.type === 'peer-joined') {
      if (msg.from !== meEl.value) callPeer(msg.from);
    } else if (msg.type === 'offer' && msg.to === meEl.value) {
      await answerPeer(msg.from, msg.data);
    } else if (msg.type === 'answer' && msg.to === meEl.value) {
      handleAnswer(msg.from, msg.data);
    } else if (msg.type === 'ice' && msg.to === meEl.value) {
      handleIce(msg.from, msg.data);
    } else if (msg.type === 'peer-left') {
      const pc = pcByPeer.get(msg.from);
      if (pc) pc.close();
      pcByPeer.delete(msg.from);
      removeRemoteVideo(msg.from);
    }
  }; // signaling flow [web:94][web:101]

  ws.onclose = () => {
    for (const [pid, pc] of pcByPeer.entries()) {
      pc.close();
      removeRemoteVideo(pid);
    }
    pcByPeer.clear();
    connectBtn.disabled = false;
    disconnectBtn.disabled = true;
    console.log('WS CLOSED');
  }; // teardown [web:94]
} // build ws:// or wss:// based on page protocol [web:94]

// Disconnect
function disconnect() {
  if (ws && ws.readyState === WebSocket.OPEN) ws.close();
  connectBtn.disabled = false;
  disconnectBtn.disabled = true;
} // manual close [web:94]

// UI wiring
startBtn.addEventListener('click', startStream);
stopBtn.addEventListener('click', stopStream);
connectBtn.addEventListener('click', connect);
disconnectBtn.addEventListener('click', disconnect);

// Device lists (labels populate after permission grant)
listDevices().catch(() => {});
navigator.mediaDevices.addEventListener?.('devicechange', listDevices);
