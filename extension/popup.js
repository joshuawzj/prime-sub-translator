'use strict';

const $ = (id) => document.getElementById(id);

function queryActiveTab(cb) {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    cb(tabs && tabs[0] ? tabs[0] : null);
  });
}

function pushToActiveTab(prefs) {
  queryActiveTab((tab) => {
    if (tab && tab.id) {
      chrome.tabs.sendMessage(tab.id, { type: 'PRIMESUB_PREFS_PUSH', prefs }).catch(() => {});
    }
  });
}

function updatePrefs(patch) {
  chrome.runtime.sendMessage({ type: 'PRIMESUB_UPDATE_PREFS', patch }, (res) => {
    if (res && res.ok && res.prefs) {
      pushToActiveTab(res.prefs);
    }
  });
}

function refreshTabDiagnostics() {
  queryActiveTab((tab) => {
    if (!tab || !tab.id) {
      $('diagDot').className = 'dot warn';
      $('diagTitle').textContent = 'No active tab';
      $('diagDetail').textContent = 'Open Amazon Prime Video to start.';
      return;
    }

    chrome.tabs.sendMessage(tab.id, { type: 'PRIMESUB_GET_STATUS' }, (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) {
        $('diagDot').className = 'dot warn';
        $('diagTitle').textContent = '未连接到当前页面';
        $('diagDetail').textContent =
          '请确认当前标签页是 Prime Video / Amazon，并且安装或更新插件后已按 ⌘+R 刷新页面。';
        return;
      }

      const preInfo =
        res.networkCueCount > 0
          ? ` · 已预翻 ${res.pretranslatedCount || 0}/${res.networkCueCount} 句`
          : '';
      const deviceInfo =
        res.onDeviceState === 'ready'
          ? ' · 本机AI就绪'
          : res.onDeviceState === 'downloading'
            ? ' · 本机AI下载中'
            : '';
      const latencyInfo = res.totalShown > 0 ? ` · 延迟 ${res.lastLatencyMs ?? 0}ms` : '';

      if (res.lastCaption) {
        $('diagDot').className = 'dot ok';
        $('diagTitle').textContent = `已捕获字幕 (${res.source}${latencyInfo}${deviceInfo})`;
        $('diagDetail').textContent =
          `JP: ${res.lastCaption.slice(0, 30)} → ZH: ${(res.lastTranslated || '...').slice(0, 30)}${preInfo}`;
      } else if (res.networkCueCount > 0) {
        $('diagDot').className = 'dot ok';
        $('diagTitle').textContent = `已拦截字幕轨 (${res.pretranslatedCount || 0}/${res.networkCueCount} 句已预翻)`;
        $('diagDetail').textContent = res.videoPlaying
          ? '播放中，命中预翻缓存将以 0ms 零延迟显示…'
          : '点击播放视频即可 0ms 零延迟显示中文字幕。';
      } else if (res.hasVideo) {
        $('diagDot').className = 'dot warn';
        $('diagTitle').textContent = '已检测到视频，等待日语字幕';
        $('diagDetail').textContent =
          '请在 Prime 播放器内开启「日本語」字幕，若刚开启请快退 5 秒或刷新页面让插件截获字幕轨。';
      } else {
        $('diagDot').className = 'dot ok';
        $('diagTitle').textContent = '插件已就绪（未在播放视频）';
        $('diagDetail').textContent = `当前页面已注入：${(res.title || '').slice(0, 40)}`;
      }
    });
  });
}

chrome.runtime.sendMessage({ type: 'PRIMESUB_GET_PREFS' }, (res) => {
  if (!res || !res.prefs) return;
  const ov = res.prefs.overlay || {};
  $('enabled').checked = ov.enabled !== false;
  $('hideOriginal').checked = Boolean(ov.hideOriginal);
  $('targetLang').value = res.prefs.targetLang || 'zh-CN';
  $('mode').value = ov.mode || 'dual';
  $('fontSize').value = ov.fontSize ?? 24;
  $('fontSizeVal').textContent = `${ov.fontSize ?? 24}px`;
  $('serverUrl').value = res.prefs.serverUrl || 'http://127.0.0.1:3456';
});

$('enabled').addEventListener('change', (e) => updatePrefs({ overlay: { enabled: e.target.checked } }));
$('hideOriginal').addEventListener('change', (e) => updatePrefs({ overlay: { hideOriginal: e.target.checked } }));
$('targetLang').addEventListener('change', (e) => updatePrefs({ targetLang: e.target.value }));
$('mode').addEventListener('change', (e) => updatePrefs({ overlay: { mode: e.target.value } }));
$('fontSize').addEventListener('input', (e) => {
  const val = Number(e.target.value);
  $('fontSizeVal').textContent = `${val}px`;
  updatePrefs({ overlay: { fontSize: val } });
});
$('serverUrl').addEventListener('change', (e) => {
  updatePrefs({ serverUrl: e.target.value.trim() || 'http://127.0.0.1:3456' });
});
$('testOverlayBtn').addEventListener('click', () => {
  queryActiveTab((tab) => {
    if (!tab || !tab.id) return;
    chrome.tabs.sendMessage(tab.id, { type: 'PRIMESUB_TEST_OVERLAY' }, () => {
      setTimeout(refreshTabDiagnostics, 400);
    });
  });
});
$('openWebAppBtn').addEventListener('click', () => {
  const url = $('serverUrl').value.trim() || 'http://127.0.0.1:3456';
  chrome.tabs.create({ url });
});

refreshTabDiagnostics();
