import type { Metadata } from "next";
import "./globals.css";
export const metadata: Metadata = {
  title: "GhostNet — Haunted Mesh Console",
  description: "Offline-first decentralized mesh network console",
};
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
