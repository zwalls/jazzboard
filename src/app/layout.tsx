import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";

import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL("https://jazzboard-rho.vercel.app"),
  applicationName: "Jazzboard",
  title: {
    default: "Jazzboard — Think together, live",
    template: "%s · Jazzboard",
  },
  description:
    "A shared architecture canvas where people and their own AI collaborators diagram and edit together in real time through the visual UI, browser WebMCP, or optional room-scoped remote MCP.",
  openGraph: {
    type: "website",
    siteName: "Jazzboard",
    title: "Jazzboard — Think together, live",
    description:
      "A private multiplayer architecture canvas where people and their own agents collaborate through browser WebMCP or optional room-scoped remote MCP.",
    url: "/",
  },
  robots: {
    index: true,
    follow: true,
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#f7f8fc",
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en">
      <head>
        <link href="/llms.txt" rel="describedby" type="text/plain" />
        <link href="/agent-guide.md" rel="help" type="text/markdown" />
      </head>
      <body>{children}</body>
    </html>
  );
}
