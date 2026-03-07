import { generateText, stepCountIs } from "ai";
import type { ModelMessage } from "ai";
import { createLLMModel } from "./llm-factory";
import { buildSystemPrompt } from "./prompts/system.prompt";
import { buildTools } from "./tools";
import type { ConversationSession } from "./session.manager";
import type { AppointmentRepository } from "../appointments/appointment.repository";
import { logger } from "../utils/logger";

export interface IAIAgent {
  processTranscript(
    session: ConversationSession,
    transcript: string,
  ): Promise<string>;
  buildWelcomeMessage(callerPhone: string): string;
}

export class DentalAIAgent implements IAIAgent {
  private readonly model = createLLMModel();

  constructor(private readonly repo: AppointmentRepository) {}

  buildWelcomeMessage(callerPhone: string): string {
    const patient = this.repo.findPatientByPhone(callerPhone);
    if (patient?.firstName) {
      return `Dzień dobry ${patient.firstName}, tu klinika Uśmiech, w czym mogę pomóc?`;
    }
    return `Dzień dobry, tu klinika Uśmiech, w czym mogę pomóc?`;
  }

  async processTranscript(
    session: ConversationSession,
    transcript: string,
  ): Promise<string> {
    logger.info(
      {
        callSid: session.callSid,
        transcript,
        historyLength: session.messageHistory.length,
      },
      "AI processing transcript",
    );
    const aiStart = Date.now();

    // Add user message to history
    session.messageHistory.push({
      role: "user",
      content: transcript,
    });

    try {
      // Fetch up-to-date patient context from DB (keyed by server-controlled callerPhone)
      const patient = this.repo.findPatientByPhone(session.callerPhone);
      const futureAppts = this.repo.getPatientAppointments(session.callerPhone);
      const historyAppts = this.repo.getPatientHistoricalAppointments(
        session.callerPhone,
        5,
      );

      const tools = buildTools(this.repo, session.callerPhone, session);

      const result = await generateText({
        model: this.model,
        system: buildSystemPrompt(patient ?? null, futureAppts, historyAppts),
        messages: session.messageHistory as ModelMessage[],
        tools,
        stopWhen: stepCountIs(5),
      });

      // Append assistant response messages to history for context continuity
      session.messageHistory.push(
        ...(result.response.messages as ModelMessage[]),
      );

      // Log tool calls made during this turn
      const toolCalls = result.steps.flatMap((step) =>
        (step.toolCalls || []).map((tc) => tc.toolName),
      );

      const aiMs = Date.now() - aiStart;
      logger.info(
        {
          callSid: session.callSid,
          steps: result.steps.length,
          toolCalls,
          responseLength: result.text.length,
          responseText: result.text,
          durationMs: aiMs,
        },
        "AI response generated",
      );

      return result.text;
    } catch (error) {
      const aiMs = Date.now() - aiStart;
      logger.error(
        { error, callSid: session.callSid, durationMs: aiMs },
        "AI agent error",
      );

      // Remove the user message we added if generation fails
      session.messageHistory.pop();

      return "Przepraszam, wystąpił problem techniczny. Proszę spróbować ponownie lub zadzwonić bezpośrednio do kliniki.";
    }
  }
}
