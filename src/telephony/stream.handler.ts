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
                // Flush Twilio's audio buffer to stop playback immediately
                const clearMsg = bargeInManager.getTwilioClearMessage(streamSid)
                if (ws.readyState === ws.OPEN) {
                  ws.send(JSON.stringify(clearMsg))
                  logger.info(
                    { callSid, streamSid },
                    'Sent Twilio clear message (barge-in)',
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
                // Only switch back to LISTENING if not aborted (barge-in already switches state)
                if (!abortController.signal.aborted) {
                  bargeInManager.setState('LISTENING')
                  logger.info({ callSid, turnMs }, 'Turn completed — back to LISTENING')
                }
              } catch (error) {
                logger.error({ error, callSid }, 'TTS streaming failed')
                bargeInManager.setState('LISTENING')
              }

              // After TTS completes/aborts, check for any buffered transcript
              const buffered = bargeInManager.consumeBufferedTranscript()
              if (buffered && buffered.trim()) {
                logger.info(
                  { callSid, bufferedTranscript: buffered },
                  'Processing buffered transcript from barge-in',
                )
                setImmediate(() => {
                  sttCallbacks.onFinalTranscript(buffered)
                })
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

          // Forward audio to STT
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

        case 'mark':
          logger.debug({ name: message.mark.name }, `${source} mark received`)
          break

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
