import WebSocket from 'ws'
import http from 'http'
import { logger } from '../utils/logger'
import { env } from '../config/env'
import { SessionManager, type ConversationSession } from '../ai/session.manager'
import { BargeInManager, type BargeInContext } from './barge-in.manager'
import { base64Decode } from './audio.utils'
import type { ISTTService, ISTTStream } from '../stt/stt.interface'
import type { ITTSService } from '../tts/tts.interface'
import type { IAIAgent } from '../ai/agent'

interface TwilioStartMessage {
  event: 'start'
  start: {
    streamSid: string
    callSid: string
    accountSid: string
    tracks: string[]
    mediaFormat: {
      encoding: string
      sampleRate: number
      channels: number
    }
    customParameters: Record<string, string>
  }
  streamSid: string
}

interface TwilioMediaMessage {
  event: 'media'
  media: {
    track: string
    chunk: string
    timestamp: string
    payload: string
  }
  streamSid: string
}

interface TwilioStopMessage {
  event: 'stop'
  stop: {
    accountSid: string
    callSid: string
  }
  streamSid: string
}

type TwilioMessage =
  | { event: 'connected'; protocol: string; version: string }
  | TwilioStartMessage
  | TwilioMediaMessage
  | TwilioStopMessage
  | { event: 'mark'; mark: { name: string }; streamSid: string }

// ---------------------------------------------------------------------------
// μ-law (G.711) audio-level VAD helpers
// Decodes a single μ-law byte to a signed 16-bit PCM sample value.
// ---------------------------------------------------------------------------
function decodeMulawSample(byte: number): number {
  byte = ~byte & 0xff
  const sign = byte & 0x80 ? -1 : 1
  const exp = (byte >> 4) & 0x07
  const mantissa = byte & 0x0f
  return sign * (((1 << (exp + 5)) | (mantissa << (exp + 1))) - 0x84)
}

/** Compute RMS energy of a μ-law encoded buffer (0 = silence, ~32767 = max). */
function getMulawRMS(buffer: Buffer): number {
  let sumSq = 0
  for (let i = 0; i < buffer.length; i++)
    sumSq += decodeMulawSample(buffer[i]) ** 2
  return Math.sqrt(sumSq / buffer.length)
}

/** RMS threshold for voice activity. Typical speech: 1000–5000; silence: 50–150. */
const VAD_RMS_THRESHOLD = 300
/** Number of consecutive loud frames required before triggering barge-in (~60ms at 20ms/frame). */
const VAD_REQUIRED_FRAMES = 3

// ---------------------------------------------------------------------------

const sessionManager = new SessionManager()

function annotateInterruptedResponse(
  session: ConversationSession,
  ctx: BargeInContext,
): void {
  const portionPercent = Math.round(ctx.approximateSpokenPortion * 100)

  session.messageHistory.push({
    role: 'system' as const,
    content:
      `[UWAGA SYSTEMOWA: Twoja poprzednia odpowiedź została przerwana przez pacjenta ` +
      `po wypowiedzeniu około ${portionPercent}% treści. ` +
      `Pacjent usłyszał tylko początek. ` +
      `Nie powtarzaj dosłownie — krótko potwierdź jeśli potrzeba i odnieś się do tego, co mówi pacjent.]`,
  })
}

export interface StreamHandlerDeps {
  sttService: ISTTService
  ttsService: ITTSService
  aiAgent: IAIAgent
}

export function createStreamHandler(
  httpServer: http.Server,
  deps: StreamHandlerDeps,
): void {
  const wss = new WebSocket.Server({ noServer: true })
  const { sttService, ttsService, aiAgent } = deps

  httpServer.on('upgrade', (request, socket, head) => {
    const pathname = request.url?.split('?')[0]

    if (pathname === '/twilio/stream' || pathname === '/local/stream') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request)
      })
    } else {
      socket.destroy()
    }
  })

  wss.on('connection', (ws, request) => {
    const isLocal = request.url?.startsWith('/local/')
    const source = isLocal ? 'local' : 'twilio'
    logger.info({ source }, 'WebSocket connected')

    let callSid: string | null = null
    let streamSid: string | null = null
    let sttStream: ISTTStream | null = null
    const bargeInManager = new BargeInManager()

    // Mark-based LISTENING transition.
    // After TTS finishes streaming, the server sends a mark and stays in SPEAKING state.
    // LISTENING is only set when the mark echoes back from the client — confirming that
    // the audio has actually finished playing (not just that it was sent over the wire).
    let pendingMarkName: string | null = null
    let onMarkReceived: (() => void) | null = null

    // Audio-level VAD: consecutive loud-frame counter for debouncing noise.
    let voiceFrameCount = 0

    ws.on('message', (data) => {
      const message = JSON.parse(data.toString()) as TwilioMessage

      switch (message.event) {
        case 'connected':
          logger.debug(`${source} stream connected (protocol handshake)`)
          break

        case 'start': {
          const start = message.start
          callSid = start.callSid
          streamSid = message.streamSid
          const callerPhone =
            start.customParameters?.callerPhone || 'unknown'

          logger.info(
            { callSid, streamSid, callerPhone },
            `${source} stream started`,
          )

          const session = sessionManager.create(
            callSid,
            streamSid,
            callerPhone,
          )

          // Define STT callbacks as a named object so onFinalTranscript can re-invoke itself
          const sttCallbacks = {
            onSpeechStarted: () => {
              if (!env.BARGE_IN_ENABLED) {
                logger.debug(
                  { callSid, state: bargeInManager.getState() },
                  'Speech started (barge-in disabled)',
                )
                return
              }

              const bargedIn = bargeInManager.handleVoiceActivityDetected()
              if (bargedIn && streamSid) {
                // Cancel pending mark — barge-in already transitioned to LISTENING
                pendingMarkName = null
                onMarkReceived = null

                // Flush Twilio's/client's audio buffer to stop playback immediately
                const clearMsg = bargeInManager.getTwilioClearMessage(streamSid)
                if (ws.readyState === ws.OPEN) {
                  ws.send(JSON.stringify(clearMsg))
                  logger.info(
                    { callSid, streamSid },
                    'Sent clear message (barge-in via STT)',
                  )
                }
              }
            },

            onFinalTranscript: async (transcript: string) => {
              if (!transcript.trim()) return

              // If not in LISTENING state, buffer instead of discarding
              if (bargeInManager.getState() !== 'LISTENING') {
                logger.info(
                  { callSid, state: bargeInManager.getState(), transcript },
                  'Buffering transcript — not in LISTENING state',
                )
                bargeInManager.bufferTranscript(transcript)
                return
              }

              // Check for barge-in context from a recent interruption
              const bargeInCtx = bargeInManager.consumeBargeInContext()
              if (bargeInCtx) {
                annotateInterruptedResponse(session, bargeInCtx)
                session.bargeInCount++
                logger.info(
                  {
                    callSid,
                    bargeInCount: session.bargeInCount,
                    approximateSpokenPortion: bargeInCtx.approximateSpokenPortion,
                  },
                  'Barge-in context applied to message history',
                )
              }

              const turnStart = Date.now()
              logger.info({ callSid, transcript }, 'Turn started — processing transcript')
              bargeInManager.setState('PROCESSING')

              const responseText = await aiAgent.processTranscript(
                session,
                transcript,
              )

              const aiDoneMs = Date.now() - turnStart
              logger.info(
                { callSid, aiDoneMs, responseLength: responseText.length },
                'AI done — starting TTS',
              )

              if (!streamSid) return

              const abortController = bargeInManager.startSpeaking(
                responseText,
                () => {
                  logger.info({ callSid }, 'TTS interrupted by barge-in')
                },
              )

              try {
                await ttsService.streamToTwilio(
                  responseText,
                  ws,
                  streamSid,
                  abortController.signal,
                )

                const turnMs = Date.now() - turnStart

                if (!abortController.signal.aborted && streamSid) {
                  // All TTS chunks have been sent, but the client still has audio buffered.
                  // Send a mark and wait for the client to echo it back — only then
                  // transition to LISTENING (confirming audio has actually finished playing).
                  const markName = `tts_end_${Date.now()}`
                  pendingMarkName = markName
                  onMarkReceived = () => {
                    bargeInManager.setState('LISTENING')
                    logger.info(
                      { callSid, turnMs },
                      'Audio playback complete — back to LISTENING',
                    )
                    const buffered = bargeInManager.consumeBufferedTranscript()
                    if (buffered && buffered.trim()) {
                      setImmediate(() => {
                        sttCallbacks.onFinalTranscript(buffered)
                      })
                    }
                  }
                  ws.send(
                    JSON.stringify({
                      event: 'mark',
                      streamSid,
                      mark: { name: markName },
                    }),
                  )
                  logger.debug(
                    { callSid, markName },
                    'TTS mark sent — awaiting playback confirmation',
                  )
                } else {
                  // Barge-in already transitioned state; just drain any buffered transcript
                  pendingMarkName = null
                  onMarkReceived = null
                  const buffered = bargeInManager.consumeBufferedTranscript()
                  if (buffered && buffered.trim()) {
                    setImmediate(() => {
                      sttCallbacks.onFinalTranscript(buffered)
                    })
                  }
                }
              } catch (error) {
                logger.error({ error, callSid }, 'TTS streaming failed')
                // Clear mark state and recover to LISTENING so conversation can continue
                pendingMarkName = null
                onMarkReceived = null
                bargeInManager.setState('LISTENING')
                const buffered = bargeInManager.consumeBufferedTranscript()
                if (buffered && buffered.trim()) {
                  setImmediate(() => {
                    sttCallbacks.onFinalTranscript(buffered)
                  })
                }
              }
            },

            onError: (err: Error) => {
              logger.error({ err, callSid }, 'STT error')
            },
          }

          sttStream = sttService.createStream(sttCallbacks)

          break
        }

        case 'media': {
          const audioChunk = base64Decode(message.media.payload)

          // Audio-level barge-in: detect voice energy directly from μ-law bytes.
          // Fires at ~60ms (3 consecutive 20ms frames above threshold) — faster than
          // waiting for STT onSpeechStarted (~150ms latency). Provider-agnostic.
          if (env.BARGE_IN_ENABLED && bargeInManager.getState() === 'SPEAKING') {
            if (getMulawRMS(audioChunk) > VAD_RMS_THRESHOLD) {
              voiceFrameCount++
              if (voiceFrameCount >= VAD_REQUIRED_FRAMES && streamSid) {
                voiceFrameCount = 0
                const bargedIn = bargeInManager.handleVoiceActivityDetected()
                if (bargedIn) {
                  // Cancel pending mark — barge-in already transitioned to LISTENING
                  pendingMarkName = null
                  onMarkReceived = null
                  ws.send(
                    JSON.stringify(bargeInManager.getTwilioClearMessage(streamSid)),
                  )
                  logger.info({ callSid }, 'Audio-level barge-in triggered')
                }
              }
            } else {
              voiceFrameCount = 0 // reset on silence frame
            }
          } else {
            voiceFrameCount = 0 // reset when not in SPEAKING state
          }

          // Forward audio to STT provider
          if (sttStream) {
            sttStream.sendAudio(audioChunk)
          }
          break
        }

        case 'stop': {
          logger.info({ callSid, streamSid }, `${source} stream stopped`)

          if (sttStream) {
            sttStream.close()
            sttStream = null
          }

          if (callSid) {
            sessionManager.delete(callSid)
          }
          break
        }

        case 'mark': {
          const markName = message.mark?.name
          logger.debug({ name: markName }, `${source} mark received`)

          // If this mark matches what we sent after TTS, fire the playback-complete callback
          if (markName && markName === pendingMarkName && onMarkReceived) {
            const cb = onMarkReceived
            pendingMarkName = null
            onMarkReceived = null
            cb()
          }
          break
        }

        default:
          logger.warn(
            { event: (message as any).event },
            `Unknown ${source} event`,
          )
      }
    })

    ws.on('close', (code, reason) => {
      logger.info(
        { callSid, code, reason: reason.toString() },
        `${source} WebSocket closed`,
      )

      if (sttStream) {
        sttStream.close()
        sttStream = null
      }

      if (callSid) {
        sessionManager.delete(callSid)
      }
    })

    ws.on('error', (error) => {
      logger.error({ callSid, error }, `${source} WebSocket error`)
    })
  })
}

export { sessionManager }
