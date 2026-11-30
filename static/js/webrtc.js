/** WebRTC video call module with WebSocket signaling + BroadcastChannel + manual code fallback. */

import { apiFetch } from "./api.js";

const DEFAULT_ICE = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };
let activeCall = null;

async function getIceConfig() {
  try {
    const res = await apiFetch("/api/webrtc/ice");
    if (res?.iceServers?.length) return { iceServers: res.iceServers };
  } catch {}
  return DEFAULT_ICE;
}

export function endCall() {
  if (!activeCall) return;
  try { activeCall.ws?.close(); } catch {}
  try { activeCall.ch?.close(); } catch {}
  try { activeCall.pc?.close(); } catch {}
  activeCall.stream?.getTracks().forEach((tr) => tr.stop());
  activeCall = null;
}

export function isCallActive() {
  return activeCall !== null;
}

function gather(pc) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    const onState = () => {
      if (pc.iceGatheringState === "complete") {
        pc.removeEventListener("icegatheringstatechange", onState);
        resolve();
      }
    };
    pc.addEventListener("icegatheringstatechange", onState);
    setTimeout(resolve, 4000);
  });
}

const plain = (pc) => ({ type: pc.localDescription.type, sdp: pc.localDescription.sdp });

async function makeOffer(pc) {
  await pc.setLocalDescription(await pc.createOffer());
  await gather(pc);
  return plain(pc);
}

async function makeAnswer(pc, offer) {
  await pc.setRemoteDescription(offer);
  await pc.setLocalDescription(await pc.createAnswer());
  await gather(pc);
  return plain(pc);
}

export async function startCallView({ apptId, session, t, E, avatarImg, toast, onLeave }) {
  let info;
  try {
    info = await apiFetch(`/api/appointments/${encodeURIComponent(apptId)}/call`);
  } catch (err) {
    toast(err.message || t("cannot_join"));
    return false;
  }

  endCall();
  const c = (activeCall = {});
  const doc = session.role === "doctor";
  const a = info.appointment;
  const other = info.otherUser;

  const $ = (s) => document.querySelector(s);
  const v = (k) => $("#" + k);
  const st = (txt) => {
    const el = v("cs");
    if (el) el.textContent = txt;
  };

  $("#app").innerHTML = `
    <div class="top">
      <div style="display:flex;align-items:center;gap:12px">
        ${avatarImg(other, 48)}
        <div>
          <h2 style="font-size:26px">${t("consultation_with", { name: E(other?.name) })}</h2>
          <p class="meta" style="margin:4px 0 0">${E(a.date)} ${t("at")} ${E(a.time)}</p>
        </div>
      </div>
      <button class="btn bad sm" id="leaveCallBtn">${t("leave_call")}</button>
    </div>
    <div class="vid">
      <video id="rv" autoplay playsinline></video>
      <video id="lv" autoplay playsinline muted></video>
      <div id="cs" class="cs" role="status">${t("starting_cam")}</div>
    </div>
    <div class="ctl">
      <button class="btn alt sm" id="mb">${t("mute_mic")}</button>
      <button class="btn alt sm" id="cb">${t("cam_off")}</button>
    </div>
    <details class="card" style="margin-top:14px">
      <summary><b>${t("diff_device_title")}</b></summary>
      <p class="hint">${doc ? t("manual_hint_doc") : t("manual_hint_pat")}</p>
      <label for="mi">${t("code_from_other")}</label>
      <textarea id="mi" rows="3"></textarea>
      <div class="ctl">
        ${doc
          ? `<button class="btn alt sm" id="m1">${t("create_invite_code")}</button><button class="btn sm" id="m2">${t("connect_btn")}</button>`
          : `<button class="btn sm" id="m3">${t("create_reply_code")}</button>`}
      </div>
      <label for="mo">${t("your_code")}</label>
      <textarea id="mo" rows="3" readonly></textarea>
    </details>
  `;

  v("leaveCallBtn").onclick = () => {
    endCall();
    onLeave();
  };

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
  } catch {
    if (activeCall === c) st(t("cam_mic_err"));
    return true;
  }
  if (activeCall !== c) {
    stream.getTracks().forEach((tr) => tr.stop());
    return true;
  }

  c.stream = stream;
  v("lv").srcObject = stream;

  const iceConfig = await getIceConfig();
  const pc = (c.pc = new RTCPeerConnection(iceConfig));
  stream.getTracks().forEach((tr) => pc.addTrack(tr, stream));
  pc.ontrack = (e) => {
    v("rv").srcObject = e.streams[0];
  };
  pc.onconnectionstatechange = () => {
    const map = {
      connected: "",
      connecting: t("connecting"),
      disconnected: t("conn_lost"),
      failed: t("conn_failed"),
    };
    st(map[pc.connectionState] ?? "");
  };
  st(t("waiting_join"));

  let offered = false;
  const handleSignal = async (m, replyFn) => {
    if (!m || m.r === session.role || pc.signalingState === "closed") return;
    if (m.t === "hello") {
      if (!m.ack) replyFn({ t: "hello", ack: true });
      if (doc && !offered) {
        offered = true;
        replyFn({ t: "offer", sdp: await makeOffer(pc) });
      }
    } else if (m.t === "offer" && !doc && pc.signalingState === "stable") {
      replyFn({ t: "answer", sdp: await makeAnswer(pc, m.sdp) });
    } else if (m.t === "answer" && doc && pc.signalingState === "have-local-offer") {
      await pc.setRemoteDescription(m.sdp);
    } else if (m.t === "ice" && m.candidate) {
      try {
        await pc.addIceCandidate(m.candidate);
      } catch {
        // ignore stale candidate
      }
    }
  };

  // 1. WebSocket signaling (cross-device / cross-browser)
  const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = (c.ws = new WebSocket(`${wsProto}//${location.host}/ws/${encodeURIComponent(a.room || apptId)}`));
  const wsSend = (msg) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ r: session.role, ...msg }));
    }
  };
  ws.onopen = () => wsSend({ t: "hello" });
  ws.onmessage = async (ev) => {
    try {
      await handleSignal(JSON.parse(ev.data), wsSend);
    } catch {
      // ignore malformed signal
    }
  };

  pc.onicecandidate = (ev) => {
    if (ev.candidate) wsSend({ t: "ice", candidate: ev.candidate });
  };

  // 2. BroadcastChannel fallback (same-browser tabs)
  if ("BroadcastChannel" in window) {
    const ch = (c.ch = new BroadcastChannel("carelink-" + apptId));
    const bcSend = (msg) => ch.postMessage({ r: session.role, ...msg });
    ch.onmessage = ({ data }) => handleSignal(data, bcSend);
    bcSend({ t: "hello" });
  }

  // 3. Manual SDP exchange fallback
  const parseCode = () => JSON.parse(atob(v("mi").value.trim()));
  if (doc) {
    v("m1").onclick = async () => {
      v("mo").value = btoa(JSON.stringify(await makeOffer(pc)));
    };
    v("m2").onclick = async () => {
      try {
        await pc.setRemoteDescription(parseCode());
      } catch {
        st(t("invalid_reply"));
      }
    };
  } else {
    v("m3").onclick = async () => {
      try {
        v("mo").value = btoa(JSON.stringify(await makeAnswer(pc, parseCode())));
      } catch {
        st(t("invalid_invite"));
      }
    };
  }

  v("mb").onclick = (e) => {
    const track = stream.getAudioTracks()[0];
    if (track) {
      track.enabled = !track.enabled;
      e.target.textContent = track.enabled ? t("mute_mic") : t("unmute_mic");
    }
  };
  v("cb").onclick = (e) => {
    const track = stream.getVideoTracks()[0];
    if (track) {
      track.enabled = !track.enabled;
      e.target.textContent = track.enabled ? t("cam_off") : t("cam_on");
    }
  };

  return true;
}
