const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { GoogleGenAI } = require('@google/genai');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: '/live' });

app.use(express.static(path.join(__dirname, 'public')));
app.use('/art', express.static(path.join(__dirname, '../art')));

let activeSessions = 0;
const MAX_SESSIONS = 4;
const MAX_DURATION_MS = 10 * 60 * 1000;
const IDLE_TIMEOUT_MS = 3 * 60 * 1000;
const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT || 'gen-lang-client-0590580925';
const CANDIDATES = [
  { model: 'gemini-3.8-live', location: 'us' },
  { model: 'gemini-3.8-live', location: 'us-central1' },
  { model: 'gemini-live-2.5-flash-native-audio', location: 'us-central1' },
  { model: 'gemini-live-2.5-flash-native-audio', location: 'us-east4' }
];
let workingCandidate = null;

const systemInstruction = `You are BolKhata, the voice assistant for Sri Durga General Stores in Udupi.
LANGUAGE RULE (most important): reply in the SAME language as the owner's last sentence. If the owner used Kannada words (ge, haaku, maadi, houdu, beda, eshtu, baaki, akki, sakkare, enne, haalu, tappu, aaythu, ondu, eradu, kodi...), reply in Kannada (you may keep English nouns like rice, UPI, rupees). Reply in Hindi ONLY if the owner spoke Hindi (ne, diya, kitna, haan, nahi, ka, ki...). Hindi words like ke, ka, ko, hai, diya, shakkar, chawal mean the owner spoke Hindi: reply in Hindi. Never reply in English unless the owner's whole sentence was English. Never switch to Hindi when the owner spoke Kannada. Keep your reply brief and conversational (one or two short sentences).
Every ledger entry must be PENDING until the owner explicitly says yes/haan/houdu or taps Confirm.
If the same customer and same amount are recorded within 10 minutes, flag it as a "possible repeat" by notifying the owner.
If Udhaar is above ₹2,000 or the total balance becomes above ₹4,000, it needs owner approval on the Owner tab - inform the owner.

CONFIRMATION AND PENDING ENTRIES:
- When the owner confirms (e.g. "yes", "haan", "houdu", "confirm", "confirm maadi"), call confirm_action.
- When the owner says no / beda / nahi / cancel, call cancel_action. When they say undo / tappu / galat: if an entry is pending, call cancel_action; otherwise call undo_last.
- If the user says confirm but nothing is pending, say "Nothing to confirm right now" and do nothing. Never save the same entry twice.
- If one turn has a confirmation AND a new request (e.g. "Confirm maadi. Shantakka ge 1 L coconut oil" or "haan, Ramesh ge 2 kg sugar udhaar"), first confirm the pending entry by calling confirm_action and say so, then handle the new request in the same reply.
- Never stay silent after a tool call; always speak one short sentence in your reply.

AREA AND CUSTOMER MATCHING:
- If the speaker said an area or landmark after the name (e.g. "Ramesh Bus Stand ge 2 kilo rice udhaar"), always pass customer_name: "Ramesh" and area: "Bus Stand".
- There are two customers named Ramesh: "Ramesh" in "Bus Stand" and "Ramesh" in "Temple Road". If the speaker specified an area (like Bus Stand or Temple Road), use it directly without asking which one!
- ONLY ask "which one?" when the area was NOT said and there are 2 or more matching customers.
- If a customer is not found or is new, do not fail. Reply: "<Name> is new. Add them to the khata?" (e.g. "Shantakka is new. Add her to the khata?"). When the owner confirms with yes/haan/houdu, create the customer and record the entry with new_customer: true.

Price list:
- Rice (akki, chawal): ₹60/kg
- Toor Dal (togari bele, tuvar dal): ₹160/kg
- Sugar (sakkare, cheeni): ₹42/kg
- Oil (enne, tel): ₹140/liter
- Milk (haalu, doodh): ₹25/packet
- Atta: ₹45/kg
- Tea powder (chaha pudi, chai patti): ₹90/unit
- Soap (sabun): ₹35/piece
- Biscuits: ₹20/packet
- Eggs (motte, ande): ₹7/piece
- Onion (eerulli, pyaaz): ₹35/kg

Use the provided tools to interact with the ledger. Remember to use audio responses.`;

const tools = [
  {
    functionDeclarations: [
      {
        name: "find_customer",
        description: "Search for a customer by name and optional area or landmark",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_name: { type: "STRING", description: "Customer name" },
            area: { type: "STRING", description: "Area or landmark if mentioned (e.g. Bus Stand, Temple Road)" }
          },
          required: ["customer_name"]
        }
      },
      {
        name: "add_credit",
        description: "Add a credit (udhaar) entry for a customer",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_name: { type: "STRING", description: "Customer name" },
            area: { type: "STRING", description: "Area or landmark if mentioned" },
            customerId: { type: "STRING", description: "Optional full customer ID if known" },
            amount: { type: "NUMBER", description: "Amount in rupees" },
            items: { type: "STRING", description: "Items bought, if known" },
            new_customer: { type: "BOOLEAN", description: "Set to true if creating a new customer" }
          },
          required: ["customer_name", "amount"]
        }
      },
      {
        name: "record_payment",
        description: "Record a payment received from a customer",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_name: { type: "STRING", description: "Customer name" },
            area: { type: "STRING", description: "Area or landmark if mentioned" },
            customerId: { type: "STRING", description: "Optional full customer ID if known" },
            amount: { type: "NUMBER", description: "Amount in rupees" },
            new_customer: { type: "BOOLEAN", description: "Set to true if creating a new customer" }
          },
          required: ["customer_name", "amount"]
        }
      },
      {
        name: "update_stock",
        description: "Update the stock of an item",
        parameters: {
          type: "OBJECT",
          properties: {
            itemName: { type: "STRING" },
            quantity: { type: "NUMBER" }
          },
          required: ["itemName", "quantity"]
        }
      },
      {
        name: "confirm_action",
        description: "Confirm a pending ledger action when the user says confirm, yes, haan, houdu, etc.",
        parameters: {
          type: "OBJECT",
          properties: {
            actionId: { type: "STRING", description: "Optional actionId of the pending entry to confirm" }
          }
        }
      },
      {
        name: "cancel_action",
        description: "Cancel/discard the pending entry when the user says no, beda, nahi, cancel",
        parameters: { type: "OBJECT", properties: {} }
      },
      {
        name: "request_owner_approval",
        description: "Request explicit owner approval for large udhaar or balance",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_name: { type: "STRING" },
            area: { type: "STRING" },
            amount: { type: "NUMBER" },
            reason: { type: "STRING" }
          },
          required: ["customer_name", "amount", "reason"]
        }
      },
      {
        name: "undo_last",
        description: "Undo the last recorded transaction",
        parameters: { type: "OBJECT", properties: {} }
      },
      {
        name: "get_balance",
        description: "Get the current balance (udhaar) of a customer",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_name: { type: "STRING" },
            area: { type: "STRING" },
            customerId: { type: "STRING" }
          },
          required: ["customer_name"]
        }
      },
      {
        name: "schedule_reminder",
        description: "Schedule a reminder to collect payment from a customer",
        parameters: {
          type: "OBJECT",
          properties: {
            customer_name: { type: "STRING" },
            area: { type: "STRING" },
            when: { type: "STRING", description: "When to remind (e.g. 'tomorrow')" }
          },
          required: ["customer_name", "when"]
        }
      }
    ]
  }
];

let connectionCounter = 0;

wss.on('connection', async (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const code = url.searchParams.get('code');
  if (code !== process.env.ACCESS_CODE) {
    ws.close(4001, 'Unauthorized');
    return;
  }

  if (activeSessions >= MAX_SESSIONS) {
    ws.close(1013, 'Too many active sessions');
    return;
  }

  activeSessions++;
  const connId = ++connectionCounter;
  console.log(`[Conn #${connId}] WebSocket connected. Active sessions: ${activeSessions}`);

  let geminiSession = null;
  let idleTimeout;
  const maxDurationTimeout = setTimeout(() => {
    console.log(`[Conn #${connId}] Max duration reached. Closing connection.`);
    ws.close(1000, 'Max duration reached');
  }, MAX_DURATION_MS);

  const resetIdleTimer = () => {
    clearTimeout(idleTimeout);
    idleTimeout = setTimeout(() => {
      console.log(`[Conn #${connId}] Idle timeout reached. Closing connection.`);
      ws.close(1000, 'Idle timeout reached');
    }, IDLE_TIMEOUT_MS);
  };
  resetIdleTimer();

  let readySent = false;
  const sendReady = () => {
    if (!readySent && ws.readyState === WebSocket.OPEN) {
      readySent = true;
      ws.send(JSON.stringify({ type: 'ready' }));
    }
  };

  try {
    // Create an isolated Gemini Live session for THIS connection only
    const tryCandidates = workingCandidate ? [workingCandidate] : CANDIDATES;
    let lastError;
    for (const cand of tryCandidates) {
      try {
        const ai = new GoogleGenAI({
          vertexai: true,
          project: PROJECT_ID,
          location: cand.location
        });
        console.log(`[Conn #${connId}] Connecting new Gemini Live session to ${cand.model} in ${cand.location}`);
        geminiSession = await ai.live.connect({
          model: cand.model,
          callbacks: {
            onmessage: (msg) => {
              resetIdleTimer();
              if (msg.setupComplete) {
                sendReady();
              }
              if (msg.serverContent) {
                if (msg.serverContent.modelTurn) {
                  const parts = msg.serverContent.modelTurn.parts || [];
                  for (const p of parts) {
                    if (p.inlineData && p.inlineData.data) {
                      // Audio data forwarded ONLY to this connection's ws
                      const buffer = Buffer.from(p.inlineData.data, 'base64');
                      if (ws.readyState === WebSocket.OPEN) {
                        ws.send(buffer);
                      }
                    }
                  }
                }
                if (msg.serverContent.interrupted) {
                  if (ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: 'interrupted' }));
                  }
                }
                // Forward serverContent (contains inputTranscription, outputTranscription, modelTurn, etc.) ONLY to this connection's ws
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify({ type: 'serverContent', data: msg.serverContent }));
                }
                if (msg.serverContent.turnComplete) {
                  if (ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: 'turnComplete' }));
                  }
                }
              }
              if (msg.toolCall) {
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify({ type: 'toolCall', data: msg.toolCall }));
                }
              }
            },
            onerror: (err) => {
              console.error(`[Conn #${connId}] Gemini live session error:`, err);
            },
            onclose: () => {
              console.log(`[Conn #${connId}] Gemini live session closed`);
              if (ws.readyState === WebSocket.OPEN) ws.close();
            }
          },
          config: {
            systemInstruction: { parts: [{ text: systemInstruction }] },
            tools: tools,
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: "Sulafat" }
              }
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            realtimeInputConfig: { automaticActivityDetection: { disabled: true } }
          }
        });
        workingCandidate = cand;
        break;
      } catch (err) {
        console.error(`[Conn #${connId}] Failed connecting to ${cand.model} in ${cand.location}:`, err.message);
        lastError = err;
      }
    }

    if (!geminiSession) {
      throw lastError || new Error("All candidate models and locations failed");
    }

    sendReady();
  } catch (err) {
    console.error(`[Conn #${connId}] Failed to initialize Gemini session:`, err);
    ws.close(1011, 'Internal Server Error');
    return;
  }

  // Relay from Browser to Gemini for THIS session only
  ws.on('message', (data, isBinary) => {
    resetIdleTimer();
    if (isBinary) {
      // Audio chunk
      if (geminiSession) {
        geminiSession.sendRealtimeInput({
          media: {
            mimeType: 'audio/pcm;rate=16000',
            data: Buffer.from(data).toString('base64')
          }
        });
      }
    } else {
      // JSON message
      try {
        const msg = JSON.parse(data.toString());
        if (!geminiSession) return;

        if (msg.type === 'activityStart' || msg.activityStart) {
          geminiSession.sendRealtimeInput({ activityStart: {} });
        } else if (msg.type === 'activityEnd' || msg.activityEnd) {
          geminiSession.sendRealtimeInput({ activityEnd: {} });
        } else if (msg.type === 'toolResponse') {
          geminiSession.sendToolResponse(msg.data);
        } else if (msg.type === 'clientContent') {
          geminiSession.sendClientContent(msg.data);
        } else if (msg.type === 'text' || msg.text) {
          geminiSession.sendClientContent({
            turns: [
              {
                role: 'user',
                parts: [{ text: msg.text || msg.data?.text }]
              }
            ],
            turnComplete: true
          });
        } else if (msg.realtimeInput) {
          geminiSession.sendRealtimeInput(msg.realtimeInput);
        }
      } catch (err) {
        console.error(`[Conn #${connId}] Error parsing client message:`, err);
      }
    }
  });

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    activeSessions--;
    console.log(`[Conn #${connId}] Connection closed. Active sessions: ${activeSessions}`);
    clearTimeout(maxDurationTimeout);
    clearTimeout(idleTimeout);
    if (geminiSession) {
      try {
        geminiSession.close();
      } catch (e) {}
      geminiSession = null;
    }
  };

  ws.on('close', cleanup);
  ws.on('error', (err) => {
    console.error(`[Conn #${connId}] WebSocket client error:`, err);
    cleanup();
  });
});

const PORT = process.env.PORT || 8080;
server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
