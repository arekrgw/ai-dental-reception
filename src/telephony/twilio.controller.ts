import { Router } from 'express'
import twilio from 'twilio'
import { env } from '../config/env'
import { logger } from '../utils/logger'

const router = Router()

/**
 * POST /twilio/voice — Twilio webhook for incoming calls.
 * Returns TwiML that connects the call to a WebSocket media stream.
 */
router.post('/twilio/voice', (req, res) => {
  const callerPhone = req.body?.From || req.body?.Caller || 'unknown'
  logger.info({ callerPhone }, 'Incoming call received')

  const response = new twilio.twiml.VoiceResponse()
  const connect = response.connect()

  // Build the WebSocket URL from the request host
  const host = req.headers.host
  const protocol = req.headers['x-forwarded-proto'] === 'https' ? 'wss' : 'wss'
  const streamUrl = `${protocol}://${host}/twilio/stream`

  const stream = connect.stream({ url: streamUrl })
  stream.parameter({ name: 'callerPhone', value: callerPhone })

  logger.debug({ streamUrl }, 'TwiML response generated')

  res.type('text/xml')
  res.send(response.toString())
})

export { router as twilioRouter }
