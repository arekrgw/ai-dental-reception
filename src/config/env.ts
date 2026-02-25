import 'dotenv/config'
import { z } from 'zod'

const envSchema = z
  .object({
    PORT: z.coerce.number().default(3000),
    DATABASE_PATH: z.string().default('./dental.db'),
    INPUT_MODE: z.enum(['twilio', 'local']).default('twilio'),
    OPENROUTER_API_KEY: z.string().min(1, 'OPENROUTER_API_KEY is required'),
    LLM_MODEL: z.string().min(1, 'LLM_MODEL is required'),
    TWILIO_ACCOUNT_SID: z.string().default(''),
    TWILIO_AUTH_TOKEN: z.string().default(''),
    TWILIO_PHONE_NUMBER: z.string().default(''),
    DEEPGRAM_API_KEY: z.string().min(1, 'DEEPGRAM_API_KEY is required'),
    ELEVENLABS_API_KEY: z.string().min(1, 'ELEVENLABS_API_KEY is required'),
    ELEVENLABS_VOICE_ID: z.string().min(1, 'ELEVENLABS_VOICE_ID is required'),
  })
  .refine(
    (data) => {
      if (data.INPUT_MODE === 'twilio') {
        return (
          data.TWILIO_ACCOUNT_SID.length > 0 &&
          data.TWILIO_AUTH_TOKEN.length > 0 &&
          data.TWILIO_PHONE_NUMBER.length > 0
        )
      }
      return true
    },
    'TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_PHONE_NUMBER are required when INPUT_MODE=twilio',
  )

const parsed = envSchema.safeParse(process.env)

if (!parsed.success) {
  console.error('Invalid environment variables:')
  console.error(z.treeifyError(parsed.error).errors)
  throw new Error('Environment validation failed. Check your .env file.')
}

export const env = parsed.data
