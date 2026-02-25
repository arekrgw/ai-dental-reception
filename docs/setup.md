# Setup & Installation

## Prerequisites

- **Node.js** 20+ (LTS recommended)
- **npm** 10+
- A Twilio account with a phone number configured for voice
- A Deepgram API key
- An ElevenLabs API key and voice ID
- An OpenRouter API key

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

### Required Environment Variables

| Variable | Description | Example |
|----------|-------------|---------|
| `PORT` | Server port (default: 3000) | `3000` |
| `DATABASE_PATH` | Path to SQLite database file | `./dental.db` |
| `OPENROUTER_API_KEY` | OpenRouter API key for LLM access | `sk-or-v1-...` |
| `LLM_MODEL` | LLM model identifier on OpenRouter | `google/gemini-2.0-flash` |
| `TWILIO_ACCOUNT_SID` | Twilio Account SID | `AC...` |
| `TWILIO_AUTH_TOKEN` | Twilio Auth Token | `...` |
| `TWILIO_PHONE_NUMBER` | Twilio phone number (E.164 format) | `+1234567890` |
| `DEEPGRAM_API_KEY` | Deepgram API key for STT | `...` |
| `ELEVENLABS_API_KEY` | ElevenLabs API key for TTS | `...` |
| `ELEVENLABS_VOICE_ID` | ElevenLabs voice ID | `...` |

All variables are validated at startup using Zod. The server will refuse to start if any required variable is missing or invalid, with a descriptive error message.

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
| Dentists | dr. Anna Kowalska (stomatolog ogolny), dr. Piotr Nowak (ortodonta) |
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

## Verification

After starting the server, verify everything is working:

```bash
# Health check - should return { "status": "ok", "db": "connected" }
curl http://localhost:3000/health

# List appointments for a date
curl "http://localhost:3000/admin/appointments?date=2026-02-25"

# Check available slots
curl "http://localhost:3000/admin/slots?date=2026-02-25"

# View call logs
curl http://localhost:3000/admin/calls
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
| `npm run db:generate` | Generate Drizzle migration files from schema |
| `npm run db:migrate` | Apply pending migrations |
| `npm run db:seed` | Seed database with test data |
| `npm run db:studio` | Open Drizzle Studio visual database browser |

## Troubleshooting

### Server won't start - environment validation error

Check that all required variables are set in `.env`. The error message will indicate which variables are missing.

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
