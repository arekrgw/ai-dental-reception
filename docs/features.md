# Features

## Overview

Dental Reception AI is an AI-powered phone receptionist for a dental clinic. It handles incoming calls in Polish, manages appointments, and provides a natural conversational experience with barge-in support (callers can interrupt the bot mid-sentence).

## Core Features

### 1. Polish-Language AI Receptionist

The system acts as a virtual receptionist for the dental clinic "Uśmiech" ("Smile"). It communicates exclusively in Polish using a warm, helpful, and concise tone appropriate for phone conversations.

The AI is powered by an LLM accessed through OpenRouter, making the model easily swappable via environment configuration (e.g., `google/gemini-2.0-flash`).

### 2. Appointment Management

**Book appointments** - The AI helps patients find available time slots and book appointments. It can filter by:
- Specific date
- Preferred dentist
- Time of day (morning 09:00-12:00, afternoon 12:00-17:00)

**Cancel appointments** - Patients can cancel existing appointments. The AI always asks for confirmation before executing a cancellation.

**Reschedule appointments** - Patients can reschedule by cancelling an existing appointment and booking a new one.

### 3. Patient Identification

Patients are automatically identified by their caller phone number. If a patient calls for the first time, the system creates a new patient record with their phone number and collects their name during the conversation.

### 4. Dentist Information

The AI can provide information about available dentists and their specializations. It always refers to dentists by their full name (e.g., "dr. Anna Kowalska"), never by internal IDs.

### 5. Barge-In Support

The system supports real-time barge-in, allowing callers to interrupt the AI mid-sentence. Barge-in can be enabled or disabled via the `BARGE_IN_ENABLED` environment variable.

When barge-in is enabled and a caller speaks while the bot is talking:

1. **Audio-level VAD** in the stream handler detects voice energy directly from the raw μ-law audio bytes (~60ms latency). Three consecutive 20ms frames above the energy threshold confirm speech and trigger barge-in — faster and more reliable than waiting for the STT provider.
2. The ongoing TTS audio stream is immediately aborted via `AbortSignal`.
3. A `clear` message is sent to flush any buffered audio on Twilio's/client's side.
4. The system estimates how much of the response was spoken (elapsed time × ~15 chars/sec).
5. A Polish system note is injected into the conversation history so the LLM knows its response was cut short and won't repeat itself verbatim.
6. The system transitions back to listening mode and processes the caller's transcript normally.

The STT provider's `onSpeechStarted` callback also fires as a secondary trigger (with ~150ms latency), providing redundancy.

**Mark-based LISTENING transition**: After the TTS audio stream finishes sending, the server does NOT immediately become LISTENING. Instead it sends a `mark` event over the WebSocket. Only when the client echoes the mark back (confirming the audio queue has actually drained) does the server enter LISTENING state. This prevents a race condition where the server becomes LISTENING while audio is still playing from the client's buffer — which would cause barge-in to silently fail.

If a transcript arrives while the bot is still in PROCESSING state (not yet speaking), it is buffered and automatically replayed once the current turn completes rather than being silently discarded.

### 6. Pluggable Speech-to-Text

The STT provider is selected via the `STT_PROVIDER` environment variable. Two implementations are available:

| Provider | Value | Model | Notes |
|----------|-------|-------|-------|
| Deepgram | `deepgram` | nova-3 | Built-in VAD (`SpeechStarted` event), Polish, mulaw 8kHz |
| ElevenLabs Scribe | `elevenlabs` | scribe_v2_realtime | VAD via partial transcript detection, Polish ("excellent accuracy" tier, WER ≤ 5%), mulaw 8kHz native support |

Both providers implement the same `ISTTService` / `ISTTStream` interface and require no changes to the rest of the system.

### 7. Text-to-Speech

ElevenLabs streams audio back to Twilio in real-time:
- Model: `eleven_flash_v2_5` (low-latency)
- Format: `ulaw_8000` (direct Twilio compatibility, no transcoding)
- Speed: 1.2× (natural pace for a receptionist)
- Streaming via `AbortSignal` for immediate cancellation on barge-in

### 8. Call Logging

Every call is logged to the database with:
- Call SID (Twilio identifier)
- Caller phone number
- Start and end timestamps
- Call duration in seconds
- Number of barge-in events

### 9. Admin Dashboard API

Three REST endpoints provide operational visibility:

- **Appointments list** - View all appointments for a given date with patient and dentist details
- **Available slots** - Check open time slots for any date, optionally filtered by dentist
- **Call logs** - Browse recent calls with aggregate statistics (total duration, average duration, total barge-ins)

## Business Rules

| Rule | Value |
|------|-------|
| Appointment duration | 30 minutes |
| Working hours | Monday-Friday, 09:00-17:00 |
| Working days | Monday through Friday |
| Slot calculation | Automatically excludes past slots and booked slots |
| Confirmation | Always required before booking or cancelling |

## AI Tool Capabilities

The AI agent has access to 4 active tools for interacting with the system:

| Tool | Description |
|------|-------------|
| `listDentists` | List all dentists with specializations |
| `checkAvailableSlots` | Find open appointment slots (by date, dentist, time preference) |
| `bookAppointment` | Reserve an appointment (after patient confirmation) |
| `cancelAppointment` | Cancel a scheduled appointment (after patient confirmation) |

The agent is limited to 5 agentic steps per user turn to prevent runaway tool loops.
