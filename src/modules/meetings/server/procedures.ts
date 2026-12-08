import {z} from "zod"
import {and, count, desc, eq, getTableColumns, ilike, inArray, sql} from "drizzle-orm"
import { db } from "@/db";
import JSONL from "jsonl-parse-stringify"
import { agents, meetings, user } from "@/db/schema";
import {createTRPCRouter, protectedProcedure} from "@/trpc/init"
import { TRPCError } from "@trpc/server";
import { DEFAULT_PAGE, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, MIN_PAGE_SIZE } from "@/constant";
import { meetingsInsertSchema, meetingsUpdateSchema } from "../schemas";
import { MeetingStatus, StreamTranscriptItem } from "../types";
import { streamVideo } from "@/lib/stream-video";
import { generatedAvatarUri } from "@/lib/avatar";
import { streamChat } from "@/lib/stream-chat";

export const meetingsRouter = createTRPCRouter({

  generateChatToken: protectedProcedure
    .input(z.object({ meetingId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const [existingMeeting] = await db
        .select()
        .from(meetings)
        .where(
          and(
            eq(meetings.id, input.meetingId),
            eq(meetings.userId, ctx.auth.user.id)
          )
        )

      if (!existingMeeting) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Meeting not found",
        })
      }

      const expirationTime = Math.floor(Date.now() / 1000) + 3600
      const issuedAt = Math.floor(Date.now() / 1000) - 60

      const token = streamChat.createToken(
        ctx.auth.user.id,
        expirationTime,
        issuedAt
      )

      await streamChat.upsertUser({
        id: ctx.auth.user.id,
        name: ctx.auth.user.name,
        role: "user",
      })

      const channel = streamChat.channel("messaging", existingMeeting.id, {
        created_by_id: ctx.auth.user.id,
        members: [ctx.auth.user.id],
      })
      await channel.create()

      return token
    }),

  getTranscript: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ input, ctx }) => {
      const [existingMeeting] = await db
        .select()
        .from(meetings)
        .where(
          and(eq(meetings.id, input.id), eq(meetings.userId, ctx.auth.user.id))
        )

        if(!existingMeeting) {
          throw new TRPCError({
            code:"NOT_FOUND",
            message: "Meeting not found"
          })
        }

        if(!existingMeeting.transcriptUrl) {
          return []
        }

        const transcript = await fetch(existingMeeting.transcriptUrl)
          .then((res) => res.text())
          .then((text) => JSONL.parse<StreamTranscriptItem>(text))
          .catch(() => {
            return []
          })

          const speakerIds = [
            ...new Set(transcript.map((item) => item.speaker_id)),
          ]

          const userSpeakers = await db
            .select()
            .from(user)
            .where(inArray(user.id, speakerIds))
            .then((users) => 
              users.map((user) => ({
                ...user,
                image:
                  user.image ??
                  generatedAvatarUri({ seed: user.name, variant: "initials"}),
              }))
            )
          const agentSpeakers = await db
            .select()
            .from(agents)
            .where(inArray(agents.id, speakerIds))
            .then((agents) => 
              agents.map((agent) => ({
                ...agent,
                image: generatedAvatarUri({ seed: agent.name, variant: "botttsNeutral"}),
              }))
            )
          
          const speakers = [...userSpeakers, ...agentSpeakers]

          const transcriptWithSpeakers = transcript.map((item) => {
            const speaker = speakers.find(
              (speaker) => speaker.id === item.speaker_id
            )

            if(!speaker) {
              return {
                ...item,
                user: {
                  name: "Unknown",
                  image: generatedAvatarUri({
                    seed: "Unknown",
                    variant: "initials",
                  })
                }
              }
            }

            return {
              ...item,
              user: {
                name: speaker.name,
                image: speaker.image
              }
            }
          })

          return transcriptWithSpeakers
    }),


  generateToken: protectedProcedure
    .input(z.object({ meetingId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const [existingMeeting] = await db
        .select()
        .from(meetings)
        .where(
          and(
            eq(meetings.id, input.meetingId),
            eq(meetings.userId, ctx.auth.user.id)
          )
        )

      if (!existingMeeting) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Meeting not found",
        })
      }

      await streamVideo.upsertUsers([
        {
          id: ctx.auth.user.id,
          name: ctx.auth.user.name,
          role: "user",
          image:
            ctx.auth.user.image ??
            generatedAvatarUri({ seed: ctx.auth.user.name, variant: "initials" }),
        },
      ])

      const expirationTime = Math.floor(Date.now() / 1000) + 3600
      const issuedAt = Math.floor(Date.now() / 1000) - 60

      const token = streamVideo.generateCallToken({
        user_id: ctx.auth.user.id,
        call_cids: [`default:${existingMeeting.id}`],
        exp: expirationTime,
        iat: issuedAt,
      })
      return token
    }),

  getOne: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ input, ctx }) => {
      const [existingMeeting] = await db
        .select({
          ...getTableColumns(meetings),
          agent: agents,
          duration: sql<number>`EXTRACT(EPOCH FROM(ended_at - started_at))`.as(
            'duration'
          ),
        })
        .from(meetings)
        .innerJoin(agents, eq(meetings.agentId, agents.id))
        .where(
          and(eq(meetings.id, input.id), eq(meetings.userId, ctx.auth.user.id))
        )

        if (!existingMeeting) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Meeting not found' })
        }

      return existingMeeting
    }),

    getMany: protectedProcedure
      .input(
        z.object({
          page: z.number().default(DEFAULT_PAGE),
          pageSize: z
            .number()
            .min(MIN_PAGE_SIZE)
            .max(MAX_PAGE_SIZE)
            .default(DEFAULT_PAGE_SIZE),
          search: z.string().nullish(),
          agentId: z.string().nullish(),
          status: z 
            .enum([
              MeetingStatus.Upcoming,
              MeetingStatus.Active,
              MeetingStatus.Completed,
              MeetingStatus.Processing,
              MeetingStatus.Cancelled,
            ])
            .nullish(),
        })
      )
      
      .query(async ({ ctx, input }) => {
    
        const { search, page, pageSize, status, agentId } = input
    
        const data = await db
          .select({
            ...getTableColumns(meetings),
            agent: agents,
            duration:
              sql<number>`EXTRACT(EPOCH FROM(ended_at - started_at))`.as(
                'duration'
              ),
          })
          .from(meetings)
          .innerJoin(agents, eq(meetings.agentId, agents.id))
          .where(
            and(
              eq(meetings.userId, ctx.auth.user.id),
              search ? ilike(meetings.name, `%${search}%`) : undefined,
              status ? eq(meetings.status, status) : undefined,
              agentId ? eq(meetings.agentId, agentId) : undefined,
            )
          )
          .orderBy(desc(meetings.createdAt), desc(meetings.id))
          .limit(pageSize)
          .offset((page - 1) * pageSize)
    
        const [total] = await db
          .select({ count: count() })
          .from(meetings)
          .innerJoin(agents, eq(meetings.agentId, agents.id))
          .where(
            and(
              eq(meetings.userId, ctx.auth.user.id),
              search ? ilike(meetings.name, `%${search}%`) : undefined,
              status ? eq(meetings.status, status) : undefined,
              agentId ? eq(meetings.agentId, agentId) : undefined
            )
          )
          const totalPages = Math.ceil(total.count / pageSize)
    
          return {
            items: data,
            total: total.count,
            totalPages
          }
      }),

    create: protectedProcedure
        .input(meetingsInsertSchema)
        .mutation(async ({ input, ctx }) => {
          const [existingAgent] = await db
            .select()
            .from(agents)
            .where(
              and(
                eq(agents.id, input.agentId),
                eq(agents.userId, ctx.auth.user.id)
              )
            )

          if (!existingAgent) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Agent not found",
            })
          }

          const [createdMeeting] = await db
            .insert(meetings)
            .values({
              ...input,
              userId: ctx.auth.user.id,
            })
            .returning()

          try {
            const call = streamVideo.video.call("default", createdMeeting.id)
            await call.create({
              data: {
                created_by_id: ctx.auth.user.id,
                custom: {
                  meetingId: createdMeeting.id,
                  meetingName: createdMeeting.name
                },
                settings_override: {
                  transcription: {
                    language: "en",
                    mode: "auto-on",
                    closed_caption_mode: "auto-on",
                  },
                  recording: {
                    mode: "auto-on",
                    quality: "1080p",
                  }
                }
              }
            })

            await streamVideo.upsertUsers([
              {
                id: existingAgent.id,
                name: existingAgent.name,
                role: "user",
                image: generatedAvatarUri({
                  seed: existingAgent.name,
                  variant: "botttsNeutral",
                })
              }
            ])
          } catch (error) {
            await db
              .delete(meetings)
              .where(eq(meetings.id, createdMeeting.id))
              .catch(() => {})

            throw new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              message: "Failed to provision video room for meeting",
              cause: error,
            })
          }

          return createdMeeting
        }),

    update: protectedProcedure
    .input(meetingsUpdateSchema)
        .mutation(async ({ctx, input}) => {
          const [existingAgent] = await db
            .select()
            .from(agents)
            .where(
              and(
                eq(agents.id, input.agentId),
                eq(agents.userId, ctx.auth.user.id)
              )
            )

          if (!existingAgent) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Agent not found',
            })
          }

          const [updatedMeeting] = await db
            .update(meetings)
            .set(input)
            .where(
              and(
                eq(meetings.id, input.id),
                eq(meetings.userId, ctx.auth.user.id)
              )
            )
            .returning()
    
          if(!updatedMeeting){
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Meeting not found',
            })
          }
        }),

    remove: protectedProcedure
    .input(z.object({id: z.string() }))
        .mutation(async ({ctx, input}) => {
          const [removedMeeting] = await db
            .delete(meetings)
            .where(
              and(
                eq(meetings.id, input.id),
                eq(meetings.userId, ctx.auth.user.id)
              )
            )
            .returning()
    
          if (!removedMeeting) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Meeting not found',
            })
          }

          const call = streamVideo.video.call("default", removedMeeting.id)
          await Promise.allSettled([
            call.delete({ hard: true }),
            streamChat.channel("messaging", removedMeeting.id).delete(),
          ])

          return removedMeeting
        }),
})