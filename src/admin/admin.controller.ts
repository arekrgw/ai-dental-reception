import { Router } from 'express'
import { eq, and, gte, lt, desc, asc } from 'drizzle-orm'
import { db } from '../db/client'
import {
  appointments,
  dentists,
  patients,
  callLogs,
} from '../db/schema'
import { AppointmentRepository } from '../appointments/appointment.repository'
import { logger } from '../utils/logger'

const router = Router()
const repo = new AppointmentRepository()

/**
 * GET /admin/appointments?date=YYYY-MM-DD
 * List all appointments for a given date.
 */
router.get('/admin/appointments', (req, res) => {
  try {
    const dateParam = req.query.date as string | undefined
    if (!dateParam || !/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
      res.status(400).json({ error: 'Query param "date" required (YYYY-MM-DD)' })
      return
    }

    const targetDate = new Date(dateParam)
    const startOfDay = new Date(targetDate)
    startOfDay.setHours(0, 0, 0, 0)
    const endOfDay = new Date(targetDate)
    endOfDay.setHours(23, 59, 59, 999)

    const rows = db
      .select({
        id: appointments.id,
        patientId: appointments.patientId,
        patientFirstName: patients.firstName,
        patientLastName: patients.lastName,
        patientPhone: patients.phone,
        dentistId: appointments.dentistId,
        dentistFirstName: dentists.firstName,
        dentistLastName: dentists.lastName,
        startTime: appointments.startTime,
        endTime: appointments.endTime,
        status: appointments.status,
        notes: appointments.notes,
      })
      .from(appointments)
      .innerJoin(patients, eq(appointments.patientId, patients.id))
      .innerJoin(dentists, eq(appointments.dentistId, dentists.id))
      .where(
        and(
          gte(appointments.startTime, startOfDay),
          lt(appointments.startTime, endOfDay),
        ),
      )
      .orderBy(asc(appointments.startTime))
      .all()

    const result = rows.map((r) => ({
      id: r.id,
      patientId: r.patientId,
      patientName: [r.patientFirstName, r.patientLastName]
        .filter(Boolean)
        .join(' '),
      patientPhone: r.patientPhone,
      dentistId: r.dentistId,
      dentistName: `${r.dentistFirstName} ${r.dentistLastName}`,
      startTime: r.startTime.toISOString(),
      endTime: r.endTime.toISOString(),
      status: r.status,
      notes: r.notes,
    }))

    res.json({ date: dateParam, count: result.length, appointments: result })
  } catch (error) {
    logger.error({ error }, 'Admin: failed to list appointments')
    res.status(500).json({ error: 'Internal server error' })
  }
})

/**
 * GET /admin/slots?date=YYYY-MM-DD&dentistId=<optional>
 * Show available slots for a date.
 */
router.get('/admin/slots', (req, res) => {
  try {
    const dateParam = req.query.date as string | undefined
    if (!dateParam || !/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
      res.status(400).json({ error: 'Query param "date" required (YYYY-MM-DD)' })
      return
    }

    const dentistId = req.query.dentistId as string | undefined
    const targetDate = new Date(dateParam)
    const slots = repo.getAvailableSlots(targetDate, dentistId)

    const result = slots.map((s) => ({
      startTime: s.startTime.toISOString(),
      endTime: s.endTime.toISOString(),
      dentistId: s.dentistId,
      dentistName: s.dentistName,
    }))

    res.json({ date: dateParam, count: result.length, slots: result })
  } catch (error) {
    logger.error({ error }, 'Admin: failed to list slots')
    res.status(500).json({ error: 'Internal server error' })
  }
})

/**
 * GET /admin/calls?limit=100&offset=0
 * Call log with statistics.
 */
router.get('/admin/calls', (req, res) => {
  try {
    const limit = Math.min(
      parseInt(req.query.limit as string, 10) || 100,
      500,
    )
    const offset = parseInt(req.query.offset as string, 10) || 0

    const rows = db
      .select()
      .from(callLogs)
      .orderBy(desc(callLogs.startedAt))
      .limit(limit)
      .offset(offset)
      .all()

    const result = rows.map((r) => ({
      id: r.id,
      callSid: r.callSid,
      callerPhone: r.callerPhone,
      startedAt: r.startedAt.toISOString(),
      endedAt: r.endedAt?.toISOString() ?? null,
      durationSeconds: r.durationSeconds,
      bargeInCount: r.bargeInCount,
      transcriptSummary: r.transcriptSummary,
    }))

    // Compute aggregate stats from the returned page
    const totalDuration = rows.reduce(
      (sum, r) => sum + (r.durationSeconds ?? 0),
      0,
    )

    res.json({
      count: result.length,
      offset,
      stats: {
        totalDuration,
        avgDuration: result.length > 0 ? Math.round(totalDuration / result.length) : 0,
        totalBargeIns: rows.reduce((sum, r) => sum + r.bargeInCount, 0),
      },
      calls: result,
    })
  } catch (error) {
    logger.error({ error }, 'Admin: failed to list call logs')
    res.status(500).json({ error: 'Internal server error' })
  }
})

export { router as adminRouter }
