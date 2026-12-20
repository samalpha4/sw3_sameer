/**
 * PortalTab — Cross-Window Physics Handoff Controller
 * Pure Vanilla ES6+ JavaScript using BroadcastChannel API & requestAnimationFrame.
 */
(function () {
  'use strict';

  const {
    CONFIG,
    getWindowBounds,
    computePortalEdges,
    isInsidePortalSpan,
    buildHandoffPayload,
    translateIncomingBall,
    clamp,
    clampSpeed,
  } = window.PortalMath;

  // Unique window identity via crypto.randomUUID() (with fallback for non-secure contexts)
  function createId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return `win-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`;
  }

  const WINDOW_ID = createId();
  const WINDOW_LABEL = `WIN-${WINDOW_ID.slice(0, 4).toUpperCase()}`;

  // DOM References
  const el = {
    canvas: document.getElementById('arenaCanvas'),
    connDot: document.getElementById('connDot'),
    windowIdBadge: document.getElementById('windowIdBadge'),
    peerStatusText: document.getElementById('peerStatusText'),
    portalLinksBadge: document.getElementById('portalLinksBadge'),
    hintText: document.getElementById('hintText'),
    openPeerBtn: document.getElementById('openPeerBtn'),
    spawnBtn: document.getElementById('spawnBtn'),
    launchBtn: document.getElementById('launchBtn'),
    gravityBtn: document.getElementById('gravityBtn'),
    telSpeed: document.getElementById('telSpeed'),
    telHandoffs: document.getElementById('telHandoffs'),
    telBounds: document.getElementById('telBounds'),
    glows: {
      left: document.getElementById('glowLeft'),
      right: document.getElementById('glowRight'),
      top: document.getElementById('glowTop'),
      bottom: document.getElementById('glowBottom'),
    },
  };

  const ctx = el.canvas.getContext('2d');
  const channel =
    typeof BroadcastChannel === 'function' ? new BroadcastChannel(CONFIG.CHANNEL_NAME) : null;

  // Core State
  let myBounds = getWindowBounds(WINDOW_ID);
  const peers = new Map(); // peerId -> { id, label, x, y, width, height, lastSeen, hasBall }
  let portals = { right: null, left: null, top: null, bottom: null };
  let gravityEnabled = false;
  let handoffCount = 0;
  let lastFrameTime = performance.now();
  let rafId = null;
  let heartbeatTimerId = null;
  let movePollTimerId = null;
  let lastMoveKey = '';
  let animPhase = 0;

  // Deduplication guard against duplicate BALL_HANDOFF messages
  const seenHandoffIds = new Set();
  // Pending ACK rescue timers (if peer vanishes at exact crossover millisecond)
  const pendingAckTimers = new Map();

  // Ball state (starts active ONLY in the first window; peer stays ready to receive)
  const ball = {
    active: true,
    inTransit: false,
    x: Math.max(80, window.innerWidth * 0.5),
    y: Math.max(80, window.innerHeight * 0.5),
    vx: 360,
    vy: -210,
    radius: CONFIG.BALL_RADIUS,
    hue: 190,
    handoffCooldown: 0,
    trail: [],
  };

  // Visual energy ripples emitted on portal entry/exit and wall bounces
  const ripples = [];

  // Pointer click-and-flick slingshot state
  const aim = {
    dragging: false,
    pointerId: null,
    anchorX: 0,
    anchorY: 0,
    currentX: 0,
    currentY: 0,
  };

  function recordSeenHandoff(id) {
    seenHandoffIds.add(id);
    if (seenHandoffIds.size > CONFIG.MAX_SEEN_HANDOFFS) {
      const oldest = seenHandoffIds.values().next().value;
      seenHandoffIds.delete(oldest);
    }
  }

  function spawnRipple(x, y, color, maxRadius = 70) {
    ripples.push({ x, y, radius: 6, maxRadius, alpha: 0.9, color });
  }

  function resizeCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = window.innerWidth;
    const height = window.innerHeight;
    el.canvas.width = Math.max(1, Math.floor(width * dpr));
    el.canvas.height = Math.max(1, Math.floor(height * dpr));
    el.canvas.style.width = `${width}px`;
    el.canvas.style.height = `${height}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    myBounds = getWindowBounds(WINDOW_ID);
    if (ball.active) {
      ball.x = clamp(ball.x, ball.radius, Math.max(ball.radius, width - ball.radius));
      ball.y = clamp(ball.y, ball.radius, Math.max(ball.radius, height - ball.radius));
    }
    recomputePortals();
    broadcastHeartbeat();
  }

  function recomputePortals() {
    const now = Date.now();
    // Prune expired peers (heartbeat timeout <= 1.4s reverts edge back to solid wall)
    let pruned = false;
    for (const [id, peer] of peers.entries()) {
      if (now - peer.lastSeen > CONFIG.PEER_TIMEOUT_MS) {
        peers.delete(id);
        pruned = true;
      }
    }

    portals = computePortalEdges(myBounds, Array.from(peers.values()));
    updateHudUI();
    updateEdgeGlowOverlays();

    // If a peer vanished while holding no ball and nobody else has it, we stay calm
    if (pruned) {
      el.telBounds.textContent = `${myBounds.x},${myBounds.y}`;
    }
  }

  function updateEdgeGlowOverlays() {
    ['left', 'right', 'top', 'bottom'].forEach((edge) => {
      const node = el.glows[edge];
      const p = portals[edge];
      if (!p) {
        node.classList.remove('is-active');
        return;
      }
      node.classList.add('is-active');
      node.style.setProperty('--glow-start', `${p.localStart}px`);
      node.style.setProperty('--glow-size', `${Math.max(0, p.localEnd - p.localStart)}px`);
    });
  }

  function updateHudUI() {
    el.windowIdBadge.textContent = WINDOW_LABEL;
    const peerCount = peers.size;
    el.connDot.classList.toggle('is-connected', peerCount > 0);
    el.peerStatusText.textContent =
      peerCount === 0
        ? 'Searching for peer…'
        : peerCount === 1
          ? '1 peer connected'
          : `${peerCount} peers connected`;

    const activeEdges = [];
    if (portals.left) activeEdges.push(`← ${portals.left.peerLabel}`);
    if (portals.right) activeEdges.push(`${portals.right.peerLabel} →`);
    if (portals.top) activeEdges.push(`↑ ${portals.top.peerLabel}`);
    if (portals.bottom) activeEdges.push(`↓ ${portals.bottom.peerLabel}`);

    if (activeEdges.length > 0) {
      el.portalLinksBadge.textContent = `Portal: ${activeEdges.join(' · ')}`;
      el.portalLinksBadge.classList.add('is-linked');
      el.hintText.textContent = 'Portal active! Flick the ball toward the glowing edge to cross windows.';
    } else if (peerCount > 0) {
      el.portalLinksBadge.textContent = 'Peer found — move side-by-side';
      el.portalLinksBadge.classList.remove('is-linked');
      el.hintText.textContent = 'Place both browser windows next to each other (horizontal or vertical) to open a portal.';
    } else {
      el.portalLinksBadge.textContent = 'No portal linked';
      el.portalLinksBadge.classList.remove('is-linked');
      el.hintText.textContent = 'Open a 2nd window side-by-side to link a horizontal portal · Drag anywhere to flick-launch';
    }

    el.openPeerBtn.hidden = peerCount >= 1;
    el.telBounds.textContent = `${myBounds.x},${myBounds.y}`;
  }

  // BroadcastChannel messaging
  function post(message) {
    if (!channel) return;
    try {
      channel.postMessage(message);
    } catch (_err) {
      // Ignore closed channel errors during teardown
    }
  }

  function broadcastHeartbeat() {
    myBounds = getWindowBounds(WINDOW_ID);
    post({
      type: 'PEER_HEARTBEAT',
      id: WINDOW_ID,
      label: WINDOW_LABEL,
      bounds: myBounds,
      hasBall: ball.active,
      timestamp: Date.now(),
    });
  }

  function claimBallHere(customPos = null) {
    // Ask all other windows to release their ball copy so only 1 ball exists
    post({ type: 'CLAIM_BALL', ownerId: WINDOW_ID, timestamp: Date.now() });
    pendingAckTimers.forEach((timerId) => clearTimeout(timerId));
    pendingAckTimers.clear();

    ball.active = true;
    ball.inTransit = false;
    ball.handoffCooldown = 0.05;
    ball.x = customPos ? customPos.x : myBounds.viewportW * 0.5;
    ball.y = customPos ? customPos.y : myBounds.viewportH * 0.5;
    ball.vx = customPos && Number.isFinite(customPos.vx) ? customPos.vx : 320 * (Math.random() < 0.5 ? 1 : -1);
    ball.vy = customPos && Number.isFinite(customPos.vy) ? customPos.vy : -160 + (Math.random() * 120 - 60);
    ball.trail = [];
    spawnRipple(ball.x, ball.y, '#22d3ee', 82);
    broadcastHeartbeat();
  }

  function initiateHandoff(portal) {
    // Single-frame atomic lock: deactivate local ball BEFORE sending message
    if (ball.inTransit || !ball.active) return;

    const handoffId = createId();
    const payload = buildHandoffPayload({
      handoffId,
      fromId: WINDOW_ID,
      portal,
      ball,
      selfBounds: myBounds,
    });

    // Backup snapshot in case the target window dies before ACKing
    const rescueBall = {
      x: clamp(ball.x, ball.radius + 4, myBounds.viewportW - ball.radius - 4),
      y: clamp(ball.y, ball.radius + 4, myBounds.viewportH - ball.radius - 4),
      vx: portal.edge === 'right' ? -Math.abs(ball.vx) : portal.edge === 'left' ? Math.abs(ball.vx) : ball.vx,
      vy: portal.edge === 'bottom' ? -Math.abs(ball.vy) : portal.edge === 'top' ? Math.abs(ball.vy) : ball.vy,
    };

    // Freeze & hide local copy synchronously so no subsequent frame can re-send
    ball.active = false;
    ball.inTransit = true;
    ball.trail = [];
    handoffCount += 1;
    el.telHandoffs.textContent = String(handoffCount);

    spawnRipple(
      portal.edge === 'right' ? myBounds.viewportW : portal.edge === 'left' ? 0 : ball.x,
      portal.edge === 'bottom' ? myBounds.viewportH : portal.edge === 'top' ? 0 : ball.y,
      portal.edge === 'left' || portal.edge === 'right' ? '#22d3ee' : '#a78bfa',
      95
    );

    post(payload);

    // ACK failsafe: if receiver vanished mid-crossing, bounce ball back safely
    const rescueTimer = window.setTimeout(() => {
      pendingAckTimers.delete(handoffId);
      if (ball.inTransit && !ball.active) {
        ball.active = true;
        ball.inTransit = false;
        ball.x = rescueBall.x;
        ball.y = rescueBall.y;
        ball.vx = rescueBall.vx;
        ball.vy = rescueBall.vy;
        ball.handoffCooldown = 0.1;
        spawnRipple(ball.x, ball.y, '#fbbf24', 70);
      }
    }, CONFIG.HANDOFF_ACK_TIMEOUT_MS);
    pendingAckTimers.set(handoffId, rescueTimer);
  }

  function handleChannelMessage(event) {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'PEER_HEARTBEAT' && msg.id && msg.id !== WINDOW_ID && msg.bounds) {
      const isNewPeer = !peers.has(msg.id);
      peers.set(msg.id, {
        ...msg.bounds,
        id: msg.id,
        label: msg.label || msg.id.slice(0, 4).toUpperCase(),
        lastSeen: Date.now(),
        hasBall: Boolean(msg.hasBall),
      });

      // Avoid two balls spawning when a brand-new second window opens!
      if (isNewPeer) {
        if (msg.hasBall && ball.active) {
          // Deterministic tie-breaker: lexically smaller UUID keeps the ball
          if (WINDOW_ID > msg.id) {
            ball.active = false;
            ball.inTransit = false;
            ball.trail = [];
          }
        }
        broadcastHeartbeat();
      }
      recomputePortals();
      return;
    }

    if (msg.type === 'PEER_GOODBYE' && msg.id) {
      peers.delete(msg.id);
      recomputePortals();
      return;
    }

    if (msg.type === 'CLAIM_BALL' && msg.ownerId !== WINDOW_ID) {
      ball.active = false;
      ball.inTransit = false;
      ball.trail = [];
      pendingAckTimers.forEach((t) => clearTimeout(t));
      pendingAckTimers.clear();
      return;
    }

    if (msg.type === 'HANDOFF_ACK' && msg.toId === WINDOW_ID && msg.handoffId) {
      const timerId = pendingAckTimers.get(msg.handoffId);
      if (timerId) {
        clearTimeout(timerId);
        pendingAckTimers.delete(msg.handoffId);
      }
      ball.inTransit = false;
      return;
    }

    if (msg.type === 'BALL_HANDOFF' && msg.toId === WINDOW_ID) {
      // Idempotency guard: never spawn duplicate balls for the same handoffId
      if (!msg.handoffId || seenHandoffIds.has(msg.handoffId)) return;
      recordSeenHandoff(msg.handoffId);

      // Update local viewport geometry immediately before translating screenY/screenX
      myBounds = getWindowBounds(WINDOW_ID);
      const arrived = translateIncomingBall(msg, myBounds);

      ball.active = true;
      ball.inTransit = false;
      ball.x = arrived.x;
      ball.y = arrived.y;
      ball.vx = arrived.vx;
      ball.vy = arrived.vy;
      ball.radius = arrived.radius;
      ball.hue = (arrived.hue + 18) % 360;
      ball.handoffCooldown = arrived.handoffCooldown;
      ball.trail = [];

      handoffCount += 1;
      el.telHandoffs.textContent = String(handoffCount);

      spawnRipple(
        arrived.entryEdge === 'left' ? 0 : arrived.entryEdge === 'right' ? myBounds.viewportW : ball.x,
        arrived.entryEdge === 'top' ? 0 : arrived.entryEdge === 'bottom' ? myBounds.viewportH : ball.y,
        arrived.entryEdge === 'left' || arrived.entryEdge === 'right' ? '#22d3ee' : '#a78bfa',
        95
      );

      // Confirm receipt so sender clears its failsafe timer
      post({
        type: 'HANDOFF_ACK',
        handoffId: msg.handoffId,
        toId: msg.fromId,
      });
    }
  }

  // Delta-time physics update
  function stepPhysics(dt) {
    animPhase += dt;

    // Update ripple effects
    for (let i = ripples.length - 1; i >= 0; i--) {
      const rp = ripples[i];
      rp.radius += (rp.maxRadius - rp.radius) * Math.min(1, dt * 8);
      rp.alpha -= dt * 1.9;
      if (rp.alpha <= 0.02) ripples.splice(i, 1);
    }

    if (!ball.active || aim.dragging) return;

    if (ball.handoffCooldown > 0) {
      ball.handoffCooldown = Math.max(0, ball.handoffCooldown - dt);
    }

    if (gravityEnabled) {
      ball.vy += 680 * dt;
    }

    ball.x += ball.vx * dt;
    ball.y += ball.vy * dt;

    const w = myBounds.viewportW;
    const h = myBounds.viewportH;
    const r = ball.radius;
    const canHandoff = ball.handoffCooldown <= 0 && !ball.inTransit;

    // RIGHT edge check
    if (ball.x + r >= w && ball.vx > 0) {
      if (canHandoff && portals.right && isInsidePortalSpan(ball.y, portals.right)) {
        initiateHandoff(portals.right);
        return;
      }
      ball.x = w - r;
      ball.vx = -Math.abs(ball.vx) * (gravityEnabled ? 0.94 : 1);
      spawnRipple(w, ball.y, 'rgba(148,163,184,0.8)', 44);
    }

    // LEFT edge check
    if (ball.x - r <= 0 && ball.vx < 0) {
      if (canHandoff && portals.left && isInsidePortalSpan(ball.y, portals.left)) {
        initiateHandoff(portals.left);
        return;
      }
      ball.x = r;
      ball.vx = Math.abs(ball.vx) * (gravityEnabled ? 0.94 : 1);
      spawnRipple(0, ball.y, 'rgba(148,163,184,0.8)', 44);
    }

    // BOTTOM edge check
    if (ball.y + r >= h && ball.vy > 0) {
      if (canHandoff && portals.bottom && isInsidePortalSpan(ball.x, portals.bottom)) {
        initiateHandoff(portals.bottom);
        return;
      }
      ball.y = h - r;
      ball.vy = -Math.abs(ball.vy) * (gravityEnabled ? 0.9 : 1);
      spawnRipple(ball.x, h, 'rgba(148,163,184,0.8)', 44);
    }

    // TOP edge check
    if (ball.y - r <= 0 && ball.vy < 0) {
      if (canHandoff && portals.top && isInsidePortalSpan(ball.x, portals.top)) {
        initiateHandoff(portals.top);
        return;
      }
      ball.y = r;
      ball.vy = Math.abs(ball.vy) * (gravityEnabled ? 0.94 : 1);
      spawnRipple(ball.x, 0, 'rgba(148,163,184,0.8)', 44);
    }

    // Keep subtle trail
    ball.trail.push({ x: ball.x, y: ball.y });
    if (ball.trail.length > CONFIG.TRAIL_LENGTH) {
      ball.trail.shift();
    }

    el.telSpeed.textContent = String(Math.round(Math.hypot(ball.vx, ball.vy)));
  }

  // Render arena, grid, glowing portal slits, ripples, slingshot aim, and ball
  function render() {
    const w = myBounds.viewportW;
    const h = myBounds.viewportH;
    ctx.clearRect(0, 0, w, h);

    // Subtle reference grid
    ctx.save();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.055)';
    ctx.lineWidth = 1;
    const step = 48;
    ctx.beginPath();
    for (let x = step; x < w; x += step) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    for (let y = step; y < h; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    ctx.stroke();
    ctx.restore();

    // Draw active portal energy slits along exact overlapping spans
    drawPortalSlit(portals.right, w, h);
    drawPortalSlit(portals.left, w, h);
    drawPortalSlit(portals.top, w, h);
    drawPortalSlit(portals.bottom, w, h);

    // Draw ripples
    for (let i = 0; i < ripples.length; i++) {
      const rp = ripples[i];
      ctx.save();
      ctx.strokeStyle = rp.color;
      ctx.globalAlpha = Math.max(0, rp.alpha);
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(rp.x, rp.y, rp.radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // Slingshot click-and-flick aim vector
    if (aim.dragging) {
      const dx = aim.anchorX - aim.currentX;
      const dy = aim.anchorY - aim.currentY;
      const clamped = clampSpeed(dx * 5.2, dy * 5.2);
      const speed = Math.round(Math.hypot(clamped.vx, clamped.vy));

      ctx.save();
      ctx.strokeStyle = 'rgba(34, 211, 238, 0.65)';
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 6]);
      ctx.beginPath();
      ctx.moveTo(aim.anchorX, aim.anchorY);
      ctx.lineTo(aim.anchorX + clamped.vx * 0.22, aim.anchorY + clamped.vy * 0.22);
      ctx.stroke();
      ctx.setLineDash([]);

      // Draw pullback band
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(aim.anchorX, aim.anchorY);
      ctx.lineTo(aim.currentX, aim.currentY);
      ctx.stroke();

      // Speed label near anchor
      ctx.font = '600 12px ui-monospace, Consolas, monospace';
      ctx.fillStyle = '#e2e8f0';
      ctx.fillText(`${speed} px/s`, aim.anchorX + 24, aim.anchorY - 18);
      ctx.restore();
    }

    // Draw ball trail & ball
    if (ball.active) {
      const trailLen = ball.trail.length;
      for (let i = 0; i < trailLen; i++) {
        const pt = ball.trail[i];
        const ratio = (i + 1) / trailLen;
        ctx.save();
        ctx.fillStyle = `hsla(${ball.hue}, 92%, 62%, ${(ratio * 0.28).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, ball.radius * ratio * 0.85, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // Outer glow
      ctx.save();
      const glow = ctx.createRadialGradient(
        ball.x,
        ball.y,
        ball.radius * 0.2,
        ball.x,
        ball.y,
        ball.radius * 2.4
      );
      glow.addColorStop(0, `hsla(${ball.hue}, 95%, 68%, 0.45)`);
      glow.addColorStop(1, `hsla(${ball.hue}, 95%, 60%, 0)`);
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(ball.x, ball.y, ball.radius * 2.4, 0, Math.PI * 2);
      ctx.fill();

      // Crisp sphere body
      const sphere = ctx.createRadialGradient(
        ball.x - ball.radius * 0.32,
        ball.y - ball.radius * 0.32,
        ball.radius * 0.12,
        ball.x,
        ball.y,
        ball.radius
      );
      sphere.addColorStop(0, '#ffffff');
      sphere.addColorStop(0.32, `hsl(${ball.hue}, 95%, 68%)`);
      sphere.addColorStop(1, `hsl(${ball.hue}, 82%, 38%)`);
      ctx.fillStyle = sphere;
      ctx.beginPath();
      ctx.arc(ball.x, ball.y, ball.radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    } else if (peers.size > 0) {
      // Subtle center watermark when the ball is visiting a neighbor window
      ctx.save();
      ctx.font = '600 13px ui-monospace, Consolas, monospace';
      ctx.fillStyle = 'rgba(148, 163, 184, 0.32)';
      ctx.textAlign = 'center';
      ctx.fillText('Ball is in neighbor window — waiting for return…', w * 0.5, h * 0.5);
      ctx.restore();
    }
  }

  function drawPortalSlit(portal, w, h) {
    if (!portal) return;
    const isHorizontal = portal.edge === 'left' || portal.edge === 'right';
    const color = isHorizontal ? '#22d3ee' : '#a78bfa';
    const pulse = 0.72 + Math.sin(animPhase * 6) * 0.28;

    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 5;
    ctx.shadowColor = color;
    ctx.shadowBlur = 18 * pulse;
    ctx.lineCap = 'round';
    ctx.beginPath();

    if (portal.edge === 'right') {
      ctx.moveTo(w - 2.5, portal.localStart);
      ctx.lineTo(w - 2.5, portal.localEnd);
    } else if (portal.edge === 'left') {
      ctx.moveTo(2.5, portal.localStart);
      ctx.lineTo(2.5, portal.localEnd);
    } else if (portal.edge === 'bottom') {
      ctx.moveTo(portal.localStart, h - 2.5);
      ctx.lineTo(portal.localEnd, h - 2.5);
    } else if (portal.edge === 'top') {
      ctx.moveTo(portal.localStart, 2.5);
      ctx.lineTo(portal.localEnd, 2.5);
    }
    ctx.stroke();

    // Flowing dash shimmer along the portal
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.shadowBlur = 0;
    ctx.setLineDash([12, 18]);
    ctx.lineDashOffset = -animPhase * 90;
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }

  function tick(now) {
    const dt = Math.min(0.05, Math.max(0.001, (now - lastFrameTime) / 1000));
    lastFrameTime = now;

    stepPhysics(dt);
    render();
    rafId = window.requestAnimationFrame(tick);
  }

  // Click-and-flick launch handlers
  function onPointerDown(event) {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    const rect = el.canvas.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;

    // Claim the ball in this window if user starts flicking here
    if (!ball.active) {
      post({ type: 'CLAIM_BALL', ownerId: WINDOW_ID, timestamp: Date.now() });
      ball.active = true;
      ball.inTransit = false;
    }

    aim.dragging = true;
    aim.pointerId = event.pointerId;
    aim.anchorX = px;
    aim.anchorY = py;
    aim.currentX = px;
    aim.currentY = py;

    ball.x = px;
    ball.y = py;
    ball.vx = 0;
    ball.vy = 0;
    ball.trail = [];
    if (el.canvas.setPointerCapture) {
      try {
        el.canvas.setPointerCapture(event.pointerId);
      } catch (_err) {
        // Ignore capture failure on synthetic pointers
      }
    }
  }

  function onPointerMove(event) {
    if (!aim.dragging || event.pointerId !== aim.pointerId) return;
    const rect = el.canvas.getBoundingClientRect();
    aim.currentX = event.clientX - rect.left;
    aim.currentY = event.clientY - rect.top;
  }

  function onPointerUp(event) {
    if (!aim.dragging || event.pointerId !== aim.pointerId) return;
    aim.dragging = false;
    aim.pointerId = null;

    const dx = aim.anchorX - aim.currentX;
    const dy = aim.anchorY - aim.currentY;
    const dragDist = Math.hypot(dx, dy);

    if (dragDist < 8) {
      // Quick click gives a gentle random boost
      const angle = Math.random() * Math.PI * 2;
      ball.vx = Math.cos(angle) * 420;
      ball.vy = Math.sin(angle) * 420;
    } else {
      const clamped = clampSpeed(dx * 5.2, dy * 5.2);
      ball.vx = clamped.vx;
      ball.vy = clamped.vy;
    }

    spawnRipple(ball.x, ball.y, `hsl(${ball.hue}, 95%, 65%)`, 58);
    broadcastHeartbeat();
  }

  // Controls
  function bindEvents() {
    window.addEventListener('resize', resizeCanvas);
    el.canvas.addEventListener('pointerdown', onPointerDown);
    el.canvas.addEventListener('pointermove', onPointerMove);
    el.canvas.addEventListener('pointerup', onPointerUp);
    el.canvas.addEventListener('pointercancel', onPointerUp);

    el.openPeerBtn.addEventListener('click', () => {
      const w = Math.max(460, Math.min(640, Math.floor(window.screen.availWidth / 2) - 20));
      const h = Math.max(460, Math.min(680, window.screen.availHeight - 100));
      const left = Math.min(window.screen.availWidth - w, Math.max(0, window.screenX + window.outerWidth + 8));
      const top = Math.max(0, window.screenY);
      const features = `popup=yes,width=${w},height=${h},left=${left},top=${top}`;
      window.open(window.location.href, '_blank', features);
    });

    el.spawnBtn.addEventListener('click', () => claimBallHere());

    el.launchBtn.addEventListener('click', () => {
      if (!ball.active) {
        claimBallHere();
      }
      // Prefer aiming toward an active right/left portal so testing feels instant!
      let angle;
      if (portals.right) angle = (Math.random() - 0.5) * 0.55;
      else if (portals.left) angle = Math.PI + (Math.random() - 0.5) * 0.55;
      else angle = Math.random() * Math.PI * 2;
      const speed = 560 + Math.random() * 200;
      ball.vx = Math.cos(angle) * speed;
      ball.vy = Math.sin(angle) * speed;
      spawnRipple(ball.x, ball.y, '#22d3ee', 64);
    });

    el.gravityBtn.addEventListener('click', () => {
      gravityEnabled = !gravityEnabled;
      el.gravityBtn.textContent = gravityEnabled ? 'Gravity' : 'Zero-G';
      el.gravityBtn.setAttribute('aria-pressed', String(gravityEnabled));
    });

    if (channel) {
      channel.addEventListener('message', handleChannelMessage);
    }

    // Clean teardown on window close (reverts neighbor portal to solid wall immediately)
    const cleanup = () => {
      post({ type: 'PEER_GOODBYE', id: WINDOW_ID });
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (heartbeatTimerId !== null) clearInterval(heartbeatTimerId);
      if (movePollTimerId !== null) clearInterval(movePollTimerId);
      pendingAckTimers.forEach((t) => clearTimeout(t));
      pendingAckTimers.clear();
      if (channel) channel.close();
    };

    window.addEventListener('beforeunload', cleanup);
    window.addEventListener('pagehide', cleanup);
  }

  function startLoops() {
    // Periodic heartbeat + expired peer pruning
    heartbeatTimerId = window.setInterval(() => {
      recomputePortals();
      broadcastHeartbeat();
    }, CONFIG.HEARTBEAT_INTERVAL_MS);

    // Poll window.screenX/screenY because browsers don't fire a native window "move" event
    movePollTimerId = window.setInterval(() => {
      const next = getWindowBounds(WINDOW_ID);
      const key = `${next.x},${next.y},${next.width},${next.height},${next.viewportW},${next.viewportH}`;
      if (key !== lastMoveKey) {
        lastMoveKey = key;
        myBounds = next;
        recomputePortals();
        broadcastHeartbeat();
      }
    }, CONFIG.MOVE_POLL_INTERVAL_MS);

    lastFrameTime = performance.now();
    rafId = window.requestAnimationFrame(tick);
  }

  function init() {
    resizeCanvas();
    bindEvents();
    broadcastHeartbeat();
    startLoops();
  }

  init();
})();
