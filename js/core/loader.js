/**
 * HTP Feature Loader
 * Handles dynamic loading of feature modules based on data-feature attributes
 */

// Feature module map - populated by page modules
const featureModules = new Map();

// Register a feature module (called by page modules)
window.HTPRegisterFeature = function(name, module) {
  featureModules.set(name, module);
  // Initialize any already-mounted elements
  const elements = document.querySelectorAll(`[data-feature="${name}"]`);
  elements.forEach(el => initFeatureElement(el, name, module));
};

// Initialize a feature element
async function initFeatureElement(element, name, module) {
  if (element.dataset.featureInited === name) return;
  element.dataset.featureInited = name;
  
  const trigger = element.dataset.trigger || 'visible';
  const hasCss = element.hasAttribute('data-feature-css');
  
  const loadFeature = async () => {
    if (element.dataset.featureLoaded === name) return;
    
    try {
      if (hasCss && module.css) {
        await loadCSS(module.css);
      }
      if (module.init) {
        await module.init(element);
      }
      element.dataset.featureLoaded = name;
      element.dispatchEvent(new CustomEvent('htp:feature-loaded', { detail: { name } }));
    } catch (error) {
      console.error(`[HTP Loader] Failed to load feature ${name}:`, error);
      element.dispatchEvent(new CustomEvent('htp:feature-error', { detail: { name, error } }));
    }
  };
  
  if (trigger === 'visible') {
    observeVisible(element, loadFeature);
  } else if (trigger === 'idle') {
    onIdle(loadFeature);
  } else if (trigger.startsWith('interaction:')) {
    const events = trigger.replace('interaction:', '').split(',');
    events.forEach(event => {
      element.addEventListener(event, loadFeature, { once: true });
    });
  }
}

// Load CSS dynamically
function loadCSS(href) {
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
}

// IntersectionObserver for visible trigger
function observeVisible(element, callback) {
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
}

// requestIdleCallback polyfill
function onIdle(callback) {
  if ('requestIdleCallback' in window) {
    requestIdleCallback(callback, { timeout: 2000 });
  } else {
    setTimeout(callback, 1);
  }
}

// Scan for features on DOM ready and periodically
function scanFeatures() {
  const elements = document.querySelectorAll('[data-feature]');
  elements.forEach(element => {
    const name = element.dataset.feature;
    if (!name) return;
    if (element.dataset.featureInited === name) return;
    
    const module = featureModules.get(name);
    if (module) {
      initFeatureElement(element, name, module);
    }
  });
}

// Initial scan
document.addEventListener('DOMContentLoaded', scanFeatures);

// Periodic scan for dynamically added content
let scanInterval = setInterval(scanFeatures, 5000);

// Stop scanning after 30 seconds
setTimeout(() => clearInterval(scanInterval), 30000);

// Export for manual scanning
window.HTPScanFeatures = scanFeatures;

console.log('[HTP] Feature loader initialized');