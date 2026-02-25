import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core'

export const patients = sqliteTable('patients', {
  id: text('id').primaryKey(),
  firstName: text('first_name'),
  lastName: text('last_name'),
  phone: text('phone').notNull().unique(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
})

export const dentists = sqliteTable('dentists', {
  id: text('id').primaryKey(),
  firstName: text('first_name').notNull(),
  lastName: text('last_name').notNull(),
  specialization: text('specialization'),
})

export const workingHours = sqliteTable('working_hours', {
  id: text('id').primaryKey(),
  dentistId: text('dentist_id')
    .notNull()
    .references(() => dentists.id),
  dayOfWeek: integer('day_of_week').notNull(),
  startTime: text('start_time').notNull(),
  endTime: text('end_time').notNull(),
})

export const appointments = sqliteTable('appointments', {
  id: text('id').primaryKey(),
  patientId: text('patient_id')
    .notNull()
    .references(() => patients.id),
  dentistId: text('dentist_id')
    .notNull()
    .references(() => dentists.id),
  startTime: integer('start_time', { mode: 'timestamp' }).notNull(),
  endTime: integer('end_time', { mode: 'timestamp' }).notNull(),
  status: text('status', { enum: ['SCHEDULED', 'CANCELLED', 'COMPLETED'] })
    .notNull()
    .default('SCHEDULED'),
  notes: text('notes'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
})

export const callLogs = sqliteTable('call_logs', {
  id: text('id').primaryKey(),
  callSid: text('call_sid').notNull().unique(),
  callerPhone: text('caller_phone'),
  startedAt: integer('started_at', { mode: 'timestamp' }).notNull(),
  endedAt: integer('ended_at', { mode: 'timestamp' }),
  durationSeconds: integer('duration_seconds'),
  transcriptSummary: text('transcript_summary'),
  bargeInCount: integer('barge_in_count').notNull().default(0),
})
