import { env } from './config/env'
import http from 'http'
import type { Socket } from 'net'
import twilio from 'twilio'
import { app } from './server'
import { createStreamHandler } from './telephony/stream.handler'
import { DeepgramSTTService } from './stt/deepgram.service'
import { ElevenLabsScribeSTTService } from './stt/elevenlabs-scribe.service'
import { ElevenLabsTTSService } from './tts/elevenlabs.service'
import { DentalAIAgent } from './ai/agent'
import { AppointmentRepository } from './appointments/appointment.repository'
import { logger } from './utils/logger'

const httpServer = http.createServer(app)

// Track open HTTP sockets so we can destroy them on shutdown and free the port immediately.
const activeSockets = new Set<Socket>()
httpServer.on('connection', (socket) => {
  activeSockets.add(socket)
  socket.once('close', () => activeSockets.delete(socket))
})

// Initialize services
const sttService =
  env.STT_PROVIDER === 'elevenlabs'
    ? new ElevenLabsScribeSTTService()
    : new DeepgramSTTService()
const ttsService = new ElevenLabsTTSService()
const appointmentRepo = new AppointmentRepository()
const aiAgent = new DentalAIAgent(appointmentRepo)

// Build a hangUpCall function for Twilio mode using the REST API.
// In local mode this is left undefined; the stream handler closes the WebSocket directly.
const hangUpCall =
  env.INPUT_MODE === 'twilio'
    ? async (callSid: string): Promise<void> => {
        const twilioClient = twilio(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN)
        await twilioClient.calls(callSid).update({ status: 'completed' })
        logger.info({ callSid }, 'Call terminated via Twilio REST API')
      }
    : undefined

// Wire WebSocket upgrade handler for Twilio media streams
const cleanupWebSockets = createStreamHandler(httpServer, {
  sttService,
  ttsService,
  aiAgent,
  hangUpCall,
})

httpServer.listen(env.PORT, () => {
  logger.info(`Server running on http://localhost:${env.PORT}`)
  logger.info(`Input mode: ${env.INPUT_MODE}`)
  logger.info(`STT provider: ${env.STT_PROVIDER}`)
  logger.info(`Barge-in: ${env.BARGE_IN_ENABLED ? 'enabled' : 'disabled'}`)
  logger.info('Health check available at GET /health')
  if (env.INPUT_MODE === 'twilio') {
    logger.info('Twilio voice webhook at POST /twilio/voice')
    logger.info('Twilio media stream at WSS /twilio/stream')
  } else {
    logger.info('Local stream at WSS /local/stream')
    logger.info('Run "npm run local" in another terminal to start a call')
  }
})

// Graceful shutdown — destroy all connections immediately so the port is freed right away.
function shutdown(reason: string) {
  logger.info({ reason }, 'Shutting down server...')
  cleanupWebSockets()
  for (const socket of activeSockets) {
    socket.destroy()
  }
  activeSockets.clear()
  httpServer.close(() => {
    logger.info('Server closed')
    process.exit(reason === 'uncaughtException' ? 1 : 0)
  })
  // Force exit if close hangs
  setTimeout(() => process.exit(1), 3000).unref()
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'Uncaught exception')
  shutdown('uncaughtException')
})
process.on('unhandledRejection', (reason) => {
  logger.error({ reason }, 'Unhandled rejection')
})

export { httpServer }
