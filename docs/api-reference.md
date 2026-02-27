# API Reference

## Health Check

### `GET /health`

Verifies the server is running and the database is reachable.

**Response 200:**
```json
{
  "status": "ok",
  "db": "connected",
  "timestamp": "2026-02-27T10:30:00.000Z"
}
```

**Response 503 (database unreachable):**
```json
{
  "status": "error",
  "db": "disconnected"
}
```

---

## Twilio Webhook

### `POST /twilio/voice`

Twilio calls this endpoint when an incoming call arrives. Returns TwiML that connects the caller to a WebSocket media stream.

**Request body** (sent by Twilio):
| Field | Type | Description |
|-------|------|-------------|
| From | string | Caller's phone number (e.g., `+48123456789`) |
| Caller | string | Alternative caller phone field |
| CallSid | string | Twilio call identifier |

**Response**: `text/xml`
```xml
<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="wss://your-host/twilio/stream">
      <Parameter name="callerPhone" value="+48123456789"/>
    </Stream>
  </Connect>
</Response>
```

---

## WebSocket Streams

Two WebSocket endpoints are available depending on the input mode.

### `WSS /twilio/stream`

Used in production (`INPUT_MODE=twilio`). Twilio connects automatically based on the TwiML response from `/twilio/voice`. Not called directly.

### `WSS /local/stream`

Used in local testing mode (`INPUT_MODE=local`). The `npm run local` command connects here to simulate a call using the computer's microphone and speaker.

---

### WebSocket Protocol

Both endpoints share the same Twilio Media Streams WebSocket protocol.

**Inbound events** (from Twilio / local client):
| Event | Description |
|-------|-------------|
| `connected` | Protocol handshake |
| `start` | Stream metadata: `callSid`, `streamSid`, `callerPhone` |
| `media` | Base64-encoded mulaw 8kHz audio chunk; also triggers audio-level VAD for barge-in |
| `stop` | Call ended |
| `mark` | Playback acknowledgment — when the mark name matches the pending TTS-end mark, state transitions from `SPEAKING` to `LISTENING` |

**Outbound messages** (to Twilio / local client):
| Event | Description |
|-------|-------------|
| `media` | Base64-encoded mulaw 8kHz audio for TTS playback |
| `clear` | Flush client's audio buffer — sent immediately on barge-in to stop buffered audio |
| `mark` | Sent after the last TTS audio chunk with a unique name (e.g. `tts_end_<timestamp>`); client echoes it back when audio queue drains |

---

## Admin Endpoints

### `GET /admin/appointments`

List all appointments for a given date with patient and dentist details.

**Query parameters:**
| Parameter | Required | Format | Description |
|-----------|----------|--------|-------------|
| date | Yes | YYYY-MM-DD | Target date |

**Response 200:**
```json
{
  "date": "2026-02-27",
  "count": 2,
  "appointments": [
    {
      "id": "clxyz...",
      "patientId": "clxyz...",
      "patientName": "Jan Kowalski",
      "patientPhone": "+48123456789",
      "dentistId": "clxyz...",
      "dentistName": "Anna Kowalska",
      "startTime": "2026-02-27T09:00:00.000Z",
      "endTime": "2026-02-27T09:30:00.000Z",
      "status": "SCHEDULED",
      "notes": null
    }
  ]
}
```

**Response 400 (missing or invalid date):**
```json
{
  "error": "Query param \"date\" required (YYYY-MM-DD)"
}
```

---

### `GET /admin/slots`

Show available appointment slots for a given date.

**Query parameters:**
| Parameter | Required | Format | Description |
|-----------|----------|--------|-------------|
| date | Yes | YYYY-MM-DD | Target date |
| dentistId | No | string | Filter by dentist ID |

**Response 200:**
```json
{
  "date": "2026-02-27",
  "count": 14,
  "slots": [
    {
      "startTime": "2026-02-27T09:00:00.000Z",
      "endTime": "2026-02-27T09:30:00.000Z",
      "dentistId": "clxyz...",
      "dentistName": "Anna Kowalska"
    }
  ]
}
```

**Response 400 (missing or invalid date):**
```json
{
  "error": "Query param \"date\" required (YYYY-MM-DD)"
}
```

---

### `GET /admin/calls`

Browse call logs with pagination and aggregate statistics.

**Query parameters:**
| Parameter | Required | Default | Description |
|-----------|----------|---------|-------------|
| limit | No | 100 | Number of records (max 500) |
| offset | No | 0 | Pagination offset |

**Response 200:**
```json
{
  "count": 3,
  "offset": 0,
  "stats": {
    "totalDuration": 245,
    "avgDuration": 82,
    "totalBargeIns": 5
  },
  "calls": [
    {
      "id": "clxyz...",
      "callSid": "CA1234...",
      "callerPhone": "+48123456789",
      "startedAt": "2026-02-27T14:30:00.000Z",
      "endedAt": "2026-02-27T14:32:05.000Z",
      "durationSeconds": 125,
      "bargeInCount": 2,
      "transcriptSummary": null
    }
  ]
}
```

**Stats fields:**
| Field | Description |
|-------|-------------|
| totalDuration | Sum of all call durations in the current page (seconds) |
| avgDuration | Average call duration in the current page (seconds, rounded) |
| totalBargeIns | Sum of all barge-in events in the current page |

---

## Error Responses

All endpoints return errors in a consistent format:

**500 Internal Server Error:**
```json
{
  "error": "Internal server error"
}
```

Detailed error information is logged server-side via Pino but never exposed to clients.
