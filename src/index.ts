import { env } from './config/env'
import http from 'http'
import { app } from './server'
import { createStreamHandler } from './telephony/stream.handler'
import { DeepgramSTTService } from './stt/deepgram.service'
import { ElevenLabsTTSService } from './tts/elevenlabs.service'
import { DentalAIAgent } from './ai/agent'
import { AppointmentRepository } from './appointments/appointment.repository'
import { logger } from './utils/logger'

const httpServer = http.createServer(app)

// Initialize services
const sttService = new DeepgramSTTService()
const ttsService = new ElevenLabsTTSService()
const appointmentRepo = new AppointmentRepository()
const aiAgent = new DentalAIAgent(appointmentRepo)

// Wire WebSocket upgrade handler for Twilio media streams
createStreamHandler(httpServer, { sttService, ttsService, aiAgent })

httpServer.listen(env.PORT, () => {
  logger.info(`Server running on http://localhost:${env.PORT}`)
  logger.info('Health check available at GET /health')
  logger.info('Twilio voice webhook at POST /twilio/voice')
  logger.info('Twilio media stream at WSS /twilio/stream')
})

export { httpServer }
