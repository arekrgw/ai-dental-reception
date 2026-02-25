export interface ISTTService {
  createStream(callbacks: {
    onSpeechStarted: () => void
    onFinalTranscript: (text: string) => void
    onError: (err: Error) => void
  }): ISTTStream
}

export interface ISTTStream {
  sendAudio(chunk: Buffer): void
  close(): void
}
