import { configRead, configChangeEmitter } from '../config.js';

const PRESETS = {
    normal: {
        targetBuffer: 2.5,
        triggerBuffer: 4.5,
        minBuffer: 1.0,
        maxRate: 1.15,
        stallBackoffMs: 10000,
    },
    aggressive: {
        targetBuffer: 1.2,
        triggerBuffer: 2.5,
        minBuffer: 0.6,
        maxRate: 1.25,
        stallBackoffMs: 6000,
    },
};

const MAX_DVR_OFFSET_SECONDS = 45;
const TICK_INTERVAL_MS = 1000;

class LiveLatencyMitigator {
    constructor() {
        this.player = null;
        this.video = null;
        this.timer = null;
        this.isCatchingUp = false;
        this.backoffUntil = 0;
        this.lastVideoId = null;

        this.onWaiting = this.onWaiting.bind(this);
        this.onSeeked = this.onSeeked.bind(this);
        this.tick = this.tick.bind(this);

        this.setupConfigListener();
        this.pollForElements();
    }

    setupConfigListener() {
        configChangeEmitter.addEventListener('configChange', (ev) => {
            const key = ev.detail && ev.detail.key;
            if (key === 'liveLatencyMitigator' || key === 'videoSpeed') {
                if (this.getMode() === 'off' || !this.isDefaultBaseSpeed()) {
                    this.restoreBaseSpeed();
                } else {
                    this.tick();
                }
            }
        });
    }

    pollForElements() {
        const player = document.querySelector('.html5-video-player');
        const video = document.querySelector('video');
        if (!player || !video) {
            setTimeout(() => this.pollForElements(), 500);
            return;
        }

        this.player = player;
        this.video = video;
        this.video.addEventListener('waiting', this.onWaiting);
        this.video.addEventListener('seeked', this.onSeeked);

        if (this.timer) clearInterval(this.timer);
        this.timer = setInterval(this.tick, TICK_INTERVAL_MS);
    }

    getMode() {
        const mode = configRead('liveLatencyMitigator');
        return PRESETS[mode] ? mode : 'off';
    }

    getBaseSpeed() {
        const speed = Number(configRead('videoSpeed'));
        return Number.isFinite(speed) && speed > 0 ? speed : 1;
    }

    isDefaultBaseSpeed() {
        const base = this.getBaseSpeed();
        // Treat 1.0 and TizenTube's stutter-fix 1.0001 as normal speed
        return Math.abs(base - 1) < 0.01;
    }

    isLiveStream() {
        if (!this.player || !this.video) return false;
        try {
            const videoData = this.player.getVideoData && this.player.getVideoData();
            if (videoData && typeof videoData.isLive === 'boolean') {
                return videoData.isLive;
            }
            const response = this.player.getPlayerResponse && this.player.getPlayerResponse();
            const details = response && response.videoDetails;
            if (details && details.isLiveContent) {
                return details.isLive !== false;
            }
        } catch (_) {
            // Fall through to HTML5 duration heuristic
        }
        return this.video.duration === Infinity;
    }

    isIntentionalDvrRewind() {
        if (!this.player || !this.video) return false;
        try {
            const duration = this.player.getDuration && this.player.getDuration();
            if (Number.isFinite(duration) && duration > 0) {
                const behindLive = duration - this.video.currentTime;
                if (behindLive > MAX_DVR_OFFSET_SECONDS) {
                    return true;
                }
            }
        } catch (_) {
            // Ignore
        }
        return false;
    }

    getBufferAhead() {
        if (!this.video || !this.video.buffered || this.video.buffered.length === 0) {
            return 0;
        }
        const currentTime = this.video.currentTime;
        const buffered = this.video.buffered;
        // Find the buffered range containing currentTime (or the latest range ahead)
        for (let i = buffered.length - 1; i >= 0; i--) {
            const start = buffered.start(i);
            const end = buffered.end(i);
            if (currentTime >= start - 0.5 && currentTime <= end + 0.5) {
                return Math.max(0, end - currentTime);
            }
        }
        return Math.max(0, buffered.end(buffered.length - 1) - currentTime);
    }

    onWaiting() {
        const mode = this.getMode();
        const preset = PRESETS[mode];
        if (this.isCatchingUp) {
            this.restoreBaseSpeed();
            if (preset) {
                this.backoffUntil = Date.now() + preset.stallBackoffMs;
            }
        }
    }

    onSeeked() {
        // Brief pause after manual seek so we don't immediately fight user scrubbing
        this.backoffUntil = Math.max(this.backoffUntil, Date.now() + 3000);
        if (this.isCatchingUp) {
            this.restoreBaseSpeed();
        }
    }

    setPlaybackRate(rate) {
        if (!this.video) return;
        const rounded = Math.round(rate * 100) / 100;
        if (Math.abs(this.video.playbackRate - rounded) >= 0.01) {
            this.video.playbackRate = rounded;
        }
    }

    restoreBaseSpeed() {
        if (!this.isCatchingUp) return;
        this.isCatchingUp = false;
        if (this.video) {
            this.video.playbackRate = this.getBaseSpeed();
        }
    }

    tick() {
        const mode = this.getMode();
        if (mode === 'off') {
            this.restoreBaseSpeed();
            return;
        }

        // Re-acquire video element if YouTube recreated it
        const currentVideo = document.querySelector('video');
        if (currentVideo && currentVideo !== this.video) {
            if (this.video) {
                this.video.removeEventListener('waiting', this.onWaiting);
                this.video.removeEventListener('seeked', this.onSeeked);
            }
            this.video = currentVideo;
            this.video.addEventListener('waiting', this.onWaiting);
            this.video.addEventListener('seeked', this.onSeeked);
            this.isCatchingUp = false;
        }

        if (!this.video || !this.player) return;

        // Reset state when switching videos
        try {
            const videoData = this.player.getVideoData && this.player.getVideoData();
            const videoId = videoData && videoData.video_id;
            if (videoId && videoId !== this.lastVideoId) {
                this.lastVideoId = videoId;
                this.restoreBaseSpeed();
                this.backoffUntil = Date.now() + 3000;
                return;
            }
        } catch (_) {
            // Ignore
        }

        // Only act on active watch pages with live streams at normal base speed
        if (
            window.location.href.indexOf('watch') === -1 ||
            this.video.paused ||
            this.video.ended ||
            this.video.readyState < 3 ||
            !this.isDefaultBaseSpeed() ||
            !this.isLiveStream() ||
            this.isIntentionalDvrRewind()
        ) {
            this.restoreBaseSpeed();
            return;
        }

        if (Date.now() < this.backoffUntil) {
            this.restoreBaseSpeed();
            return;
        }

        const preset = PRESETS[mode];
        const bufferAhead = this.getBufferAhead();

        if (bufferAhead < preset.minBuffer) {
            this.restoreBaseSpeed();
            return;
        }

        if (!this.isCatchingUp && bufferAhead > preset.triggerBuffer) {
            this.isCatchingUp = true;
        } else if (this.isCatchingUp && bufferAhead <= preset.targetBuffer) {
            this.restoreBaseSpeed();
            return;
        }

        if (this.isCatchingUp) {
            const excess = bufferAhead - preset.targetBuffer;
            // Smooth ramp: +0.03x per second of excess buffer, clamped to [1.05, maxRate]
            const desiredRate = Math.min(
                preset.maxRate,
                Math.max(1.05, 1 + excess * 0.03)
            );
            this.setPlaybackRate(desiredRate);
        }
    }
}

window.liveLatencyMitigator = new LiveLatencyMitigator();
