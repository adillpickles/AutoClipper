import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  // Enabled by the desktop packaging script so the installed app runs with `node server.js`
  // without compiling pages on first launch (#70).
  ...(process.env.AUTOCLIPPER_STANDALONE === "1"
    ? {
        output: "standalone" as const,
        env: { NEXT_PUBLIC_DESKTOP_APP: "1" },
      }
    : {}),
  // The results page shows a job's progress too (#264), so the old progress URL opens it.
  async redirects() {
    return [
      {
        source: "/jobs/:jobId",
        destination: "/jobs/:jobId/results",
        permanent: false,
      },
    ];
  },
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
