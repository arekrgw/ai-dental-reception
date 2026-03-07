import type { ModelMessage } from 'ai'
import { eq } from 'drizzle-orm'
import { createId } from '@paralleldrive/cuid2'
import { db } from '../db/client'
import { callLogs } from '../db/schema'
import { logger } from '../utils/logger'

export interface ConversationSession {
  callSid: string
  streamSid: string
  callerPhone: string
  messageHistory: ModelMessage[]
  isActive: boolean
  startedAt: Date
  bargeInCount: number
  /** Set to true by the hangUp tool when the AI decides the call should end. */
  shouldHangUp: boolean
}

export class SessionManager {
  private sessions = new Map<string, ConversationSession>()

  create(
    callSid: string,
    streamSid: string,
    callerPhone: string,
  ): ConversationSession {
    const session: ConversationSession = {
      callSid,
      streamSid,
      callerPhone,
      messageHistory: [],
      isActive: true,
      startedAt: new Date(),
      bargeInCount: 0,
      shouldHangUp: false,
    }

    this.sessions.set(callSid, session)

    // Persist call log to DB
    try {
      db.insert(callLogs)
        .values({
          id: createId(),
          callSid,
          callerPhone,
          startedAt: session.startedAt,
          bargeInCount: 0,
        })
        .run()
      logger.info({ callSid, callerPhone }, 'Session created, call log saved')
    } catch (error) {
      logger.error({ error, callSid }, 'Failed to save call log (non-fatal)')
    }

    return session
  }

  get(callSid: string): ConversationSession | undefined {
    return this.sessions.get(callSid)
  }

  delete(callSid: string): ConversationSession | undefined {
    const session = this.sessions.get(callSid)
    if (session) {
      session.isActive = false
      this.sessions.delete(callSid)
      const durationSeconds = Math.floor(
        (Date.now() - session.startedAt.getTime()) / 1000,
      )

      // Update call log in DB
      try {
        db.update(callLogs)
          .set({
            endedAt: new Date(),
            durationSeconds,
            bargeInCount: session.bargeInCount,
          })
          .where(eq(callLogs.callSid, callSid))
          .run()
      } catch (error) {
        logger.error(
          { error, callSid },
          'Failed to update call log (non-fatal)',
        )
      }

      logger.info(
        { callSid, durationSeconds, bargeInCount: session.bargeInCount },
        'Session ended, call log updated',
      )
    }
    return session
  }

  getAll(): ConversationSession[] {
    return Array.from(this.sessions.values())
  }
}
