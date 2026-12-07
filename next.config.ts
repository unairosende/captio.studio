import type { NextConfig } from "next";

/**
 * Who may show a client's review inside their own page: Keweke's portal, which
 * opens it in a frame so the client never leaves it (lib/auth/portal-guest.ts).
 * Anybody else framing it could dress the sheet up as something to click on.
 */
const REVIEW_FRAMERS = [
  "'self'",
  "https://clientes.keweke.com",
  "https://workspace.keweke.com",
  // To try the two together on this machine.
  ...(process.env.NODE_ENV === "production" ? [] : ["http://localhost:*", "http://127.0.0.1:*"]),
].join(" ");

const nextConfig: NextConfig = {
  async headers() {
    return [
      {
        source: "/r/:path*",
        headers: [{ key: "Content-Security-Policy", value: `frame-ancestors ${REVIEW_FRAMERS}` }],
      },
    ];
  },
  /**
   * The legal documents are read from disk at request time, and nothing in the
   * bundle references them by a path the tracer can follow — so without this
   * they are simply absent from the deployment, and only in production.
   */
  outputFileTracingIncludes: {
    "/{terms,privacy,dpa,subprocessors}": ["./docs/legal/*.md"],
    "/sitemap.xml": ["./docs/legal/*.md"],
  },
};

export default nextConfig;
