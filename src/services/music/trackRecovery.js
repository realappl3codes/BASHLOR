// Retries a track that fails mid-playback instead of skipping it. Riffy's own
// handling drops the track (ending a loop) and can reject on an empty queue.

import { logger } from '../../utils/logger.js';

// Wait before each retry. After the last one the track is given up on.
const RETRY_DELAYS_MS = [0, 2_000, 5_000, 10_000, 20_000];
// A failure this long after the previous one starts a fresh set of retries.
const RETRY_WINDOW_MS = 60_000;
const SEARCH_TIMEOUT_MS = 8_000;
const LENGTH_TOLERANCE_MS = 5_000;

// Like Riffy's moveTo, but a node that stopped answering can't block the move:
// moveTo awaits the old node's cleanup and throws when that request fails.
export async function moveToNode(player, node) {
    const oldNode = player.node;
    const { token, endpoint, sessionId } = player.connection.voice;

    player.migrating = true;
    try {
        // Not awaited: an unreachable node may take a long time to fail.
        Promise.resolve(oldNode.rest.destroyPlayer(player.guildId)).catch(() => null);
        player.node = node;
        await node.rest.updatePlayer({
            guildId: player.guildId,
            data: { voice: { token, endpoint, sessionId } },
        });
        if (player.current) {
            await node.rest.updatePlayer({
                guildId: player.guildId,
                data: {
                    track: { encoded: player.current.track },
                    position: player.position,
                    paused: player.paused,
                    volume: player.volume,
                },
            });
        }
    } finally {
        player.migrating = false;
    }
}

async function search(riffy, node, options) {
    let timer;
    try {
        return await Promise.race([
            riffy.resolve({ ...options, node }),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('search timed out')), SEARCH_TIMEOUT_MS);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

const normalize = (text) => String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// The same recording on SoundCloud: title and artist both named, same length.
function isSameSong(found, track) {
    const name = normalize(`${found.info.author} ${found.info.title}`);
    return name.includes(normalize(track.info.title))
        && name.includes(normalize(track.info.author.replace(/ - Topic$/, '')))
        && Math.abs(found.info.length - track.info.length) <= LENGTH_TOLERANCE_MS;
}

// YouTube often refuses public nodes, so look for the song on SoundCloud, on
// another node first. Moves the player to the node that answered.
async function switchSource(riffy, player, track) {
    const nodes = [...riffy.nodeMap.values()]
        .filter((node) => node.connected)
        .sort((a, b) => (a === player.node) - (b === player.node));
    let target = null;
    let encoded = track.track;

    for (const node of nodes) {
        try {
            const result = await search(riffy, node, {
                query: `${track.info.title} ${track.info.author}`,
                source: 'scsearch',
                requester: track.info.requester,
            });
            target ||= node;
            const match = result.tracks?.find((found) => isSameSong(found, track));
            if (match) {
                target = node;
                encoded = match.track;
                break;
            }
        } catch (error) {
            logger.warn(`Retry search failed on Lavalink node "${node.name}": ${error.message}`);
        }
    }

    if (target && target !== player.node) {
        // moveToNode replays `current` if set; clear it so only the voice session moves.
        const current = player.current;
        player.current = null;
        try {
            await moveToNode(player, target);
        } finally {
            player.current = current;
        }
    }

    return encoded;
}

export function attachTrackRecovery(riffy, player) {
    const originalTrackEnd = player.trackEnd.bind(player);
    const originalStop = player.stop.bind(player);
    const retries = new WeakMap();
    let failed = null; // track that errored and is waiting for its end event
    let pending = null; // retry in progress

    const isAlive = () => riffy.players.get(player.guildId) === player;

    const advance = () => {
        if (player.queue.length) {
            return player.play();
        }
        player.playing = false;
        riffy.emit('queueEnd', player);
        return null;
    };

    const giveUp = (track) => {
        retries.delete(track);
        riffy.emit('trackFailed', player, track);
        return advance();
    };

    const recover = async (track, position) => {
        const now = Date.now();
        const previous = retries.get(track);
        const attempt = previous && now - previous.at < RETRY_WINDOW_MS ? previous.attempt + 1 : 0;

        if (attempt >= RETRY_DELAYS_MS.length) {
            await giveUp(track);
            return;
        }
        retries.set(track, { attempt, at: now });

        const run = { track };
        pending = run;
        const cancelled = () => pending !== run || !isAlive() || player.current !== track;

        try {
            await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
            if (cancelled()) return;

            // Replay as is first; after that, look for another source.
            const encoded = attempt === 0 ? track.track : await switchSource(riffy, player, track);
            if (cancelled()) return;

            // Later loops should use the source that is being tried now.
            track.track = encoded;
            retries.get(track).at = Date.now();
            await player.node.rest.updatePlayer({
                guildId: player.guildId,
                data: {
                    track: { encoded },
                    position: track.info.stream ? 0 : Math.max(0, position || 0),
                    paused: player.paused,
                    volume: player.volume,
                },
            });
            if (pending === run) pending = null;
        } catch (error) {
            logger.warn(`Retry ${attempt + 1} failed in ${player.guildId} for "${track.info.title}": ${error.message}`);
            if (!cancelled()) {
                await recover(track, position);
            }
        }
    };

    const startRecovery = (track, position) => {
        recover(track, position).catch((error) => {
            logger.error(`Could not recover playback in ${player.guildId}: ${error.message}`);
        });
    };

    player.trackError = (_player, track, payload) => {
        failed = { track, position: player.position };
        riffy.emit('trackError', player, track, payload);
    };

    player.trackStuck = (_player, track, payload) => {
        riffy.emit('trackStuck', player, track, payload);
        startRecovery(track, player.position);
    };

    player.trackEnd = (_player, track, payload) => {
        const reason = payload.reason.replace('_', '').toLowerCase();
        if (reason !== 'replaced' && failed?.track === track) {
            const { position } = failed;
            failed = null;
            startRecovery(track, position);
            return null;
        }
        if (reason === 'loadfailed' || reason === 'cleanup') {
            riffy.emit('trackEnd', player, track, payload);
            return advance()?.catch((error) => logger.error(`Could not play next track: ${error.message}`));
        }
        return originalTrackEnd(player, track, payload);
    };

    // Skip or stop during a retry: nothing is playing, so no end event will arrive.
    player.stop = () => {
        const wasRetrying = pending !== null && pending.track === player.current;
        pending = null;
        failed = null;
        originalStop();
        if (wasRetrying) {
            advance()?.catch((error) => logger.error(`Could not play next track: ${error.message}`));
        }
        return player;
    };
}
