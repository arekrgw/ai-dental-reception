export interface ISTTService {
  createStream(callbacks: {
    onSpeechStarted: () => void
    onInterimTranscript: (text: string) => void
    onFinalTranscript: (text: string) => void
    onError: (err: Error) => void
  }): ISTTStream
}

export interface ISTTStream {
  sendAudio(chunk: Buffer): void
  /** Send a keepAlive ping to prevent the connection from timing out during silence */
  keepAlive(): void
  close(): void
}
