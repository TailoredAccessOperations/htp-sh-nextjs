/**
 * Generic page module for simple pages
 * Provides basic initialization for pages without complex features
 */

import { HTPCore } from '../core/core.js';

HTPCore.registerFeature('matrix', {
  async init(element) {
    console.log('[HTP Generic] Initializing matrix rain');
    await initMatrix(element);
  }
});

async function initMatrix(container) {
  const canvas = container;
  if (!canvas || canvas.dataset.matrixInited) return;
  canvas.dataset.matrixInited = 'true';
  
  const ctx = canvas.getContext('2d');
  let width = canvas.width = window.innerWidth;
  let height = canvas.height = window.innerHeight;
  
  const chars = 'HTP_SH_1337_LOL'.split('_');
  const fontSize = 16;
  const columns = Math.floor(width / fontSize);
  const drops = new Array(columns).fill(0);
  
  function draw() {
    ctx.fillStyle = 'rgba(1, 4, 2, 0.1)';
    ctx.fillRect(0, 0, width, height);
    
    ctx.fillStyle = '#4ade80';
    ctx.font = `${fontSize}px "IBM Plex Mono"`;
    
    for (let i = 0; i < drops.length; i++) {
      const char = chars[Math.floor(Math.random() * chars.length)];
      const x = i * fontSize;
      const y = drops[i] * fontSize;
      
      ctx.fillText(char, x, y);
      
      if (y > height && Math.random() > 0.98) {
        drops[i] = 0;
      }
      drops[i]++;
    }
  }
  
  let animationId = requestAnimationFrame(function loop() {
    draw();
    animationId = requestAnimationFrame(loop);
  });
  
  window.addEventListener('resize', () => {
    width = canvas.width = window.innerWidth;
    height = canvas.height = window.innerHeight;
  });
  
  canvas.dataset.cleanup = 'true';
}

console.log('[HTP Generic] Page module loaded');