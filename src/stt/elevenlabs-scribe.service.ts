import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";
import {
  AudioFormat,
  CommitStrategy,
} from "@elevenlabs/elevenlabs-js/wrapper/realtime/scribe";
import {
  RealtimeEvents,
  type RealtimeConnection,
} from "@elevenlabs/elevenlabs-js/wrapper/realtime/connection";
import { env } from "../config/env";
import { logger } from "../utils/logger";
import type { ISTTService, ISTTStream } from "./stt.interface";

export class ElevenLabsScribeSTTService implements ISTTService {
  private readonly client = new ElevenLabsClient({
    apiKey: env.ELEVENLABS_API_KEY,
  });

  createStream(callbacks: {
    onSpeechStarted: () => void;
    onInterimTranscript: (text: string) => void;
    onFinalTranscript: (text: string) => void;
    onError: (err: Error) => void;
  }): ISTTStream {
    let connection: RealtimeConnection | null = null;
    let isOpen = false;
    let hasSpeechStarted = false;

    // Connect asynchronously — audio sent before connection opens is silently dropped
    this.client.speechToText.realtime
      .connect({
        modelId: "scribe_v2_realtime",
        audioFormat: AudioFormat.ULAW_8000,
        sampleRate: 8000,
        commitStrategy: CommitStrategy.VAD,
        languageCode: "pl",
      })
      .then((conn) => {
        connection = conn;

        conn.on(RealtimeEvents.OPEN, () => {
          isOpen = true;
          logger.info("ElevenLabs Scribe STT connection opened");
        });

        conn.on(RealtimeEvents.PARTIAL_TRANSCRIPT, (data) => {
          logger.debug({ text: data.text }, "ElevenLabs partial transcript");
          if (data.text && data.text.trim().length > 0) {
            if (!hasSpeechStarted) {
              hasSpeechStarted = true;
              callbacks.onSpeechStarted();
            }
            callbacks.onInterimTranscript(data.text);
          }
        });

        conn.on(RealtimeEvents.COMMITTED_TRANSCRIPT, (data) => {
          const text = data.text?.trim();
          if (text) {
            logger.info(
              { transcript: text },
              "ElevenLabs Scribe final transcript",
            );
            callbacks.onFinalTranscript(text);
          } else {
            logger.debug(
              "ElevenLabs committed empty transcript (VAD without speech)",
            );
          }
          hasSpeechStarted = false;
        });

        conn.on(RealtimeEvents.ERROR, (error) => {
          const err =
            error instanceof Error
              ? error
              : new Error(
                  "message_type" in error ? error.error : String(error),
                );
          logger.error({ error }, "ElevenLabs Scribe STT error");
          callbacks.onError(err);
        });

        conn.on(RealtimeEvents.CLOSE, () => {
          isOpen = false;
          logger.info("ElevenLabs Scribe STT connection closed");
        });
      })
      .catch((err) => {
        logger.error({ err }, "Failed to connect ElevenLabs Scribe STT");
        callbacks.onError(err instanceof Error ? err : new Error(String(err)));
      });

    return {
      sendAudio(chunk: Buffer): void {
        if (!connection || !isOpen) return;
        const audioBase64 = chunk.toString("base64");
        connection.send({ audioBase64 });
      },

      keepAlive(): void {
        // VAD strategy handles commits automatically; no keepAlive needed
      },

      close(): void {
        if (connection) {
          connection.close();
          connection = null;
          isOpen = false;
        }
      },
    };
  }
}
