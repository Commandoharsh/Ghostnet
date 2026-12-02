import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "GhostNet — The Night Watch Network",
  description: "Offline-first resilient emergency communications, Halloween edition.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
