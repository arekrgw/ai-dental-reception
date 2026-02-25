import {
  createClient,
  LiveTranscriptionEvents,
  type ListenLiveClient,
} from '@deepgram/sdk'
import { env } from '../config/env'
import { logger } from '../utils/logger'
import type { ISTTService, ISTTStream } from './stt.interface'

export class DeepgramSTTService implements ISTTService {
  private readonly client = createClient(env.DEEPGRAM_API_KEY)

  createStream(callbacks: {
    onSpeechStarted: () => void
    onFinalTranscript: (text: string) => void
    onError: (err: Error) => void
  }): ISTTStream {
    const connection = this.client.listen.live({
      model: 'nova-2',
      language: 'pl',
      encoding: 'mulaw',
      sample_rate: 8000,
      channels: 1,
      punctuate: true,
      interim_results: true,
      utterance_end_ms: 1000,
      vad_events: true,
      endpointing: 300,
    })

    let lastTranscript = ''

    connection.on(LiveTranscriptionEvents.Open, () => {
      logger.debug('Deepgram STT connection opened')
    })

    connection.on(LiveTranscriptionEvents.Transcript, (data: any) => {
      const transcript = data.channel?.alternatives?.[0]?.transcript
      if (!transcript) return

      if (data.is_final) {
        lastTranscript = transcript
        logger.debug({ transcript }, 'Final transcript received')
        callbacks.onFinalTranscript(transcript)
      }
    })

    connection.on(LiveTranscriptionEvents.SpeechStarted, () => {
      logger.debug('Deepgram SpeechStarted (VAD)')
      callbacks.onSpeechStarted()
    })

    connection.on(LiveTranscriptionEvents.UtteranceEnd, () => {
      // Fallback: if no final transcript was received, use last transcript
      logger.debug('Deepgram UtteranceEnd')
    })

    connection.on(LiveTranscriptionEvents.Error, (error: any) => {
      logger.error({ error }, 'Deepgram STT error')
      callbacks.onError(
        error instanceof Error ? error : new Error(String(error)),
      )
    })

    connection.on(LiveTranscriptionEvents.Close, () => {
      logger.debug('Deepgram STT connection closed')
    })

    return {
      sendAudio(chunk: Buffer): void {
        if (connection.getReadyState() === 1) {
          connection.send(new Uint8Array(chunk).buffer)
        }
      },
      close(): void {
        connection.requestClose()
      },
    }
  }
}
