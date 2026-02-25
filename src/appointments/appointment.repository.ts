import { eq, and, gte, lt, asc } from 'drizzle-orm'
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
  ): Slot[] {
    // Get day of week: JS Sunday=0, we use Monday=1...Friday=5
    const jsDay = date.getDay()
    // Convert: JS 0=Sun,1=Mon...6=Sat -> our 1=Mon...5=Fri
    const dayOfWeek = jsDay === 0 ? 7 : jsDay
    if (dayOfWeek > 5) return [] // weekend

    // Get dentists and their working hours for this day
    let whQuery = db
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

    // Get all booked appointments for this date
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

    const bookedSet = new Set(
      booked.map((a) => `${a.dentistId}-${a.startTime.getTime()}`),
    )

    const slots: Slot[] = []
    const now = new Date()

    for (const wh of whQuery) {
      const [startHour, startMin] = wh.startTime.split(':').map(Number)
      const [endHour, endMin] = wh.endTime.split(':').map(Number)

      const slotStart = new Date(date)
      slotStart.setHours(startHour, startMin, 0, 0)

      const dayEnd = new Date(date)
      dayEnd.setHours(endHour, endMin, 0, 0)

      while (slotStart.getTime() + SLOT_DURATION_MINUTES * 60 * 1000 <= dayEnd.getTime()) {
        const slotEnd = new Date(slotStart.getTime() + SLOT_DURATION_MINUTES * 60 * 1000)
        const key = `${wh.dentistId}-${slotStart.getTime()}`

        // Skip past slots and booked slots
        if (slotStart > now && !bookedSet.has(key)) {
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
    notes?: string,
  ): AppointmentRecord {
    const endTime = new Date(startTime.getTime() + SLOT_DURATION_MINUTES * 60 * 1000)

    // Verify slot is still available
    const conflict = db
      .select()
      .from(appointments)
      .where(
        and(
          eq(appointments.dentistId, dentistId),
          eq(appointments.startTime, startTime),
          eq(appointments.status, 'SCHEDULED'),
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
}
