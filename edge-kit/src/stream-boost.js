/**
 * stream-boost.js — injected into HTML responses by optimizer.js
 * (toggle: SITE_STREAM_SCRIPT, default on; set to '0' to disable).
 *
 * For sites whose HTML/JS are prebuilt blobs the Worker cannot edit, this
 * injects video-load behaviour server-side:
 *   · offscreen media is kept cold (preload="none"),
 *   · warmed to preload="metadata" and auto-played only as it scrolls into view,
 *   · paused and re-cooled when it leaves the viewport,
 *   · posters below the fold are lazily decoded,
 *   · honors Save-Data and prefers-reduced-motion.
 *
 * Why bother: default `preload="metadata"` on several <video> elements
 * downloads megabytes of media nobody watches, competing with LCP for
 * bandwidth. A single IntersectionObserver moves that work behind viewport
 * entry instead.
 *
 * Strictly additive and fail-safe: guarded on IntersectionObserver support,
 * every play() promise is caught, and it never throws into the page.
 *
 * Pre-minified IIFE on purpose: one allocation, no globals beyond the IIFE,
 * no re-serialization cost per response. Carries the CSP nonce handed down by
 * optimizer.js so it survives a strict script-src.
 */

/** The injected script, carrying `nonce` so a strict CSP will run it. */
export function streamBoostScript(nonce) {
  return `<script id="stream-boost" nonce="${nonce}">(function(){if(typeof window=="undefined"||!("IntersectionObserver"in window))return;var rm=matchMedia("(prefers-reduced-motion: reduce)"),conn=navigator.connection||{},io=new IntersectionObserver(function(es){for(var i=0;i<es.length;i++){var e=es[i],n=e.target;if(n.tagName==="IMG"){n.decoding="async";n.loading=e.isIntersecting?"eager":"lazy";continue}if(!e.isIntersecting){if(n.pause)n.pause();n.preload="none";continue}n.preload="metadata";if(n.muted&&n.playsInline&&!conn.saveData&&!rm.matches&&n.currentTime===0){var p=n.play();if(p&&p.catch)p.catch(function(){})}}},{rootMargin:"0px 0px -15% 0px",threshold:0.05});function take(r){if(!r||r.nodeType!==1)return;if(r.localName==="video"||r.localName==="img"){r.preload="none";io.observe(r)}if(r.querySelectorAll){var q=r.querySelectorAll("video,img");for(var i=0;i<q.length;i++){q[i].preload="none";io.observe(q[i])}}}var mo=new MutationObserver(function(m){for(var i=0;i<m.length;i++){var add=m[i].addedNodes;for(var j=0;j<add.length;j++)take(add[j])}});if(document.body){mo.observe(document.body,{childList:true,subtree:true});take(document.body)}})();</script>`;
}

/** <script> block injected before </body> ('' when stream-boost is disabled). */
export function streamBoostBlock(env = {}, nonce) {
  if (String(env.SITE_STREAM_SCRIPT) === '0') return '';
  return streamBoostScript(nonce || '');
}
