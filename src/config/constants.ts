export const SLOT_DURATION_MINUTES = 30

export const WORKING_HOURS = {
  start: '09:00',
  end: '17:00',
} as const

export const WORKING_DAYS = {
  MONDAY: 1,
  TUESDAY: 2,
  WEDNESDAY: 3,
  THURSDAY: 4,
  FRIDAY: 5,
} as const

export const APPOINTMENT_STATUSES = {
  SCHEDULED: 'SCHEDULED',
  CANCELLED: 'CANCELLED',
  COMPLETED: 'COMPLETED',
} as const
