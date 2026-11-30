/**
 * Home page module
 * Initializes home-specific features: TV, agent board, ghost, crew grid
 */

import { HTPCore } from '../core/core.js';

// Register home features
HTPCore.registerFeature('live-tv', {
  css: '/css/features/live-tv.css',
  async init(element) {
    console.log('[HTP Home] Initializing live TV');
    await initTV(element);
  }
});

HTPCore.registerFeature('agent-board', {
  css: '/css/features/agent-board.css',
  async init(element) {
    console.log('[HTP Home] Initializing agent board');
    await initAgentBoard(element);
  }
});

HTPCore.registerFeature('ghost', {
  css: '/css/features/ghost.css',
  async init(element) {
    console.log('[HTP Home] Initializing ghost canvas');
    await initGhost(element);
  }
});

HTPCore.registerFeature('crew', {
  css: '/css/features/crew.css',
  async init(element) {
    console.log('[HTP Home] Initializing crew grid');
    await initCrewGrid(element);
  }
});

HTPCore.registerFeature('boot', {
  async init(element) {
    console.log('[HTP Home] Boot sequence');
    await initBootSequence(element);
  }
});

HTPCore.registerFeature('resources', {
  async init(element) {
    console.log('[HTP Home] Initializing reference desk');
    await initReferenceDesk(element);
  }
});

HTPCore.registerFeature('audio-777', {
  async init(element) {
    console.log('[HTP Home] Initializing audio 777');
    await initAudio777(element);
  }
});

HTPCore.registerFeature('matrix', {
  async init(element) {
    console.log('[HTP Home] Initializing matrix rain');
    await initMatrix(element);
  }
});

HTPCore.registerFeature('e8', {
  async init(element) {
    console.log('[HTP Home] Initializing E8 pixels');
    await initE8Pixels(element);
  }
});

// TV initialization
async function initTV(container) {
  const tv = container.querySelector('.tv');
  if (!tv) return;
  
  // TV control logic would go here
  // The TV component is now a React component, but we can add interactive enhancements
  const knob = tv.querySelector('#knob');
  const channels = tv.querySelectorAll('.ch');
  const videos = tv.querySelectorAll('.crt video');
  
  if (knob) {
    knob.addEventListener('click', () => {
      // Channel rotation handled by React component
      console.log('[TV] Channel knob clicked');
    });
  }
  
  channels.forEach((ch, i) => {
    ch.addEventListener('click', () => {
      console.log(`[TV] Channel ${i} selected`);
    });
  });
  
  // Power button
  const pwrBtn = tv.querySelector('#pwr');
  if (pwrBtn) {
    pwrBtn.addEventListener('click', () => {
      console.log('[TV] Power toggled');
    });
  }
}

// Agent board initialization
async function initAgentBoard(container) {
  const grid = container.querySelector('[data-agent-grid]');
  const filter = container.querySelector('[data-agent-filter]');
  const groupFilter = container.querySelector('[data-agent-group]');
  const count = container.querySelector('[data-agent-count]');
  const detail = container.querySelector('[data-agent-detail]');
  const workflow = container.querySelector('[data-agent-workflow]');
  const form = container.querySelector('[data-agent-form]');
  const output = container.querySelector('[data-agent-output]');
  
  // Agent data
  const agents = [
    { id: 'browser-use', name: 'browser-use', group: 'builtin', desc: 'Web browsing and interaction agent' },
    { id: 'cursor', name: 'cursor', group: 'builtin', desc: 'Alternate toolset and prompt profile' },
    { id: 'explore', name: 'explore', group: 'builtin', desc: 'Fast, read-only codebase exploration' },
    { id: 'general-purpose', name: 'general-purpose', group: 'builtin', desc: 'General multi-step implementation work' },
    { id: 'grok-build', name: 'grok-build', group: 'builtin', desc: 'Software engineering build work' },
    { id: 'plan', name: 'plan', group: 'builtin', desc: 'Architecture and implementation strategy' },
    { id: 'coder', name: 'coder', group: 'core', desc: 'Source edits' },
    { id: 'planner', name: 'planner', group: 'core', desc: 'Task decomposition' },
    { id: 'reviewer', name: 'reviewer', group: 'core', desc: 'Diff review and mesh-result merging' },
    { id: 'router', name: 'router', group: 'mesh', desc: 'ocmesh protocol routing and documentation' },
    { id: 'debugger', name: 'debugger', group: 'ops', desc: 'Log and trace root-cause analysis' },
    { id: 'devops', name: 'devops', group: 'ops', desc: 'Shell, CI, deploy, and service operations' },
    { id: 'researcher', name: 'researcher', group: 'research', desc: 'Information gathering and summarization' },
  ];
  
  function renderAgents(list) {
    if (!grid) return;
    grid.innerHTML = list.map(agent => `
      <div class="agent-card" data-agent="${agent.id}" data-group="${agent.group}" role="listitem">
        <div class="agent-header">
          <strong>${agent.name}</strong>
          <span class="agent-group">${agent.group}</span>
        </div>
        <p class="agent-desc">${agent.desc}</p>
      </div>
    `).join('');
    
    // Add click handlers
    grid.querySelectorAll('.agent-card').forEach(card => {
      card.addEventListener('click', () => showAgentDetail(card.dataset.agent));
    });
  }
  
  function showAgentDetail(agentId) {
    const agent = agents.find(a => a.id === agentId);
    if (!agent || !detail) return;
    
    detail.innerHTML = `
      <h4>${agent.name} <span class="agent-group">${agent.group}</span></h4>
      <p>${agent.desc}</p>
      <div class="agent-actions">
        <button class="e8-btn" data-action="queue-${agent.id}">Queue task</button>
        <button class="e8-btn" data-action="info-${agent.id}">More info</button>
      </div>
    `;
  }
  
  function updateCount(filtered, total) {
    if (count) count.textContent = `${filtered}/${total} agents`;
  }
  
  // Initial render
  renderAgents(agents);
  updateCount(agents.length, agents.length);
  
  // Filter handlers
  if (filter) {
    filter.addEventListener('input', HTPCore.debounce(() => {
      const term = filter.value.toLowerCase();
      const group = groupFilter?.value || 'all';
      const filtered = agents.filter(a => 
        (group === 'all' || a.group === group) &&
        (a.name.includes(term) || a.desc.toLowerCase().includes(term))
      );
      renderAgents(filtered);
      updateCount(filtered.length, agents.length);
    }, 150));
  }
  
  if (groupFilter) {
    groupFilter.addEventListener('change', () => {
      const term = filter?.value.toLowerCase() || '';
      const group = groupFilter.value;
      const filtered = agents.filter(a => 
        (group === 'all' || a.group === group) &&
        (a.name.includes(term) || a.desc.toLowerCase().includes(term))
      );
      renderAgents(filtered);
      updateCount(filtered.length, agents.length);
    });
  }
  
  // Form handler
  if (form) {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const input = form.querySelector('[data-agent-prompt]');
      const task = input?.value.trim();
      if (task && output) {
        output.textContent = `> ${task}\n[Queued for agent router...]`;
        input.value = '';
      }
    });
  }
}

// Ghost canvas initialization
async function initGhost(container) {
  const canvas = container.querySelector('#htp-ghost-canvas');
  const meta = container.querySelector('#htp-ghost-meta');
  
  if (!canvas) return;
  
  const ctx = canvas.getContext('2d');
  const width = canvas.width;
  const height = canvas.height;
  
  // Simple animated ghost
  let frame = 0;
  const colors = ['#39ff6a', '#4ade80', '#86efac', '#bbf7d0'];
  
  function draw() {
    ctx.fillStyle = '#010402';
    ctx.fillRect(0, 0, width, height);
    
    // Draw morphing shape
    ctx.strokeStyle = colors[frame % colors.length];
    ctx.lineWidth = 2;
    ctx.beginPath();
    
    const cx = width / 2;
    const cy = height / 2;
    const radius = Math.min(width, height) * 0.3;
    
    for (let i = 0; i < 360; i += 10) {
      const angle = (i + frame * 2) * Math.PI / 180;
      const r = radius + Math.sin(frame * 0.05 + i * 0.1) * 20;
      const x = cx + Math.cos(angle) * r;
      const y = cy + Math.sin(angle) * r;
      
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    
    ctx.closePath();
    ctx.stroke();
    
    // Eyes
    ctx.fillStyle = colors[(frame + 2) % colors.length];
    ctx.beginPath();
    ctx.arc(cx - 30, cy - 20, 10 + Math.sin(frame * 0.1) * 3, 0, Math.PI * 2);
    ctx.arc(cx + 30, cy - 20, 10 + Math.sin(frame * 0.1 + 1) * 3, 0, Math.PI * 2);
    ctx.fill();
    
    frame++;
    requestAnimationFrame(draw);
  }
  
  if (meta) meta.textContent = 'active';
  draw();
}

// Crew grid initialization
async function initCrewGrid(container) {
  const grid = container.querySelector('#ghost-grid');
  const detail = container.querySelector('#ghost-detail');
  
  if (!grid) return;
  
  const crew = [
    { id: 'wrong', name: 'PHISH_LULZ', sub: 'Social-engineering clown · inbox pirate', blurb: 'Wrong turn on purpose. Spearfishes egos first, boxes second. For the lulz, never for the party van — lab only.', img: '/imgs/wrong.webp' },
    { id: 'shark', name: 'PACKET_SHARK', sub: 'Recon swimmer · wire tap cosplay', blurb: 'Sniffs the LAN like 90s warez crews sniffed modem banks. Maps hosts, laughs at open ports, leaves a sticky note.', img: '/imgs/shark.webp' },
    { id: 'sentinel', name: 'TRIPWIRE', sub: 'Blue-team troll · log goblin', blurb: 'Arms tripwires, watches auth.log, and posts "nice try skid" when someone rattles the cage. Anti-skid, pro-lulz.', img: '/imgs/sentinel.webp' },
    { id: 'reaper', name: 'OWNAGE', sub: 'Priv-esc finisher · root or bust', blurb: 'When the door is open, reaper walks in. Flags banked, scores flexed, Lulz Boat sails on.', img: '/imgs/reaper.webp' },
    { id: 'user', name: 'TOPIARY_PR', sub: 'Boat spokesperson · callsign face', blurb: 'Press releases for the lulz. Sets the callsign, owns the narrative, never the real party van. Lab cosplay of 2011-era PR swagger.', img: '/imgs/user.webp' },
    { id: 'hollow', name: 'NO_LOGS', sub: 'Anti-forensics spectre', blurb: 'Leaves empty rooms and ironic stickers. "No logs no crime" is a joke here — this lab logs everything.', img: '/imgs/hollow.webp' },
    { id: 'cat', name: 'CURIOSITY', sub: 'Priv-esc kitten · opens wrong files', blurb: 'Curiosity owns the box. Cats read .credentials, world-writable scripts, and sticky notes left by previous lulz.', img: '/imgs/cat.webp' },
    { id: 'ghost', name: 'BACKDOOR_GHOST', sub: 'Persistence & re-entry', blurb: 'Already inside after reboot. Traditional "we never left" energy — simulated implant paths only.', img: '/imgs/ghost.webp' },
    { id: 'killstation', name: 'PAYLOAD_FORGE', sub: 'Shell factory · msfvenom cosplay', blurb: 'Names every stage after a dead process. Builds nothing real — lab maps only, skids stay mad.', img: '/imgs/killstation.webp' },
    { id: 'dont_blink', name: 'RACE_CONDITION', sub: 'Timing ghost · TOCTOU clown', blurb: 'Blink and you miss the race. Traditional race-condition lore for daytime/clock skew ops.', img: '/imgs/dont_blink.webp' },
  ];
  
  grid.innerHTML = crew.map(member => `
    <button type="button" class="ghost-card" data-ghost="${member.id}" aria-pressed="false">
      <img alt="${member.name}" height="132" src="${member.img}" width="132" decoding="async" loading="lazy">
      <span class="ghost-name">${member.name}</span>
      <span class="ghost-sub">${member.sub}</span>
      <span class="ghost-blurb">${member.blurb}</span>
    </button>
  `).join('');
  
  grid.querySelectorAll('.ghost-card').forEach(card => {
    card.addEventListener('click', () => {
      const member = crew.find(c => c.id === card.dataset.ghost);
      if (member && detail) {
        detail.hidden = false;
        detail.innerHTML = `
          <h3>${member.name} <span class="ghost-sub">${member.sub}</span></h3>
          <img src="${member.img}" alt="${member.name}" style="max-width: 200px; border-radius: var(--radius);">
          <p>${member.blurb}</p>
        `;
      }
    });
  });
}

// Boot sequence initialization
async function initBootSequence(container) {
  // Matrix rain and other boot effects
  console.log('[HTP Home] Boot sequence complete');
}

// Reference desk initialization
async function initReferenceDesk(container) {
  // Load MadMonero feed
  const list = container.querySelector('#mm-list');
  const meta = container.querySelector('#mm-meta');
  
  if (list) {
    try {
      const response = await fetch('/x.ai/MadMonero');
      if (response.ok) {
        const text = await response.text();
        const lines = text.trim().split('\n').slice(0, 10);
        list.innerHTML = lines.map(line => `<li>${HTPCore.escapeHtml(line)}</li>`).join('');
        if (meta) meta.textContent = `${lines.length} items loaded`;
      }
    } catch (error) {
      if (meta) meta.textContent = 'feed unavailable';
      console.warn('[HTP Home] Failed to load MadMonero feed:', error);
    }
  }
}

// Audio 777 initialization
async function initAudio777(container) {
  const video = container.querySelector('#song777');
  const photoIndex = container.querySelector('#photo-index');
  
  if (photoIndex) {
    photoIndex.querySelectorAll('button').forEach((btn, i) => {
      btn.addEventListener('click', () => {
        photoIndex.querySelectorAll('button').forEach(b => b.classList.remove('on'));
        btn.classList.add('on');
        // Photo switching logic would go here
      });
    });
  }
}

// Matrix rain initialization
async function initMatrix(container) {
  // Matrix rain is handled by CSS/HTML canvas
  console.log('[HTP Home] Matrix feature initialized');
}

// E8 pixels initialization
async function initE8Pixels(container) {
  const list = container.querySelector('#e8-asset-pixels');
  if (!list) return;
  
  // Generate E8 pixel indicators
  const pixels = 240;
  list.innerHTML = Array.from({ length: Math.min(pixels, 50) }, (_, i) => 
    `<li style="--i: ${i}"><span></span></li>`
  ).join('');
}

console.log('[HTP Home] Page module loaded');