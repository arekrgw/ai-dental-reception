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


/** How long (ms) the bot waits in LISTENING with no user speech before prompting them. */
const SILENCE_TIMEOUT_MS = 10_000

/**
 * Grace period (ms) between the farewell audio mark echo and the actual hang-up call.
 *
 * The mark echoes back when the *software* audio queue drains, not when the hardware
 * DAC has finished playing. CoreAudio + Bluetooth A2DP can buffer 80–200 ms of audio,
 * and PSTN networks add further transit delay. Without this delay the tail of the
 * farewell message is cut before it reaches the caller's ear.
 */
const HANG_UP_GRACE_MS = 1_500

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
  /**
   * Terminates the active call via the telephony provider's REST API.
   * Optional — only provided in Twilio mode. Omitted in local test mode,
   * where the WebSocket is closed directly instead.
   */
  hangUpCall?: (callSid: string) => Promise<void>
}

export function createStreamHandler(
  httpServer: http.Server,
  deps: StreamHandlerDeps,
): () => void {
  const wss = new WebSocket.Server({ noServer: true })
  const { sttService, ttsService, aiAgent } = deps
  const activeConnections = new Set<WebSocket>()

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
    activeConnections.add(ws)
    ws.once('close', () => activeConnections.delete(ws))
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

    // Silence timeout: fires if the bot is in LISTENING state for too long without
    // receiving any user speech. Triggers a gentle "are you still there?" AI prompt.
    let silenceTimer: ReturnType<typeof setTimeout> | null = null
    function clearSilenceTimer(): void {
      if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null }
    }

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
              logger.debug(
                { callSid, state: bargeInManager.getState() },
                'STT speech started event',
              )
            },

            onInterimTranscript: (transcript: string) => {
              // When the user is speaking in LISTENING state, reset the silence countdown.
              if (bargeInManager.getState() === 'LISTENING') {
                startSilenceTimer()
                return
              }

              if (!env.BARGE_IN_ENABLED || bargeInManager.getState() !== 'SPEAKING') return

              const bargedIn = bargeInManager.handleVoiceActivityDetected()
              if (bargedIn && streamSid) {
                pendingMarkName = null
                onMarkReceived = null
                // Patient interrupted — reset hang-up intent so the AI re-evaluates
                session.shouldHangUp = false
                if (ws.readyState === ws.OPEN) {
                  ws.send(JSON.stringify(bargeInManager.getTwilioClearMessage(streamSid)))
                  logger.info({ callSid, transcript }, 'Barge-in via interim transcript')
                }
              }
            },

            onFinalTranscript: async (transcript: string) => {
              clearSilenceTimer()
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

                    // If the AI requested a hang-up, terminate the call now that the
                    // farewell audio has finished playing. A grace period is applied so
                    // the hardware DAC and any Bluetooth / PSTN buffers have time to
                    // drain before the connection is torn down.
                    if (session.shouldHangUp) {
                      session.shouldHangUp = false
                      logger.info(
                        { callSid, graceMs: HANG_UP_GRACE_MS },
                        'Hang-up requested by AI — waiting for audio buffers to drain',
                      )
                      setTimeout(() => {
                        logger.info({ callSid }, 'Grace period elapsed — terminating call')
                        if (isLocal) {
                          ws.close(1000, 'Conversation ended by AI')
                        } else if (callSid && deps.hangUpCall) {
                          deps.hangUpCall(callSid).catch((err) =>
                            logger.error(
                              { err, callSid },
                              'Failed to hang up call via Twilio REST API',
                            ),
                          )
                        }
                      }, HANG_UP_GRACE_MS)
                      return
                    }

                    startSilenceTimer()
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
                  } else {
                    startSilenceTimer()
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
                } else {
                  startSilenceTimer()
                }
              }
            },

            onError: (err: Error) => {
              logger.error({ err, callSid }, 'STT error')
            },
          }

          // Silence timer: triggers an AI prompt when the user is quiet in LISTENING state.
          // Defined here (after sttCallbacks) so it can close over session + sttCallbacks.
          function startSilenceTimer(): void {
            clearSilenceTimer()
            silenceTimer = setTimeout(() => {
              silenceTimer = null
              if (!streamSid || bargeInManager.getState() !== 'LISTENING') return
              logger.info({ callSid }, 'Silence timeout — prompting user')
              session.messageHistory.push({
                role: 'system' as const,
                content:
                  '[BRAK ODPOWIEDZI: użytkownik nie odezwał się przez 10 sekund. ' +
                  'Uprzejmie zapytaj czy jest nadal na linii i czy możesz mu pomóc.]',
              })
              sttCallbacks.onFinalTranscript('[cisza]')
            }, SILENCE_TIMEOUT_MS)
          }

          sttStream = sttService.createStream(sttCallbacks)

          // Play welcome greeting immediately after stream starts.
          // Uses setImmediate so the 'start' handler returns first (allowing the WebSocket
          // to fully initialise before we try to send audio back).
          setImmediate(async () => {
            if (!streamSid || ws.readyState !== ws.OPEN) return

            const welcomeText = aiAgent.buildWelcomeMessage(callerPhone)
            logger.info({ callSid, welcomeText }, 'Playing welcome greeting')

            const abortController = bargeInManager.startSpeaking(welcomeText, () => {
              logger.info({ callSid }, 'Welcome greeting interrupted by barge-in')
            })

            try {
              await ttsService.streamToTwilio(
                welcomeText,
                ws,
                streamSid,
                abortController.signal,
              )

              if (!abortController.signal.aborted && streamSid) {
                // Use the mark mechanism to know when audio has finished playing
                const markName = `welcome_end_${Date.now()}`
                pendingMarkName = markName
                onMarkReceived = () => {
                  bargeInManager.setState('LISTENING')
                  startSilenceTimer()
                  logger.info({ callSid }, 'Welcome greeting complete — LISTENING')
                }
                ws.send(
                  JSON.stringify({ event: 'mark', streamSid, mark: { name: markName } }),
                )
              } else {
                // Barge-in already occurred during greeting
                bargeInManager.setState('LISTENING')
                startSilenceTimer()
              }
            } catch (err) {
              logger.error({ err, callSid }, 'Welcome TTS failed — recovering to LISTENING')
              bargeInManager.setState('LISTENING')
              startSilenceTimer()
            }
          })

          break
        }

        case 'media': {
          const audioChunk = base64Decode(message.media.payload)
          if (sttStream) {
            sttStream.sendAudio(audioChunk)
          }
          break
        }

        case 'stop': {
          logger.info({ callSid, streamSid }, `${source} stream stopped`)
          clearSilenceTimer()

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

      clearSilenceTimer()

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

  return function cleanup() {
    for (const ws of activeConnections) {
      ws.terminate()
    }
    activeConnections.clear()
    wss.close()
  }
}

export { sessionManager }
