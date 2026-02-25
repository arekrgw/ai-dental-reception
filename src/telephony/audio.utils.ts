/**
 * Decode base64-encoded audio payload from Twilio media event to raw bytes.
 */
export function base64Decode(payload: string): Buffer {
  return Buffer.from(payload, 'base64')
}

/**
 * Encode raw audio bytes to base64 for sending to Twilio WebSocket.
 */
export function base64Encode(buffer: Buffer): string {
  return buffer.toString('base64')
}

/**
 * Build a Twilio WebSocket media message for sending audio back.
 */
export function buildTwilioMediaMessage(
  streamSid: string,
  audioPayload: string,
): string {
  return JSON.stringify({
    event: 'media',
    streamSid,
    media: { payload: audioPayload },
  })
}
