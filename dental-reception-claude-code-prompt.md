# Claude Code Prompt – AI Dental Reception System (PoC)

> **How to use:** Run `claude` in your terminal, paste this entire file content as your first message, or run:
> ```bash
> claude < dental-reception-claude-code-prompt.md
> ```

---

I want to build a PoC of an AI-powered dental reception system in Node.js + TypeScript.
The system handles phone calls in Polish, manages appointments, and supports barge-in (user can interrupt the bot mid-speech).

Guide me phase by phase. Wait for "OK, continue" before starting each next phase.

## Tech Stack

- Node.js + TypeScript (strict mode)
- Express.js + ws (WebSocket server)
- Twilio Voice (WebSocket media streams, mulaw 8000Hz)
- Deepgram STT (streaming, with VAD/endpointing)
- Vercel AI SDK (`ai`) + `@openrouter/ai-sdk-provider` for LLM
- ElevenLabs TTS (streaming where possible)
- Drizzle ORM + better-sqlite3 (SQLite file, zero infrastructure)
- Zod for env validation and tool schemas
- Pino for logging

## Why These Choices

- **OpenRouter**: single API key, access to any model (Claude, GPT-4o, Gemini, Mistral, Llama etc.) – model is configured via ENV only, zero code changes to switch
- **Drizzle**: schema-as-code TypeScript, lightweight runtime, excellent SQLite support, simple migrations via `drizzle-kit`, no heavy Prisma engine
- **better-sqlite3**: synchronous SQLite driver, perfect for PoC, zero setup
- **Barge-in**: when Twilio audio stream detects voice while bot is speaking, immediately stop TTS playback and clear Twilio's audio buffer

## Dependencies

Do NOT hardcode specific version numbers in package.json.
Before scaffolding the project, run the following to resolve the latest stable versions:

```bash
npm info <package> version
```

Or install directly with:

```bash
npm install <package>@latest
```

Packages to install (always use `@latest` or resolve current version first):

**Production:**
- ai
- @openrouter/ai-sdk-provider
- express
- ws
- better-sqlite3
- drizzle-orm
- @deepgram/sdk
- elevenlabs
- twilio
- zod
- pino
- pino-pretty
- @paralleldrive/cuid2
- dotenv

**Dev:**
- typescript
- drizzle-kit
- @types/express
- @types/ws
- @types/better-sqlite3
- @types/node
- tsx
- nodemon

After resolving versions, verify there are no peer dependency conflicts before proceeding.
If any package has a known breaking change in its latest major (e.g. renamed export, new config format),
adapt the implementation accordingly rather than downgrading.

## Project Structure

```
src/
  config/
    env.ts                          # zod-validated env, throws on startup if invalid
    constants.ts                    # slot duration, working hours, etc.
  db/
    schema.ts                       # Drizzle schema definitions
    client.ts                       # better-sqlite3 + drizzle client singleton
    migrations/                     # SQL migration files (drizzle-kit output)
    seed.ts                         # seed 2 dentists, working hours, sample appointments
  telephony/
    twilio.controller.ts            # POST /twilio/voice → TwiML
    stream.handler.ts               # WebSocket upgrade handler, orchestrates everything
    audio.utils.ts                  # mulaw encode/decode, base64 helpers
    barge-in.manager.ts             # tracks bot speaking state, handles interruption
  stt/
    stt.interface.ts
    deepgram.service.ts             # streaming STT, VAD events
  tts/
    tts.interface.ts
    elevenlabs.service.ts           # streaming synthesis → mulaw chunks
  ai/
    llm-factory.ts                  # OpenRouter provider setup
    agent.ts                        # IAIAgent – generateText with tools
    agent.interface.ts
    tools/
      index.ts                      # barrel export
      slots.tool.ts
      booking.tool.ts
      cancel.tool.ts
      reschedule.tool.ts
      patient.tool.ts
    prompts/
      system.prompt.ts
    session.manager.ts
  appointments/
    appointment.repository.ts       # IAppointmentRepository interface
    appointment.drizzle.repo.ts     # Drizzle/SQLite implementation
    appointment.service.ts
    slots.service.ts                # available slot calculation logic
  admin/
    admin.controller.ts             # GET /admin/* endpoints
  utils/
    logger.ts
    errors.ts
  server.ts
  index.ts
```

## Database Schema (Drizzle + SQLite)

```typescript
// src/db/schema.ts
import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core'

export const patients = sqliteTable('patients', {
  id:        text('id').primaryKey(),           // cuid()
  firstName: text('first_name'),
  lastName:  text('last_name'),
  phone:     text('phone').notNull().unique(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
})

export const dentists = sqliteTable('dentists', {
  id:             text('id').primaryKey(),
  firstName:      text('first_name').notNull(),
  lastName:       text('last_name').notNull(),
  specialization: text('specialization'),
})

export const workingHours = sqliteTable('working_hours', {
  id:        text('id').primaryKey(),
  dentistId: text('dentist_id').notNull().references(() => dentists.id),
  dayOfWeek: integer('day_of_week').notNull(), // 1=Mon … 5=Fri
  startTime: text('start_time').notNull(),      // "09:00"
  endTime:   text('end_time').notNull(),         // "17:00"
})

export const appointments = sqliteTable('appointments', {
  id:        text('id').primaryKey(),
  patientId: text('patient_id').notNull().references(() => patients.id),
  dentistId: text('dentist_id').notNull().references(() => dentists.id),
  startTime: integer('start_time', { mode: 'timestamp' }).notNull(),
  endTime:   integer('end_time', { mode: 'timestamp' }).notNull(),
  status:    text('status', { enum: ['SCHEDULED', 'CANCELLED', 'COMPLETED'] })
               .notNull().default('SCHEDULED'),
  notes:     text('notes'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
})

export const callLogs = sqliteTable('call_logs', {
  id:                text('id').primaryKey(),
  callSid:           text('call_sid').notNull().unique(),
  callerPhone:       text('caller_phone'),
  startedAt:         integer('started_at', { mode: 'timestamp' }).notNull(),
  endedAt:           integer('ended_at', { mode: 'timestamp' }),
  durationSeconds:   integer('duration_seconds'),
  transcriptSummary: text('transcript_summary'),
  bargeInCount:      integer('barge_in_count').notNull().default(0),
})
```

## LLM via OpenRouter

```typescript
// src/ai/llm-factory.ts
import { createOpenRouter } from '@openrouter/ai-sdk-provider'
import type { LanguageModel } from 'ai'

export function createLLMModel(): LanguageModel {
  const openrouter = createOpenRouter({
    apiKey: process.env.OPENROUTER_API_KEY!,
  })
  // LLM_MODEL = any OpenRouter model string, e.g.:
  //   anthropic/claude-sonnet-4-6
  //   openai/gpt-4o
  //   google/gemini-2.0-flash
  //   meta-llama/llama-3.1-70b-instruct
  //   mistralai/mistral-large
  return openrouter(process.env.LLM_MODEL!)
}
```

Changing the model = changing one ENV var. Zero code changes required.

## Barge-In System (critical feature)

This is the most important UX feature. When the user speaks while the bot is playing audio,
the bot must stop immediately – both server-side TTS streaming AND Twilio's audio buffer.

```typescript
// src/telephony/barge-in.manager.ts

export type BotState = 'LISTENING' | 'PROCESSING' | 'SPEAKING'

export class BargeInManager {
  private state: BotState = 'LISTENING'
  private ttsAbortController: AbortController | null = null
  private onInterrupt: (() => void) | null = null

  getState(): BotState
  setState(state: BotState): void

  // Called when TTS synthesis starts
  // Returns AbortController – abort it to cancel ongoing TTS stream
  startSpeaking(onInterrupt: () => void): AbortController

  // Called by Deepgram 'SpeechStarted' VAD event while bot is SPEAKING
  // → aborts TTS AbortController, switches state to LISTENING, calls onInterrupt callback
  handleVoiceActivityDetected(): void

  // Returns the Twilio WebSocket message that flushes Twilio's audio buffer
  getTwilioClearMessage(streamSid: string): object
  // → { event: 'clear', streamSid }
}
```

**Barge-in flow in stream.handler.ts:**

```
Deepgram events:
  'SpeechStarted' (VAD)  → if bargeInManager.getState() === 'SPEAKING':
                              bargeInManager.handleVoiceActivityDetected()
                              ws.send(JSON.stringify(bargeInManager.getTwilioClearMessage(streamSid)))
                              session.bargeInCount++

  transcript (is_final)  → if state === 'LISTENING':
                              bargeInManager.setState('PROCESSING')
                              const text = await agent.processTranscript(session, transcript)
                              const abortCtrl = bargeInManager.startSpeaking(() => { /* interrupted */ })
                              await tts.streamToTwilio(text, ws, streamSid, abortCtrl.signal)
                              if (!abortCtrl.signal.aborted) bargeInManager.setState('LISTENING')

TTS streaming:
  - ElevenLabs returns audio in chunks
  - Before sending each chunk: if (signal.aborted) break  ← stops mid-sentence on barge-in
  - Combine with Twilio 'clear' message for instant interruption
```

**CRITICAL:** Send `{ event: 'clear', streamSid: 'MX...' }` over the WebSocket to Twilio to flush
any audio Twilio has already buffered but not yet played. Without this, Twilio will finish playing
its buffer even after you stop sending new audio.

## STT – Deepgram Configuration for Barge-In

```typescript
// Deepgram LiveTranscriptionOptions – critical settings for barge-in support
const options = {
  model: 'nova-2',
  language: 'pl',              // Polish
  encoding: 'mulaw',
  sample_rate: 8000,
  channels: 1,
  punctuate: true,
  interim_results: true,       // needed for SpeechStarted VAD event
  utterance_end_ms: 1000,      // silence threshold to finalize utterance
  vad_events: true,            // CRITICAL: enables 'SpeechStarted' event for barge-in
  endpointing: 300,            // ms of silence before transcript is finalized
}

// Key events to handle:
// 'SpeechStarted'            → trigger barge-in if bot is SPEAKING
// transcript where is_final  → send to AI agent when LISTENING
// 'UtteranceEnd'             → fallback finalization if no final transcript received
```

## Interfaces – use everywhere for extensibility

```typescript
// src/stt/stt.interface.ts
export interface ISTTService {
  createStream(callbacks: {
    onSpeechStarted: () => void
    onFinalTranscript: (text: string) => void
    onError: (err: Error) => void
  }): ISTTStream
}
export interface ISTTStream {
  sendAudio(chunk: Buffer): void
  close(): void
}

// src/tts/tts.interface.ts
export interface ITTSService {
  // Streams synthesized mulaw audio chunks to Twilio WebSocket
  // Respects AbortSignal for barge-in cancellation
  streamToTwilio(
    text: string,
    ws: WebSocket,
    streamSid: string,
    signal: AbortSignal
  ): Promise<void>
}

// src/ai/agent.interface.ts
export interface IAIAgent {
  processTranscript(session: ConversationSession, transcript: string): Promise<string>
}

// src/appointments/appointment.repository.ts
export interface IAppointmentRepository {
  findAvailableSlots(params: FindSlotsParams): Promise<Slot[]>
  bookAppointment(params: BookParams): Promise<Appointment>
  cancelAppointment(params: CancelParams): Promise<Appointment>
  rescheduleAppointment(params: RescheduleParams): Promise<Appointment>
  getPatientAppointments(phone: string): Promise<Appointment[]>
  findOrCreatePatient(phone: string, name?: string): Promise<Patient>
  identifyPatient(phone: string): Promise<Patient | null>
}
```

## Conversation Session

```typescript
// src/ai/session.manager.ts
import type { CoreMessage } from 'ai'

export interface ConversationSession {
  callSid: string
  streamSid: string
  callerPhone: string       // from Twilio CallFrom parameter, auto-identifies patient
  messageHistory: CoreMessage[]
  isActive: boolean
  startedAt: Date
  bargeInCount: number
}

// SessionManager maintains a Map<callSid, ConversationSession>
// and handles cleanup when call ends
```

## AI Agent

```typescript
// src/ai/agent.ts
import { generateText, tool } from 'ai'
import { z } from 'zod'
import { createLLMModel } from './llm-factory'
import { SYSTEM_PROMPT } from './prompts/system.prompt'
import type { IAIAgent } from './agent.interface'
import type { ConversationSession } from './session.manager'

export class DentalAIAgent implements IAIAgent {
  constructor(
    private readonly llmModel: ReturnType<typeof createLLMModel>,
    private readonly appointmentService: AppointmentService,
  ) {}

  async processTranscript(
    session: ConversationSession,
    transcript: string,
  ): Promise<string> {
    session.messageHistory.push({ role: 'user', content: transcript })

    const result = await generateText({
      model: this.llmModel,
      system: SYSTEM_PROMPT,
      messages: session.messageHistory,
      tools: buildTools(this.appointmentService, session),
      maxSteps: 5,    // handles multi-step tool use automatically (tool call → result → response)
    })

    session.messageHistory.push({ role: 'assistant', content: result.text })
    return result.text
  }
}
```

## AI Tools (all 6, with Zod schemas)

```typescript
// All tools defined using Vercel AI SDK `tool()` helper with Zod parameter schemas

checkAvailableSlots: tool({
  description: 'Find available appointment slots',
  parameters: z.object({
    date: z.string().optional().describe('YYYY-MM-DD, defaults to today'),
    dentistId: z.string().optional().describe('Filter by specific dentist'),
    preferredTime: z.enum(['morning', 'afternoon', 'any']).optional(),
  }),
  execute: async ({ date, dentistId, preferredTime }) => { /* query slots.service */ }
})

bookAppointment: tool({
  description: 'Book a new appointment for a patient',
  parameters: z.object({
    patientPhone: z.string(),
    patientFirstName: z.string(),
    patientLastName: z.string().optional(),
    slotStart: z.string().describe('ISO 8601 datetime'),
    dentistId: z.string(),
    notes: z.string().optional(),
  }),
  execute: async (params) => { /* create patient if not exists, book slot */ }
})

cancelAppointment: tool({
  description: 'Cancel an existing appointment',
  parameters: z.object({
    patientPhone: z.string(),
    appointmentId: z.string().optional().describe('If omitted, agent will call getPatientAppointments first'),
  }),
  execute: async (params) => { /* cancel, return confirmation */ }
})

rescheduleAppointment: tool({
  description: 'Move an appointment to a new slot',
  parameters: z.object({
    appointmentId: z.string(),
    newSlotStart: z.string().describe('ISO 8601 datetime'),
    dentistId: z.string(),
  }),
  execute: async (params) => { /* cancel old, book new */ }
})

getPatientAppointments: tool({
  description: 'List upcoming appointments for a patient',
  parameters: z.object({
    patientPhone: z.string(),
  }),
  execute: async ({ patientPhone }) => { /* return upcoming appointments */ }
})

identifyPatient: tool({
  description: 'Look up patient record by phone number',
  parameters: z.object({
    phone: z.string(),
  }),
  execute: async ({ phone }) => { /* return patient info or null */ }
})
```

## Polish System Prompt

```typescript
// src/ai/prompts/system.prompt.ts
export const SYSTEM_PROMPT = `
Jesteś Asystentem recepcji kliniki stomatologicznej "Uśmiech".
Rozmawiasz z pacjentem przez telefon. Mów wyłącznie po polsku.
Bądź ciepły, pomocny i zwięzły – pamiętaj, że to rozmowa telefoniczna.

MOŻESZ:
- Umówić wizytę (zapytaj o preferowany termin i lekarza, jeśli nie podano)
- Odwołać wizytę (zidentyfikuj wizytę, ZAWSZE potwierdź przed odwołaniem)
- Przełożyć wizytę na inny termin
- Poinformować o nadchodzących wizytach pacjenta

ZASADY:
- Numer telefonu pacjenta jest dostępny automatycznie – użyj go do identyfikacji przy pierwszym kontakcie
- Wizyty trwają 30 minut, godziny pracy: poniedziałek–piątek 9:00–17:00
- Zawsze potwierdzaj akcje przed wykonaniem: "Czy na pewno chcesz odwołać wizytę u dr. Kowalskiego w środę o 10:00?"
- Jeśli brak wolnych terminów, zaproponuj najbliższy dostępny
- Mów krótko i naturalnie – unikaj długich monologów, bo to rozmowa telefoniczna
- Gdy pacjent się żegna, zakończ rozmowę uprzejmie
- W przypadku pytań spoza zakresu recepcji, przeproś i poproś o kontakt bezpośredni z kliniką

LEKARZE:
Zawsze podawaj pełne imię i nazwisko lekarza, nigdy samo ID z bazy danych.
`
```

## Environment Variables

```env
# Server
PORT=3000
DATABASE_PATH=./dental.db          # SQLite file path

# LLM via OpenRouter – swap model with zero code changes
OPENROUTER_API_KEY=sk-or-...
LLM_MODEL=google/gemini-2.0-flash  # start here for low latency during testing
# Other options:
# LLM_MODEL=anthropic/claude-sonnet-4-6
# LLM_MODEL=openai/gpt-4o
# LLM_MODEL=meta-llama/llama-3.1-70b-instruct
# LLM_MODEL=mistralai/mistral-large

# Telephony
TWILIO_ACCOUNT_SID=ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
TWILIO_AUTH_TOKEN=
TWILIO_PHONE_NUMBER=+48...

# STT
DEEPGRAM_API_KEY=

# TTS
ELEVENLABS_API_KEY=
ELEVENLABS_VOICE_ID=               # use a Polish-capable voice from ElevenLabs
```

Create a `.env.example` with all keys present but values empty.
Validate all required vars at startup using Zod – throw a descriptive error if any are missing.

## package.json Scripts

```json
{
  "scripts": {
    "dev":          "nodemon --exec tsx src/index.ts",
    "build":        "tsc",
    "start":        "node dist/index.js",
    "db:generate":  "drizzle-kit generate",
    "db:migrate":   "drizzle-kit migrate",
    "db:seed":      "tsx src/db/seed.ts",
    "db:studio":    "drizzle-kit studio"
  }
}
```

## drizzle.config.ts

```typescript
import type { Config } from 'drizzle-kit'
import { config } from 'dotenv'
config()

export default {
  schema: './src/db/schema.ts',
  out: './src/db/migrations',
  dialect: 'sqlite',
  dbCredentials: {
    url: process.env.DATABASE_PATH ?? './dental.db',
  },
} satisfies Config
```

## Admin Endpoints

```
GET /health                                  # uptime + db connectivity check
GET /admin/appointments?date=YYYY-MM-DD      # all appointments for a day
GET /admin/slots?date=YYYY-MM-DD&dentistId=  # available slots
GET /admin/calls                             # call log with barge-in stats
```

## Twilio TwiML Response

```xml
<!-- POST /twilio/voice response -->
<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="wss://YOUR_NGROK_URL/twilio/stream">
      <Parameter name="callerPhone" value="{{ To }}" />
    </Stream>
  </Connect>
</Response>
```

The WebSocket URL must be `wss://` (secure). Use ngrok for local development.
Extract `CallFrom` (caller's phone number) from the Twilio webhook POST body to auto-identify patients.

## Seed Data (src/db/seed.ts)

Create:
- 2 dentists: dr. Anna Kowalska (stomatolog ogólny), dr. Piotr Nowak (ortodonta)
- Working hours for both: Monday–Friday 09:00–17:00
- 3 future appointments (next 7 days) for a test patient with phone +48123456789

---

## Build Phases

### Phase 1 – Foundation
**Goal:** Project compiles, server starts, DB is ready, health check passes.

1. Resolve all latest package versions, install deps
2. `tsconfig.json` (strict: true, paths aliases, ESM or CJS – choose what works cleanly with all deps)
3. `drizzle.config.ts`
4. `src/config/env.ts` – Zod schema, validate on import, throw descriptive error if invalid
5. `src/config/constants.ts` – SLOT_DURATION_MINUTES=30, WORKING_HOURS, etc.
6. `src/db/schema.ts` – full schema as above
7. `src/db/client.ts` – singleton drizzle + better-sqlite3 client
8. `src/utils/logger.ts` – pino with pino-pretty in dev
9. `src/server.ts` + `src/index.ts` – Express app, `GET /health`
10. `.env.example`
11. Run: `npm run db:generate && npm run db:migrate && npm run db:seed`

**Verify:** `npm run dev` → `curl localhost:3000/health` returns `{ status: "ok", db: "connected" }`

---

### Phase 2 – Telephony Layer + Barge-In Manager
**Goal:** Twilio can connect, WebSocket opens, audio chunks are logged.

1. `src/telephony/audio.utils.ts` – mulaw↔PCM helpers, base64 decode for Twilio chunks
2. `src/telephony/barge-in.manager.ts` – full BotState machine, AbortController management, getTwilioClearMessage
3. `src/ai/session.manager.ts` – ConversationSession interface, Map<callSid, session>, create/get/delete
4. `src/telephony/twilio.controller.ts` – `POST /twilio/voice` returns TwiML with `<Connect><Stream>`
5. `src/telephony/stream.handler.ts` – WebSocket upgrade handler:
   - Parse Twilio events: `connected`, `start`, `media`, `stop`
   - On `start`: create session, extract streamSid + callerPhone
   - On `media`: decode base64 audio, forward to STT (stub for now)
   - On `stop`: cleanup session
6. Wire WebSocket into Express server (same port, path `/twilio/stream`)

**Verify:** ngrok + Twilio test call → WebSocket connects, audio chunk events logged

---

### Phase 3 – STT + TTS Services
**Goal:** Speech is transcribed, bot responds with synthesized voice.

1. `src/stt/stt.interface.ts`
2. `src/stt/deepgram.service.ts`:
   - Use Deepgram `@deepgram/sdk` Live transcription
   - Options: `vad_events: true`, `interim_results: true`, `language: 'pl'`, `encoding: 'mulaw'`, `sample_rate: 8000`
   - Emit `onSpeechStarted` (from `SpeechStarted` event) → barge-in trigger
   - Emit `onFinalTranscript` (from `transcript` where `is_final: true`)
   - Handle `UtteranceEnd` as fallback
3. `src/tts/tts.interface.ts`
4. `src/tts/elevenlabs.service.ts`:
   - Use `elevenlabs` SDK
   - Request audio as `ulaw_8000` format (matches Twilio)
   - Stream chunks to Twilio via WebSocket as `{ event: 'media', streamSid, media: { payload: base64chunk } }`
   - Check `signal.aborted` before each chunk send – stop immediately on barge-in
5. Wire into `stream.handler.ts`:
   - `media` event → `sttStream.sendAudio(chunk)`
   - `onSpeechStarted` → `bargeInManager.handleVoiceActivityDetected()` + send `clear` to Twilio
   - `onFinalTranscript` → stub response "Słyszę cię, odpowiem za chwilę" via TTS

**Verify:** Call → speak Polish → transcript logged → bot replies with voice

---

### Phase 4 – AI Agent + Tools
**Goal:** Full conversation works – patient can book, cancel, reschedule appointments.

1. `src/ai/llm-factory.ts` – OpenRouter via `@openrouter/ai-sdk-provider`
2. `src/appointments/appointment.repository.ts` – IAppointmentRepository interface with all types
3. `src/appointments/appointment.drizzle.repo.ts` – Drizzle implementation
4. `src/appointments/slots.service.ts`:
   - Given a dentist's working hours, calculate 30-min slots
   - Filter out already booked slots
   - Support date + preferredTime filtering
5. `src/appointments/appointment.service.ts` – orchestrates repo + slots service
6. `src/ai/tools/` – all 6 tools with Zod schemas and execute functions
7. `src/ai/prompts/system.prompt.ts`
8. `src/ai/agent.interface.ts` + `src/ai/agent.ts` – DentalAIAgent using `generateText` + `maxSteps: 5`
9. Replace stub in `stream.handler.ts` with real agent call

**Verify:** Full call flow – say "Chciałbym umówić wizytę na jutro" → bot finds slots → confirms booking → appointment appears in SQLite

---

### Phase 5 – Admin Endpoints + Call Logging + Polish
**Goal:** PoC is complete and demo-ready.

1. `src/admin/admin.controller.ts`:
   - `GET /admin/appointments?date=YYYY-MM-DD`
   - `GET /admin/slots?date=YYYY-MM-DD&dentistId=`
   - `GET /admin/calls` – from `call_logs` table with bargeInCount
2. Call logging in `session.manager.ts`:
   - On session create: insert into `call_logs` (startedAt, callerPhone, callSid)
   - On session end: update `call_logs` (endedAt, durationSeconds, bargeInCount)
   - Optional: after call ends, ask LLM to summarize transcript for `transcriptSummary` field
3. `README.md` with:
   - Prerequisites (Node 20+, ngrok, Twilio account, API keys)
   - Step-by-step setup instructions
   - How to run locally with ngrok
   - How to switch LLM model (just change `LLM_MODEL` in `.env`)
   - How to switch to a different STT/TTS provider (implement the interface)
   - Recommended models for Polish language (latency vs quality tradeoffs)
4. `.env.example` – all keys, values empty, comments explaining each

**Verify:** `GET /admin/appointments?date=YYYY-MM-DD` returns seeded appointments. After a test call, `GET /admin/calls` shows the call log with correct duration and bargeInCount.

---

## Notes for Claude Code

- Use `tsx` for running TypeScript directly in development
- For WebSocket on the same Express server, use `server.on('upgrade', ...)` pattern
- Twilio sends audio as base64-encoded mulaw chunks in `media` events
- ElevenLabs voice ID for Polish: look for voices with `pl` language support, or use a multilingual voice (e.g. "Matilda" or "Rachel" handle Polish reasonably well; ideally find a native Polish voice in the ElevenLabs voice library)
- For local testing, recommend: `ngrok http 3000` then set Twilio webhook to `https://<ngrok-id>.ngrok.io/twilio/voice`
- Drizzle studio (`npm run db:studio`) is useful for inspecting SQLite data during development
- Start with `google/gemini-2.0-flash` on OpenRouter for lowest latency during testing, switch to `anthropic/claude-sonnet-4-6` for best Polish language quality in production

---

Start with **Phase 1**. For each phase:
1. Show full file contents (no truncation, no "// ... rest of implementation")
2. List exact commands to run in order
3. Show how to verify it works before moving to the next phase

Wait for **"OK, continue"** before starting Phase 2.
