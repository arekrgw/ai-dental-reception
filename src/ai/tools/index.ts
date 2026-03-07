import { tool } from "ai";
import { z } from "zod";
import type { AppointmentRepository } from "../../appointments/appointment.repository";
import type { ConversationSession } from "../session.manager";
import { logger } from "../../utils/logger";

export function buildTools(
  repo: AppointmentRepository,
  callerPhone: string,
  session: ConversationSession,
) {
  return {
    // identifyPatient: tool({
    //   description: 'Look up patient record by phone number',
    //   inputSchema: z.object({
    //     phone: z.string().describe('Patient phone number'),
    //   }),
    //   execute: async ({ phone }) => {
    //     const patient = repo.findPatientByPhone(phone)
    //     if (!patient) {
    //       return { found: false, message: 'Pacjent nie znaleziony w systemie' }
    //     }
    //     const name = [patient.firstName, patient.lastName]
    //       .filter(Boolean)
    //       .join(' ')
    //     return {
    //       found: true,
    //       name: name || 'Brak imienia w systemie',
    //       phone: patient.phone,
    //     }
    //   },
    // }),

    listDentists: tool({
      description: "List all dentists in the clinic with their specializations",
      inputSchema: z.object({}),
      execute: async () => {
        const list = repo.listDentists();
        return {
          dentists: list.map((d) => ({
            id: d.id,
            name: `${d.firstName} ${d.lastName}`,
            specialization: d.specialization ?? "stomatolog",
          })),
        };
      },
    }),

    checkAvailableSlots: tool({
      description:
        "Find available appointment slots. Always pass durationMinutes based on the visit type determined from the conversation.",
      inputSchema: z.object({
        date: z
          .string()
          .optional()
          .describe(
            "Date in YYYY-MM-DD format. Defaults to today if not specified.",
          ),
        dentistId: z
          .string()
          .optional()
          .describe("Filter by specific dentist ID"),
        preferredTime: z
          .enum(["morning", "afternoon", "any"])
          .optional()
          .describe(
            "morning = 09:00-12:00, afternoon = 12:00-17:00, any = all slots",
          ),
        durationMinutes: z
          .union([z.literal(30), z.literal(60), z.literal(90)])
          .describe(
            "Visit duration in minutes: 30 for first visit/review/consultation, 60 for standard treatment/hygiene, 90 for extended treatment. Must be determined from conversation before calling this tool.",
          ),
      }),
      execute: async ({ date, dentistId, preferredTime, durationMinutes }) => {
        const targetDate = date ? new Date(date) : new Date();
        let slots = repo.getAvailableSlots(targetDate, dentistId, durationMinutes);

        if (preferredTime === "morning") {
          slots = slots.filter((s) => s.startTime.getHours() < 12);
        } else if (preferredTime === "afternoon") {
          slots = slots.filter((s) => s.startTime.getHours() >= 12);
        }

        if (slots.length === 0) {
          return {
            available: false,
            message: "Brak dostępnych terminów w wybranym dniu.",
          };
        }

        return {
          available: true,
          count: slots.length,
          durationMinutes,
          slots: slots.map((s) => ({
            startTime: s.startTime.toISOString(),
            endTime: s.endTime.toISOString(),
            dentistId: s.dentistId,
            dentistName: s.dentistName,
          })),
        };
      },
    }),

    bookAppointment: tool({
      description:
        "Book a new appointment for a patient. Always confirm with the patient before calling this tool. Use the same durationMinutes that was used in checkAvailableSlots.",
      inputSchema: z.object({
        patientFirstName: z.string().describe("Patient first name"),
        patientLastName: z.string().optional().describe("Patient last name"),
        slotStart: z
          .string()
          .describe("ISO 8601 datetime of the appointment start"),
        dentistId: z.string().describe("ID of the dentist"),
        durationMinutes: z
          .union([z.literal(30), z.literal(60), z.literal(90)])
          .describe(
            "Visit duration in minutes. Must match the durationMinutes used in checkAvailableSlots for the selected slot.",
          ),
        notes: z.string().optional().describe("Optional notes about the visit"),
      }),
      execute: async ({
        patientFirstName,
        patientLastName,
        slotStart,
        dentistId,
        durationMinutes,
        notes,
      }) => {
        try {
          // callerPhone comes from the server-side session closure — AI cannot override it
          const patient = repo.findOrCreatePatient(
            callerPhone,
            patientFirstName,
            patientLastName,
          );

          const startTime = new Date(slotStart);
          const appointment = repo.bookAppointment(
            patient.id,
            dentistId,
            startTime,
            durationMinutes,
            notes,
          );

          return {
            success: true,
            appointmentId: appointment.id,
            dentistName: appointment.dentistName,
            startTime: appointment.startTime.toISOString(),
            endTime: appointment.endTime.toISOString(),
            durationMinutes,
          };
        } catch (error: any) {
          logger.error({ error }, "Failed to book appointment");
          return { success: false, error: error.message };
        }
      },
    }),

    cancelAppointment: tool({
      description:
        "Cancel an existing appointment. Always confirm with the patient before calling this tool.",
      inputSchema: z.object({
        appointmentId: z.string().describe("ID of the appointment to cancel"),
      }),
      execute: async ({ appointmentId }) => {
        try {
          const cancelled = repo.cancelAppointment(appointmentId, callerPhone);
          return {
            success: true,
            dentistName: cancelled.dentistName,
            startTime: cancelled.startTime.toISOString(),
          };
        } catch (error: any) {
          logger.error({ error }, "Failed to cancel appointment");
          return { success: false, error: error.message };
        }
      },
    }),

    hangUp: tool({
      description:
        "End the phone call. Call this tool when the patient has said goodbye or clearly indicated " +
        "the conversation is finished. " +
        "Do NOT call this after a booking or cancellation unless the patient explicitly says goodbye. " +
        "IMPORTANT: your spoken response MUST be a warm, natural farewell (e.g. 'Do widzenia! Miłego dnia!') — " +
        "never say technical phrases like 'połączenie zakończone' or 'rozłączam'.",
      inputSchema: z.object({}),
      execute: async () => {
        session.shouldHangUp = true;
        logger.info(
          { callSid: session.callSid },
          "AI requested hang-up — will terminate call after farewell TTS completes",
        );
        // Return an internal system note only — the AI must generate the spoken farewell itself.
        return { scheduled: true };
      },
    }),

    getMyAppointments: tool({
      description:
        "List the caller's upcoming scheduled appointments with their IDs. " +
        "Use this to retrieve appointment IDs when the patient wants to cancel or reschedule " +
        "and the ID is not already available from the system prompt context.",
      inputSchema: z.object({}),
      execute: async () => {
        const appts = repo.getPatientAppointments(callerPhone);

        if (appts.length === 0) {
          return { found: false, message: "Brak zaplanowanych wizyt" };
        }

        return {
          found: true,
          count: appts.length,
          appointments: appts.map((a) => ({
            id: a.id,
            dentistName: a.dentistName,
            startTime: a.startTime.toISOString(),
            endTime: a.endTime.toISOString(),
            notes: a.notes,
          })),
        };
      },
    }),

    rescheduleAppointment: tool({
      description:
        "Atomically cancel an existing appointment and book a new one in a single operation. " +
        "Prefer this over separate cancelAppointment + bookAppointment calls — if the new slot " +
        "is already taken the old appointment is automatically restored, so the patient is never " +
        "left without an appointment. Always confirm the new date/time with the patient before calling this tool.",
      inputSchema: z.object({
        appointmentId: z
          .string()
          .describe("ID of the existing appointment to reschedule"),
        newSlotStart: z
          .string()
          .describe("ISO 8601 datetime of the new appointment start"),
        newDentistId: z
          .string()
          .describe("ID of the dentist for the new appointment"),
        durationMinutes: z
          .union([z.literal(30), z.literal(60), z.literal(90)])
          .describe(
            "Visit duration in minutes. Must match the durationMinutes used in checkAvailableSlots for the selected slot.",
          ),
        notes: z.string().optional().describe("Optional notes about the visit"),
      }),
      execute: async ({
        appointmentId,
        newSlotStart,
        newDentistId,
        durationMinutes,
        notes,
      }) => {
        try {
          const result = repo.rescheduleAppointment(
            appointmentId,
            callerPhone,
            newDentistId,
            new Date(newSlotStart),
            durationMinutes,
            notes,
          );

          return {
            success: true,
            cancelled: {
              dentistName: result.cancelled.dentistName,
              startTime: result.cancelled.startTime.toISOString(),
            },
            booked: {
              appointmentId: result.booked.id,
              dentistName: result.booked.dentistName,
              startTime: result.booked.startTime.toISOString(),
              endTime: result.booked.endTime.toISOString(),
              durationMinutes,
            },
          };
        } catch (error: any) {
          logger.error({ error }, "Failed to reschedule appointment");
          return { success: false, error: error.message };
        }
      },
    }),
  };
}
