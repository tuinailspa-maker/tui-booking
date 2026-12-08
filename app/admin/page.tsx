import type { Metadata } from "next";
import { Suspense } from "react";
import { connection } from "next/server";
import { getTorontoToday } from "@/data/staffSchedule";
import { AdminDashboard } from "@/components/admin/admin-dashboard";

export const metadata: Metadata = {
  title: "Salon Admin | Tui Nail Spa Montréal",
  description: "Private staff dashboard for Tui Nail Spa appointments and checkout.",
  robots: { index: false, follow: false },
  applicationName: "Tui Admin",
  manifest: "/admin/manifest.webmanifest",
  appleWebApp: { capable: true, title: "Tui Admin", statusBarStyle: "default" },
  icons: {
    icon: [
      { url: "/icons/admin-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icons/admin-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: "/icons/admin-apple-touch-icon.png", sizes: "180x180" }],
  },
};

export const ADMIN_TECH_COLUMNS = ["Jenny", "Melika", "Nana", "Option 1", "Option 2"] as const;
export type AdminTechName = (typeof ADMIN_TECH_COLUMNS)[number];

export interface PastelStaffColors {
  header: string;
  workBg: string;
  apptBg: string;
  apptBorder: string;
  apptText: string;
}

export const SOFT_PASTEL_THEME = {
  workingText: "#231F20",
  offBg: "#2A2624",
  offText: "#8E847B",
  borderColor: "#EAE2D7",
  staff: {
    Jenny: {
      header: "#BE185D",
      workBg: "#FFF7FA",
      apptBg: "#FBCFE8",
      apptBorder: "#DB2777",
      apptText: "#831843",
    },
    Melika: {
      header: "#B45309",
      workBg: "#FFFDF5",
      apptBg: "#FDE68A",
      apptBorder: "#D97706",
      apptText: "#78350F",
    },
    Nana: {
      header: "#047857",
      workBg: "#F3FCF8",
      apptBg: "#A7F3D0",
      apptBorder: "#059669",
      apptText: "#064E3B",
    },
    "Option 1": {
      header: "#6D28D9",
      workBg: "#F8F6FF",
      apptBg: "#DDD6FE",
      apptBorder: "#7C3AED",
      apptText: "#4C1D95",
    },
    "Option 2": {
      header: "#0369A1",
      workBg: "#F4FAFF",
      apptBg: "#BAE6FD",
      apptBorder: "#0284C7",
      apptText: "#0C4A6E",
    },
  } satisfies Record<AdminTechName, PastelStaffColors>,
};

export function getPastelStaffStyle(techName: string): PastelStaffColors {
  if (techName in SOFT_PASTEL_THEME.staff) {
    return SOFT_PASTEL_THEME.staff[techName as AdminTechName];
  }
  return SOFT_PASTEL_THEME.staff["Option 1"];
}

export function getPastelSlotStyle(techName: string, isWorking: boolean): React.CSSProperties {
  const palette = getPastelStaffStyle(techName);
  return {
    backgroundColor: isWorking ? palette.workBg : SOFT_PASTEL_THEME.offBg,
    color: isWorking ? SOFT_PASTEL_THEME.workingText : SOFT_PASTEL_THEME.offText,
    borderColor: SOFT_PASTEL_THEME.borderColor,
  };
}

export function getPastelAppointmentStyle(techName: string): React.CSSProperties {
  const palette = getPastelStaffStyle(techName);
  return {
    backgroundColor: palette.apptBg,
    borderLeft: `4px solid ${palette.apptBorder}`,
    color: palette.apptText,
  };
}

export default function AdminPage() {
  return (
    <Suspense
      fallback={
        <main className="admin-access-page">
          <p className="admin-access-copy">Loading staff dashboard…</p>
        </main>
      }
    >
      <AdminDashboardForToday />
    </Suspense>
  );
}

async function AdminDashboardForToday() {
  await connection();
  return <AdminDashboard initialDate={getTorontoToday()} />;
}
