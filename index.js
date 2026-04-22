
const TICK_MS = 100;
const WORLD_W = 960;
const WORLD_H = 640;
const WORLD_MARGIN = 20;
const MAX_INV = 20;
const PLAYER_BASE_SPEED = 3.2;
const PLAYER_ACCEL = 0.34;

const WORLD_SLICE = {
  name: 'Edrin Vale',
  pond: {
    name: 'Mirror Pond',
    cx: 760,
    cy: 132,
    rx: 96,
    ry: 54,
    shorelineWidth: 16,
  },
  town: {
    name: 'Edrin Vale',
    center: { x: 480, y: 320 },
    bounds: { x: 360, y: 228, w: 250, h: 170 },
  },
  buildings: [
    { id: 'inn', name: 'Wayfarer Inn', x: 404, y: 252, w: 86, h: 64 },
    { id: 'smith', name: 'Vale Smithy', x: 516, y: 256, w: 78, h: 58 },
    { id: 'hall', name: 'Town Hall', x: 452, y: 328, w: 96, h: 64 },
  ],
  trees: [
    { x: 322, y: 256, scale: 0.95, variant: 'oak' },
    { x: 336, y: 344, scale: 1.1, variant: 'oak' },
    { x: 618, y: 246, scale: 0.9, variant: 'pine' },
    { x: 648, y: 330, scale: 1.08, variant: 'pine' },
    { x: 706, y: 200, scale: 0.92, variant: 'willow' },
    { x: 832, y: 188, scale: 1.2, variant: 'willow' },
    { x: 858, y: 262, scale: 0.86, variant: 'oak' },
    { x: 258, y: 456, scale: 1.05, variant: 'oak' },
    { x: 640, y: 468, scale: 1.18, variant: 'pine' },
    { x: 734, y: 472, scale: 0.94, variant: 'pine' },
  ],
  labels: [
    { id: 'label-town', text: 'Edrin Vale', x: 472, y: 222 },
    { id: 'label-pond', text: 'Mirror Pond', x: 742, y: 58 },
  ],
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/ws') {
      const id = env.WORLD_ROOM.idFromName('global');
      const stub = env.WORLD_ROOM.get(id);
      return stub.fetch(request);
    }
    if (url.pathname === '/favicon.ico') {
      return new Response('', { status: 204 });
    }
    if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      return env.ASSETS.fetch(request);
    }
    return new Response('Missing static asset binding', { status: 500 });
  }
};

export class WorldRoom {
  constructor(state) {
    this.state = state;
    this.players = new Map();
    this.sessions = new Map();
    this.creatures = new Map();
    this.drops = new Map();
    this.worldSlice = WORLD_SLICE;
    this.loreMarkers = [{ id: 'marker-1', x: 760, y: 132, title: 'Broken Traveler Marker', text: 'The stone feels warm... though the air is cold.' }];
    this.lastTick = Date.now();
    this.tickHandle = null;
    this.seedWorld();
    this.startTicking();
  }

  seedWorld() {
    if (this.creatures.size) return;
    this.spawnCreature('squirrel', 170, 174);
    this.spawnCreature('squirrel', 228, 156);
    this.spawnCreature('turkey', 248, 486);
    this.spawnCreature('turkey', 194, 438);
    this.spawnCreature('wolf', 688, 226);
    this.spawnCreature('wolf', 818, 278);
    this.spawnCreature('wolf', 718, 432);
  }

  startTicking() {
    if (this.tickHandle) return;
    this.tickHandle = setInterval(() => this.tick(), TICK_MS);
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected websocket', { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const id = crypto.randomUUID();
    server.accept();

    const spawn = projectToWalkable(480 + randInt(-25, 25), 320 + randInt(-20, 20));
    const player = {
      id,
      name: 'Wayfarer',
      x: spawn.x,
      y: spawn.y,
      dx: 0,
      dy: 0,
      moveX: 0,
      moveY: 0,
      speed: PLAYER_BASE_SPEED,
      facing: 'down',
      hp: 50,
      maxHp: 50,
      attack: 5,
      defense: 2,
      level: 1,
      xp: 0,
      coins: 0,
      inventory: makeStarterInventory(),
      targetId: null,
      targetType: null,
      lastAttackAt: 0,
      attackCooldownMs: 700,
      autoCombat: true,
      respawnAt: null,
    };

    this.players.set(id, player);
    this.sessions.set(id, server);

    server.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(event.data);
        this.handleMessage(id, msg);
      } catch {}
    });

    server.addEventListener('close', () => {
      this.players.delete(id);
      this.sessions.delete(id);
      this.broadcast({ type: 'playerLeave', id });
    });

    server.send(JSON.stringify(this.makeSnapshot(id)));
    this.broadcast({ type: 'playerUpdate', player: sanitizePlayer(player) }, id);
    return new Response(null, { status: 101, webSocket: client });
  }

  handleMessage(id, msg) {
    const player = this.players.get(id);
    if (!player) return;

    if (msg.type === 'join') {
      player.name = String(msg.name || 'Wayfarer').slice(0, 20);
      this.broadcast({ type: 'playerUpdate', player: sanitizePlayer(player) });
      this.broadcast({ type: 'chat', name: 'System', text: `${player.name} entered Hearthvale.` });
      return;
    }

    if (msg.type === 'move') {
      if (player.hp <= 0) return;
      player.moveX = clamp(Number(msg.dx || 0), -4, 4);
      player.moveY = clamp(Number(msg.dy || 0), -4, 4);
      return;
    }

    if (msg.type === 'chat') {
      const text = String(msg.text || '').slice(0, 120);
      if (text) this.broadcast({ type: 'chat', name: player.name, text });
      return;
    }

    if (msg.type === 'manualAttack') {
      this.playerAttackNearest(player);
      return;
    }

    if (msg.type === 'clickAttack') {
      this.playerAttackAt(player, Number(msg.x), Number(msg.y));
      return;
    }

    if (msg.type === 'pickup') {
      const drop = this.drops.get(msg.dropId);
      if (drop && distance(player, drop) < 42) {
        this.addDropToPlayer(player, drop);
        this.drops.delete(drop.id);
        this.broadcastSnapshot();
      }
      return;
    }

    if (msg.type === 'toggleAutoCombat') {
      player.autoCombat = !player.autoCombat;
      this.sendTo(id, { type: 'playerUpdate', player: sanitizePlayer(player) });
      this.sendTo(id, { type: 'chat', name: 'System', text: `Auto combat ${player.autoCombat ? 'enabled' : 'disabled'}.` });
      return;
    }
  }

  tick() {
    const now = Date.now();

    for (const player of this.players.values()) {
      if (player.hp <= 0 && player.respawnAt && now >= player.respawnAt) {
        player.hp = player.maxHp;
        player.moveX = 0;
        player.moveY = 0;
        player.dx = 0;
        player.dy = 0;
        const spawn = projectToWalkable(470, 320);
        player.x = spawn.x;
        player.y = spawn.y;
        player.respawnAt = null;
        this.broadcast({ type: 'chat', name: 'System', text: `${player.name} stumbles back to Hearthvale.` });
      }

      if (player.hp > 0) {
        this.movePlayer(player);
        this.pickupNearbyDrops(player);
        this.checkLoreMarkers(player);
      }

      if (player.autoCombat && player.hp > 0) this.playerAttackNearest(player, true);
    }

    for (const creature of this.creatures.values()) {
      if (creature.dead) {
        if (creature.respawnAt && now >= creature.respawnAt) this.resetCreature(creature);
        continue;
      }

      const target = this.findNearestPlayer(creature, creature.aggroRange);
      creature.targetId = target?.id || null;
      if (target && target.hp > 0) {
        this.moveCreatureToward(creature, target, creature.speed);
        if (distance(creature, target) < creature.attackRange && now - creature.lastAttackAt >= creature.attackCooldownMs) {
          creature.lastAttackAt = now;
          this.applyDamageToPlayer(target, creature);
        }
      } else {
        this.wanderCreature(creature);
      }
    }

    this.broadcastSnapshot();
  }

  movePlayer(player) {
    const intent = normalizeVector(player.moveX, player.moveY);
    const targetDx = intent.x * player.speed;
    const targetDy = intent.y * player.speed;

    player.dx = lerp(player.dx, targetDx, PLAYER_ACCEL);
    player.dy = lerp(player.dy, targetDy, PLAYER_ACCEL);

    if (Math.abs(player.dx) < 0.05) player.dx = 0;
    if (Math.abs(player.dy) < 0.05) player.dy = 0;

    if (player.dx !== 0 || player.dy !== 0) {
      const next = projectToWalkable(player.x + player.dx, player.y + player.dy);
      player.x = next.x;
      player.y = next.y;
      if (Math.abs(player.dx) > Math.abs(player.dy)) player.facing = player.dx > 0 ? 'right' : 'left';
      else player.facing = player.dy > 0 ? 'down' : 'up';
    }
  }

  applyDamageToPlayer(player, creature) {
    const dmg = Math.max(1, creature.attack - player.defense + randInt(-1, 1));
    player.hp = Math.max(0, player.hp - dmg);
    this.broadcast({ type: 'floatingText', x: player.x + 8, y: player.y - 4, text: `-${dmg}`, color: '#ff9a9a' });
    if (player.hp <= 0) {
      player.respawnAt = Date.now() + 3000;
      this.broadcast({ type: 'chat', name: 'System', text: `${player.name} was defeated by a ${creature.type}.` });
    }
  }

  playerAttackNearest(player, auto = false) {
    if (player.hp <= 0) return;
    const now = Date.now();
    if (now - player.lastAttackAt < player.attackCooldownMs) return;

    const target = this.findNearestCreature(player, 52);
    if (!target) return;
    player.lastAttackAt = now;
    player.targetId = target.id;
    player.targetType = 'creature';
    player.facing = deriveFacing(player, target);
    this.applyDamageToCreature(player, target, auto ? 'auto' : 'manual');
  }

  playerAttackAt(player, x, y) {
    if (Number.isNaN(x) || Number.isNaN(y)) return;
    let chosen = null;
    let chosenDist = Infinity;
    for (const creature of this.creatures.values()) {
      if (creature.dead) continue;
      const d = Math.hypot(creature.x - x, creature.y - y);
      if (d < 28 && distance(player, creature) < 72 && d < chosenDist) {
        chosen = creature;
        chosenDist = d;
      }
    }
    if (!chosen) return;
    if (Date.now() - player.lastAttackAt < player.attackCooldownMs) return;
    player.lastAttackAt = Date.now();
    player.targetId = chosen.id;
    player.targetType = 'creature';
    player.facing = deriveFacing(player, chosen);
    this.applyDamageToCreature(player, chosen, 'manual');
  }

  applyDamageToCreature(player, creature, source) {
    const weaponBonus = getEquippedWeaponBonus(player.inventory);
    const dmg = Math.max(1, player.attack + weaponBonus - creature.defense + randInt(-1, 1));
    creature.hp = Math.max(0, creature.hp - dmg);
    this.broadcast({ type: 'floatingText', x: creature.x + 10, y: creature.y - 2, text: `-${dmg}`, color: '#fff2a8' });
    if (creature.type === 'squirrel') {
      creature.fleeFrom = player.id;
    }
    if (creature.hp <= 0) {
      creature.dead = true;
      creature.respawnAt = Date.now() + creature.respawnMs;
      player.xp += creature.xpReward;
      player.coins += creature.coinReward;
      this.broadcast({ type: 'chat', name: 'System', text: `${player.name} defeated a ${creature.type}.` });
      this.spawnDropsForCreature(creature);
      this.sendTo(player.id, { type: 'chat', name: 'System', text: `+${creature.xpReward} XP, +${creature.coinReward} coins.` });
    }
  }

  spawnDropsForCreature(creature) {
    for (const item of getCreatureDropTable(creature.type)) {
      if (Math.random() <= item.chance) {
        const drop = {
          id: crypto.randomUUID(),
          x: creature.x + randInt(-8, 8),
          y: creature.y + randInt(-8, 8),
          item: { name: item.name, type: item.type, quantity: item.quantity ?? 1, attackBonus: item.attackBonus ?? 0 },
        };
        this.drops.set(drop.id, drop);
      }
    }
  }

  addDropToPlayer(player, drop) {
    const openIndex = player.inventory.findIndex((slot) => !slot);
    if (openIndex === -1) {
      this.sendTo(player.id, { type: 'chat', name: 'System', text: 'Inventory full.' });
      return false;
    }
    player.inventory[openIndex] = drop.item;
    this.sendTo(player.id, { type: 'chat', name: 'System', text: `Picked up ${drop.item.name}.` });
    return true;
  }

  pickupNearbyDrops(player) {
    for (const drop of this.drops.values()) {
      if (distance(player, drop) < 20) {
        if (this.addDropToPlayer(player, drop)) this.drops.delete(drop.id);
      }
    }
  }

  checkLoreMarkers(player) {
    for (const marker of this.loreMarkers) {
      if (distance(player, marker) < 26 && !player.lastLoreAt) {
        player.lastLoreAt = marker.id;
        this.sendTo(player.id, { type: 'chat', name: marker.title, text: marker.text });
      }
    }
  }

  spawnCreature(type, x, y) {
    const base = CREATURES[type];
    const id = crypto.randomUUID();
    const spawn = projectToWalkable(x, y);
    this.creatures.set(id, {
      id,
      type,
      x: spawn.x,
      y: spawn.y,
      spawnX: spawn.x,
      spawnY: spawn.y,
      dx: 0,
      dy: 0,
      facing: 'down',
      hp: base.hp,
      maxHp: base.hp,
      attack: base.attack,
      defense: base.defense,
      speed: base.speed,
      aggroRange: base.aggroRange,
      attackRange: base.attackRange,
      attackCooldownMs: base.attackCooldownMs,
      lastAttackAt: 0,
      respawnMs: base.respawnMs,
      xpReward: base.xpReward,
      coinReward: base.coinReward,
      wanderTicks: 0,
      dead: false,
      state: 'idle',
      targetId: null,
      respawnAt: null,
      fleeFrom: null,
    });
  }

  resetCreature(creature) {
    const base = CREATURES[creature.type];
    const spawn = projectToWalkable(creature.spawnX, creature.spawnY);
    creature.x = spawn.x;
    creature.y = spawn.y;
    creature.hp = creature.maxHp = base.hp;
    creature.dead = false;
    creature.respawnAt = null;
    creature.targetId = null;
    creature.fleeFrom = null;
    creature.state = 'idle';
  }

  moveCreatureToward(creature, target, speed) {
    const angle = Math.atan2(target.y - creature.y, target.x - creature.x);
    const dx = Math.cos(angle) * speed;
    const dy = Math.sin(angle) * speed;
    const next = projectToWalkable(creature.x + dx, creature.y + dy);
    creature.x = next.x;
    creature.y = next.y;
    updateFacing(creature, dx, dy);
    creature.state = 'chase';
  }

  wanderCreature(creature) {
    if (creature.type === 'squirrel' && creature.fleeFrom) {
      const foe = this.players.get(creature.fleeFrom);
      if (foe && distance(creature, foe) < 90) {
        const angle = Math.atan2(creature.y - foe.y, creature.x - foe.x);
        const dx = Math.cos(angle) * (creature.speed + 0.7);
        const dy = Math.sin(angle) * (creature.speed + 0.7);
        const next = projectToWalkable(creature.x + dx, creature.y + dy);
        creature.x = next.x;
        creature.y = next.y;
        updateFacing(creature, dx, dy);
        creature.state = 'flee';
        return;
      }
      creature.fleeFrom = null;
    }

    creature.wanderTicks -= 1;
    if (creature.wanderTicks <= 0) {
      creature.wanderTicks = randInt(4, 14);
      creature.dx = randFloat(-1, 1) * creature.speed;
      creature.dy = randFloat(-1, 1) * creature.speed;
    }
    const next = projectToWalkable(
      clamp(creature.x + creature.dx, creature.spawnX - 90, creature.spawnX + 90),
      clamp(creature.y + creature.dy, creature.spawnY - 90, creature.spawnY + 90)
    );
    creature.x = next.x;
    creature.y = next.y;
    updateFacing(creature, creature.dx, creature.dy);
    creature.state = 'wander';
  }

  findNearestPlayer(creature, range) {
    let best = null;
    let bestDist = Infinity;
    for (const player of this.players.values()) {
      if (player.hp <= 0) continue;
      const d = distance(creature, player);
      if (d < range && d < bestDist) {
        best = player;
        bestDist = d;
      }
    }
    return best;
  }

  findNearestCreature(player, range) {
    let best = null;
    let bestDist = Infinity;
    for (const creature of this.creatures.values()) {
      if (creature.dead) continue;
      const d = distance(creature, player);
      if (d < range && d < bestDist) {
        best = creature;
        bestDist = d;
      }
    }
    return best;
  }

  makeSnapshot(selfId) {
    return {
      type: 'snapshot',
      selfId,
      players: Object.fromEntries([...this.players.entries()].map(([id, p]) => [id, sanitizePlayer(p)])),
      creatures: Object.fromEntries([...this.creatures.entries()].map(([id, c]) => [id, sanitizeCreature(c)])),
      drops: Object.fromEntries(this.drops),
      loreMarkers: this.loreMarkers,
      worldSlice: this.worldSlice,
    };
  }

  broadcastSnapshot() {
    const players = Object.fromEntries([...this.players.entries()].map(([id, p]) => [id, sanitizePlayer(p)]));
    const creatures = Object.fromEntries([...this.creatures.entries()].map(([id, c]) => [id, sanitizeCreature(c)]));
    const drops = Object.fromEntries(this.drops);
    const loreMarkers = this.loreMarkers;
    const worldSlice = this.worldSlice;
    this.broadcast({ type: 'worldState', players, creatures, drops, loreMarkers, worldSlice });
  }

  broadcast(payload, exceptId = null) {
    const data = JSON.stringify(payload);
    for (const [id, ws] of this.sessions.entries()) {
      if (id === exceptId) continue;
      try { ws.send(data); } catch { this.sessions.delete(id); this.players.delete(id); }
    }
  }

  sendTo(id, payload) {
    const ws = this.sessions.get(id);
    if (!ws) return;
    try { ws.send(JSON.stringify(payload)); } catch {}
  }
}

const CREATURES = {
  squirrel: { hp: 10, attack: 1, defense: 0, speed: 1.2, aggroRange: 0, attackRange: 24, attackCooldownMs: 1300, respawnMs: 4000, xpReward: 5, coinReward: 1 },
  turkey: { hp: 18, attack: 2, defense: 1, speed: 1.0, aggroRange: 0, attackRange: 24, attackCooldownMs: 1200, respawnMs: 5000, xpReward: 8, coinReward: 2 },
  wolf: { hp: 35, attack: 6, defense: 2, speed: 1.6, aggroRange: 110, attackRange: 28, attackCooldownMs: 1000, respawnMs: 7000, xpReward: 20, coinReward: 6 },
};

function getCreatureDropTable(type) {
  if (type === 'squirrel') return [
    { name: 'Small Fur', type: 'material', chance: 0.7 },
    { name: 'Acorn', type: 'material', chance: 0.45 },
  ];
  if (type === 'turkey') return [
    { name: 'Turkey Meat', type: 'material', chance: 0.9 },
    { name: 'Feather', type: 'material', chance: 0.65 },
  ];
  return [
    { name: 'Wolf Pelt', type: 'material', chance: 0.8 },
    { name: 'Raw Meat', type: 'material', chance: 0.7 },
    { name: 'Wolf Fang', type: 'material', chance: 0.25 },
    { name: 'Iron Sword', type: 'weapon', attackBonus: 5, chance: 0.1 },
  ];
}

function makeStarterInventory() {
  const inv = new Array(MAX_INV).fill(null);
  inv[0] = { name: 'Rusty Sword', type: 'weapon', attackBonus: 2, equipped: true };
  inv[1] = { name: "Traveler's Thread", type: 'trinket', lore: true };
  return inv;
}

function getEquippedWeaponBonus(inventory) {
  return inventory.filter(Boolean).find((item) => item.type === 'weapon' && item.equipped)?.attackBonus || 0;
}

function sanitizePlayer(player) {
  return {
    id: player.id,
    name: player.name,
    x: round(player.x),
    y: round(player.y),
    dx: round(player.dx),
    dy: round(player.dy),
    facing: player.facing,
    hp: player.hp,
    maxHp: player.maxHp,
    level: player.level,
    xp: player.xp,
    coins: player.coins,
    autoCombat: player.autoCombat,
    inventory: player.inventory,
  };
}

function sanitizeCreature(creature) {
  return {
    id: creature.id,
    type: creature.type,
    x: round(creature.x),
    y: round(creature.y),
    hp: creature.hp,
    maxHp: creature.maxHp,
    facing: creature.facing,
    dead: creature.dead,
    state: creature.state,
  };
}

function normalizeVector(x, y) {
  if (!x && !y) return { x: 0, y: 0 };
  const magnitude = Math.hypot(x, y);
  if (!magnitude) return { x: 0, y: 0 };
  return { x: x / magnitude, y: y / magnitude };
}

function projectToWalkable(x, y) {
  let nx = clamp(x, WORLD_MARGIN, WORLD_W - WORLD_MARGIN * 1.5);
  let ny = clamp(y, WORLD_MARGIN, WORLD_H - WORLD_MARGIN * 1.5);

  for (const building of WORLD_SLICE.buildings) {
    const pad = 8;
    if (pointInRect(nx, ny, building.x - pad, building.y - pad, building.w + pad * 2, building.h + pad * 2)) {
      const left = Math.abs(nx - (building.x - pad));
      const right = Math.abs(nx - (building.x + building.w + pad));
      const top = Math.abs(ny - (building.y - pad));
      const bottom = Math.abs(ny - (building.y + building.h + pad));
      const min = Math.min(left, right, top, bottom);
      if (min === left) nx = building.x - pad;
      else if (min === right) nx = building.x + building.w + pad;
      else if (min === top) ny = building.y - pad;
      else ny = building.y + building.h + pad;
    }
  }

  const pond = WORLD_SLICE.pond;
  const dx = (nx - pond.cx) / pond.rx;
  const dy = (ny - pond.cy) / pond.ry;
  const depth = dx * dx + dy * dy;
  if (depth < 1) {
    const angle = Math.atan2(ny - pond.cy, nx - pond.cx);
    nx = pond.cx + Math.cos(angle) * (pond.rx + pond.shorelineWidth * 0.45);
    ny = pond.cy + Math.sin(angle) * (pond.ry + pond.shorelineWidth * 0.45);
  }

  return {
    x: clamp(nx, WORLD_MARGIN, WORLD_W - WORLD_MARGIN * 1.5),
    y: clamp(ny, WORLD_MARGIN, WORLD_H - WORLD_MARGIN * 1.5),
  };
}

function pointInRect(x, y, rx, ry, rw, rh) {
  return x >= rx && x <= rx + rw && y >= ry && y <= ry + rh;
}

function distance(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }
function randInt(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }
function randFloat(min, max) { return Math.random() * (max - min) + min; }
function round(n) { return Math.round(n * 10) / 10; }
function lerp(a, b, t) { return a + (b - a) * t; }
function updateFacing(entity, dx, dy) {
  if (Math.abs(dx) > Math.abs(dy) && dx !== 0) entity.facing = dx > 0 ? 'right' : 'left';
  else if (dy !== 0) entity.facing = dy > 0 ? 'down' : 'up';
}
function deriveFacing(a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  if (Math.abs(dx) > Math.abs(dy)) return dx > 0 ? 'right' : 'left';
  return dy > 0 ? 'down' : 'up';
}
