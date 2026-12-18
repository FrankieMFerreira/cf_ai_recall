// Recall chat client. Plain browser JavaScript, no build step.
// Talks to the session's Durable Object over one WebSocket (see src/lib/protocol.ts
// for the event shapes) and to /api/transcribe for voice input.

const $ = (selector) => document.querySelector(selector);

const els = {
  messages: $("#messages"),
  empty: $("#empty"),
  form: $("#composer"),
  input: $("#input"),
  send: $("#send"),
  mic: $("#mic"),
  hint: $("#hint"),
  conn: $("#connection"),
  connLabel: $("#connection-label"),
  memoryToggle: $("#memory-toggle"),
  memoryCount: $("#memory-count"),
  memoryStatus: $("#memory-status"),
  memoryStatusLabel: $("#memory-status-label"),
  memoryList: $("#memory-list"),
  memoryEmpty: $("#memory-empty"),
  summaryBox: $("#summary-box"),
  summaryText: $("#summary-text"),
  reset: $("#reset"),
  scrim: $("#scrim"),
  toast: $("#toast"),
};

const DEFAULT_HINT = "Enter to send · Shift+Enter for a new line · or use the mic";
const MAX_RECORDING_SECONDS = 60;

// ------------------------------------------------------------------ session id

function getSessionId() {
  const key = "recall.sessionId";
  let id = localStorage.getItem(key);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(key, id);
  }
  return id;
}

const sessionId = getSessionId();

// ----------------------------------------------------------------------- state

const state = {
  connected: false,
  generating: false,
  recording: false,
  transcribing: false,
  streamEl: null,
  streamText: "",
  renderQueued: false,
  /** id -> updatedAt of the memories currently shown, to highlight changes. */
  shownMemories: null,
  lastMemoryState: null,
};

// ------------------------------------------------------------------- WebSocket

let ws;
let retryDelay = 500;
let pingTimer;

function connect() {
  setConnection("connecting");
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${protocol}//${location.host}/api/ws?session=${encodeURIComponent(sessionId)}`);

  ws.addEventListener("open", () => {
    retryDelay = 500;
    setConnection("online");
    clearInterval(pingTimer);
    // Answered by the Durable Object's auto-response, without waking it.
    pingTimer = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("ping"), 25_000);
  });

  ws.addEventListener("message", (event) => {
    if (event.data === "pong") return;
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }
    handleEvent(data);
  });

  ws.addEventListener("close", () => {
    clearInterval(pingTimer);
    setConnection("offline");
    setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 8_000);
  });
}

function sendEvent(event) {
  if (ws?.readyState !== WebSocket.OPEN) {
    showToast("Not connected yet. Try again in a moment.");
    return false;
  }
  ws.send(JSON.stringify(event));
  return true;
}

function handleEvent(event) {
  switch (event.type) {
    case "state":
      renderMessages(event.messages);
      state.streamEl = null;
      state.streamText = "";
      state.generating = event.generating;
      if (event.generating) ensureStream();
      renderMemory(event, { highlight: false });
      break;
    case "memories":
      renderMemory(event, { highlight: true });
      break;
    case "message":
      appendMessage(event.message);
      break;
    case "assistant_start":
      state.generating = true;
      ensureStream();
      break;
    case "token":
      state.generating = true;
      ensureStream();
      state.streamText += event.text;
      queueStreamRender();
      break;
    case "assistant_done":
      finishStream(event.message);
      state.generating = false;
      break;
    case "assistant_error":
      dropStream();
      state.generating = false;
      showToast(event.message);
      break;
    case "error":
      // A rejected request from this tab. If no reply is streaming, unlock the composer.
      if (!state.streamEl) state.generating = false;
      showToast(event.message);
      break;
  }
  updateComposer();
}

// -------------------------------------------------------------------- messages

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/** Minimal, safe Markdown: fenced code, inline code, bold and italics. Everything is escaped first. */
function renderMarkdown(source) {
  return source
    .split("```")
    .map((part, i) => {
      if (i % 2 === 1) return `<pre><code>${escapeHtml(part.replace(/^[\w+-]*\n/, ""))}</code></pre>`;
      return escapeHtml(part)
        .replace(/`([^`\n]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
        .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>");
    })
    .join("");
}

function isNearBottom() {
  const el = els.messages;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 140;
}

function scrollToBottom(force = false) {
  if (force || isNearBottom()) els.messages.scrollTop = els.messages.scrollHeight;
}

function createMessageEl(role, id) {
  const row = document.createElement("div");
  row.className = `msg msg-${role}`;
  if (id !== undefined) row.dataset.id = String(id);
  if (role === "assistant") {
    const avatar = document.createElement("span");
    avatar.className = "avatar";
    avatar.setAttribute("aria-hidden", "true");
    row.append(avatar);
  }
  const body = document.createElement("div");
  body.className = "msg-body";
  row.append(body);
  return row;
}

function messageEl(message) {
  const row = createMessageEl(message.role, message.id);
  const body = row.querySelector(".msg-body");
  if (message.role === "assistant") body.innerHTML = renderMarkdown(message.content);
  else body.textContent = message.content;
  return row;
}

function renderMessages(messages) {
  els.messages.replaceChildren(els.empty, ...messages.map(messageEl));
  els.empty.hidden = messages.length > 0;
  scrollToBottom(true);
}

function appendMessage(message) {
  if (els.messages.querySelector(`[data-id="${message.id}"]`)) return;
  els.empty.hidden = true;
  const stick = isNearBottom();
  // Keep a reply that is still streaming at the bottom.
  if (state.streamEl) els.messages.insertBefore(messageEl(message), state.streamEl);
  else els.messages.append(messageEl(message));
  scrollToBottom(stick || message.role === "user");
}

function ensureStream() {
  if (state.streamEl) return;
  els.empty.hidden = true;
  const row = createMessageEl("assistant");
  row.classList.add("streaming", "waiting");
  row.querySelector(".msg-body").innerHTML = '<span class="typing"><span></span><span></span><span></span></span>';
  els.messages.append(row);
  state.streamEl = row;
  state.streamText = "";
  scrollToBottom(true);
}

function queueStreamRender() {
  if (state.renderQueued) return;
  state.renderQueued = true;
  requestAnimationFrame(() => {
    state.renderQueued = false;
    if (!state.streamEl) return;
    const stick = isNearBottom();
    state.streamEl.classList.remove("waiting");
    state.streamEl.querySelector(".msg-body").innerHTML = renderMarkdown(state.streamText);
    scrollToBottom(stick);
  });
}

function finishStream(message) {
  const row = state.streamEl;
  state.streamEl = null;
  state.streamText = "";
  if (!row) return appendMessage(message);
  if (els.messages.querySelector(`[data-id="${message.id}"]`)) return row.remove();
  row.classList.remove("streaming", "waiting");
  row.dataset.id = String(message.id);
  row.querySelector(".msg-body").innerHTML = renderMarkdown(message.content);
  scrollToBottom();
}

function dropStream() {
  state.streamEl?.remove();
  state.streamEl = null;
  state.streamText = "";
}

// ---------------------------------------------------------------------- memory

const STATUS_LABELS = {
  idle: "Up to date",
  running: "Updating memory…",
  error: "Last update failed",
};

function timeAgo(timestamp) {
  const seconds = Math.max(0, (Date.now() - timestamp) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(timestamp).toLocaleDateString();
}

function memoryItem(memory, highlight) {
  const li = document.createElement("li");
  li.className = "memory-item";
  if (highlight) li.classList.add("is-new");

  const text = document.createElement("p");
  text.textContent = memory.text;
  const meta = document.createElement("span");
  meta.className = "memory-meta";
  const verb = memory.updatedAt > memory.createdAt ? "Updated" : "Learned";
  meta.textContent = `${verb} ${timeAgo(memory.updatedAt)}`;

  const del = document.createElement("button");
  del.type = "button";
  del.className = "memory-delete";
  del.title = "Forget this";
  del.setAttribute("aria-label", `Forget: ${memory.text}`);
  del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  del.addEventListener("click", () => {
    if (sendEvent({ type: "delete_memory", id: memory.id })) li.classList.add("removing");
  });

  li.append(text, meta, del);
  return li;
}

function renderMemory({ memories, summary, memoryStatus }, { highlight }) {
  const previous = state.shownMemories;
  const changed = (m) => highlight && previous !== null && previous.get(m.id) !== m.updatedAt;
  const anyNew = memories.some(changed);

  // Newest first.
  els.memoryList.replaceChildren(...[...memories].reverse().map((m) => memoryItem(m, changed(m))));
  state.shownMemories = new Map(memories.map((m) => [m.id, m.updatedAt]));
  state.lastMemoryState = { memories, summary, memoryStatus };

  els.memoryEmpty.hidden = memories.length > 0;
  els.memoryCount.textContent = String(memories.length);
  if (anyNew) {
    els.memoryCount.classList.remove("bump");
    void els.memoryCount.offsetWidth; // restart the animation
    els.memoryCount.classList.add("bump");
  }

  els.memoryStatus.dataset.status = memoryStatus;
  els.memoryStatusLabel.textContent = STATUS_LABELS[memoryStatus] ?? memoryStatus;
  els.memoryStatus.title =
    memoryStatus === "error" ? "The memory update will be retried after your next message." : "";

  els.summaryBox.hidden = !summary;
  els.summaryText.textContent = summary;
}

// Keep "x min ago" fresh.
setInterval(() => state.lastMemoryState && renderMemory(state.lastMemoryState, { highlight: false }), 60_000);

// -------------------------------------------------------------------- composer

function autosize() {
  els.input.style.height = "auto";
  els.input.style.height = `${Math.min(els.input.scrollHeight, 200)}px`;
}

function updateComposer() {
  const text = els.input.value.trim();
  els.send.disabled = !state.connected || state.generating || state.recording || state.transcribing || !text;
  els.mic.disabled = state.transcribing;
  els.mic.classList.toggle("busy", state.transcribing);

  if (state.recording) return; // the recording timer owns the hint
  els.hint.textContent = state.transcribing
    ? "Transcribing with Whisper…"
    : !state.connected
      ? "Reconnecting…"
      : state.generating
        ? "Recall is replying…"
        : DEFAULT_HINT;
}

function submit() {
  const text = els.input.value.trim();
  if (!text || !state.connected || state.generating) return;
  if (!sendEvent({ type: "chat", text })) return;
  state.generating = true;
  els.input.value = "";
  autosize();
  updateComposer();
}

els.form.addEventListener("submit", (event) => {
  event.preventDefault();
  submit();
});

els.input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    submit();
  }
});

els.input.addEventListener("input", () => {
  autosize();
  updateComposer();
});

document.querySelectorAll(".chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    els.input.value = chip.dataset.prompt;
    autosize();
    submit();
  });
});

// ----------------------------------------------------------------------- voice

let recorder = null;
let recordingTimer = null;

async function toggleRecording() {
  if (recorder?.state === "recording") {
    recorder.stop();
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    showToast("Voice input isn't supported in this browser.");
    return;
  }

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    showToast("Microphone access was blocked.");
    return;
  }

  const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"].find((type) =>
    MediaRecorder.isTypeSupported(type),
  );
  const chunks = [];
  const active = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  recorder = active;
  active.addEventListener("dataavailable", (event) => event.data.size && chunks.push(event.data));
  active.addEventListener("stop", () => {
    stream.getTracks().forEach((track) => track.stop());
    clearInterval(recordingTimer);
    recorder = null;
    setRecording(false);
    const blob = new Blob(chunks, { type: active.mimeType || mimeType || "audio/webm" });
    if (blob.size < 1_000) {
      showToast("That recording was too short.");
      return;
    }
    transcribe(blob);
  });

  active.start();
  setRecording(true);
  const startedAt = Date.now();
  const tick = () => {
    const seconds = Math.floor((Date.now() - startedAt) / 1000);
    els.hint.textContent = `Recording… ${seconds}s. Click the mic again to stop.`;
    if (seconds >= MAX_RECORDING_SECONDS && active.state === "recording") active.stop();
  };
  tick();
  recordingTimer = setInterval(tick, 250);
}

function setRecording(on) {
  state.recording = on;
  els.mic.classList.toggle("recording", on);
  els.mic.setAttribute("aria-pressed", String(on));
  els.mic.setAttribute("aria-label", on ? "Stop recording" : "Record a voice message");
  updateComposer();
}

async function transcribe(blob) {
  state.transcribing = true;
  updateComposer();
  try {
    const response = await fetch("/api/transcribe", {
      method: "POST",
      headers: { "content-type": blob.type || "application/octet-stream" },
      body: blob,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    if (!data.text) {
      showToast("I couldn't make out any words in that recording.");
      return;
    }
    const current = els.input.value.trim();
    els.input.value = current ? `${current} ${data.text}` : data.text;
    autosize();
    els.input.focus();
  } catch (err) {
    showToast(`Transcription failed: ${err.message}`);
  } finally {
    state.transcribing = false;
    updateComposer();
  }
}

els.mic.addEventListener("click", toggleRecording);

// ------------------------------------------------------------------ panel, misc

function setConnection(status) {
  state.connected = status === "online";
  els.conn.dataset.state = status;
  els.connLabel.textContent = { online: "Connected", connecting: "Connecting…", offline: "Offline" }[status];
  updateComposer();
}

function setMemoryOpen(open) {
  document.body.classList.toggle("memory-open", open);
  els.scrim.hidden = !open;
  els.memoryToggle.setAttribute("aria-expanded", String(open));
}

els.memoryToggle.addEventListener("click", () => setMemoryOpen(!document.body.classList.contains("memory-open")));
els.scrim.addEventListener("click", () => setMemoryOpen(false));
document.addEventListener("keydown", (event) => event.key === "Escape" && setMemoryOpen(false));

els.reset.addEventListener("click", () => {
  const ok = confirm("Forget everything? This deletes the conversation, every memory and the summary for this session.");
  if (ok) sendEvent({ type: "reset" });
});

let toastTimer;
function showToast(message) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (els.toast.hidden = true), 4_500);
}

connect();
els.input.focus();
