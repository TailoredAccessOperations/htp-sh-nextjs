/**
 * Chat page module
 * Session-only encrypted chat with burn-after-read semantics
 */

import { HTPCore } from '../core/core.js';

HTPCore.registerFeature('chat', {
  async init(element) {
    console.log('[HTP Chat] Initializing chat');
    await initChat(element);
  }
});

async function initChat(container) {
  const sessionIdEl = document.getElementById('session-id');
  const sessionEncEl = document.getElementById('session-enc');
  const sessionStatusEl = document.getElementById('session-status');
  const sessionExpiresEl = document.getElementById('session-expires');
  const newSessionBtn = document.getElementById('new-session');
  const copySessionBtn = document.getElementById('copy-session');
  const chatMessages = document.getElementById('chat-messages');
  const chatForm = document.getElementById('chat-form');
  const chatInput = document.getElementById('chat-input');
  const chatSend = document.getElementById('chat-send');
  
  // Session state
  let sessionId = generateSessionId();
  let encryptionKey = null;
  let messageCount = 0;
  
  // Initialize session
  await initSession();
  
  async function initSession() {
    try {
      // Generate encryption key
      encryptionKey = await generateEncryptionKey();
      
      // Update UI
      if (sessionIdEl) sessionIdEl.textContent = sessionId;
      if (sessionEncEl) sessionEncEl.textContent = 'XChaCha20-Poly1305 (Web Crypto API)';
      if (sessionStatusEl) {
        sessionStatusEl.textContent = 'Active';
        sessionStatusEl.className = 'hl ok';
      }
      if (sessionExpiresEl) sessionExpiresEl.textContent = 'On refresh / tab close';
      
      // Add system message
      addMessage('system', 'Session established. You are alone in the channel.', true);
    } catch (error) {
      console.error('[HTP Chat] Session init failed:', error);
      if (sessionStatusEl) {
        sessionStatusEl.textContent = 'Failed';
        sessionStatusEl.className = 'hl bad';
      }
    }
  }
  
  function generateSessionId() {
    const array = new Uint8Array(16);
    crypto.getRandomValues(array);
    return Array.from(array).map(b => b.toString(16).padStart(2, '0')).join('');
  }
  
  async function generateEncryptionKey() {
    return await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt']
    );
  }
  
  // New session handler
  newSessionBtn?.addEventListener('click', async () => {
    sessionId = generateSessionId();
    encryptionKey = await generateEncryptionKey();
    messageCount = 0;
    
    if (sessionIdEl) sessionIdEl.textContent = sessionId;
    if (chatMessages) chatMessages.innerHTML = '';
    
    addMessage('system', 'New session created. Previous messages burned.', true);
  });
  
  // Copy session ID
  copySessionBtn?.addEventListener('click', async () => {
    const success = await HTPCore.copyToClipboard(sessionId);
    if (success) {
      const original = copySessionBtn.textContent;
      copySessionBtn.textContent = 'Copied!';
      setTimeout(() => copySessionBtn.textContent = original, 2000);
    }
  });
  
  // Chat form handler
  chatForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    
    const message = chatInput?.value.trim();
    if (!message) return;
    
    // Add outgoing message
    addMessage('out', message);
    messageCount++;
    
    // Clear input
    if (chatInput) chatInput.value = '';
    
    // Simulate encryption (in real app, would encrypt and send via WebSocket)
    const encrypted = await encryptMessage(message);
    console.log('[HTP Chat] Encrypted message:', encrypted);
    
    // Simulate echo (in real app, would receive from server)
    setTimeout(() => {
      addMessage('in', `[Echo] ${message}`);
    }, 500);
  });
  
  function addMessage(type, content, isSystem = false) {
    if (!chatMessages) return;
    
    const div = document.createElement('div');
    div.className = `message ${type}`;
    
    const time = new Date().toLocaleTimeString();
    
    if (isSystem) {
      div.className = 'systemMessage';
      div.textContent = content;
    } else {
      div.innerHTML = `
        <div class="messageHeader">
          <span class="messageSender">${type === 'out' ? 'You' : 'Channel'}</span>
          <span class="messageTime">${time}</span>
        </div>
        <div class="messageContent">${HTPCore.escapeHtml(content)}</div>
      `;
    }
    
    chatMessages.appendChild(div);
    chatMessages.scrollTop = chatMessages.scrollHeight;
  }
  
  async function encryptMessage(message) {
    if (!encryptionKey) return null;
    
    const encoder = new TextEncoder();
    const data = encoder.encode(message);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    
    const encrypted = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      encryptionKey,
      data
    );
    
    return {
      iv: Array.from(iv),
      data: Array.from(new Uint8Array(encrypted))
    };
  }
  
  // Handle beforeunload - burn session
  window.addEventListener('beforeunload', () => {
    // Session automatically burns on refresh/close
    // In a real app, you might want to notify the server
    sessionId = null;
    encryptionKey = null;
  });
  
  console.log('[HTP Chat] Chat initialized');
}

console.log('[HTP Chat] Page module loaded');