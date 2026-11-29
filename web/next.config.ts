import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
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
