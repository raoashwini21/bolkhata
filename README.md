# BolKhata (बोलखाता / ಬೋಲ್‌ಖಾತಾ)

> **Voice Khata for Kirana Shops** — Multilingual voice ledger powered by Gemini Live on Google Cloud.

BolKhata is a real-time, voice-first ledger (khata) designed for Indian kirana (grocery) shopkeepers and helpers. Instead of navigating menus or typing on keyboards with busy hands, shopkeepers simply hold the mic and speak naturally in **Kannada (ಕನ್ನಡ)**, **Hindi (हिंदी)**, **English**, or mixed conversational dialects to record credit (*udhaar*), log payments (*jama*), query customer balances, track inventory stock, and set payment collection reminders.

---

## How It Works

```
┌─────────────────────────────────┐
│        Kirana Store UI          │
│  (AudioWorklet PCM 16kHz stream) │
└──────────────┬──────────────────┘
               │  WebSocket (Bidirectional)
               ▼
┌─────────────────────────────────┐
│     Cloud Run Relay Server      │
│  (Express + WS + Access Auth)   │
└──────────────┬──────────────────┘
               │  Vertex AI Live Session
               ▼
┌──────────────────────────────────────────────┐
│  Gemini Multimodal Live API on Vertex AI     │
│  - Real-time Bidirectional Audio (Sulafat)   │
│  - Tool / Function Calling & Native Speech   │
└──────────────────────────────────────────────┘
```

1. **Audio Streaming & Voice Interaction**: The browser captures audio using an `AudioWorklet` processor at 16kHz PCM and streams it across an authenticated WebSocket connection to the Cloud Run server.
2. **Cloud Run Relay**: The server maintains an isolated, low-latency live session with the Gemini Multimodal Live API on Vertex AI (`@google/genai`). It streams bidirectional audio, tool declarations, model output audio (24kHz PCM), and real-time speech transcriptions.
3. **Tool Calling & Ledger Intelligence**:
   - `find_customer`: Identifies customers by name and neighborhood or landmark (e.g., *Ramesh Bus Stand* vs. *Ramesh Temple Road*).
   - `add_credit`: Stages an *udhaar* entry and adjusts stock levels for purchased commodities.
   - `record_payment`: Records cash or digital payments to reduce a customer's balance.
   - `get_balance`: Queries customer dues instantly.
   - `update_stock`: Restocks items or logs deliveries.
   - `schedule_reminder`: Schedules payment follow-up reminders.
   - `undo_last`: Reverses the previous transaction and restores stock.
4. **Pending → Confirm Guardrail**:
   - All financial mutations first create a **Pending Card** on screen displaying customer name, purchased items, and the amount.
   - The shopkeeper can confirm or cancel via voice (*"Confirm"*, *"Haan note kar lo"*, *"Beda cancel maadi"*) or with one tap on the Confirm/Cancel buttons.
   - Large credit amounts or balances exceeding safety limits are routed for explicit owner approval.
5. **Clean Status Updates**:
   - Actions provide centered confirmations (`Saved ✓ <customer> · ₹<amount>`, `Cancelled`, `Undone ↩`).
   - Gemini's voice reply is accompanied by a single response bubble showing the live transcription and an ultra-fast response latency chip (`⚡ <time>s`).

---

## The Stack

- **Frontend**: Vanilla JavaScript (ES6+), AudioWorklet API, Web Audio API, HTML5, Vanilla CSS (warm, accessible kirana-counter UI with custom art assets).
- **Backend**: Node.js 20+, Express, `ws` (WebSockets), `@google/genai` Vertex AI SDK.
- **AI Model**: Gemini Multimodal Live API on Google Cloud Vertex AI (with voice configuration and real-time audio input/output transcription).
- **Infrastructure**: Google Cloud Run (containerized via Docker), Google Cloud Build, Vertex AI.

---

## Deployment Guide

### Prerequisites

- A Google Cloud Project with billing and the **Vertex AI API** (`aiplatform.googleapis.com`) enabled.
- Google Cloud CLI (`gcloud`) installed and authorized.

### 1. Clone & Configure

```bash
git clone https://github.com/<your-username>/bolkhata.git
cd bolkhata
```

### 2. Deploy to Google Cloud Run

Deploy the container directly from source. Pass your desired access code via the `ACCESS_CODE` environment variable:

```bash
gcloud run deploy bolkhata \
  --source . \
  --region asia-south1 \
  --allow-unauthenticated \
  --set-env-vars ACCESS_CODE=YOUR_ACCESS_CODE_HERE
```

*Note: Replace `YOUR_ACCESS_CODE_HERE` with your preferred secret pass-code.*

### 3. Accessing the Application

Once deployed, open the application in a supported web browser (Chrome, Edge, Safari) by appending your configured access code as a query parameter:

```
https://<YOUR-SERVICE-URL>/?code=YOUR_ACCESS_CODE_HERE
```

If the `?code=` query parameter is missing or does not match `ACCESS_CODE`, the application displays an authorization lock notice and refuses WebSocket connections.

---

## Local Development

1. Install dependencies:
   ```bash
   npm install
   ```

2. Set environment variables:
   ```bash
   export GOOGLE_CLOUD_PROJECT="your-gcp-project-id"
   export ACCESS_CODE="test-code"
   export PORT=8080
   ```

3. Ensure Google Application Default Credentials are set:
   ```bash
   gcloud auth application-default login
   ```

4. Start the server:
   ```bash
   npm start
   ```

5. Open `http://localhost:8080/?code=test-code` in your browser.

---

## Acknowledgments

Built with Gemini CLI in Google Cloud Shell.
