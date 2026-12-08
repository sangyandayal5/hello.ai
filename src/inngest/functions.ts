import { db } from "@/db"
import { agents, meetings, user } from "@/db/schema"
import { inngest } from "@/inngest/client"
import { StreamTranscriptItem } from "@/modules/meetings/types"
import { and, eq, inArray, isNull } from "drizzle-orm"
import JSONL from "jsonl-parse-stringify"
import OpenAI from "openai"

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
})

const MAX_TRANSCRIPT_CHARS = 120_000

const EMPTY_SPEECH_SUMMARY = [
  "### Overview",
  "No spoken audio was captured during this meeting.",
  "",
  "### Notes",
  "- The session ended before any speech was transcribed.",
].join("\n")

const FALLBACK_ERROR_SUMMARY = [
  "### Overview",
  "An automated AI summary could not be generated at this time because the AI summarization service was unavailable or exceeded quota.",
  "",
  "### Notes",
  "- Your meeting transcript and recording remain accessible in the tabs above.",
].join("\n")

const SYSTEM_PROMPT = `
You are an expert summarizer. You write readable, concise, simple content. You are given a transcript of a meeting and you need to summarize it.

Use the following markdown structure for every output:

### Overview
Provide a detailed, engaging summary of the session's content. Focus on major features, user workflows, and any key takeaways. Write in a narrative style, using full sentences. Highlight unique or powerful aspects of the product, platform, or discussion.

### Notes
Break down key content into thematic sections with timestamp ranges. Each section should summarize key points, actions, or demos in bullet format.

Example:
#### Section Name
- Main point or demo shown here
- Another key insight or interaction
- Follow-up tool or explanation provided

#### Next Section
- Feature X automatically does Y
- Mention of integration with Z
`.trim()

export const meetingsProcessing = inngest.createFunction(
  {
    id: "meetings/processing",
    retries: 3,
    onFailure: async ({ event }) => {
      const meetingId = (
        event.data.event?.data as { meetingId?: string } | undefined
      )?.meetingId
      if (!meetingId) return

      await db
        .update(meetings)
        .set({
          summary: FALLBACK_ERROR_SUMMARY,
          status: "completed",
        })
        .where(and(eq(meetings.id, meetingId), eq(meetings.status, "processing")))
    },
  },
  { event: "meetings/processing" },
  async ({ event, step }) => {
    const response = await step.run("fetch-transcript", async () => {
      if (!event.data?.transcriptUrl) {
        return ""
      }
      const res = await fetch(event.data.transcriptUrl)
      if (!res.ok) {
        throw new Error(`Transcript fetch failed with HTTP ${res.status}`)
      }
      return res.text()
    })

    const transcript = await step.run("parse-transcript", async () => {
      const normalized = response.replace(/\r\n/g, "\n").trim()
      if (!normalized) {
        return [] as StreamTranscriptItem[]
      }
      return JSONL.parse<StreamTranscriptItem>(normalized)
    })

    const transcriptWithSpeakers = await step.run("add-speakers", async () => {
      if (transcript.length === 0) {
        return []
      }

      const speakerIds = [
        ...new Set(transcript.map((item) => item.speaker_id).filter(Boolean)),
      ]

      const userSpeakers =
        speakerIds.length > 0
          ? await db
              .select()
              .from(user)
              .where(inArray(user.id, speakerIds))
          : []

      const agentSpeakers =
        speakerIds.length > 0
          ? await db
              .select()
              .from(agents)
              .where(inArray(agents.id, speakerIds))
          : []

      const speakers = [...userSpeakers, ...agentSpeakers]

      return transcript.map((item) => {
        const speaker = speakers.find((s) => s.id === item.speaker_id)

        return {
          ...item,
          user: {
            name: speaker ? speaker.name : "Unknown",
          },
        }
      })
    })

    const summary = await step.run("summarize-transcript", async () => {
      if (transcriptWithSpeakers.length === 0) {
        return EMPTY_SPEECH_SUMMARY
      }

      const serialized = JSON.stringify(transcriptWithSpeakers).slice(
        0,
        MAX_TRANSCRIPT_CHARS
      )

      try {
        const completion = await openai.chat.completions.create({
          model: "gpt-4o",
          messages: [
            {
              role: "system",
              content: SYSTEM_PROMPT,
            },
            {
              role: "user",
              content: "Summarize the following transcript: " + serialized,
            },
          ],
        })

        return completion.choices[0]?.message?.content || EMPTY_SPEECH_SUMMARY
      } catch {
        return FALLBACK_ERROR_SUMMARY
      }
    })

    await step.run("save-summary", async () => {
      await db
        .update(meetings)
        .set({
          summary,
          status: "completed",
        })
        .where(eq(meetings.id, event.data.meetingId))
    })
  }
)

export const meetingsSessionEndedFallback = inngest.createFunction(
  {
    id: "meetings/session-ended-fallback",
    retries: 2,
  },
  { event: "meetings/session-ended" },
  async ({ event, step }) => {
    await step.sleep("wait-for-transcription", "90s")

    await step.run("complete-silent-meeting-if-stuck", async () => {
      const meetingId = event.data?.meetingId as string | undefined
      if (!meetingId) return

      await db
        .update(meetings)
        .set({
          summary: EMPTY_SPEECH_SUMMARY,
          status: "completed",
        })
        .where(
          and(
            eq(meetings.id, meetingId),
            eq(meetings.status, "processing"),
            isNull(meetings.transcriptUrl)
          )
        )
    })
  }
)
