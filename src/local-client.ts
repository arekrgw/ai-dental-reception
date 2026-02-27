import 'dotenv/config'
import WebSocket from 'ws'
import { spawn, type ChildProcess, execSync } from 'child_process'
import Speaker from 'speaker'
import { mulaw } from 'alawmulaw'

// --- Configuration ---
const SERVER_URL = process.env.LOCAL_SERVER_URL || 'ws://localhost:3000/local/stream'
const CALLER_PHONE = process.env.LOCAL_CALLER_PHONE || '+48000000000'
const FRAME_SIZE = 160 // Twilio sends 20ms chunks (8000Hz * 0.02s)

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

  // Create a silence buffer (20ms of silence) upfront to reuse
  // 160 samples * 2 channels * 2 bytes = 640 bytes
  private silenceBuffer = Buffer.alloc(640, 0)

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

    // Force Stereo (2 channels) to fix Mac CoreAudio issues
    this.speaker = new Speaker({
      channels: 2,
      bitDepth: 16,
      sampleRate: 8000,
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
    // 1. Decode Mulaw -> 16-bit PCM
    const pcmSamples = mulaw.decode(mulawChunk)

    // 2. Convert to Stereo Buffer (Duplicate Mono to L/R)
    const pcmBuffer = Buffer.alloc(pcmSamples.length * 2 * 2)

    for (let i = 0; i < pcmSamples.length; i++) {
      const sample = pcmSamples[i]
      pcmBuffer.writeInt16LE(sample, i * 4)     // Left
      pcmBuffer.writeInt16LE(sample, i * 4 + 2) // Right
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

  // Note: On Mac, standard '0' index is usually the built-in mic.
  recProcess = spawn(
    'ffmpeg',
    [
      '-f', 'avfoundation',
      '-i', 'none:0',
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
console.log('=== AI Voice Client (Fixed Playback) ===')
connect()

process.on('SIGINT', () => { cleanup(); process.exit(0) })
process.on('SIGTERM', () => { cleanup(); process.exit(0) })

// --- Keyboard barge-in (local testing convenience) ---
// Press Space or Enter to immediately trigger barge-in:
//   injects 3 frames of max-amplitude μ-law audio, which trips the server's
//   audio-level VAD (VAD_REQUIRED_FRAMES consecutive loud frames → barge-in).
if (process.stdin.isTTY) {
  process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdin.on('data', (key: Buffer) => {
    if (key[0] === 3) { cleanup(); process.exit(0) } // Ctrl+C
    if ((key[0] === 32 || key[0] === 13) && ws?.readyState === WebSocket.OPEN) {
      // 0x00 in μ-law = maximum amplitude sample
      const trigger = Buffer.alloc(480, 0x00) // 3 × 160-byte frames = 60ms
      for (let i = 0; i < 3; i++) {
        ws.send(JSON.stringify({
          event: 'media',
          media: {
            track: 'inbound',
            chunk: String(Date.now()),
            timestamp: String(Date.now()),
            payload: trigger.subarray(i * 160, (i + 1) * 160).toString('base64'),
          },
          streamSid,
        }))
      }
      console.log('[barge-in] keyboard triggered')
    }
  })
  console.log('Controls: [SPACE/ENTER] barge-in | [CTRL+C] quit')
}
