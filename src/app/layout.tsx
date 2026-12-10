import type { Metadata, Viewport } from "next";
import { BRAND, COLORS } from "@config/brand";
import { fontVariables } from "./fonts";
import "./globals.css";

export const metadata: Metadata = {
  title: `${BRAND.name} | ${BRAND.platform}`,
  description: BRAND.tagline,
};

export const viewport: Viewport = {
  themeColor: COLORS.bg,
  colorScheme: "dark",
};

/**
 * One root layout for every page. The booth screen adds its own rem scaling
 * (see BoothScale). The 404 page keeps the normal 16px rem.
 */
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={fontVariables}>
      <body>{children}</body>
    </html>
  );
}
