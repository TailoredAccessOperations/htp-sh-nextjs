/**
 * Site versions manifest
 * Injected into pages via <meta name="htp-site-versions">
 * This file is generated at build time
 */

(function() {
  'use strict';
  
  // Version info - updated at build time
  const siteVersions = {
    version: '1.0.0',
    buildTime: new Date().toISOString(),
    gitCommit: 'unknown',
    pages: {
      '/': 'home',
      '/money/': 'money',
      '/osint/': 'osint',
      '/chat/': 'chat',
      '/maps/': 'maps',
      '/place/': 'place',
      '/directions/': 'directions',
      '/linux/': 'linux',
      '/spy-kids/': 'spy-kids',
      '/love/': 'love',
      '/waf/': 'waf',
      '/lulz/': 'lulz',
      '/1.3.3.7/': '1337',
      '/live/': 'live',
      '/profiles/': 'profiles',
      '/malware/': 'malware',
      '/ai-elements/': 'ai',
      '/money/pixelman/': 'pixelman',
      '/money/pixelman/web/': 'pixelman-web',
      '/money/pixelman/pi.htp.sh/': 'pixelman-pi-htp-sh',
      '/money/pixelman/pi.htp.sh/worker/public/': 'pixelman-worker-public',
      '/money/pixelman/projects/btc-mempool/static/': 'btc-mempool',
      '/money/pixelman/projects/btc-mempool/static/akula_math/': 'akula-math',
    },
    hosts: {
      'htp.sh': 'primary',
      'cf.htp.sh': 'cloudflare',
      'vercel.htp.sh': 'vercel',
      'gh.htp.sh': 'github-pages',
    },
  };
  
  // Expose globally
  window.HTPSiteVersions = siteVersions;
  
  // Also expose as JSON endpoint
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = siteVersions;
  }
})();