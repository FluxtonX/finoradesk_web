import type { NextConfig } from "next";
// Content-Security-Policy without nonces keeps static pages static (Next.js CSP guide).
// Browser network access is limited to this app and the configured Supabase project.
function contentSecurityPolicy() {
  const dev = process.env.NODE_ENV === "development";
  const connect = ["'self'"];
  try {
    const supabase = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "");
    connect.push(supabase.origin);
    if (supabase.protocol === "https:") connect.push(`wss://${supabase.host}`);
  } catch {
    /* Supabase not configured: the app shows its setup state. */
  }
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "font-src 'self'",
    `connect-src ${connect.join(" ")}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}
const config: NextConfig = {
  poweredByHeader: false,
  turbopack: { root: process.cwd() },
  // CSV imports send up to 2 MB of mapped cells; stays below Vercel's 4.5 MB request cap.
  experimental: { serverActions: { bodySizeLimit: "4mb" } },
  outputFileTracingIncludes: {
    "/workspace/invoices/*/pdf": ["./assets/fonts/*"],
    "/api/jobs/invoice-delivery": ["./assets/fonts/*"],
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          {
            key: "Content-Security-Policy",
            value: contentSecurityPolicy(),
          },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "DENY" },
          {
            key: "Permissions-Policy",
            value: "camera=(self), microphone=(), geolocation=()",
          },
        ],
      },
    ];
  },
};
export default config;
