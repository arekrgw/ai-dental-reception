import { ElevenLabsClient } from '@elevenlabs/elevenlabs-js'
import type WebSocket from 'ws'
import { env } from '../config/env'
import { logger } from '../utils/logger'
import { buildTwilioMediaMessage } from '../telephony/audio.utils'
import type { ITTSService } from './tts.interface'

export class ElevenLabsTTSService implements ITTSService {
  private readonly client = new ElevenLabsClient({
    apiKey: env.ELEVENLABS_API_KEY,
  })

  async streamToTwilio(
    text: string,
    ws: WebSocket,
    streamSid: string,
    signal: AbortSignal,
  ): Promise<void> {
    logger.debug({ text: text.substring(0, 80) }, 'Starting TTS synthesis')

    const audioStream = await this.client.textToSpeech.stream(
      env.ELEVENLABS_VOICE_ID,
      {
        text,
        outputFormat: 'ulaw_8000',
        modelId: 'eleven_multilingual_v2',
      },
      {
        abortSignal: signal,
      },
    )

    const reader = audioStream.getReader()

    try {
      while (true) {
        if (signal.aborted) {
          logger.debug('TTS aborted (barge-in)')
          break
        }

        const { done, value } = await reader.read()
        if (done) break

        if (signal.aborted) {
          logger.debug('TTS aborted after chunk read (barge-in)')
          break
        }

        const payload = Buffer.from(value).toString('base64')
        const message = buildTwilioMediaMessage(streamSid, payload)

        if (ws.readyState === ws.OPEN) {
          ws.send(message)
        } else {
          logger.warn('WebSocket not open, stopping TTS stream')
          break
        }
      }
    } catch (error: any) {
      if (signal.aborted || error?.name === 'AbortError') {
        logger.debug('TTS stream aborted (barge-in)')
        return
      }
      logger.error({ error }, 'TTS streaming error')
      throw error
    } finally {
      reader.releaseLock()
    }

    logger.debug('TTS synthesis completed')
  }
}
