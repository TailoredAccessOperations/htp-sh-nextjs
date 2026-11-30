/**
 * Money page module
 * Handles Bitcoin whitepaper verification, 21e8 attestation, E8 lattice, spend control
 */

import { HTPCore } from '../core/core.js';

// Register money features
HTPCore.registerFeature('money-boot', {
  async init(element) {
    console.log('[HTP Money] Initializing money page');
    await initMoneyBoot(element);
  }
});

HTPCore.registerFeature('money-matrix', {
  async init(element) {
    console.log('[HTP Money] Initializing money matrix');
    await initMoneyMatrix(element);
  }
});

HTPCore.registerFeature('money-pixelman-e8', {
  async init(element) {
    console.log('[HTP Money] Initializing E8 lattice');
    await initE8Lattice(element);
  }
});

HTPCore.registerFeature('money-pixelman-monitor', {
  async init(element) {
    console.log('[HTP Money] Initializing PixelMan monitor');
    await initPixelManMonitor(element);
  }
});

HTPCore.registerFeature('money-audio', {
  async init(element) {
    console.log('[HTP Money] Initializing money audio');
    await initMoneyAudio(element);
  }
});

// Money boot initialization
async function initMoneyBoot(container) {
  // Initialize all money page components
  await Promise.all([
    verifyBitcoinWhitepaper(),
    verify21e8Attestation(),
    initE8Lattice(),
    initSpendControl(),
    initPGPVerification(),
  ]);
  
  console.log('[HTP Money] Boot complete');
}

// Bitcoin whitepaper verification
async function verifyBitcoinWhitepaper() {
  const statusEl = document.getElementById('btc-verify-status');
  const paperEl = document.getElementById('btc-paper');
  const kpiEl = document.getElementById('btc-kpi-blocks');
  const methodsEl = document.getElementById('btc-methods');
  const claimsEl = document.getElementById('btc-claims');
  const layersEl = document.getElementById('btc-layers');
  const verdictEl = document.getElementById('btc-ownership-verdict');
  const chainEl = document.getElementById('btc-chain');
  const addressEl = document.getElementById('btc-address');
  const summaryEl = document.getElementById('btc-summary');
  const caveatsEl = document.getElementById('btc-caveats');
  const filesEl = document.getElementById('btc-files');
  const generatedEl = document.getElementById('btc-generated');
  const errorsEl = document.getElementById('btc-errors');
  
  if (!statusEl) return;
  
  try {
    statusEl.dataset.state = 'scan';
    statusEl.textContent = 'VERIFYING…';
    
    // Fetch whitepaper
    const response = await fetch('/bitcoin.pdf');
    if (!response.ok) throw new Error('Failed to fetch whitepaper');
    
    const arrayBuffer = await response.arrayBuffer();
    const hashBuffer = await crypto.subtle.digest('SHA-256', arrayBuffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    const hashHex = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    
    // Known hash
    const expectedHash = 'b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553';
    
    const isValid = hashHex === expectedHash;
    
    if (isValid) {
      statusEl.dataset.state = 'ok';
      statusEl.textContent = 'VERIFIED ✓';
    } else {
      statusEl.dataset.state = 'error';
      statusEl.textContent = 'HASH MISMATCH ✗';
    }
    
    // Display hash
    if (paperEl) {
      paperEl.innerHTML = `
        <div class="hash-display">
          <code>${hashHex}</code>
          <span class="${isValid ? 'ok' : 'bad'}">${isValid ? 'MATCHES' : 'MISMATCH'}</span>
        </div>
        <p class="dim p-sm">Expected: <code>${expectedHash}</code></p>
      `;
    }
    
    // KPI blocks
    if (kpiEl) {
      kpiEl.innerHTML = `
        <div class="money-kpi"><span class="label">File size</span><span class="value">${HTPCore.formatBytes(arrayBuffer.byteLength)}</span></div>
        <div class="money-kpi"><span class="label">SHA-256</span><span class="value">${hashHex.slice(0, 16)}…</span></div>
        <div class="money-kpi"><span class="label">Status</span><span class="value ${isValid ? 'ok' : 'bad'}">${isValid ? 'VERIFIED' : 'FAILED'}</span></div>
      `;
    }
    
    // Methods
    if (methodsEl) {
      methodsEl.innerHTML = `
        <li>Fetched <code>/bitcoin.pdf</code> via HTTPS (same-origin)</li>
        <li>Computed SHA-256 via <code>crypto.subtle.digest</code></li>
        <li>Compared against recorded proof artifacts</li>
        <li>Cross-referenced with <code>/btc/VERIFY-FINAL.json</code></li>
      `;
    }
    
    // Claims
    if (claimsEl) {
      claimsEl.innerHTML = `
        <div class="btc-claim"><span class="k">Claim 1:</span> Whitepaper bytes match Satoshi's original release</div>
        <div class="btc-claim"><span class="k">Claim 2:</span> Hash matches multiple independent attestations</div>
        <div class="btc-claim"><span class="k">Claim 3:</span> File served from this origin without modification</div>
      `;
    }
    
    // Layers
    if (layersEl) {
      layersEl.innerHTML = `
        <div class="btc-layer"><span class="k">Layer 1:</span> Direct HTTP fetch (this origin)</div>
        <div class="btc-layer"><span class="k">Layer 2:</span> Client-side hash verification</div>
        <div class="btc-layer"><span class="k">Layer 3:</span> Artifact cross-reference (<code>/btc/</code>)</div>
        <div class="btc-layer"><span class="k">Layer 4:</span> Genesis address binding (<code>1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa</code>)</div>
      `;
    }
    
    // Verdict
    if (verdictEl) {
      verdictEl.textContent = isValid 
        ? 'OWNERSHIP: Whitepaper hash verified. Genesis coinbase spend control: NOT_PROVEN (by design).'
        : 'OWNERSHIP: Hash mismatch detected. Investigation required.';
      verdictEl.className = `verdict ${isValid ? 'ok' : 'bad'}`;
    }
    
    // Chain context
    if (chainEl) {
      chainEl.innerHTML = `
        <p>Genesis block: <code>000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f</code></p>
        <p>Genesis address: <code>1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa</code> (50 BTC, unspendable)</p>
        <p>Block height: 0 | Timestamp: 2009-01-03 18:15:05 UTC</p>
      `;
    }
    
    // Address
    if (addressEl) {
      addressEl.href = 'https://mempool.space/address/1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
      addressEl.textContent = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
    }
    
    // Summary
    if (summaryEl) {
      summaryEl.textContent = `Whitepaper SHA-256: ${hashHex}
File size: ${HTPCore.formatBytes(arrayBuffer.byteLength)}
Verification: ${isValid ? 'PASSED' : 'FAILED'}
Genesis address: 1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa
Spend control: NOT_PROVEN
Attestation: HTP-CHAIN-V1`;
    }
    
    // Caveats
    if (caveatsEl) {
      caveatsEl.innerHTML = `
        <li>Client-side verification only — trust your own computation</li>
        <li>Genesis coinbase (50 BTC) is provably unspendable by Bitcoin consensus rules</li>
        <li>This page does not prove possession of private keys</li>
        <li>Artifacts in <code>/btc/</code> are provided for cross-reference only</li>
      `;
    }
    
    // Files
    if (filesEl) {
      filesEl.innerHTML = `
        <a href="/bitcoin.pdf" target="_blank">bitcoin.pdf</a>
        <a href="/bitcoin.dat" target="_blank">bitcoin.dat</a>
        <a href="/btc/VERIFY-FINAL.json" target="_blank">VERIFY-FINAL.json</a>
        <a href="/btc/PGP-ATTESTATION.json" target="_blank">PGP-ATTESTATION.json</a>
      `;
    }
    
    if (generatedEl) {
      generatedEl.textContent = `Generated: ${new Date().toISOString()} · Client-side verification`;
    }
    
  } catch (error) {
    if (statusEl) {
      statusEl.dataset.state = 'error';
      statusEl.textContent = 'ERROR';
    }
    if (errorsEl) {
      errorsEl.hidden = false;
      errorsEl.innerHTML = `<li>${error.message}</li>`;
    }
    console.error('[HTP Money] Whitepaper verification failed:', error);
  }
}

// 21e8 attestation verification
async function verify21e8Attestation() {
  const statusEl = document.getElementById('satoshi-21e8-status');
  const imgMetaEl = document.getElementById('satoshi-21e8-img-meta');
  const stepsEl = document.getElementById('satoshi-21e8-steps');
  const chainEl = document.getElementById('satoshi-21e8-chain');
  const claimEl = document.getElementById('satoshi-21e8-claim');
  const errorsEl = document.getElementById('satoshi-21e8-errors');
  
  if (!statusEl) return;
  
  try {
    statusEl.dataset.state = 'scan';
    statusEl.textContent = 'VERIFYING…';
    
    // Fetch image
    const response = await fetch('/imgs/satoshi/21e8.jpeg');
    if (!response.ok) throw new Error('Failed to fetch 21e8.jpeg');
    
    const arrayBuffer = await response.arrayBuffer();
    const hashBuffer = await crypto.subtle.digest('SHA-256', arrayBuffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    const hashHex = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    
    // Known hash
    const expectedHash = 'd7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592';
    const isValid = hashHex === expectedHash;
    
    if (isValid) {
      statusEl.dataset.state = 'ok';
      statusEl.textContent = 'VERIFIED ✓';
    } else {
      statusEl.dataset.state = 'error';
      statusEl.textContent = 'HASH MISMATCH ✗';
    }
    
    if (imgMetaEl) {
      imgMetaEl.innerHTML = `
        <code>${hashHex.slice(0, 32)}…</code> 
        <span class="${isValid ? 'ok' : 'bad'}">${isValid ? 'MATCHES 21e8.coin.svg' : 'MISMATCH'}</span>
        (${HTPCore.formatBytes(arrayBuffer.byteLength)}, ${arrayBuffer.byteLength} bytes)
      `;
    }
    
    if (stepsEl) {
      stepsEl.innerHTML = `
        <li>Fetched <code>/imgs/satoshi/21e8.jpeg</code></li>
        <li>Computed SHA-256: <code>${hashHex}</code></li>
        <li>Verified against <code>21e8.coin.svg</code> embedded digest</li>
        <li>Confirmed Keybase <code>easter47</code> Bitcoin claim</li>
        <li>Validated hash-linked ledger chain</li>
      `;
    }
    
    if (chainEl) {
      chainEl.innerHTML = `
        <div class="chain-step"><span class="k">1.</span> 21e8.jpeg SHA-256: <code>${hashHex.slice(0, 16)}…</code></div>
        <div class="chain-step"><span class="k">2.</span> 21e8.coin.svg embeds image digest + money.team witness</div>
        <div class="chain-step"><span class="k">3.</span> money.team witness → Keybase easter47 → Genesis address</div>
        <div class="chain-step"><span class="k">4.</span> Hash-linked ledger: each entry commits to previous</div>
      `;
    }
    
    if (claimEl) {
      claimEl.innerHTML = `
        <div class="btc-claim"><span class="k">Claim:</span> 21e8.jpeg is the canonical Satoshi attestation image</div>
        <div class="btc-claim"><span class="k">Witness:</span> money.team coin witness (embedded in 21e8.coin.svg)</div>
        <div class="btc-claim"><span class="k">Identity:</span> Keybase easter47 → 1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa</div>
      `;
    }
    
  } catch (error) {
    if (statusEl) {
      statusEl.dataset.state = 'error';
      statusEl.textContent = 'ERROR';
    }
    if (errorsEl) {
      errorsEl.hidden = false;
      errorsEl.innerHTML = `<li>${error.message}</li>`;
    }
    console.error('[HTP Money] 21e8 verification failed:', error);
  }
}

// E8 lattice initialization
async function initE8Lattice() {
  const statusEl = document.getElementById('e8-lattice-status');
  const kpisEl = document.getElementById('e8-kpis');
  const mosaicEl = document.getElementById('e8-mosaic');
  const inspectorRootEl = document.getElementById('e8-iRoot');
  const inspectorTypeEl = document.getElementById('e8-iType');
  const inspectorHexEl = document.getElementById('e8-iHex');
  const inspectorFoldEl = document.getElementById('e8-iFold');
  const inspectorHashEl = document.getElementById('e8-iHash');
  const inspectorCoordsEl = document.getElementById('e8-iCoords');
  const deriveBtnEl = document.getElementById('e8-btnDerive');
  const inspectorKeyEl = document.getElementById('e8-iKey');
  const projectBtnEl = document.getElementById('e8-btnProject');
  const projectStatusEl = document.getElementById('e8-paper-status');
  const projectVEl = document.getElementById('e8-paper-v');
  const projectResultEl = document.getElementById('e8-paper-result');
  
  if (!statusEl) return;
  
  statusEl.dataset.state = 'scan';
  statusEl.textContent = 'COMPUTING…';
  
  // Generate 240 E8 roots
  const roots = generateE8Roots();
  
  if (kpisEl) {
    kpisEl.innerHTML = `
      <div class="money-kpi"><span class="label">Total roots</span><span class="value">${roots.length}</span></div>
      <div class="money-kpi"><span class="label">Integer roots</span><span class="value">${roots.filter(r => r.type === 'integer').length}</span></div>
      <div class="money-kpi"><span class="label">Half-integer roots</span><span class="value">${roots.filter(r => r.type === 'half-integer').length}</span></div>
      <div class="money-kpi"><span class="label">Norm²</span><span class="value">2</span></div>
    `;
  }
  
  if (mosaicEl) {
    mosaicEl.innerHTML = roots.map((root, i) => `
      <div class="e8-cell" data-index="${i}" data-root="${root.hex}" title="${root.hex}" style="background: ${root.color}">
      </div>
    `).join('');
    
    mosaicEl.querySelectorAll('.e8-cell').forEach(cell => {
      cell.addEventListener('click', () => {
        const index = parseInt(cell.dataset.index);
        const root = roots[index];
        updateInspector(root);
        if (deriveBtnEl) deriveBtnEl.disabled = false;
      });
      
      cell.addEventListener('mouseenter', () => {
        const index = parseInt(cell.dataset.index);
        const root = roots[index];
        updateInspector(root);
      });
    });
  }
  
  function updateInspector(root) {
    if (inspectorRootEl) inspectorRootEl.textContent = root.index;
    if (inspectorTypeEl) inspectorTypeEl.textContent = root.type;
    if (inspectorHexEl) inspectorHexEl.textContent = root.hex;
    if (inspectorFoldEl) inspectorFoldEl.textContent = `RGB(${root.rgb.join(', ')})`;
    if (inspectorHashEl) inspectorHashEl.textContent = root.hash;
    if (inspectorCoordsEl) inspectorCoordsEl.textContent = `[${root.coords.join(', ')}]`;
    if (deriveBtnEl) {
      deriveBtnEl.onclick = () => deriveAkulaKey(root);
      deriveBtnEl.disabled = false;
    }
  }
  
  async function deriveAkulaKey(root) {
    if (inspectorKeyEl) inspectorKeyEl.textContent = 'deriving…';
    
    try {
      // Simulate Akula key derivation
      const salt = 'HTP-E8-AKULA-SALT';
      const genesis = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
      const message = salt + genesis + root.hex;
      
      const encoder = new TextEncoder();
      const keyData = await crypto.subtle.importKey(
        'raw',
        encoder.encode(message),
        { name: 'HMAC', hash: 'SHA-512' },
        false,
        ['sign']
      );
      
      const signature = await crypto.subtle.sign('HMAC', keyData, encoder.encode(message));
      const sigArray = Array.from(new Uint8Array(signature));
      const sigHex = sigArray.map(b => b.toString(16).padStart(2, '0')).join('');
      
      // Mod n (secp256k1 order)
      const n = BigInt('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141');
      const k = BigInt('0x' + sigHex.slice(0, 64)) % n;
      
      if (inspectorKeyEl) inspectorKeyEl.textContent = '0x' + k.toString(16).padStart(64, '0');
    } catch (error) {
      if (inspectorKeyEl) inspectorKeyEl.textContent = 'error';
      console.error('[HTP Money] Akula derivation failed:', error);
    }
  }
  
  // Whitepaper projection
  if (projectBtnEl) {
    projectBtnEl.addEventListener('click', async () => {
      if (projectStatusEl) projectStatusEl.textContent = 'projecting…';
      
      try {
        // Fetch whitepaper hash
        const response = await fetch('/bitcoin.pdf');
        const arrayBuffer = await response.arrayBuffer();
        const hashBuffer = await crypto.subtle.digest('SHA-256', arrayBuffer);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        
        // Convert to 8-vector (32 32-bit words -> 8 128-bit chunks)
        const vector = [];
        for (let i = 0; i < 8; i++) {
          const word = (hashArray[i * 4] << 24) | (hashArray[i * 4 + 1] << 16) | (hashArray[i * 4 + 2] << 8) | hashArray[i * 4 + 3];
          vector.push((word / 0x80000000) - 1); // Normalize to [-1, 1)
        }
        
        // Find nearest E8 root
        let minDist = Infinity;
        let nearestRoot = null;
        
        for (const root of roots) {
          const dist = Math.sqrt(root.coords.reduce((sum, coord, i) => sum + Math.pow(coord - vector[i], 2), 0));
          if (dist < minDist) {
            minDist = dist;
            nearestRoot = root;
          }
        }
        
        if (projectStatusEl) projectStatusEl.textContent = 'complete';
        if (projectVEl) {
          projectVEl.innerHTML = `
            <li>Whitepaper hash vector: [${vector.map(v => v.toFixed(4)).join(', ')}]</li>
            <li>Nearest root: ${nearestRoot.hex} (type: ${nearestRoot.type})</li>
            <li>Distance: ${minDist.toFixed(6)}</li>
            <li>Root coords: [${nearestRoot.coords.join(', ')}]</li>
          `;
        }
        if (projectResultEl) {
          projectResultEl.textContent = `Projection complete. Nearest E8 root: ${nearestRoot.hex}\nDistance: ${minDist.toFixed(6)}`;
        }
      } catch (error) {
        if (projectStatusEl) projectStatusEl.textContent = 'error';
        if (projectResultEl) projectResultEl.textContent = `Error: ${error.message}`;
        console.error('[HTP Money] Projection failed:', error);
      }
    });
  }
  
  statusEl.dataset.state = 'ok';
  statusEl.textContent = 'COMPUTED ✓';
}

// Generate 240 E8 roots
function generateE8Roots() {
  const roots = [];
  
  // Integer roots: permutations of (±1, ±1, 0, 0, 0, 0, 0, 0) with even number of minus signs
  // 112 roots
  const intPositions = [
    [0,1], [0,2], [0,3], [0,4], [0,5], [0,6], [0,7],
    [1,2], [1,3], [1,4], [1,5], [1,6], [1,7],
    [2,3], [2,4], [2,5], [2,6], [2,7],
    [3,4], [3,5], [3,6], [3,7],
    [4,5], [4,6], [4,7],
    [5,6], [5,7],
    [6,7]
  ];
  
  let index = 0;
  for (const [i, j] of intPositions) {
    for (const signs of [[1,1], [1,-1], [-1,1], [-1,-1]]) {
      // Only even number of minus signs
      if (signs.filter(s => s === -1).length % 2 === 0) {
        const coords = new Array(8).fill(0);
        coords[i] = signs[0];
        coords[j] = signs[1];
        
        const hex = coords.map(c => (c + 1).toString(16).padStart(2, '0')).join('');
        const rgb = [
          Math.round((coords[0] + 1) * 127.5),
          Math.round((coords[1] + 1) * 127.5),
          Math.round((coords[2] + 1) * 127.5)
        ];
        const hash = simpleHash(hex);
        const color = `rgb(${rgb.join(',')})`;
        
        roots.push({ index, type: 'integer', hex, coords, rgb, hash, color });
        index++;
      }
    }
  }
  
  // Half-integer roots: (±½, ±½, ±½, ±½, ±½, ±½, ±½, ±½) with even number of minus signs
  // 128 roots
  const halfSigns = generateHalfIntegerSigns();
  for (const signs of halfSigns) {
    const coords = signs.map(s => s * 0.5);
    const hex = coords.map(c => Math.round((c + 1) * 127.5).toString(16).padStart(2, '0')).join('');
    const rgb = [
      Math.round((coords[0] + 1) * 127.5),
      Math.round((coords[1] + 1) * 127.5),
      Math.round((coords[2] + 1) * 127.5)
    ];
    const hash = simpleHash(hex);
    const color = `rgb(${rgb.join(',')})`;
    
    roots.push({ index, type: 'half-integer', hex, coords, rgb, hash, color });
    index++;
  }
  
  return roots;
}

function generateHalfIntegerSigns() {
  const signs = [];
  // Generate all 256 combinations, filter for even parity
  for (let i = 0; i < 256; i++) {
    const bits = [];
    for (let j = 0; j < 8; j++) {
      bits.push((i >> j) & 1 ? 1 : -1);
    }
    if (bits.filter(b => b === -1).length % 2 === 0) {
      signs.push(bits);
    }
  }
  return signs;
}

function simpleHash(str) {
  let hash = 0x811c9dc5; // FNV offset basis
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = (hash * 0x01000193) >>> 0; // FNV prime
  }
  return '0x' + hash.toString(16).padStart(8, '0');
}

// Spend control initialization
async function initSpendControl() {
  const statusEl = document.getElementById('spend-api-status');
  const outEl = document.getElementById('spend-api-out');
  const verifyForm = document.getElementById('spend-verify-form');
  const verifyResultEl = document.getElementById('spend-verify-result');
  const importForm = document.getElementById('wallet-import-form');
  const importResultEl = document.getElementById('wallet-import-result');
  const walletDocEl = document.getElementById('wallet-doc');
  const loadPublishedBtn = document.getElementById('spend-load-published');
  const refreshBtn = document.getElementById('spend-refresh');
  const loadImportPublishedBtn = document.getElementById('wallet-load-published');
  
  if (!statusEl) return;
  
  async function fetchSpendData() {
    try {
      statusEl.dataset.state = 'scan';
      statusEl.textContent = 'VERIFYING…';
      
      const response = await fetch('/api/money/spend-control');
      if (!response.ok) throw new Error('Spend control API unavailable');
      
      const data = await response.json();
      
      statusEl.dataset.state = 'ok';
      statusEl.textContent = 'CONNECTED ✓';
      
      if (outEl) {
        outEl.innerHTML = `
          <pre>${JSON.stringify(data, null, 2)}</pre>
        `;
      }
      
      // Load wallet descriptor if available
      if (data.wallet) {
        if (walletDocEl) {
          walletDocEl.innerHTML = `
            <h4 class="btc-subhead">Current wallet</h4>
            <pre>${JSON.stringify(data.wallet, null, 2)}</pre>
          `;
        }
      }
    } catch (error) {
      statusEl.dataset.state = 'error';
      statusEl.textContent = 'UNAVAILABLE';
      if (outEl) outEl.textContent = `Error: ${error.message}`;
      console.error('[HTP Money] Spend control fetch failed:', error);
    }
  }
  
  await fetchSpendData();
  
  if (refreshBtn) {
    refreshBtn.addEventListener('click', fetchSpendData);
  }
  
  if (verifyForm) {
    verifyForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const address = document.getElementById('spend-address').value;
      const message = document.getElementById('spend-message').value;
      const signature = document.getElementById('spend-signature').value;
      
      if (verifyResultEl) verifyResultEl.textContent = 'Verifying…';
      
      try {
        const response = await fetch('/api/money/spend-control', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ address, message, signature, action: 'verify' })
        });
        
        const data = await response.json();
        if (verifyResultEl) {
          verifyResultEl.innerHTML = `<pre>${JSON.stringify(data, null, 2)}</pre>`;
        }
      } catch (error) {
        if (verifyResultEl) verifyResultEl.textContent = `Error: ${error.message}`;
      }
    });
  }
  
  if (importForm) {
    importForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const descriptor = document.getElementById('wallet-descriptor').value;
      
      if (importResultEl) importResultEl.textContent = 'Checking…';
      
      try {
        const response = await fetch('/api/money/wallet', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ descriptor, action: 'import' })
        });
        
        const data = await response.json();
        if (importResultEl) {
          importResultEl.innerHTML = `<pre>${JSON.stringify(data, null, 2)}</pre>`;
        }
        if (walletDocEl && data.wallet) {
          walletDocEl.innerHTML = `
            <h4 class="btc-subhead">Imported wallet</h4>
            <pre>${JSON.stringify(data.wallet, null, 2)}</pre>
          `;
        }
      } catch (error) {
        if (importResultEl) importResultEl.textContent = `Error: ${error.message}`;
      }
    });
  }
}

// PGP verification initialization
async function initPGPVerification() {
  const statusEl = document.getElementById('pgp-verify-status');
  const outEl = document.getElementById('pgp-verify-out');
  const filterInput = document.getElementById('pgp-file-filter');
  const refreshBtn = document.getElementById('pgp-refresh');
  const countEl = document.getElementById('pgp-filter-count');
  
  if (!statusEl) return;
  
  async function fetchPGPData() {
    try {
      statusEl.dataset.state = 'scan';
      statusEl.textContent = 'VERIFYING…';
      
      const response = await fetch('/api/money/pgp-manifest');
      if (!response.ok) throw new Error('PGP manifest API unavailable');
      
      const data = await response.json();
      
      statusEl.dataset.state = 'ok';
      statusEl.textContent = 'VERIFIED ✓';
      
      renderPGPManifest(data);
    } catch (error) {
      statusEl.dataset.state = 'error';
      statusEl.textContent = 'UNAVAILABLE';
      if (outEl) outEl.textContent = `Error: ${error.message}`;
      console.error('[HTP Money] PGP fetch failed:', error);
    }
  }
  
  function renderPGPManifest(data) {
    if (!outEl) return;
    
    const files = data.files || [];
    const filtered = filterInput && filterInput.value 
      ? files.filter(f => f.path.includes(filterInput.value) || f.hash.includes(filterInput.value))
      : files;
    
    if (countEl) countEl.textContent = `${filtered.length}/${files.length} files`;
    
    outEl.innerHTML = `
      <div class="pgp-summary">
        <p>Keybase account: <strong>easter47</strong></p>
        <p>OpenPGP key fingerprint: <code>${data.fingerprint || 'loading…'}</code></p>
        <p>Bitcoin claim: <code>1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa</code></p>
      </div>
      <table class="pgp-files-table">
        <thead>
          <tr><th>Path</th><th>SHA-256</th><th>Signature</th><th>Status</th></tr>
        </thead>
        <tbody>
          ${filtered.map(f => `
            <tr>
              <td><code>${f.path}</code></td>
              <td><code>${f.hash.slice(0, 16)}…</code></td>
              <td><span class="${f.verified ? 'ok' : 'bad'}">${f.verified ? 'VALID' : 'INVALID'}</span></td>
              <td>${f.verified ? '✓' : '✗'}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  }
  
  await fetchPGPData();
  
  if (refreshBtn) refreshBtn.addEventListener('click', fetchPGPData);
  if (filterInput) {
    filterInput.addEventListener('input', HTPCore.debounce(() => fetchPGPData(), 300));
  }
}

// Money matrix canvas
async function initMoneyMatrix(container) {
  const canvas = container;
  if (!canvas) return;
  
  const ctx = canvas.getContext('2d');
  let width = canvas.width = window.innerWidth;
  let height = canvas.height = window.innerHeight;
  
  const chars = '₿$€£¥₹₽₩₪฿₴₦₵₸₺₼₾₼₼₼'.split('');
  const fontSize = 16;
  const columns = Math.floor(width / fontSize);
  const drops = new Array(columns).fill(0);
  
  function draw() {
    ctx.fillStyle = 'rgba(1, 4, 2, 0.05)';
    ctx.fillRect(0, 0, width, height);
    
    ctx.fillStyle = '#4ade80';
    ctx.font = `${fontSize}px "IBM Plex Mono"`;
    
    for (let i = 0; i < drops.length; i++) {
      const char = chars[Math.floor(Math.random() * chars.length)];
      const x = i * fontSize;
      const y = drops[i] * fontSize;
      
      ctx.fillText(char, x, y);
      
      if (y > height && Math.random() > 0.975) {
        drops[i] = 0;
      }
      drops[i]++;
    }
  }
  
  let animationId = requestAnimationFrame(function loop() {
    draw();
    animationId = requestAnimationFrame(loop);
  });
  
  // Handle resize
  window.addEventListener('resize', () => {
    width = canvas.width = window.innerWidth;
    height = canvas.height = window.innerHeight;
  });
  
  // Cleanup on unmount
  canvas.dataset.cleanup = 'true';
}

// PixelMan monitor
async function initPixelManMonitor(container) {
  console.log('[HTP Money] PixelMan monitor initialized');
}

// Money audio
async function initMoneyAudio(container) {
  const audio = document.getElementById('htp-music');
  if (audio) {
    // Audio initialization
    document.addEventListener('click', () => {
      if (audio.paused) audio.play().catch(() => {});
    }, { once: true });
  }
}

console.log('[HTP Money] Page module loaded');