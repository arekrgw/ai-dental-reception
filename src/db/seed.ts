import '../config/env'
import { db } from './client'
import { patients, dentists, workingHours, appointments } from './schema'
import { createId } from '@paralleldrive/cuid2'
import { logger } from '../utils/logger'

function seed() {
  logger.info('Seeding database...')

  // 1. Create dentists
  const dentist1Id = createId()
  const dentist2Id = createId()

  db.insert(dentists)
    .values([
      {
        id: dentist1Id,
        firstName: 'Anna',
        lastName: 'Kowalska',
        specialization: 'stomatolog ogólny',
      },
      {
        id: dentist2Id,
        firstName: 'Piotr',
        lastName: 'Nowak',
        specialization: 'ortodonta',
      },
    ])
    .run()

  logger.info('Created 2 dentists')

  // 2. Create working hours (Monday-Friday, 09:00-17:00) for both dentists
  const workingHoursData = []
  for (const dentistId of [dentist1Id, dentist2Id]) {
    for (let day = 1; day <= 5; day++) {
      workingHoursData.push({
        id: createId(),
        dentistId,
        dayOfWeek: day,
        startTime: '09:00',
        endTime: '17:00',
      })
    }
  }

  db.insert(workingHours).values(workingHoursData).run()
  logger.info('Created working hours for both dentists (Mon-Fri 09:00-17:00)')

  // 3. Create test patient
  const patientId = createId()
  db.insert(patients)
    .values({
      id: patientId,
      firstName: 'Jan',
      lastName: 'Testowy',
      phone: '+48123456789',
      createdAt: new Date(),
    })
    .run()

  logger.info('Created test patient: Jan Testowy (+48123456789)')

  // 4. Create 3 future appointments in next 7 days
  const now = new Date()
  const appointmentsData = []

  for (let i = 1; i <= 3; i++) {
    const appointmentDate = new Date(now)
    appointmentDate.setDate(now.getDate() + i)
    appointmentDate.setHours(9 + i, 0, 0, 0)

    // Skip weekends
    const dayOfWeek = appointmentDate.getDay()
    if (dayOfWeek === 0) appointmentDate.setDate(appointmentDate.getDate() + 1)
    if (dayOfWeek === 6) appointmentDate.setDate(appointmentDate.getDate() + 2)

    const startTime = new Date(appointmentDate)
    const endTime = new Date(appointmentDate)
    endTime.setMinutes(endTime.getMinutes() + 30)

    appointmentsData.push({
      id: createId(),
      patientId,
      dentistId: i <= 2 ? dentist1Id : dentist2Id,
      startTime,
      endTime,
      status: 'SCHEDULED' as const,
      notes: `Wizyta testowa ${i}`,
      createdAt: new Date(),
    })
  }

  db.insert(appointments).values(appointmentsData).run()
  logger.info(`Created ${appointmentsData.length} future appointments`)

  logger.info('Seed completed successfully!')
}

seed()
