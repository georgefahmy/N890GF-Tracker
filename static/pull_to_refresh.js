(function () {
    'use strict';

    const DEADZONE = 8;
    const THRESHOLD = 58;
    const MAX_PULL = 108;
    const DECAY = 135;
    const REFRESH_HOLD_Y = 56;
    const PILL_HEIGHT = 38;
    const RING_CIRCUMFERENCE = 2 * Math.PI * 9.5;

    function initPullToRefresh() {
        const container = document.getElementById('ptr-container');
        const indicator = document.getElementById('ptr-indicator');
        if (!container || !indicator) return;

        const mainContainer = document.getElementById('trackerMainContainer');
        const ringFillEl = indicator.querySelector('.ptr-ring-fill');
        const iconEl = indicator.querySelector('.ptr-icon');
        const textEl = indicator.querySelector('.ptr-text');

        let pullOriginX = 0;
        let pullOriginY = 0;
        let isTracking = false;
        let isPulling = false;
        let isRefreshing = false;
        let currentPull = 0;
        let hasVibrated = false;
        let usedNativeOverscroll = false;
        let resetCleanupTimer = null;

        function prefersReducedMotion() {
            return (
                typeof window.matchMedia === 'function' &&
                window.matchMedia('(prefers-reduced-motion: reduce)').matches
            );
        }

        function syncContainerTop() {
            const navbar = document.querySelector('nav.navbar');
            const navBottom = navbar ? Math.max(0, Math.round(navbar.getBoundingClientRect().bottom)) : 56;
            container.style.top = navBottom + 'px';
        }

        function clearPageTransform() {
            if (resetCleanupTimer) {
                clearTimeout(resetCleanupTimer);
                resetCleanupTimer = null;
            }
            if (mainContainer) {
                mainContainer.classList.remove('ptr-page-animating', 'ptr-pulling');
                mainContainer.style.transform = '';
            }
        }

        function isBlockedContext(target) {
            if (isRefreshing) return true;
            if (
                document.body.classList.contains('modal-open') ||
                document.querySelector('.modal.show')
            ) {
                return true;
            }
            if (document.querySelector('.mobile-bottom-sheet.active')) {
                return true;
            }
            if (document.querySelector('.dropdown-menu.show, .tools-dropdown-menu.show')) {
                return true;
            }
            if (target && typeof target.closest === 'function') {
                if (
                    target.closest(
                        '.modal, .mobile-bottom-sheet, #mobile-tracker-bar, input[type="range"], select, textarea, canvas, iframe, .js-plotly-plot'
                    )
                ) {
                    return true;
                }
                let node = target;
                while (node && node !== document.body && node !== document.documentElement) {
                    if (node.nodeType === 1) {
                        const style = window.getComputedStyle(node);
                        const overflowY = style.overflowY;
                        if (
                            (overflowY === 'auto' || overflowY === 'scroll') &&
                            node.scrollHeight > node.clientHeight &&
                            node.scrollTop > 0
                        ) {
                            return true;
                        }
                    }
                    node = node.parentElement;
                }
            }
            return false;
        }

        function resetIndicator(immediate) {
            isTracking = false;
            isPulling = false;
            currentPull = 0;
            hasVibrated = false;
            usedNativeOverscroll = false;

            if (immediate) {
                indicator.classList.remove('ptr-animating');
            } else {
                indicator.classList.add('ptr-animating');
            }
            indicator.classList.remove('ptr-ready', 'ptr-refreshing');
            indicator.style.transform = 'translate3d(0, -46px, 0)';
            indicator.style.opacity = '0';
            container.setAttribute('aria-hidden', 'true');

            if (ringFillEl) {
                ringFillEl.style.strokeDashoffset = String(RING_CIRCUMFERENCE.toFixed(2));
            }
            if (iconEl) {
                iconEl.style.transform = '';
            }
            if (textEl) {
                textEl.textContent = 'Pull down to refresh';
            }

            if (mainContainer) {
                if (immediate || prefersReducedMotion() || !mainContainer.style.transform) {
                    clearPageTransform();
                } else {
                    if (resetCleanupTimer) {
                        clearTimeout(resetCleanupTimer);
                    }
                    mainContainer.classList.add('ptr-page-animating');
                    mainContainer.style.transform = 'translate3d(0, 0, 0)';
                    resetCleanupTimer = setTimeout(clearPageTransform, 260);
                }
            }
        }

        syncContainerTop();
        window.addEventListener('resize', syncContainerTop, { passive: true });

        document.addEventListener(
            'touchstart',
            function (e) {
                if (e.touches.length !== 1 || isBlockedContext(e.target)) {
                    return;
                }
                if (resetCleanupTimer) {
                    clearPageTransform();
                }
                syncContainerTop();
                pullOriginX = e.touches[0].clientX;
                pullOriginY = e.touches[0].clientY;
                isTracking = true;
                isPulling = false;
                currentPull = 0;
                hasVibrated = false;
                usedNativeOverscroll = false;
            },
            { passive: true }
        );

        document.addEventListener(
            'touchmove',
            function (e) {
                if (!isTracking || isRefreshing) return;

                if (e.touches.length !== 1) {
                    resetIndicator(false);
                    return;
                }

                const currX = e.touches[0].clientX;
                const currY = e.touches[0].clientY;
                const rawScrollY = window.scrollY || 0;
                const scrollTop = Math.max(
                    0,
                    rawScrollY,
                    document.documentElement.scrollTop || 0,
                    document.body.scrollTop || 0
                );
                const nativeOverscroll = rawScrollY < 0 ? -rawScrollY : 0;

                if (scrollTop > 2) {
                    pullOriginX = currX;
                    pullOriginY = currY;
                    if (isPulling) {
                        isPulling = false;
                        currentPull = 0;
                        hasVibrated = false;
                        usedNativeOverscroll = false;
                        clearPageTransform();
                        indicator.style.transform = 'translate3d(0, -46px, 0)';
                        indicator.style.opacity = '0';
                        indicator.classList.remove('ptr-ready');
                        container.setAttribute('aria-hidden', 'true');
                        if (ringFillEl) {
                            ringFillEl.style.strokeDashoffset = String(RING_CIRCUMFERENCE.toFixed(2));
                        }
                    }
                    return;
                }

                const dx = currX - pullOriginX;
                const dy = currY - pullOriginY;

                if (!isPulling) {
                    if (nativeOverscroll < 6) {
                        if (dy < 0) {
                            pullOriginX = currX;
                            pullOriginY = currY;
                            return;
                        }
                        if (Math.abs(dx) < DEADZONE && dy < DEADZONE) {
                            return;
                        }
                        if (Math.abs(dx) > Math.abs(dy) * 1.15) {
                            isTracking = false;
                            return;
                        }
                    }

                    isPulling = true;
                    syncContainerTop();
                    if (resetCleanupTimer) {
                        clearTimeout(resetCleanupTimer);
                        resetCleanupTimer = null;
                    }
                    indicator.classList.remove('ptr-animating');
                    container.setAttribute('aria-hidden', 'false');
                    if (mainContainer) {
                        mainContainer.classList.remove('ptr-page-animating');
                        mainContainer.classList.add('ptr-pulling');
                    }
                }

                let damped;
                if (nativeOverscroll > 0) {
                    usedNativeOverscroll = true;
                    damped = Math.min(MAX_PULL, nativeOverscroll);
                    if (mainContainer) {
                        mainContainer.style.transform = '';
                    }
                } else {
                    usedNativeOverscroll = false;
                    const rawPull = Math.max(0, dy - DEADZONE);
                    if (rawPull <= 0) {
                        currentPull = 0;
                        indicator.style.transform = 'translate3d(0, -46px, 0)';
                        indicator.style.opacity = '0';
                        if (ringFillEl) {
                            ringFillEl.style.strokeDashoffset = String(RING_CIRCUMFERENCE.toFixed(2));
                        }
                        if (mainContainer) {
                            mainContainer.style.transform = '';
                        }
                        return;
                    }
                    if (e.cancelable) {
                        e.preventDefault();
                    }
                    damped = MAX_PULL * (1 - Math.exp(-rawPull / DECAY));
                    if (mainContainer) {
                        mainContainer.style.transform = `translate3d(0, ${Math.round(damped)}px, 0)`;
                    }
                }

                currentPull = damped;
                const progress = Math.min(1, damped / THRESHOLD);
                const ready = damped >= THRESHOLD;
                const indicatorY =
                    damped <= PILL_HEIGHT
                        ? Math.round(damped - PILL_HEIGHT)
                        : Math.round((damped - PILL_HEIGHT) / 2);
                const scale = ready && !prefersReducedMotion() ? 1.04 : 1;

                indicator.style.transform = `translate3d(0, ${indicatorY}px, 0) scale(${scale})`;
                indicator.style.opacity = String(Math.min(1, damped / 22));

                if (ringFillEl) {
                    ringFillEl.style.strokeDashoffset = String(
                        (RING_CIRCUMFERENCE * (1 - progress)).toFixed(2)
                    );
                }
                if (iconEl) {
                    iconEl.style.transform = `rotate(${Math.round(progress * 180)}deg)`;
                }

                indicator.classList.toggle('ptr-ready', ready);
                if (textEl) {
                    textEl.textContent = ready ? 'Release to refresh' : 'Pull down to refresh';
                }

                if (ready && !hasVibrated) {
                    hasVibrated = true;
                    if (typeof navigator.vibrate === 'function') {
                        try {
                            navigator.vibrate(10);
                        } catch (_) {
                            // Ignore vibration errors on restricted devices
                        }
                    }
                } else if (!ready) {
                    hasVibrated = false;
                }
            },
            { passive: false }
        );

        function handleTouchEnd(e) {
            if (!isTracking) return;

            if (isPulling && !isRefreshing && e.type === 'touchend' && currentPull >= THRESHOLD) {
                isRefreshing = true;
                isTracking = false;
                isPulling = false;

                if (mainContainer && !usedNativeOverscroll) {
                    mainContainer.classList.add('ptr-page-animating');
                    mainContainer.style.transform = `translate3d(0, ${REFRESH_HOLD_Y}px, 0)`;
                }

                indicator.classList.add('ptr-animating', 'ptr-refreshing');
                indicator.classList.remove('ptr-ready');
                indicator.style.transform = 'translate3d(0, 9px, 0)';
                indicator.style.opacity = '1';

                if (textEl) {
                    textEl.textContent = 'Refreshing...';
                }

                setTimeout(function () {
                    window.location.reload();
                }, 150);
            } else {
                resetIndicator(false);
            }
        }

        document.addEventListener('touchend', handleTouchEnd, { passive: true });
        document.addEventListener('touchcancel', handleTouchEnd, { passive: true });

        window.addEventListener('pageshow', function () {
            isRefreshing = false;
            resetIndicator(true);
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initPullToRefresh);
    } else {
        initPullToRefresh();
    }
})();
