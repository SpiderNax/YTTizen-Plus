import { configRead, configChangeEmitter } from '../config.js';

const PRESETS = {
    stable: {
        targetBuffer: 4.5,
        triggerBuffer: 6.5,
        minBuffer: 2.0,
        maxRate: 1.15,
        stallBackoffMs: 12000,
    },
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

        this.hudEl = null;
        this.hudDotEl = null;
        this.hudLatencyEl = null;
        this.hudSpeedEl = null;
        this.hudStreamInfoEl = null;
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

        const streamInfoSpan = document.createElement('span');
        streamInfoSpan.style.marginLeft = '0.45rem';
        streamInfoSpan.style.color = 'rgba(255, 255, 255, 0.72)';

        container.appendChild(dot);
        container.appendChild(latencySpan);
        container.appendChild(speedSpan);
        container.appendChild(streamInfoSpan);
        document.body.appendChild(container);

        this.hudEl = container;
        this.hudDotEl = dot;
        this.hudLatencyEl = latencySpan;
        this.hudSpeedEl = speedSpan;
        this.hudStreamInfoEl = streamInfoSpan;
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
        if (!this.player) return null;
        const sources = [];
        try {
            if (this.player.getStatsForNerds) sources.push(this.player.getStatsForNerds());
        } catch (_) {}
        try {
            if (this.player.getVideoStats) sources.push(this.player.getVideoStats());
        } catch (_) {}

        for (const stats of sources) {
            if (!stats || typeof stats !== 'object') continue;
            const direct = stats.live_latency ?? stats.liveLatency ?? stats.live_latency_secs;
            const candidates = direct !== undefined && direct !== null
                ? [['live_latency', direct]]
                : Object.entries(stats).filter(([k]) => /latency/i.test(k));

            for (const [key, raw] of candidates) {
                if (raw === undefined || raw === null) continue;
                const match = String(raw).match(/(\d+(?:\.\d+)?)/);
                if (!match) continue;
                let val = parseFloat(match[1]);
                if (!Number.isFinite(val) || val < 0) continue;
                if (/ms$/i.test(key) && val > 100) val = val / 1000;
                return val;
            }
        }
        return null;
    }

    getStreamInfo() {
        let resolution = '';
        let codec = '';

        try {
            const stats = this.player && this.player.getStatsForNerds && this.player.getStatsForNerds();
            if (stats) {
                if (stats.resolution) {
                    const m = String(stats.resolution).match(/(\d+)x(\d+)(?:@([\d.]+))?/);
                    if (m) {
                        const width = parseInt(m[1], 10);
                        const height = parseInt(m[2], 10);
                        const shortSide = Math.min(width, height);
                        const fps = m[3] ? Math.round(parseFloat(m[3])) : 0;
                        if (shortSide > 0) {
                            resolution = fps > 30 ? `${shortSide}p${fps}` : `${shortSide}p`;
                        }
                    }
                }

                const rawCodec = stats.codecs || stats.video_codec || stats.mime_type || '';
                const videoCodecPart = String(rawCodec).split('/')[0];
                if (/av01/i.test(videoCodecPart)) codec = 'AV1';
                else if (/vp0?9/i.test(videoCodecPart)) codec = 'VP9';
                else if (/vp0?8/i.test(videoCodecPart)) codec = 'VP8';
                else if (/avc1|h\.?264/i.test(videoCodecPart)) codec = 'AVC';
                else if (/hev1|hvc1|hevc/i.test(videoCodecPart)) codec = 'HEVC';
            }
        } catch (_) {
            // Ignore
        }

        if (!resolution && this.video && this.video.videoHeight > 0) {
            const shortSide = this.video.videoWidth > 0
                ? Math.min(this.video.videoWidth, this.video.videoHeight)
                : this.video.videoHeight;
            resolution = `${shortSide}p`;
        }

        return [resolution, codec].filter(Boolean).join(' ');
    }

    getDisplayLatency(bufferAhead) {
        const liveStat = this.getLiveLatencyStat();
        if (liveStat !== null) {
            return `~${bufferAhead.toFixed(1)}/${liveStat.toFixed(1)}s`;
        }
        return `~${bufferAhead.toFixed(1)}s`;
    }

    getHudMode() {
        const mode = configRead('liveLatencyHudMode');
        if (mode === 'always' || mode === 'off' || mode === 'controls') return mode;
        return 'always';
    }

    ensureControlsObserver() {
        const watchDefault = document.querySelector('ytlr-watch-default');
        if (!watchDefault || watchDefault === this.observedProgressBar) return;
        if (this.controlsObserver) {
            this.controlsObserver.disconnect();
        }
        this.observedProgressBar = watchDefault;
        this.controlsObserver = new MutationObserver(() => {
            this.updateHud(this.getBufferAhead());
        });
        this.controlsObserver.observe(watchDefault, {
            attributes: true,
            attributeFilter: ['hybridnavfocusable'],
        });
    }

    arePlayerControlsVisible() {
        const watchDefault = document.querySelector('ytlr-watch-default');
        if (watchDefault) {
            // When video is playing cleanly (controls hidden), ytlr-watch-default has hybridnavfocusable="true"
            return watchDefault.getAttribute('hybridnavfocusable') !== 'true';
        }
        return false;
    }

    updateHud(bufferAhead) {
        const hudMode = this.getHudMode();
        if (hudMode === 'off') {
            this.hideHud();
            return;
        }

        if (
            !this.video ||
            window.location.href.indexOf('watch') === -1 ||
            this.video.ended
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

        const isLive = this.isLiveStream();
        const streamInfo = this.getStreamInfo();
        if (!isLive && !streamInfo) {
            this.hideHud();
            return;
        }

        const hud = this.ensureHud();
        this.updateHudPosition();

        if (isLive) {
            const rate = Number.isFinite(this.video.playbackRate) ? this.video.playbackRate : 1;
            this.hudDotEl.style.display = 'inline-block';
            this.hudLatencyEl.style.display = 'inline';
            this.hudLatencyEl.textContent = this.getDisplayLatency(bufferAhead);
            this.hudSpeedEl.style.display = 'inline';
            this.hudSpeedEl.textContent = `(${rate.toFixed(2)}x)`;
            this.hudSpeedEl.style.color =
                this.isCatchingUp && rate > 1.01 ? '#6ee7b7' : 'rgba(255, 255, 255, 0.85)';

            if (this.hudStreamInfoEl) {
                this.hudStreamInfoEl.textContent = streamInfo;
                this.hudStreamInfoEl.style.marginLeft = '0.45rem';
                this.hudStreamInfoEl.style.color = 'rgba(255, 255, 255, 0.72)';
                this.hudStreamInfoEl.style.display = streamInfo ? 'inline' : 'none';
            }
        } else {
            this.hudDotEl.style.display = 'none';
            this.hudLatencyEl.style.display = 'none';
            this.hudSpeedEl.style.display = 'none';

            if (this.hudStreamInfoEl) {
                this.hudStreamInfoEl.textContent = streamInfo;
                this.hudStreamInfoEl.style.marginLeft = '0';
                this.hudStreamInfoEl.style.color = '#ffffff';
                this.hudStreamInfoEl.style.display = 'inline';
            }
        }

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

    isIntentionalDvrRewind(bufferAhead) {
        return bufferAhead > MAX_DVR_OFFSET_SECONDS;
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
        const mode = this.getMode();

        if (mode === 'off') {
            this.restoreBaseSpeed();
            this.updateHud(bufferAhead);
            return;
        }

        // Reset state when switching videos
        try {
            const videoData = this.player.getVideoData && this.player.getVideoData();
            const videoId = videoData && videoData.video_id;
            if (videoId && videoId !== this.lastVideoId) {
                this.lastVideoId = videoId;
                this.restoreBaseSpeed();
                this.backoffUntil = Date.now() + 3000;
                this.updateHud(bufferAhead);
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
            this.isIntentionalDvrRewind(bufferAhead)
        ) {
            this.restoreBaseSpeed();
            this.updateHud(bufferAhead);
            return;
        }

        if (Date.now() < this.backoffUntil) {
            this.restoreBaseSpeed();
            this.updateHud(bufferAhead);
            return;
        }

        const preset = PRESETS[mode];

        if (bufferAhead < preset.minBuffer) {
            this.restoreBaseSpeed();
            this.updateHud(bufferAhead);
            return;
        }

        if (!this.isCatchingUp && bufferAhead > preset.triggerBuffer) {
            this.isCatchingUp = true;
        } else if (this.isCatchingUp && bufferAhead <= preset.targetBuffer) {
            this.restoreBaseSpeed();
            this.updateHud(bufferAhead);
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

        this.updateHud(bufferAhead);
    }
}

window.liveLatencyMitigator = new LiveLatencyMitigator();
