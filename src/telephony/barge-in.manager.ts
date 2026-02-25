import { logger } from '../utils/logger'

export type BotState = 'LISTENING' | 'PROCESSING' | 'SPEAKING'

export class BargeInManager {
  private state: BotState = 'LISTENING'
  private ttsAbortController: AbortController | null = null
  private onInterrupt: (() => void) | null = null

  getState(): BotState {
    return this.state
  }

  setState(state: BotState): void {
    logger.debug({ from: this.state, to: state }, 'Bot state change')
    this.state = state
  }

  /**
   * Called when TTS synthesis starts.
   * Returns an AbortController — abort it to cancel the ongoing TTS stream.
   */
  startSpeaking(onInterrupt: () => void): AbortController {
    this.state = 'SPEAKING'
    this.ttsAbortController = new AbortController()
    this.onInterrupt = onInterrupt
    logger.debug('Bot started speaking')
    return this.ttsAbortController
  }

  /**
   * Called by Deepgram SpeechStarted VAD event while bot is SPEAKING.
   * Aborts TTS, switches state to LISTENING, calls onInterrupt callback.
   */
  handleVoiceActivityDetected(): boolean {
    if (this.state !== 'SPEAKING') {
      return false
    }

    logger.info('Barge-in detected! Interrupting bot speech.')

    if (this.ttsAbortController) {
      this.ttsAbortController.abort()
      this.ttsAbortController = null
    }

    this.state = 'LISTENING'

    if (this.onInterrupt) {
      this.onInterrupt()
      this.onInterrupt = null
    }

    return true
  }

  /**
   * Returns the Twilio WebSocket message that flushes Twilio's audio buffer.
   * Send this immediately after a barge-in to stop playback.
   */
  getTwilioClearMessage(streamSid: string): object {
    return { event: 'clear', streamSid }
  }
}
