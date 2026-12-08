import { serve } from 'inngest/next'
import { inngest } from '../../../inngest/client'
import {
  meetingsProcessing,
  meetingsSessionEndedFallback,
} from '../../../inngest/functions'

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [
    meetingsProcessing,
    meetingsSessionEndedFallback,
  ],
})
