# Setup & Installation

## Prerequisites

- **Node.js** 20+ (LTS recommended)
- **npm** 10+
- An ElevenLabs API key and voice ID (required for TTS; also used for STT when `STT_PROVIDER=elevenlabs`)
- An OpenRouter API key
- A Deepgram API key *(only required when `STT_PROVIDER=deepgram`)*
- A Twilio account with a phone number configured for voice *(only required when `INPUT_MODE=twilio`)*

## Installation

```bash
# Clone the repository
git clone <repo-url>
cd dental-reception

# Install dependencies
npm install
```

## Environment Configuration

Copy the example environment file and fill in your credentials:

```bash
cp .env.example .env
```

### Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `PORT` | No | `3000` | Server port |
| `DATABASE_PATH` | No | `./dental.db` | Path to SQLite database file |
| `INPUT_MODE` | No | `twilio` | `twilio` (production) or `local` (mic/speaker testing) |
| `OPENROUTER_API_KEY` | **Yes** | — | OpenRouter API key for LLM access |
| `LLM_MODEL` | **Yes** | — | LLM model identifier on OpenRouter (e.g. `google/gemini-2.0-flash`) |
| `STT_PROVIDER` | No | `deepgram` | Speech-to-text provider: `deepgram` or `elevenlabs` |
| `BARGE_IN_ENABLED` | No | `false` | Enable barge-in interruption: `true` or `false` |
| `DEEPGRAM_API_KEY` | Conditional | — | Required when `STT_PROVIDER=deepgram` |
| `ELEVENLABS_API_KEY` | **Yes** | — | ElevenLabs API key (TTS always; STT when `STT_PROVIDER=elevenlabs`) |
| `ELEVENLABS_VOICE_ID` | **Yes** | — | ElevenLabs voice ID for TTS |
| `TWILIO_ACCOUNT_SID` | Conditional | — | Required when `INPUT_MODE=twilio` |
| `TWILIO_AUTH_TOKEN` | Conditional | — | Required when `INPUT_MODE=twilio` |
| `TWILIO_PHONE_NUMBER` | Conditional | — | Required when `INPUT_MODE=twilio` |

All variables are validated at startup using Zod. The server will refuse to start if any required variable is missing or invalid, printing a descriptive error that names the missing variables.

### Choosing an STT Provider

**ElevenLabs Scribe v2 Realtime** (`STT_PROVIDER=elevenlabs`):
- Uses the same `ELEVENLABS_API_KEY` already required for TTS — no extra credential needed
- Natively accepts Twilio's mulaw 8kHz audio without transcoding
- Polish in the "excellent accuracy" tier (WER ≤ 5%)
- Built-in VAD-based auto-commit; ~150ms latency

**Deepgram nova-3** (`STT_PROVIDER=deepgram`):
- Requires a separate `DEEPGRAM_API_KEY`
- Discrete `SpeechStarted` VAD event for precise barge-in detection
- Polish language support with punctuation and endpointing

### Enabling Barge-In

Set `BARGE_IN_ENABLED=true` to let callers interrupt the bot mid-sentence. When enabled:
- The TTS stream is aborted on voice activity
- Twilio's audio buffer is cleared immediately
- The caller's interrupting speech is still transcribed and processed
- The LLM receives a Polish system note explaining the interruption

Set `BARGE_IN_ENABLED=false` (default) to ignore voice activity while the bot is speaking — useful while tuning STT sensitivity or during testing.

## Database Setup

Generate and run migrations, then seed with test data:

```bash
# Generate migration files from schema
npm run db:generate

# Apply migrations to create tables
npm run db:migrate

# Seed with test data (2 dentists, 1 patient, 3 appointments)
npm run db:seed
```

### Seed Data

The seed script creates:

| Entity | Details |
|--------|---------|
| Dentists | dr. Anna Kowalska (stomatolog ogólny), dr. Piotr Nowak (ortodonta) |
| Working hours | Monday-Friday 09:00-17:00 for both dentists |
| Patient | Phone: +48123456789 |
| Appointments | 3 future appointments spread across both dentists |

### Database Management

```bash
# Open Drizzle Studio (visual DB browser)
npm run db:studio
```

You can also inspect the database directly:
```bash
sqlite3 dental.db "SELECT * FROM dentists;"
```

## Running the Server

### Development

```bash
npm run dev
```

This starts the server with `nodemon` + `tsx` for automatic restarts on file changes. Pino logger outputs pretty-printed colored logs in development mode.

### Production

```bash
# Compile TypeScript
npm run build

# Run compiled JavaScript
npm start
```

In production (`NODE_ENV=production`), Pino outputs structured JSON logs.

### Local Testing (Without Twilio)

Set `INPUT_MODE=local` to test using your computer's microphone and speaker instead of a real phone call:

```bash
# Terminal 1 — start the server
npm run dev

# Terminal 2 — start a local call session
npm run local
```

The local client connects to `WSS /local/stream`, records from your microphone, and plays TTS audio through your speaker. This mode does not require Twilio credentials.

## Verification

After starting the server, verify everything is working:

```bash
# Health check - should return { "status": "ok", "db": "connected" }
curl http://localhost:3000/health

# List appointments for a date
curl "http://localhost:3000/admin/appointments?date=2026-02-27"

# Check available slots
curl "http://localhost:3000/admin/slots?date=2026-02-27"

# View call logs
curl http://localhost:3000/admin/calls
```

The startup log will confirm the active configuration:
```
Server running on http://localhost:3000
Input mode: twilio
STT provider: elevenlabs
Barge-in: enabled
```

## Twilio Configuration

To receive phone calls, you need to expose your local server to the internet and configure Twilio:

### 1. Expose with ngrok (or similar)

```bash
ngrok http 3000
```

Note the HTTPS URL (e.g., `https://abc123.ngrok.io`).

### 2. Configure Twilio Voice Webhook

In your Twilio Console:

1. Go to **Phone Numbers** > **Manage** > **Active numbers**
2. Select your phone number
3. Under **Voice Configuration**:
   - **A call comes in**: Webhook
   - **URL**: `https://abc123.ngrok.io/twilio/voice`
   - **HTTP Method**: POST

### 3. Test

Call your Twilio phone number. You should hear the AI receptionist greet you in Polish.

## NPM Scripts

| Script | Description |
|--------|-------------|
| `npm run dev` | Start dev server with hot reload (nodemon + tsx) |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm start` | Run compiled production build |
| `npm run local` | Start a local mic/speaker test session |
| `npm run db:generate` | Generate Drizzle migration files from schema |
| `npm run db:migrate` | Apply pending migrations |
| `npm run db:seed` | Seed database with test data |
| `npm run db:studio` | Open Drizzle Studio visual database browser |

## Troubleshooting

### Server won't start — environment validation error

Check that all required variables are set in `.env`. The error output names the missing or invalid variables. Common mistakes:
- Missing `DEEPGRAM_API_KEY` when `STT_PROVIDER=deepgram` (the default)
- Missing Twilio credentials when `INPUT_MODE=twilio` (the default)

### Port already in use (EADDRINUSE)

Kill the process occupying the port:
```bash
lsof -ti:3000 | xargs kill -9
```

### Database errors

Delete the database file and re-run migrations and seed:
```bash
rm dental.db
npm run db:migrate
npm run db:seed
```

### Twilio not connecting to WebSocket

Ensure your ngrok URL is correct and uses `https://`. Twilio requires a publicly accessible HTTPS endpoint. The WebSocket upgrade from `wss://` happens automatically once the TwiML response is served.

### Barge-in not triggering

- Confirm `BARGE_IN_ENABLED=true` is set and the server restarted
- Check the startup log: it prints `Barge-in: enabled`
- If using `STT_PROVIDER=elevenlabs`, `onSpeechStarted` fires on the first non-empty partial transcript, so there may be a ~100ms delay vs. Deepgram's discrete VAD event
- Verify the Twilio `clear` message appears in server logs when you speak over the bot
