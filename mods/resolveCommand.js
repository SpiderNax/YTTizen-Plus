import { configWrite, configRead } from './config.js';
import { enablePip } from './features/pictureInPicture.js';
import modernUI, { optionShow } from './ui/settings.js';
import { speedSettings } from './ui/speedUI.js';
import { showToast, buttonItem, showModal, QrCodeRenderer, overlayPanelItemListRenderer, overlayMessageRenderer } from './ui/ytUI.js';
import checkForUpdates from './features/updater.js';
import { t } from 'i18next';
import { requestNextAndNavigateChannel, getFeedbackPanelTokens, sendFeedbackToken } from './utils/innerTubeCalls.js';
import qrcode from 'qrcode-npm';
import showGuideSettings from './ui/sidebarModification.js';

export default function resolveCommand(cmd, _) {
    // resolveCommand function is pretty OP, it can do from opening modals, changing client settings and way more.
    // Because the client might change, we should find it first.

    for (const key in window._yttv) {
        if (window._yttv[key] && window._yttv[key].instance && window._yttv[key].instance.resolveCommand) {
            return window._yttv[key].instance.resolveCommand(cmd, _);
        }
    }
}

export function findFunction(funcName) {
    for (const key in window._yttv) {
        if (window._yttv[key] && window._yttv[key][funcName] && typeof window._yttv[key][funcName] === 'function') {
            return window._yttv[key][funcName];
        }
    }
}

// Patch resolveCommand to be able to change TizenTube settings

export function patchResolveCommand() {
    for (const key in window._yttv) {
        if (window._yttv[key] && window._yttv[key].instance && window._yttv[key].instance.resolveCommand) {

            const ogResolve = window._yttv[key].instance.resolveCommand;
            window._yttv[key].instance.resolveCommand = function (cmd, _) {
                if (cmd?.browseEndpoint || cmd?.searchEndpoint || cmd?.watchEndpoint) {
                    window.__ttRefreshFocused = false;
                }

                if (cmd.setClientSettingEndpoint) {
                    // Command to change client settings. Use TizenTube configuration to change settings.
                    for (const settings of cmd.setClientSettingEndpoint.settingDatas) {
                        if (!settings.clientSettingEnum.item.includes('_')) {
                            for (const setting of cmd.setClientSettingEndpoint.settingDatas) {
                                const valName = Object.keys(setting).find(key => key.includes('Value'));
                                const value = valName === 'intValue' ? Number(setting[valName]) : setting[valName];
                                if (valName === 'arrayValue') {
                                    const arr = configRead(setting.clientSettingEnum.item);
                                    if (arr.includes(value)) {
                                        arr.splice(arr.indexOf(value), 1);
                                    } else {
                                        arr.push(value);
                                    }
                                    configWrite(setting.clientSettingEnum.item, arr);
                                } else configWrite(setting.clientSettingEnum.item, value);
                            }
                        } else if (settings.clientSettingEnum.item === 'I18N_LANGUAGE') {
                            const lang = settings.stringValue;
                            const date = new Date();
                            date.setFullYear(date.getFullYear() + 10);
                            document.cookie = `PREF=hl=${lang}; expires=${date.toUTCString()};`;
                            resolveCommand({
                                signalAction: {
                                    signal: 'RELOAD_PAGE'
                                }
                            });
                            return true;
                        }
                    }
                } else if (cmd.customAction) {
                    customAction(cmd.customAction.action, cmd.customAction.parameters);
                    return true;
                } else if (cmd?.signalAction?.customAction) {
                    customAction(cmd.signalAction.customAction.action, cmd.signalAction.customAction.parameters);
                    return true;
                } else if (cmd?.showEngagementPanelEndpoint?.customAction) {
                    customAction(cmd.showEngagementPanelEndpoint.customAction.action, cmd.showEngagementPanelEndpoint.customAction.parameters);
                    return true;
                } else if (cmd?.playlistEditEndpoint?.customAction) {
                    customAction(cmd.playlistEditEndpoint.customAction.action, cmd.playlistEditEndpoint.customAction.parameters);
                    return true;
                } else if (cmd?.openPopupAction?.uniqueId === 'playback-settings') {
                    // Patch the playback settings popup to use TizenTube speed settings
                    const items = cmd.openPopupAction.popup.overlaySectionRenderer.overlay.overlayTwoPanelRenderer.actionPanel.overlayPanelRenderer.content.overlayPanelItemListRenderer.items;
                    for (const item of items) {
                        const clr = item?.compactLinkRenderer;
                        const iconType = clr?.icon?.iconType || '';
                        if (iconType === 'SLOW_MOTION_VIDEO' || iconType === 'SPEEDOMETER') {
                            clr.subtitle && (clr.subtitle.simpleText = t('player.withTizenTube'));
                            clr.serviceEndpoint = {
                                clickTrackingParams: "null",
                                signalAction: {
                                    customAction: {
                                        action: 'TT_SPEED_SETTINGS_SHOW',
                                        parameters: []
                                    }
                                }
                            };
                        } else if (
                            /BUG|STATS|NERD/i.test(iconType) ||
                            /nerd/i.test(extractText(clr?.title))
                        ) {
                            const nativeCmd = clr?.serviceEndpoint || clr?.command;
                            if (nativeCmd) {
                                try {
                                    const cloned = JSON.parse(JSON.stringify(nativeCmd));
                                    window.__ttNativeStatsCmd = cloned;
                                    window.localStorage.setItem('tt_native_stats_cmd', JSON.stringify(cloned));
                                } catch (_) {}
                            }
                        }
                    }

                    cmd.openPopupAction.popup.overlaySectionRenderer.overlay.overlayTwoPanelRenderer.actionPanel.overlayPanelRenderer.content.overlayPanelItemListRenderer.items.splice(2, 0,
                        buttonItem(
                            { title: t('player.miniPlayer') },
                            { icon: 'CLEAR_COOKIES' }, [
                            {
                                customAction: {
                                    action: 'ENTER_MP'
                                }
                            }
                        ])
                    );

                    cmd.openPopupAction.popup.overlaySectionRenderer.overlay.overlayTwoPanelRenderer.actionPanel.overlayPanelRenderer.content.overlayPanelItemListRenderer.items.splice(3, 0,
                        buttonItem(
                            { title: t('player.share.button') },
                            { icon: 'OPEN_IN_NEW' }, [
                            {
                                customAction: {
                                    action: 'SHARE'
                                }
                            }
                        ])
                    );

                    cmd.openPopupAction.popup.overlaySectionRenderer.overlay.overlayTwoPanelRenderer.actionPanel.overlayPanelRenderer.content.overlayPanelItemListRenderer.items.splice(3, 0,
                        buttonItem(
                            { title: t('player.screenOff') },
                            { icon: 'EYE_OFF' }, [
                            {
                                customAction: {
                                    action: 'SCREEN_OFF'
                                }
                            }
                        ])
                    );

                    const currentMitigatorMode = configRead('liveLatencyMitigator');
                    const isMitigatorOn = currentMitigatorMode && currentMitigatorMode !== 'off';
                    const mitigatorSubtitle = isMitigatorOn
                        ? currentMitigatorMode.charAt(0).toUpperCase() + currentMitigatorMode.slice(1)
                        : 'Off';

                    cmd.openPopupAction.popup.overlaySectionRenderer.overlay.overlayTwoPanelRenderer.actionPanel.overlayPanelRenderer.content.overlayPanelItemListRenderer.items.splice(3, 0,
                        buttonItem(
                            { title: t('settings.options.videoPlayer.options.liveLatencyMitigator.title'), subtitle: mitigatorSubtitle },
                            { icon: 'LIVE', secondaryIcon: isMitigatorOn ? 'CHECK_BOX' : 'CHECK_BOX_OUTLINE_BLANK' }, [
                            {
                                customAction: {
                                    action: 'TOGGLE_LIVE_MITIGATOR'
                                }
                            },
                            {
                                signalAction: {
                                    signal: 'POPUP_BACK'
                                }
                            }
                        ])
                    );

                    if (window.h5vcc && window.h5vcc.tizentube && window.h5vcc.tizentube.HasSystemFeature &&
                        window.h5vcc.tizentube.HasSystemFeature('android.software.picture_in_picture')) {
                        items.splice(3, 0,
                            buttonItem(
                                { title: t('player.pictureInPicture') },
                                { icon: 'TV' }, [
                                {
                                    customAction: {
                                        action: 'ENTER_PIP'
                                    }
                                },
                                {
                                    signalAction: {
                                        signal: 'POPUP_BACK'
                                    }
                                }
                            ])
                        );
                    }

                    // Move native Stats for nerds to the very top of the menu
                    const statsIdx = items.findIndex((item) => {
                        const clr = item?.compactLinkRenderer;
                        const iconType = clr?.icon?.iconType || '';
                        return /BUG|STATS|NERD/i.test(iconType) || /nerd/i.test(extractText(clr?.title));
                    });
                    if (statsIdx > 0) {
                        const [statsItem] = items.splice(statsIdx, 1);
                        items.unshift(statsItem);
                    }

                    // Add Jump to Live right under Stats for nerds on live streams
                    const isLive = window.liveLatencyMitigator && window.liveLatencyMitigator.isLiveStream();
                    if (isLive) {
                        items.splice(statsIdx !== -1 ? 1 : 0, 0,
                            buttonItem(
                                { title: 'Jump to Live' },
                                { icon: 'LIVE' }, [
                                {
                                    customAction: {
                                        action: 'JUMP_TO_LIVE'
                                    }
                                },
                                {
                                    signalAction: {
                                        signal: 'POPUP_BACK'
                                    }
                                }
                            ])
                        );
                    }
                } else if (cmd?.watchEndpoint?.videoId) {
                    window.isPipPlaying = false;
                    const ytlrPlayerContainer = document.querySelector('ytlr-player-container');
                    ytlrPlayerContainer.style.removeProperty('z-index');
                }

                if (cmd.customAction) return window._yttv[key].instance.resolveCommand(cmd, _);

                if (cmd.commandExecutorCommand && cmd.commandExecutorCommand.commands) {
                    for (const command of cmd.commandExecutorCommand.commands) {
                        if (command.customAction) {
                            customAction(command.customAction.action, command.customAction.parameters);
                        } else if (command.signalAction?.customAction) {
                            customAction(command.signalAction.customAction.action, command.signalAction.customAction.parameters);
                        } else if (command.showEngagementPanelEndpoint?.customAction) {
                            customAction(command.showEngagementPanelEndpoint.customAction.action, command.showEngagementPanelEndpoint.customAction.parameters);
                        } else if (command.playlistEditEndpoint?.customAction) {
                            customAction(command.playlistEditEndpoint.customAction.action, command.playlistEditEndpoint.customAction.parameters);
                        } else {
                            window._yttv[key].instance.resolveCommand(command, _);
                        }
                    }
                    return true;
                }

                if (cmd?.requestAccountSelectorCommand
                    && cmd.requestAccountSelectorCommand?.identityActionContext?.eventTrigger === 'ACCOUNT_EVENT_TRIGGER_ON_EXIT') {
                    if (!configRead('enableWhosWatchingMenuOnAppExit')) {
                        ogResolve.call(this, {
                            signalAction: {
                                signal: 'EXIT_APP'
                            }
                        });
                        return false;
                    }
                }

                return ogResolve.call(this, cmd, _);
            }
        }
    }
}

function customAction(action, parameters) {
    switch (action) {
        case 'SETTINGS_UPDATE':
            modernUI(true, parameters);
            break;
        case 'OPTIONS_SHOW':
            optionShow(parameters, parameters.update);
            break;
        case 'SKIP':
            const kE = document.createEvent('Event');
            kE.initEvent('keydown', true, true);
            kE.keyCode = 27;
            kE.which = 27;
            document.dispatchEvent(kE);

            document.querySelector('video').currentTime = parameters.time;
            break;
        case 'TT_SETTINGS_SHOW':
            modernUI();
            break;
        case 'TT_SPEED_SETTINGS_SHOW':
            speedSettings();
            break;
        case 'UPDATE_REMIND_LATER':
            configWrite('dontCheckUpdateUntil', parameters);
            break;
        case 'UPDATE_DOWNLOAD':
            window.h5vcc.tizentube.InstallAppFromURL(parameters);
            showToast(t('settings.options.updater.downloading.title'), t('settings.options.updater.downloading.subtitle'));
            break;
        case 'SET_PLAYER_SPEED':
            const speed = Number(parameters);
            document.querySelector('video').playbackRate = speed;
            break;
        case 'ENTER_MP':
            enablePip();
            break;
        case 'ENTER_PIP':
            window.h5vcc.tizentube.EnterPIP();
            break;
        case 'SHOW_TOAST':
            showToast('TizenTube', parameters);
            break;
        case 'ADD_TO_QUEUE':
            window.queuedVideos.videos.push(parameters);
            showToast('TizenTube', t('toasts.videoAddedToQueue'));
            break;
        case 'CLEAR_QUEUE':
            window.queuedVideos.videos = [];
            showToast('TizenTube', t('toasts.videoQueueCleared'));
            break;
        case 'CHECK_FOR_UPDATES':
            checkForUpdates(true);
            break;
        case 'GO_TO_CHANNEL':
            requestNextAndNavigateChannel(parameters);
            break;
        case 'NOT_INTERESTED':
            markFeedback(parameters, 0, true);
            break;
        case 'DONT_RECOMMEND_CHANNEL':
            markFeedback(parameters, 1, false);
            break;
        case 'FEEDBACK_REASON':
            sendFeedbackToken(parameters.token)
                .then(() => {
                    resolveCommand({
                        signalAction: {
                            signal: 'POPUP_BACK'
                        }
                    });
                    showToast('TizenTube', t('toasts.feedbackSent'));
                })
                .catch(err => console.error('TizenTube: failed to send feedback:', err));
            break;
        case 'SHARE':
            const videoPlayer = document.querySelector('.html5-video-player');
            const videoData = videoPlayer.getVideoData();
            const videoId = videoData.video_id;
            const shareUrl = `https://www.youtube.com/watch?v=${videoId}`;

            const qr = qrcode.qrcode(6, 'H');
            qr.addData(shareUrl);
            qr.make();

            const qrDataImgTag = qr.createImgTag(8, 8);
            const qrDataUrl = qrDataImgTag.match(/src="([^"]+)"/)[1];

            showModal({
                title: t('player.share.title'),
            }, overlayPanelItemListRenderer([
                overlayMessageRenderer(t('player.share.qrCodeScanMessage')),
                QrCodeRenderer(qrDataUrl)
            ]), 'tt-share-modal');
            break;
        case 'SHOW_GUIDE_BUTTONS':
            showGuideSettings('SHOW_GUIDE_BUTTONS', parameters);
            break;
        case 'RELOAD_GUIDE_OPTIONS':
            showGuideSettings(parameters.settingType, true);
            break;
        case 'MOVE_GUIDE_BUTTON':
            showGuideSettings('MOVE_GUIDE_BUTTON', parameters);
            break;
        case 'SHOW_GUIDE_SETTINGS':
            showGuideSettings(parameters);
            break;
        case 'ADD_OR_REMOVE_CHANNEL_TO_SIDEBAR':
            const sortedSidebarContents = configRead('sidebarContentsOrder');

            if (sortedSidebarContents.find(item => item.browseId === parameters.browseId)) {
                sortedSidebarContents.splice(sortedSidebarContents.findIndex(item => item.browseId === parameters.browseId), 1);
            } else {
                sortedSidebarContents.push({
                    browseId: parameters.browseId,
                    title: parameters.title,
                });
            }
            configWrite('sidebarContentsOrder', sortedSidebarContents);
            showToast(t('toasts.sidebarContentsUpdated.title'), t('toasts.sidebarContentsUpdated.subtitle'));
            break;
        case 'SCREEN_OFF':
            for (const child of document.body.children) {
                if (child.tagName.toLowerCase() === 'script' || child.tagName.toLowerCase() === 'svg') continue;
                child.style.setProperty('display', 'none', 'important');
            }
            window.screenTurnedOffAt = Date.now();
            break;
        case 'REFRESH_PAGE':
            if (Date.now() - (window.__ttLastEnterAt || 0) < 400) {
                triggerRefreshPage();
            } else {
                // Focused via Up/Down navigation; wait for OK/Enter press
                window.__ttRefreshFocused = true;
            }
            break;
        case 'TOGGLE_LIVE_MITIGATOR': {
            const current = configRead('liveLatencyMitigator');
            if (current && current !== 'off') {
                configWrite('liveLatencyMitigatorLastMode', current);
                configWrite('liveLatencyMitigator', 'off');
                showToast('TizenTube', 'Live Latency Mitigator: Off');
            } else {
                const last = configRead('liveLatencyMitigatorLastMode');
                const nextMode = (last === 'stable' || last === 'normal' || last === 'aggressive') ? last : 'normal';
                configWrite('liveLatencyMitigator', nextMode);
                const label = nextMode.charAt(0).toUpperCase() + nextMode.slice(1);
                showToast('TizenTube', `Live Latency Mitigator: On (${label})`);
            }
            break;
        }
        case 'JUMP_TO_LIVE': {
            try {
                const player = document.querySelector('.html5-video-player');
                const video = document.querySelector('video');
                if (player && typeof player.seekToLiveHead === 'function') {
                    player.seekToLiveHead();
                } else if (player && typeof player.seekTo === 'function' && typeof player.getDuration === 'function') {
                    const duration = player.getDuration();
                    if (Number.isFinite(duration) && duration > 0) {
                        player.seekTo(duration, true);
                    }
                } else if (video && video.buffered && video.buffered.length > 0) {
                    const liveEnd = video.buffered.end(video.buffered.length - 1);
                    if (Number.isFinite(liveEnd) && liveEnd > video.currentTime) {
                        video.currentTime = Math.max(video.currentTime, liveEnd - 0.5);
                    }
                }
                if (video && video.paused) {
                    video.play().catch(() => {});
                }
                if (window.liveLatencyMitigator) {
                    window.liveLatencyMitigator.restoreBaseSpeed();
                }
                showToast('TizenTube', 'Jumped to Live');
            } catch (err) {
                console.error('TizenTube: failed to jump to live:', err);
            }
            break;
        }
        case 'TOGGLE_STATS_FOR_NERDS': {
            try {
                const player = document.querySelector('.html5-video-player') || document.getElementById('movie_player');
                const panel = document.querySelector(
                    '.html5-video-info-panel, ytlr-video-stats, ytlr-stats-for-nerds, [class*="video-info-panel"], [class*="stats-for-nerds"]'
                );
                const isPanelVisible = (el) => Boolean(
                    el &&
                    el.style.display !== 'none' &&
                    getComputedStyle(el).display !== 'none' &&
                    getComputedStyle(el).visibility !== 'hidden'
                );
                const wasVisible = (player && typeof player.isVideoInfoVisible === 'function')
                    ? Boolean(player.isVideoInfoVisible())
                    : isPanelVisible(panel);
                const targetVisible = !wasVisible;

                let toggled = false;

                // 1. Prefer the exact native command captured from YouTube TV's playback-settings menu
                let nativeCmd = window.__ttNativeStatsCmd;
                if (!nativeCmd) {
                    try {
                        const saved = window.localStorage.getItem('tt_native_stats_cmd');
                        if (saved) nativeCmd = JSON.parse(saved);
                    } catch (_) {}
                }
                if (nativeCmd) {
                    const cmdToRun = JSON.parse(JSON.stringify(nativeCmd));
                    const setDatas = cmdToRun?.setClientSettingEndpoint?.settingDatas;
                    if (Array.isArray(setDatas)) {
                        for (const s of setDatas) {
                            if ('boolValue' in s) s.boolValue = targetVisible;
                        }
                    }
                    resolveCommand(cmdToRun);
                    toggled = true;
                }

                // 2. Try YouTube TV's built-in signalAction & client setting commands
                if (!toggled) {
                    resolveCommand({
                        signalAction: {
                            signal: 'TOGGLE_STATS_FOR_NERDS'
                        }
                    });
                    resolveCommand({
                        setClientSettingEndpoint: {
                            settingDatas: [
                                {
                                    clientSettingEnum: {
                                        item: 'ENABLE_STATS_FOR_NERDS'
                                    },
                                    boolValue: targetVisible
                                }
                            ]
                        }
                    });
                }

                // 3. Fallback to HTML5 player methods (if exposed on this player build)
                if (!toggled && player) {
                    if (targetVisible && typeof player.showVideoInfo === 'function') {
                        player.showVideoInfo();
                    } else if (!targetVisible && typeof player.hideVideoInfo === 'function') {
                        player.hideVideoInfo();
                    } else if (typeof player.toggleVideoInfo === 'function') {
                        player.toggleVideoInfo();
                    }
                }

                showToast('TizenTube', targetVisible ? 'Stats for nerds: On' : 'Stats for nerds: Off');
            } catch (err) {
                console.error('TizenTube: failed to toggle stats for nerds:', err);
            }
            break;
        }
    }
}

let lastRefreshAt = 0;
function triggerRefreshPage() {
    const now = Date.now();
    if (now - lastRefreshAt < 1000) return;
    lastRefreshAt = now;
    window.__ttRefreshFocused = false;
    try {
        resolveCommand({
            signalAction: {
                signal: 'SOFT_RELOAD_PAGE'
            }
        });
        setTimeout(() => {
            showToast('TizenTube', 'Refreshed successfully');
        }, 400);
    } catch (err) {
        console.error('TizenTube: failed to refresh page:', err);
    }
}
window.__ttTriggerRefresh = triggerRefreshPage;

// Press & hold OK (600ms) during fullscreen playback to toggle Stats for nerds
// without triggering the player controls; short press dispatches OK on release.
if (!window.__ttOkLongPressBound) {
    window.__ttOkLongPressBound = true;
    let okHoldTimer = null;
    let okIntercepted = false;
    let okLongPressHandled = false;
    let okTarget = null;
    let isSynthesizingOk = false;

    const clearOkHold = () => {
        if (okHoldTimer) {
            clearTimeout(okHoldTimer);
            okHoldTimer = null;
        }
        okIntercepted = false;
        okLongPressHandled = false;
        okTarget = null;
    };

    const isFullscreenWatch = () => {
        if (window.location.href.indexOf('watch') === -1) return false;
        const watchDefault = document.querySelector('ytlr-watch-default');
        return Boolean(watchDefault && watchDefault.getAttribute('hybridnavfocusable') === 'true');
    };

    const isOkKey = (evt) => evt.keyCode === 13 || evt.key === 'Enter';

    const dispatchSyntheticOk = (target) => {
        const dest = (target && target.isConnected) ? target : (document.activeElement || document);
        const makeKeyEvt = (type) => {
            const ev = new KeyboardEvent(type, {
                key: 'Enter',
                code: 'Enter',
                keyCode: 13,
                which: 13,
                bubbles: true,
                cancelable: true
            });
            try {
                Object.defineProperty(ev, 'keyCode', { value: 13 });
                Object.defineProperty(ev, 'which', { value: 13 });
            } catch (_) {}
            return ev;
        };

        isSynthesizingOk = true;
        try {
            dest.dispatchEvent(makeKeyEvt('keydown'));
            dest.dispatchEvent(makeKeyEvt('keyup'));
        } finally {
            isSynthesizingOk = false;
        }
    };

    document.addEventListener('keydown', (evt) => {
        if (isSynthesizingOk) return;
        if (isOkKey(evt)) {
            if (okIntercepted || okLongPressHandled) {
                evt.preventDefault();
                evt.stopImmediatePropagation();
                return;
            }
            if (!evt.repeat && isFullscreenWatch()) {
                evt.preventDefault();
                evt.stopImmediatePropagation();
                okIntercepted = true;
                okLongPressHandled = false;
                okTarget = evt.target;
                okHoldTimer = setTimeout(() => {
                    okHoldTimer = null;
                    okLongPressHandled = true;
                    customAction('TOGGLE_STATS_FOR_NERDS');
                }, 600);
            }
        } else if (okIntercepted) {
            clearOkHold();
        }
    }, true);

    document.addEventListener('keypress', (evt) => {
        if (isSynthesizingOk) return;
        if (isOkKey(evt) && (okIntercepted || okLongPressHandled)) {
            evt.preventDefault();
            evt.stopImmediatePropagation();
        }
    }, true);

    document.addEventListener('keyup', (evt) => {
        if (isSynthesizingOk) return;
        if (isOkKey(evt) && (okIntercepted || okLongPressHandled)) {
            evt.preventDefault();
            evt.stopImmediatePropagation();
            const wasLongPress = okLongPressHandled;
            const target = okTarget;
            clearOkHold();
            if (!wasLongPress) {
                dispatchSyntheticOk(target);
            }
        }
    }, true);

    window.addEventListener('blur', clearOkHold);
}

// YouTube moved the "Not interested" / "Don't recommend channel" feedback tokens
// out of the long press menu into an engagement panel (see getFeedbackPanel in
// adblock.js). Fetch the panel first, then send the feedback with the token it
// returns (token 0 = "Not interested", token 1 = "Don't recommend channel").
// If YouTube asks for a dismissal reason, present the reasons in a modal and send
// the selected one (see FEEDBACK_REASON).
async function markFeedback(parameters, tokenIndex, showReasons) {
    try {
        const tokens = await getFeedbackPanelTokens(parameters.panelId, parameters.params);
        const token = tokens[tokenIndex];
        if (!token) return;

        const response = await sendFeedbackToken(token);
        if (!showReasons) return;

        const dismissal = response?.feedbackResponses?.[0]?.followUpDialog?.dismissalFollowUpRenderer;
        const reasons = dismissal?.reasons;
        if (!Array.isArray(reasons) || !reasons.length) return;

        const buttons = reasons.map((reason) => buttonItem(
            { title: extractText(reason.title) },
            null,
            [
                {
                    signalAction: {
                        signal: 'POPUP_BACK'
                    }
                },
                {
                    customAction: {
                        action: 'FEEDBACK_REASON',
                        parameters: { token: reason.token }
                    }
                }
            ]
        ));
        showModal(extractText(dismissal.dismissalReasonsPrompt), overlayPanelItemListRenderer(buttons), 'tt-feedback-reasons');
    } catch (err) {
        console.error('TizenTube: failed to mark feedback:', err);
    }
}

function extractText(text) {
    if (!text) return '';
    if (text.simpleText) return text.simpleText;
    if (text.content) return text.content;
    if (Array.isArray(text.runs)) return text.runs.map((run) => run?.text ?? '').join('');
    return String(text);
}