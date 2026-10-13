#!/usr/bin/env python3
"""Insert the Cloudflare Connect component markup into public/index.html.

Idempotent by construction, in two independent layers:

1. Each payload carries a `sig` substring. If the signature is already in the
   document that payload is skipped, so running this can never double the nav,
   the hero or the globe.
2. A MARKER attribute on <html> short-circuits the whole run.

Layer 1 is the one that matters. The marker alone was a single point of
failure: strip it (or regenerate index.html without it) and the old script
happily produced two navs, two heroes and two globes.

Usage:
    python3 scripts/inject_connect_ui.py [path]   # default public/index.html
    python3 scripts/inject_connect_ui.py --check  # report drift, write nothing
"""

import io
import os
import sys

MARKER = "data-cf-injected"

# The top banner used to live here. It does not any more: it is now shared
# with /money, /osint and /chat, so scripts/inject_nav.py owns it for all
# four pages and keeps them from drifting apart. Leaving a second copy here
# would mean two sources of truth for the same markup, and the failure mode
# is the one this file's own docstring warns about — strip the signature and
# the two scripts would each install a banner, giving the page two.

# Flipper scaffold: exactly 9 cells so it can hold the longest target in the
# rotation (つながる, 4 graphemes, is the widest; Connect is 7 latin). Nine
# covers Connect/Conectar/Verbinden/Connecter and pads the rest.
FLIPPER = (
    '<span class="cf-flipper" lang="en" dir="ltr" aria-hidden="true">'
    '<span class="cf-flipper__inner">'
    '<span class="cf-flipcell " aria-hidden="true">C</span>'
    '<span class="cf-flipcell " aria-hidden="true">o</span>'
    '<span class="cf-flipcell " aria-hidden="true">n</span>'
    '<span class="cf-flipcell " aria-hidden="true">n</span>'
    '<span class="cf-flipcell " aria-hidden="true">e</span>'
    '<span class="cf-flipcell " aria-hidden="true">c</span>'
    '<span class="cf-flipcell " aria-hidden="true">t</span>'
    '<span class="cf-flipcell is-empty" aria-hidden="true"></span>'
    '<span class="cf-flipcell is-empty" aria-hidden="true"></span>'
    '</span></span>'
)

GLOBE = (
    '<canvas class="globe-source" data-globe-source width="1400" height="718"'
    ' aria-hidden="true"></canvas>'
    '<script>window.__ditherStyle=5;window.__pixelSize=6;'
    'window.__pixelGap=2;</script>'
    '<script type="module" src="/js/cf-globe.js"></script>'
)

HERO = (
    '<div class="cf-hero" data-hero-root>'
    '<div class="pointer-events-none absolute inset-0" aria-hidden="true">'
    '<section class="stripe-morph-hero" data-stripe-morph-hero aria-hidden="true">'
    '<canvas class="stripe-morph-hero__canvas" aria-hidden="true"></canvas>'
    '<canvas class="stripe-morph-hero__frames" aria-hidden="true"></canvas>'
    '</section>'
    '<canvas class="globe-view" data-globe-view aria-hidden="true"></canvas>'
    '</div>'
    '<div class="cf-line-pattern cf-line-pattern--fade-top"'
    ' data-line-direction="vertical"'
    ' style="--cf-line-size-default:2px;--cf-line-gap-default:7px;'
    '--cf-line-color-default:#3ed678" aria-hidden="true"></div>'
    '<div class="cf-hero__content">'
    '<a href="#connect-access" class="cf-hero__eyebrow">'
    '<span>Bring your crew · save up to 50%</span></a>'
    '<h2 class="cf-hero__title"><span class="cf-sr-only">Connect</span>'
    + FLIPPER +
    '<span aria-hidden="true" class="cf-flipper__static"> 1.3.3.7</span></h2>'
    '<p class="cf-hero__meta">Anytime · 1989 &rarr; now · the public switched network</p>'
    '<div class="cf-hero__actions">'
    '<a href="#connect-access" class="cf-btn cf-btn--secondary cf-btn--full-mobile">'
    '<span>Register now</span></a>'
    '<a href="#connect-agenda" class="cf-btn cf-btn--on-orange'
    ' cf-btn--full-mobile"><span>Browse the watch</span></a>'
    '</div>'
    '</div></div>'
)

DIVIDER = (
    '<div class="section-divider" aria-hidden="true">'
    '<span class="section-divider__side section-divider__side--left">'
    '<svg class="section-divider__dash" shape-rendering="crispEdges"'
    ' xmlns="http://www.w3.org/2000/svg">'
    '<line stroke="currentColor" stroke-dasharray="3 5" stroke-width="1"'
    ' x1="0" x2="100%" y1="0.5" y2="0.5"></line></svg></span>'
    '<span class="section-divider__center"></span>'
    '<span class="section-divider__side section-divider__side--right">'
    '<svg class="section-divider__dash" shape-rendering="crispEdges"'
    ' xmlns="http://www.w3.org/2000/svg">'
    '<line stroke="currentColor" stroke-dasharray="3 5" stroke-width="1"'
    ' x1="0" x2="100%" y1="0.5" y2="0.5"></line></svg></span>'
    '</div>'
)

RAILS = (
    '<div class="grid-lines" aria-hidden="true">'
    '<span class="grid-lines__v grid-lines__v--edge-l"></span>'
    '<span class="grid-lines__v grid-lines__v--edge-r"></span>'
    '<span class="grid-lines__v grid-lines__v--inner-l"></span>'
    '<span class="grid-lines__v grid-lines__v--inner-r"></span>'
    '</div>'
)

# The registration controller's <script> tag is NOT emitted here. Script order
# on the homepage is owned by scripts/inject_nav.py, which already emits
# cf-nav.js immediately ahead of cf-connect.js; emitting a third tag from here
# would mean two files deciding the same ordering, and the only thing keeping
# it correct is that this one happens to run second. See HOME_SCRIPTS there.

PILLARS = (
    '<section class="cf-section reveal" id="connect-why" aria-labelledby="connect-why-h">'
    + RAILS +
    '<span class="cf-section__label">Features</span>'
    '<div class="cf-section__head">'
    '<h2 class="cf-section__title" id="connect-why-h">'
    'Why route traffic through a honeypot?</h2>'
    '<p class="cf-section__sub">This is a live instrument, not a splash page. '
    'Every packet that lands here is fingerprinted, correlated, and kept.</p>'
    '</div>'
    '<div class="relative p-10" style="padding:2.5rem">'
    '<div class="pointer-events-none absolute inset-0 bg-connect-background-surface'
    ' bg-connect-grid" aria-hidden="true"></div>'
    '<ul class="cf-cardgrid" style="position:relative">'
    '<li>'
    '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
    ' stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"'
    ' aria-hidden="true" style="color:var(--connect-orange-400)">'
    '<path d="M12 2 4 6v6c0 5 3.4 8.7 8 10 4.6-1.3 8-5 8-10V6z"></path></svg>'
    '<h3 class="cf-cardgrid__title">Tripwires are armed</h3>'
    '<p class="cf-cardgrid__body">Scans, credential stuffing, and recon get logged '
    'and kept. Your traffic is the payload.</p>'
    '</li>'
    '<li>'
    '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
    ' stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"'
    ' aria-hidden="true" style="color:var(--connect-orange-400)">'
    '<circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path></svg>'
    '<h3 class="cf-cardgrid__title">Since 2011, unblinking</h3>'
    '<p class="cf-cardgrid__body">Fifteen years of watching the same board. '
    'Nobody has ever been charged for looking.</p>'
    '</li>'
    '<li>'
    '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
    ' stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"'
    ' aria-hidden="true" style="color:var(--connect-orange-400)">'
    '<path d="M3 6h18M3 12h18M3 18h12"></path></svg>'
    '<h3 class="cf-cardgrid__title">Zero expectation of privacy</h3>'
    '<p class="cf-cardgrid__body">No proxies, no Tor, no research cover stories. '
    'Your evasion gets documented too.</p>'
    '</li>'
    '</ul></div></section>'
)

CREW = [
    ("PHISH_LULZ", "Lulz Boat", "Anonymous · #AntiSec", "imgs/wrong.webp"),
    ("PACKET_SHARK", "Shark", "Kali · packet capture", "imgs/shark.webp"),
    ("TRIPWIRE", "Tripwire", "Carrier · fault finding", "imgs/cyber.webp"),
    ("OWNAGE", "Ownage", "Botnet logistics", "imgs/sentinel.webp"),
    ("CURIOSITY", "Curiosity", "Cat · 9 lives logged", "imgs/cat.webp"),
    ("BACKDOOR_GHOST", "Ghost", "Backdoor · untraceable", "imgs/ghost.webp"),
]


def crew_markup():
    cards = []
    for name, role, org, img in CREW:
        cards.append(
            '<div class="cf-speaker group">'
            '<div class="cf-speaker__photo">'
            '<img class="speaker-paint-photo speaker-paint-photo--base"'
            ' src="%s" alt="%s" loading="lazy" decoding="async" draggable="false">'
            '</div>'
            '<div class="cf-speaker__meta">'
            '<h3 class="cf-speaker__name">%s</h3>'
            '<p class="cf-speaker__role">%s</p>'
            '<p class="cf-speaker__role">%s</p>'
            '</div></div>' % (img, name, name, role, org)
        )
    return "".join(cards)


SPEAKERS = (
    '<section class="cf-section reveal" id="connect-crew"'
    ' aria-labelledby="connect-crew-h">'
    + RAILS +
    '<span class="cf-section__label">Crew</span>'
    '<div class="cf-section__head">'
    '<h2 class="cf-section__title" id="connect-crew-h">Meet the boat</h2>'
    '<p class="cf-section__sub">Ten codenames on the roster. Six of them answer '
    'the pager. Hover a card to unpaint it.</p>'
    '</div>'
    '<div class="relative p-10" style="padding:2.5rem">'
    '<div class="pointer-events-none absolute inset-0'
    ' bg-connect-background-surface bg-connect-grid" aria-hidden="true"></div>'
    '<div class="cf-speakers" style="position:relative">' + crew_markup() +
    '</div></div></section>'
)

STATS = (
    '<section class="cf-section reveal" id="connect-stats"'
    ' aria-labelledby="connect-stats-h">'
    '<span class="cf-section__label">Stats</span>'
    '<h2 class="cf-sr-only" id="connect-stats-h">Telemetry</h2>'
    '<dl class="cf-stats" data-stats-grid>'
    '<div class="cf-stat">'
    '<dt class="cf-stat__label">Ghost crew</dt>'
    '<dd class="cf-stat__value" data-stat-value data-target="10" data-suffix=""'
    ' data-decimals="0">10</dd></div>'
    '<div class="cf-stat">'
    '<dt class="cf-stat__label">Years watching</dt>'
    '<dd class="cf-stat__value" data-stat-value data-target="15" data-suffix=""'
    ' data-decimals="0">15</dd></div>'
    '<div class="cf-stat">'
    '<dt class="cf-stat__label">Ways out</dt>'
    '<dd class="cf-stat__value" data-stat-value data-target="3" data-suffix=""'
    ' data-decimals="0">3</dd></div>'
    '<div class="cf-stat">'
    '<dt class="cf-stat__label">Traffic retained</dt>'
    '<dd class="cf-stat__value" data-stat-value data-target="100" data-suffix="%"'
    ' data-decimals="0">100%</dd></div>'
    '</dl></section>'
)

# ── Registration panel ───────────────────────────────────────────────────────
#
# Where the message goes is a build-time decision, not a hardcoded literal, so
# that pointing the form at a different inbox is a one-token change.
#
# REGISTRATION_ADDRESS is deliberately NOT a Worker endpoint. There is no
# transactional mail provider bound to this Worker (no Resend/SES binding, no
# API_TOKEN-backed sender), so a POST here would have nowhere to land and would
# silently discard a stranger's registration. Instead the form composes a
# mailto: and hands it to the visitor's own mail client — which is also the only
# version that cannot be used to turn this Worker into an open relay.
#
# If a mail provider is ever bound, the form's action becomes a real POST and
# the mailto branch in public/js/cf-register.js becomes the fallback.
REGISTRATION_ADDRESS = "x@htp.sh"
REGISTRATION_SUBJECT = "HTP access request"


def _register_field(cid, label, control, hint):
    """One labelled field, wired for the constraint-validation API.

    The label wraps the control so the association is real markup rather than a
    JS-inserted `for`, which means it survives with JS disabled and it is what
    screen readers announce. `cf-register__hint` is linked by aria-describedby
    so the hint is read out with the field instead of being skipped.
    """
    return (
        '<div class="cf-register__field">'
        '<label class="cf-register__label" for="%s">%s</label>'
        '%s'
        '<p class="cf-register__hint" id="%s-hint">%s</p>'
        '</div>' % (cid, label, _describe(control, cid), cid, hint)
    )


def _describe(control, cid):
    """Point a control's aria-describedby at its own hint paragraph.

    The hint is real text next to the field, so it needs the programmatic link
    too — a screen reader user tabbing into the field has no way to reach a bare
    sibling <p>, and the hints carry the constraints (the character set, the
    honeypot line, the tier prefill) that the error messages assume the visitor
    already knows. Injected rather than written into each call site so a field
    cannot be added with a hint that is never linked.
    """
    if 'aria-describedby' in control:
        return control.replace('aria-describedby="', 'aria-describedby="%s-hint ' % cid, 1)
    # Insert before the first '>' that closes the control's own start tag, so
    # the attribute cannot land in the void-element form's trailing markup.
    i = control.index('>')
    return control[:i] + ' aria-describedby="%s-hint"' % cid + control[i:]


# The banner art is built separately and spliced in with a %s placeholder rather
# than written inline. A list of six lines inline, inside a ~40-part implicit
# concatenation, is impossible to read: the earlier attempt at exactly this had
# one element of the join missing its + and silently produced a REGISTER that
# contained the whole panel once per banner line, nested inside its own <pre>.
REGISTER_BANNER = (
    '<pre class="cf-register__banner" aria-hidden="true">\n'
    + '\n'.join([
        '  _  _ ____  ____    ___  _   _ _____ ____',
        ' | | |  _ \\|  _ \\  / _ \\| | | |_   _/ ___|',
        ' | |_| | |_) | |_) |/ /_\\ \\ |_| | | \\___ \\',
        ' |  _  |  _ <|  _ <|  _  |  _  | | |  ___) |',
        ' |_| |_|_| \\_\\| \\_\\| |_|_| |_|_| |_|  ____/',
        '                                      |_|',
    ])
    + '\n</pre>'
)

def _register_mail(address):
    """The address link, from one helper so the href and the visible label can
    never disagree."""
    return '<a class="cf-register__mail" href="mailto:%s">%s</a>' % (
        address, address)


REGISTER = (
    '<div class="cf-register" id="connect-register" tabindex="-1"'
    ' aria-labelledby="connect-register-h">'
    '<div class="cf-register__bar" aria-hidden="true">'
    '<span class="cf-register__dots"><i></i><i></i><i></i></span>'
    '<span class="cf-register__path">x@htp.sh:~/access</span>'
    '<span class="cf-register__badge">ENCRYPTION: NONE</span>'
    '</div>'
    '<div class="cf-register__body">'
    # Spliced with an explicit + rather than a %s placeholder. Mixing % into
    # this literal is not possible: the four _register_field() calls below are
    # joined with +, and Python binds % tighter than +, so a trailing
    # ` % (...)` would apply to the final string group only — silently
    # formatting the footer instead of the whole panel.
    + REGISTER_BANNER +
    '<h3 class="cf-register__title" id="connect-register-h">'
    'Open a session</h3>'
    '<p class="cf-register__intro">No account, no password, no tracking pixel. '
    'Fill this in and your own mail client sends the request — the message never '
    'touches our servers, which is the point.</p>'
    # The form posts nowhere: `action` is absent, so a JS-less submit would
    # reload the page and lose the input. JS calls preventDefault() and takes
    # over; the clipboard button is the second route out for anyone whose mail
    # client is a webmail tab they have not finished setting up.
    '<form class="cf-register__form" id="cf-register-form" novalidate>'
    '<div class="cf-register__grid">'
    + _register_field(
        'cf-reg-handle',
        '<span class="cf-register__prompt">$</span> handle',
        '<input class="cf-register__input" id="cf-reg-handle" name="handle"'
        ' type="text" required="required" maxlength="32" autocomplete="nickname"'
        ' autocapitalize="off" spellcheck="false"'
        # The hyphen is escaped, and it has to be: an unescaped trailing "-"
        # makes the whole pattern fail to compile under the `v` flag that
        # browsers use for pattern=, and a pattern that does not compile is not
        # an error — it is silently discarded. The field then accepts literally
        # anything, with no message and nothing to notice in the console.
        # Verified in-browser: "[A-Za-z0-9_.-]{2,32}" reports patternMismatch
        # false for "!!", "[A-Za-z0-9_.\\-]{2,32}" correctly reports true.
        ' pattern="[A-Za-z0-9_.\\-]{2,32}"'
        ' placeholder="handle">',
        'Letters, digits, dot, dash, underscore. 2–32 chars.',
    )
    + _register_field(
        'cf-reg-email',
        '<span class="cf-register__prompt">$</span> return address',
        '<input class="cf-register__input" id="cf-reg-email" name="email"'
        ' type="email" required="required" maxlength="254"'
        ' autocomplete="email" autocapitalize="off" spellcheck="false"'
        ' placeholder="you@domain.tld">',
        '.gov / .mil / .org / .edu drops $100. Not verified, just read.',
    )
    + _register_field(
        'cf-reg-tier',
        '<span class="cf-register__prompt">$</span> access tier',
        '<select class="cf-register__input cf-register__select"'
        ' id="cf-reg-tier" name="tier" required="required">'
        '<option value="Observer">Observer — $0</option>'
        '<option value="Intruder">Intruder — $495</option>'
        '<option value="Swarm">Swarm — $495/seat</option>'
        '</select>',
        'Pre-filled from whichever tier button you clicked.',
    )
    + _register_field(
        'cf-reg-note',
        '<span class="cf-register__prompt">$</span> pretext <span'
        ' class="cf-register__optional">optional</span>',
        '<textarea class="cf-register__input cf-register__area"'
        ' id="cf-reg-note" name="note" rows="3" maxlength="400"'
        ' placeholder="what you want to poke at"></textarea>',
        'Max 400 chars. Everything else is a honeypot.',
    )
    + '</div>'
    '<label class="cf-register__consent">'
    '<input class="cf-register__checkbox" id="cf-reg-consent"'
    ' name="consent" type="checkbox" required="required">'
    '<span>I read the notice and accept that this traffic is logged, retained, '
    'and shareable with process servers.</span>'
    '</label>'
    # aria-live: the terminal readout below is the form\'s status channel. It
    # has to be a live region created with the form, not injected later, or the
    # announcement is unreliable.
    '<output class="cf-register__log" id="cf-register-log" aria-live="polite"'
    ' for="cf-reg-handle cf-reg-email cf-reg-tier cf-reg-note"></output>'
    '<div class="cf-register__actions">'
    '<button class="cf-btn cf-btn--primary cf-register__submit"'
    ' type="submit" id="cf-register-submit"><span>Transmit request'
    '</span></button>'
    '<button class="cf-btn cf-btn--secondary" type="button"'
    ' id="cf-register-copy"><span>Copy to clipboard</span></button>'
    '</div>'
    '<p class="cf-register__foot">'
    'Or write directly to '
    + _register_mail(REGISTRATION_ADDRESS) +
    '</p>'
    '</form>'
    '</div></div>'
)

ACCESS = (
    '<section class="cf-section reveal" id="connect-access"'
    ' aria-labelledby="connect-access-h">'
    + RAILS +
    '<span class="cf-section__label">Access</span>'
    '<div class="cf-section__head">'
    '<h2 class="cf-section__title" id="connect-access-h">Pick your access tier</h2>'
    '<p class="cf-section__sub">Every pass includes the watch log, the crew '
    'dossiers, the 2600 Hz carrier tone, and the usual amount of unsolicited '
    'correspondence.</p>'
    '</div>'
    '<div class="relative p-10" style="padding:2.5rem">'
    '<div class="pointer-events-none absolute inset-0 bg-connect-background-surface'
    ' bg-connect-grid" aria-hidden="true"></div>'
    '<ul class="cf-cardgrid" style="position:relative" aria-label="Access tiers">'
    '<li class="cf-ticket-tier--active"'
    ' style="border-right:1px solid var(--connect-border-default)">'
    '<h3 class="cf-cardgrid__title"'
    ' style="font-family:var(--connect-font-mono);font-size:.75rem;'
    'text-transform:uppercase;color:var(--connect-orange-400)">Observer</h3>'
    '<p class="cf-cardgrid__body" style="color:var(--cf-on-brand)">'
    'Read-only on the board. Full access to the wall, the roster, and the '
    'paste mirror.</p>'
    '<span><button type="button" class="cf-btn cf-btn--secondary"'
    ' style="margin-top:auto" data-cf-register-open="Observer"'
    '><span>Enter free</span></button></span>'
    '</li>'
    '<li>'
    '<h3 class="cf-cardgrid__title"'
    ' style="font-family:var(--connect-font-mono);font-size:.75rem;'
    'text-transform:uppercase">Intruder</h3>'
    '<p class="cf-cardgrid__body">$495 for one session. You get the shell, the '
    'typewriter, and the privilege to type something elite.</p>'
    '<span><button type="button" class="cf-btn cf-btn--secondary"'
    ' style="margin-top:auto" data-cf-register-open="Intruder"'
    '><span>Take the pass</span></button></span>'
    '</li>'
    '<li>'
    '<h3 class="cf-cardgrid__title"'
    ' style="font-family:var(--connect-font-mono);font-size:.75rem;'
    'text-transform:uppercase">Swarm</h3>'
    '<p class="cf-cardgrid__body">$495 per seat, five seats minimum. Ten or more '
    'and the whole crew walks in at half price.</p>'
    '<span><button type="button" class="cf-btn cf-btn--secondary"'
    ' style="margin-top:auto" data-cf-register-open="Swarm"'
    '><span>Bring the boat</span></button></span>'
    '</li>'
    '</ul>'
    '<p class="cf-section__sub" style="margin-top:1.5rem;text-align:center">'
    '$100 off for anyone with a .gov, .mil, .org, or .edu address. '
    'Phoneseals get a carrier tone on request.</p>'
    '</div>' + REGISTER + '</section>'
)



AGENDA_DAYS = [
    ("Day 01 · recon", [
        ("09:00", "Carrier up", "Modem handshake, answered politely."),
        ("11:30", "Blue box session", "2600 Hz, two tones of regret."),
        ("14:00", "The paste mirror", "Watch the wall ingest itself."),
        ("18:00", "Tripwire check", "Confirm you are still expected."),
    ]),
    ("Day 02 · escalate", [
        ("09:00", "Fingerprints", "Every browser you have ever used."),
        ("12:00", "Dossier review", "Ten codenames, ten open tabs."),
        ("15:00", "Privilege escalation", "Cursor to root, respectfully."),
        ("19:00", "After-hours tavern", "The electronic army meets."),
    ]),
    ("Day 03 · gtfo", [
        ("09:00", "Exfil review", "Show me what you took, and when."),
        ("12:30", "Court order literacy", "What a subpoena actually compels."),
        ("15:00", "Cleanup", "Zero the traces, keep the grudge."),
        ("17:00", "Drop carrier", "Ctrl+D. Touch grass. Post about it later."),
    ]),
]


def agenda_markup():
    days = []
    for title, entries in AGENDA_DAYS:
        items = []
        for t, name, blurb in entries:
            items.append(
                '<li class="cf-agenda__item">'
                '<span class="cf-agenda__dot" aria-hidden="true"></span>'
                '<span class="cf-agenda__time">%s</span>'
                '<h4 class="cf-agenda__title">%s</h4>'
                '<p class="cf-cardgrid__body" style="max-width:none">%s</p>'
                '</li>' % (t, name, blurb)
            )
        days.append(
            '<div class="cf-agenda__day">'
            '<h3 class="cf-agenda__date">%s</h3>'
            '<ul class="cf-agenda__list">%s</ul></div>' % (title, "".join(items))
        )
    return "".join(days)


AGENDA = (
    '<section class="cf-section reveal" id="connect-agenda"'
    ' aria-labelledby="connect-agenda-h">'
    + RAILS +
    '<span class="cf-section__label">Agenda</span>'
    '<div class="cf-section__head">'
    '<h2 class="cf-section__title" id="connect-agenda-h">The watch, at a glance</h2>'
    '<p class="cf-section__sub">Three days, one wall, and a strictly enforced '
    'policy of unfriendliness.</p>'
    '</div>'
    '<div class="relative" style="padding:2.5rem">'
    '<div class="pointer-events-none absolute inset-0'
    ' bg-connect-background-surface bg-connect-grid connect-grid-no-border"'
    ' aria-hidden="true"></div>'
    '<div class="cf-agenda" style="position:relative">' + agenda_markup() +
    '</div></div></section>'
)

FAQS = [
    ("Is any of this real?",
     "No live targets, no real credentials, no real 0days. It is browser theatre "
     "and an homage to a decade of internet folklore. Nothing here points at "
     "anything you do not already own."),
    ("What actually happens to my traffic?",
     "It is fingerprinted, correlated with public records, and handed to a wall "
     "log that nobody has ever read out loud. The retention story is part of the "
     "joke and also the entire premise."),
    ("Why does the terminal type on its own?",
     "The boot sequence injects a fixed transcript once JS is confirmed live. "
     "It writes to a scoped element, never eval, never fetch."),
    ("Do I need JavaScript?",
     "You get a static roster, the full legal notice, and every link. You lose "
     "the matrix rain, the typewriter, and the crew dossiers."),
    ("Can I use this in a talk or a deck?",
     "Yes. Credit Hack the Planet, link htp.sh, and do not present it as a "
     "tooling recommendation."),
    ("How do I get out?",
     "Ctrl+D, the exit command, or close the tab. The other two options are "
     "worse and the board has opinions about them."),
]


def faq_markup():
    out = []
    for i, (q, a) in enumerate(FAQS):
        last = " cf-faq--last" if i == len(FAQS) - 1 else ""
        out.append(
            '<div class="cf-faq cf-faq--connect%s">'
            '<button type="button" aria-expanded="false" class="cf-faq__trigger">'
            '<span class="cf-faq__question">%s</span>'
            '<span class="cf-faq__chevron" style="transform:rotate(0deg)"'
            ' aria-hidden="true">'
            '<svg width="20" height="20" viewBox="0 0 24 24" fill="none"'
            ' stroke="currentColor" stroke-width="1.5">'
            '<path stroke-linecap="round" stroke-linejoin="round"'
            ' d="M19.5 8.25l-7.5 7.5-7.5-7.5"></path></svg></span></button>'
            '<div class="cf-faq__answer-wrap" aria-hidden="true">'
            '<div class="cf-faq__answer-clip">'
            '<div class="cf-faq__answer">%s</div>'
            '</div></div></div>' % (last, q, a)
        )
    return "".join(out)


FAQ = (
    '<section class="cf-section reveal" id="connect-faq"'
    ' aria-labelledby="connect-faq-h">'
    + RAILS +
    '<span class="cf-section__label">FAQ</span>'
    '<div class="cf-section__head">'
    '<h2 class="cf-section__title" id="connect-faq-h">Before you knock</h2>'
    '<p class="cf-section__sub">The six questions everyone asks, answered '
    'without a subpoena.</p>'
    '</div>'
    '<div class="cf-panel bg-connect-grid connect-grid-no-border">'
    + faq_markup() +
    '</div></section>'
)

TICKER_ITEMS = [
    "10 ghost crew on the roster",
    "15 years of uninterrupted watching",
    "0 successful evasions",
    "3 exits, none of them flattering",
    "Access from $0",
]


def ticker_half():
    spans = []
    for t in TICKER_ITEMS:
        spans.append(
            '<span class="cf-ticker__item">'
            '<span class="cf-ticker__dot" aria-hidden="true">&middot;</span>'
            '<span>%s</span></span>' % t
        )
    return '<div class="cf-ticker__half">' + "".join(spans) + '</div>'


BUILD = (
    '<section class="cf-section reveal" id="connect-build"'
    ' aria-labelledby="connect-build-h">'
    '<div class="cf-build-card" data-hero-card>'
    '<div class="cf-build-card__canvas-fill" aria-hidden="true">'
    '<section class="bdp-hero" data-variant="cloud" aria-hidden="true">'
    '<div class="bdp-shake"><canvas class="bdp-canvas" aria-hidden="true">'
    '</canvas></div></section></div>'
    '<div class="cf-line-pattern cf-line-pattern--fade-top"'
    ' data-line-direction="vertical"'
    ' style="--cf-line-size-default:2px;--cf-line-gap-default:7px;'
    '--cf-line-color-default:#3ed678" aria-hidden="true"></div>'
    '<h2 class="cf-build-card__title" id="connect-build-h">'
    'Pick up the handset.</h2>'
    '<div class="cf-build-card__actions">'
    # data-cf-register-open with no value opens the panel without touching the
    # pre-filled tier. Kept a button, not an #anchor, so it is a real control
    # in the tab order and can move focus — which an href jump to a further-down
    # section would not do.
    '<button type="button" class="cf-btn cf-btn--secondary"'
    ' data-cf-register-open><span>Register now</span></button>'
    '<a href="#connect-faq" class="cf-btn cf-btn--on-orange'
    ' cf-btn--full-mobile"><span>Read the fine print</span></a></div>'
    '</div>'
    '<div class="cf-ticker" aria-hidden="true">'
    '<div class="cf-ticker__track animate-cf-ticker motion-reduce:animate-none">'
    + ticker_half() + ticker_half() +
    '</div></div>'
    '<div style="text-align:center;padding:2rem 1rem 0">'
    '<button type="button" class="cf-btn cf-btn--secondary"'
    ' data-cf-register-open><span>Get in now</span></button></div>'
    '</section>'
)

SECTIONS = (
    DIVIDER + PILLARS + DIVIDER + SPEAKERS + DIVIDER + STATS
    + DIVIDER + ACCESS + DIVIDER + AGENDA + DIVIDER + FAQ
    + DIVIDER + BUILD + DIVIDER
)

# (anchor, payload, signature). The signature is a substring unique to the
# payload and is what actually makes this idempotent.
#
# The banner is not in this list — see the note where NAV used to be. The globe
# is what still lands before <main>; the banner is installed by inject_nav.py
# against its own anchor, ahead of the globe.
ANCHORS = [
    ('<main class="site" id="main-content">', GLOBE,
     'class="globe-source"'),
    ('<nav aria-label="Social" class="links">', HERO,
     'class="cf-hero" data-hero-root'),
    ('<p class="section-title">// status</p>', SECTIONS,
     'id="connect-why"'),
]


def _drop_block(html, sig, anchor, path, label):
    """Remove the previously injected payload identified by `sig`.

    Raises SystemExit rather than guessing if the block cannot be located
    exactly: a partial removal would leave orphaned markup behind, and a silent
    no-op would mean the edit never reached the page.
    """
    start = html.find(sig)
    if start < 0:
        return html
    if html.count(sig) != 1:
        sys.stderr.write(
            '%s: %s signature appears %d times; refusing to guess which block '
            'to replace\n' % (path, label, html.count(sig)))
        raise SystemExit(1)

    end = html.find(anchor)
    if end < 0 or end < start:
        sys.stderr.write(
            '%s: %s anchor not found after the signature; the document is not '
            'in the shape this script injects into\n' % (path, label))
        raise SystemExit(1)

    print('  %-10s replacing existing block' % label)
    return html[:start] + html[end:]


def main():
    args = [a for a in sys.argv[1:]]
    check_only = '--check' in args
    if check_only:
        args.remove('--check')
    replace = []
    if '--replace' in args:
        args.remove('--replace')
        # Bare `--replace` means all three, which is what you want after editing
        # more than one payload in a single pass.
        if args and args[0].startswith('+'):
            replace = ['globe', 'hero', 'sections']
            args.pop(0)
        elif args and not args[0].endswith('.html'):
            replace.append(args.pop(0))
    # Optional path override, so this can be run against a scratch copy to
    # verify that the live public/index.html still matches the source of truth.
    path = args[0] if args else os.path.join('public', 'index.html')

    with io.open(path, encoding='utf-8') as fh:
        html = fh.read()
    before = len(html)

    if MARKER in html:
        print('marker present: %s' % MARKER)
    else:
        print('marker absent: %s' % MARKER)

    pending = 0
    for label, (anchor, payload, sig) in zip(
            ('globe', 'hero', 'sections'), ANCHORS):
        if sig in html and label in replace:
            # --replace <label>: drop the block this payload owns, so an edit to
            # the source of truth actually reaches the document.
            #
            # The block's boundaries are derived from the markup rather than
            # hardcoded: it was inserted immediately *before* its anchor, so it
            # ends where the anchor begins and it starts at the payload's own
            # signature. That only works because every payload is inserted as
            # one contiguous unit — which is why none of them may be split.
            html = _drop_block(html, sig, anchor, path, label)
        if html.count(sig) > 0:
            print('  %-10s present (x%d) - skipped' % (label, html.count(sig)))
            continue
        found = html.count(anchor)
        if found != 1:
            sys.stderr.write(
                '%s: anchor matched %d times (expected 1): %s\n'
                % (label, found, anchor))
            return 1
        html = html.replace(anchor, payload + anchor)
        pending += 1
        print('  %-10s injected' % label)

    if check_only:
        print('check only: nothing written')
        return 0

    if pending == 0:
        print('nothing to do; %s is already up to date' % path)
        return 0

    # Marker goes on <html> so a second run is a cheap no-op.
    html = html.replace('<html lang="en">', '<html lang="en" ' + MARKER + '>', 1)

    with io.open(path, 'w', encoding='utf-8') as fh:
        fh.write(html)

    print('injected %d payloads (+%d bytes) into %s'
          % (pending, len(html) - before, path))
    return 0


if __name__ == '__main__':
    sys.exit(main())
