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
const HUD_ID = 'tizentube-live-latency-hud';

class LiveLatencyMitigator {
    constructor() {
        this.player = null;
        this.video = null;
        this.timer = null;
        this.isCatchingUp = false;
        this.backoffUntil = 0;
        this.lastVideoId = null;
        this.debugReason = '';

        this.hudEl = null;
        this.hudLatencyEl = null;
        this.hudSpeedEl = null;
        this.controlsObserver = null;
        this.observedProgressBar = null;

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
            } else if (key === 'liveLatencyHudMode' || key === 'enableClock') {
                if (this.getHudMode() === 'off') {
                    this.hideHud();
                } else {
                    this.updateHudPosition();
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

    ensureHud() {
        if (this.hudEl && document.body.contains(this.hudEl)) {
            return this.hudEl;
        }

        const existing = document.getElementById(HUD_ID);
        if (existing) existing.remove();

        const container = document.createElement('div');
        container.id = HUD_ID;
        container.style.position = 'fixed';
        container.style.right = '3.5%';
        container.style.top = '3.5%';
        container.style.zIndex = '9999';
        container.style.pointerEvents = 'none';
        container.style.display = 'none';
        container.style.alignItems = 'center';
        container.style.padding = '0.35rem 0.85rem';
        container.style.borderRadius = '999px';
        container.style.backgroundColor = 'rgba(15, 15, 15, 0.72)';
        container.style.boxShadow = '0 2px 10px rgba(0, 0, 0, 0.45)';
        container.style.fontFamily = 'Roboto, Arial, sans-serif';
        container.style.fontSize = '1.15rem';
        container.style.fontWeight = '500';
        container.style.lineHeight = '1.2';
        container.style.color = '#ffffff';
        container.style.whiteSpace = 'nowrap';

        const dot = document.createElement('span');
        dot.style.display = 'inline-block';
        dot.style.width = '0.55rem';
        dot.style.height = '0.55rem';
        dot.style.borderRadius = '50%';
        dot.style.backgroundColor = '#ff3b30';
        dot.style.marginRight = '0.45rem';

        const latencySpan = document.createElement('span');
        latencySpan.style.color = '#ffffff';

        const speedSpan = document.createElement('span');
        speedSpan.style.marginLeft = '0.35rem';
        speedSpan.style.color = 'rgba(255, 255, 255, 0.85)';

        container.appendChild(dot);
        container.appendChild(latencySpan);
        container.appendChild(speedSpan);
        document.body.appendChild(container);

        this.hudEl = container;
        this.hudLatencyEl = latencySpan;
        this.hudSpeedEl = speedSpan;
        this.updateHudPosition();

        return container;
    }

    updateHudPosition() {
        if (!this.hudEl) return;
        this.hudEl.style.top = configRead('enableClock') ? '8.5%' : '3.5%';
    }

    hideHud() {
        if (this.hudEl) {
            this.hudEl.style.display = 'none';
        }
    }

    getLiveLatencyStat() {
        try {
            const stats = this.player && this.player.getStatsForNerds && this.player.getStatsForNerds();
            if (stats) {
                const raw = stats.live_latency || stats.liveLatency;
                if (raw !== undefined && raw !== null) {
                    const parsed = parseFloat(String(raw));
                    if (Number.isFinite(parsed) && parsed >= 0) {
                        return parsed;
                    }
                }
            }
        } catch (_) {
            // Ignore
        }
        return null;
    }

    getDisplayLatency(bufferAhead, behindLive) {
        const bufStr = `~${bufferAhead.toFixed(1)}`;
        const liveStat = this.getLiveLatencyStat();
        if (liveStat !== null) {
            return `${bufStr}/${liveStat.toFixed(1)}s`;
        }
        if (behindLive !== null && behindLive !== undefined) {
            return `${bufStr}/${behindLive.toFixed(1)}s`;
        }
        return `${bufStr}/--s`;
    }

    getHudMode() {
        const mode = configRead('liveLatencyHudMode');
        if (mode === 'always' || mode === 'off' || mode === 'controls') return mode;
        return 'controls';
    }

    ensureControlsObserver() {
        const progressBar = document.querySelector('ytlr-progress-bar');
        if (!progressBar || progressBar === this.observedProgressBar) return;
        if (this.controlsObserver) {
            this.controlsObserver.disconnect();
        }
        this.observedProgressBar = progressBar;
        this.controlsObserver = new MutationObserver(() => {
            this.updateHud(this.getBufferAhead(), this.getBehindLive());
        });
        this.controlsObserver.observe(progressBar, {
            attributes: true,
            attributeFilter: ['hybridnavfocusable'],
        });
    }

    arePlayerControlsVisible() {
        const progressBar = document.querySelector('ytlr-progress-bar');
        if (progressBar) {
            return progressBar.getAttribute('hybridnavfocusable') !== 'false';
        }
        return false;
    }

    updateHud(bufferAhead, behindLive) {
        const hudMode = this.getHudMode();
        if (hudMode === 'off') {
            this.hideHud();
            return;
        }

        if (
            !this.video ||
            window.location.href.indexOf('watch') === -1 ||
            this.video.ended ||
            !this.isLiveStream()
        ) {
            this.hideHud();
            return;
        }

        if (hudMode === 'controls') {
            this.ensureControlsObserver();
            if (!this.arePlayerControlsVisible()) {
                this.hideHud();
                return;
            }
        }

        const hud = this.ensureHud();
        this.updateHudPosition();

        const rate = Number.isFinite(this.video.playbackRate) ? this.video.playbackRate : 1;
        this.hudLatencyEl.textContent = this.getDisplayLatency(bufferAhead, behindLive);
        const tag = this.debugReason ? ` [${this.debugReason}]` : '';
        this.hudSpeedEl.textContent = `(${rate.toFixed(2)}x)${tag}`;
        this.hudSpeedEl.style.color =
            this.isCatchingUp && rate > 1.01 ? '#6ee7b7' : 'rgba(255, 255, 255, 0.85)';

        hud.style.display = 'flex';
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

    getBehindLive() {
        if (!this.player) return null;
        try {
            const duration = this.player.getDuration && this.player.getDuration();
            const current = this.player.getCurrentTime && this.player.getCurrentTime();
            if (
                Number.isFinite(duration) &&
                Number.isFinite(current) &&
                duration > 0 &&
                current >= 0
            ) {
                return Math.max(0, duration - current);
            }
        } catch (_) {
            // Ignore
        }
        return null;
    }

    isIntentionalDvrRewind(behindLive) {
        if (behindLive === undefined) {
            behindLive = this.getBehindLive();
        }
        return behindLive !== null && behindLive > MAX_DVR_OFFSET_SECONDS;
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
        // Re-acquire player or video element if YouTube recreated them
        if (!this.player || !document.contains(this.player)) {
            this.player = document.querySelector('.html5-video-player');
        }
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

        if (!this.video || !this.player) {
            this.hideHud();
            return;
        }

        const bufferAhead = this.getBufferAhead();
        const behindLive = this.getBehindLive();
        const mode = this.getMode();

        if (mode === 'off') {
            this.debugReason = 'off';
            this.restoreBaseSpeed();
            this.updateHud(bufferAhead, behindLive);
            return;
        }

        // Reset state when switching videos
        try {
            const videoData = this.player.getVideoData && this.player.getVideoData();
            const videoId = videoData && videoData.video_id;
            if (videoId && videoId !== this.lastVideoId) {
                this.lastVideoId = videoId;
                this.debugReason = 'new';
                this.restoreBaseSpeed();
                this.backoffUntil = Date.now() + 3000;
                this.updateHud(bufferAhead, behindLive);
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
            this.isIntentionalDvrRewind(behindLive)
        ) {
            if (this.video.paused) this.debugReason = 'pause';
            else if (this.video.readyState < 3) this.debugReason = `rs${this.video.readyState}`;
            else if (!this.isDefaultBaseSpeed()) this.debugReason = `spd${this.getBaseSpeed()}`;
            else if (this.isIntentionalDvrRewind(behindLive)) this.debugReason = `dvr${Math.round(behindLive)}`;
            else this.debugReason = 'guard';
            this.restoreBaseSpeed();
            this.updateHud(bufferAhead, behindLive);
            return;
        }

        if (Date.now() < this.backoffUntil) {
            this.debugReason = 'bo';
            this.restoreBaseSpeed();
            this.updateHud(bufferAhead, behindLive);
            return;
        }

        const preset = PRESETS[mode];

        if (bufferAhead < preset.minBuffer) {
            this.debugReason = 'min';
            this.restoreBaseSpeed();
            this.updateHud(bufferAhead, behindLive);
            return;
        }

        // Use behindLive when valid and consistent (>= bufferAhead); fall back to bufferAhead otherwise
        const catchupMetric =
            behindLive !== null && behindLive >= bufferAhead ? behindLive : bufferAhead;

        if (!this.isCatchingUp && catchupMetric > preset.triggerBuffer) {
            this.isCatchingUp = true;
        } else if (this.isCatchingUp && catchupMetric <= preset.targetBuffer) {
            this.debugReason = '';
            this.restoreBaseSpeed();
            this.updateHud(bufferAhead, behindLive);
            return;
        }

        if (this.isCatchingUp) {
            this.debugReason = '';
            const excess = catchupMetric - preset.targetBuffer;
            // Smooth ramp: +0.03x per second of excess latency, clamped to [1.05, maxRate]
            const desiredRate = Math.min(
                preset.maxRate,
                Math.max(1.05, 1 + excess * 0.03)
            );
            this.setPlaybackRate(desiredRate);
        } else {
            this.debugReason = '';
        }

        this.updateHud(bufferAhead, behindLive);
    }
}

window.liveLatencyMitigator = new LiveLatencyMitigator();
