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
      | STT       |             | ElevenLabs  |
      | Provider  |             | TTS         |
      | (see §STT)|             | (flash v2.5)|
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
| STT (option A) | Deepgram (nova-3) | SDK 4.x |
| STT (option B) | ElevenLabs Scribe v2 Realtime | SDK 2.x |
| TTS | ElevenLabs (eleven_flash_v2_5) | SDK 2.x |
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
      index.ts                # 4 AI tools (list, check, book, cancel)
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
    stt.interface.ts          # ISTTService / ISTTStream interfaces
    deepgram.service.ts       # Deepgram nova-3 implementation
    elevenlabs-scribe.service.ts  # ElevenLabs Scribe v2 Realtime implementation
  telephony/
    audio.utils.ts            # Base64 encoding/decoding
    barge-in.manager.ts       # Barge-in state machine with transcript preservation
    stream.handler.ts         # WebSocket handler for Twilio media streams
    twilio.controller.ts      # Twilio webhook (TwiML response)
  tts/
    tts.interface.ts          # ITTSService interface
    elevenlabs.service.ts     # ElevenLabs TTS streaming implementation
  utils/
    logger.ts                 # Pino logger setup
  index.ts                    # Application entry point + service wiring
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
| `media` | Decode base64 audio; run audio-level VAD for barge-in; forward raw bytes to STT |
| `stop` | Close STT stream; end session; update call log in DB |
| `mark` | If it matches the pending TTS-end mark, transition state to LISTENING |

### 3. Speech-to-Text Pipeline

The STT provider is selected at startup via `STT_PROVIDER`. Both providers implement the same interface:

**Deepgram (`STT_PROVIDER=deepgram`):**
- Receives mulaw 8kHz audio as `ArrayBuffer`
- Emits `SpeechStarted` VAD event for barge-in detection
- Emits final transcripts on `UtteranceEnd`

Configuration:
```
model:             nova-3
language:          pl (Polish)
encoding:          mulaw
sample_rate:       8000
channels:          1
punctuate:         true
vad_events:        true
endpointing:       600ms
utterance_end_ms:  1500ms
```

**ElevenLabs Scribe v2 Realtime (`STT_PROVIDER=elevenlabs`):**
- Receives mulaw 8kHz audio as base64-encoded chunks (native `ulaw_8000` support — no transcoding needed)
- Uses VAD commit strategy: the server auto-commits transcript segments on silence
- Speech start is inferred from the first non-empty `partial_transcript` event (Scribe has no discrete VAD event)
- Emits `committed_transcript` as the final result

Configuration:
```
model_id:                  scribe_v2_realtime
audio_format:              ulaw_8000
sample_rate:               8000
language_code:             pl (Polish)
commit_strategy:           vad
```

### 4. AI Agent Processing

When a final transcript arrives:

1. If state is not `LISTENING`, the transcript is **buffered** (not discarded) and replayed after the current turn ends
2. If there is a pending barge-in context (previous response was interrupted), a Polish system note is injected into `messageHistory`:
   > *[UWAGA SYSTEMOWA: Twoja poprzednia odpowiedź została przerwana przez pacjenta po wypowiedzeniu około X%. …]*
3. `session.bargeInCount` is incremented
4. State transitions to `PROCESSING`
5. Transcript is appended to the session's message history
6. `generateText()` is called with:
   - System prompt (Polish dental receptionist persona, with caller phone and current date/time)
   - Full conversation history (including barge-in annotations)
   - 4 tools for appointment management
   - Stop condition: `stepCountIs(5)` (prevents runaway tool loops)
7. Response messages are appended to history for context continuity
8. State transitions to `SPEAKING`

On error, the user message is removed from history and a Polish error message is returned.

### 5. Text-to-Speech Pipeline

The AI response text is streamed through ElevenLabs:

1. `textToSpeech.stream()` is called with `ulaw_8000` output format and `AbortSignal`
2. Audio chunks are read from the response stream
3. Each chunk is base64-encoded and wrapped in a Twilio media message
4. Messages are sent over the WebSocket to Twilio/local client for playback
5. If the signal is aborted mid-stream (barge-in), streaming stops immediately
6. After all audio chunks are sent, a named `mark` event is sent over the WebSocket
7. The server stays in `SPEAKING` state until the mark echoes back, confirming the audio queue has drained on the client side, at which point state transitions to `LISTENING`

## Barge-In State Machine

```
                  transcript received
    LISTENING --------------------------> PROCESSING
        ^                                      |
        |                               AI response ready
        |                                      |
        +--- barge-in detected ------- SPEAKING
        |   (audio-level VAD or               |
        |    STT onSpeechStarted;        mark echoed back
        |    abort TTS + clear buffer +       (audio done)
        |    annotate history)                 |
        +--------------------------------------+
```

### States

| State | Description |
|-------|-------------|
| `LISTENING` | Waiting for patient speech. STT is active; transcripts are processed normally. |
| `PROCESSING` | AI is generating a response. Transcripts arriving here are buffered, not discarded. |
| `SPEAKING` | TTS audio is streaming AND playing on client. State persists until client confirms audio finished (via mark) or barge-in fires. |

### LISTENING Transition — Mark Protocol

After `streamToTwilio()` returns, ElevenLabs TTS may have generated audio faster than real-time, leaving a significant amount of audio still buffered on the client. Setting state to LISTENING at this point would break barge-in (state wouldn't be SPEAKING when the user speaks).

Instead:
1. Server sends `{ event: "mark", streamSid, mark: { name: "tts_end_<timestamp>" } }` immediately after all TTS chunks
2. Server keeps state = `SPEAKING`, stores a callback keyed by the mark name
3. Client plays audio from its queue; when the queue drains after real content, it echoes the mark back: `{ event: "mark", mark: { name: "tts_end_<timestamp>" } }`
4. Server receives the mark → fires callback → `setState('LISTENING')` + processes any buffered transcript

For Twilio production calls, Twilio implements this mark protocol natively. For the local client (`local-client.ts`), `AudioPlayer` echoes marks when `queueHadContent` transitions from true → false.

### Barge-In Sequence (when `BARGE_IN_ENABLED=true`)

Two independent triggers both call `BargeInManager.handleVoiceActivityDetected()`:

**Primary — Audio-level VAD** (`case 'media'` in `stream.handler.ts`):
1. Each incoming μ-law frame is decoded and its RMS energy is measured inline
2. Three consecutive frames above `VAD_RMS_THRESHOLD` (300) while state=`SPEAKING` trigger barge-in
3. Latency: ~60ms (3 × 20ms frames)
4. Provider-agnostic — works with both Deepgram and ElevenLabs Scribe

**Secondary — STT `onSpeechStarted`**:
1. ElevenLabs Scribe fires on first non-empty `partial_transcript`; Deepgram fires on `SpeechStarted` event
2. Latency: ~150ms
3. Provides redundancy if audio-level VAD misses a quiet speaker

**On either trigger**, `handleVoiceActivityDetected()`:
- Estimates the approximate spoken portion (elapsed time × ~15 chars/sec)
- Stores a `BargeInContext` with the full response text and portion estimate
- Aborts the `AbortController`, cancelling the TTS stream
- Transitions state to `LISTENING` immediately
- Cancels the pending mark callback (no longer needed)
- Calls the `onInterrupt` callback

Stream handler then sends a `clear` message to flush any remaining audio from the client's buffer.

The next `onFinalTranscript` from STT is processed normally in `LISTENING` state:
- Barge-in context is consumed and a Polish system note is prepended to `messageHistory`
- `session.bargeInCount` is incremented
- Turn processing proceeds as usual

### Transcript Buffering

If a transcript arrives while the state is `PROCESSING` (AI is still thinking), it is stored in `BargeInManager.bufferTranscript()` rather than discarded. After the current TTS turn completes (or is aborted), `consumeBufferedTranscript()` replays the buffered transcript through `setImmediate`, ensuring no user input is ever lost.

## STT Provider Interface

Both STT implementations satisfy the same interface, making the stream handler provider-agnostic:

```typescript
interface ISTTService {
  createStream(callbacks: {
    onSpeechStarted: () => void          // VAD: patient started speaking
    onFinalTranscript: (text: string) => void  // Committed transcript
    onError: (err: Error) => void
  }): ISTTStream
}

interface ISTTStream {
  sendAudio(chunk: Buffer): void   // Forward raw audio from Twilio
  keepAlive(): void                // Prevent idle timeout
  close(): void                   // Tear down connection
}
```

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
  messageHistory: ModelMessage[]   // Full conversation including barge-in annotations
  isActive: boolean
  startedAt: Date
  bargeInCount: number             // Incremented on each barge-in event
}
```

### Lifecycle

1. **Creation** (`SessionManager.create()`) - On `start` event from Twilio. Inserts a call log row into SQLite.
2. **Active use** - Session accumulates message history and tracks barge-in count.
3. **Deletion** (`SessionManager.delete()`) - On `stop` event or WebSocket close. Updates call log with end time, duration, and final barge-in count.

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
  ├── sttService: DeepgramSTTService | ElevenLabsScribeSTTService  (selected by STT_PROVIDER)
  ├── ElevenLabsTTSService (implements ITTSService)
  ├── AppointmentRepository
  ├── DentalAIAgent(repo)
  └── createStreamHandler(httpServer, { sttService, ttsService, aiAgent })
```

Both STT services implement `ISTTService`, so the stream handler and barge-in logic are completely agnostic of which provider is active.
