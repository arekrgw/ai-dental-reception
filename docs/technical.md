# Technical Documentation

## Architecture Overview

```
                    +-----------+
  Incoming Call --> |  Twilio   |
                    +-----+-----+
                          |
                   POST /twilio/voice
                          |
                    +-----v-----+
                    |  Express  |  (TwiML: <Connect><Stream>)
                    +-----+-----+
                          |
                   WSS /twilio/stream
                          |
                    +-----v-----+
                    | WebSocket |  stream.handler.ts
                    | Handler   |
                    +-----+-----+
                          |
            +-------------+-------------+
            |                           |
      +-----v-----+             +------v------+
      | Deepgram  |             | ElevenLabs  |
      | STT       |             | TTS         |
      | (nova-2)  |             | (v2)        |
      +-----------+             +------+------+
            |                          ^
     transcript                        |
            |                   response text
      +-----v-----+                   |
      | AI Agent  +-------------------+
      | (LLM via  |
      | OpenRouter)|
      +-----+-----+
            |
      +-----v-----+
      | SQLite DB |
      | (Drizzle) |
      +-----------+
```

## Technology Stack

| Component | Technology | Version |
|-----------|-----------|---------|
| Runtime | Node.js | 20+ |
| Language | TypeScript | 5.9 |
| Module System | CommonJS | - |
| Web Framework | Express | 5.x |
| WebSocket | ws | 8.x |
| Database | SQLite (better-sqlite3) | - |
| ORM | Drizzle ORM | 0.45 |
| AI SDK | Vercel AI SDK | 6.x |
| LLM Provider | OpenRouter | - |
| STT | Deepgram (nova-2) | SDK 4.x |
| TTS | ElevenLabs (multilingual v2) | SDK 2.x |
| Telephony | Twilio Media Streams | SDK 5.x |
| Validation | Zod | 4.x |
| Logging | Pino | 10.x |
| ID Generation | @paralleldrive/cuid2 | 3.x |

### Why CommonJS?

The project uses CommonJS instead of ESM because `better-sqlite3` is a native C++ addon that only exports CJS. ESM interop with native addons is fragile and unreliable, so CJS was chosen for stability.

## Project Structure

```
src/
  admin/
    admin.controller.ts       # Admin REST API endpoints
  ai/
    agent.ts                  # DentalAIAgent - LLM orchestration
    llm-factory.ts            # OpenRouter model initialization
    session.manager.ts        # In-memory session + DB call log management
    prompts/
      system.prompt.ts        # Polish system prompt template
    tools/
      index.ts                # 6 AI tools (identify, list, book, cancel, etc.)
  appointments/
    appointment.repository.ts # All appointment DB operations
  config/
    constants.ts              # Business constants (slots, hours, statuses)
    env.ts                    # Zod environment validation
  db/
    client.ts                 # SQLite + Drizzle singleton
    schema.ts                 # 5 database tables
    seed.ts                   # Dev seed data
    migrations/               # Drizzle-generated migrations
  stt/
    stt.interface.ts          # STT service interface
    deepgram.service.ts       # Deepgram implementation
  telephony/
    audio.utils.ts            # Base64 encoding/decoding
    barge-in.manager.ts       # Barge-in state machine
    stream.handler.ts         # WebSocket handler for Twilio media streams
    twilio.controller.ts      # Twilio webhook (TwiML response)
  tts/
    tts.interface.ts          # TTS service interface
    elevenlabs.service.ts     # ElevenLabs implementation
  utils/
    logger.ts                 # Pino logger setup
  index.ts                    # Application entry point
  server.ts                   # Express app setup
```

## Call Flow (Detailed)

### 1. Incoming Call

When a patient calls the Twilio phone number:

1. Twilio sends a POST request to `/twilio/voice`
2. The controller extracts the caller's phone number from the request body (`From` or `Caller`)
3. A TwiML response is returned that connects the call to a WebSocket media stream:
   ```xml
   <Response>
     <Connect>
       <Stream url="wss://host/twilio/stream">
         <Parameter name="callerPhone" value="+48..." />
       </Stream>
     </Connect>
   </Response>
   ```

### 2. WebSocket Stream Lifecycle

The stream handler processes Twilio's WebSocket protocol events:

| Event | Action |
|-------|--------|
| `connected` | Protocol handshake acknowledgment |
| `start` | Extract callSid, streamSid, callerPhone; create session; open STT stream |
| `media` | Decode base64 audio payload; forward raw bytes to Deepgram STT |
| `stop` | Close STT stream; end session; update call log in DB |
| `mark` | Playback position acknowledgment (logged) |

### 3. Speech-to-Text Pipeline

Deepgram receives mulaw 8kHz audio chunks and produces:

- **`SpeechStarted`** (VAD event) - Used for barge-in detection. If bot is in SPEAKING state, this triggers interruption.
- **Final transcripts** - Sent to the AI agent for processing. Interim results are ignored for agent processing.
- **`UtteranceEnd`** - Signals end of a speech segment.

Configuration:
```
model: nova-2
language: pl (Polish)
encoding: mulaw
sample_rate: 8000
channels: 1
punctuate: true
vad_events: true
endpointing: 300ms
utterance_end_ms: 1000ms
```

### 4. AI Agent Processing

When a final transcript arrives:

1. The barge-in manager must be in `LISTENING` state (otherwise transcript is ignored)
2. State transitions to `PROCESSING`
3. Transcript is appended to the session's message history
4. `generateText()` is called with:
   - System prompt (Polish dental receptionist persona)
   - Full conversation history
   - 6 tools for appointment management
   - Step limit of 5 (prevents runaway tool loops)
5. Response messages are appended to history for context continuity
6. State transitions to `SPEAKING`

On error, the user message is removed from history and a Polish error message is returned.

### 5. Text-to-Speech Pipeline

The AI response text is streamed through ElevenLabs:

1. `textToSpeech.stream()` is called with `ulaw_8000` output format
2. Audio chunks are read from the response stream
3. Each chunk is base64-encoded and wrapped in a Twilio media message
4. Messages are sent over the WebSocket to Twilio for playback
5. An `AbortSignal` is passed to support barge-in cancellation

## Barge-In State Machine

```
                  transcript received
    LISTENING --------------------------> PROCESSING
        ^                                      |
        |                               AI response ready
        |                                      |
        +--- barge-in detected ------- SPEAKING
        |   (VAD + abort TTS +              |
        |    clear Twilio buffer)           |
        |                            TTS complete
        +-----------------------------------+
```

### States

| State | Description |
|-------|-------------|
| `LISTENING` | Waiting for patient speech. STT is active, transcripts are processed. |
| `PROCESSING` | AI is generating a response. Transcripts arriving in this state are ignored. |
| `SPEAKING` | TTS audio is being streamed to Twilio. VAD events trigger barge-in. |

### Barge-In Sequence

1. Deepgram fires `SpeechStarted` event while bot is in `SPEAKING` state
2. `BargeInManager.handleVoiceActivityDetected()` is called
3. The `AbortController` is aborted, cancelling the TTS stream
4. A Twilio `clear` message (`{ event: 'clear', streamSid }`) flushes the audio buffer
5. Session's `bargeInCount` is incremented
6. State returns to `LISTENING`

## Database Schema

### Entity Relationship

```
patients 1──N appointments N──1 dentists
                                    |
                              1──N workingHours

callLogs (standalone)
```

### Tables

#### `patients`
| Column | Type | Constraints |
|--------|------|-------------|
| id | TEXT | PRIMARY KEY (CUID2) |
| first_name | TEXT | nullable |
| last_name | TEXT | nullable |
| phone | TEXT | NOT NULL, UNIQUE |
| created_at | INTEGER (timestamp) | NOT NULL |

#### `dentists`
| Column | Type | Constraints |
|--------|------|-------------|
| id | TEXT | PRIMARY KEY (CUID2) |
| first_name | TEXT | NOT NULL |
| last_name | TEXT | NOT NULL |
| specialization | TEXT | nullable |

#### `working_hours`
| Column | Type | Constraints |
|--------|------|-------------|
| id | TEXT | PRIMARY KEY (CUID2) |
| dentist_id | TEXT | NOT NULL, FK -> dentists.id |
| day_of_week | INTEGER | NOT NULL (1=Mon..5=Fri) |
| start_time | TEXT | NOT NULL (HH:MM) |
| end_time | TEXT | NOT NULL (HH:MM) |

#### `appointments`
| Column | Type | Constraints |
|--------|------|-------------|
| id | TEXT | PRIMARY KEY (CUID2) |
| patient_id | TEXT | NOT NULL, FK -> patients.id |
| dentist_id | TEXT | NOT NULL, FK -> dentists.id |
| start_time | INTEGER (timestamp) | NOT NULL |
| end_time | INTEGER (timestamp) | NOT NULL |
| status | TEXT | NOT NULL, DEFAULT 'SCHEDULED' |
| notes | TEXT | nullable |
| created_at | INTEGER (timestamp) | NOT NULL |

Status values: `SCHEDULED`, `CANCELLED`, `COMPLETED`

#### `call_logs`
| Column | Type | Constraints |
|--------|------|-------------|
| id | TEXT | PRIMARY KEY (CUID2) |
| call_sid | TEXT | NOT NULL, UNIQUE |
| caller_phone | TEXT | nullable |
| started_at | INTEGER (timestamp) | NOT NULL |
| ended_at | INTEGER (timestamp) | nullable |
| duration_seconds | INTEGER | nullable |
| transcript_summary | TEXT | nullable |
| barge_in_count | INTEGER | NOT NULL, DEFAULT 0 |

### Database Configuration

- **Engine**: SQLite via `better-sqlite3` (native C++ addon)
- **Journal mode**: WAL (Write-Ahead Logging) for concurrent read performance
- **Foreign keys**: Enforced (`PRAGMA foreign_keys = ON`)
- **Operations**: Synchronous (`.run()`, `.all()`, `.get()`) - no `await` needed
- **IDs**: CUID2 for all primary keys (collision-resistant, sortable)

## Session Management

Sessions are managed in-memory using a `Map<callSid, ConversationSession>`:

```typescript
interface ConversationSession {
  callSid: string
  streamSid: string
  callerPhone: string
  messageHistory: ModelMessage[]
  isActive: boolean
  startedAt: Date
  bargeInCount: number
}
```

### Lifecycle

1. **Creation** (`SessionManager.create()`) - On `start` event from Twilio. Inserts a call log row into SQLite.
2. **Active use** - Session accumulates message history, tracks barge-in count.
3. **Deletion** (`SessionManager.delete()`) - On `stop` event or WebSocket close. Updates call log with end time, duration, and barge-in count.

Call log DB operations are wrapped in try-catch to ensure DB failures don't crash active calls.

## Slot Availability Algorithm

The `getAvailableSlots()` method in `AppointmentRepository`:

1. Determines the day of week (skips weekends)
2. Queries `workingHours` table for the target day (optionally filtered by dentist)
3. Queries all `SCHEDULED` appointments for the target date
4. Builds a set of booked slot keys: `${dentistId}-${startTimestamp}`
5. Iterates through working hours in 30-minute increments
6. Excludes slots that are:
   - In the past (before `now`)
   - Already booked (exist in the booked set)
7. Returns remaining slots sorted by start time

## Error Handling

| Layer | Strategy |
|-------|----------|
| AI Agent | Removes failed user message from history; returns Polish error message |
| Session Manager | Call log DB operations are non-fatal (try-catch) |
| Admin endpoints | Returns 500 with `{ error: 'Internal server error' }` |
| STT/TTS | Errors logged; barge-in manager returns to LISTENING state |
| Health check | Returns 503 if DB is unreachable |
| Environment | Startup fails immediately with descriptive Zod validation errors |

## Dependency Injection

Services are wired in `src/index.ts` and passed through constructor/function parameters:

```
index.ts
  ├── DeepgramSTTService (implements ISTTService)
  ├── ElevenLabsTTSService (implements ITTSService)
  ├── AppointmentRepository
  ├── DentalAIAgent(repo)
  └── createStreamHandler(httpServer, { sttService, ttsService, aiAgent })
```

This pattern allows swapping implementations (e.g., different STT/TTS providers) without changing the stream handler.
