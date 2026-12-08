import { SidebarProvider } from "@/components/ui/sidebar"
import { auth } from "@/lib/auth"
import { DashboardNavbar } from "@/modules/dashboard/ui/components/dashboard-navbar"
import { DashboardSidebar } from "@/modules/dashboard/ui/components/dashboard-sidebar"
import { headers } from "next/headers"
import { redirect } from "next/navigation"

interface Props {
    children: React.ReactNode
}

const Layout = async ({children}: Props) => {
  const session = await auth.api.getSession({
    headers: await headers(),
  })

  if (!session) {
    redirect("/sign-in")
  }

  return (
    <SidebarProvider>
      <DashboardSidebar />
      <main className="flex flex-col min-h-svh w-full flex-1 overflow-auto bg-muted">
        <DashboardNavbar />
        {children}
      </main>
    </SidebarProvider>
  )
}

export default Layout