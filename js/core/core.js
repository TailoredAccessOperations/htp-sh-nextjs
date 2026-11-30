/**
 * HTP Core - Main entry point for all pages
 * Provides feature detection, module loading, and common utilities
 */

// Feature registry
const features = new Map();
const featureElements = new Map();

// HTPCore namespace
window.HTPCore = {
  version: '1.0.0',
  features,
  featureElements,
  
  // Register a feature module
  registerFeature(name, module) {
    features.set(name, module);
    const elements = document.querySelectorAll(`[data-feature="${name}"]`);
    featureElements.set(name, elements);
    elements.forEach(el => this.initFeature(el, name, module));
  },
  
  // Initialize a feature element
  initFeature(element, name, module) {
    if (element.dataset.featureInited === name) return;
    element.dataset.featureInited = name;
    
    const trigger = element.dataset.trigger || 'visible';
    const hasCss = element.hasAttribute('data-feature-css');
    
    if (trigger === 'visible') {
      this.whenVisible(element, () => this.loadFeature(element, name, module, hasCss));
    } else if (trigger === 'idle') {
      this.onIdle(() => this.loadFeature(element, name, module, hasCss));
    } else if (trigger.startsWith('interaction:')) {
      const events = trigger.replace('interaction:', '').split(',');
      events.forEach(event => {
        element.addEventListener(event, () => this.loadFeature(element, name, module, hasCss), { once: true });
      });
    }
  },
  
  // Load feature module
  async loadFeature(element, name, module, hasCss) {
    if (element.dataset.featureLoaded === name) return;
    
    try {
      if (hasCss && module.css) {
        await this.loadCSS(module.css);
      }
      if (module.init) {
        await module.init(element);
      }
      element.dataset.featureLoaded = name;
      element.dispatchEvent(new CustomEvent('htp:feature-loaded', { detail: { name } }));
    } catch (error) {
      console.error(`[HTP] Failed to load feature ${name}:`, error);
      element.dispatchEvent(new CustomEvent('htp:feature-error', { detail: { name, error } }));
    }
  },
  
  // Load CSS dynamically
  loadCSS(href) {
    return new Promise((resolve, reject) => {
      if (document.querySelector(`link[href="${href}"]`)) {
        resolve();
        return;
      }
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      link.onload = resolve;
      link.onerror = reject;
      document.head.appendChild(link);
    });
  },
  
  // IntersectionObserver for visible trigger
  whenVisible(element, callback) {
    if (!('IntersectionObserver' in window)) {
      callback();
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          observer.unobserve(element);
          callback();
        }
      });
    }, { rootMargin: '100px' });
    observer.observe(element);
  },
  
  // requestIdleCallback polyfill
  onIdle(callback) {
    if ('requestIdleCallback' in window) {
      requestIdleCallback(callback, { timeout: 2000 });
    } else {
      setTimeout(callback, 1);
    }
  },
  
  // Load ES module dynamically
  loadModule(specifier) {
    return import(specifier);
  },
  
  // Utility: debounce
  debounce(fn, delay) {
    let timeoutId;
    return (...args) => {
      clearTimeout(timeoutId);
      timeoutId = setTimeout(() => fn.apply(this, args), delay);
    };
  },
  
  // Utility: throttle
  throttle(fn, limit) {
    let inThrottle;
    return (...args) => {
      if (!inThrottle) {
        fn.apply(this, args);
        inThrottle = true;
        setTimeout(() => inThrottle = false, limit);
      }
    };
  },
  
  // Utility: fetch with timeout
  async fetchWithTimeout(url, options = {}, timeout = 10000) {
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      return response;
    } finally {
      clearTimeout(id);
    }
  },
  
  // Utility: copy to clipboard
  async copyToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  },
  
  // Utility: format bytes
  formatBytes(bytes, decimals = 2) {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
  },
  
  // Utility: format time
  formatTime(ms) {
    if (ms < 1000) return `${ms}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
    return `${(ms / 60000).toFixed(1)}m`;
  },
};

// Auto-initialize features on DOM ready
document.addEventListener('DOMContentLoaded', () => {
  // Features will be registered by page modules
  console.log('[HTP] Core initialized');
});

// Export for module usage
export default window.HTPCore;