
const TICK_MS = 200;
const WORLD_W = 960;
const WORLD_H = 640;
const MAX_INV = 20;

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
    this.loreMarkers = [{ id: 'marker-1', x: 760, y: 132, title: 'Broken Traveler Marker', text: 'The stone feels warm... though the air is cold.' }];
    this.lastTick = Date.now();
    this.tickHandle = null;
    this.seedWorld();
    this.startTicking();
  }

  seedWorld() {
    if (this.creatures.size) return;
    this.spawnCreature('squirrel', 160, 160);
    this.spawnCreature('squirrel', 210, 135);
    this.spawnCreature('turkey', 250, 500);
    this.spawnCreature('turkey', 180, 450);
    this.spawnCreature('wolf', 690, 200);
    this.spawnCreature('wolf', 810, 260);
    this.spawnCreature('wolf', 720, 420);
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

    const player = {
      id,
      name: 'Wayfarer',
      x: 480 + Math.floor(Math.random() * 50 - 25),
      y: 320 + Math.floor(Math.random() * 40 - 20),
      dx: 0,
      dy: 0,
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
      const dx = clamp(Number(msg.dx || 0), -4, 4);
      const dy = clamp(Number(msg.dy || 0), -4, 4);
      player.dx = dx;
      player.dy = dy;
      if (Math.abs(dx) > Math.abs(dy) && dx !== 0) player.facing = dx > 0 ? 'right' : 'left';
      else if (dy !== 0) player.facing = dy > 0 ? 'down' : 'up';
      player.x = clamp(player.x + dx, 16, WORLD_W - 32);
      player.y = clamp(player.y + dy, 16, WORLD_H - 32);
      this.pickupNearbyDrops(player);
      this.checkLoreMarkers(player);
      this.broadcast({ type: 'playerUpdate', player: sanitizePlayer(player) });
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
        player.x = 470;
        player.y = 320;
        player.respawnAt = null;
        this.broadcast({ type: 'chat', name: 'System', text: `${player.name} stumbles back to Hearthvale.` });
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
    this.creatures.set(id, {
      id,
      type,
      x,
      y,
      spawnX: x,
      spawnY: y,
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
    creature.x = creature.spawnX;
    creature.y = creature.spawnY;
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
    creature.x = clamp(creature.x + dx, 16, WORLD_W - 32);
    creature.y = clamp(creature.y + dy, 16, WORLD_H - 32);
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
        creature.x = clamp(creature.x + dx, 16, WORLD_W - 32);
        creature.y = clamp(creature.y + dy, 16, WORLD_H - 32);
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
    creature.x = clamp(creature.x + creature.dx, creature.spawnX - 90, creature.spawnX + 90);
    creature.y = clamp(creature.y + creature.dy, creature.spawnY - 90, creature.spawnY + 90);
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
    };
  }

  broadcastSnapshot() {
    const players = Object.fromEntries([...this.players.entries()].map(([id, p]) => [id, sanitizePlayer(p)]));
    const creatures = Object.fromEntries([...this.creatures.entries()].map(([id, c]) => [id, sanitizeCreature(c)]));
    const drops = Object.fromEntries(this.drops);
    const loreMarkers = this.loreMarkers;
    this.broadcast({ type: 'worldState', players, creatures, drops, loreMarkers });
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

function distance(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }
function randInt(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }
function randFloat(min, max) { return Math.random() * (max - min) + min; }
function round(n) { return Math.round(n * 10) / 10; }
function updateFacing(entity, dx, dy) {
  if (Math.abs(dx) > Math.abs(dy) && dx !== 0) entity.facing = dx > 0 ? 'right' : 'left';
  else if (dy !== 0) entity.facing = dy > 0 ? 'down' : 'up';
}
function deriveFacing(a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  if (Math.abs(dx) > Math.abs(dy)) return dx > 0 ? 'right' : 'left';
  return dy > 0 ? 'down' : 'up';
}
