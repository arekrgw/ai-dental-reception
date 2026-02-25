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

          // Create STT stream with event handlers
          sttStream = sttService.createStream({
            onSpeechStarted: () => {
              // Barge-in disabled for now
              logger.debug({ callSid, state: bargeInManager.getState() }, 'Speech started (barge-in disabled)')
            },

            onFinalTranscript: async (transcript: string) => {
              if (bargeInManager.getState() !== 'LISTENING') {
                logger.info(
                  { callSid, state: bargeInManager.getState(), transcript },
                  'Ignoring transcript — not in LISTENING state',
                )
                return
              }

              if (!transcript.trim()) return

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

              const abortController = bargeInManager.startSpeaking(() => {
                logger.info({ callSid }, 'TTS interrupted by barge-in')
              })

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
