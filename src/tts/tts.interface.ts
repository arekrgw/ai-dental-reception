import type WebSocket from 'ws'

export interface ITTSService {
  /**
   * Streams synthesized mulaw audio chunks to Twilio WebSocket.
   * Respects AbortSignal for barge-in cancellation.
   */
  streamToTwilio(
    text: string,
    ws: WebSocket,
    streamSid: string,
    signal: AbortSignal,
  ): Promise<void>
}
