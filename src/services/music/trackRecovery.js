// Retries a track that fails mid-playback instead of skipping it. Riffy's own
// handling drops the track (ending a loop) and can reject on an empty queue.

import { logger } from '../../utils/logger.js';

// Wait before each retry. After the last one the track is given up on.
const RETRY_DELAYS_MS = [0, 2_000, 5_000, 10_000, 20_000];
// A failure this long after the previous one starts a fresh set of retries.
const RETRY_WINDOW_MS = 60_000;
const SEARCH_TIMEOUT_MS = 8_000;
const LENGTH_TOLERANCE_MS = 5_000;

// Get a fresh copy of the track from another connected node, moving the player there.
async function switchSource(riffy, player, track) {
    const others = [...riffy.nodeMap.values()].filter((node) => node.connected && node !== player.node);
    const node = others[0] || player.node;
    let encoded = track.track;
    let timer;

    try {
        const result = await Promise.race([
            riffy.resolve({
                query: `${track.info.title} ${track.info.author}`,
                requester: track.info.requester,
                node,
            }),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('search timed out')), SEARCH_TIMEOUT_MS);
            }),
        ]);
        // Only accept the same recording, never just the top result.
        const match = result.tracks?.find((found) => found.info.uri === track.info.uri)
            || result.tracks?.find((found) => found.info.title === track.info.title
                && Math.abs(found.info.length - track.info.length) <= LENGTH_TOLERANCE_MS);
        encoded = match?.track || encoded;
    } catch (error) {
        logger.warn(`Retry search failed on Lavalink node "${node.name}": ${error.message}`);
    } finally {
        clearTimeout(timer);
    }

    if (node !== player.node) {
        // moveTo replays `current` if set; clear it so only the voice session moves.
        const current = player.current;
        player.current = null;
        try {
            await player.moveTo(node);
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

            // Replay as is first; after that, try a fresh copy from another node.
            const encoded = attempt === 0 ? track.track : await switchSource(riffy, player, track);
            if (cancelled()) return;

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
