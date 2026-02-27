import {
  createClient,
  LiveTranscriptionEvents,
} from "@deepgram/sdk";
import { env } from "../config/env";
import { logger } from "../utils/logger";
import type { ISTTService, ISTTStream } from "./stt.interface";

export class DeepgramSTTService implements ISTTService {
  private readonly client = createClient(env.DEEPGRAM_API_KEY);

  createStream(callbacks: {
    onSpeechStarted: () => void;
    onInterimTranscript: (text: string) => void;
    onFinalTranscript: (text: string) => void;
    onError: (err: Error) => void;
  }): ISTTStream {
    const connection = this.client.listen.live({
      model: "nova-3",
      language: "pl",
      encoding: "mulaw",
      sample_rate: 8000,
      channels: 1,
      punctuate: true,
      interim_results: true,
      utterance_end_ms: 1500,
      vad_events: true,
      endpointing: 600,
    });

    let lastTranscript = "";
    let audioChunkCount = 0;

    connection.on(LiveTranscriptionEvents.Open, () => {
      logger.info("Deepgram STT connection opened");
    });

    connection.on(LiveTranscriptionEvents.Transcript, (data: any) => {
      const transcript = data.channel?.alternatives?.[0]?.transcript;
      const confidence = data.channel?.alternatives?.[0]?.confidence;
      if (!transcript) return;

      if (data.is_final) {
        lastTranscript = transcript;
        logger.info(
          { transcript, confidence, audioChunksProcessed: audioChunkCount },
          "Deepgram final transcript",
        );
        audioChunkCount = 0;
        callbacks.onFinalTranscript(transcript);
      } else {
        callbacks.onInterimTranscript(transcript);
      }
    });

    connection.on(LiveTranscriptionEvents.SpeechStarted, () => {
      logger.info("Deepgram VAD: speech started");
      callbacks.onSpeechStarted();
    });

    connection.on(LiveTranscriptionEvents.UtteranceEnd, () => {
      logger.info(
        { lastTranscript },
        "Deepgram utterance end (silence detected)",
      );
    });

    connection.on(LiveTranscriptionEvents.Error, (error: any) => {
      logger.error({ error }, "Deepgram STT error");
      callbacks.onError(
        error instanceof Error ? error : new Error(String(error)),
      );
    });

    connection.on(LiveTranscriptionEvents.Close, () => {
      logger.info("Deepgram STT connection closed");
    });

    return {
      sendAudio(chunk: Buffer): void {
        if (connection.getReadyState() === 1) {
          audioChunkCount++;
          connection.send(new Uint8Array(chunk).buffer);
        }
      },
      keepAlive(): void {
        if (connection.getReadyState() === 1) {
          connection.keepAlive();
        }
      },
      close(): void {
        connection.requestClose();
      },
    };
  }
}
