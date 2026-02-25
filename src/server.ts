import express from 'express'
import { db } from './db/client'
import { logger } from './utils/logger'
import { sql } from 'drizzle-orm'
import { twilioRouter } from './telephony/twilio.controller'
import { adminRouter } from './admin/admin.controller'

const app = express()

app.use(express.json())
app.use(express.urlencoded({ extended: false }))

// Twilio routes
app.use(twilioRouter)

// Admin routes
app.use(adminRouter)

app.get('/health', (_req, res) => {
  try {
    db.run(sql`SELECT 1`)
    res.json({
      status: 'ok',
      db: 'connected',
      timestamp: new Date().toISOString(),
    })
  } catch (error) {
    logger.error(error, 'Health check failed - database error')
    res.status(503).json({
      status: 'error',
      db: 'disconnected',
    })
  }
})

export { app }
