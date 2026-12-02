import type { NextConfig } from "next";
import path from "node:path";

// One id per build, shared by the client bundle (NEXT_PUBLIC_BUILD_ID, inlined
// below) and the /api/version route. Next loads this file in more than one
// process during `next build`, so the id is stored in process.env on first load;
// child workers inherit it. Dev uses a constant.
const isDev = process.env.NODE_ENV !== "production";
process.env.ACT_BUILD_ID ??= isDev
  ? "dev"
  : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const buildId = process.env.ACT_BUILD_ID;

const nextConfig: NextConfig = {
  generateBuildId: async () => buildId,
  env: { NEXT_PUBLIC_BUILD_ID: buildId },
  reactStrictMode: true,
  // Set only by the Docker build (infra/Dockerfile.web) to save a minute per deploy.
  typescript: { ignoreBuildErrors: process.env.NEXT_SKIP_TYPECHECK === "1" },
  // Standalone server bundle for the Docker image (infra/Dockerfile.web).
  output: "standalone",
  outputFileTracingRoot: path.resolve(__dirname),
  outputFileTracingIncludes: {
    "/api/documents/employee-handbook": ["./private-documents/2026_Handbook_Revised.pdf"],
  },
  // Pin Turbopack's workspace root to this app — silences the lockfile warning
  // when developing inside a parent that has its own package-lock.json.
  turbopack: {
    root: path.resolve(__dirname),
  },
  // Avoid bundling the heavy Prisma binary into route bundles.
  // pdfjs-dist loads its worker file at runtime; bundling it breaks that
  // lookup (pay stub auto-read and hire-packet PDF text both failed).
  // The worker sibling is copied in infra/Dockerfile.web — do not use
  // outputFileTracingIncludes for it; that can leave a broken package tree
  // that shadows the real pdfjs-dist and breaks resolution.
  serverExternalPackages: ["@prisma/client", "pdfjs-dist"],
  experimental: {
    // File uploads travel through server actions; default is 1 MB. Per-file
    // limits are enforced in lib/upload-validation.ts.
    serverActions: { bodySizeLimit: "60mb" },
    // The proxy buffers request bodies and cuts them at 10 MB by default, so
    // uploads between 10 MB and the per-file limits broke with "Unexpected end
    // of form". Keep this equal to the server action limit.
    proxyClientMaxBodySize: "60mb",
    // Reuse compiled output between Docker builds (BuildKit cache mount).
    turbopackFileSystemCacheForBuild: process.env.NEXT_FS_CACHE === "1",
  },
  poweredByHeader: false,
  async headers() {
    // Security headers for every response. Notes:
    //  - No full CSP on purpose: Next.js injects inline bootstrap scripts and the
    //    pdf.js worker/avatars (api.dicebear.com) need tuning; a wrong CSP breaks
    //    the app. Only `frame-ancestors` is set (clickjacking), which cannot
    //    affect script/style loading. File downloads add their own sandbox CSP
    //    (lib/upload-validation.ts downloadHeaders).
    //  - Nothing in the app is iframed (verified by grep), so SAMEORIGIN is safe.
    //  - Mic/geolocation are unused; clipboard-write IS used (copy-link buttons)
    //    so it is not restricted. Camera is blocked everywhere EXCEPT the kiosk
    //    (punch photos): the second rule below matches later, and when two rules
    //    set the same key the last one wins (Next docs, "Header Overriding").
    //  - HSTS is set by Caddy (infra/Caddyfile), which terminates TLS.
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'self'" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
          },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
        ],
      },
      {
        // Same policy as above, but the kiosk may use its own camera.
        source: "/kiosk/:path*",
        headers: [
          {
            key: "Permissions-Policy",
            value: "camera=(self), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
          },
        ],
      },
    ];
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "api.dicebear.com",
      },
    ],
  },
};

export default nextConfig;
