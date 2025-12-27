const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: "*" }
});

app.use(express.static(path.join(__dirname, 'public')));

// Game rooms
const rooms = new Map();

// Weapons config (shared with client)
const WEAPONS = [
    { name: 'Standard', reloadTime: 50, power: 13, damage: 30, radius: 40, splash: 20, projectiles: 1, spread: 0, gravity: 0.25, size: 5, cluster: 0 },
    { name: 'Heavy', reloadTime: 90, power: 11, damage: 50, radius: 70, splash: 35, projectiles: 1, spread: 0, gravity: 0.35, size: 8, cluster: 0 },
    { name: 'Shotgun', reloadTime: 60, power: 14, damage: 15, radius: 25, splash: 10, projectiles: 5, spread: 0.15, gravity: 0.25, size: 4, cluster: 0 },
    { name: 'Cluster', reloadTime: 80, power: 12, damage: 20, radius: 30, splash: 15, projectiles: 1, spread: 0, gravity: 0.25, size: 6, cluster: 6 }
];

class GameRoom {
    constructor(id) {
        this.id = id;
        this.players = new Map();
        this.terrain = [];
        this.projectiles = [];
        this.gameStarted = false;
        this.gameOver = false;
        this.winner = null;
        this.W = 2400;
        this.H = 1200;
        this.lastUpdate = Date.now();
    }

    generateTerrain() {
        this.terrain = [];
        const segments = 80;
        const segmentWidth = this.W / segments;
        const seed = Math.random() * 1000;

        for (let i = 0; i <= segments; i++) {
            const x = i * segmentWidth;
            let height = this.H * 0.4;
            height += Math.sin(i * 0.08 + seed) * 100;
            height += Math.sin(i * 0.04 + 1 + seed) * 70;
            height += Math.sin(i * 0.15 + seed) * 40;
            height += (this.seededRandom(i + seed) - 0.5) * 25;
            this.terrain.push({ x, y: this.H - height });
        }
    }

    seededRandom(seed) {
        const x = Math.sin(seed * 12.9898) * 43758.5453;
        return x - Math.floor(x);
    }

    getTerrainHeight(x) {
        const segmentWidth = this.W / (this.terrain.length - 1);
        const index = x / segmentWidth;
        const i = Math.floor(index);
        const t = index - i;

        if (i < 0) return this.terrain[0].y;
        if (i >= this.terrain.length - 1) return this.terrain[this.terrain.length - 1].y;

        return this.terrain[i].y * (1 - t) + this.terrain[i + 1].y * t;
    }

    destroyTerrain(cx, cy, radius) {
        for (let i = 0; i < this.terrain.length; i++) {
            const dx = this.terrain[i].x - cx;
            const dy = this.terrain[i].y - cy;
            const dist = Math.sqrt(dx * dx + dy * dy);

            if (dist < radius) {
                const depth = radius - dist;
                this.terrain[i].y = Math.min(this.H, this.terrain[i].y + depth * 0.8);
            }
        }
    }

    addPlayer(socket, name) {
        const playerNum = this.players.size + 1;
        const colors = [
            { main: '#ff6b6b', dark: '#cc5555', light: '#ff8a8a' },
            { main: '#4ecdc4', dark: '#3ba89f', light: '#7eddd6' },
            { main: '#ffe66d', dark: '#ccb855', light: '#fff09a' }
        ];

        const startPositions = [this.W * 0.12, this.W * 0.5, this.W * 0.88];
        const startAngles = [-45, -90, -135];

        const player = {
            id: socket.id,
            num: playerNum,
            name: name || `Player ${playerNum}`,
            x: startPositions[playerNum - 1],
            angle: startAngles[playerNum - 1],
            health: 100,
            alive: true,
            weaponIndex: 0,
            reload: 0,
            color: colors[playerNum - 1]
        };

        this.players.set(socket.id, player);
        return player;
    }

    removePlayer(socketId) {
        this.players.delete(socketId);
    }

    getPlayerY(player) {
        return this.getTerrainHeight(player.x) - 12;
    }

    updatePlayer(socketId, data) {
        const player = this.players.get(socketId);
        if (!player || !player.alive || this.gameOver) return;

        if (data.x !== undefined) {
            player.x = Math.max(30, Math.min(this.W - 30, data.x));
        }
        if (data.angle !== undefined) {
            player.angle = Math.max(-170, Math.min(60, data.angle));
        }
        if (data.weaponIndex !== undefined) {
            player.weaponIndex = Math.max(0, Math.min(WEAPONS.length - 1, data.weaponIndex));
        }
    }

    fire(socketId) {
        const player = this.players.get(socketId);
        if (!player || !player.alive || player.reload > 0 || this.gameOver) return null;

        const weapon = WEAPONS[player.weaponIndex];
        player.reload = weapon.reloadTime;

        const rad = player.angle * Math.PI / 180;
        const barrelLength = 30;
        const y = this.getPlayerY(player);

        const projectilesCreated = [];

        for (let i = 0; i < weapon.projectiles; i++) {
            const spreadAngle = (i - (weapon.projectiles - 1) / 2) * weapon.spread;
            const finalRad = rad + spreadAngle;

            const proj = {
                id: `${socketId}-${Date.now()}-${i}`,
                x: player.x + Math.cos(rad) * barrelLength,
                y: y + Math.sin(rad) * barrelLength,
                vx: Math.cos(finalRad) * weapon.power,
                vy: Math.sin(finalRad) * weapon.power,
                playerId: socketId,
                playerNum: player.num,
                weapon: weapon,
                alive: true
            };

            this.projectiles.push(proj);
            projectilesCreated.push(proj);
        }

        return projectilesCreated;
    }

    update() {
        const now = Date.now();
        const dt = Math.min((now - this.lastUpdate) / 16.67, 3); // normalize to ~60fps
        this.lastUpdate = now;

        if (this.gameOver) return { explosions: [], hits: [] };

        const explosions = [];
        const hits = [];

        // Update player reloads
        for (const player of this.players.values()) {
            if (player.reload > 0) {
                player.reload = Math.max(0, player.reload - dt);
            }
        }

        // Update projectiles
        for (const proj of this.projectiles) {
            if (!proj.alive) continue;

            proj.vy += proj.weapon.gravity * dt;
            proj.x += proj.vx * dt;
            proj.y += proj.vy * dt;

            // Terrain collision
            const terrainY = this.getTerrainHeight(proj.x);
            if (proj.y >= terrainY) {
                this.explodeProjectile(proj, explosions, hits);
                continue;
            }

            // Player collision
            for (const player of this.players.values()) {
                if (!player.alive || player.id === proj.playerId) continue;

                const dx = proj.x - player.x;
                const dy = proj.y - this.getPlayerY(player);
                const dist = Math.sqrt(dx * dx + dy * dy);

                if (dist < 25) {
                    player.health -= proj.weapon.damage;
                    hits.push({ playerId: player.id, damage: proj.weapon.damage });
                    this.explodeProjectile(proj, explosions, hits);
                    break;
                }
            }

            // Out of bounds
            if (proj.x < -50 || proj.x > this.W + 50 || proj.y > this.H + 50) {
                proj.alive = false;
            }
        }

        // Remove dead projectiles
        this.projectiles = this.projectiles.filter(p => p.alive);

        // Check player deaths
        for (const player of this.players.values()) {
            if (player.alive && player.health <= 0) {
                player.alive = false;
                player.health = 0;
            }
        }

        // Check win condition
        const alivePlayers = [...this.players.values()].filter(p => p.alive);
        if (this.gameStarted && alivePlayers.length <= 1 && this.players.size > 1) {
            this.gameOver = true;
            this.winner = alivePlayers.length === 1 ? alivePlayers[0] : null;
        }

        return { explosions, hits };
    }

    explodeProjectile(proj, explosions, hits) {
        proj.alive = false;

        const radius = proj.weapon.radius;
        this.destroyTerrain(proj.x, proj.y, radius);

        explosions.push({
            x: proj.x,
            y: proj.y,
            radius: radius,
            playerNum: proj.playerNum
        });

        // Splash damage
        for (const player of this.players.values()) {
            if (!player.alive) continue;

            const dx = proj.x - player.x;
            const dy = proj.y - this.getPlayerY(player);
            const dist = Math.sqrt(dx * dx + dy * dy);

            if (dist < radius + 20) {
                const damage = Math.max(0, proj.weapon.splash * (1 - dist / (radius + 20)));
                if (damage > 0) {
                    player.health -= damage;
                    hits.push({ playerId: player.id, damage: damage });
                }
            }
        }

        // Cluster bombs
        if (proj.weapon.cluster > 0) {
            for (let i = 0; i < proj.weapon.cluster; i++) {
                const angle = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 0.8;
                const speed = 4 + Math.random() * 4;

                const clusterProj = {
                    id: `${proj.id}-cluster-${i}`,
                    x: proj.x,
                    y: proj.y,
                    vx: Math.cos(angle) * speed,
                    vy: Math.sin(angle) * speed,
                    playerId: proj.playerId,
                    playerNum: proj.playerNum,
                    weapon: { ...WEAPONS[0], damage: 15, radius: 25, splash: 10, size: 4, cluster: 0 },
                    alive: true
                };

                this.projectiles.push(clusterProj);
            }
        }
    }

    getState() {
        const players = [];
        for (const p of this.players.values()) {
            players.push({
                id: p.id,
                num: p.num,
                name: p.name,
                x: p.x,
                y: this.getPlayerY(p),
                angle: p.angle,
                health: p.health,
                alive: p.alive,
                weaponIndex: p.weaponIndex,
                reload: p.reload,
                color: p.color
            });
        }

        return {
            players,
            terrain: this.terrain,
            projectiles: this.projectiles.filter(p => p.alive).map(p => ({
                id: p.id,
                x: p.x,
                y: p.y,
                playerNum: p.playerNum,
                size: p.weapon.size
            })),
            gameStarted: this.gameStarted,
            gameOver: this.gameOver,
            winner: this.winner ? { num: this.winner.num, name: this.winner.name } : null
        };
    }

    reset() {
        this.generateTerrain();
        this.projectiles = [];
        this.gameOver = false;
        this.winner = null;

        const startPositions = [this.W * 0.12, this.W * 0.5, this.W * 0.88];
        const startAngles = [-45, -90, -135];

        let i = 0;
        for (const player of this.players.values()) {
            player.x = startPositions[i];
            player.angle = startAngles[i];
            player.health = 100;
            player.alive = true;
            player.weaponIndex = 0;
            player.reload = 0;
            i++;
        }
    }
}

// Socket.io handling
io.on('connection', (socket) => {
    console.log('Player connected:', socket.id);

    let currentRoom = null;

    socket.on('joinRoom', (data) => {
        const roomId = data.roomId || 'default';
        const playerName = data.name || 'Player';

        // Leave current room if any
        if (currentRoom) {
            const oldRoom = rooms.get(currentRoom);
            if (oldRoom) {
                oldRoom.removePlayer(socket.id);
                socket.leave(currentRoom);
                io.to(currentRoom).emit('playerLeft', { playerId: socket.id });
            }
        }

        // Get or create room
        let room = rooms.get(roomId);
        if (!room) {
            room = new GameRoom(roomId);
            room.generateTerrain();
            rooms.set(roomId, room);
        }

        if (room.players.size >= 3) {
            socket.emit('roomFull');
            return;
        }

        currentRoom = roomId;
        socket.join(roomId);

        const player = room.addPlayer(socket, playerName);

        socket.emit('joined', {
            playerId: socket.id,
            playerNum: player.num,
            state: room.getState()
        });

        socket.to(roomId).emit('playerJoined', {
            player: {
                id: player.id,
                num: player.num,
                name: player.name,
                x: player.x,
                y: room.getPlayerY(player),
                angle: player.angle,
                health: player.health,
                alive: player.alive,
                weaponIndex: player.weaponIndex,
                color: player.color
            }
        });

        console.log(`Player ${player.name} joined room ${roomId} as P${player.num}`);
    });

    socket.on('startGame', () => {
        if (!currentRoom) return;
        const room = rooms.get(currentRoom);
        if (!room || room.players.size < 2) return;

        room.gameStarted = true;
        io.to(currentRoom).emit('gameStarted');
    });

    socket.on('update', (data) => {
        if (!currentRoom) return;
        const room = rooms.get(currentRoom);
        if (!room) return;

        room.updatePlayer(socket.id, data);
    });

    socket.on('fire', () => {
        if (!currentRoom) return;
        const room = rooms.get(currentRoom);
        if (!room) return;

        const projectiles = room.fire(socket.id);
        if (projectiles) {
            io.to(currentRoom).emit('fired', {
                playerId: socket.id,
                projectiles: projectiles.map(p => ({
                    id: p.id,
                    x: p.x,
                    y: p.y,
                    vx: p.vx,
                    vy: p.vy,
                    playerNum: p.playerNum,
                    weapon: p.weapon
                }))
            });
        }
    });

    socket.on('restart', () => {
        if (!currentRoom) return;
        const room = rooms.get(currentRoom);
        if (!room) return;

        room.reset();
        io.to(currentRoom).emit('gameRestarted', { state: room.getState() });
    });

    socket.on('disconnect', () => {
        console.log('Player disconnected:', socket.id);

        if (currentRoom) {
            const room = rooms.get(currentRoom);
            if (room) {
                room.removePlayer(socket.id);
                io.to(currentRoom).emit('playerLeft', { playerId: socket.id });

                if (room.players.size === 0) {
                    rooms.delete(currentRoom);
                }
            }
        }
    });
});

// Game loop - update all rooms
setInterval(() => {
    for (const [roomId, room] of rooms) {
        if (room.gameStarted && !room.gameOver) {
            const { explosions, hits } = room.update();

            if (explosions.length > 0 || hits.length > 0) {
                io.to(roomId).emit('gameUpdate', {
                    explosions,
                    hits,
                    terrain: room.terrain,
                    gameOver: room.gameOver,
                    winner: room.winner ? { num: room.winner.num, name: room.winner.name } : null
                });
            }

            // Send state update
            io.to(roomId).emit('state', room.getState());
        }
    }
}, 1000 / 30); // 30 fps

const PORT = process.env.PORT || 3456;
server.listen(PORT, '0.0.0.0', () => {
    console.log(`Artillery Wars server running on port ${PORT}`);
});
