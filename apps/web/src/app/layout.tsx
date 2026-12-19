import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { AuthProvider } from "@/components/providers/AuthProvider";
import { ErrorReporter } from "@/components/providers/ErrorReporter";
import { ThemeInitializer } from "@/components/theme/ThemeToggle";
import "./globals.css";
import "./design-system.css";
import "./workspace-theme.css";

// Manrope (variable), self-hosted from ./fonts so builds never depend on Google.
const manrope = localFont({
  src: [
    { path: "./fonts/manrope-latin.woff2", weight: "200 800", style: "normal" },
    { path: "./fonts/manrope-latin-ext.woff2", weight: "200 800", style: "normal" },
  ],
  display: "swap",
  variable: "--font-manrope",
});

export const metadata: Metadata = {
  title: "Pièces Auto — Gestion",
  description: "SaaS gestion pièces auto — tableau de bord magasin",
  // Tell translators not to translate the app: Google Translate rewrites text
  // nodes and breaks React's DOM reconciliation (insertBefore NotFoundError).
  other: { google: "notranslate" },
  icons: { icon: "/icon-192.png", apple: "/apple-touch-icon.png" },
};

export const viewport: Viewport = {
  themeColor: "#F7F8FC",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="fr"
      translate="no"
      className={`notranslate ${manrope.variable}`}
      suppressHydrationWarning
    >
      <body>
        {/* The remembered sidebar state, applied before the first paint so it never flashes open. */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              "try{if(localStorage.getItem('sidebar')==='collapsed')document.documentElement.setAttribute('data-sidebar','collapsed')}catch(e){}",
          }}
        />
        <ErrorReporter />
        <ThemeInitializer />
        <AuthProvider>{children}</AuthProvider>
      </body>
    </html>
  );
}
