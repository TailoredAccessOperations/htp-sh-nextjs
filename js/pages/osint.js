/**
 * OSINT page module
 * Handles image analysis, EXIF extraction, geolocation
 */

import { HTPCore } from '../core/core.js';

HTPCore.registerFeature('osint-map', {
  async init(element) {
    console.log('[HTP OSINT] Initializing OSINT map');
    await initOSINTMap(element);
  }
});

HTPCore.registerFeature('osint-matrix', {
  async init(element) {
    console.log('[HTP OSINT] Initializing OSINT matrix');
    await initOSINTMatrix(element);
  }
});

async function initOSINTMap(container) {
  const dropZone = document.getElementById('drop-zone');
  const fileInput = document.getElementById('file-input');
  const dropZoneBtn = document.getElementById('drop-zone-btn');
  const urlInput = document.getElementById('url-input');
  const urlSubmit = document.getElementById('url-submit');
  const uploadStatus = document.getElementById('upload-status');
  const resultsRoot = document.getElementById('results-root');
  const resultImgbox = document.getElementById('result-imgbox');
  const resultMeta = document.getElementById('result-meta');
  const resultCandidates = document.getElementById('result-candidates');
  const resultMap = document.getElementById('result-map');
  
  if (!dropZone) return;
  
  let currentImageBlob = null;
  let currentImageUrl = null;
  
  // Drop zone handlers
  dropZoneBtn?.addEventListener('click', () => fileInput?.click());
  
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('dragover');
  });
  
  dropZone.addEventListener('dragleave', () => {
    dropZone.classList.remove('dragover');
  });
  
  dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropZone.classList.remove('dragover');
    
    const file = e.dataTransfer.files[0];
    if (file && file.type.startsWith('image/')) {
      await processImageFile(file);
    }
  });
  
  fileInput?.addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (file) await processImageFile(file);
  });
  
  urlSubmit?.addEventListener('click', async () => {
    const url = urlInput?.value.trim();
    if (url && isValidUrl(url)) {
      await processImageUrl(url);
    }
  });
  
  async function processImageFile(file) {
    if (file.size > 50 * 1024 * 1024) {
      showStatus('File too large (max 50MB)', 'error');
      return;
    }
    
    showStatus('Processing image…', 'info');
    currentImageBlob = file;
    currentImageUrl = URL.createObjectURL(file);
    
    try {
      await analyzeImage(currentImageBlob);
    } catch (error) {
      showStatus(`Error: ${error.message}`, 'error');
    }
  }
  
  async function processImageUrl(url) {
    showStatus('Fetching image…', 'info');
    
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error('Failed to fetch image');
      
      const blob = await response.blob();
      currentImageBlob = blob;
      currentImageUrl = URL.createObjectURL(blob);
      
      await analyzeImage(blob);
    } catch (error) {
      showStatus(`Error: ${error.message}`, 'error');
    }
  }
  
  async function analyzeImage(blob) {
    showStatus('Extracting metadata…', 'info');
    
    // Create form data for API
    const formData = new FormData();
    formData.append('file', blob);
    
    try {
      const response = await fetch('/api/osint/analyze', {
        method: 'POST',
        body: formData
      });
      
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.message || 'Analysis failed');
      }
      
      const data = await response.json();
      showStatus('Analysis complete', 'ok');
      displayResults(data);
    } catch (error) {
      showStatus(`Error: ${error.message}`, 'error');
      console.error('[HTP OSINT] Analysis failed:', error);
    }
  }
  
  function displayResults(data) {
    if (!resultsRoot) return;
    resultsRoot.hidden = false;
    
    // Image preview
    if (resultImgbox && currentImageUrl) {
      resultImgbox.innerHTML = `<img src="${currentImageUrl}" alt="Analyzed image" loading="lazy">`;
    }
    
    // Metadata
    if (resultMeta && data.metadata) {
      const meta = data.metadata;
      resultMeta.innerHTML = `
        <div class="meta-item"><span class="label">Format</span><span class="value">${meta.format || 'Unknown'}</span></div>
        <div class="meta-item"><span class="label">Dimensions</span><span class="value">${meta.width || '?'} × ${meta.height || '?'}</span></div>
        <div class="meta-item"><span class="label">File size</span><span class="value">${HTPCore.formatBytes(meta.size || 0)}</span></div>
        <div class="meta-item"><span class="label">Color space</span><span class="value">${meta.colorSpace || 'Unknown'}</span></div>
        <div class="meta-item"><span class="label">Has EXIF</span><span class="value">${meta.hasExif ? 'Yes' : 'No'}</span></div>
        <div class="meta-item"><span class="label">Has GPS</span><span class="value">${meta.hasGps ? 'Yes' : 'No'}</span></div>
        ${meta.exif ? Object.entries(meta.exif).map(([k, v]) => `
          <div class="meta-item"><span class="label">${k}</span><span class="value">${v}</span></div>
        `).join('') : ''}
      `;
    }
    
    // Candidates
    if (resultCandidates && data.candidates) {
      resultCandidates.innerHTML = data.candidates.map((candidate, i) => `
        <div class="candidate">
          <div class="candidate-header">
            <span class="candidate-name">#${i + 1} ${candidate.name || 'Unnamed location'}</span>
            <span class="candidate-score">${(candidate.confidence * 100).toFixed(1)}%</span>
          </div>
          <div class="candidate-details">
            ${candidate.lat ? `<div><span class="label">Lat</span><span class="value">${candidate.lat.toFixed(6)}</span></div>` : ''}
            ${candidate.lon ? `<div><span class="label">Lon</span><span class="value">${candidate.lon.toFixed(6)}</span></div>` : ''}
            ${candidate.distance ? `<div><span class="label">Distance</span><span class="value">${candidate.distance.toFixed(1)} km</span></div>` : ''}
            ${candidate.tags ? `<div><span class="label">Tags</span><span class="value">${candidate.tags.join(', ')}</span></div>` : ''}
          </div>
        </div>
      `).join('');
    }
    
    // Map - would integrate with Leaflet or similar
    if (resultMap && data.candidates && data.candidates.length > 0) {
      const primary = data.candidates[0];
      resultMap.innerHTML = `
        <div style="display: flex; align-items: center; justify-content: center; height: 100%; background: var(--bg1); color: var(--muted); font-family: var(--font-mono);">
          Map centered on ${primary.lat?.toFixed(4) || '?'}, ${primary.lon?.toFixed(4) || '?'}<br>
          <small>Integrate Leaflet.js for interactive map</small>
        </div>
      `;
    }
  }
  
  function showStatus(message, type) {
    if (!uploadStatus) return;
    uploadStatus.textContent = message;
    uploadStatus.className = `uploadStatus ${type}`;
  }
  
  function isValidUrl(string) {
    try {
      new URL(string);
      return true;
    } catch {
      return false;
    }
  }
}

async function initOSINTMatrix(container) {
  // Matrix rain for OSINT page
  const canvas = container;
  if (!canvas) return;
  
  const ctx = canvas.getContext('2d');
  let width = canvas.width = window.innerWidth;
  let height = canvas.height = window.innerHeight;
  
  const chars = 'OSINT_GEO_EXIF_META_DATA_SCAN'.split('_');
  const fontSize = 18;
  const columns = Math.floor(width / fontSize);
  const drops = new Array(columns).fill(0);
  
  function draw() {
    ctx.fillStyle = 'rgba(1, 4, 2, 0.1)';
    ctx.fillRect(0, 0, width, height);
    
    ctx.fillStyle = '#67e8f9';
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

console.log('[HTP OSINT] Page module loaded');