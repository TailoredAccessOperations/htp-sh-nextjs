/**
 * WAF page module
 * Cloudflare WAF analytics, rules, and self-test
 */

import { HTPCore } from '../core/core.js';

HTPCore.registerFeature('waf', {
  async init(element) {
    console.log('[HTP WAF] Initializing WAF page');
    await initWAF(element);
  }
});

async function initWAF(container) {
  const modeEl = document.getElementById('waf-mode');
  const rulesEl = document.getElementById('waf-rules');
  const reqsEl = document.getElementById('waf-reqs');
  const blockedEl = document.getElementById('waf-blocked');
  const challengedEl = document.getElementById('waf-challenged');
  const updatedEl = document.getElementById('waf-updated');
  const refreshBtn = document.getElementById('waf-refresh');
  const selfTestBtn = document.getElementById('waf-self-test');
  const rulesTbody = document.getElementById('rules-tbody');
  const eventsTbody = document.getElementById('events-tbody');
  const selftestRoot = document.getElementById('selftest-root');
  const selftestResults = document.getElementById('selftest-results');
  
  // Load initial data
  await loadWAFStatus();
  await loadRules();
  await loadEvents();
  
  // Refresh handlers
  refreshBtn?.addEventListener('click', async () => {
    await Promise.all([loadWAFStatus(), loadRules(), loadEvents()]);
  });
  
  // Self-test handler
  selfTestBtn?.addEventListener('click', async () => {
    if (selftestRoot) selftestRoot.hidden = false;
    if (selftestResults) selftestResults.innerHTML = '<p class="dim">Running self-test…</p>';
    
    try {
      const response = await fetch('/api/waf/self-test', { method: 'POST' });
      const data = await response.json();
      
      if (selftestResults) {
        selftestResults.innerHTML = `
          <div class="selftest-summary ${data.passed ? 'pass' : 'fail'}">
            <h4>${data.passed ? '✓ PASSED' : '✗ FAILED'}</h4>
            <p>${data.message || 'Self-test completed'}</p>
          </div>
          <pre>${JSON.stringify(data, null, 2)}</pre>
        `;
      }
    } catch (error) {
      if (selftestResults) {
        selftestResults.innerHTML = `<div class="selftest-summary fail"><h4>✗ ERROR</h4><p>${error.message}</p></div>`;
      }
    }
  });
  
  async function loadWAFStatus() {
    try {
      const response = await fetch('/api/waf/status');
      if (!response.ok) throw new Error('WAF status unavailable');
      
      const data = await response.json();
      
      if (modeEl) modeEl.textContent = data.mode || 'Unknown';
      if (rulesEl) rulesEl.textContent = data.rulesActive || '—';
      if (reqsEl) reqsEl.textContent = data.requests24h ? HTPCore.formatNumber(data.requests24h) : '—';
      if (blockedEl) blockedEl.textContent = data.blocked24h ? HTPCore.formatNumber(data.blocked24h) : '—';
      if (challengedEl) challengedEl.textContent = data.challenged24h ? HTPCore.formatNumber(data.challenged24h) : '—';
      if (updatedEl) updatedEl.textContent = data.lastUpdated ? new Date(data.lastUpdated).toLocaleString() : '—';
    } catch (error) {
      console.error('[HTP WAF] Status load failed:', error);
      [modeEl, rulesEl, reqsEl, blockedEl, challengedEl, updatedEl].forEach(el => {
        if (el) el.textContent = 'Error';
      });
    }
  }
  
  async function loadRules() {
    if (!rulesTbody) return;
    
    try {
      const response = await fetch('/api/waf/status');
      if (!response.ok) throw new Error('Rules unavailable');
      
      const data = await response.json();
      const rules = data.rules || [];
      
      if (rules.length === 0) {
        rulesTbody.innerHTML = '<tr><td colspan="6" class="loadingCell">No rules configured</td></tr>';
        return;
      }
      
      rulesTbody.innerHTML = rules.map(rule => `
        <tr>
          <td><code>${rule.id || '—'}</code></td>
          <td>${rule.description || '—'}</td>
          <td><span class="actionBadge ${rule.action || 'allow'}">${rule.action || 'allow'}</span></td>
          <td>${rule.priority || '—'}</td>
          <td>${rule.matches24h ? HTPCore.formatNumber(rule.matches24h) : '—'}</td>
          <td><span class="statusBadge ${rule.enabled ? 'active' : 'inactive'}">${rule.enabled ? 'Active' : 'Inactive'}</span></td>
        </tr>
      `).join('');
    } catch (error) {
      console.error('[HTP WAF] Rules load failed:', error);
      rulesTbody.innerHTML = `<tr><td colspan="6" class="loadingCell">Error loading rules: ${error.message}</td></tr>`;
    }
  }
  
  async function loadEvents() {
    if (!eventsTbody) return;
    
    try {
      const response = await fetch('/api/waf/cloudflare-events');
      if (!response.ok) throw new Error('Events unavailable');
      
      const data = await response.json();
      const events = data.events || [];
      
      if (events.length === 0) {
        eventsTbody.innerHTML = '<tr><td colspan="7" class="loadingCell">No recent events</td></tr>';
        return;
      }
      
      eventsTbody.innerHTML = events.slice(0, 50).map(event => `
        <tr>
          <td>${event.timestamp ? new Date(event.timestamp).toLocaleTimeString() : '—'}</td>
          <td><span class="actionBadge ${event.action || 'allow'}">${event.action || 'allow'}</span></td>
          <td><code>${ruleId || event.ruleId || '—'}</code></td>
          <td>${event.sourceIp || '—'}</td>
          <td>${event.country || '—'}</td>
          <td>${event.host || '—'}</td>
          <td><code>${event.path || '—'}</code></td>
        </tr>
      `).join('');
    } catch (error) {
      console.error('[HTP WAF] Events load failed:', error);
      eventsTbody.innerHTML = `<tr><td colspan="7" class="loadingCell">Error loading events: ${error.message}</td></tr>`;
    }
  }
  
  // Auto-refresh every 30 seconds
  setInterval(async () => {
    await loadEvents();
  }, 30000);
  
  console.log('[HTP WAF] WAF page initialized');
}

// Add formatNumber to HTPCore if not present
if (!HTPCore.formatNumber) {
  HTPCore.formatNumber = (num) => {
    if (num >= 1000000) return (num / 1000000).toFixed(1) + 'M';
    if (num >= 1000) return (num / 1000).toFixed(1) + 'K';
    return num.toString();
  };
}

console.log('[HTP WAF] Page module loaded');