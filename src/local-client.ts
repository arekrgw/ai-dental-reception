import 'dotenv/config'
import WebSocket from 'ws'
import { spawn, type ChildProcess, execSync } from 'child_process'
import Speaker from 'speaker'
import { mulaw } from 'alawmulaw'

// --- Configuration ---
const SERVER_URL = process.env.LOCAL_SERVER_URL || 'ws://localhost:3000/local/stream'
const CALLER_PHONE = process.env.LOCAL_CALLER_PHONE || '+48000000000'
const FRAME_SIZE = 160 // Twilio sends 20ms chunks (8000Hz * 0.02s)

// Which AVFoundation audio input device to capture from.
// Run `ffmpeg -f avfoundation -list_devices true -i ""` to list all devices.
// Use the numeric index OR the exact device name shown in the list.
// Example: MIC_DEVICE="Built-in Microphone"  or  MIC_DEVICE=1
const MIC_DEVICE = process.env.MIC_DEVICE ?? '0'

// Output sample rate for the speaker.
// 48000 Hz keeps Bluetooth headphones in A2DP (high-quality stereo) mode.
// At 8000 Hz CoreAudio may trigger an HSP/HFP profile switch which causes
// gibberish/crackling at the start of each audio chunk.
const SPEAKER_SAMPLE_RATE = 48000
const UPSAMPLE_FACTOR = SPEAKER_SAMPLE_RATE / 8000 // 6 — integer, no rounding needed

// 20 ms of silence at the speaker sample rate: 48000 * 0.02s * 2ch * 2 bytes
const SILENCE_BUFFER_SIZE = SPEAKER_SAMPLE_RATE * 0.02 * 2 * 2 // 3840 bytes

// IDs
const createId = () => Math.random().toString(36).substring(2, 15)
const callSid = `local-${createId()}`
const streamSid = `local-stream-${createId()}`

// Global State
let ws: WebSocket
let recProcess: ChildProcess | null = null
let shuttingDown = false

/**
 * AUDIO PLAYER
 * Uses a manual write loop to ensure continuous playback.
 * If the queue is empty, it writes silence to keep the hardware open.
 *
 * Supports the Twilio mark protocol: after all audio plays, echoes the
 * pending mark back to the server so the server can transition to LISTENING.
 */
class AudioPlayer {
  private speaker: Speaker | null = null
  private audioQueue: Buffer[] = []
  private isPlaying = false

  // Silence buffer for the configured speaker rate (20 ms of stereo 16-bit silence)
  private silenceBuffer = Buffer.alloc(SILENCE_BUFFER_SIZE, 0)

  // Mark protocol support
  private pendingMark: string | null = null
  private queueHadContent: boolean = false
  private onSendMark: ((name: string) => void) | null = null

  constructor() {
    this.initSpeaker()
  }

  /** Register callback that sends a mark name back to the server. */
  public setMarkSender(fn: (name: string) => void) {
    this.onSendMark = fn
  }

  /**
   * Store a mark received from the server. When the audio queue drains
   * after real content was played, this mark is echoed back.
   * If the queue is already empty (edge case), sends immediately.
   */
  public setPendingMark(name: string) {
    this.pendingMark = name
    if (!this.queueHadContent && this.audioQueue.length === 0) {
      // Queue was already empty — send immediately (e.g. mark arrived after barge-in cleared queue)
      this.flushMark()
    }
  }

  private flushMark() {
    if (this.pendingMark && this.onSendMark) {
      this.onSendMark(this.pendingMark)
      this.pendingMark = null
    }
  }

  private initSpeaker() {
    if (this.speaker) return

    // Use the native Bluetooth A2DP sample rate (48000 Hz) to avoid CoreAudio
    // triggering an HSP/HFP profile switch, which causes gibberish on headphones.
    this.speaker = new Speaker({
      channels: 2,
      bitDepth: 16,
      sampleRate: SPEAKER_SAMPLE_RATE,
    })

    this.speaker.on('close', () => {
      console.log('[speaker] closed')
      this.speaker = null
      this.isPlaying = false
    })

    this.speaker.on('error', (e) => {
      console.error('[speaker] error:', e.message)
      this.speaker = null
      this.isPlaying = false
      // Try to recover after a second
      setTimeout(() => this.initSpeaker(), 1000)
    })

    // Start the loop immediately so the speaker is "warm"
    this.playLoop()
  }

  public addMulawChunk(mulawChunk: Buffer) {
    // 1. Decode µ-law -> 16-bit PCM (8000 Hz mono)
    const pcmSamples = mulaw.decode(mulawChunk)

    // 2. Upsample 8000 Hz -> SPEAKER_SAMPLE_RATE (e.g. 48000 Hz, factor 6)
    //    using linear interpolation, and duplicate mono -> stereo (L + R).
    //    Output size: nSamples * UPSAMPLE_FACTOR * 2 channels * 2 bytes/sample
    const pcmBuffer = Buffer.alloc(pcmSamples.length * UPSAMPLE_FACTOR * 4)
    let offset = 0

    for (let i = 0; i < pcmSamples.length; i++) {
      const curr = pcmSamples[i]
      const next = i + 1 < pcmSamples.length ? pcmSamples[i + 1] : curr

      for (let j = 0; j < UPSAMPLE_FACTOR; j++) {
        const sample = Math.round(curr + (next - curr) * (j / UPSAMPLE_FACTOR))
        pcmBuffer.writeInt16LE(sample, offset)      // Left
        pcmBuffer.writeInt16LE(sample, offset + 2)  // Right
        offset += 4
      }
    }

    // 3. Add to queue
    this.audioQueue.push(pcmBuffer)

    // 4. Ensure loop is running
    if (!this.isPlaying) {
      this.playLoop()
    }
  }

  public clearBuffer() {
    this.audioQueue = []
    this.queueHadContent = false
    // Barge-in cleared the queue — flush the pending mark immediately so the
    // server doesn't wait for a drain that won't naturally happen.
    this.flushMark()
    // We don't stop the loop; the next loop tick will just play silence.
    // This makes the interruption instant and click-free.
  }

  /**
   * The Heartbeat: Writes audio to hardware.
   * When write finishes, it calls itself again.
   */
  private playLoop() {
    if (!this.speaker) {
        this.initSpeaker()
        return
    }

    this.isPlaying = true

    // 1. Decide what to play
    let chunkToPlay: Buffer

    if (this.audioQueue.length > 0) {
        // Play real audio — track that we had content (for mark drain detection)
        this.queueHadContent = true
        chunkToPlay = this.audioQueue.shift()!
    } else {
        if (this.queueHadContent) {
          // Queue just drained after real audio: echo the pending mark back to server
          this.queueHadContent = false
          this.flushMark()
        }
        // Queue empty? Play silence to keep hardware alive.
        chunkToPlay = this.silenceBuffer
    }

    // 2. Write to hardware
    // .write() returns false if buffer is full, but for Speaker we care about the callback.
    // The callback fires when the OS has consumed the audio bytes.
    this.speaker.write(chunkToPlay, () => {
        // 3. Recursion: Process next chunk
        this.playLoop()
    })
  }
}

const player = new AudioPlayer()


// --- Microphone Capture ---

function startMicCapture(): void {
  if (recProcess) return

  // MIC_DEVICE selects the AVFoundation audio input device (index or exact name).
  // Run `ffmpeg -f avfoundation -list_devices true -i ""` to see all devices.
  // When Bluetooth headphones are connected the device indices shift — use the
  // name "Built-in Microphone" (or set MIC_DEVICE in your .env) to pin the source.
  console.log(`[mic] Using input device: ${MIC_DEVICE}`)

  recProcess = spawn(
    'ffmpeg',
    [
      '-f', 'avfoundation',
      '-i', `none:${MIC_DEVICE}`,
      '-ar', '8000',
      '-ac', '1',
      '-acodec', 'pcm_mulaw',
      '-f', 'mulaw',
      'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  )

  recProcess.stdout!.on('data', (chunk: Buffer) => {
    if (ws?.readyState !== WebSocket.OPEN) return

    for (let i = 0; i < chunk.length; i += FRAME_SIZE) {
      const frame = chunk.subarray(i, Math.min(i + FRAME_SIZE, chunk.length))
      ws.send(JSON.stringify({
          event: 'media',
          media: {
            track: 'inbound',
            chunk: String(Date.now()),
            timestamp: String(Date.now()),
            payload: frame.toString('base64'),
          },
          streamSid,
      }))
    }
  })

  recProcess.on('close', () => {
    if (!shuttingDown) console.log('[mic] Process exited unexpectedly')
  })

  console.log('[mic] Capture started')
}

// --- Connection Logic ---

function cleanup(): void {
  shuttingDown = true
  if (recProcess) recProcess.kill()

  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({
        event: 'stop',
        stop: { accountSid: 'local-account', callSid },
        streamSid,
    }))
    ws.close()
  }
}

function connect(): void {
  console.log(`Connecting to ${SERVER_URL}...`)
  ws = new WebSocket(SERVER_URL)

  // Wire the mark sender: when AudioPlayer calls flushMark(), echo the name to the server
  player.setMarkSender((name) => {
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ event: 'mark', streamSid, mark: { name } }))
      console.log(`[mark] sent back: ${name}`)
    }
  })

  ws.on('open', () => {
    console.log('Connected to server')
    ws.send(JSON.stringify({ event: 'connected', protocol: 'Call', version: '1.0.0' }))
    ws.send(JSON.stringify({
      event: 'start',
      start: {
        streamSid, callSid, accountSid: 'local-account',
        tracks: ['inbound'],
        mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
        customParameters: { callerPhone: CALLER_PHONE },
      },
      streamSid,
    }))
    startMicCapture()
  })

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString())
      if (msg.event === 'media' && msg.media?.payload) {
        player.addMulawChunk(Buffer.from(msg.media.payload, 'base64'))
      } else if (msg.event === 'clear') {
        player.clearBuffer()
      } else if (msg.event === 'mark') {
        // Server sent a mark after TTS audio. Store it — AudioPlayer will echo it
        // back once the audio queue drains (confirming audio has finished playing).
        const markName = msg.mark?.name
        if (markName) player.setPendingMark(markName)
      } else if (msg.event === 'stop') {
        cleanup()
        process.exit(0)
      }
    } catch (e) {
      console.error(e)
    }
  })

  ws.on('close', () => {
    console.log('Disconnected')
    cleanup()
    process.exit(0)
  })

  ws.on('error', (err) => console.error(err))
}

// --- Init ---
try { execSync('which ffmpeg', { stdio: 'ignore' }) } catch { process.exit(1) }
console.log('=== AI Voice Client ===')
console.log(`  Mic device   : ${MIC_DEVICE}  (set MIC_DEVICE env to change)`)
console.log(`  Speaker rate : ${SPEAKER_SAMPLE_RATE} Hz`)
console.log('  Tip: run `ffmpeg -f avfoundation -list_devices true -i ""` to list mic devices')
connect()

process.on('SIGINT', () => { cleanup(); process.exit(0) })
process.on('SIGTERM', () => { cleanup(); process.exit(0) })

