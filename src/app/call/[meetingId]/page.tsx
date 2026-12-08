import { auth } from "@/lib/auth"
import { getQueryClient, trpc } from "@/trpc/server"
import { dehydrate, HydrationBoundary } from "@tanstack/react-query"
import { headers } from "next/headers"
import { redirect } from "next/navigation"
import { Suspense } from "react"
import { ErrorBoundary } from "react-error-boundary"
import { CallView, CallViewError, CallViewLoading } from "../ui/views/call-view"

interface Props {
    params: Promise<{
        meetingId: string
    }>
}

const Page = async ({ params } : Props) => {
    const {meetingId} = await params

    const session = await auth.api.getSession({
        headers: await headers(),
    })

    if(!session){
        redirect("/sign-in")
    }

    const queryClient = getQueryClient()
    void queryClient.prefetchQuery(
        trpc.meetings.getOne.queryOptions({ id: meetingId }),
    )

    return (
        <HydrationBoundary state={dehydrate(queryClient)}>
            <Suspense fallback={<CallViewLoading />}>
                <ErrorBoundary fallback={<CallViewError />}>
                    <CallView meetingId={meetingId} />
                </ErrorBoundary>
            </Suspense>
        </HydrationBoundary>
    )
}
export default Page