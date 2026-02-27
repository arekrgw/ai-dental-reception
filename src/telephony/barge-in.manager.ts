import { logger } from '../utils/logger'

export type BotState = 'LISTENING' | 'PROCESSING' | 'SPEAKING'

export interface BargeInContext {
  /** The full AI response text that was being spoken when interrupted */
  interruptedResponseText: string
  /** Approximate portion that was spoken (0.0 to 1.0) */
  approximateSpokenPortion: number
}

// Rough heuristic: Polish TTS at 1.2x speed ≈ 15 chars/sec
const ESTIMATED_CHARS_PER_SEC = 15

export class BargeInManager {
  private state: BotState = 'LISTENING'
  private ttsAbortController: AbortController | null = null
  private onInterrupt: (() => void) | null = null

  // Barge-in context tracking
  private currentResponseText: string = ''
  private ttsSpeakStartTime: number = 0
  private lastBargeInContext: BargeInContext | null = null

  // Buffered transcript for transcripts arriving during non-LISTENING state
  private bufferedTranscript: string | null = null

  // Stuck-state watchdog: auto-recover to LISTENING if PROCESSING/SPEAKING exceeds 30 s
  private stuckTimer: ReturnType<typeof setTimeout> | null = null
  private readonly MAX_TURN_MS = 30_000

  private clearStuckTimer(): void {
    if (this.stuckTimer) {
      clearTimeout(this.stuckTimer)
      this.stuckTimer = null
    }
  }

  private scheduleStuckRecovery(): void {
    this.clearStuckTimer()
    this.stuckTimer = setTimeout(() => {
      if (this.state === 'PROCESSING' || this.state === 'SPEAKING') {
        logger.error({ state: this.state }, 'Stuck-state watchdog: forcing LISTENING recovery')
        this.state = 'LISTENING'
      }
      this.stuckTimer = null
    }, this.MAX_TURN_MS)
  }

  getState(): BotState {
    return this.state
  }

  setState(state: BotState): void {
    this.clearStuckTimer()
    logger.debug({ from: this.state, to: state }, 'Bot state change')
    this.state = state
    if (state === 'PROCESSING' || state === 'SPEAKING') {
      this.scheduleStuckRecovery()
    }
  }

  /**
   * Called when TTS synthesis starts.
   * Returns an AbortController — abort it to cancel the ongoing TTS stream.
   */
  startSpeaking(
    responseText: string,
    onInterrupt: () => void,
  ): AbortController {
    this.clearStuckTimer()
    this.state = 'SPEAKING'
    this.ttsAbortController = new AbortController()
    this.onInterrupt = onInterrupt
    this.currentResponseText = responseText
    this.ttsSpeakStartTime = Date.now()
    this.lastBargeInContext = null
    this.scheduleStuckRecovery()
    logger.debug('Bot started speaking')
    return this.ttsAbortController
  }

  /**
   * Called by STT SpeechStarted / VAD event while bot is SPEAKING.
   * Aborts TTS, switches state to LISTENING, calls onInterrupt callback.
   */
  handleVoiceActivityDetected(): boolean {
    if (this.state !== 'SPEAKING') {
      return false
    }

    logger.info('Barge-in detected! Interrupting bot speech.')

    // Estimate how much of the response was spoken
    const elapsedMs = Date.now() - this.ttsSpeakStartTime
    const estimatedCharsSpoken = Math.floor(
      (elapsedMs / 1000) * ESTIMATED_CHARS_PER_SEC,
    )
    const totalChars = this.currentResponseText.length
    const approximateSpokenPortion =
      totalChars > 0
        ? Math.min(1.0, estimatedCharsSpoken / totalChars)
        : 0

    this.lastBargeInContext = {
      interruptedResponseText: this.currentResponseText,
      approximateSpokenPortion,
    }

    if (this.ttsAbortController) {
      this.ttsAbortController.abort()
      this.ttsAbortController = null
    }

    // Transition to LISTENING immediately so the next transcript is accepted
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

  /**
   * Consume the barge-in context (returns it once, then clears).
   * Used by the stream handler to annotate messageHistory.
   */
  consumeBargeInContext(): BargeInContext | null {
    const ctx = this.lastBargeInContext
    this.lastBargeInContext = null
    return ctx
  }

  /**
   * Buffer a user transcript that arrived during a non-LISTENING state.
   * Prevents transcript loss during state transitions.
   */
  bufferTranscript(transcript: string): void {
    this.bufferedTranscript = transcript
    logger.debug(
      { transcript },
      'Transcript buffered during non-LISTENING state',
    )
  }

  /**
   * Consume buffered transcript (returns it once, then clears).
   */
  consumeBufferedTranscript(): string | null {
    const t = this.bufferedTranscript
    this.bufferedTranscript = null
    return t
  }
}
