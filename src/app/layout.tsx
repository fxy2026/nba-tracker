import type { Metadata, Viewport } from "next";
import { Fira_Sans, Fira_Code } from "next/font/google";
import "./globals.css";
import Navbar from "@/components/Navbar";
import SkipToContent from "@/components/SkipToContent";
import MobileNav from "@/components/MobileNav";
import BackToTop from "@/components/BackToTop";
import SiteFooter from "@/components/SiteFooter";
import InstallPrompt from "@/components/InstallPrompt";
import OnlineStatus from "@/components/OnlineStatus";
import WebVitalsReporter from "@/components/WebVitalsReporter";
import VercelAnalytics from "@/components/VercelAnalytics";
import SwRegister from "@/components/SwRegister";
import { LocaleProvider } from "@/components/LocaleProvider";
import { ToastProvider } from "@/components/ToastProvider";
import ThemeScript from "@/components/ThemeScript";
import SpeculationRules from "@/components/SpeculationRules";
import { getLocale } from "@/lib/locale";
import { getTranslations } from "@/locales";
import { isVercelAnalyticsProduction } from "@/lib/vercel-analytics";

// Audit 2026-07-08 (batch-1 font trim): every loaded weight has real sans
// usage — 300 on big stat numerals (TodayStars/streaks/by-country), 400 as
// the body default, 500 via 200+ font-medium, 600 via font-semibold plus the
// globals.css h1 rule, 700 via 300+ font-bold. Nothing safe to cut. The
// fontWeight 200/800 in SVG charts and OG images render synthetic/own fonts
// and were never served from here.
const firaSans = Fira_Sans({
  variable: "--font-geist-sans",
  weight: ["300", "400", "500", "600", "700"],
  subsets: ["latin"],
  display: "swap",
});

const firaCode = Fira_Code({
  variable: "--font-geist-mono",
  // Audit (260 font-mono usages): font-light is used 90x (was falling back to
  // 400 = faux-light, looked slightly wrong). font-normal 400 was used 1x
  // and is dropped. Net same byte budget, better fidelity on the light
  // tabular numbers all over the dashboard.
  weight: ["300", "500", "600", "700"],
  subsets: ["latin"],
  display: "swap",
});

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getLocale();
  const t = getTranslations(locale);
  return {
    title: {
      default: t.meta.siteTitle,
      template: t.meta.siteTitleTemplate,
    },
    description: t.meta.siteDescription,
    manifest: "/manifest.json",
    appleWebApp: {
      capable: true,
      statusBarStyle: "black-translucent",
      title: "NBA Tracker",
    },
    openGraph: {
      title: t.meta.ogTitle,
      description: t.meta.ogDescription,
      siteName: "NBA Tracker",
      url: "https://nba.xpy.me",
      locale: locale === "zh" ? "zh_CN" : "en_US",
      alternateLocale: locale === "zh" ? ["en_US"] : ["zh_CN"],
      type: "website",
    },
    twitter: {
      card: "summary_large_image",
      title: "NBA Tracker",
      description: t.meta.twitterDescription,
    },
    robots: {
      index: true,
      follow: true,
    },
    metadataBase: new URL("https://nba.xpy.me"),
  };
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  // System-aware theme color — ThemeScript can still override at first paint
  // (per stored preference), but this is the right default before its JS runs.
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#060912" },
    { media: "(prefers-color-scheme: light)", color: "#F8FAFC" },
  ],
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const locale = await getLocale();
  const t = getTranslations(locale);
  const analyticsEnabled = isVercelAnalyticsProduction(process.env.NODE_ENV, process.env.VERCEL_ENV);

  return (
    <html
      lang={locale === "zh" ? "zh-CN" : "en"}
      className={`${firaSans.variable} ${firaCode.variable} h-full antialiased`}
      suppressHydrationWarning
    >
      <head>
        <ThemeScript />
        <SpeculationRules />
        {/* Warm up the connection to cdn.nba.com before the first <img>
            request — team logos + headshots ship from here. <img> defaults
            to no-CORS, so preconnect must be plain (without crossOrigin) for
            the browser to match it; the earlier crossOrigin="anonymous"
            variant was sitting unused (PSI flagged "未使用的 preconnect"). */}
        <link rel="preconnect" href="https://cdn.nba.com" />
        <link rel="dns-prefetch" href="https://cdn.nba.com" />
      </head>
      <body className="app-shell min-h-full flex flex-col">
        {/* Scroll-driven progress indicator — pure CSS, no JS listener */}
        <div className="scroll-progress-rail" aria-hidden="true" />
        <LocaleProvider initialLocale={locale}>
          <ToastProvider>
          {/* Skip to main content for accessibility */}
          <SkipToContent>
            {t.nav.skipToContent}
          </SkipToContent>
          <script
            type="application/ld+json"
            dangerouslySetInnerHTML={{
              __html: JSON.stringify([
                {
                  "@context": "https://schema.org",
                  "@type": "WebApplication",
                  name: "NBA Tracker",
                  description: t.meta.siteDescription,
                  applicationCategory: "SportsApplication",
                  operatingSystem: "Any",
                  offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
                  author: { "@type": "Person", name: "FXY", url: "https://www.xpy.me" },
                },
                // WebSite + SearchAction — eligible for the Google "sitelinks
                // search box" treatment in SERP, letting users search the
                // site directly from search results.
                {
                  "@context": "https://schema.org",
                  "@type": "WebSite",
                  name: "NBA Tracker",
                  url: "https://nba.xpy.me",
                  potentialAction: {
                    "@type": "SearchAction",
                    target: {
                      "@type": "EntryPoint",
                      urlTemplate: "https://nba.xpy.me/search?q={search_term_string}",
                    },
                    "query-input": "required name=search_term_string",
                  },
                },
              ]),
            }}
          />
          <Navbar />
          {/* Keep the late return in native Tab order without making main its fixed-position container. */}
          <div id="late-official-return-root" className="contents" />
          <main id="main-content" tabIndex={-1} className="flex-1 relative">
            {/* Global aurora mesh — visible behind every page, gives glass tiles something to refract.
                Perf: changed from `fixed` (composites with every scroll on slow GPUs) to a static
                absolute element scoped to top 70vh so the browser can paint it once and forget. */}
            <div
              aria-hidden="true"
              className="absolute inset-x-0 top-0 h-[70vh] bg-mesh-aurora pointer-events-none -z-10"
              style={{ willChange: "auto" }}
            />
            {children}
          </main>
          <BackToTop />
          <SiteFooter />
          <MobileNav />
          <InstallPrompt />
          <OnlineStatus />
          <WebVitalsReporter />
          {analyticsEnabled && <VercelAnalytics />}
          <SwRegister />
          </ToastProvider>
        </LocaleProvider>
      </body>
    </html>
  );
}
