# Features

## Overview

Dental Reception AI is an AI-powered phone receptionist for a dental clinic. It handles incoming calls in Polish, manages appointments, and provides a natural conversational experience with barge-in support (callers can interrupt the bot mid-sentence).

## Core Features

### 1. Polish-Language AI Receptionist

The system acts as a virtual receptionist for the dental clinic "Usmiech" ("Smile"). It communicates exclusively in Polish using a warm, helpful, and concise tone appropriate for phone conversations.

The AI is powered by an LLM accessed through OpenRouter, making the model easily swappable via environment configuration (e.g., `google/gemini-2.0-flash`).

### 2. Appointment Management

**Book appointments** - The AI helps patients find available time slots and book appointments. It can filter by:
- Specific date
- Preferred dentist
- Time of day (morning 09:00-12:00, afternoon 12:00-17:00)

**Cancel appointments** - Patients can cancel existing appointments. The AI always asks for confirmation before executing a cancellation.

**Reschedule appointments** - Patients can reschedule by cancelling an existing appointment and booking a new one.

**View upcoming appointments** - The AI can list a patient's upcoming scheduled appointments.

### 3. Patient Identification

Patients are automatically identified by their caller phone number. If a patient calls for the first time, the system creates a new patient record with their phone number and collects their name during the conversation.

### 4. Dentist Information

The AI can provide information about available dentists and their specializations. It always refers to dentists by their full name (e.g., "dr. Anna Kowalska"), never by internal IDs.

### 5. Barge-In Support

The system supports real-time barge-in, allowing callers to interrupt the AI mid-sentence. When a barge-in is detected:

1. Voice Activity Detection (VAD) from Deepgram detects the caller started speaking
2. The ongoing TTS audio stream is immediately aborted
3. Twilio's audio buffer is flushed with a `clear` message
4. The system transitions back to listening mode

This creates a natural conversational flow where patients don't have to wait for the bot to finish speaking before responding.

### 6. Real-Time Speech Processing

- **Speech-to-Text (STT)**: Deepgram Nova-2 model with Polish language support, processing mulaw 8kHz audio from Twilio
- **Text-to-Speech (TTS)**: ElevenLabs with the `eleven_multilingual_v2` model, outputting `ulaw_8000` format for direct Twilio playback
- Audio streams in real-time with minimal latency

### 7. Call Logging

Every call is logged to the database with:
- Call SID (Twilio identifier)
- Caller phone number
- Start and end timestamps
- Call duration in seconds
- Number of barge-in events

### 8. Admin Dashboard API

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

The AI agent has access to 6 tools for interacting with the system:

| Tool | Description |
|------|-------------|
| `identifyPatient` | Look up patient record by phone number |
| `listDentists` | List all dentists with specializations |
| `checkAvailableSlots` | Find open appointment slots (by date, dentist, time preference) |
| `bookAppointment` | Reserve an appointment (after patient confirmation) |
| `cancelAppointment` | Cancel a scheduled appointment (after patient confirmation) |
| `getPatientAppointments` | List a patient's upcoming appointments |

The agent is limited to 5 agentic steps per user turn to prevent runaway loops.
