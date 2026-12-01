import type { NextConfig } from "next";

const config: NextConfig = {
  compress: false,
  output: "standalone",
  poweredByHeader: false,
};

export default config;
