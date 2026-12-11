import { DashboardGate } from "@/components/auth/DashboardGate";
import { BillingGate } from "@/components/billing/BillingGate";
import { BackBar } from "@/components/layout/BackBar";
import { Sidebar } from "@/components/layout/Sidebar";
import { Topbar } from "@/components/layout/Topbar";
import { NotificationsProvider } from "@/components/providers/NotificationsProvider";
import { NewVersionNotice } from "@/components/ui/NewVersionNotice";
import { UnavailablePartsAlert } from "@/components/tournees/UnavailablePartsAlert";
import { TourReturnAlert } from "@/components/tournees/TourReturn";

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <DashboardGate>
      <NotificationsProvider>
      <div className="dashboard-shell">
        <Sidebar />
        <main className="dashboard-main">
          <Topbar />
          <TourReturnAlert />
          <UnavailablePartsAlert />
          <BackBar />
          <BillingGate>{children}</BillingGate>
        </main>
        <NewVersionNotice />
      </div>
      </NotificationsProvider>
    </DashboardGate>
  );
}
