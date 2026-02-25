import WebSocket from 'ws'
import http from 'http'
import { logger } from '../utils/logger'
import { SessionManager } from '../ai/session.manager'
import { BargeInManager } from './barge-in.manager'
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

    if (pathname === '/twilio/stream') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request)
      })
    } else {
      socket.destroy()
    }
  })

  wss.on('connection', (ws) => {
    logger.info('Twilio WebSocket connected')

    let callSid: string | null = null
    let streamSid: string | null = null
    let sttStream: ISTTStream | null = null
    const bargeInManager = new BargeInManager()

    ws.on('message', (data) => {
      const message = JSON.parse(data.toString()) as TwilioMessage

      switch (message.event) {
        case 'connected':
          logger.debug('Twilio stream connected (protocol handshake)')
          break

        case 'start': {
          const start = message.start
          callSid = start.callSid
          streamSid = message.streamSid
          const callerPhone =
            start.customParameters?.callerPhone || 'unknown'

          logger.info(
            { callSid, streamSid, callerPhone },
            'Twilio stream started',
          )

          const session = sessionManager.create(
            callSid,
            streamSid,
            callerPhone,
          )

          // Create STT stream with event handlers
          sttStream = sttService.createStream({
            onSpeechStarted: () => {
              if (bargeInManager.getState() === 'SPEAKING') {
                const interrupted =
                  bargeInManager.handleVoiceActivityDetected()
                if (interrupted && streamSid) {
                  // Flush Twilio's audio buffer immediately
                  ws.send(
                    JSON.stringify(
                      bargeInManager.getTwilioClearMessage(streamSid),
                    ),
                  )
                  session.bargeInCount++
                  logger.info(
                    { callSid, bargeInCount: session.bargeInCount },
                    'Barge-in: cleared Twilio audio buffer',
                  )
                }
              }
            },

            onFinalTranscript: async (transcript: string) => {
              if (bargeInManager.getState() !== 'LISTENING') {
                logger.debug(
                  { state: bargeInManager.getState() },
                  'Ignoring transcript, not in LISTENING state',
                )
                return
              }

              if (!transcript.trim()) return

              logger.info({ callSid, transcript }, 'Processing transcript')
              bargeInManager.setState('PROCESSING')

              const responseText = await aiAgent.processTranscript(
                session,
                transcript,
              )

              if (!streamSid) return

              const abortController = bargeInManager.startSpeaking(() => {
                logger.debug('TTS interrupted by barge-in')
              })

              try {
                await ttsService.streamToTwilio(
                  responseText,
                  ws,
                  streamSid,
                  abortController.signal,
                )

                // Only switch back to LISTENING if not aborted (barge-in already switches state)
                if (!abortController.signal.aborted) {
                  bargeInManager.setState('LISTENING')
                }
              } catch (error) {
                logger.error({ error }, 'TTS streaming failed')
                bargeInManager.setState('LISTENING')
              }
            },

            onError: (err: Error) => {
              logger.error({ err, callSid }, 'STT error')
            },
          })

          break
        }

        case 'media': {
          const audioChunk = base64Decode(message.media.payload)

          // Forward audio to Deepgram STT
          if (sttStream) {
            sttStream.sendAudio(audioChunk)
          }
          break
        }

        case 'stop': {
          logger.info({ callSid, streamSid }, 'Twilio stream stopped')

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
          logger.debug({ name: message.mark.name }, 'Twilio mark received')
          break

        default:
          logger.warn(
            { event: (message as any).event },
            'Unknown Twilio event',
          )
      }
    })

    ws.on('close', (code, reason) => {
      logger.info(
        { callSid, code, reason: reason.toString() },
        'Twilio WebSocket closed',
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
      logger.error({ callSid, error }, 'Twilio WebSocket error')
    })
  })
}

export { sessionManager }
