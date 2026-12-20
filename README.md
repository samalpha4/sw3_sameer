# PortalTab — Cross-Window Physics Handoff

> **Script Wars 2026 · TASK_03 (`PORTAL_TAB.JS`) · MODERATE (200 pts) · 100% Pure Vanilla HTML, CSS & JavaScript**

A multi-window physics sandbox where a glowing ball seamlessly glides **across separate browser windows placed side-by-side** (plus optional vertical top/bottom portals and 3+ window chains!) using the **BroadcastChannel API**, **Window geometry coordinates**, and **delta-time `requestAnimationFrame`**.

- **Repository:** https://github.com/samalpha4/sw3_sameer
- **Live Demo:** https://samalpha4.github.io/sw3_sameer/

---

## Screenshots & Demo

| Side-by-Side Portal Connected (`WIN-C8EA → WIN-D703`) | Staggered Crossover — Mid-Handoff Ripple (Exact Y-Alignment!) |
| --- | --- |
| ![Side-by-Side Portal Handoff](screenshots/portal-side-by-side.jpg) | ![Staggered Portal Mid-Handoff](screenshots/staggered-portal.jpg) |

| Heartbeat / Peer Disconnect — Edge Reverted to Solid Wall (`1400 px/s` Trail) |
| --- |
| ![Disconnected Solid Wall](screenshots/disconnected-wall.jpg) |

---

## Checkpoints & User Stories Checklist

### Checkpoint 1 — Physics & Peer Discovery (100 pts)
- [x] Smooth delta-time-based motion (`dt` clamped to `<= 0.05s`) via `requestAnimationFrame` with fading neon motion trail and optional **Zero-G / Gravity** toggle.
- [x] Click-and-flick slingshot launcher (mouse & touch) with aim vector line and live `px/s` readout.
- [x] Automatic peer discovery over `BroadcastChannel('portaltab-sync')` using `crypto.randomUUID()` window IDs.
- [x] Compact HUD showing Window ID (`WIN-XXXX`), connection status, peer count, active portal edges, ball speed, handoff counter, and **Spawn Ball** / **+ Open 2nd Window** controls.

### Checkpoint 2 — Horizontal Portal Handoff & Heartbeat (100 pts)
- [x] Shared desktop coordinate mapping accounting for browser chrome height and side borders (`window.screenX`, `window.screenY`, `outerWidth/Height`, `innerWidth/Height`).
- [x] Seamless left/right horizontal handoff preserving vertical screen alignment, velocity vector, and angle—only triggering inside the **exact overlapping portal span** (non-overlapping corners still bounce cleanly as solid walls!).
- [x] Glowing animated portal energy slit + CSS edge gradient along the exact overlapping edge segment.
- [x] Distributed heartbeat (`400ms` ping, `120ms` window-move polling, **`1400ms` timeout**) that reverts disconnected edges back to solid walls within `1.4s` (strictly within the `1–2s` requirement).
- [x] Instant teardown on `beforeunload` / `pagehide` (`PEER_GOODBYE`, cancels `rAF`, clears intervals, closes `BroadcastChannel`).
- [x] **(Bonus)** Vertical **top/bottom** portal handoff and **3+ connected windows** supported automatically by `computePortalEdges()`.
- [x] **(Bonus)** `HANDOFF_ACK` failsafe rescues the ball locally if the target window closes at the exact crossover millisecond.

---

## How to Test (Two Side-by-Side Windows)

1. Open the app URL in a desktop browser (`https://samalpha4.github.io/sw3_sameer/` or `http://127.0.0.1:8767/`).
2. Click **`+ Open 2nd Window`** (or manually open the same URL in a second window and drag it side-by-side).
3. Wait < 1 second — both HUDs switch to green (`1 peer connected`), and the shared vertical edge glows cyan along the **exact overlapping height**.
4. Click **`Launch`** or **click-and-flick** the ball toward the glowing edge and watch it cross seamlessly between windows!
5. Try closing the second window — the portal edge reverts to a solid wall **immediately** (`PEER_GOODBYE`), or within `1.4s` if killed abruptly (heartbeat timeout).

---

## README Questions

### Question 01
> *What exact values are you sending over `BroadcastChannel` when the ball crosses over? If Window B is placed slightly lower than Window A on my screen, show me where you adjust the ball's `y` position so it lines up.*

When the ball exits a portal edge, `buildHandoffPayload()` ([`portal-math.js`](portal-math.js), lines 208–228) sends this exact `BALL_HANDOFF` object:

```js
{
  type: 'BALL_HANDOFF',
  handoffId,                                           // crypto.randomUUID()
  fromId,                                              // sender window UUID
  toId: portal.peerId,                                 // target window UUID
  edge: portal.edge,                                   // 'right' | 'left' | 'bottom' | 'top'
  screenX: Number((selfBounds.x + ball.x).toFixed(2)), // desktop-space X
  screenY: Number((selfBounds.y + ball.y).toFixed(2)), // desktop-space Y
  vx: Number(ball.vx.toFixed(2)),                      // horizontal velocity (px/s)
  vy: Number(ball.vy.toFixed(2)),                      // vertical velocity (px/s)
  speed: Number(Math.hypot(ball.vx, ball.vy).toFixed(2)),
  angleRad: Number(Math.atan2(ball.vy, ball.vx).toFixed(4)),
  radius: ball.radius,
  hue: ball.hue,
  senderTimestamp: Date.now()
}
```

**Aligning `y` when Window B sits lower than Window A:**
On receipt, `handleChannelMessage()` refreshes Window B's viewport bounds (`myBounds = getWindowBounds(WINDOW_ID)`) and calls `translateIncomingBall(msg, myBounds)` ([`portal-math.js`](portal-math.js), lines 238–285):

```js
const rawLocalY = msg.screenY - myBounds.y;
let y = clamp(rawLocalY, r + inset, Math.max(r + inset, myBounds.height - r - inset));
```

**Worked example (verified by unit tests):**
- Window A starts at `y = 100`. The ball exits Window A at local `ball.y = 260`, so Window A broadcasts `screenY = 100 + 260 = 360`.
- Window B is placed **100px lower** (`myBounds.y = 200`).
- Window B calculates `localY = 360 - 200 = 160`.
- Physically on your monitor: Window A (`100 + 260 = 360px`) and Window B (`200 + 160 = 360px`) align to the exact pixel!

---

### Question 02
> *Walk me through the exact frame where the ball hits the portal edge. How do you stop the first window from sending multiple handoff messages and spawning duplicate balls?*

On the exact `requestAnimationFrame` tick where `ball.x + r >= w` (moving right with `ball.vx > 0`) inside the active portal span, four layers work together to make duplicate handoffs impossible:

1. **Synchronous single-frame ownership lock (`initiateHandoff` in [`app.js`](app.js), lines 242–293):**
   Before calling `post(payload)`, the sender checks `if (ball.inTransit || !ball.active) return;`, then **synchronously sets `ball.active = false` and `ball.inTransit = true`**. Even if another animation frame fires before the peer responds, the ball is already removed from Window A's physics simulation and cannot fire a second handoff.
2. **Idempotent `handoffId` deduplication (`handleChannelMessage` in [`app.js`](app.js), lines 351–354):**
   Every handoff carries a unique `crypto.randomUUID()`. The receiver keeps a bounded `seenHandoffIds` `Set` (last 64 IDs) and immediately ignores any duplicate message with an already-seen ID.
3. **Directional velocity guard + entry inset + cooldown:**
   - Sender only triggers `'right'` handoff when `ball.vx > 0` (moving *into* the portal).
   - Receiver spawns the ball safely inside its edge (`x = r + 4`) with `handoffCooldown = 0.14s` (140ms) so it cannot immediately bounce back into the sender.
4. **`HANDOFF_ACK` failsafe & deterministic startup tie-breaker:**
   - Receiver replies with `{ type: 'HANDOFF_ACK', handoffId, toId }`. If Window B closes at the exact millisecond the ball crosses over (no ACK within `260ms`), Window A rescues its backup ball locally so it never vanishes.
   - When a brand-new second window opens while Window A already holds a ball, both compare UUIDs (`WINDOW_ID > msg.id` yields its copy) so only **1 ball** exists across all windows.

---

## Running Locally & Deployment

No build step required:

```bash
python -m http.server 8767 --directory sw3_sameer
# Open http://127.0.0.1:8767 in 2 windows side-by-side
```

Deploy straight from `main` / `/ (root)` on **GitHub Pages**, **Vercel**, **Netlify**, or **Cloudflare Pages**.

---

*Built for Script Wars 2026.*
