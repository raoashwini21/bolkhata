let ws;
let audioContext;
let micStream;
let workletNode;
let playQueue = [];
let nextPlayTime = 0;
let isRecording = false;

// Diagnostics
let chunksSent = 0;
let chunksRecv = 0;
let wsError = 'none';
let outgoingQueue = [];
let audioInitPromise = null;

// Pre-roll buffer (300ms = approx 3 chunks of 2048 samples)
const PRE_ROLL_MAX = 3;
let preRollBuffer = [];

// Ledger state
let ledger = JSON.parse(localStorage.getItem('bolkhata_ledger_v2') || '[]');
let approvals = JSON.parse(localStorage.getItem('bolkhata_approvals_v2') || '[]');
let reminders = JSON.parse(localStorage.getItem('bolkhata_reminders_v1') || '[]');
let pendingAction = null;

// Requirement 4: Deduplicate tool calls
const handledCallIds = new Set();

// Requirement 1, 2, 3: Customer Directory with loose area matching & fuzzy names
const DEFAULT_CUSTOMERS = [
  { id: 'ramesh_bus_stand', name: 'Ramesh', area: 'Bus Stand' },
  { id: 'ramesh_temple_road', name: 'Ramesh', area: 'Temple Road' },
  { id: 'suresh_market', name: 'Suresh', area: 'Market' },
  { id: 'geetha_car_street', name: 'Geetha', area: 'Car Street' }
];

let customers = JSON.parse(localStorage.getItem('bolkhata_customers_v2') || 'null');
if (!customers || !Array.isArray(customers) || customers.length === 0) {
  customers = DEFAULT_CUSTOMERS;
  localStorage.setItem('bolkhata_customers_v2', JSON.stringify(customers));
}

function saveCustomers() {
  localStorage.setItem('bolkhata_customers_v2', JSON.stringify(customers));
}

// Turn tracking for chat bubbles & latency
let micStartTime = 0;
let micReleaseTime = 0;
let firstReplyTime = 0;
let firstAudioTime = 0;
let currentReplyLatency = null;
let currentOwnerText = null;
let currentGeminiText = null;
let currentTemplateText = null;
let currentBotText = null;
let turnHasOwnerBubble = true;
let turnHasBotBubble = true;
let toolRanInCurrentTurn = false;

function recordFirstReply(isAudio = false) {
  if (isAudio && !firstAudioTime) {
    firstAudioTime = Date.now();
  }
  if (!firstReplyTime) {
    firstReplyTime = Date.now();
  }
  if (!currentReplyLatency) {
    const baseTime = micReleaseTime > 0 ? micReleaseTime : (micStartTime > 0 ? micStartTime : 0);
    if (baseTime > 0) {
      const markTime = (isAudio && firstAudioTime) ? firstAudioTime : firstReplyTime;
      const diff = markTime >= baseTime ? (markTime - baseTime) : (Date.now() - baseTime);
      const latencySec = Math.max(0.1, diff / 1000);
      currentReplyLatency = latencySec.toFixed(1) + 's';
    }
  }
  return currentReplyLatency;
}

function getOrComputeReplyLatency() {
  if (currentReplyLatency) return currentReplyLatency;
  recordFirstReply();
  if (!currentReplyLatency) {
    const baseTime = micReleaseTime > 0 ? micReleaseTime : (micStartTime > 0 ? micStartTime : 0);
    if (baseTime > 0) {
      const latencySec = Math.max(0.1, (Date.now() - baseTime) / 1000);
      currentReplyLatency = latencySec.toFixed(1) + 's';
    } else {
      currentReplyLatency = '0.8s';
    }
  }
  return currentReplyLatency;
}

// E. Seed Stock (rice 48 kg, toor dal 12 kg, sugar 20 kg, oil 15 L, milk 24 packets, atta 30 kg, tea powder 8, soap 25, biscuits 40, eggs 60, onion 18 kg)
const DEFAULT_STOCK = [
  { name: 'Rice (Akki)', key: 'rice', qty: 48, unit: 'kg', price: 60, min: 10 },
  { name: 'Toor Dal (Togari Bele)', key: 'toor_dal', qty: 12, unit: 'kg', price: 160, min: 5 },
  { name: 'Sugar (Sakkare)', key: 'sugar', qty: 20, unit: 'kg', price: 42, min: 5 },
  { name: 'Oil (Enne)', key: 'oil', qty: 15, unit: 'L', price: 140, min: 5 },
  { name: 'Milk (Haalu)', key: 'milk', qty: 24, unit: 'packets', price: 25, min: 6 },
  { name: 'Atta', key: 'atta', qty: 30, unit: 'kg', price: 45, min: 8 },
  { name: 'Tea Powder (Chaha Pudi)', key: 'tea_powder', qty: 8, unit: 'units', price: 90, min: 3 },
  { name: 'Soap', key: 'soap', qty: 25, unit: 'bars', price: 35, min: 8 },
  { name: 'Biscuits', key: 'biscuits', qty: 40, unit: 'packets', price: 20, min: 10 },
  { name: 'Eggs (Motte)', key: 'eggs', qty: 60, unit: 'units', price: 7, min: 15 },
  { name: 'Onion (Eerulli)', key: 'onion', qty: 18, unit: 'kg', price: 35, min: 5 }
];

let stock = JSON.parse(localStorage.getItem('bolkhata_stock_v5') || 'null');
if (!stock || !Array.isArray(stock) || stock.length === 0) {
  stock = DEFAULT_STOCK;
  localStorage.setItem('bolkhata_stock_v5', JSON.stringify(stock));
}

// Requirement 5: Read ?code= from page URL; if missing, show notice and do NOT connect
const code = new URLSearchParams(window.location.search).get('code');

function updateStatus(opts = {}) {
  const elServer = document.getElementById('st-server');
  const elMic = document.getElementById('st-mic');
  const elChunks = document.getElementById('st-chunks');
  const elError = document.getElementById('st-error');

  if (opts.server !== undefined && elServer) {
    elServer.innerText = opts.server;
    elServer.className = 'status-pill ' + (opts.server === 'connected' ? 'pill-green' : 'pill-gray');
  }
  if (opts.mic !== undefined && elMic) {
    elMic.innerText = opts.mic;
    elMic.className = 'status-pill ' + (opts.mic === 'granted' ? 'pill-green' : 'pill-gray');
  }
  if (opts.chunks !== undefined && elChunks) elChunks.innerText = opts.chunks;
  if (opts.error !== undefined && elError) elError.innerText = opts.error;
}

function sendOrQueue(data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(data);
  } else {
    outgoingQueue.push(data);
  }
}

function flushQueue() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    while (outgoingQueue.length > 0) {
      const item = outgoingQueue.shift();
      ws.send(item);
    }
  }
}

// Requirement 4: Only ONE websocket per page (connect does nothing if already OPEN or CONNECTING)
function connect() {
  if (!code) {
    console.warn('Cannot connect: missing ?code= parameter');
    updateStatus({ server: 'unauthorized', error: 'Missing ?code=' });
    return;
  }

  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    console.log('WebSocket already active or connecting. Ignoring connect()');
    return;
  }

  if (ws) {
    try { ws.close(); } catch (e) {}
    ws = null;
  }

  const diagConn = document.getElementById('diag-conn');
  if (diagConn) diagConn.innerText = 'Connecting...';
  updateStatus({ server: 'connecting' });

  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/live?code=${encodeURIComponent(code)}`);
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    if (diagConn) diagConn.innerText = 'Connected';
    updateStatus({ server: 'connected' });
    flushQueue();
  };

  ws.onmessage = async (evt) => {
    if (typeof evt.data === 'string') {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === 'ready') {
          updateStatus({ server: 'connected' });
          flushQueue();
        } else if (msg.type === 'interrupted') {
          // Requirement 4: Stop audio playback immediately on interrupted
          stopPlayback();
        } else if (msg.type === 'toolCall') {
          recordFirstReply();
          handleToolCall(msg.data);
        } else if (msg.type === 'serverContent') {
          recordFirstReply();
          handleServerContent(msg.data);
        } else if (msg.type === 'turnComplete') {
          recordFirstReply();
          finalizeTurn();
        }
      } catch (e) {
        console.error('Error handling string message:', e);
      }
    } else {
      chunksRecv++;
      const elRecv = document.getElementById('diag-recv');
      if (elRecv) elRecv.innerText = chunksRecv;

      // Calculate reply latency on first reply audio
      recordFirstReply(true);

      playAudioChunk(evt.data);
    }
  };

  ws.onerror = () => {
    wsError = 'WebSocket Error';
    updateStatus({ server: 'closed', error: 'WebSocket error' });
    updateDiag();
  };

  ws.onclose = () => {
    const diagConn = document.getElementById('diag-conn');
    if (diagConn) diagConn.innerText = 'Closed';
    updateStatus({ server: 'closed' });
  };
}

function updateDiag() {
  const elErr = document.getElementById('diag-error');
  if (elErr) elErr.innerText = wsError;
}

// Requirement 1: Loose area matching: case-insensitive, ignore spaces, hyphens ("bus stand" = "busstand" = "bus-stand")
function normalizeArea(str) {
  if (!str) return '';
  return str.toLowerCase().replace(/[\s\-_]/g, '').trim();
}

function areaMatches(areaA, areaB) {
  const normA = normalizeArea(areaA);
  const normB = normalizeArea(areaB);
  if (!normA || !normB) return false;
  return normA === normB || normA.includes(normB) || normB.includes(normA);
}

// Requirement 3: Fuzzy names & spoken name variants (Shantakka / Shanthakka / Shanta akka, Ramesh / Ramesha)
function normalizeName(str) {
  if (!str) return '';
  return str.toLowerCase()
    .replace(/[\s\-_]/g, '')
    .replace(/th/g, 't')
    .replace(/sh/g, 's')
    .replace(/aa/g, 'a')
    .replace(/ee/g, 'i')
    .replace(/oo/g, 'u')
    .replace(/akka$/g, '')
    .replace(/a$/g, '');
}

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (a[i - 1] === b[j - 1]) dp[i][j] = dp[i - 1][j - 1];
      else dp[i][j] = 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

function nameSimilarity(query, target) {
  const q = query.trim().toLowerCase();
  const t = target.trim().toLowerCase();
  if (q === t) return 1.0; // Exact match first

  const normQ = normalizeName(q);
  const normT = normalizeName(t);
  if (normQ === normT) return 0.95; // Spoken variant match

  if (normQ.length > 2 && normT.length > 2) {
    if (normQ.includes(normT) || normT.includes(normQ)) return 0.85;
    const dist = levenshtein(normQ, normT);
    if (dist <= 1) return 0.8;
    if (dist <= 2 && Math.max(normQ.length, normT.length) >= 5) return 0.7;
  }
  return 0;
}

// Find customer with area filtering & fuzzy name matching
function findMatchingCustomers(nameQuery, areaQuery) {
  if (!nameQuery) return { matches: [], cleanName: '', cleanArea: '' };

  let cleanName = nameQuery;
  let cleanArea = areaQuery || '';

  // If area was not passed separately, check if it was part of the name string
  if (!cleanArea) {
    const knownAreas = ['bus stand', 'busstand', 'bus-stand', 'temple road', 'templeroad', 'market', 'car street'];
    for (const a of knownAreas) {
      const idx = nameQuery.toLowerCase().indexOf(a);
      if (idx !== -1) {
        cleanName = nameQuery.slice(0, idx).trim();
        cleanArea = a;
        break;
      }
    }
  }

  // 1. Match names by similarity (exact match preferred first)
  let scored = customers.map(c => ({
    customer: c,
    score: nameSimilarity(cleanName, c.name)
  })).filter(x => x.score >= 0.7);

  scored.sort((a, b) => b.score - a.score);

  if (scored.length === 0) {
    return { matches: [], cleanName, cleanArea };
  }

  // 2. If area was specified, filter loosely
  if (cleanArea) {
    const areaMatchesList = scored.filter(x => areaMatches(x.customer.area, cleanArea));
    if (areaMatchesList.length > 0) {
      return { matches: areaMatchesList.map(x => x.customer), cleanName, cleanArea, areaFilterApplied: true };
    }
  }

  return { matches: scored.map(x => x.customer), cleanName, cleanArea, areaFilterApplied: false };
}

// Language detection for chips: ಕನ್ನಡ / हिंदी / EN / Mix
function detectLanguage(text) {
  if (!text) return 'Mix';
  const hasKannada = /[\u0C80-\u0CFF]/.test(text);
  const hasDevanagari = /[\u0900-\u097F]/.test(text);
  const hasLatin = /[a-zA-Z]/.test(text);

  const lower = text.toLowerCase();
  const kannadaWords = ['ge', 'haaku', 'maadi', 'houdu', 'beda', 'eshtu', 'baaki', 'akki', 'sakkare', 'enne', 'haalu', 'tappu', 'aaythu', 'ondu', 'eradu', 'kodi', 'bele', 'udhaar', 'kodu', 'namaskara', 'illa', 'rupayi'];
  const hindiWords = ['ne', 'diya', 'kitna', 'haan', 'nahi', 'ka', 'ki', 'ke', 'ko', 'hai', 'shakkar', 'chawal', 'doodh', 'cheeni', 'tel', 'paisa', 'bhaiya', 'karein', 'karun'];

  const matchesKannada = kannadaWords.some(w => new RegExp(`\\b${w}\\b`, 'i').test(lower));
  const matchesHindi = hindiWords.some(w => new RegExp(`\\b${w}\\b`, 'i').test(lower));

  if ((hasKannada && (hasDevanagari || hasLatin)) || (hasDevanagari && hasLatin) || (matchesKannada && matchesHindi) || (matchesKannada && hasLatin)) {
    return 'Mix';
  }
  if (hasKannada || matchesKannada) return 'ಕನ್ನಡ';
  if (hasDevanagari || matchesHindi) return 'हिंदी';
  if (hasLatin) return 'EN';
  return 'Mix';
}

let lastOwnerText = '';

function getOwnerLanguage() {
  const text = (currentOwnerText && currentOwnerText.trim()) || lastOwnerText || '';
  const lower = text.toLowerCase();
  const kannadaWords = ['ge', 'haaku', 'maadi', 'houdu', 'beda', 'eshtu', 'baaki', 'akki', 'sakkare', 'enne', 'haalu', 'tappu', 'aaythu', 'ondu', 'eradu', 'kodi', 'bele', 'udhaar', 'kodu', 'namaskara', 'illa', 'rupayi'];
  const hindiWords = ['ne', 'diya', 'kitna', 'haan', 'nahi', 'ka', 'ki', 'ke', 'ko', 'hai', 'shakkar', 'chawal', 'doodh', 'cheeni', 'tel', 'paisa', 'bhaiya', 'karein', 'karun'];

  const hasKannada = /[\u0C80-\u0CFF]/.test(text) || kannadaWords.some(w => new RegExp(`\\b${w}\\b`, 'i').test(lower));
  if (hasKannada) return 'kn';

  const hasHindi = /[\u0900-\u097F]/.test(text) || hindiWords.some(w => new RegExp(`\\b${w}\\b`, 'i').test(lower));
  if (hasHindi) return 'hi';

  const hasEnglish = /[a-zA-Z]/.test(text);
  if (hasEnglish) return 'en';

  return 'kn';
}

function getPendingConfirmFallback(displayId, amount, items) {
  const lang = getOwnerLanguage();
  const itemsStr = items ? `${items} ` : '';
  if (lang === 'hi') {
    return `${displayId} ka ₹${amount} ${itemsStr}note kar diya, confirm karun?`;
  }
  if (lang === 'en') {
    return `${displayId} ₹${amount} ${items ? '(' + items + ') ' : ''}noted, shall I confirm?`;
  }
  return `${displayId} ge ₹${amount} ${itemsStr}note maadidini, confirm maadla?`;
}

function escapeHtml(str) {
  if (!str) return '';
  const div = document.createElement('div');
  div.innerText = str;
  return div.innerHTML;
}

// B. Chat Bubbles: BolKhata (left side, white #FFFFFF)
function addChatBubble(text, isOwner = false, lang = null, replyTime = null) {
  if (isOwner) return null; // Requirement 1: Remove owner speech bubbles completely
  if (!text || typeof text !== 'string' || !text.trim()) return null;
  text = text.trim();

  // If this is the first bot bubble of the turn, attach currentReplyLatency
  if (!turnHasBotBubble) {
    if (!replyTime && (micStartTime > 0 || micReleaseTime > 0)) {
      replyTime = getOrComputeReplyLatency();
    }
    turnHasBotBubble = true;
  } else {
    // Don't show latency chip on subsequent bot bubbles in the same turn
    replyTime = null;
  }

  const chat = document.getElementById('chat-container');
  const emptyState = document.getElementById('empty-state');
  if (emptyState) emptyState.classList.add('hidden');

  const wrap = document.createElement('div');
  wrap.className = 'chat-bubble-wrap bot-wrap';

  const bubble = document.createElement('div');
  bubble.className = 'chat-bubble bot-bubble';
  bubble.innerText = text;
  wrap.appendChild(bubble);

  // Requirement 4: Keep the ⚡ reply-time chip on that bot bubble (language chips removed per Req 2)
  if (replyTime) {
    const cleanTime = String(replyTime).replace(/^⚡\s*/, '');
    const meta = document.createElement('div');
    meta.className = 'bubble-meta';

    const timeChip = document.createElement('span');
    timeChip.className = 'time-chip';
    timeChip.innerText = `⚡ ${cleanTime}`;
    meta.appendChild(timeChip);

    wrap.appendChild(meta);
  }

  chat.appendChild(wrap);
  chat.scrollTop = chat.scrollHeight;

  return wrap;
}

// Requirement 5: Small centred line in the chat for Saved / Cancelled / Undone
function addChatStatusLine(text) {
  if (!text) return null;
  const chat = document.getElementById('chat-container');
  if (!chat) return null;
  const emptyState = document.getElementById('empty-state');
  if (emptyState) emptyState.classList.add('hidden');

  const line = document.createElement('div');
  line.className = 'chat-status-line';
  line.innerText = text;
  chat.appendChild(line);
  chat.scrollTop = chat.scrollHeight;
  return line;
}

function handleServerContent(data) {
  if (!data) return;

  if (data.inputTranscription) {
    const text = typeof data.inputTranscription === 'string'
      ? data.inputTranscription
      : (data.inputTranscription.text || '');
    if (text) {
      currentOwnerText = (currentOwnerText || '') + text;
    }
  }

  if (data.outputTranscription) {
    const text = typeof data.outputTranscription === 'string'
      ? data.outputTranscription
      : (data.outputTranscription.text || '');
    if (text) {
      currentGeminiText = (currentGeminiText || '') + text;
    }
  }

  if (data.modelTurn && data.modelTurn.parts) {
    for (const part of data.modelTurn.parts) {
      if (part.text && !part.thought) {
        currentGeminiText = (currentGeminiText || '') + part.text;
      }
    }
  }
}

function finalizeTurn() {
  // Requirement 1: Remove owner speech bubbles completely (do not render inputTranscription)
  // Requirement 3: Show only ONE bot bubble per turn: Gemini's own outputTranscription text.
  // Remove the app's template text bubbles and the "✓ Done" bubble. If Gemini's text is empty, show nothing.
  const botText = (currentGeminiText && currentGeminiText.trim())
    ? currentGeminiText.trim()
    : null;

  if (botText && !turnHasBotBubble) {
    addChatBubble(botText, false, null, currentReplyLatency);
    turnHasBotBubble = true;
  }

  // Auto-scroll
  const chat = document.getElementById('chat-container');
  if (chat) chat.scrollTop = chat.scrollHeight;

  // Reset turn state
  currentOwnerText = null;
  currentGeminiText = null;
  currentTemplateText = null;
  currentBotText = null;
  turnHasOwnerBubble = false;
  turnHasBotBubble = false;
  toolRanInCurrentTurn = false;
  micStartTime = 0;
  micReleaseTime = 0;
  firstReplyTime = 0;
  firstAudioTime = 0;
  currentReplyLatency = null;
}

// Audio capture with AudioWorklet
async function ensureAudio() {
  if (workletNode && audioContext && audioContext.state !== 'closed') {
    if (audioContext.state === 'suspended') {
      await audioContext.resume();
    }
    return;
  }
  if (audioInitPromise) return audioInitPromise;

  audioInitPromise = (async () => {
    try {
      // Synchronously initiate getUserMedia in user gesture
      const streamPromise = navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });

      if (!audioContext || audioContext.state === 'closed') {
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
      }
      if (audioContext.state === 'suspended') {
        await audioContext.resume();
      }

      micStream = await streamPromise;
      updateStatus({ mic: 'granted' });

      await audioContext.audioWorklet.addModule('/js/audio-processor.js');
      const source = audioContext.createMediaStreamSource(micStream);
      workletNode = new AudioWorkletNode(audioContext, 'audio-processor');

      workletNode.port.onmessage = (e) => {
        const pcm16 = e.data; // Int16Array
        if (isRecording) {
          sendOrQueue(pcm16.buffer);
          chunksSent++;
          updateStatus({ chunks: chunksSent });
          const elSent = document.getElementById('diag-sent');
          if (elSent) elSent.innerText = chunksSent;
          const label = document.getElementById('mic-label');
          if (label) label.innerText = `RECORDING (${chunksSent})`;
        } else {
          preRollBuffer.push(pcm16);
          if (preRollBuffer.length > PRE_ROLL_MAX) preRollBuffer.shift();
        }
      };

      source.connect(workletNode);
    } catch (err) {
      wsError = 'Mic Error: ' + err.message;
      updateStatus({ mic: 'blocked', error: err.message });
      updateDiag();
      throw err;
    } finally {
      audioInitPromise = null;
    }
  })();

  return audioInitPromise;
}

// Requirement 4: One audio queue, stopped on activityStart or "interrupted"
function playAudioChunk(arrayBuffer) {
  if (isRecording) return;
  if (!audioContext || audioContext.state === 'closed') {
    audioContext = new (window.AudioContext || window.webkitAudioContext)();
  }
  const pcm16 = new Int16Array(arrayBuffer);
  const audioBuffer = audioContext.createBuffer(1, pcm16.length, 24000);
  const channelData = audioBuffer.getChannelData(0);
  for (let i = 0; i < pcm16.length; i++) {
    channelData[i] = pcm16[i] / 32768.0;
  }

  const source = audioContext.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(audioContext.destination);

  const currentTime = audioContext.currentTime;
  if (nextPlayTime < currentTime) nextPlayTime = currentTime;
  source.start(nextPlayTime);
  nextPlayTime += audioBuffer.duration;

  playQueue.push(source);
}

function stopPlayback() {
  playQueue.forEach(src => {
    try { src.stop(); } catch (e) {}
  });
  playQueue = [];
  nextPlayTime = 0;
}

// UI mic gestures
const micBtn = document.getElementById('mic-btn');
const ownerArt = document.getElementById('owner-art');

async function startMic(e) {
  if (e) {
    e.preventDefault();
    if (e.pointerId !== undefined && micBtn && micBtn.setPointerCapture) {
      try { micBtn.setPointerCapture(e.pointerId); } catch (err) {}
    }
  }
  stopPlayback();
  isRecording = true;
  micStartTime = Date.now();
  micReleaseTime = 0;
  firstReplyTime = 0;
  firstAudioTime = 0;
  currentReplyLatency = null;
  turnHasOwnerBubble = false;
  turnHasBotBubble = false;
  toolRanInCurrentTurn = false;
  currentOwnerText = null;
  currentGeminiText = null;
  currentTemplateText = null;
  currentBotText = null;

  micBtn.classList.add('active');
  if (ownerArt) ownerArt.src = '/art/owner-listening.png';
  const label = document.getElementById('mic-label');
  if (label) label.innerText = 'LISTENING...';

  try {
    await ensureAudio();
  } catch (err) {
    console.error('Failed to start audio recording:', err);
    isRecording = false;
    micBtn.classList.remove('active');
    if (ownerArt) ownerArt.src = '/art/owner.png';
    if (label) label.innerText = 'HOLD TO SPEAK';
    return;
  }

  // Send activityStart before first chunk
  sendOrQueue(JSON.stringify({ type: 'activityStart' }));

  // Flush pre-roll
  preRollBuffer.forEach(buf => {
    sendOrQueue(buf.buffer);
    chunksSent++;
  });
  preRollBuffer = [];
  updateStatus({ chunks: chunksSent });
}

function stopMic(e) {
  if (e) {
    e.preventDefault();
    if (e.pointerId !== undefined && micBtn && micBtn.releasePointerCapture) {
      try { micBtn.releasePointerCapture(e.pointerId); } catch (err) {}
    }
  }
  if (!isRecording) return;
  isRecording = false;
  micReleaseTime = Date.now();
  if (firstReplyTime > 0 && !currentReplyLatency) {
    const latencySec = Math.max(0.1, (firstReplyTime - micStartTime) / 1000);
    currentReplyLatency = latencySec.toFixed(1) + 's';
  }

  micBtn.classList.remove('active');
  if (ownerArt) ownerArt.src = '/art/owner.png';
  const label = document.getElementById('mic-label');
  if (label) label.innerText = 'HOLD TO SPEAK';

  // Send activityEnd on release
  sendOrQueue(JSON.stringify({ type: 'activityEnd' }));
}

if (micBtn) {
  micBtn.addEventListener('pointerdown', startMic);
  micBtn.addEventListener('pointerup', stopMic);
  micBtn.addEventListener('pointercancel', stopMic);
}

// Pre-warm AudioContext on first user interaction anywhere
document.addEventListener('pointerdown', () => {
  if (!audioContext || audioContext.state === 'closed') {
    audioContext = new (window.AudioContext || window.webkitAudioContext)();
  }
  if (audioContext && audioContext.state === 'suspended') {
    audioContext.resume();
  }
}, { once: true });

// Tabs navigation
document.querySelectorAll('.nav-item').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    const target = document.getElementById(btn.dataset.target);
    if (target) target.classList.add('active');
  });
});

// Menu modal (Diagnostics)
const menuBtn = document.getElementById('menu-btn');
if (menuBtn) {
  menuBtn.addEventListener('click', () => {
    document.getElementById('menu-modal').classList.remove('hidden');
  });
}

const closeMenuBtn = document.getElementById('btn-close-menu');
if (closeMenuBtn) {
  closeMenuBtn.addEventListener('click', () => {
    document.getElementById('menu-modal').classList.add('hidden');
  });
}

const resetBtn = document.getElementById('btn-reset');
if (resetBtn) {
  resetBtn.addEventListener('click', () => {
    localStorage.clear();
    location.reload();
  });
}

// E. Stock reduction from items string
function reduceStockFromItems(itemsStr) {
  if (!itemsStr) return;
  const str = itemsStr.toLowerCase();

  stock.forEach(item => {
    const keywords = [item.name.toLowerCase(), item.key];
    if (item.key === 'rice') keywords.push('akki', 'chawal');
    if (item.key === 'toor_dal') keywords.push('dal', 'bele', 'tuvar');
    if (item.key === 'sugar') keywords.push('sakkare', 'cheeni');
    if (item.key === 'oil') keywords.push('tel', 'enne');
    if (item.key === 'milk') keywords.push('haalu', 'doodh');
    if (item.key === 'atta') keywords.push('flour');
    if (item.key === 'tea_powder') keywords.push('tea', 'chai', 'chaha');
    if (item.key === 'soap') keywords.push('sabun');
    if (item.key === 'biscuits') keywords.push('biscuit');
    if (item.key === 'eggs') keywords.push('egg', 'motte', 'anda');
    if (item.key === 'onion') keywords.push('eerulli', 'pyaz');

    const matched = keywords.some(k => str.includes(k));
    if (matched) {
      const matchNum = str.match(/(\d+(\.\d+)?)/);
      const amount = matchNum ? parseFloat(matchNum[1]) : 1;
      item.qty = Math.max(0, item.qty - amount);
    }
  });
  saveState();
}

function restoreStockFromItems(itemsStr) {
  if (!itemsStr) return;
  const str = itemsStr.toLowerCase();

  stock.forEach(item => {
    const keywords = [item.name.toLowerCase(), item.key];
    if (item.key === 'rice') keywords.push('akki', 'chawal');
    if (item.key === 'toor_dal') keywords.push('dal', 'bele', 'tuvar');
    if (item.key === 'sugar') keywords.push('sakkare', 'cheeni');
    if (item.key === 'oil') keywords.push('tel', 'enne');
    if (item.key === 'milk') keywords.push('haalu', 'doodh');
    if (item.key === 'atta') keywords.push('flour');
    if (item.key === 'tea_powder') keywords.push('tea', 'chai', 'chaha');
    if (item.key === 'soap') keywords.push('sabun');
    if (item.key === 'biscuits') keywords.push('biscuit');
    if (item.key === 'eggs') keywords.push('egg', 'motte', 'anda');
    if (item.key === 'onion') keywords.push('eerulli', 'pyaz');

    const matched = keywords.some(k => str.includes(k));
    if (matched) {
      const matchNum = str.match(/(\d+(\.\d+)?)/);
      const amount = matchNum ? parseFloat(matchNum[1]) : 1;
      item.qty += amount;
    }
  });
  saveState();
}

// State storage & UI update
function saveState() {
  localStorage.setItem('bolkhata_ledger_v2', JSON.stringify(ledger));
  localStorage.setItem('bolkhata_stock_v5', JSON.stringify(stock));
  localStorage.setItem('bolkhata_approvals_v2', JSON.stringify(approvals));
  updateUI();
}

function formatTime(timestamp) {
  const d = new Date(timestamp);
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true });
}

function undoLastEntry() {
  if (ledger.length === 0) return null;
  const lastEntry = ledger.pop();
  if (lastEntry.type === 'udhaar' && lastEntry.items) {
    restoreStockFromItems(lastEntry.items);
  }
  saveState();
  addChatStatusLine('Undone ↩');
  return lastEntry;
}

function updateUI() {
  let entriesToday = 0, udhaarTotal = 0, paidTotal = 0;
  const today = new Date().toDateString();

  const ledgerList = document.getElementById('ledger-list');
  const timelineList = document.getElementById('timeline-list');
  const btnUndoTimeline = document.getElementById('btn-undo-timeline');

  if (ledgerList) ledgerList.innerHTML = '';
  if (timelineList) timelineList.innerHTML = '';

  const balances = {};

  // D. Timeline rendering (newest first, +₹120 red, −₹500 green, time · items, undo button)
  if (ledger.length === 0) {
    if (timelineList) {
      timelineList.innerHTML = '<div style="text-align:center; color:#8C827A; padding:2.5rem 1rem; font-size:0.85rem;">No entries yet today. Hold the mic to add!</div>';
    }
    if (btnUndoTimeline) btnUndoTimeline.classList.add('hidden');
  } else {
    if (btnUndoTimeline) {
      btnUndoTimeline.classList.remove('hidden');
      btnUndoTimeline.onclick = undoLastEntry;
    }

    const reversed = [...ledger].reverse();
    reversed.forEach((entry, idx) => {
      const isLatest = idx === 0;
      const isUdhaar = entry.type === 'udhaar';
      const amountClass = isUdhaar ? 'amount-udhaar' : 'amount-paid';
      const amountSign = isUdhaar ? '+₹' : '−₹';
      const timeStr = formatTime(entry.time);
      const subText = `${timeStr}${entry.items ? ' · ' + entry.items : (isUdhaar ? ' · Udhaar' : ' · Payment')}`;

      const itemDiv = document.createElement('div');
      itemDiv.className = 'list-item';
      itemDiv.innerHTML = `
        <div class="list-item-row">
          <span class="list-item-title">${escapeHtml(entry.customerId)}</span>
          <span class="${amountClass}">${amountSign}${entry.amount}</span>
        </div>
        <div class="list-item-row">
          <span class="list-item-sub">${escapeHtml(subText)}</span>
          ${isLatest ? '<button class="btn-undo" id="btn-undo-entry">↩ Undo</button>' : ''}
        </div>
      `;
      timelineList.appendChild(itemDiv);
    });

    const entryUndoBtn = document.getElementById('btn-undo-entry');
    if (entryUndoBtn) entryUndoBtn.onclick = undoLastEntry;
  }

  // Calculate totals and balances
  ledger.forEach(entry => {
    if (new Date(entry.time).toDateString() === today) entriesToday++;
    if (!balances[entry.customerId]) balances[entry.customerId] = 0;

    if (entry.type === 'udhaar') {
      udhaarTotal += entry.amount;
      balances[entry.customerId] += entry.amount;
    } else if (entry.type === 'payment') {
      paidTotal += entry.amount;
      balances[entry.customerId] -= entry.amount;
    }
  });

  // Ledger customer balances list
  if (ledgerList) {
    const custKeys = Object.keys(balances);
    if (custKeys.length === 0) {
      ledgerList.innerHTML = '<div style="text-align:center; color:#8C827A; padding:2rem 1rem; font-size:0.85rem;">No customer balances yet.</div>';
    } else {
      custKeys.forEach(cust => {
        const bal = balances[cust];
        const isDue = bal > 0;
        ledgerList.innerHTML += `
          <div class="list-item">
            <div class="list-item-row">
              <span class="list-item-title">${escapeHtml(cust)}</span>
              <span class="${isDue ? 'amount-udhaar' : 'amount-paid'}">
                ₹${Math.abs(bal)} ${isDue ? 'Due' : 'Advance'}
              </span>
            </div>
          </div>
        `;
      });
    }
  }

  // Stat cards
  const elEntries = document.getElementById('stat-entries');
  const elUdhaar = document.getElementById('stat-udhaar');
  const elPaid = document.getElementById('stat-paid');
  if (elEntries) elEntries.innerText = entriesToday;
  if (elUdhaar) elUdhaar.innerText = '₹' + udhaarTotal;
  if (elPaid) elPaid.innerText = '₹' + paidTotal;

  // E. Stock list rendering with amber "Low" pill when below limit
  const stockList = document.getElementById('stock-list');
  if (stockList) {
    stockList.innerHTML = '';
    stock.forEach(item => {
      const isLow = item.qty <= item.min;
      stockList.innerHTML += `
        <div class="stock-item">
          <div class="stock-left">
            <div class="stock-name-row">
              <span class="stock-name">${escapeHtml(item.name)}</span>
              ${isLow ? '<span class="pill-low">Low</span>' : ''}
            </div>
            <span class="stock-price">₹${item.price}/${item.unit}</span>
          </div>
          <div class="stock-right">
            <span class="stock-qty">${item.qty} ${item.unit}</span>
          </div>
        </div>
      `;
    });
  }

  // Approvals list
  const appList = document.getElementById('approval-list');
  if (appList) {
    appList.innerHTML = '';
    let pendingApps = 0;
    approvals.forEach(a => {
      if (a.status === 'pending') {
        pendingApps++;
        appList.innerHTML += `
          <div class="list-item">
            <div class="list-item-row">
              <span class="list-item-title">${escapeHtml(a.entry.customerId)}</span>
              <span class="amount-udhaar">₹${a.amount}</span>
            </div>
            <div class="list-item-sub">${escapeHtml(a.reason)}</div>
            <div style="margin-top: 8px; display: flex; gap: 8px;">
              <button class="btn btn-secondary" onclick="resolveApprove('${a.id}', false)">Reject</button>
              <button class="btn btn-primary" onclick="resolveApprove('${a.id}', true)">Approve</button>
            </div>
          </div>
        `;
      }
    });

    const badge = document.getElementById('owner-badge');
    if (badge) {
      if (pendingApps > 0) {
        badge.innerText = pendingApps;
        badge.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
      }
    }
  }

  // Reminders list on Owner tab
  renderReminders();
}

function renderReminders() {
  const rList = document.getElementById('reminders-list');
  if (!rList) return;
  if (!reminders || reminders.length === 0) {
    rList.innerHTML = '<div style="text-align:center; color:#8C827A; padding:1.5rem 1rem; font-size:0.85rem;">No reminders scheduled.</div>';
    return;
  }
  rList.innerHTML = '';
  reminders.forEach(r => {
    const timeSaved = r.time ? formatTime(r.time) : '';
    rList.innerHTML += `
      <div class="list-item">
        <div class="list-item-row">
          <span class="list-item-title">${escapeHtml(r.customer)}</span>
          <span class="time-chip">⏰ ${escapeHtml(r.when)}</span>
        </div>
        <div class="list-item-sub" style="font-size:0.75rem; color:#8C827A; margin-top:4px;">
          Time saved: ${escapeHtml(timeSaved)}
        </div>
      </div>
    `;
  });
}

function saveReminders() {
  localStorage.setItem('bolkhata_reminders_v1', JSON.stringify(reminders));
  renderReminders();
  updateUI();
}

window.resolveApprove = function(id, approved) {
  const ap = approvals.find(a => a.id === id);
  if (ap) {
    ap.status = approved ? 'approved' : 'rejected';
    if (approved) {
      ledger.push(ap.entry);
      if (ap.entry.type === 'udhaar' && ap.entry.items) {
        reduceStockFromItems(ap.entry.items);
      }
      addChatStatusLine(`Saved ✓ ${ap.entry.customerId} · ₹${ap.amount}`);
    } else {
      addChatStatusLine('Cancelled');
    }
    saveState();
  }
};

function getCustomerBalance(customerId) {
  let bal = 0;
  ledger.forEach(e => {
    if (e.customerId === customerId) {
      if (e.type === 'udhaar') bal += e.amount;
      if (e.type === 'payment') bal -= e.amount;
    }
  });
  return bal;
}

// C. Pending Card handling
function showPending(entry, isRepeat) {
  const pCard = document.getElementById('pending-card');
  const pDetails = document.getElementById('pending-details');
  const pRepeat = document.getElementById('pending-repeat');

  if (pRepeat) {
    if (isRepeat) pRepeat.classList.remove('hidden');
    else pRepeat.classList.add('hidden');
  }

  if (pDetails) {
    pDetails.innerHTML = `
      <b>Customer:</b> ${escapeHtml(entry.customerId)}<br>
      <b>Items:</b> ${escapeHtml(entry.items || 'General items')}<br>
      <b>Amount:</b> ₹${entry.amount} (${entry.type.toUpperCase()})
    `;
  }

  pCard.classList.remove('hidden');

  document.getElementById('btn-confirm').onclick = () => {
    confirmPendingEntry();
  };

  document.getElementById('btn-cancel').onclick = () => {
    cancelPendingEntry();
  };
}

function confirmPendingEntry(notifyServer = true) {
  if (!pendingAction) return false;
  const entry = pendingAction;
  ledger.push(entry);

  if (entry.type === 'udhaar' && entry.items) {
    reduceStockFromItems(entry.items);
  }

  // Flash "Saved ✓"
  const toast = document.getElementById('save-toast');
  if (toast) {
    toast.classList.remove('hidden');
    setTimeout(() => toast.classList.add('hidden'), 2000);
  }

  // Switch owner image to owner-saved.png for 2 seconds
  if (ownerArt) {
    ownerArt.src = '/art/owner-saved.png';
    setTimeout(() => {
      ownerArt.src = '/art/owner.png';
    }, 2000);
  }

  pendingAction = null;
  document.getElementById('pending-card').classList.add('hidden');
  saveState();

  addChatStatusLine(`Saved ✓ ${entry.customerId} · ₹${entry.amount}`);

  if (notifyServer) {
    micStartTime = Date.now();
    micReleaseTime = Date.now();
    firstReplyTime = 0;
    firstAudioTime = 0;
    currentReplyLatency = null;
    turnHasBotBubble = false;
    currentGeminiText = null;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'clientContent', data: { turns: [{ role: 'user', parts: [{ text: 'Confirm' }] }], turnComplete: true } }));
    }
  }
  return true;
}

function cancelPendingEntry(notifyServer = true) {
  if (!pendingAction) return false;
  pendingAction = null;
  document.getElementById('pending-card').classList.add('hidden');

  addChatStatusLine('Cancelled');

  if (notifyServer) {
    micStartTime = Date.now();
    micReleaseTime = Date.now();
    firstReplyTime = 0;
    firstAudioTime = 0;
    currentReplyLatency = null;
    turnHasBotBubble = false;
    currentGeminiText = null;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'clientContent', data: { turns: [{ role: 'user', parts: [{ text: 'Cancel' }] }], turnComplete: true } }));
    }
  }
  return true;
}

// Tool Calls
async function handleToolCall(toolCall) {
  toolRanInCurrentTurn = true;
  const responses = [];

  for (const call of toolCall.functionCalls) {
    // Requirement 4: Handle each functionCall id only once
    if (handledCallIds.has(call.id)) {
      console.log('Skipping already handled call id:', call.id);
      continue;
    }
    handledCallIds.add(call.id);

    let result = {};
    const args = call.args;

    // Requirement 1, 2, 3: Find Customer with Area Matching & Fuzzy Names
    if (call.name === 'find_customer') {
      const queryName = args.customer_name || args.name || '';
      const queryArea = args.area || '';
      const searchRes = findMatchingCustomers(queryName, queryArea);

      if (searchRes.matches.length === 1) {
        // Single match found!
        const c = searchRes.matches[0];
        const displayId = c.area ? `${c.name} ${c.area}` : c.name;
        result = {
          found: true,
          customer_name: c.name,
          area: c.area,
          customerId: displayId,
          balance: getCustomerBalance(displayId)
        };
      } else if (searchRes.matches.length > 1) {
        // 2+ matches and area was not specified -> Ask "which one?"
        const suggestions = searchRes.matches.map(c => c.area ? `${c.name} ${c.area}` : c.name);
        result = {
          found: true,
          multiple: true,
          suggestions: suggestions,
          prompt: `Which ${queryName}? ${suggestions.join(' or ')}?`
        };
      } else {
        // Requirement 2: New customer -> Ask to add to khata!
        result = {
          found: false,
          is_new: true,
          customer_name: searchRes.cleanName || queryName,
          area: searchRes.cleanArea || queryArea,
          message: `${searchRes.cleanName || queryName} is new. Add to khata?`
        };
      }
    } 
    else if (call.name === 'add_credit' || call.name === 'record_payment') {
      const rawName = args.customer_name || args.name || args.customerId || '';
      const rawArea = args.area || '';
      const isNew = !!args.new_customer;

      let matchedCust = null;
      let displayId = '';

      if (!isNew) {
        const searchRes = findMatchingCustomers(rawName, rawArea);
        if (searchRes.matches.length === 1) {
          matchedCust = searchRes.matches[0];
          displayId = matchedCust.area ? `${matchedCust.name} ${matchedCust.area}` : matchedCust.name;
        } else if (searchRes.matches.length > 1) {
          // Multiple matches and area wasn't specified
          const suggestions = searchRes.matches.map(c => c.area ? `${c.name} ${c.area}` : c.name);
          result = {
            found: true,
            multiple: true,
            suggestions: suggestions,
            message: `Which ${rawName}? ${suggestions.join(' or ')}?`
          };
          responses.push({ id: call.id, name: call.name, response: result });
          if (!currentTemplateText) {
            currentTemplateText = `Which ${rawName}? ${suggestions.join(' or ')}?`;
          }
          continue;
        } else {
          // New customer detected!
          result = {
            found: false,
            is_new: true,
            customer_name: rawName,
            area: rawArea,
            message: `${rawName} is new. Add to khata?`
          };
          responses.push({ id: call.id, name: call.name, response: result });
          if (!currentTemplateText) {
            currentTemplateText = `${rawName} is new. Add her to the khata?`;
          }
          continue;
        }
      } else {
        // Requirement 2: Create new customer on yes/confirmation
        const newId = (rawName + (rawArea ? '_' + rawArea : '')).toLowerCase().replace(/[\s\-_]/g, '_');
        matchedCust = { id: newId, name: rawName, area: rawArea };
        customers.push(matchedCust);
        saveCustomers();
        displayId = rawArea ? `${rawName} ${rawArea}` : rawName;
      }

      const isRepeat = ledger.some(e => e.customerId === displayId && e.amount === args.amount && (Date.now() - e.time) < 10*60000);
      const bal = getCustomerBalance(displayId);
      const newBal = call.name === 'add_credit' ? bal + args.amount : bal - args.amount;

      const entry = {
        id: Date.now().toString(),
        type: call.name === 'add_credit' ? 'udhaar' : 'payment',
        customerId: displayId,
        amount: args.amount,
        items: args.items,
        time: Date.now()
      };

      if (call.name === 'add_credit' && (args.amount > 2000 || newBal > 4000)) {
        approvals.push({ id: entry.id, status: 'pending', entry: entry, amount: args.amount, reason: 'High Udhaar/Balance Alert' });
        saveState();
        result = { status: 'requires_approval', message: 'Sent to Owner tab' };
        if (!currentTemplateText) {
          currentTemplateText = `High balance! Sent approval request to Owner tab for ${displayId} (₹${args.amount}).`;
        }
      } else {
        pendingAction = entry;
        showPending(entry, isRepeat);
        result = { status: 'pending_confirmation', actionId: entry.id };
        if (!currentTemplateText) {
          currentTemplateText = getPendingConfirmFallback(displayId, args.amount, args.items);
        }
      }
    }
    else if (call.name === 'confirm_action') {
      if (pendingAction && (!args.actionId || pendingAction.id === args.actionId)) {
        const confirmedCustomer = pendingAction.customerId;
        const confirmedAmount = pendingAction.amount;
        confirmPendingEntry(false);
        result = { status: 'confirmed', customerId: confirmedCustomer, amount: confirmedAmount };
      } else {
        result = { status: 'nothing_pending', message: 'Nothing to confirm right now' };
        if (!currentTemplateText) {
          currentTemplateText = 'Nothing to confirm right now';
        }
      }
    }
    else if (call.name === 'update_stock') {
      const item = stock.find(s => s.name.toLowerCase().includes(args.itemName.toLowerCase()) || s.key.includes(args.itemName.toLowerCase()));
      if (item) {
        item.qty += args.quantity;
        saveState();
        result = { status: 'stock_updated', currentStock: item.qty };
      } else {
        result = { status: 'stock_item_not_found' };
      }
    }
    else if (call.name === 'get_balance') {
      const rawName = args.customer_name || args.name || args.customerId || '';
      const rawArea = args.area || '';
      const searchRes = findMatchingCustomers(rawName, rawArea);
      const cust = searchRes.matches.length > 0 ? searchRes.matches[0] : null;
      const displayId = cust ? (cust.area ? `${cust.name} ${cust.area}` : cust.name) : rawName;
      result = { balance: getCustomerBalance(displayId), customer: displayId };
      if (!currentTemplateText) {
        currentTemplateText = `${displayId} current balance: ₹${result.balance}`;
      }
    }
    else if (call.name === 'cancel_action') {
      if (pendingAction) {
        cancelPendingEntry(false);
        result = { status: 'cancelled' };
      } else {
        result = { status: 'nothing_pending' };
      }
    }
    else if (call.name === 'undo_last') {
      if (pendingAction) {
        cancelPendingEntry(false);
        result = { status: 'cancelled_pending' };
      } else {
        const removed = undoLastEntry();
        if (removed) {
          result = { status: 'undone', customerId: removed.customerId, amount: removed.amount };
        } else {
          result = { status: 'nothing_to_undo' };
        }
      }
      updateUI();
    }
    else if (call.name === 'schedule_reminder') {
      const rawCustomer = args.customer_name || args.customer || 'Customer';
      const rawArea = args.area ? ` ${args.area}` : '';
      const customer = rawCustomer + rawArea;
      const when = args.when || 'soon';
      const time = Date.now();
      reminders.push({ customer, when, time });
      saveReminders();
      renderReminders();
      result = { status: 'reminder_saved' };
    }
    else if (call.name === 'request_owner_approval') {
      const custName = args.customer_name || 'Customer';
      const custArea = args.area ? ` ${args.area}` : '';
      const displayId = custName + custArea;
      const entry = {
        id: Date.now().toString(),
        type: 'udhaar',
        customerId: displayId,
        amount: args.amount,
        time: Date.now()
      };
      approvals.push({ id: entry.id, status: 'pending', entry: entry, amount: args.amount, reason: args.reason || 'High Udhaar Alert' });
      saveState();
      result = { status: 'requires_approval', message: 'Sent to Owner tab' };
    }
    else {
      result = { status: 'error', message: 'unknown tool' };
    }

    responses.push({ id: call.id, name: call.name, response: result });
  }

  if (ws && ws.readyState === WebSocket.OPEN && responses.length > 0) {
    ws.send(JSON.stringify({ type: 'toolResponse', data: { functionResponses: responses } }));
  }
}

// Requirement 5: Check access code on startup; if missing, show notice
if (!code) {
  const chatContainer = document.getElementById('chat-container');
  if (chatContainer) {
    chatContainer.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">🔒</div>
        <div class="empty-title">Access Code Required</div>
        <div class="empty-subtitle">Open the link with <code>?code=YOUR_ACCESS_CODE</code> to access BolKhata.</div>
      </div>
    `;
  }
  updateStatus({ server: 'closed', error: 'Missing ?code=' });
} else {
  connect();
}

// Format header date
try {
  const todayStr = new Intl.DateTimeFormat('en-US', { weekday: 'long', day: 'numeric', month: 'short' }).format(new Date());
  const headerDateEl = document.getElementById('header-date');
  if (headerDateEl) headerDateEl.innerText = `Udupi • ${todayStr}`;
} catch (e) {}

updateUI();
renderReminders();
