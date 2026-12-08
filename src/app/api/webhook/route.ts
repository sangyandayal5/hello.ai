import OPENAI from "openai"
import { and, eq, not} from "drizzle-orm"
import {NextRequest, NextResponse} from "next/server"

import {
    MessageNewEvent,
    CallEndedEvent,
    CallTranscriptionReadyEvent,
    CallSessionParticipantLeftEvent,
    CallRecordingReadyEvent,
    CallSessionStartedEvent,
} from "@stream-io/node-sdk"

import {db} from "@/db"
import {agents, meetings} from "@/db/schema"
import {streamVideo} from "@/lib/stream-video"
import { inngest } from "@/inngest/client"
import { generatedAvatarUri } from "@/lib/avatar"
import { streamChat } from "@/lib/stream-chat"
import { ChatCompletionMessageParam } from "openai/resources/index.mjs"

const openaiClient = new OPENAI({apiKey: process.env.OPENAI_API_KEY!})

const processedChatMessageIds = new Set<string>()
const processedWebhookIds = new Set<string>()
const MAX_PROCESSED_IDS = 1000

function markIdSeen(store: Set<string>, id: string): boolean {
    if (store.has(id)) {
        return false
    }
    if (store.size >= MAX_PROCESSED_IDS) {
        const oldest = store.values().next().value
        if (oldest) store.delete(oldest)
    }
    store.add(id)
    return true
}

function markMessageProcessed(messageId: string): boolean {
    return markIdSeen(processedChatMessageIds, messageId)
}

function verifySignatureWithSDK(body: string, signature: string): boolean {
    return streamVideo.verifyWebhook(body, signature)
}

export async function POST(req: NextRequest){
    const signature = req.headers.get("x-signature")
    const apiKey = req.headers.get("x-api-key")
    const webhookId = req.headers.get("x-webhook-id")

    if(!signature || !apiKey){
        return NextResponse.json(
            {error: "Missing signature or API key"},
            {status: 400}
        )
    }

    const allowedApiKeys = [
        process.env.NEXT_PUBLIC_STREAM_VIDEO_API_KEY,
        process.env.NEXT_PUBLIC_STREAM_CHAT_API_KEY,
    ].filter(Boolean)

    if (allowedApiKeys.length > 0 && !allowedApiKeys.includes(apiKey)) {
        return NextResponse.json({ error: "Invalid API key" }, { status: 401 })
    }

    const body = await req.text()

    if(!verifySignatureWithSDK(body, signature)) {
        return NextResponse.json({error: "Invalid signature"}, {status: 401})
    }

    if (webhookId && !markIdSeen(processedWebhookIds, webhookId)) {
        return NextResponse.json({ status: "ok", duplicate: true })
    }

    let payload: unknown
    try {
        payload = JSON.parse(body) as Record<string, unknown>
    }
    catch {
        return NextResponse.json({error: "Invalid JSON" }, {status: 400})
    }

    const eventType = (payload as Record<string, unknown>)?.type

    if(eventType === "call.session_started") {
        const event = payload as CallSessionStartedEvent
        const meetingId = event.call.custom?.meetingId

        if(!meetingId) {
            return NextResponse.json({error: "Missing meetingId"}, {status: 400})
        }

        const [existingMeeting] = await db
            .select()
            .from(meetings)
            .where(
                and(
                    eq(meetings.id, meetingId),
                    not(eq(meetings.status, "active")),
                    not(eq(meetings.status, "completed")),
                    not(eq(meetings.status, "cancelled")),
                    not(eq(meetings.status, "processing")),
                )
            )
        
        if(!existingMeeting) {
            return NextResponse.json({error: "Meeting not found"}, {status: 404})
        }

        const [existingAgent] = await db
            .select()
            .from(agents)
            .where(eq(agents.id, existingMeeting.agentId))

        if(!existingAgent){
            return NextResponse.json({error: "Agent not found"}, {status: 404})
        }

        await db 
            .update(meetings)
            .set({
                status: "active",
                startedAt: new Date(),
            })
            .where(eq(meetings.id, existingMeeting.id))

        const call = streamVideo.video.call("default", meetingId)

        try {
            const realtimeClient = await streamVideo.video.connectOpenAi({
                call,
                openAiApiKey: process.env.OPENAI_API_KEY!,
                agentUserId: existingAgent.id,
            })

            realtimeClient.updateSession({
                instructions: existingAgent.instructions,
                voice: 'verse',
                turn_detection: { type: 'server_vad' },
            })
        } catch (err) {
            console.error("Failed to connect OpenAI Realtime agent to call:", err)
        }
      }
    
      else if(eventType === "call.session_participant_left"){
          const event = payload as CallSessionParticipantLeftEvent
          const meetingId = event.call_cid.split(":")[1]

          if(!meetingId) {
              return NextResponse.json({error: "Missing meetingId"}, {status: 400})
          }

          const [existingMeeting] = await db
              .select()
              .from(meetings)
              .where(eq(meetings.id, meetingId))

          const leftUserId = event.participant?.user?.id
          if (existingMeeting && leftUserId === existingMeeting.agentId) {
              return NextResponse.json({ status: "ok" })
          }

          const call = streamVideo.video.call("default", meetingId)
          try {
              const callData = await call.get()
              const activeParticipants = callData.call.session?.participants ?? []
              const remainingHumans = activeParticipants.filter(
                  (p) => p.user?.id && p.user.id !== existingMeeting?.agentId
              )
              if (remainingHumans.length === 0) {
                  await call.end()
              }
          } catch {
              // Call already ended or unavailable
          }
      }
      else if(eventType === "call.session_ended"){
          const event = payload as CallEndedEvent
          const meetingId = event.call.custom?.meetingId

          if(!meetingId){
              return NextResponse.json({ error: "Missing meetingId"}, {status: 400})
          }

          await db
            .update(meetings)
            .set({
              status: 'processing',
              endedAt: new Date(),
            })
            .where(and(eq(meetings.id, meetingId), eq(meetings.status, "active")))

          try {
            await inngest.send({
              name: "meetings/session-ended",
              data: { meetingId },
            })
          } catch {
            // Do not fail webhook ack if Inngest event key is not configured locally
          }
      }
      else if( eventType === "call.transcription_ready") {
          const event = payload as CallTranscriptionReadyEvent
          const meetingId = event.call_cid.split(":")[1]

          const [updatedMeeting] = await db
              .update(meetings)
              .set({
                  transcriptUrl: event.call_transcription.url,
              })
              .where(eq(meetings.id, meetingId))
              .returning()

              if(!updatedMeeting) {
                  return NextResponse.json({ error: "Meeting not found"}, {status: 404})
              }

          try {
              await inngest.send({
                  name: "meetings/processing",
                  data: {
                      meetingId: updatedMeeting.id,
                      transcriptUrl: updatedMeeting.transcriptUrl,
                  },
              })
          } catch {
              await db
                  .update(meetings)
                  .set({
                      summary:
                          "### Overview\nMeeting completed. Background AI summarization was not configured, but your transcript and recording are available above.",
                      status: "completed",
                  })
                  .where(eq(meetings.id, updatedMeeting.id))
          }
      }
      else if(eventType === "call.recording_ready"){
          const event = payload as CallRecordingReadyEvent
          const meetingId = event.call_cid.split(':')[1]

          await db
              .update(meetings)
              .set({
                  recordingUrl: event.call_recording.url,
            })
            .where(eq(meetings.id, meetingId))
      }
    else if (eventType === "message.new") {
        const event = payload as MessageNewEvent
        const userId = event.user?.id
        const channelId = event.channel_id
        const messageId = event.message?.id
        const text = event.message?.text

        if(!userId || !channelId || !text) {
            return NextResponse.json(
                { error: "Missing required fields" },
                { status: 400 }
            )
        }

        const [existingMeeting] = await db
        .select()
        .from(meetings)
        .where(and(eq(meetings.id, channelId), eq(meetings.status, "completed")))

        if(!existingMeeting) {
            return NextResponse.json({ error: "Meeting not found" }, {status:404})
        }

        const [existingAgent] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, existingMeeting.agentId))

        if(!existingAgent) {
            return NextResponse.json({ error: "Agent not found" }, {status:404})
        }

        if(userId !== existingAgent.id) {
            if (messageId && !markMessageProcessed(messageId)) {
                return NextResponse.json({ status: "ok", duplicate: true })
            }

            const instructions = `
                You are an AI assistant helping the user revisit a recently completed meeting.
                Below is a summary of the meeting, generated from the transcript:
                
                ${existingMeeting.summary}
                
                The following are your original instructions from the live meeting assistant. Please continue to follow these behavioral guidelines as you assist the user:
                
                ${existingAgent.instructions}
                
                The user may ask questions about the meeting, request clarifications, or ask for follow-up actions.
                Always base your responses on the meeting summary above.
                
                You also have access to the recent conversation history between you and the user. Use the context of previous messages to provide relevant, coherent, and helpful responses. If the user's question refers to something discussed earlier, make sure to take that into account and maintain continuity in the conversation.
                
                If the summary does not contain enough information to answer a question, politely let the user know.
                
                Be concise, helpful, and focus on providing accurate information from the meeting and the ongoing conversation.
                `;

            const channel = streamChat.channel("messaging", channelId)
            const channelData = await channel.query({ messages: { limit: 6 } })

            const previousMessages = (channelData.messages ?? [])
                .filter((msg) => msg.id !== messageId && msg.text && msg.text.trim() !== "")
                .slice(-5)
                .map<ChatCompletionMessageParam>((message) => ({
                    role: message.user?.id === existingAgent.id ? "assistant" : "user",
                    content: message.text || "",
                }))

            const GPTResponse = await openaiClient.chat.completions.create({
                messages: [
                    {role: "system", content: instructions },
                    ...previousMessages,
                    { role: "user", content: text},
                ],
                model: "gpt-4o",
            })

            const GPTResponseText = GPTResponse.choices[0]?.message?.content

            if(!GPTResponseText) {
                return NextResponse.json(
                    {error: "No response from GPT"},
                    {status: 400}
                )
            }

            const avatarUrl = generatedAvatarUri({
                seed: existingAgent.name,
                variant: "botttsNeutral",
            })    
            
            await streamChat.upsertUser({
                id: existingAgent.id,
                name: existingAgent.name,
                image: avatarUrl,
            })

            await channel.sendMessage({
                text: GPTResponseText,
                user: {
                    id: existingAgent.id,
                    name: existingAgent.name,
                    image: avatarUrl,
                }
            })
        }
    }

    return NextResponse.json({status: "ok"})
}

