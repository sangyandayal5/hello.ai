"use client"

import { ErrorState } from "@/components/error-state"
import { LoadingState } from "@/components/loading-state"
import { useTRPC } from "@/trpc/client"
import { useSuspenseQuery } from "@tanstack/react-query"
import { CallProvider } from "../components/call-provider"

interface Props {
    meetingId: string
}

export const CallView = ({
    meetingId
}: Props) => {
    const trpc = useTRPC()
    const { data } = useSuspenseQuery(trpc.meetings.getOne.queryOptions({id: meetingId}))

    if (data.status === "completed") {
        return (
            <div className="flex h-screen items-center justify-center">
                <ErrorState
                    title="Meeting has ended"
                    description="You can no longer join this meeting"
                />
            </div>
        )
    }

    if (data.status === "processing") {
        return (
            <div className="flex h-screen items-center justify-center">
                <ErrorState
                    title="Meeting is processing"
                    description="This meeting has ended and its summary is currently being generated"
                />
            </div>
        )
    }

    if (data.status === "cancelled") {
        return (
            <div className="flex h-screen items-center justify-center">
                <ErrorState
                    title="Meeting was cancelled"
                    description="This meeting is cancelled and can no longer be joined"
                />
            </div>
        )
    }

    return (
        <CallProvider meetingId={meetingId} meetingName={data.name} />
    )
}

export const CallViewLoading = () => {
    return (
        <div className="flex h-screen items-center justify-center">
            <LoadingState
                title="Loading Call"
                description="Preparing your meeting session"
            />
        </div>
    )
}

export const CallViewError = () => {
    return (
        <div className="flex h-screen items-center justify-center">
            <ErrorState
                title="Unable to Load Call"
                description="This meeting does not exist or you do not have permission to join it"
            />
        </div>
    )
}