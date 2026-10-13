/**
 * stream-boost — injected into HTML responses by optimizer.js
 * (toggle: env.SITE_STREAM_SCRIPT, default on).
 *
 * The site's HTML/JS are prebuilt blobs we cannot edit, so video-load behavior
 * is injected server-side: offscreen media is kept cold (preload none), warmed
 * to metadata + auto-played only as it scrolls into view, paused when it
 * leaves, and posters lazy-decode below the fold. Honors Save-Data and
 * prefers-reduced-motion. Strictly additive — never throws.
 *
 * Fixed-position layers are deliberately EXCLUDED from the observer. A
 * `position:fixed; inset:0` backdrop is intersecting the viewport by
 * definition, so the observer carries no information about it and fires on the
 * first callback — which auto-played the 1.7MB ghost.webm and the 1.6MB
 * /osint backdrop during first paint, before the tap-to-start gate
 * (js/init.js -> window.__htpMedia) had any chance to claim the gesture. Those
 * elements now stay cold and are started by the page's own gesture arbiter,
 * which is the only one that actually respects the gate.
 *
 * Ported from the @kitten BYTE worker (src/stream-boost.js). Pre-minified IIFE
 * (single allocation, no globals beyond the IIFE itself). Carries the CSP
 * nonce handed down by optimizer.js so it survives the strict script-src.
 */
export function streamBoostScript(nonce) {
  return `<script id="htp-stream-boost" nonce="${nonce}">(function(){if(typeof window=="undefined"||!("IntersectionObserver"in window))return;var rm=matchMedia("(prefers-reduced-motion: reduce)"),conn=navigator.connection||{},io=new IntersectionObserver(function(es){for(var i=0;i<es.length;i++){var e=es[i],n=e.target;if(n.tagName==="IMG"){n.decoding="async";n.loading=e.isIntersecting?"eager":"lazy";continue}if(!e.isIntersecting){if(n.pause)n.pause();n.preload="none";continue}n.preload="metadata";if(n.muted&&n.playsInline&&!conn.saveData&&!rm.matches&&n.currentTime===0){var p=n.play();if(p&&p.catch)p.catch(function(){})}}},{rootMargin:"0px 0px -15% 0px",threshold:0.05});function fixed(r){try{var e=r;for(;e&&e!==document.documentElement;e=e.parentElement){if(getComputedStyle(e).position==="fixed")return true}}catch(_){}return false}function take(r){if(!r||r.nodeType!==1)return;if(r.localName==="video"||r.localName==="img"){r.preload="none";if(!fixed(r))io.observe(r)}if(r.querySelectorAll){var q=r.querySelectorAll("video,img");for(var i=0;i<q.length;i++){q[i].preload="none";if(!fixed(q[i]))io.observe(q[i])}}}var mo=new MutationObserver(function(m){for(var i=0;i<m.length;i++){var add=m[i].addedNodes;for(var j=0;j<add.length;j++)take(add[j])}});if(document.body){mo.observe(document.body,{childList:true,subtree:true});take(document.body)}})();</script>`;
}

/** <script> block injected before </body> ('' when stream-boost is disabled). */
export function streamBoostBlock(env = {}, nonce) {
  if (String(env.SITE_STREAM_SCRIPT) === '0') return '';
  return streamBoostScript(nonce || '');
}