import { eq, and, gte, lt, gt, or, asc, desc, ne } from 'drizzle-orm'
import { createId } from '@paralleldrive/cuid2'
import { db } from '../db/client'
import {
  patients,
  dentists,
  workingHours,
  appointments,
} from '../db/schema'
import { SLOT_DURATION_MINUTES } from '../config/constants'
import { logger } from '../utils/logger'

export interface Dentist {
  id: string
  firstName: string
  lastName: string
  specialization: string | null
}

export interface Slot {
  startTime: Date
  endTime: Date
  dentistId: string
  dentistName: string
}

export interface AppointmentRecord {
  id: string
  patientId: string
  dentistId: string
  dentistName: string
  startTime: Date
  endTime: Date
  status: string
  notes: string | null
  createdAt: Date
}

export interface PatientRecord {
  id: string
  firstName: string | null
  lastName: string | null
  phone: string
  createdAt: Date
}

export class AppointmentRepository {
  listDentists(): Dentist[] {
    return db.select().from(dentists).all()
  }

  findPatientByPhone(phone: string): PatientRecord | undefined {
    return db
      .select()
      .from(patients)
      .where(eq(patients.phone, phone))
      .get()
  }

  findOrCreatePatient(
    phone: string,
    firstName?: string,
    lastName?: string,
  ): PatientRecord {
    const existing = this.findPatientByPhone(phone)
    if (existing) {
      // Update name if provided and currently null
      if (firstName && !existing.firstName) {
        db.update(patients)
          .set({ firstName, lastName: lastName ?? null })
          .where(eq(patients.id, existing.id))
          .run()
        existing.firstName = firstName
        existing.lastName = lastName ?? null
      }
      return existing
    }

    const id = createId()
    db.insert(patients)
      .values({
        id,
        firstName: firstName ?? null,
        lastName: lastName ?? null,
        phone,
        createdAt: new Date(),
      })
      .run()

    return { id, firstName: firstName ?? null, lastName: lastName ?? null, phone, createdAt: new Date() }
  }

  getAvailableSlots(
    date: Date,
    dentistId?: string,
    durationMinutes: number = SLOT_DURATION_MINUTES,
  ): Slot[] {
    // Get day of week: JS Sunday=0, we use Monday=1...Friday=5
    const jsDay = date.getDay()
    // Convert: JS 0=Sun,1=Mon...6=Sat -> our 1=Mon...5=Fri
    const dayOfWeek = jsDay === 0 ? 7 : jsDay
    if (dayOfWeek > 5) return [] // weekend

    // Get dentists and their working hours for this day
    const whQuery = db
      .select({
        dentistId: workingHours.dentistId,
        startTime: workingHours.startTime,
        endTime: workingHours.endTime,
        dentistFirstName: dentists.firstName,
        dentistLastName: dentists.lastName,
      })
      .from(workingHours)
      .innerJoin(dentists, eq(workingHours.dentistId, dentists.id))
      .where(
        dentistId
          ? and(
              eq(workingHours.dayOfWeek, dayOfWeek),
              eq(workingHours.dentistId, dentistId),
            )
          : eq(workingHours.dayOfWeek, dayOfWeek),
      )
      .all()

    if (whQuery.length === 0) return []

    // Start and end of day for appointment lookup
    const startOfDay = new Date(date)
    startOfDay.setHours(0, 0, 0, 0)
    const endOfDay = new Date(date)
    endOfDay.setHours(23, 59, 59, 999)

    // Get all booked appointments for this date (fetch with endTime for overlap detection)
    const booked = db
      .select({
        dentistId: appointments.dentistId,
        startTime: appointments.startTime,
        endTime: appointments.endTime,
      })
      .from(appointments)
      .where(
        and(
          gte(appointments.startTime, startOfDay),
          lt(appointments.startTime, endOfDay),
          eq(appointments.status, 'SCHEDULED'),
        ),
      )
      .all()

    // Build per-dentist booked intervals for overlap checking
    const bookedByDentist = new Map<string, Array<{ start: number; end: number }>>()
    for (const a of booked) {
      if (!bookedByDentist.has(a.dentistId)) bookedByDentist.set(a.dentistId, [])
      bookedByDentist.get(a.dentistId)!.push({
        start: a.startTime.getTime(),
        end: a.endTime.getTime(),
      })
    }

    const slots: Slot[] = []
    const now = new Date()
    const durationMs = durationMinutes * 60 * 1000

    for (const wh of whQuery) {
      const [startHour, startMin] = wh.startTime.split(':').map(Number)
      const [endHour, endMin] = wh.endTime.split(':').map(Number)

      const slotStart = new Date(date)
      slotStart.setHours(startHour, startMin, 0, 0)

      const dayEnd = new Date(date)
      dayEnd.setHours(endHour, endMin, 0, 0)

      const dentistBooked = bookedByDentist.get(wh.dentistId) ?? []

      // Iterate grid in base SLOT_DURATION_MINUTES increments
      while (slotStart.getTime() + durationMs <= dayEnd.getTime()) {
        const slotEnd = new Date(slotStart.getTime() + durationMs)
        const startMs = slotStart.getTime()
        const endMs = slotEnd.getTime()

        // Check overlap: existing booking overlaps if its start < newEnd AND its end > newStart
        const hasOverlap = dentistBooked.some(
          (b) => b.start < endMs && b.end > startMs,
        )

        if (slotStart > now && !hasOverlap) {
          slots.push({
            startTime: new Date(slotStart),
            endTime: new Date(slotEnd),
            dentistId: wh.dentistId,
            dentistName: `${wh.dentistFirstName} ${wh.dentistLastName}`,
          })
        }

        slotStart.setMinutes(slotStart.getMinutes() + SLOT_DURATION_MINUTES)
      }
    }

    return slots.sort((a, b) => a.startTime.getTime() - b.startTime.getTime())
  }

  bookAppointment(
    patientId: string,
    dentistId: string,
    startTime: Date,
    durationMinutes: number = SLOT_DURATION_MINUTES,
    notes?: string,
  ): AppointmentRecord {
    const endTime = new Date(startTime.getTime() + durationMinutes * 60 * 1000)

    // Verify slot is still available — check for ANY overlapping appointment
    // (existing.startTime < newEnd AND existing.endTime > newStart)
    const conflict = db
      .select()
      .from(appointments)
      .where(
        and(
          eq(appointments.dentistId, dentistId),
          eq(appointments.status, 'SCHEDULED'),
          lt(appointments.startTime, endTime),
          gt(appointments.endTime, startTime),
        ),
      )
      .get()

    if (conflict) {
      throw new Error('Ten termin jest już zajęty.')
    }

    const dentist = db.select().from(dentists).where(eq(dentists.id, dentistId)).get()
    if (!dentist) {
      throw new Error('Nie znaleziono lekarza.')
    }

    const id = createId()
    db.insert(appointments)
      .values({
        id,
        patientId,
        dentistId,
        startTime,
        endTime,
        status: 'SCHEDULED',
        notes: notes ?? null,
        createdAt: new Date(),
      })
      .run()

    logger.info({ appointmentId: id, dentistId, startTime }, 'Appointment booked')

    return {
      id,
      patientId,
      dentistId,
      dentistName: `${dentist.firstName} ${dentist.lastName}`,
      startTime,
      endTime,
      status: 'SCHEDULED',
      notes: notes ?? null,
      createdAt: new Date(),
    }
  }

  cancelAppointment(appointmentId: string, patientPhone: string): AppointmentRecord {
    // Verify appointment belongs to this patient
    const appt = db
      .select({
        id: appointments.id,
        patientId: appointments.patientId,
        dentistId: appointments.dentistId,
        startTime: appointments.startTime,
        endTime: appointments.endTime,
        status: appointments.status,
        notes: appointments.notes,
        createdAt: appointments.createdAt,
        dentistFirstName: dentists.firstName,
        dentistLastName: dentists.lastName,
        patientPhone: patients.phone,
      })
      .from(appointments)
      .innerJoin(dentists, eq(appointments.dentistId, dentists.id))
      .innerJoin(patients, eq(appointments.patientId, patients.id))
      .where(eq(appointments.id, appointmentId))
      .get()

    if (!appt) {
      throw new Error('Nie znaleziono wizyty.')
    }

    if (appt.patientPhone !== patientPhone) {
      throw new Error('Ta wizyta nie należy do tego pacjenta.')
    }

    if (appt.status !== 'SCHEDULED') {
      throw new Error('Ta wizyta nie może być odwołana.')
    }

    db.update(appointments)
      .set({ status: 'CANCELLED' })
      .where(eq(appointments.id, appointmentId))
      .run()

    logger.info({ appointmentId }, 'Appointment cancelled')

    return {
      id: appt.id,
      patientId: appt.patientId,
      dentistId: appt.dentistId,
      dentistName: `${appt.dentistFirstName} ${appt.dentistLastName}`,
      startTime: appt.startTime,
      endTime: appt.endTime,
      status: 'CANCELLED',
      notes: appt.notes,
      createdAt: appt.createdAt,
    }
  }

  rescheduleAppointment(
    appointmentId: string,
    patientPhone: string,
    newDentistId: string,
    newStartTime: Date,
    durationMinutes: number,
    notes?: string,
  ): { cancelled: AppointmentRecord; booked: AppointmentRecord } {
    return db.transaction((tx) => {
      // Step 1: Verify ownership and status
      const appt = tx
        .select({
          id: appointments.id,
          patientId: appointments.patientId,
          dentistId: appointments.dentistId,
          startTime: appointments.startTime,
          endTime: appointments.endTime,
          status: appointments.status,
          notes: appointments.notes,
          createdAt: appointments.createdAt,
          dentistFirstName: dentists.firstName,
          dentistLastName: dentists.lastName,
          patientPhone: patients.phone,
        })
        .from(appointments)
        .innerJoin(dentists, eq(appointments.dentistId, dentists.id))
        .innerJoin(patients, eq(appointments.patientId, patients.id))
        .where(eq(appointments.id, appointmentId))
        .get()

      if (!appt) {
        throw new Error('Nie znaleziono wizyty.')
      }

      if (appt.patientPhone !== patientPhone) {
        throw new Error('Ta wizyta nie należy do tego pacjenta.')
      }

      if (appt.status !== 'SCHEDULED') {
        throw new Error('Ta wizyta nie może być przełożona.')
      }

      // Step 2: Cancel the old appointment first so it doesn't interfere with conflict detection
      tx.update(appointments)
        .set({ status: 'CANCELLED' })
        .where(eq(appointments.id, appointmentId))
        .run()

      // Step 3: Check for conflicts at the new slot
      // (old appointment is now CANCELLED so it won't appear as a conflict)
      const newEndTime = new Date(newStartTime.getTime() + durationMinutes * 60 * 1000)

      const conflict = tx
        .select()
        .from(appointments)
        .where(
          and(
            eq(appointments.dentistId, newDentistId),
            eq(appointments.status, 'SCHEDULED'),
            lt(appointments.startTime, newEndTime),
            gt(appointments.endTime, newStartTime),
          ),
        )
        .get()

      if (conflict) {
        // Transaction will roll back the cancellation above — old appointment restored
        throw new Error('Ten termin jest już zajęty.')
      }

      // Step 4: Look up the new dentist
      const newDentist = tx
        .select()
        .from(dentists)
        .where(eq(dentists.id, newDentistId))
        .get()

      if (!newDentist) {
        throw new Error('Nie znaleziono lekarza.')
      }

      // Step 5: Book the new appointment
      const newId = createId()

      tx.insert(appointments)
        .values({
          id: newId,
          patientId: appt.patientId,
          dentistId: newDentistId,
          startTime: newStartTime,
          endTime: newEndTime,
          status: 'SCHEDULED',
          notes: notes ?? null,
          createdAt: new Date(),
        })
        .run()

      logger.info(
        { oldAppointmentId: appointmentId, newAppointmentId: newId, newDentistId, newStartTime },
        'Appointment rescheduled',
      )

      const cancelled: AppointmentRecord = {
        id: appt.id,
        patientId: appt.patientId,
        dentistId: appt.dentistId,
        dentistName: `${appt.dentistFirstName} ${appt.dentistLastName}`,
        startTime: appt.startTime,
        endTime: appt.endTime,
        status: 'CANCELLED',
        notes: appt.notes,
        createdAt: appt.createdAt,
      }

      const booked: AppointmentRecord = {
        id: newId,
        patientId: appt.patientId,
        dentistId: newDentistId,
        dentistName: `${newDentist.firstName} ${newDentist.lastName}`,
        startTime: newStartTime,
        endTime: newEndTime,
        status: 'SCHEDULED',
        notes: notes ?? null,
        createdAt: new Date(),
      }

      return { cancelled, booked }
    })
  }

  getPatientAppointments(phone: string): AppointmentRecord[] {
    const patient = this.findPatientByPhone(phone)
    if (!patient) return []

    const now = new Date()

    return db
      .select({
        id: appointments.id,
        patientId: appointments.patientId,
        dentistId: appointments.dentistId,
        dentistFirstName: dentists.firstName,
        dentistLastName: dentists.lastName,
        startTime: appointments.startTime,
        endTime: appointments.endTime,
        status: appointments.status,
        notes: appointments.notes,
        createdAt: appointments.createdAt,
      })
      .from(appointments)
      .innerJoin(dentists, eq(appointments.dentistId, dentists.id))
      .where(
        and(
          eq(appointments.patientId, patient.id),
          eq(appointments.status, 'SCHEDULED'),
          gte(appointments.startTime, now),
        ),
      )
      .orderBy(asc(appointments.startTime))
      .all()
      .map((row) => ({
        id: row.id,
        patientId: row.patientId,
        dentistId: row.dentistId,
        dentistName: `${row.dentistFirstName} ${row.dentistLastName}`,
        startTime: row.startTime,
        endTime: row.endTime,
        status: row.status,
        notes: row.notes,
        createdAt: row.createdAt,
      }))
  }

  getPatientHistoricalAppointments(phone: string, limit: number): AppointmentRecord[] {
    const patient = this.findPatientByPhone(phone)
    if (!patient) return []

    const now = new Date()

    return db
      .select({
        id: appointments.id,
        patientId: appointments.patientId,
        dentistId: appointments.dentistId,
        dentistFirstName: dentists.firstName,
        dentistLastName: dentists.lastName,
        startTime: appointments.startTime,
        endTime: appointments.endTime,
        status: appointments.status,
        notes: appointments.notes,
        createdAt: appointments.createdAt,
      })
      .from(appointments)
      .innerJoin(dentists, eq(appointments.dentistId, dentists.id))
      .where(
        and(
          eq(appointments.patientId, patient.id),
          lt(appointments.startTime, now),
          or(
            eq(appointments.status, 'COMPLETED'),
            eq(appointments.status, 'CANCELLED'),
          ),
        ),
      )
      .orderBy(desc(appointments.startTime))
      .limit(limit)
      .all()
      .map((row) => ({
        id: row.id,
        patientId: row.patientId,
        dentistId: row.dentistId,
        dentistName: `${row.dentistFirstName} ${row.dentistLastName}`,
        startTime: row.startTime,
        endTime: row.endTime,
        status: row.status,
        notes: row.notes,
        createdAt: row.createdAt,
      }))
  }
}
