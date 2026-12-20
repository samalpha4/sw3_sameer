/**
 * PortalTab — Pure Coordinate Mapping, Portal Adjacency & Handoff Math
 * Zero DOM dependencies so every formula can be unit-tested in Node.
 */
(function (root) {
  'use strict';

  const CONFIG = {
    CHANNEL_NAME: 'portaltab-sync',
    HEARTBEAT_INTERVAL_MS: 400,
    MOVE_POLL_INTERVAL_MS: 120,
    PEER_TIMEOUT_MS: 1400, // Reverts portal edge to solid wall within 1.4s (1–2s target)
    HANDOFF_ACK_TIMEOUT_MS: 260,
    HANDOFF_COOLDOWN_SEC: 0.14,
    GAP_MIN_PX: -140, // Allows slight window overlap / OS drop-shadow borders
    GAP_MAX_PX: 260,  // Allows side-by-side gap, taskbar, or bezel spacing
    MIN_OVERLAP_PX: 60,
    BALL_RADIUS: 18,
    MAX_SPEED: 1400,
    MIN_HANDOFF_SPEED: 120,
    ENTRY_INSET_PX: 4,
    TRAIL_LENGTH: 18,
    MAX_SEEN_HANDOFFS: 64,
  };

  /**
   * Computes a window's content-viewport bounding box in shared desktop space,
   * accounting for browser chrome height (tabs + address bar) and side border.
   * @param {string} id
   * @param {{ screenX:number, screenY:number, outerWidth:number, outerHeight:number, innerWidth:number, innerHeight:number }} win
   */
  function getWindowBounds(id, win = window) {
    const outerW = Math.max(1, Math.round(win.outerWidth || win.innerWidth));
    const outerH = Math.max(1, Math.round(win.outerHeight || win.innerHeight));
    const innerW = Math.max(1, Math.round(win.innerWidth));
    const innerH = Math.max(1, Math.round(win.innerHeight));

    // Estimate browser chrome in OS pixels while staying zoom-safe:
    // outerWidth/outerHeight stay in desktop pixels even when page zoom != 100%.
    const isPopup = outerH - innerH < 52;
    const rawChromeY = outerH - innerH;
    const scaleHint = outerW / innerW;
    const useScaledChrome = Math.abs(scaleHint - 1) > 0.08 && rawChromeY > 140;
    const chromeY = useScaledChrome
      ? (isPopup ? 32 : 88)
      : Math.max(0, Math.min(180, rawChromeY));

    const contentH = Math.max(1, outerH - chromeY);
    const scaleX = outerW / innerW;
    const scaleY = contentH / innerH;

    return {
      id,
      // Desktop frame bounds (used for zoom-proof portal adjacency detection)
      x: Math.round(win.screenX),
      y: Math.round(win.screenY),
      width: outerW,
      height: outerH,
      // Content viewport mapping (converts local canvas px <-> desktop px)
      contentY: Math.round(win.screenY + chromeY),
      contentH,
      viewportW: innerW,
      viewportH: innerH,
      scaleX: Number(scaleX.toFixed(4)),
      scaleY: Number(scaleY.toFixed(4)),
      timestamp: Date.now(),
    };
  }

  /**
   * Returns overlap [start, end] and span length between two 1D intervals.
   */
  function intervalOverlap(aStart, aEnd, bStart, bEnd) {
    const start = Math.max(aStart, bStart);
    const end = Math.min(aEnd, bEnd);
    return { start, end, length: end - start };
  }

  /**
   * Detects the closest connected neighbor portal for each of the 4 edges:
   *  - 'right' / 'left' (horizontal side-by-side portals — Checkpoint 2)
   *  - 'bottom' / 'top' (vertical portals — Optional bonus)
   * Supports 2, 3, or more simultaneously open windows.
   *
   * @param {object} selfBounds
   * @param {Array<object>} peerBoundsList
   * @param {object} [opts]
   * @returns {{ right: object|null, left: object|null, top: object|null, bottom: object|null }}
   */
  function computePortalEdges(selfBounds, peerBoundsList, opts = {}) {
    const gapMin = opts.gapMin ?? CONFIG.GAP_MIN_PX;
    const gapMax = opts.gapMax ?? CONFIG.GAP_MAX_PX;
    const minOverlap = opts.minOverlap ?? CONFIG.MIN_OVERLAP_PX;

    const portals = { right: null, left: null, top: null, bottom: null };
    if (!selfBounds || !Array.isArray(peerBoundsList)) return portals;

    const sLeft = selfBounds.x;
    const sRight = selfBounds.x + selfBounds.width;
    const sTop = selfBounds.y;
    const sBottom = selfBounds.y + selfBounds.height;

    function consider(edge, candidate) {
      const current = portals[edge];
      if (!current || Math.abs(candidate.gap) < Math.abs(current.gap)) {
        portals[edge] = candidate;
      }
    }

    for (let i = 0; i < peerBoundsList.length; i++) {
      const peer = peerBoundsList[i];
      if (!peer || peer.id === selfBounds.id) continue;

      const pLeft = peer.x;
      const pRight = peer.x + peer.width;
      const pTop = peer.y;
      const pBottom = peer.y + peer.height;

      // Horizontal adjacency checks (requires vertical overlap)
      const vOverlap = intervalOverlap(sTop, sBottom, pTop, pBottom);
      if (vOverlap.length >= minOverlap) {
        const rightGap = pLeft - sRight;
        if (rightGap >= gapMin && rightGap <= gapMax) {
          const scaleY = selfBounds.scaleY || 1;
          consider('right', {
            edge: 'right',
            peerId: peer.id,
            peerLabel: peer.label || peer.id.slice(0, 4).toUpperCase(),
            peerBounds: peer,
            gap: rightGap,
            overlapStart: vOverlap.start,
            overlapEnd: vOverlap.end,
            localStart: Math.max(0, (vOverlap.start - (selfBounds.contentY ?? sTop)) / scaleY),
            localEnd: Math.min(selfBounds.viewportH ?? selfBounds.height, (vOverlap.end - (selfBounds.contentY ?? sTop)) / scaleY),
          });
        }

        const leftGap = sLeft - pRight;
        if (leftGap >= gapMin && leftGap <= gapMax) {
          const scaleY = selfBounds.scaleY || 1;
          consider('left', {
            edge: 'left',
            peerId: peer.id,
            peerLabel: peer.label || peer.id.slice(0, 4).toUpperCase(),
            peerBounds: peer,
            gap: leftGap,
            overlapStart: vOverlap.start,
            overlapEnd: vOverlap.end,
            localStart: Math.max(0, (vOverlap.start - (selfBounds.contentY ?? sTop)) / scaleY),
            localEnd: Math.min(selfBounds.viewportH ?? selfBounds.height, (vOverlap.end - (selfBounds.contentY ?? sTop)) / scaleY),
          });
        }
      }

      // Vertical adjacency checks (requires horizontal overlap)
      const hOverlap = intervalOverlap(sLeft, sRight, pLeft, pRight);
      if (hOverlap.length >= minOverlap) {
        const bottomGap = pTop - sBottom;
        if (bottomGap >= gapMin && bottomGap <= gapMax) {
          const scaleX = selfBounds.scaleX || 1;
          consider('bottom', {
            edge: 'bottom',
            peerId: peer.id,
            peerLabel: peer.label || peer.id.slice(0, 4).toUpperCase(),
            peerBounds: peer,
            gap: bottomGap,
            overlapStart: hOverlap.start,
            overlapEnd: hOverlap.end,
            localStart: Math.max(0, (hOverlap.start - sLeft) / scaleX),
            localEnd: Math.min(selfBounds.viewportW ?? selfBounds.width, (hOverlap.end - sLeft) / scaleX),
          });
        }

        const topGap = sTop - pBottom;
        if (topGap >= gapMin && topGap <= gapMax) {
          const scaleX = selfBounds.scaleX || 1;
          consider('top', {
            edge: 'top',
            peerId: peer.id,
            peerLabel: peer.label || peer.id.slice(0, 4).toUpperCase(),
            peerBounds: peer,
            gap: topGap,
            overlapStart: hOverlap.start,
            overlapEnd: hOverlap.end,
            localStart: Math.max(0, (hOverlap.start - sLeft) / scaleX),
            localEnd: Math.min(selfBounds.viewportW ?? selfBounds.width, (hOverlap.end - sLeft) / scaleX),
          });
        }
      }
    }

    return portals;
  }

  /**
   * Returns true if a ball center coordinate along an edge lies inside
   * that edge's active overlapping portal span.
   */
  function isInsidePortalSpan(posAlongEdge, portal) {
    if (!portal) return false;
    return posAlongEdge >= portal.localStart && posAlongEdge <= portal.localEnd;
  }

  /**
   * Builds the BroadcastChannel payload sent when the ball crosses a portal edge.
   * Converts local viewport (x, y) into shared desktop screen coordinates.
   */
  function buildHandoffPayload({ handoffId, fromId, portal, ball, selfBounds }) {
    const scaleX = selfBounds.scaleX || 1;
    const scaleY = selfBounds.scaleY || 1;
    const originY = selfBounds.contentY ?? selfBounds.y;
    return {
      type: 'BALL_HANDOFF',
      handoffId,
      fromId,
      toId: portal.peerId,
      edge: portal.edge, // edge of sender window that the ball exited
      screenX: Number((selfBounds.x + ball.x * scaleX).toFixed(2)),
      screenY: Number((originY + ball.y * scaleY).toFixed(2)),
      vx: Number(ball.vx.toFixed(2)),
      vy: Number(ball.vy.toFixed(2)),
      speed: Number(Math.hypot(ball.vx, ball.vy).toFixed(2)),
      angleRad: Number(Math.atan2(ball.vy, ball.vx).toFixed(4)),
      radius: ball.radius,
      hue: ball.hue,
      senderTimestamp: Date.now(),
    };
  }

  /**
   * Translates an incoming BALL_HANDOFF payload from shared desktop coordinates
   * into the receiving window's local viewport coordinates and safe entry velocity.
   *
   * Example: If Window B sits 100px lower than Window A (myBounds.y = 200 vs 100)
   * and the ball leaves Window A at local y = 260 (screenY = 360),
   * Window B spawns it at localY = 360 - 200 = 160 so it stays visually aligned!
   */
  function translateIncomingBall(msg, myBounds) {
    const r = Number.isFinite(msg.radius) ? msg.radius : CONFIG.BALL_RADIUS;
    const inset = CONFIG.ENTRY_INSET_PX;
    const minSpeed = CONFIG.MIN_HANDOFF_SPEED;
    const scaleX = myBounds.scaleX || 1;
    const scaleY = myBounds.scaleY || 1;
    const originY = myBounds.contentY ?? myBounds.y;
    const viewW = myBounds.viewportW ?? myBounds.width;
    const viewH = myBounds.viewportH ?? myBounds.height;

    const rawLocalX = (msg.screenX - myBounds.x) / scaleX;
    const rawLocalY = (msg.screenY - originY) / scaleY;

    let x = clamp(rawLocalX, r + inset, Math.max(r + inset, viewW - r - inset));
    let y = clamp(rawLocalY, r + inset, Math.max(r + inset, viewH - r - inset));
    let vx = msg.vx;
    let vy = msg.vy;

    if (msg.edge === 'right') {
      // Exited sender's RIGHT edge -> enters receiver's LEFT edge moving right
      x = r + inset;
      vx = Math.max(minSpeed, Math.abs(vx));
    } else if (msg.edge === 'left') {
      // Exited sender's LEFT edge -> enters receiver's RIGHT edge moving left
      x = Math.max(r + inset, viewW - r - inset);
      vx = -Math.max(minSpeed, Math.abs(vx));
    } else if (msg.edge === 'bottom') {
      // Exited sender's BOTTOM edge -> enters receiver's TOP edge moving down
      y = r + inset;
      vy = Math.max(minSpeed, Math.abs(vy));
    } else if (msg.edge === 'top') {
      // Exited sender's TOP edge -> enters receiver's BOTTOM edge moving up
      y = Math.max(r + inset, viewH - r - inset);
      vy = -Math.max(minSpeed, Math.abs(vy));
    }

    return {
      x,
      y,
      vx,
      vy,
      radius: r,
      hue: Number.isFinite(msg.hue) ? msg.hue : 190,
      entryEdge: oppositeEdge(msg.edge),
      handoffCooldown: CONFIG.HANDOFF_COOLDOWN_SEC,
    };
  }

  function oppositeEdge(edge) {
    if (edge === 'right') return 'left';
    if (edge === 'left') return 'right';
    if (edge === 'bottom') return 'top';
    if (edge === 'top') return 'bottom';
    return 'left';
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function clampSpeed(vx, vy, maxSpeed = CONFIG.MAX_SPEED) {
    const speed = Math.hypot(vx, vy);
    if (speed <= maxSpeed || speed === 0) return { vx, vy };
    const ratio = maxSpeed / speed;
    return { vx: vx * ratio, vy: vy * ratio };
  }

  const PortalMath = {
    CONFIG,
    getWindowBounds,
    intervalOverlap,
    computePortalEdges,
    isInsidePortalSpan,
    buildHandoffPayload,
    translateIncomingBall,
    oppositeEdge,
    clamp,
    clampSpeed,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = PortalMath;
  }
  if (root) {
    root.PortalMath = PortalMath;
  }
})(typeof window !== 'undefined' ? window : globalThis);
