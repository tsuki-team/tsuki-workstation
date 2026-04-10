/** @type {import('next').NextConfig} */

// NEXT_STATIC_EXPORT=1  → genera out/ estático (para ide-server / Docker)
// (vacío)               → servidor Next.js normal (para dev / demo web directa)
const isStaticExport = process.env.NEXT_STATIC_EXPORT === '1'

const nextConfig = {
  ...(isStaticExport ? {
    output: 'export',
    trailingSlash: true,
    images: { unoptimized: true },
  } : {}),
  env: {
    TSUKI_TARGET: 'web',
  },
  webpack(config) {
    config.module.rules.push({
      test: /\.tsuki-circuit$/,
      type: 'json',
    });
    return config
  },
}

module.exports = nextConfig
