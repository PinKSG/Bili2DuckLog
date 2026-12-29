(() => {
  const PLAYER_EVENT = "PLAYER_EVENT";
  const PAGE_EP_INFO = "PAGE_EP_INFO";
  const EP_RE = /\/bangumi\/play\/ep(\d+)/;
  const SS_RE = /\/bangumi\/play\/ss(\d+)/;
  const HEARTBEAT_MS = 5000;
  const PROGRESS_SNAPSHOT_MS = 1000;
  const POLL_MS = 500;
  const VIDEO_EVENTS = [
    "playing",
    "pause",
    "seeking",
    "seeked",
    "ended",
    "waiting",
    "durationchange",
    "loadedmetadata",
    "ratechange"
  ];

  let currentVideo = null;
  let currentEpId = null;
  let lastHref = location.href;
  let lastPageInfoAttempt = 0;
  let pageInfoPending = false;
  let routeTimer = null;
  let lastProgressSnapshotAt = 0;

  function parseEpIdFromUrl(href) {
    const m = String(href || "").match(EP_RE);
    return m ? m[1] : null;
  }

  function isBangumiPlayUrl(href) {
    return EP_RE.test(href) || SS_RE.test(href);
  }

  function isVisible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function findVideo() {
    const selectors = [
      "#bilibili-player video",
      ".bpx-player-video-wrap video",
      ".bpx-player-video-area video",
      "#bilibili-player-video video",
      "video"
    ];
    const seen = new Set();
    const all = [];
    for (const sel of selectors) {
      for (const video of document.querySelectorAll(sel)) {
        if (!seen.has(video)) {
          seen.add(video);
          all.push(video);
        }
      }
    }
    if (all.length === 0) return null;

    const playing = all.find(
      (v) => !v.paused && v.readyState >= 2 && Number.isFinite(v.duration) && v.duration > 0
    );
    if (playing) return playing;

    const withDuration = all.find(
      (v) => Number.isFinite(v.duration) && v.duration > 0 && isVisible(v)
    );
    if (withDuration) return withDuration;

    return all.find(isVisible) || all[0];
  }

  function snapshot(event) {
    const video = currentVideo;
    return {
      type: PLAYER_EVENT,
      epId: currentEpId,
      event,
      currentTime: video && Number.isFinite(video.currentTime) ? video.currentTime : 0,
      duration: video && Number.isFinite(video.duration) ? video.duration : 0,
      paused: video ? video.paused : true,
      seeking: video ? video.seeking : false,
      ts: Date.now()
    };
  }

  function sendMessage(payload) {
    try {
      const result = chrome.runtime.sendMessage(payload);
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {
      // 扩展被重载后旧内容脚本 context 失效，忽略
    }
  }

  function sendEvent(event) {
    if (!currentEpId) return;
    sendMessage(snapshot(event));
  }

  function sendRoute(epId, useVideoSnapshot) {
    if (useVideoSnapshot && currentVideo) {
      sendMessage({ ...snapshot("route"), epId });
      return;
    }
    sendMessage({
      type: PLAYER_EVENT,
      epId: epId || null,
      event: "route",
      currentTime: 0,
      duration: 0,
      paused: true,
      seeking: false,
      ts: Date.now()
    });
  }

  function handleVideoEvent(e) {
    switch (e.type) {
      case "playing":
        sendEvent("playing");
        break;
      case "pause":
        sendEvent("pause");
        break;
      case "seeking":
        sendEvent("seeking");
        break;
      case "seeked":
        sendEvent("seeked");
        break;
      case "ended":
        sendEvent("ended");
        break;
      case "waiting":
        sendEvent("waiting");
        break;
      case "durationchange":
      case "loadedmetadata":
      case "ratechange":
        sendEvent("snapshot");
        break;
      default:
        break;
    }
  }

  function handleTimeUpdate() {
    if (!currentEpId || !currentVideo || currentVideo.paused || currentVideo.seeking) return;
    const now = Date.now();
    if (now - lastProgressSnapshotAt < PROGRESS_SNAPSHOT_MS) return;
    lastProgressSnapshotAt = now;
    sendEvent("snapshot");
  }

  function detachVideo() {
    if (!currentVideo) return;
    for (const name of VIDEO_EVENTS) {
      currentVideo.removeEventListener(name, handleVideoEvent);
    }
    currentVideo.removeEventListener("timeupdate", handleTimeUpdate);
    currentVideo = null;
  }

  function attachVideo(video) {
    if (!video || currentVideo === video) return;
    detachVideo();
    currentVideo = video;
    for (const name of VIDEO_EVENTS) {
      currentVideo.addEventListener(name, handleVideoEvent);
    }
    currentVideo.addEventListener("timeupdate", handleTimeUpdate);
    if (!currentEpId) return;
    if (!video.paused) sendEvent("playing");
    else sendEvent("snapshot");
  }

  function requestPageEpInfo() {
    if (pageInfoPending) return;
    const now = Date.now();
    if (now - lastPageInfoAttempt < 1500) return;
    lastPageInfoAttempt = now;
    pageInfoPending = true;
    try {
      chrome.runtime
        .sendMessage({ type: PAGE_EP_INFO })
        .then((res) => {
          pageInfoPending = false;
          if (res && res.ok && res.data && res.data.epId && !currentEpId) {
            currentEpId = String(res.data.epId);
            sendRoute(currentEpId, Boolean(currentVideo));
          }
        })
        .catch(() => {
          pageInfoPending = false;
        });
    } catch {
      pageInfoPending = false;
    }
  }

  function handleUrlChange() {
    const href = location.href;
    const epId = parseEpIdFromUrl(href);
    const onPlayPage = isBangumiPlayUrl(href);

    if (epId && epId !== currentEpId) {
      // 切集前先用旧视频的准确进度结束旧剧集
      if (currentEpId && currentVideo) {
        sendEvent("page_leave");
      }
      currentEpId = epId;
      clearTimeout(routeTimer);
      routeTimer = setTimeout(() => {
        sendRoute(currentEpId, false);
        const video = findVideo();
        if (video) attachVideo(video);
        setTimeout(() => {
          if (currentVideo && currentEpId && !currentVideo.paused) {
            sendEvent("playing");
          }
        }, 1200);
      }, 50);
      return;
    }

    if (!onPlayPage) {
      if (currentEpId !== null) {
        // 离开播放页前用当前视频进度上报，避免使用旧心跳进度
        if (currentVideo) sendEvent("page_leave");
        currentEpId = null;
        sendRoute(null, false);
      }
      return;
    }

    if (!epId && SS_RE.test(href) && !currentEpId) {
      requestPageEpInfo();
    }
  }

  function init() {
    currentEpId = parseEpIdFromUrl(location.href);
    const video = findVideo();
    if (video) attachVideo(video);

    if (currentEpId) {
      sendRoute(currentEpId, Boolean(currentVideo));
    } else if (SS_RE.test(location.href)) {
      requestPageEpInfo();
    } else if (isBangumiPlayUrl(location.href)) {
      sendRoute(null, false);
    }

    setInterval(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;
        handleUrlChange();
      }
      if (!currentVideo || !document.contains(currentVideo)) {
        const nextVideo = findVideo();
        if (nextVideo) attachVideo(nextVideo);
        else if (currentVideo && !document.contains(currentVideo)) detachVideo();
      }
      if (!currentEpId && SS_RE.test(location.href)) {
        requestPageEpInfo();
      }
    }, POLL_MS);

    setInterval(() => {
      if (currentEpId && currentVideo && document.contains(currentVideo)) {
        sendEvent("heartbeat");
      }
    }, HEARTBEAT_MS);

    window.addEventListener("pagehide", () => {
      if (currentEpId) sendEvent("page_leave");
    });
    window.addEventListener("beforeunload", () => {
      if (currentEpId) sendEvent("page_leave");
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden" && currentEpId) {
        sendEvent("snapshot");
      }
    });
  }

  init();
})();
