import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";
import type WebSocket from "ws";
import { env } from "../config/env";
import { logger } from "../utils/logger";
import { buildTwilioMediaMessage } from "../telephony/audio.utils";
import type { ITTSService } from "./tts.interface";

export class ElevenLabsTTSService implements ITTSService {
  private readonly client = new ElevenLabsClient({
    apiKey: env.ELEVENLABS_API_KEY,
  });

  async streamToTwilio(
    text: string,
    ws: WebSocket,
    streamSid: string,
    signal: AbortSignal,
  ): Promise<void> {
    logger.info("TTS synthesis starting");
    const ttsStart = Date.now();

    const audioStream = await this.client.textToSpeech.stream(
      env.ELEVENLABS_VOICE_ID,
      {
        text,
        outputFormat: "ulaw_8000",
        modelId: "eleven_flash_v2_5",
        // modelId: 'eleven_turbo_v2_5',
        voiceSettings: {
          speed: 1.2,
        },
      },
      {
        abortSignal: signal,
      },
    );

    const firstChunkTime = Date.now();

    const reader = audioStream.getReader();
    let chunkCount = 0;
    let totalBytes = 0;

    try {
      while (true) {
        if (signal.aborted) {
          logger.info(
            { chunkCount, totalBytes },
            "TTS aborted before read (barge-in)",
          );
          break;
        }

        const { done, value } = await reader.read();
        if (done) break;

        if (signal.aborted) {
          logger.info(
            { chunkCount, totalBytes },
            "TTS aborted after read (barge-in)",
          );
          break;
        }

        chunkCount++;
        totalBytes += value.length;
        const payload = Buffer.from(value).toString("base64");
        const message = buildTwilioMediaMessage(streamSid, payload);

        if (ws.readyState === ws.OPEN) {
          ws.send(message);
        } else {
          logger.warn(
            { chunkCount },
            "WebSocket not open, stopping TTS stream",
          );
          break;
        }
      }
    } catch (error: any) {
      if (signal.aborted || error?.name === "AbortError") {
        logger.info(
          { chunkCount, totalBytes },
          "TTS stream aborted (barge-in)",
        );
        return;
      }
      logger.error({ error, chunkCount, totalBytes }, "TTS streaming error");
      throw error;
    } finally {
      reader.releaseLock();
    }

    const totalMs = Date.now() - ttsStart;
    logger.info({ chunkCount, totalBytes, totalMs }, "TTS synthesis completed");
  }
}
